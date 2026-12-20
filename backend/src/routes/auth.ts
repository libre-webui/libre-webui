/*
 * Libre WebUI
 * Copyright (C) 2025 Kroonen AI, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at:
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import express from 'express';
import rateLimit from '../middleware/sharedRateLimit.js';
import { githubOAuthService } from '../services/simpleGitHubOAuth.js';
import { huggingFaceOAuthService } from '../services/simpleHuggingFaceOAuth.js';
import { authService } from '../services/authService.js';
import {
  authenticate,
  requireAdmin,
  AuthenticatedRequest,
  AUTH_FAILURE_CODES,
} from '../middleware/auth.js';
import { encryptionService } from '../services/encryptionService.js';
import { turnstileService } from '../services/turnstileService.js';
import {
  beginOAuthFlow,
  beginOAuthFlowWithPayload,
  consumeOAuthSessionCookie,
  consumeOAuthState,
  consumeOAuthStatePayload,
  setOAuthSessionCookie,
} from '../services/oauthSecurity.js';
import { validatePasswordStrength } from '../utils/hash.js';
import { createLogger } from '../utils/logger.js';
import {
  WebSocketTicketRateLimitError,
  websocketTicketService,
} from '../services/websocketTicketService.js';
import { coordinatedRateLimit } from '../middleware/coordinatedRateLimit.js';
import { generalAuthRateLimiter } from '../middleware/authRateLimiters.js';
import {
  findSessionById,
  listSessionsForUser,
  revokeAllAuthSessions,
  revokeAuthSession,
  sessionEndReason,
} from '../services/authSessionService.js';
import { requireIdentityConfirmation } from '../middleware/identityConfirmation.js';
import { getIdentityConfirmationPolicy } from '../services/identityConfirmationService.js';
import { sendSignedIn } from '../services/sessionResponseService.js';
import { getClientIp } from '../utils/clientIp.js';
import { mayUseSessionCookie } from '../utils/requestOrigin.js';
import {
  ApiTokenInputError,
  apiTokenLifetimePolicy,
  createApiToken,
  findTokenById,
  isApiTokenScope,
  listTokensForUser,
  revokeApiToken,
  toPublicToken,
} from '../services/apiTokenService.js';
import {
  hashClientIp,
  recordAuditEvent,
} from '../services/securityAuditService.js';
import { OidcError, oidcOAuthService } from '../services/simpleOidcOAuth.js';
import {
  MfaError,
  activateTotp,
  beginTotpEnrollment,
  consumeMfaChallenge,
  disableTotp,
  getMfaRequiredMode,
  getMfaStatus,
  mfaRequiredModeLockedByEnv,
  peekMfaChallenge,
  regenerateRecoveryCodes,
  setMfaRequiredMode,
  verifySecondFactor,
} from '../services/mfaService.js';
import {
  PasskeyError,
  deletePasskey,
  listPasskeys,
  loginOptions as passkeyLoginOptions,
  registerPasskey,
  registrationOptions as passkeyRegistrationOptions,
  verifyPasskeyLogin,
} from '../services/webauthnService.js';
import { userModel } from '../models/userModel.js';

const router = express.Router();
const logger = createLogger('auth-routes');

// Where the browser returns after a provider sign-in: the first origin named
// in CORS_ORIGIN, else BASE_URL, else this server's own pages (a path with no
// host). The development server is the default outside production only.
const DEVELOPMENT_FRONTEND_URL = 'http://localhost:5173';
const webOrigin = (value: string | undefined): string | null => {
  if (!value?.trim()) return null;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
      ? parsed.origin
      : null;
  } catch {
    return null;
  }
};
const getFrontendUrl = (): string => {
  for (const entry of process.env.CORS_ORIGIN?.split(',') ?? []) {
    const origin = webOrigin(entry);
    if (origin) return origin;
  }
  return (
    webOrigin(process.env.BASE_URL) ??
    (process.env.NODE_ENV === 'production' ? '' : DEVELOPMENT_FRONTEND_URL)
  );
};
const frontendRedirect = (search: string): string =>
  `${getFrontendUrl()}${search.startsWith('/') ? search : `/${search}`}`;
const pendingApprovalRedirect = (): string =>
  frontendRedirect('/login?approval=pending');
const oauthErrorRedirect = (error: string): string =>
  frontendRedirect(`?error=${encodeURIComponent(error)}`);

// Rate limiter for authentication routes: 5 login attempts per 15 minutes
const loginAddressRateLimiter = coordinatedRateLimit({
  keyPrefix: 'security.login',
  windowMs: 15 * 60 * 1000,
  limit: 5,
  message: 'Too many authentication attempts, please try again later',
});

// The per-address budget does nothing against guesses spread over many
// addresses, so each account has a budget of its own, counted from every
// address together. It applies to a name whether or not an account has it,
// and to the right password as much as a wrong one, so it tells a guesser
// nothing.
const loginAccountRateLimiter = coordinatedRateLimit({
  keyPrefix: 'security.login.account',
  windowMs: 15 * 60 * 1000,
  limit: 20,
  message: 'Too many sign-in attempts for this account, please try again later',
  key: req => {
    const username: unknown = req.body?.username;
    return typeof username === 'string' && username.trim() !== ''
      ? username.trim().toLowerCase()
      : null;
  },
});

// Both budgets, the address's first.
const loginRateLimiter: express.RequestHandler = (req, res, next) =>
  loginAddressRateLimiter(req, res, error =>
    error ? next(error) : loginAccountRateLimiter(req, res, next)
  );

const signupRateLimiter = coordinatedRateLimit({
  keyPrefix: 'security.signup',
  windowMs: 15 * 60 * 1000,
  limit: 5,
  message: 'Too many authentication attempts, please try again later',
});

// Second-factor attempts get their own strict bucket: a challenge token is
// only minted after a correct password, so this budget covers typos without
// permitting code guessing.
const mfaRateLimiter = coordinatedRateLimit({
  keyPrefix: 'security.mfa',
  windowMs: 15 * 60 * 1000,
  limit: 10,
  message: 'Too many verification attempts, please try again later',
});

// Passkey ceremonies (options + assertions) for anonymous sign-in.
const passkeyRateLimiter = coordinatedRateLimit({
  keyPrefix: 'security.passkey',
  windowMs: 15 * 60 * 1000,
  limit: 30,
  message: 'Too many passkey attempts, please try again later',
});

// WebSocket tickets get their own bucket: every chat reconnect consumes one,
// and a reconnect storm competing with sign-in traffic must not lock either
// out. The ticket service additionally enforces per-user and global quotas.
const ticketRateLimiter = rateLimit({
  keyPrefix: 'auth-ticket',
  windowMs: 5 * 60 * 1000,
  max: 120,
  message: {
    success: false,
    message: 'Too many WebSocket ticket requests, please try again later',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * Exchange the session for a short-lived, one-use WebSocket ticket. A
 * WebSocket is never authenticated by the cookie or the session token. This keeps the durable JWT out of URLs, proxy logs, and
 * browser history while retaining browser-compatible WebSocket authentication.
 */
