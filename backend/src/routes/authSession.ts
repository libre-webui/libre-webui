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

/**
 * Session state, the browser cookie's lifecycle, and identity confirmation.
 * Mounted under /api/auth.
 */

import express from 'express';
import {
  AUTH_FAILURE_CODES,
  authenticate,
  requireAdmin,
  type AuthenticatedRequest,
} from '../middleware/auth.js';
import {
  generalAuthRateLimiter,
  identityConfirmationRateLimiter,
} from '../middleware/authRateLimiters.js';
import { requireIdentityConfirmation } from '../middleware/identityConfirmation.js';
import { userModel } from '../models/userModel.js';
import type { StoredAuthSessionRecord } from '../persistence/index.js';
import { looksLikeApiToken } from '../services/apiTokenService.js';
import { authService } from '../services/authService.js';
import {
  advanceSessionGeneration,
  bindSessionKey,
  classifyCredentialGeneration,
  createAuthSession,
  findSessionById,
  getValidSession,
  revokeAuthSession,
  sessionBindingMode,
  withinRotationGrace,
} from '../services/authSessionService.js';
import {
  IdentityConfirmationError,
  beginPasskeyIdentityConfirmation,
  confirmIdentityWithPasskey,
  confirmIdentityWithPassword,
  getIdentityConfirmationState,
  getIdentityConfirmationOptions,
  getIdentityConfirmationPolicy,
  setIdentityConfirmationPolicy,
} from '../services/identityConfirmationService.js';
import {
  hashClientIp,
  recordAuditEvent,
} from '../services/securityAuditService.js';
import {
  issueKeyChallenge,
  normalizeBindingKey,
  verifyKeyChallenge,
  verifyKeyProof,
} from '../services/sessionBindingService.js';
import {
  clearSessionCookie,
  readSessionCookie,
} from '../services/sessionCookieService.js';
import {
  describeSession,
  issueSessionCookie,
} from '../services/sessionResponseService.js';
import { PasskeyError } from '../services/webauthnService.js';
import { getClientIp } from '../utils/clientIp.js';
import { createLogger } from '../utils/logger.js';
import {
  isCredentialedOrigin,
  mayUseSessionCookie,
} from '../utils/requestOrigin.js';

const logger = createLogger('auth-session-routes');

const refuse = (
  res: express.Response,
  status: number,
  code: string,
  message: string
): void => {
  res.status(status).json({ success: false, code, message });
};

const sessionEnded = (req: express.Request, res: express.Response): void => {
  clearSessionCookie(req, res);
  refuse(
    res,
    401,
    AUTH_FAILURE_CODES.ended,
    'This session has been signed out'
  );
};

const crossOrigin = (res: express.Response): void =>
  refuse(
    res,
    403,
    AUTH_FAILURE_CODES.crossOrigin,
    'This request did not come from this site'
  );

/** The session row behind an authenticated request, or null for an API key. */
const sessionOf = async (
  req: AuthenticatedRequest
): Promise<StoredAuthSessionRecord | null> => {
  if (req.auth?.kind !== 'session') return null;
  const session = await getValidSession(req.auth.sessionId);
  return session && session.user_id === req.user?.userId ? session : null;
};

const cookieCredentialExpiry = (req: express.Request): number | null => {
  const credential = readSessionCookie(req);
  const payload = credential ? authService.verifyCookieToken(credential) : null;
  return payload?.exp ? payload.exp * 1000 : null;
};

const router = express.Router();

/**
 * The signed-in account and the state of its session. This is how the web
 * application learns whether it is signed in: it cannot read the cookie.
 */
