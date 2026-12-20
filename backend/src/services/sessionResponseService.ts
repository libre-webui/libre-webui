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
 * How a sign-in hands its session to the client.
 *
 * The web application receives the session as an HttpOnly cookie and no
 * token at all, so nothing script in the page can read is ever worth
 * stealing. A native client, which has no cookie jar tied to a page, asks
 * for nothing special and receives the token in the response body.
 */

import type { Request, Response } from 'express';
import type { UserPublic } from '../models/userModel.js';
import type { StoredAuthSessionRecord } from '../persistence/index.js';
import { AUTH_FAILURE_CODES } from '../middleware/auth.js';
import { isCredentialedOrigin, isOwnOrigin } from '../utils/requestOrigin.js';
import { authService } from './authService.js';
import {
  bearerSessionsEnabled,
  getValidSession,
  revokeAuthSession,
  sessionBindingMode,
  sessionIdleTimeoutMs,
  type SessionBindingMode,
} from './authSessionService.js';
import {
  isWebClient,
  readSessionCookie,
  setSessionCookie,
} from './sessionCookieService.js';

export interface SessionDescription {
  transport: 'cookie' | 'bearer';
  /** The absolute deadline: the session ends here whatever happens. */
  expiresAt: string;
  /** The session also ends after this long without use; null when off. */
  idleTimeoutSeconds: number | null;
  /** When the cookie credential must be renewed; null for a bearer token. */
  credentialExpiresAt: string | null;
  /** Whether the session is tied to a key held by this browser. */
  bound: boolean;
  binding: SessionBindingMode;
}

export const describeSession = (
  session: Pick<StoredAuthSessionRecord, 'expires_at' | 'binding_key'>,
  transport: 'cookie' | 'bearer',
  credentialExpiresAt: number | null
): SessionDescription => {
  const idle = sessionIdleTimeoutMs();
  return {
    transport,
    expiresAt: new Date(session.expires_at).toISOString(),
    idleTimeoutSeconds: idle === null ? null : Math.floor(idle / 1000),
    credentialExpiresAt:
      credentialExpiresAt === null
        ? null
        : new Date(credentialExpiresAt).toISOString(),
    bound: session.binding_key !== null,
    binding: sessionBindingMode(),
  };
};

/** Mint the cookie credential for a session and attach it to the response. */
export const issueSessionCookie = (
  req: Request,
  res: Response,
  user: UserPublic,
  session: StoredAuthSessionRecord
): SessionDescription => {
  const credential = authService.generateCookieToken(user, session);
  setSessionCookie(req, res, credential.token, session.expires_at);
  return describeSession(session, 'cookie', credential.expiresAt);
};

/**
 * A browser that signs in while it still holds another session is replacing
 * it. End the old one: nothing can reach it once its cookie is overwritten,
 * and a session nobody can sign out of must not linger.
 */
const retireReplacedCookieSession = async (
  req: Request,
  newSessionId: string
): Promise<void> => {
  const previous = readSessionCookie(req);
  if (!previous) return;
  const payload = authService.verifyCookieToken(previous, {
    allowExpired: true,
  });
  if (!payload?.sid || payload.sid === newSessionId) return;
  await revokeAuthSession(payload.sid, 'replaced-by-sign-in').catch(
    () => false
  );
};

export interface SignedInResponse {
  user: UserPublic;
  /** The bearer token minted for the new session. */
  token: string;
  /** Extra members for the response body, such as recovery codes. */
  extra?: Record<string, unknown>;
  /**
   * The flow only exists in a browser (it arrived through a redirect and a
   * transfer cookie), so a page on this server's own origin never receives
   * a token from it, whatever the page says about itself.
   */
  browserOnly?: boolean;
}

/** Answer a completed sign-in. */
export const sendSignedIn = async (
  req: Request,
  res: Response,
  input: SignedInResponse
): Promise<void> => {
  res.set('Cache-Control', 'no-store');
  const requestOrigin = req.headers.origin;
  // An interface served from another origin never holds this server's
  // cookie: it keeps signing in with a token, as a native client does.
  const fromAnotherOrigin =
    typeof requestOrigin === 'string' && !isOwnOrigin(req, requestOrigin);
  const useCookie =
    isWebClient(req) ||
    !bearerSessionsEnabled() ||
    (input.browserOnly === true && !fromAnotherOrigin);
  const systemInfo = await authService.getSystemInfo(input.user.role);
  if (!useCookie) {
    res.json({
      success: true,
      data: {
        user: input.user,
        token: input.token,
        systemInfo,
        ...input.extra,
      },
    });
    return;
  }

  const payload = authService.verifyToken(input.token);
  const session = payload?.sid ? await getValidSession(payload.sid) : null;
  if (!session || session.user_id !== input.user.id) {
    res.status(500).json({ success: false, message: 'Internal server error' });
    return;
  }
  // A page on another site must not be able to sign this browser in to an
  // account of its choosing.
  const origin = req.headers.origin;
  if (origin !== undefined && !isCredentialedOrigin(req, origin)) {
    await revokeAuthSession(session.id, 'cross-origin-sign-in');
    res.status(403).json({
      success: false,
      code: AUTH_FAILURE_CODES.crossOrigin,
      message: 'This request did not come from this site',
    });
    return;
  }
  await retireReplacedCookieSession(req, session.id);
  const description = issueSessionCookie(req, res, input.user, session);
  res.json({
    success: true,
    data: {
      user: input.user,
      systemInfo,
      session: description,
      ...input.extra,
    },
  });
};