router.post(
  '/websocket-ticket',
  ticketRateLimiter,
  authenticate,
  async (req: AuthenticatedRequest, res) => {
    res.set('Cache-Control', 'no-store');
    const audience = req.body?.audience;
    const taskId = req.body?.taskId;
    if (
      audience !== 'chat' &&
      audience !== 'work-terminal' &&
      audience !== 'work-screen'
    ) {
      res.status(400).json({
        success: false,
        message:
          'WebSocket ticket audience must be chat, work-terminal, or work-screen',
      });
      return;
    }
    if (
      (audience === 'work-terminal' || audience === 'work-screen') &&
      (typeof taskId !== 'string' || !taskId.trim() || taskId.length > 256)
    ) {
      res.status(400).json({
        success: false,
        message: 'A valid taskId is required for a Work terminal ticket',
      });
      return;
    }
    const sessionExpiresAt =
      req.auth?.kind === 'session' ? req.auth.expiresAt : 0;
    try {
      const ticket = await websocketTicketService.issue(
        req.user!.userId,
        sessionExpiresAt,
        audience,
        audience === 'work-terminal' || audience === 'work-screen'
          ? taskId.trim()
          : undefined,
        req.auth?.kind === 'session' ? req.auth.sessionId : undefined
      );
      res.json({ success: true, data: ticket });
    } catch (error) {
      if (error instanceof WebSocketTicketRateLimitError) {
        res.status(429).json({ success: false, message: error.message });
        return;
      }
      logger.warn('Shared WebSocket ticket storage is unavailable');
      res.status(503).json({
        success: false,
        message: 'WebSocket authentication is temporarily unavailable',
      });
    }
  }
);

/**
 * Login endpoint
 */
router.post('/login', loginRateLimiter, async (req, res) => {
  try {
    const { username, password, turnstileToken } = req.body;

    if (!username || !password) {
      res.status(400).json({
        success: false,
        message: 'Username and password are required',
      });
      return;
    }

    const turnstileValid = await turnstileService.verify(
      turnstileToken,
      getClientIp(req),
      'login'
    );

    if (!turnstileValid) {
      res.status(400).json({
        success: false,
        message: 'Verification failed. Please try again.',
      });
      return;
    }

    const result = await authService.login(username, password, {
      kind: 'password',
      ip: getClientIp(req),
      userAgent: req.headers['user-agent'],
    });
    if (!result) {
      void recordAuditEvent({
        action: 'auth.login',
        result: 'failure',
        ipHash: hashClientIp(getClientIp(req)),
        details: { username: String(username).slice(0, 64) },
      });
      res.status(401).json({
        success: false,
        message: 'Invalid credentials',
      });
      return;
    }
    void recordAuditEvent({
      action: 'auth.login',
      result: result.status === 'authenticated' ? 'success' : 'denied',
      actorUserId: result.user.id,
      ipHash: hashClientIp(getClientIp(req)),
      details: { method: 'password', status: result.status },
    });
    if (result.status === 'pending') {
      res.status(403).json({
        success: false,
        code: 'ACCOUNT_PENDING',
        message: 'Your account is waiting for administrator approval',
      });
      return;
    }
    if (result.status === 'mfa') {
      // The password checked out, but this is not a session yet. Only the
      // challenge leaves the server; account details wait for the second
      // factor.
      res.json({
        success: true,
        data: {
          mfaRequired: true,
          requirement: result.requirement,
          challengeToken: result.challengeToken,
        },
      });
      return;
    }

    await sendSignedIn(req, res, { user: result.user, token: result.token });
  } catch (error) {
    logger.error('Login error:', error);
    res.status(500).json({
      success: false,
      message: 'Internal server error',
    });
  }
});

/** Finish a sign-in: issue the revocable session and the standard payload. */
const completeSignIn = async (
  req: express.Request,
  res: express.Response,
  userId: string,
  kind: string
): Promise<void> => {
  const user = await userModel.getUserById(userId);
  if (!user || user.status !== 'active') {
    res.status(403).json({
      success: false,
      message: 'This account is not active',
    });
    return;
  }
  const token = await authService.issueSession(user, {
    kind,
    ip: getClientIp(req),
    userAgent: req.headers['user-agent'],
  });
  await sendSignedIn(req, res, { user, token });
};

const handleMfaFailure = (
  res: express.Response,
  error: unknown,
  fallback: string
): void => {
  if (error instanceof MfaError || error instanceof PasskeyError) {
    res
      .status(error.statusCode)
      .json({ success: false, message: error.message });
    return;
  }
  logger.error('MFA endpoint error:', error);
  res.status(500).json({ success: false, message: fallback });
};