router.get(
  '/session',
  generalAuthRateLimiter,
  authenticate,
  async (req: AuthenticatedRequest, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const [session, user] = await Promise.all([
        sessionOf(req),
        userModel.getUserById(req.user!.userId),
      ]);
      if (!session || !user || req.auth?.kind !== 'session') {
        sessionEnded(req, res);
        return;
      }
      const policy = await getIdentityConfirmationPolicy();
      res.json({
        success: true,
        data: {
          user,
          session: describeSession(
            session,
            req.auth.transport,
            req.auth.transport === 'cookie' ? cookieCredentialExpiry(req) : null
          ),
          identity: await getIdentityConfirmationState(session, policy),
        },
      });
    } catch (error) {
      logger.error('Session state error:', error);
      res
        .status(500)
        .json({ success: false, message: 'Internal server error' });
    }
  }
);

/**
 * Move a session from a token held by page script to the HttpOnly cookie.
 * The old session is revoked and a new one continues it: same sign-in
 * time, same absolute deadline. A copy of the old token, wherever it went,
 * stops working.
 */
router.post('/session/adopt', generalAuthRateLimiter, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const header = req.headers.authorization;
    const bearer =
      typeof header === 'string' && header.startsWith('Bearer ')
        ? header.substring(7).trim()
        : '';
    if (!bearer || looksLikeApiToken(bearer)) {
      res
        .status(400)
        .json({ success: false, message: 'A session token is required' });
      return;
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !isCredentialedOrigin(req, origin)) {
      crossOrigin(res);
      return;
    }
    const payload = authService.verifyToken(bearer);
    const previous = payload?.sid ? await getValidSession(payload.sid) : null;
    if (!payload || !previous || previous.user_id !== payload.userId) {
      refuse(
        res,
        401,
        AUTH_FAILURE_CODES.ended,
        'This session has been signed out'
      );
      return;
    }
    const user = await userModel.getUserById(previous.user_id);
    if (!user || user.status !== 'active') {
      refuse(
        res,
        401,
        AUTH_FAILURE_CODES.ended,
        'This session has been signed out'
      );
      return;
    }
    const session = await createAuthSession(
      user.id,
      {
        kind: previous.kind,
        ip: getClientIp(req),
        userAgent: req.headers['user-agent'],
      },
      previous.expires_at,
      {
        createdAt: previous.created_at,
        reauthenticatedAt: previous.reauthenticated_at,
        credentialsIssuedAt: Date.now(),
      }
    );
    await revokeAuthSession(previous.id, 'session-adopted');
    void recordAuditEvent({
      action: 'auth.session.adopt',
      result: 'success',
      actorUserId: user.id,
      targetType: 'auth-session',
      targetId: session.id,
      ipHash: hashClientIp(getClientIp(req)),
      details: { replaced: previous.id },
    });
    const description = issueSessionCookie(req, res, user, session);
    res.json({ success: true, data: { user, session: description } });
  } catch (error) {
    logger.error('Session adoption error:', error);
    res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

/**
 * Tie this browser session to a key the browser holds. Called without a
 * proof it returns a challenge; called with the public key and a signature
 * over that challenge it registers the key. A session keeps its first key.
 */
router.post(
  '/session/bind',
  generalAuthRateLimiter,
  authenticate,
  async (req: AuthenticatedRequest, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      if (req.auth?.kind !== 'session' || req.auth.transport !== 'cookie') {
        refuse(
          res,
          409,
          'BINDING_UNAVAILABLE',
          'Only a browser session can be bound to a key'
        );
        return;
      }
      if (sessionBindingMode() === 'off') {
        refuse(
          res,
          409,
          'BINDING_DISABLED',
          'Session key binding is switched off on this server'
        );
        return;
      }
      const session = await sessionOf(req);
      const user = await userModel.getUserById(req.user!.userId);
      if (!session || !user) {
        sessionEnded(req, res);
        return;
      }
      if (session.binding_key !== null) {
        refuse(
          res,
          409,
          'ALREADY_BOUND',
          'This session is already bound to a key'
        );
        return;
      }
      const { publicKey, challenge, signature } = req.body ?? {};
      if (challenge === undefined) {
        res.json({
          success: true,
          data: {
            challenge: issueKeyChallenge(
              session.id,
              session.token_generation,
              'bind'
            ),
          },
        });
        return;
      }
      const key = normalizeBindingKey(publicKey);
      if (
        !key ||
        !verifyKeyChallenge(challenge, {
          sessionId: session.id,
          generation: session.token_generation,
          purpose: 'bind',
        }) ||
        !verifyKeyProof(key, challenge, signature)
      ) {
        res.status(400).json({
          success: false,
          code: 'KEY_PROOF_INVALID',
          message: 'The key or its proof is not valid',
        });
        return;
      }
      if (!(await bindSessionKey(session.id, key))) {
        refuse(
          res,
          409,
          'ALREADY_BOUND',
          'This session is already bound to a key'
        );
        return;
      }
      const bound = await getValidSession(session.id);
      if (!bound) {
        sessionEnded(req, res);
        return;
      }
      void recordAuditEvent({
        action: 'auth.session.bind',
        result: 'success',
        actorUserId: user.id,
        targetType: 'auth-session',
        targetId: session.id,
      });
      const description = issueSessionCookie(req, res, user, bound);
      res.json({ success: true, data: { session: description } });
    } catch (error) {
      logger.error('Session binding error:', error);
      res
        .status(500)
        .json({ success: false, message: 'Internal server error' });
    }
  }
);

