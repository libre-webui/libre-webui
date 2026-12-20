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

import { Request, Response, NextFunction } from 'express';
import { userModel } from '../models/userModel.js';
import { authService, AuthTokenPayload } from '../services/authService.js';
import {
  UNBOUND_SESSION_GRACE_MS,
  bearerSessionsEnabled,
  classifyCredentialGeneration,
  getValidSession,
  sessionBindingMode,
  touchSessionThrottled,
  withinRotationGrace,
} from '../services/authSessionService.js';
import {
  ApiTokenRateLimitError,
  ApiTokenRateLimitUnavailableError,
  ApiTokenScopeError,
  assertTokenAllowsPath,
  consumeApiTokenRateLimit,
  looksLikeApiToken,
  resolveApiToken,
  routedPathOf,
  touchApiTokenUse,
  type ApiTokenScope,
} from '../services/apiTokenService.js';
import { recordAuditEvent } from '../services/securityAuditService.js';
import {
  clearSessionCookie,
  readSessionCookie,
} from '../services/sessionCookieService.js';
import type { StoredAuthSessionRecord } from '../persistence/index.js';
import { createLogger } from '../utils/logger.js';
import { mayUseSessionCookie } from '../utils/requestOrigin.js';
import { authorize, type FeatureId } from '../services/authorizationService.js';

const logger = createLogger('middleware:auth');

/** How the request was authenticated; set alongside `req.user`. */
export type AuthContext =
  | {
      kind: 'session';
      sessionId: string;
      /** `cookie` for a browser session, `bearer` for a native client. */
      transport: 'cookie' | 'bearer';
      /** The session's absolute deadline, in epoch milliseconds. */
      expiresAt: number;
    }
  | { kind: 'api-token'; tokenId: string; scopes: ApiTokenScope[] };

// Extend Request interface to include user
export interface AuthenticatedRequest extends Request {
  user?: AuthTokenPayload;
  auth?: AuthContext;
}

/**
 * Why a request was not authenticated. Every refusal carries a code, so a
 * client can tell a session that is over apart from a credential that only
 * needs renewing, without guessing from the status alone.
 */
export const AUTH_FAILURE_CODES = {
  /** No credential was presented. */
  required: 'AUTH_REQUIRED',
  /** The session is revoked, expired, idle, or the credential is not valid. */
  ended: 'SESSION_ENDED',
  /** A key-bound session's short-lived credential ran out; renew it. */
  credentialExpired: 'CREDENTIAL_EXPIRED',
  /** The credential was replaced by a renewal; renew with the browser key. */
  credentialStale: 'CREDENTIAL_STALE',
  /** Session tokens in an Authorization header are switched off. */
  bearerDisabled: 'BEARER_DISABLED',
  /** A cookie request did not come from this site. */
  crossOrigin: 'CROSS_ORIGIN_REQUEST',
  /** The account exists but is not approved yet. */
  pending: 'ACCOUNT_PENDING',
  /** An API key is invalid, expired, or revoked. */
  apiToken: 'API_TOKEN_INVALID',
  tokenScope: 'TOKEN_SCOPE',
  rateLimited: 'RATE_LIMITED',
  /** Authentication could not be checked; nothing was allowed. */
  unavailable: 'AUTH_UNAVAILABLE',
} as const;

interface Refusal {
  ok: false;
  status: 401 | 403 | 429 | 503;
  code: string;
  message: string;
  /** The session cookie can never work again and should be removed. */
  clearCookie?: boolean;
}

interface Admission {
  ok: true;
  user: AuthTokenPayload;
  auth: AuthContext;
}

type Resolution = Admission | Refusal;

const refuse = (
  status: Refusal['status'],
  code: string,
  message: string,
  clearCookie = false
): Refusal => ({ ok: false, status, code, message, clearCookie });

const sessionEnded = (clearCookie: boolean): Refusal =>
  refuse(
    401,
    AUTH_FAILURE_CODES.ended,
    'This session has been signed out',
    clearCookie
  );

const STALE_AUDIT_INTERVAL_MS = 60_000;
const staleCredentialReports = new Map<string, number>();

/**
 * A credential older than the one a renewal replaced is either a tab that
 * missed a renewal or a copy used somewhere else. Record it, at most once a
 * minute per session, so an operator can see a copied cookie being tried.
 */
const reportStaleCredential = (
  session: StoredAuthSessionRecord,
  generation: number
): void => {
  const now = Date.now();
  const last = staleCredentialReports.get(session.id);
  if (last !== undefined && now - last < STALE_AUDIT_INTERVAL_MS) return;
  if (staleCredentialReports.size >= 1_000) staleCredentialReports.clear();
  staleCredentialReports.set(session.id, now);
  void recordAuditEvent({
    action: 'auth.session.stale-credential',
    result: 'denied',
    actorUserId: session.user_id,
    targetType: 'auth-session',
    targetId: session.id,
    details: {
      presentedGeneration: generation,
      currentGeneration: session.token_generation,
    },
  });
};