/**
 * Complete a password sign-in with a TOTP or recovery code.
 */
router.post('/mfa/verify', mfaRateLimiter, async (req, res) => {
  try {
    const { challengeToken, code } = req.body ?? {};
    if (typeof challengeToken !== 'string' || typeof code !== 'string') {
      res.status(400).json({
        success: false,
        message: 'A challenge token and code are required',
      });
      return;
    }
    const challenge = peekMfaChallenge(challengeToken, 'mfa-verify');
    const { verified, method } = await verifySecondFactor(
      challenge.userId,
      code
    );
    if (!verified) {
      void recordAuditEvent({
        action: 'auth.mfa.verify',
        result: 'failure',
        actorUserId: challenge.userId,
        ipHash: hashClientIp(getClientIp(req)),
      });
      res
        .status(401)
        .json({ success: false, message: 'That code is not valid' });
      return;
    }
    if (!(await consumeMfaChallenge(challenge.jti))) {
      res.status(401).json({
        success: false,
        message: 'This sign-in challenge was already used',
      });
      return;
    }
    void recordAuditEvent({
      action: 'auth.mfa.verify',
      result: 'success',
      actorUserId: challenge.userId,
      ipHash: hashClientIp(getClientIp(req)),
      details: { method },
    });
    await completeSignIn(req, res, challenge.userId, `password+${method}`);
  } catch (error) {
    handleMfaFailure(res, error, 'Verification failed');
  }
});

/**
 * Policy-forced enrollment during sign-in: mint the TOTP secret for a
 * pending challenge without an authenticated session.
 */
router.post('/mfa/enroll-challenge', mfaRateLimiter, async (req, res) => {
  try {
    const { challengeToken } = req.body ?? {};
    if (typeof challengeToken !== 'string') {
      res
        .status(400)
        .json({ success: false, message: 'A challenge token is required' });
      return;
    }
    const challenge = peekMfaChallenge(challengeToken, 'mfa-enroll');
    const user = await userModel.getUserById(challenge.userId);
    if (!user || user.status !== 'active') {
      res
        .status(403)
        .json({ success: false, message: 'This account is not active' });
      return;
    }
    const enrollment = await beginTotpEnrollment(user.id, user.username);
    void recordAuditEvent({
      action: 'auth.mfa.enroll',
      result: 'success',
      actorUserId: user.id,
      details: { forced: true },
    });
    res.json({ success: true, data: enrollment });
  } catch (error) {
    handleMfaFailure(res, error, 'Enrollment failed');
  }
});

/**
 * Policy-forced enrollment during sign-in: confirm the first code, receive
 * recovery codes, and finish the sign-in in one step.
 */
router.post('/mfa/activate-challenge', mfaRateLimiter, async (req, res) => {
  try {
    const { challengeToken, code } = req.body ?? {};
    if (typeof challengeToken !== 'string' || typeof code !== 'string') {
      res.status(400).json({
        success: false,
        message: 'A challenge token and code are required',
      });
      return;
    }
    const challenge = peekMfaChallenge(challengeToken, 'mfa-enroll');
    const recoveryCodes = await activateTotp(challenge.userId, code);
    if (!(await consumeMfaChallenge(challenge.jti))) {
      res.status(401).json({
        success: false,
        message: 'This sign-in challenge was already used',
      });
      return;
    }
    void recordAuditEvent({
      action: 'auth.mfa.activate',
      result: 'success',
      actorUserId: challenge.userId,
      details: { forced: true },
    });
    const user = await userModel.getUserById(challenge.userId);
    if (!user || user.status !== 'active') {
      res
        .status(403)
        .json({ success: false, message: 'This account is not active' });
      return;
    }
    const token = await authService.issueSession(user, {
      kind: 'password+totp',
      ip: getClientIp(req),
      userAgent: req.headers['user-agent'],
    });
    await sendSignedIn(req, res, { user, token, extra: { recoveryCodes } });
  } catch (error) {
    handleMfaFailure(res, error, 'Enrollment failed');
  }
});

/** Second-factor status for the signed-in account. */
router.get(
  '/mfa',
  generalAuthRateLimiter,
  authenticate,
  async (req: AuthenticatedRequest, res) => {
    try {
      const [status, passkeys] = await Promise.all([
        getMfaStatus(req.user!.userId),
        listPasskeys(req.user!.userId),
      ]);
      res.json({ success: true, data: { ...status, passkeys } });
    } catch (error) {
      handleMfaFailure(res, error, 'Failed to load MFA status');
    }
  }
);

/** Begin TOTP enrollment from settings. */
router.post(
  '/mfa/enroll',
  generalAuthRateLimiter,
  authenticate,
  requireIdentityConfirmation(),
  async (req: AuthenticatedRequest, res) => {
    try {
      const enrollment = await beginTotpEnrollment(
        req.user!.userId,
        req.user!.username
      );
      void recordAuditEvent({
        action: 'auth.mfa.enroll',
        result: 'success',
        actorUserId: req.user!.userId,
      });
      res.json({ success: true, data: enrollment });
    } catch (error) {
      handleMfaFailure(res, error, 'Enrollment failed');
    }
  }
);

/** Confirm enrollment with a first valid code; returns the recovery codes. */
router.post(
  '/mfa/activate',
  mfaRateLimiter,
  authenticate,
  requireIdentityConfirmation(),
  async (req: AuthenticatedRequest, res) => {
    try {
      const { code } = req.body ?? {};
      if (typeof code !== 'string') {
        res.status(400).json({ success: false, message: 'A code is required' });
        return;
      }
      const recoveryCodes = await activateTotp(req.user!.userId, code);
      void recordAuditEvent({
        action: 'auth.mfa.activate',
        result: 'success',
        actorUserId: req.user!.userId,
      });
      res.json({ success: true, data: { recoveryCodes } });
    } catch (error) {
      handleMfaFailure(res, error, 'Activation failed');
    }
  }
);