/**
 * Renew the cookie credential of a key-bound session. The credential in
 * the cookie may already have run out: the session row and a signature
 * from the browser key decide. Called without a proof it returns a
 * challenge. Renewing twice from the same credential gives the same
 * result, so a response lost on the way never costs the session.
 */
router.post('/session/rotate', generalAuthRateLimiter, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const credential = readSessionCookie(req);
    if (!credential) {
      refuse(
        res,
        401,
        AUTH_FAILURE_CODES.required,
        'No authorization token provided'
      );
      return;
    }
    if (!mayUseSessionCookie(req)) {
      crossOrigin(res);
      return;
    }
    const payload = authService.verifyCookieToken(credential, {
      allowExpired: true,
    });
    const session = payload?.sid ? await getValidSession(payload.sid) : null;
    if (!payload || !session || session.user_id !== payload.userId) {
      sessionEnded(req, res);
      return;
    }
    const user = await userModel.getUserById(session.user_id);
    if (!user || user.status !== 'active') {
      sessionEnded(req, res);
      return;
    }
    const generation = payload.gen ?? -1;
    const standing = classifyCredentialGeneration(session, generation);

    if (session.binding_key === null) {
      // An unbound session's credential lasts until the session deadline;
      // there is nothing to renew, only its validity to report.
      const stillValid =
        authService.verifyCookieToken(credential) !== null &&
        (standing === 'current' ||
          (standing === 'previous' && withinRotationGrace(session)));
      if (!stillValid) {
        sessionEnded(req, res);
        return;
      }
      res.json({
        success: true,
        data: {
          rotated: false,
          session: describeSession(
            session,
            'cookie',
            (payload.exp ?? 0) * 1000
          ),
        },
      });
      return;
    }

    if (standing === 'stale') {
      // Two or more renewals behind: this is not the browser that renews.
      void recordAuditEvent({
        action: 'auth.session.stale-credential',
        result: 'denied',
        actorUserId: session.user_id,
        targetType: 'auth-session',
        targetId: session.id,
        ipHash: hashClientIp(getClientIp(req)),
        details: {
          presentedGeneration: generation,
          currentGeneration: session.token_generation,
          during: 'renewal',
        },
      });
      sessionEnded(req, res);
      return;
    }

    const { challenge, signature } = req.body ?? {};
    if (challenge === undefined && signature === undefined) {
      res.json({
        success: true,
        data: {
          challenge: issueKeyChallenge(session.id, generation, 'rotate'),
        },
      });
      return;
    }
    if (
      !verifyKeyChallenge(challenge, {
        sessionId: session.id,
        generation,
        purpose: 'rotate',
      }) ||
      !verifyKeyProof(session.binding_key, challenge as string, signature)
    ) {
      void recordAuditEvent({
        action: 'auth.session.rotate',
        result: 'failure',
        actorUserId: session.user_id,
        targetType: 'auth-session',
        targetId: session.id,
        ipHash: hashClientIp(getClientIp(req)),
      });
      refuse(
        res,
        401,
        'KEY_PROOF_INVALID',
        'The session key proof is not valid'
      );
      return;
    }

    let current = session;
    if (standing === 'current') {
      const advanced = await advanceSessionGeneration(session.id, generation);
      const reread = await getValidSession(session.id);
      if (!reread) {
        sessionEnded(req, res);
        return;
      }
      if (!advanced && reread.token_generation !== generation + 1) {
        refuse(
          res,
          401,
          AUTH_FAILURE_CODES.credentialStale,
          'The session credential was replaced and must be renewed'
        );
        return;
      }
      current = reread;
    }
    // 'previous': the renewal already happened and its answer was lost.
    // The key proof shows this is the same browser, so it receives the
    // current credential again.
    const description = issueSessionCookie(req, res, user, current);
    res.json({
      success: true,
      data: { rotated: true, session: description },
    });
  } catch (error) {
    logger.error('Session renewal error:', error);
    res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

/**
 * Sign out. The session is revoked on the server, so its credential stops
 * working everywhere, and this works even when the credential in hand has
 * already expired.
 */
router.post('/logout', generalAuthRateLimiter, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const header = req.headers.authorization;
    let claims: { sid?: string; userId: string } | null = null;
    if (typeof header === 'string' && header.startsWith('Bearer ')) {
      const bearer = header.substring(7).trim();
      if (looksLikeApiToken(bearer)) {
        res.status(403).json({
          success: false,
          code: AUTH_FAILURE_CODES.tokenScope,
          message: 'This route cannot be used with an API token',
        });
        return;
      }
      claims = authService.verifyToken(bearer);
    } else {
      const credential = readSessionCookie(req);
      if (credential) {
        // Another site must not be able to sign this browser out.
        if (!mayUseSessionCookie(req)) {
          crossOrigin(res);
          return;
        }
        claims = authService.verifyCookieToken(credential, {
          allowExpired: true,
        });
      }
    }
    if (claims?.sid) {
      const session = await findSessionById(claims.sid);
      if (
        session &&
        session.user_id === claims.userId &&
        session.revoked_at === null
      ) {
        await revokeAuthSession(session.id, session.user_id);
      }
    }
    void recordAuditEvent({
      action: 'auth.logout',
      result: 'success',
      actorUserId: claims?.userId ?? null,
    });
    clearSessionCookie(req, res);
    res.json({ success: true, message: 'Logged out successfully' });
  } catch (error) {
    logger.error('Logout error:', error);
    res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

const handleConfirmationFailure = (
  req: express.Request,
  res: express.Response,
  error: unknown
): void => {
  if (error instanceof IdentityConfirmationError) {
    if (error.sessionRevoked) clearSessionCookie(req, res);
    res.status(error.statusCode).json({
      success: false,
      ...(error.sessionRevoked ? { code: AUTH_FAILURE_CODES.ended } : {}),
      message: error.message,
    });
    return;
  }
  if (error instanceof PasskeyError) {
    res
      .status(error.statusCode)
      .json({ success: false, message: error.message });
    return;
  }
  logger.error('Identity confirmation error:', error);
  res.status(500).json({ success: false, message: 'Internal server error' });
};

const confirmationState = async (session: StoredAuthSessionRecord) => {
  const policy = await getIdentityConfirmationPolicy();
  return {
    ...(await getIdentityConfirmationState(session, policy)),
    ...(await getIdentityConfirmationOptions(session.user_id, session.kind)),
  };
};

/** Whether this session may perform a sensitive action right now. */
router.get(
  '/identity-confirmation',
  generalAuthRateLimiter,
  authenticate,
  async (req: AuthenticatedRequest, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const session = await sessionOf(req);
      if (!session) {
        sessionEnded(req, res);
        return;
      }
      res.json({ success: true, data: await confirmationState(session) });
    } catch (error) {
      handleConfirmationFailure(req, res, error);
    }
  }
);

/** Confirm with the account password, and the authenticator code if any. */
router.post(
  '/identity-confirmation',
  identityConfirmationRateLimiter,
  authenticate,
  async (req: AuthenticatedRequest, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const session = await sessionOf(req);
      if (!session) {
        sessionEnded(req, res);
        return;
      }
      await confirmIdentityWithPassword(
        { session, ipHash: hashClientIp(getClientIp(req)) },
        { password: req.body?.password, code: req.body?.code }
      );
      const confirmed = await getValidSession(session.id);
      if (!confirmed) {
        sessionEnded(req, res);
        return;
      }
      res.json({ success: true, data: await confirmationState(confirmed) });
    } catch (error) {
      handleConfirmationFailure(req, res, error);
    }
  }
);

