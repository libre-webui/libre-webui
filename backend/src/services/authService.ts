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

import jwt, { type SignOptions } from 'jsonwebtoken';
import { userModel, UserPublic } from '../models/userModel.js';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { createHmac, randomBytes } from 'crypto';
import { turnstileService, TurnstilePublicConfig } from './turnstileService.js';
import { getAgentCliModelsEnabled } from './agentAccessService.js';
import {
  getStrandsAccessMode,
  type StrandsAccessMode,
} from './strandsAccessService.js';
import {
  getDefaultTheme,
  type ThemePreference,
} from './appearanceSettingsService.js';
import { getOllamaRuntimeSettings } from './ollamaSettingsService.js';
import {
  canCreateLocalAccount,
  isPublicRegistrationEnabled,
} from './registrationPolicy.js';
import { createLogger } from '../utils/logger.js';
import { validatePasswordStrength } from '../utils/hash.js';
import { getPersistence } from '../persistence/index.js';
import { encryptionService } from './encryptionService.js';

const logger = createLogger('services:auth-service');

/**
 * Whether any user has a registered passkey. Drives the passkey sign-in
 * affordance on the login screen: with zero credentials in the system the
 * button can never succeed, so it is not shown. Fails open to `false`.
 */
const anyPasskeysRegistered = async (): Promise<boolean> => {
  try {
    const count =
      await getPersistence(
        encryptionService
      ).repositories.security.webauthnCredentials.countAll();
    return count > 0;
  } catch (error) {
    logger.warn('Failed to count passkeys for system info', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Read version from package.json
let packageVersion = '0.1.0';
try {
  const packageJsonPath = join(__dirname, '..', '..', 'package.json');
  const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
  packageVersion = packageJson.version;
} catch (_error) {
  logger.warn('Could not read version from package.json, using default');
}

// Generate or use JWT secret - never use hardcoded secrets in production
export const JWT_SECRET =
  process.env.JWT_SECRET ||
  (() => {
    const generatedSecret = randomBytes(64).toString('hex');
    logger.warn(
      '⚠️  JWT_SECRET not provided - generated random secret for this session'
    );
    logger.warn(
      '🔒 For production, set JWT_SECRET environment variable to persist sessions across restarts'
    );
    return generatedSecret;
  })();

// A short secret can be guessed offline by anyone holding one signed token.
// Changing the secret signs every session out, so a weak one is reported
// loudly here and left for the operator to replace at a time of their choice.
if (process.env.JWT_SECRET && process.env.JWT_SECRET.trim().length < 32) {
  logger.warn(
    'JWT_SECRET is shorter than 32 characters. Replace it with a long random value, for example the output of "openssl rand -hex 64".'
  );
}

const LIFETIME_UNIT_MS: Record<string, number> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000,
  y: 365 * 86_400_000,
};

/** The longest a session may live, whatever JWT_EXPIRES_IN asks for. */
export const MAXIMUM_SESSION_LIFETIME_MS = 90 * 86_400_000;
const DEFAULT_SESSION_LIFETIME = '7d';

const lifetimeToMs = (lifetime: SignOptions['expiresIn']): number | null => {
  if (typeof lifetime === 'number') return lifetime * 1000;
  const match = /^(\d+)(ms|s|m|h|d|w|y)$/i.exec(String(lifetime ?? ''));
  if (!match) return null;
  return (
    Number.parseInt(match[1], 10) * LIFETIME_UNIT_MS[match[2].toLowerCase()]
  );
};

/**
 * Read JWT_EXPIRES_IN, the absolute lifetime of a session. A value that
 * cannot be read, is zero, or exceeds the maximum never yields a session
 * that outlives the maximum: unreadable and zero values fall back to seven
 * days, and longer values are shortened to the maximum.
 */
export const parseJwtLifetime = (
  value = process.env.JWT_EXPIRES_IN
): SignOptions['expiresIn'] => {
  const normalized = value?.trim();
  if (!normalized) return DEFAULT_SESSION_LIFETIME;
  const candidate: SignOptions['expiresIn'] | null = /^\d+$/.test(normalized)
    ? Number.parseInt(normalized, 10)
    : /^\d+(?:ms|s|m|h|d|w|y)$/i.test(normalized)
      ? (normalized as SignOptions['expiresIn'])
      : null;
  const milliseconds = candidate === null ? null : lifetimeToMs(candidate);
  if (
    candidate === null ||
    milliseconds === null ||
    !Number.isSafeInteger(milliseconds) ||
    milliseconds < 1000
  ) {
    logger.warn(
      `Ignoring invalid JWT_EXPIRES_IN value "${normalized}"; using ${DEFAULT_SESSION_LIFETIME}.`
    );
    return DEFAULT_SESSION_LIFETIME;
  }
  if (milliseconds > MAXIMUM_SESSION_LIFETIME_MS) {
    logger.warn(
      `JWT_EXPIRES_IN value "${normalized}" exceeds the 90 day maximum; using 90d.`
    );
    return '90d';
  }
  return candidate;
};

export const JWT_EXPIRES_IN = parseJwtLifetime();

/** The configured session lifetime in milliseconds. */
export const jwtLifetimeMs = (
  lifetime: SignOptions['expiresIn'] = JWT_EXPIRES_IN
): number => lifetimeToMs(lifetime) ?? 7 * 86_400_000;

/**
 * Session tokens are HS256 only. Naming the algorithm on both sides means a
 * token can never choose how it is verified.
 */
const SESSION_TOKEN_ALGORITHM = 'HS256' as const;

/**
 * The cookie credential is signed with its own key, derived from the session
 * secret. A cookie credential therefore never verifies as a bearer token, and
 * a bearer token never verifies as a cookie credential, on any replica.
 */
const COOKIE_TOKEN_SECRET = createHmac('sha256', JWT_SECRET)
  .update('libre-webui:session-cookie:v1')
  .digest('hex');

/** How long a cookie credential of a key-bound session stays valid. */
export const BOUND_COOKIE_TOKEN_LIFETIME_MS = 30 * 60 * 1000;

export interface AuthTokenPayload {
  userId: string;
  username: string;
  role: 'admin' | 'user';
  /** Server-side auth session id. A token without one is not accepted. */
  sid?: string;
  /** Cookie credentials only: the session generation they were minted for. */
  gen?: number;
  iat?: number;
  exp?: number;
}

/** The parts of a session row a cookie credential is minted from. */
export interface CookieTokenSession {
  id: string;
  expires_at: number;
  token_generation: number;
  binding_key: string | null;
}

export interface SessionMetadata {
  kind: string;
  ip?: string | undefined;
  userAgent?: string | undefined;
}

export type AuthResult =
  | { status: 'authenticated'; user: UserPublic; token: string }
  | { status: 'pending'; user: UserPublic }
  | {
      status: 'mfa';
      user: UserPublic;
      /** verify = complete an existing second factor; enroll = policy-forced setup. */
      requirement: 'verify' | 'enroll';
      challengeToken: string;
    };

export interface SystemInfo {
  requiresAuth: boolean;
  hasUsers: boolean;
  userCount: number;
  signupEnabled: boolean;
  agentCliModelsEnabled: boolean;
  /** Who may use the embedded Strands agent engine. */
  strandsAccess: StrandsAccessMode;
  /** True when at least one passkey is registered system-wide. */
  passkeysInUse: boolean;
  /** False when the admin disabled the Ollama provider entirely. */
  ollamaEnabled: boolean;
  version?: string;
  turnstile: TurnstilePublicConfig;
  /** Administrator-chosen theme for the sign-in page and new accounts. */
  defaultTheme: ThemePreference;
}

export class AuthService {
  /**
   * Mint the bearer token for a server-side session. The token carries the
   * session id as `sid`, which is what makes it revocable.
   */
  generateToken(user: UserPublic, sessionId: string): string {
    if (user.status !== 'active') {
      throw new Error('Cannot create a session for an inactive account');
    }
    if (!sessionId) {
      throw new Error('A session token needs a server-side session');
    }

    const payload = {
      userId: user.id,
      username: user.username,
      role: user.role,
      sid: sessionId,
    };

    return jwt.sign(payload, JWT_SECRET, {
      algorithm: SESSION_TOKEN_ALGORITHM,
      expiresIn: JWT_EXPIRES_IN,
    });
  }

  /**
   * Mint the cookie credential for a session. It never outlives the session's
   * absolute deadline. A key-bound session gets a short-lived credential that
   * only its browser can renew; an unbound one lasts until the deadline.
   */
  generateCookieToken(
    user: UserPublic,
    session: CookieTokenSession,
    now = Date.now()
  ): { token: string; expiresAt: number } {
    if (user.status !== 'active') {
      throw new Error('Cannot create a session for an inactive account');
    }
    const expiresAt = session.binding_key
      ? Math.min(session.expires_at, now + BOUND_COOKIE_TOKEN_LIFETIME_MS)
      : session.expires_at;
    if (expiresAt <= now) {
      throw new Error('Cannot mint a credential for an expired session');
    }
    const token = jwt.sign(
      {
        userId: user.id,
        username: user.username,
        role: user.role,
        sid: session.id,
        gen: session.token_generation,
        exp: Math.floor(expiresAt / 1000),
      },
      COOKIE_TOKEN_SECRET,
      { algorithm: SESSION_TOKEN_ALGORITHM }
    );
    return { token, expiresAt };
  }

  /**
   * Create a server-side auth session and mint the JWT bound to it. All
   * login paths (password, signup bootstrap, OAuth, OIDC) issue through
   * here so every new token is revocable from the session inventory.
   */
  async issueSession(
    user: UserPublic,
    metadata: SessionMetadata,
    options: { reauthenticatedAt?: number | null } = {}
  ): Promise<string> {
    const { createAuthSession } = await import('./authSessionService.js');
    const session = await createAuthSession(
      user.id,
      metadata,
      Date.now() + jwtLifetimeMs(),
      { reauthenticatedAt: options.reauthenticatedAt ?? null }
    );
    return this.generateToken(user, session.id);
  }

  private verifyWith(
    token: string,
    secret: string,
    ignoreExpiration: boolean
  ): AuthTokenPayload | null {
    try {
      const payload = jwt.verify(token, secret, {
        algorithms: [SESSION_TOKEN_ALGORITHM],
        ignoreExpiration,
      });
      if (
        !payload ||
        typeof payload !== 'object' ||
        typeof (payload as AuthTokenPayload).userId !== 'string' ||
        typeof (payload as AuthTokenPayload).sid !== 'string' ||
        !(payload as AuthTokenPayload).sid
      ) {
        // A token that names no server-side session cannot be revoked, so it
        // is not a session token.
        return null;
      }
      return payload as AuthTokenPayload;
    } catch (error) {
      // Expired/invalid tokens are an expected, routine condition (e.g. a stale
      // token left in the browser), so return null quietly. Only surface
      // genuinely unexpected failures, and without dumping a full stack trace.
      if (!(error instanceof jwt.JsonWebTokenError)) {
        logger.error(
          'Unexpected token verification error:',
          error instanceof Error ? error.message : error
        );
      }
      return null;
    }
  }

  /** Verify a bearer session token. */
  verifyToken(token: string): AuthTokenPayload | null {
    return this.verifyWith(token, JWT_SECRET, false);
  }

  /**
   * Verify a cookie credential. `allowExpired` is for the renewal endpoint
   * alone, which accepts a credential past its short lifetime because the
   * session row and the browser key decide whether it may be renewed.
   */
  verifyCookieToken(
    token: string,
    options: { allowExpired?: boolean } = {}
  ): AuthTokenPayload | null {
    const payload = this.verifyWith(
      token,
      COOKIE_TOKEN_SECRET,
      options.allowExpired === true
    );
    if (!payload || !Number.isSafeInteger(payload.gen)) return null;
    return payload;
  }

  /**
   * Login user
   */
  async login(
    username: string,
    password: string,
    metadata?: SessionMetadata
  ): Promise<AuthResult | null> {
    const user = await userModel.verifyPassword(username, password);
    if (!user) return null;

    const userPublic = await userModel.getUserById(user.id);
    if (!userPublic) return null;
    if (userPublic.status !== 'active') {
      return { status: 'pending', user: userPublic };
    }

    // A password alone is not a session when the account has a second factor
    // (or the instance policy demands one). The caller receives a short-lived
    // challenge instead; /auth/mfa endpoints finish the sign-in.
    const { loginRequirement, issueMfaChallenge } =
      await import('./mfaService.js');
    const requirement = await loginRequirement(userPublic.id);
    if (requirement !== 'none') {
      const challengeToken = await issueMfaChallenge(
        userPublic.id,
        requirement === 'verify' ? 'mfa-verify' : 'mfa-enroll'
      );
      return { status: 'mfa', user: userPublic, requirement, challengeToken };
    }

    const token = await this.issueSession(userPublic, {
      kind: 'password',
      ...metadata,
    });
    return { status: 'authenticated', user: userPublic, token };
  }

  /**
   * Get system information
   */
  async getSystemInfo(): Promise<SystemInfo> {
    const userCount = await userModel.getUserCount();

    return {
      requiresAuth: true, // For now, always require auth
      hasUsers: userCount > 0,
      userCount,
      signupEnabled: canCreateLocalAccount(userCount),
      agentCliModelsEnabled: await getAgentCliModelsEnabled(),
      strandsAccess: await getStrandsAccessMode(),
      passkeysInUse: await anyPasskeysRegistered(),
      ollamaEnabled: (await getOllamaRuntimeSettings()).enabled,
      version: packageVersion,
      turnstile: turnstileService.getPublicConfig(),
      defaultTheme: await getDefaultTheme(),
    };
  }

  /** Whether public registration is enabled by configuration. */
  isPublicRegistrationEnabled(): boolean {
    return isPublicRegistrationEnabled();
  }

  /** Whether the local signup endpoint may create an account right now. */
  async canCreateLocalAccount(): Promise<boolean> {
    return canCreateLocalAccount(await userModel.getUserCount());
  }

  /**
   * The active account behind a bearer session token whose server-side
   * session is still usable, or null.
   */
  async getUserFromToken(token: string): Promise<UserPublic | null> {
    const payload = this.verifyToken(token);
    if (!payload?.sid) return null;
    const { getValidSession } = await import('./authSessionService.js');
    const session = await getValidSession(payload.sid);
    if (!session || session.user_id !== payload.userId) return null;

    const user = await userModel.getUserById(payload.userId);
    return user?.status === 'active' ? user : null;
  }

  /**
   * Get user by username
   */
  async getUserByUsername(username: string): Promise<UserPublic | null> {
    const user = await userModel.getUserByUsername(username);
    if (!user) return null;

    return userModel.getUserById(user.id);
  }

  /**
   * Signup user
   */
  async signup(
    username: string,
    password: string,
    email?: string,
    metadata?: SessionMetadata
  ): Promise<AuthResult | null> {
    try {
      if (!(await this.canCreateLocalAccount())) {
        logger.warn(
          'Blocked account creation because registration is disabled'
        );
        return null;
      }

      if (!validatePasswordStrength(password).isValid) {
        logger.warn('Blocked account creation because the password is weak');
        return null;
      }

      const userData = {
        username,
        password,
        email: email || null, // Use null instead of empty string
      };

      // Bootstrap must remain possible. The model atomically makes the first
      // real user active/admin and holds every later registration for review.
      const user = await userModel.createPublicUser(
        userData,
        this.isPublicRegistrationEnabled()
      );
      if (!user) return null;

      if (user.status === 'pending') {
        return { status: 'pending', user };
      }

      const token = await this.issueSession(user, {
        kind: 'signup',
        ...metadata,
      });
      return { status: 'authenticated', user, token };
    } catch (error) {
      logger.error('Signup error:', error);
      return null;
    }
  }
}

export const authService = new AuthService();