/** Regenerate recovery codes after re-proving the second factor. */
router.post(
  '/mfa/recovery-codes',
  mfaRateLimiter,
  authenticate,
  requireIdentityConfirmation(),
  async (req: AuthenticatedRequest, res) => {
    try {
      const { code } = req.body ?? {};
      if (typeof code !== 'string') {
        res.status(400).json({ success: false, message: 'A code is required' });
        return;
      }
      const recoveryCodes = await regenerateRecoveryCodes(
        req.user!.userId,
        code
      );
      void recordAuditEvent({
        action: 'auth.mfa.recovery-codes',
        result: 'success',
        actorUserId: req.user!.userId,
      });
      res.json({ success: true, data: { recoveryCodes } });
    } catch (error) {
      handleMfaFailure(res, error, 'Failed to regenerate recovery codes');
    }
  }
);

/** Disable TOTP after re-proving the second factor. */
router.post(
  '/mfa/disable',
  mfaRateLimiter,
  authenticate,
  requireIdentityConfirmation(),
  async (req: AuthenticatedRequest, res) => {
    try {
      const { code } = req.body ?? {};
      if (typeof code !== 'string') {
        res.status(400).json({ success: false, message: 'A code is required' });
        return;
      }
      await disableTotp(req.user!.userId, code);
      void recordAuditEvent({
        action: 'auth.mfa.disable',
        result: 'success',
        actorUserId: req.user!.userId,
      });
      res.json({
        success: true,
        message: 'Two-factor authentication disabled',
      });
    } catch (error) {
      handleMfaFailure(
        res,
        error,
        'Failed to disable two-factor authentication'
      );
    }
  }
);

/** Instance step-up policy (admin): optional vs required for every account. */
router.get(
  '/mfa/policy',
  generalAuthRateLimiter,
  authenticate,
  requireAdmin,
  async (_req: AuthenticatedRequest, res) => {
    res.json({
      success: true,
      data: {
        mode: await getMfaRequiredMode(),
        locked: mfaRequiredModeLockedByEnv(),
      },
    });
  }
);

router.put(
  '/mfa/policy',
  generalAuthRateLimiter,
  authenticate,
  requireAdmin,
  requireIdentityConfirmation(),
  async (req: AuthenticatedRequest, res) => {
    try {
      const { mode } = req.body ?? {};
      if (mode !== 'optional' && mode !== 'required') {
        res.status(400).json({
          success: false,
          message: "The MFA policy mode must be 'optional' or 'required'",
        });
        return;
      }
      await setMfaRequiredMode(mode);
      void recordAuditEvent({
        action: 'admin.mfa.policy',
        result: 'success',
        actorUserId: req.user!.userId,
        details: { mode },
      });
      res.json({ success: true, data: { mode, locked: false } });
    } catch (error) {
      handleMfaFailure(res, error, 'Failed to update the MFA policy');
    }
  }
);

/** Passkey registration options for the signed-in account. */
router.post(
  '/passkeys/register-options',
  generalAuthRateLimiter,
  authenticate,
  requireIdentityConfirmation(),
  async (req: AuthenticatedRequest, res) => {
    try {
      const options = await passkeyRegistrationOptions(
        { id: req.user!.userId, username: req.user!.username },
        req.headers.host ?? ''
      );
      res.json({ success: true, data: options });
    } catch (error) {
      handleMfaFailure(res, error, 'Failed to prepare passkey registration');
    }
  }
);

/** Register a new passkey for the signed-in account. */
router.post(
  '/passkeys/register',
  generalAuthRateLimiter,
  authenticate,
  requireIdentityConfirmation(),
  async (req: AuthenticatedRequest, res) => {
    try {
      const passkey = await registerPasskey(
        req.user!.userId,
        req.body ?? {},
        req.headers.host ?? ''
      );
      void recordAuditEvent({
        action: 'auth.passkey.register',
        result: 'success',
        actorUserId: req.user!.userId,
        targetType: 'passkey',
        targetId: passkey.id,
      });
      res.json({ success: true, data: passkey });
    } catch (error) {
      handleMfaFailure(res, error, 'Passkey registration failed');
    }
  }
);

/** List the signed-in account's passkeys. */
router.get(
  '/passkeys',
  generalAuthRateLimiter,
  authenticate,
  async (req: AuthenticatedRequest, res) => {
    try {
      res.json({ success: true, data: await listPasskeys(req.user!.userId) });
    } catch (error) {
      handleMfaFailure(res, error, 'Failed to list passkeys');
    }
  }
);

/** Remove one of the signed-in account's passkeys. */
router.delete(
  '/passkeys/:id',
  generalAuthRateLimiter,
  authenticate,
  requireIdentityConfirmation(),
  async (req: AuthenticatedRequest, res) => {
    try {
      const passkeyId = String(req.params.id);
      const removed = await deletePasskey(req.user!.userId, passkeyId);
      if (!removed) {
        res.status(404).json({ success: false, message: 'Passkey not found' });
        return;
      }
      void recordAuditEvent({
        action: 'auth.passkey.remove',
        result: 'success',
        actorUserId: req.user!.userId,
        targetType: 'passkey',
        targetId: passkeyId,
      });
      res.json({ success: true, message: 'Passkey removed' });
    } catch (error) {
      handleMfaFailure(res, error, 'Failed to remove passkey');
    }
  }
);

/** Anonymous passkey sign-in: ceremony options. */
router.post('/passkeys/login-options', passkeyRateLimiter, async (req, res) => {
  try {
    const options = await passkeyLoginOptions(req.headers.host ?? '');
    res.json({ success: true, data: options });
  } catch (error) {
    handleMfaFailure(res, error, 'Failed to prepare passkey sign-in');
  }
});