/** Ceremony options for confirming with one of the account's passkeys. */
router.post(
  '/identity-confirmation/passkey-options',
  identityConfirmationRateLimiter,
  authenticate,
  async (req: AuthenticatedRequest, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const session = await sessionOf(req);
      if (!session) {
        sessionEnded(req, res);
        return;
      }
      res.json({
        success: true,
        data: await beginPasskeyIdentityConfirmation(
          { session },
          req.headers.host ?? ''
        ),
      });
    } catch (error) {
      handleConfirmationFailure(req, res, error);
    }
  }
);

/** Confirm with a passkey assertion. */
router.post(
  '/identity-confirmation/passkey',
  identityConfirmationRateLimiter,
  authenticate,
  async (req: AuthenticatedRequest, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const session = await sessionOf(req);
      if (!session) {
        sessionEnded(req, res);
        return;
      }
      await confirmIdentityWithPasskey(
        { session, ipHash: hashClientIp(getClientIp(req)) },
        req.body ?? {},
        req.headers.host ?? ''
      );
      const confirmed = await getValidSession(session.id);
      if (!confirmed) {
        sessionEnded(req, res);
        return;
      }
      res.json({ success: true, data: await confirmationState(confirmed) });
    } catch (error) {
      handleConfirmationFailure(req, res, error);
    }
  }
);