/** Resolve the account behind a usable session, fresh from the database. */
const admitSession = async (
  session: StoredAuthSessionRecord,
  transport: 'cookie' | 'bearer'
): Promise<Resolution> => {
  const account = await userModel.getUserById(session.user_id);
  if (!account) return sessionEnded(transport === 'cookie');
  if (account.status !== 'active') {
    return refuse(
      403,
      AUTH_FAILURE_CODES.pending,
      'Your account is waiting for administrator approval'
    );
  }
  await touchSessionThrottled(session);
  return {
    ok: true,
    // Identity and role come from the database on every request: a deleted
    // account is refused above and a role change takes effect at once.
    user: {
      userId: account.id,
      username: account.username,
      role: account.role,
      sid: session.id,
      exp: Math.floor(session.expires_at / 1000),
    },
    auth: {
      kind: 'session',
      sessionId: session.id,
      transport,
      expiresAt: session.expires_at,
    },
  };
};

const resolveBearerSession = async (token: string): Promise<Resolution> => {
  if (!bearerSessionsEnabled()) {
    return refuse(
      401,
      AUTH_FAILURE_CODES.bearerDisabled,
      'Session tokens are not accepted in an Authorization header on this server'
    );
  }
  const payload = authService.verifyToken(token);
  if (!payload?.sid) return sessionEnded(false);
  const session = await getValidSession(payload.sid);
  if (!session || session.user_id !== payload.userId) {
    return sessionEnded(false);
  }
  return admitSession(session, 'bearer');
};

const resolveCookieSession = async (
  req: Request,
  credential: string
): Promise<Resolution> => {
  // The browser attaches the cookie by itself, so the request must first show
  // it was made by this site. This runs before any signature or database
  // work: a cross-site request learns nothing about the session.
  if (!mayUseSessionCookie(req)) {
    return refuse(
      403,
      AUTH_FAILURE_CODES.crossOrigin,
      'This request did not come from this site'
    );
  }
  const payload = authService.verifyCookieToken(credential);
  if (!payload?.sid) {
    const expired = authService.verifyCookieToken(credential, {
      allowExpired: true,
    });
    return expired
      ? refuse(
          401,
          AUTH_FAILURE_CODES.credentialExpired,
          'The session credential has expired and must be renewed'
        )
      : sessionEnded(true);
  }
  const session = await getValidSession(payload.sid);
  if (!session || session.user_id !== payload.userId) {
    return sessionEnded(true);
  }
  const generation = classifyCredentialGeneration(session, payload.gen ?? -1);
  if (
    generation === 'stale' ||
    (generation === 'previous' && !withinRotationGrace(session))
  ) {
    reportStaleCredential(session, payload.gen ?? -1);
    return refuse(
      401,
      AUTH_FAILURE_CODES.credentialStale,
      'The session credential was replaced and must be renewed'
    );
  }
  if (
    sessionBindingMode() === 'required' &&
    session.binding_key === null &&
    Date.now() - Math.max(session.created_at, session.rotated_at ?? 0) >
      UNBOUND_SESSION_GRACE_MS
  ) {
    return sessionEnded(true);
  }
  return admitSession(session, 'cookie');
};

const resolveApiTokenRequest = async (
  req: Request,
  bearer: string
): Promise<Resolution> => {
  const record = await resolveApiToken(bearer);
  if (!record) {
    return refuse(
      401,
      AUTH_FAILURE_CODES.apiToken,
      'Invalid or expired API token'
    );
  }
  let scopes: ApiTokenScope[];
  try {
    // Judged on the path the router matched, never on the request target as
    // the client spelled it.
    scopes = assertTokenAllowsPath(record, routedPathOf(req));
    await consumeApiTokenRateLimit(record.id);
  } catch (error) {
    if (error instanceof ApiTokenScopeError) {
      return refuse(403, AUTH_FAILURE_CODES.tokenScope, error.message);
    }
    if (error instanceof ApiTokenRateLimitError) {
      return refuse(
        429,
        AUTH_FAILURE_CODES.rateLimited,
        'API token rate limit exceeded'
      );
    }
    if (error instanceof ApiTokenRateLimitUnavailableError) {
      return refuse(
        503,
        AUTH_FAILURE_CODES.unavailable,
        'API token rate limiting is temporarily unavailable'
      );
    }
    throw error;
  }
  const account = await userModel.getUserById(record.user_id);
  if (!account || account.status !== 'active') {
    return refuse(
      401,
      AUTH_FAILURE_CODES.apiToken,
      'The account for this token is not active'
    );
  }
  await touchApiTokenUse(record);
  return {
    ok: true,
    user: {
      userId: account.id,
      username: account.username,
      role: account.role,
    },
    auth: { kind: 'api-token', tokenId: record.id, scopes },
  };
};