/** Anonymous passkey sign-in: verify the assertion and issue a session. */
router.post('/passkeys/login', passkeyRateLimiter, async (req, res) => {
  try {
    const { userId, passkeyId } = await verifyPasskeyLogin(
      req.body ?? {},
      req.headers.host ?? ''
    );
    void recordAuditEvent({
      action: 'auth.login',
      result: 'success',
      actorUserId: userId,
      ipHash: hashClientIp(getClientIp(req)),
      details: { method: 'passkey', passkeyId },
    });
    await completeSignIn(req, res, userId, 'passkey');
  } catch (error) {
    if (error instanceof PasskeyError) {
      void recordAuditEvent({
        action: 'auth.login',
        result: 'failure',
        ipHash: hashClientIp(getClientIp(req)),
        details: { method: 'passkey' },
      });
    }
    handleMfaFailure(res, error, 'Passkey sign-in failed');
  }
});

/** List this account's sessions, newest activity first. */
router.get(
  '/sessions',
  generalAuthRateLimiter,
  authenticate,
  async (req: AuthenticatedRequest, res) => {
    try {
      const sessions = await listSessionsForUser(req.user!.userId);
      const currentSessionId =
        req.auth?.kind === 'session' ? req.auth.sessionId : null;
      res.json({
        success: true,
        data: sessions.map(session => ({
          id: session.id,
          kind: session.kind,
          userAgent: session.user_agent,
          createdAt: new Date(session.created_at).toISOString(),
          lastSeenAt: new Date(session.last_seen_at).toISOString(),
          expiresAt: new Date(session.expires_at).toISOString(),
          revokedAt: session.revoked_at
            ? new Date(session.revoked_at).toISOString()
            : null,
          // Why the session no longer signs anyone in, or null while it does.
          endedReason: sessionEndReason(session),
          boundToDevice: session.binding_key !== null,
          current: session.id === currentSessionId,
        })),
      });
    } catch (error) {
      logger.error('Session inventory error:', error);
      res
        .status(500)
        .json({ success: false, message: 'Internal server error' });
    }
  }
);

/** Revoke every other session ("sign out everywhere else"). */
router.post(
  '/sessions/revoke-others',
  generalAuthRateLimiter,
  authenticate,
  async (req: AuthenticatedRequest, res) => {
    try {
      const currentSessionId =
        req.auth?.kind === 'session' ? req.auth.sessionId : undefined;
      const revoked = await revokeAllAuthSessions(
        req.user!.userId,
        req.user!.userId,
        currentSessionId
      );
      void recordAuditEvent({
        action: 'session.revoke-others',
        result: 'success',
        actorUserId: req.user!.userId,
        details: { revokedCount: revoked.length },
      });
      res.json({ success: true, data: { revokedCount: revoked.length } });
    } catch (error) {
      logger.error('Session revocation error:', error);
      res
        .status(500)
        .json({ success: false, message: 'Internal server error' });
    }
  }
);

/** Revoke one session by id (own sessions only; admins may revoke any). */
router.delete(
  '/sessions/:id',
  generalAuthRateLimiter,
  authenticate,
  async (req: AuthenticatedRequest, res) => {
    try {
      const session = await findSessionById(req.params.id as string);
      const isOwn = session?.user_id === req.user!.userId;
      const isAdmin = req.user!.role === 'admin';
      if (!session || (!isOwn && !isAdmin)) {
        res.status(404).json({ success: false, message: 'Session not found' });
        return;
      }
      const revoked = await revokeAuthSession(session.id, req.user!.userId);
      void recordAuditEvent({
        action: 'session.revoke',
        result: 'success',
        actorUserId: req.user!.userId,
        targetType: 'auth-session',
        targetId: session.id,
        details: { targetUserId: session.user_id },
      });
      res.json({ success: true, data: { revoked } });
    } catch (error) {
      logger.error('Session revocation error:', error);
      res
        .status(500)
        .json({ success: false, message: 'Internal server error' });
    }
  }
);

/** List this account's API tokens (hashes never leave the server). */
router.get(
  '/tokens',
  generalAuthRateLimiter,
  authenticate,
  async (req: AuthenticatedRequest, res) => {
    try {
      const tokens = await listTokensForUser(req.user!.userId);
      res.json({ success: true, data: tokens.map(toPublicToken) });
    } catch (error) {
      logger.error('Token list error:', error);
      res
        .status(500)
        .json({ success: false, message: 'Internal server error' });
    }
  }
);

/** Create a scoped API token; the secret is returned exactly once. */
router.post(
  '/tokens',
  generalAuthRateLimiter,
  authenticate,
  requireIdentityConfirmation(),
  async (req: AuthenticatedRequest, res) => {
    try {
      const { name, scopes, expiresInDays } = req.body ?? {};
      const requestedScopes = Array.isArray(scopes)
        ? scopes.filter(isApiTokenScope)
        : [];
      if (requestedScopes.includes('admin') && req.user!.role !== 'admin') {
        res.status(403).json({
          success: false,
          message: 'Only administrators may mint admin-scoped tokens',
        });
        return;
      }
      const created = await createApiToken(req.user!.userId, {
        name: typeof name === 'string' ? name : '',
        scopes: requestedScopes,
        ...(expiresInDays !== undefined && expiresInDays !== null
          ? { expiresInDays }
          : {}),
      });
      void recordAuditEvent({
        action: 'token.create',
        result: 'success',
        actorUserId: req.user!.userId,
        targetType: 'api-token',
        targetId: created.record.id,
        details: {
          name: created.record.name,
          scopes: requestedScopes,
          expiresAt: created.record.expires_at,
        },
      });
      res.set('Cache-Control', 'no-store');
      res.status(201).json({
        success: true,
        data: { token: created.token, record: toPublicToken(created.record) },
      });
    } catch (error) {
      if (error instanceof ApiTokenInputError) {
        res.status(400).json({ success: false, message: error.message });
        return;
      }
      logger.error('Token creation error:', error);
      res
        .status(500)
        .json({ success: false, message: 'Internal server error' });
    }
  }
);