/** The instance policy for identity confirmation (administrators). */
router.get(
  '/identity-confirmation/policy',
  generalAuthRateLimiter,
  authenticate,
  requireAdmin,
  async (_req: AuthenticatedRequest, res) => {
    try {
      res.json({
        success: true,
        data: await getIdentityConfirmationPolicy(),
      });
    } catch (error) {
      handleConfirmationFailure(_req, res, error);
    }
  }
);

/**
 * Change the policy. The gate applies the policy as it stands, so an
 * administrator must confirm their identity before relaxing it.
 */
router.put(
  '/identity-confirmation/policy',
  generalAuthRateLimiter,
  authenticate,
  requireAdmin,
  requireIdentityConfirmation(),
  async (req: AuthenticatedRequest, res) => {
    try {
      const { mode, windowSeconds } = req.body ?? {};
      if (mode === undefined && windowSeconds === undefined) {
        res.status(400).json({
          success: false,
          message: 'Provide a mode, a window, or both',
        });
        return;
      }
      const policy = await setIdentityConfirmationPolicy({
        ...(mode !== undefined ? { mode } : {}),
        ...(windowSeconds !== undefined ? { windowSeconds } : {}),
      });
      void recordAuditEvent({
        action: 'admin.identity-confirmation.policy',
        result: 'success',
        actorUserId: req.user!.userId,
        details: { mode: policy.mode, windowSeconds: policy.windowSeconds },
      });
      res.json({ success: true, data: policy });
    } catch (error) {
      handleConfirmationFailure(req, res, error);
    }
  }
);

export default router;