const resolutions = new WeakMap<Request, Promise<Resolution>>();

const resolveUncached = async (req: Request): Promise<Resolution> => {
  const header = req.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    // An Authorization header is set by the caller's own code, never by the
    // browser on its own, so the origin rule for cookies does not apply.
    const bearer = header.substring(7).trim();
    if (looksLikeApiToken(bearer)) return resolveApiTokenRequest(req, bearer);
    return resolveBearerSession(bearer);
  }
  const cookie = readSessionCookie(req);
  if (cookie) return resolveCookieSession(req, cookie);
  return refuse(
    401,
    AUTH_FAILURE_CODES.required,
    'No authorization token provided'
  );
};

/**
 * Who is making this request. The answer is computed once per request and
 * shared by every middleware that asks, so an API key is counted against its
 * rate limit once however many layers check it.
 */
const resolve = (req: Request): Promise<Resolution> => {
  let pending = resolutions.get(req);
  if (!pending) {
    pending = resolveUncached(req).catch(error => {
      logger.error('Authentication error:', error);
      // A failure to check is a refusal, never an admission.
      return refuse(
        503,
        AUTH_FAILURE_CODES.unavailable,
        'Authentication is temporarily unavailable'
      );
    });
    resolutions.set(req, pending);
  }
  return pending;
};

/**
 * Authentication middleware. Accepts, in this order: a scoped API key or a
 * session token in the Authorization header, then the browser session cookie.
 */
export const authenticate = async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  const resolution = await resolve(req);
  if (!resolution.ok) {
    if (resolution.clearCookie) clearSessionCookie(req, res);
    res.set('Cache-Control', 'no-store');
    res.status(resolution.status).json({
      success: false,
      code: resolution.code,
      message: resolution.message,
    });
    return;
  }
  req.user = resolution.user;
  req.auth = resolution.auth;
  next();
};

/**
 * Feature-gate middleware: the actor must pass the central authorization
 * check for `use` on the given feature. Backend enforcement mirrors any UI
 * hiding; administrators always pass by role.
 */
export const requireFeature =
  (featureId: FeatureId) =>
  async (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    if (!req.user) {
      res.status(401).json({
        success: false,
        code: AUTH_FAILURE_CODES.required,
        message: 'Authentication required',
      });
      return;
    }
    try {
      const decision = await authorize(
        { userId: req.user.userId, role: req.user.role },
        'use',
        { type: 'feature', id: featureId }
      );
      if (!decision.allowed) {
        res.status(403).json({
          success: false,
          message: 'This feature is restricted to administrators',
        });
        return;
      }
      next();
    } catch (error) {
      next(error);
    }
  };

/** Administrators only, judged from the account's current database row. */
export const requireAdmin = async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  if (!req.user) {
    res.status(403).json({
      success: false,
      message: 'Admin access required',
    });
    return;
  }

  // An API token needs the admin scope in addition to the admin role.
  if (req.auth?.kind === 'api-token' && !req.auth.scopes.includes('admin')) {
    res.status(403).json({
      success: false,
      code: 'TOKEN_SCOPE',
      message: "This API token is missing the 'admin' scope",
    });
    return;
  }

  try {
    const currentUser = await userModel.getUserById(req.user.userId);
    if (
      !currentUser ||
      currentUser.status !== 'active' ||
      currentUser.role !== 'admin'
    ) {
      res.status(403).json({
        success: false,
        message: 'Admin access required',
      });
      return;
    }

    // Authorization follows current database state rather than the role cached
    // in a still-valid JWT, so demotion or deletion takes effect immediately.
    req.user = {
      ...req.user,
      username: currentUser.username,
      role: currentUser.role,
    };
    next();
  } catch (error) {
    logger.error('Admin authorization error:', error);
    res.status(500).json({
      success: false,
      message: 'Authorization check failed',
    });
  }
};

/**
 * Optional authentication: identify the caller when the credential passes
 * every check `authenticate` makes, and continue anonymously otherwise. A
 * credential that would be refused is never partly honoured.
 */
export const optionalAuth = async (
  req: AuthenticatedRequest,
  _res: Response,
  next: NextFunction
): Promise<void> => {
  const resolution = await resolve(req);
  if (resolution.ok) {
    req.user = resolution.user;
    req.auth = resolution.auth;
  }
  next();
};