/** The lifetime rules new API tokens are created under. */
router.get(
  '/tokens/policy',
  generalAuthRateLimiter,
  authenticate,
  (_req: AuthenticatedRequest, res) => {
    res.json({ success: true, data: apiTokenLifetimePolicy() });
  }
);

/** Revoke an API token (own tokens; admins may revoke any). */
router.delete(
  '/tokens/:id',
  generalAuthRateLimiter,
  authenticate,
  async (req: AuthenticatedRequest, res) => {
    try {
      const record = await findTokenById(req.params.id as string);
      const isOwn = record?.user_id === req.user!.userId;
      const isAdmin = req.user!.role === 'admin';
      if (!record || (!isOwn && !isAdmin)) {
        res.status(404).json({ success: false, message: 'Token not found' });
        return;
      }
      const revoked = await revokeApiToken(record.id);
      void recordAuditEvent({
        action: 'token.revoke',
        result: 'success',
        actorUserId: req.user!.userId,
        targetType: 'api-token',
        targetId: record.id,
        details: { targetUserId: record.user_id },
      });
      res.json({ success: true, data: { revoked } });
    } catch (error) {
      logger.error('Token revocation error:', error);
      res
        .status(500)
        .json({ success: false, message: 'Internal server error' });
    }
  }
);

/**
 * Verify the presented credential and return the account it belongs to.
 */
router.get(
  '/verify',
  generalAuthRateLimiter,
  authenticate,
  async (req: AuthenticatedRequest, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const user = await userModel.getUserById(req.user!.userId);
      if (!user || user.status !== 'active') {
        res.status(401).json({
          success: false,
          code: 'SESSION_ENDED',
          message: 'Invalid token',
        });
        return;
      }

      res.json({
        success: true,
        data: user,
      });
    } catch (error) {
      logger.error('Token verification error:', error);
      res.status(500).json({
        success: false,
        message: 'Internal server error',
      });
    }
  }
);

/**
 * Get system information
 */
router.get('/system-info', async (req: AuthenticatedRequest, res) => {
  try {
    const systemInfo = await authService.getSystemInfo();
    // How many accounts exist is for administrators. Everyone else, signed in
    // or not, learns only whether there is one: the sign-in page needs that.
    const data =
      req.user?.role === 'admin'
        ? systemInfo
        : { ...systemInfo, userCount: systemInfo.hasUsers ? 1 : 0 };
    res.json({
      success: true,
      data,
    });
  } catch (error) {
    logger.error('System info error:', error);
    res.status(500).json({
      success: false,
      message: 'Internal server error',
    });
  }
});

/**
 * Get encryption key for first-time setup
 * Only accessible during initial setup (when only one user exists - the newly created admin)
 */
router.get(
  '/encryption-key',
  generalAuthRateLimiter,
  authenticate,
  requireAdmin,
  requireIdentityConfirmation(),
  async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const systemInfo = await authService.getSystemInfo();

      // Keep the first-time setup behavior, but bind disclosure to the
      // authenticated administrator created by that setup.
      if (systemInfo.userCount !== 1) {
        res.status(403).json({
          success: false,
          message: 'Encryption key is only available during first-time setup',
        });
        return;
      }

      const encryptionKey = encryptionService.getKeyForDisplay();
      res.json({
        success: true,
        data: { encryptionKey },
      });
    } catch (error) {
      logger.error('Encryption key retrieval error:', error);
      res.status(500).json({
        success: false,
        message: 'Internal server error',
      });
    }
  }
);

/**
 * Signup endpoint
 */
router.post('/signup', signupRateLimiter, async (req, res) => {
  try {
    if (!(await authService.canCreateLocalAccount())) {
      res.status(403).json({
        success: false,
        message: 'Registration is disabled',
      });
      return;
    }

    const { username, password, email, turnstileToken } = req.body;

    if (!username || !password) {
      res.status(400).json({
        success: false,
        message: 'Username and password are required',
      });
      return;
    }

    const passwordValidation = validatePasswordStrength(password);
    if (!passwordValidation.isValid) {
      res.status(400).json({
        success: false,
        message: 'Password does not meet security requirements',
        errors: passwordValidation.errors,
      });
      return;
    }

    // Check if user already exists
    const existingUser = await authService.getUserByUsername(username);
    if (existingUser) {
      res.status(409).json({
        success: false,
        message: 'Username already exists',
      });
      return;
    }

    const turnstileValid = await turnstileService.verify(
      turnstileToken,
      getClientIp(req),
      'signup'
    );

    if (!turnstileValid) {
      res.status(400).json({
        success: false,
        message: 'Verification failed. Please try again.',
      });
      return;
    }

    const result = await authService.signup(username, password, email, {
      kind: 'signup',
      ip: getClientIp(req),
      userAgent: req.headers['user-agent'],
    });
    if (!result) {
      res.status(500).json({
        success: false,
        message: 'Failed to create account',
      });
      return;
    }
    void recordAuditEvent({
      action: 'auth.signup',
      result: 'success',
      actorUserId: result.user.id,
      ipHash: hashClientIp(getClientIp(req)),
      details: { status: result.status },
    });

    const systemInfo = await authService.getSystemInfo();

    if (result.status !== 'authenticated') {
      // Signup never produces an MFA challenge; any non-authenticated
      // outcome here is a pending-approval account.
      res.status(202).json({
        success: true,
        data: {
          user: result.user,
          approvalRequired: true,
          systemInfo,
        },
      });
      return;
    }

    await sendSignedIn(req, res, { user: result.user, token: result.token });
  } catch (error) {
    logger.error('Signup error:', error);
    res.status(500).json({
      success: false,
      message: 'Internal server error',
    });
  }
});

/**
 * GitHub OAuth Routes
 * These routes integrate GitHub OAuth with the existing JWT authentication system
 */

// GitHub OAuth setup if credentials are provided
const isGitHubConfigured = githubOAuthService.isConfigured();

/**
 * GitHub OAuth - Start authentication
 */
router.get('/oauth/github', generalAuthRateLimiter, (req, res) => {
  if (!isGitHubConfigured) {
    return res.status(404).json({ error: 'GitHub OAuth not configured' });
  }

  const state = beginOAuthFlow(req, res, 'github');
  const authUrl = githubOAuthService.getAuthUrl(state);
  res.redirect(authUrl);
});

/**
 * GitHub OAuth - Handle callback and generate JWT
 */
router.get(
  '/oauth/github/callback',
  generalAuthRateLimiter,
  async (req, res) => {
    try {
      if (!isGitHubConfigured) {
        return res.redirect(oauthErrorRedirect('oauth_not_configured'));
      }

      const { code, state } = req.query;
      const stateIsValid = consumeOAuthState(
        req,
        res,
        'github',
        typeof state === 'string' ? state : ''
      );

      if (!code || typeof code !== 'string' || !stateIsValid) {
        return res.redirect(oauthErrorRedirect('oauth_failed'));
      }

      // Exchange code for access token
      const accessToken = await githubOAuthService.exchangeCodeForToken(code);
      if (!accessToken) {
        return res.redirect(oauthErrorRedirect('oauth_failed'));
      }

      // Get user profile
      const profile = await githubOAuthService.getUserProfile(accessToken);
      if (!profile) {
        return res.redirect(oauthErrorRedirect('oauth_failed'));
      }

      // Process user with GitHub OAuth service
      const user = await githubOAuthService.processUser(profile);

      if (!user) {
        return res.redirect(oauthErrorRedirect('oauth_failed'));
      }

      if (user.status !== 'active') {
        return res.redirect(pendingApprovalRedirect());
      }

      // Issue a revocable session-bound JWT
      const token = await authService.issueSession(user, {
        kind: 'oauth:github',
        ip: getClientIp(req),
        userAgent: req.headers['user-agent'],
      });
      void recordAuditEvent({
        action: 'auth.login',
        result: 'success',
        actorUserId: user.id,
        ipHash: hashClientIp(getClientIp(req)),
        details: { method: 'oauth:github' },
      });

      logger.debug('GitHub OAuth successful for user:', user.username);

      setOAuthSessionCookie(req, res, token);
      res.redirect(frontendRedirect('?auth=success'));
    } catch (error) {
      logger.error('GitHub OAuth callback error:', error);
      res.redirect(oauthErrorRedirect('oauth_failed'));
    }
  }
);

/**
 * Check if GitHub OAuth is configured
 */
router.get('/oauth/github/status', generalAuthRateLimiter, (req, res) => {
  res.json({ configured: isGitHubConfigured });
});

/**
 * Hugging Face OAuth Routes
 * These routes integrate Hugging Face OAuth with the existing JWT authentication system
 */

// Hugging Face OAuth setup if credentials are provided
const isHuggingFaceConfigured = huggingFaceOAuthService.isConfigured();

/**
 * Hugging Face OAuth - Start authentication
 */
router.get('/oauth/huggingface', generalAuthRateLimiter, (req, res) => {
  if (!isHuggingFaceConfigured) {
    return res.status(404).json({ error: 'Hugging Face OAuth not configured' });
  }

  const state = beginOAuthFlow(req, res, 'huggingface');
  const authUrl = huggingFaceOAuthService.getAuthUrl(state);
  res.redirect(authUrl);
});

/**
 * Hugging Face OAuth - Handle callback and generate JWT
 */
router.get(
  '/oauth/huggingface/callback',
  generalAuthRateLimiter,
  async (req, res) => {
    try {
      if (!isHuggingFaceConfigured) {
        return res.redirect(oauthErrorRedirect('oauth_not_configured'));
      }

      const { code, state } = req.query;
      const stateIsValid = consumeOAuthState(
        req,
        res,
        'huggingface',
        typeof state === 'string' ? state : ''
      );

      if (!code || typeof code !== 'string' || !stateIsValid) {
        return res.redirect(oauthErrorRedirect('oauth_failed'));
      }

      // Exchange code for access token
      const accessToken =
        await huggingFaceOAuthService.exchangeCodeForToken(code);
      if (!accessToken) {
        return res.redirect(oauthErrorRedirect('oauth_failed'));
      }

      // Get user profile
      const profile = await huggingFaceOAuthService.getUserProfile(accessToken);
      if (!profile) {
        return res.redirect(oauthErrorRedirect('oauth_failed'));
      }

      // Process user with Hugging Face OAuth service
      const user = await huggingFaceOAuthService.processUser(profile);

      if (!user) {
        return res.redirect(oauthErrorRedirect('oauth_failed'));
      }

      if (user.status !== 'active') {
        return res.redirect(pendingApprovalRedirect());
      }

      // Issue a revocable session-bound JWT
      const token = await authService.issueSession(user, {
        kind: 'oauth:huggingface',
        ip: getClientIp(req),
        userAgent: req.headers['user-agent'],
      });
      void recordAuditEvent({
        action: 'auth.login',
        result: 'success',
        actorUserId: user.id,
        ipHash: hashClientIp(getClientIp(req)),
        details: { method: 'oauth:huggingface' },
      });

      logger.debug('Hugging Face OAuth successful for user:', user.username);

      setOAuthSessionCookie(req, res, token);
      res.redirect(frontendRedirect('?auth=success'));
    } catch (error) {
      logger.error('Hugging Face OAuth callback error:', error);
      res.redirect(oauthErrorRedirect('oauth_failed'));
    }
  }
);

/**
 * Check if Hugging Face OAuth is configured
 */
router.get('/oauth/huggingface/status', generalAuthRateLimiter, (req, res) => {
  res.json({ configured: isHuggingFaceConfigured });
});

/**
 * Generic OIDC - Start authentication (PKCE + state + nonce)
 */
router.get('/oauth/oidc', generalAuthRateLimiter, async (req, res) => {
  if (!oidcOAuthService.isConfigured()) {
    return res.status(404).json({ error: 'OIDC is not configured' });
  }
  try {
    const pkce = oidcOAuthService.createPkcePair();
    const nonce = oidcOAuthService.createNonce();
    const state = beginOAuthFlowWithPayload(req, res, 'oidc', {
      verifier: pkce.verifier,
      nonce,
    });
    // `confirm=1` asks the provider to make the person sign in again, which
    // is how an OIDC account proves its identity before a sensitive action.
    const authUrl = await oidcOAuthService.getAuthUrl(
      state,
      nonce,
      pkce.challenge,
      { forceLogin: req.query.confirm === '1' }
    );
    res.redirect(authUrl);
  } catch (error) {
    logger.error('OIDC start error:', error);
    res.redirect(oauthErrorRedirect('oauth_failed'));
  }
});

/**
 * Generic OIDC - Handle callback: verify state, exchange with PKCE,
 * validate the ID token against JWKS, then issue a session-bound JWT.
 */
router.get('/oauth/oidc/callback', generalAuthRateLimiter, async (req, res) => {
  try {
    if (!oidcOAuthService.isConfigured()) {
      return res.redirect(oauthErrorRedirect('oauth_not_configured'));
    }
    const { code, state } = req.query;
    const payload = consumeOAuthStatePayload(
      req,
      res,
      'oidc',
      typeof state === 'string' ? state : ''
    );
    if (
      !payload ||
      !payload.verifier ||
      !payload.nonce ||
      !code ||
      typeof code !== 'string'
    ) {
      return res.redirect(oauthErrorRedirect('oauth_failed'));
    }

    const exchanged = await oidcOAuthService.exchangeCode(
      code,
      payload.verifier
    );
    const claims = await oidcOAuthService.verifyIdToken(
      exchanged.idToken,
      payload.nonce
    );
    const user = await oidcOAuthService.processClaims(claims);

    if (user.status !== 'active') {
      return res.redirect(pendingApprovalRedirect());
    }

    // The provider may have signed the browser in without asking anything.
    // The sign-in counts as an identity proof only when the verified ID token
    // says the person authenticated just now.
    const { windowSeconds } = await getIdentityConfirmationPolicy();
    const authenticatedAt = oidcOAuthService.freshAuthenticationTime(
      claims,
      windowSeconds
    );
    const token = await authService.issueSession(
      user,
      {
        kind: 'oidc',
        ip: getClientIp(req),
        userAgent: req.headers['user-agent'],
      },
      { reauthenticatedAt: authenticatedAt }
    );
    void recordAuditEvent({
      action: 'auth.login',
      result: 'success',
      actorUserId: user.id,
      ipHash: hashClientIp(getClientIp(req)),
      details: { method: 'oidc' },
    });

    setOAuthSessionCookie(req, res, token);
    res.redirect(frontendRedirect('?auth=success'));
  } catch (error) {
    logger.error('OIDC callback error:', error);
    void recordAuditEvent({
      action: 'auth.login',
      result: 'failure',
      ipHash: hashClientIp(getClientIp(req)),
      details: {
        method: 'oidc',
        reason: error instanceof OidcError ? error.code : 'unknown',
      },
    });
    const reason =
      error instanceof OidcError &&
      (error.code === 'registration-disabled' || error.code === 'email-in-use')
        ? error.code.replace(/-/g, '_')
        : 'oauth_failed';
    res.redirect(oauthErrorRedirect(reason));
  }
});

/**
 * Check if generic OIDC is configured (includes the login button label)
 */
router.get('/oauth/oidc/status', generalAuthRateLimiter, (req, res) => {
  const configured = oidcOAuthService.isConfigured();
  res.json({
    configured,
    ...(configured ? { displayName: oidcOAuthService.displayName } : {}),
  });
});

/**
 * Finish a provider sign-in: trade the short-lived HttpOnly transfer cookie
 * for the browser session. This flow only exists in a browser, so it answers
 * with the session cookie and never with a token. Were it to return one, any
 * script in the page could run the provider flow silently and walk away with
 * a credential that works outside the browser.
 */
router.post('/oauth/exchange', generalAuthRateLimiter, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  // The transfer cookie is a credential the browser attaches by itself, so
  // the same exact-origin rule as for the session cookie decides who may
  // spend it. A refused request leaves it for the page it was meant for.
  if (!mayUseSessionCookie(req)) {
    return res.status(403).json({
      success: false,
      code: AUTH_FAILURE_CODES.crossOrigin,
      message: 'This request did not come from this site',
    });
  }
  const token = consumeOAuthSessionCookie(req, res);
  if (!token) {
    return res.status(401).json({
      success: false,
      message: 'OAuth session is missing or expired',
    });
  }

  const user = await authService.getUserFromToken(token);
  if (!user) {
    return res.status(401).json({
      success: false,
      message: 'OAuth session is invalid or expired',
    });
  }

  await sendSignedIn(req, res, { user, token, browserOnly: true });
});

/**
 * The signed-in account.
 */
router.get(
  '/me',
  generalAuthRateLimiter,
  authenticate,
  async (req: AuthenticatedRequest, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const user = await userModel.getUserById(req.user!.userId);
      if (!user || user.status !== 'active') {
        return res.status(401).json({
          success: false,
          code: 'SESSION_ENDED',
          message: 'Invalid token',
        });
      }

      res.json({
        success: true,
        data: user,
      });
    } catch (error) {
      logger.error('Get user error:', error);
      res.status(500).json({
        success: false,
        message: 'Internal server error',
      });
    }
  }
);

export default router;
