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
 * Identity confirmation for sensitive actions.
 *
 * A signed-in session proves who signed in, not who is using it now. A
 * session that leaks (a stolen token, script running in the page, an
 * unattended device) must not be enough to create lasting access or to change
 * who can sign in. Those actions therefore demand a recent identity proof:
 * the sign-in itself, or an explicit confirmation made inside the session.
 *
 * The proof is a timestamp on the server-side session row. The database is
 * the only authority: nothing the client holds or sends can extend it, and a
 * revoked or expired session cannot be confirmed.
 */

import type { StoredAuthSessionRecord } from '../persistence/index.js';
import { getPersistence } from '../persistence/index.js';
import { getCoordinator } from '../platform/coordination/service.js';
import {
  SHARED_COORDINATION_OPERATION_TIMEOUT_MS,
  withCoordinationTimeout,
} from '../platform/coordination/sharedAdmission.js';
import { userModel } from '../models/userModel.js';
import { createLogger } from '../utils/logger.js';
import { revokeAuthSession } from './authSessionService.js';
import { encryptionService } from './encryptionService.js';
import { getMfaStatus, verifySecondFactor } from './mfaService.js';
import { recordAuditEvent } from './securityAuditService.js';
import { getSystemSetting, setSystemSetting } from './systemSettingsService.js';
import {
  PasskeyError,
  identityConfirmationOptions,
  listPasskeys,
  verifyPasskeyIdentityConfirmation,
  type AssertionSubmission,
} from './webauthnService.js';

const logger = createLogger('services:identity-confirmation');

export type IdentityConfirmationMode = 'required' | 'off';
export type IdentityConfirmationMethod = 'password' | 'passkey' | 'provider';
export type IdentityProvider = 'github' | 'huggingface' | 'oidc';

export const IDENTITY_CONFIRMATION_REQUIRED_CODE =
  'IDENTITY_CONFIRMATION_REQUIRED';

export const DEFAULT_IDENTITY_CONFIRMATION_WINDOW_SECONDS = 300;
export const MIN_IDENTITY_CONFIRMATION_WINDOW_SECONDS = 60;
export const MAX_IDENTITY_CONFIRMATION_WINDOW_SECONDS = 3600;

/**
 * Replicas stamp confirmations with their own clocks. A stamp further in the
 * future than this is not trusted, so a wrong clock cannot mint a long-lived
 * confirmation.
 */
const CLOCK_SKEW_TOLERANCE_MS = 60_000;

/** Confirmation attempts allowed per account, across every replica. */
const ATTEMPT_LIMIT = 10;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;

/**
 * Failed confirmations a single session may make before it is revoked. A
 * session that cannot prove its owner is treated as stolen: this bounds
 * password guessing through a leaked session to a handful of attempts.
 */
const SESSION_FAILURE_LIMIT = 5;
const SESSION_FAILURE_WINDOW_MS = 24 * 60 * 60 * 1000;

const MODE_SETTING = 'identity_confirmation_mode';
const WINDOW_SETTING = 'identity_confirmation_window_seconds';

export class IdentityConfirmationError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    /** True when the failure also ended the session. */
    public readonly sessionRevoked = false
  ) {
    super(message);
    this.name = 'IdentityConfirmationError';
  }
}

const parseMode = (
  value: string | null | undefined
): IdentityConfirmationMode | null =>
  value === 'required' || value === 'off' ? value : null;

const parseWindowSeconds = (
  value: string | number | null | undefined
): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const parsed =
    typeof value === 'number'
      ? value
      : /^\d+$/.test(value.trim())
        ? Number.parseInt(value.trim(), 10)
        : Number.NaN;
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < MIN_IDENTITY_CONFIRMATION_WINDOW_SECONDS ||
    parsed > MAX_IDENTITY_CONFIRMATION_WINDOW_SECONDS
  ) {
    return null;
  }
  return parsed;
};

/** Whether the mode is pinned by environment configuration. */
export const identityConfirmationModeLockedByEnv = (): boolean =>
  parseMode(process.env.IDENTITY_CONFIRMATION_MODE) !== null;

/** Whether the window is pinned by environment configuration. */
export const identityConfirmationWindowLockedByEnv = (): boolean =>
  parseWindowSeconds(process.env.IDENTITY_CONFIRMATION_WINDOW_SECONDS) !== null;

export interface IdentityConfirmationPolicy {
  mode: IdentityConfirmationMode;
  windowSeconds: number;
  modeLocked: boolean;
  windowLocked: boolean;
}

/**
 * The effective policy. Environment pins win over saved settings. When the
 * saved settings cannot be read the policy is the strict default: an outage
 * must never switch the protection off.
 */
export const getIdentityConfirmationPolicy =
  async (): Promise<IdentityConfirmationPolicy> => {
    const pinnedMode = parseMode(process.env.IDENTITY_CONFIRMATION_MODE);
    const pinnedWindow = parseWindowSeconds(
      process.env.IDENTITY_CONFIRMATION_WINDOW_SECONDS
    );
    let savedMode: IdentityConfirmationMode | null = null;
    let savedWindow: number | null = null;
    if (!pinnedMode || !pinnedWindow) {
      try {
        if (!pinnedMode) {
          savedMode = parseMode(await getSystemSetting(MODE_SETTING));
        }
        if (!pinnedWindow) {
          savedWindow = parseWindowSeconds(
            await getSystemSetting(WINDOW_SETTING)
          );
        }
      } catch (error) {
        logger.warn(
          'Failed to read the identity confirmation policy; enforcing the default',
          { error: error instanceof Error ? error.message : String(error) }
        );
        savedMode = null;
        savedWindow = null;
      }
    }
    return {
      mode: pinnedMode ?? savedMode ?? 'required',
      windowSeconds:
        pinnedWindow ??
        savedWindow ??
        DEFAULT_IDENTITY_CONFIRMATION_WINDOW_SECONDS,
      modeLocked: pinnedMode !== null,
      windowLocked: pinnedWindow !== null,
    };
  };

export const setIdentityConfirmationPolicy = async (update: {
  mode?: IdentityConfirmationMode;
  windowSeconds?: number;
}): Promise<IdentityConfirmationPolicy> => {
  if (update.mode !== undefined) {
    if (parseMode(update.mode) === null) {
      throw new IdentityConfirmationError(
        "The identity confirmation mode must be 'required' or 'off'",
        400
      );
    }
    if (identityConfirmationModeLockedByEnv()) {
      throw new IdentityConfirmationError(
        'The identity confirmation mode is pinned by IDENTITY_CONFIRMATION_MODE',
        409
      );
    }
  }
  if (update.windowSeconds !== undefined) {
    if (parseWindowSeconds(update.windowSeconds) === null) {
      throw new IdentityConfirmationError(
        `The identity confirmation window must be a whole number of seconds from ${MIN_IDENTITY_CONFIRMATION_WINDOW_SECONDS} to ${MAX_IDENTITY_CONFIRMATION_WINDOW_SECONDS}`,
        400
      );
    }
    if (identityConfirmationWindowLockedByEnv()) {
      throw new IdentityConfirmationError(
        'The identity confirmation window is pinned by IDENTITY_CONFIRMATION_WINDOW_SECONDS',
        409
      );
    }
  }
  if (update.mode !== undefined) {
    await setSystemSetting(MODE_SETTING, update.mode);
  }
  if (update.windowSeconds !== undefined) {
    await setSystemSetting(WINDOW_SETTING, String(update.windowSeconds));
  }
  return getIdentityConfirmationPolicy();
};

export interface IdentityConfirmationState {
  /** False when the policy is off: nothing asks for a confirmation. */
  required: boolean;
  /** Whether a sensitive action would be allowed right now. */
  confirmed: boolean;
  /** When the current confirmation stops counting; null when there is none. */
  expiresAt: number | null;
  windowSeconds: number;
}

const PROVIDER_BY_SESSION_KIND: Record<string, IdentityProvider> = {
  'oauth:github': 'github',
  'oauth:huggingface': 'huggingface',
  oidc: 'oidc',
};

/** The external provider a session signed in through, if any. */
export const sessionIdentityProvider = (
  kind: string
): IdentityProvider | null => PROVIDER_BY_SESSION_KIND[kind] ?? null;

/**
 * Sign-ins through a provider that cannot say whether the person has just
 * authenticated: the browser may have been signed in there without anyone
 * being asked anything.
 */
const UNATTESTED_SIGN_IN_KINDS: ReadonlySet<string> = new Set([
  'oauth:github',
  'oauth:huggingface',
]);

/**
 * Whether the sign-in that created a session is itself an identity proof.
 *
 * A password or passkey sign-in is: the person just presented the
 * credential. An OIDC sign-in is not: the provider may have signed the
 * browser in without asking anything, so it counts only when the provider
 * attested a fresh authentication, which is recorded as a confirmation when
 * the session is created. GitHub and Hugging Face sign-in cannot attest
 * anything. For an account without a passkey, signing in again through them
 * is the only proof there is, and it is accepted as such. Once the account
 * holds a passkey, that is a proof this server checks for itself, and the
 * unattested sign-in stops counting. Any other kind is not a proof.
 */
export const signInProvesIdentity = (
  kind: string,
  holdsPasskey = false
): boolean =>
  kind === 'password' ||
  kind.startsWith('password+') ||
  kind === 'passkey' ||
  kind === 'signup' ||
  (UNATTESTED_SIGN_IN_KINDS.has(kind) && !holdsPasskey);

/**
 * Whether a session carries a recent identity proof. The proof is the later
 * of a sign-in that counts as one and the last explicit confirmation.
 */
export const evaluateIdentityConfirmation = (
  session: Pick<
    StoredAuthSessionRecord,
    'kind' | 'created_at' | 'reauthenticated_at'
  >,
  policy: Pick<IdentityConfirmationPolicy, 'mode' | 'windowSeconds'>,
  now = Date.now(),
  holdsPasskey = false
): IdentityConfirmationState => {
  const windowMs = policy.windowSeconds * 1000;
  const provenAt = [
    signInProvesIdentity(session.kind, holdsPasskey)
      ? session.created_at
      : null,
    session.reauthenticated_at,
  ]
    .filter(
      (value): value is number =>
        typeof value === 'number' &&
        Number.isFinite(value) &&
        value > 0 &&
        value - now <= CLOCK_SKEW_TOLERANCE_MS
    )
    .reduce((latest, value) => Math.max(latest, value), 0);
  const expiresAt = provenAt > 0 ? provenAt + windowMs : null;
  return {
    required: policy.mode === 'required',
    confirmed:
      policy.mode !== 'required' || (expiresAt !== null && now < expiresAt),
    expiresAt,
    windowSeconds: policy.windowSeconds,
  };
};

/**
 * `evaluateIdentityConfirmation` for a stored session, with the one fact it
 * needs from the account: whether a passkey outranks an unattested sign-in.
 */
export const getIdentityConfirmationState = async (
  session: Pick<
    StoredAuthSessionRecord,
    'kind' | 'created_at' | 'reauthenticated_at' | 'user_id'
  >,
  policy: Pick<IdentityConfirmationPolicy, 'mode' | 'windowSeconds'>
): Promise<IdentityConfirmationState> =>
  evaluateIdentityConfirmation(
    session,
    policy,
    Date.now(),
    UNATTESTED_SIGN_IN_KINDS.has(session.kind) &&
      (await listPasskeys(session.user_id)).length > 0
  );

export interface IdentityConfirmationOptions {
  methods: IdentityConfirmationMethod[];
  /** A password confirmation must also carry an authenticator code. */
  secondFactorRequired: boolean;
  /** Set when the way to confirm is to sign in again through a provider. */
  provider: IdentityProvider | null;
}

/**
 * How this session's owner can confirm their identity. An account that signs
 * in through an external provider has no password it knows, so it confirms by
 * signing in again there, or with a passkey. Where the provider cannot attest
 * a fresh authentication and the account holds a passkey, the passkey is the
 * only way.
 */
export const getIdentityConfirmationOptions = async (
  userId: string,
  sessionKind: string
): Promise<IdentityConfirmationOptions> => {
  const [mfa, passkeys] = await Promise.all([
    getMfaStatus(userId),
    listPasskeys(userId),
  ]);
  const holdsPasskey = passkeys.length > 0;
  const passkeyOnly = holdsPasskey && UNATTESTED_SIGN_IN_KINDS.has(sessionKind);
  const provider = passkeyOnly ? null : sessionIdentityProvider(sessionKind);
  return {
    methods: [
      ...(passkeyOnly
        ? []
        : [provider ? ('provider' as const) : ('password' as const)]),
      ...(holdsPasskey ? ['passkey' as const] : []),
    ],
    secondFactorRequired:
      sessionIdentityProvider(sessionKind) === null && mfa.totpEnabled,
    provider,
  };
};

const security = () => getPersistence(encryptionService).repositories.security;

/**
 * Admit one confirmation attempt for an account. The counter is shared by
 * every replica; when it cannot be reached the attempt is refused, because an
 * uncounted attempt is an unbounded guess.
 */
const admitAttempt = async (userId: string): Promise<void> => {
  let allowed: boolean;
  try {
    const result = await withCoordinationTimeout(
      getCoordinator().consumeRateLimit(
        `identity-confirmation:${userId}`,
        ATTEMPT_LIMIT,
        ATTEMPT_WINDOW_MS
      ),
      SHARED_COORDINATION_OPERATION_TIMEOUT_MS
    );
    allowed = result.allowed;
  } catch {
    logger.warn('Identity confirmation attempt limiting is unavailable');
    throw new IdentityConfirmationError(
      'Identity confirmation is temporarily unavailable',
      503
    );
  }
  if (!allowed) {
    throw new IdentityConfirmationError(
      'Too many confirmation attempts; try again later',
      429
    );
  }
};

/**
 * Count a failed attempt against the session and revoke the session once it
 * has failed too often. Returns whether the session was revoked.
 */
const recordFailure = async (
  session: StoredAuthSessionRecord,
  method: IdentityConfirmationMethod,
  ipHash: string | null
): Promise<boolean> => {
  void recordAuditEvent({
    action: 'auth.identity.confirm',
    result: 'failure',
    actorUserId: session.user_id,
    targetType: 'auth-session',
    targetId: session.id,
    ipHash,
    details: { method },
  });
  let exhausted: boolean;
  try {
    const result = await withCoordinationTimeout(
      getCoordinator().consumeRateLimit(
        `identity-confirmation-failures:${session.id}`,
        SESSION_FAILURE_LIMIT,
        SESSION_FAILURE_WINDOW_MS
      ),
      SHARED_COORDINATION_OPERATION_TIMEOUT_MS
    );
    exhausted = !result.allowed || result.remaining <= 0;
  } catch {
    // The failure cannot be counted, so the bound on guessing cannot be
    // enforced. End the session instead of leaving it open to more guesses.
    logger.warn('Identity confirmation failure counting is unavailable');
    exhausted = true;
  }
  if (!exhausted) return false;
  await revokeAuthSession(session.id, 'identity-confirmation-lockout');
  void recordAuditEvent({
    action: 'auth.identity.lockout',
    result: 'denied',
    actorUserId: session.user_id,
    targetType: 'auth-session',
    targetId: session.id,
    ipHash,
    details: { method },
  });
  return true;
};

const failed = async (
  session: StoredAuthSessionRecord,
  method: IdentityConfirmationMethod,
  ipHash: string | null
): Promise<never> => {
  const sessionRevoked = await recordFailure(session, method, ipHash);
  throw new IdentityConfirmationError(
    sessionRevoked
      ? 'Too many failed confirmations; this session has been signed out'
      : 'Your identity could not be confirmed',
    401,
    sessionRevoked
  );
};

/** Stamp the session, and report a session that died in the meantime. */
const recordConfirmation = async (
  session: StoredAuthSessionRecord,
  method: string,
  ipHash: string | null
): Promise<number> => {
  const confirmedAt = Date.now();
  const stamped = await security().authSessions.markReauthenticated(
    session.id,
    confirmedAt
  );
  if (!stamped) {
    throw new IdentityConfirmationError(
      'This session has been signed out',
      401,
      true
    );
  }
  void recordAuditEvent({
    action: 'auth.identity.confirm',
    result: 'success',
    actorUserId: session.user_id,
    targetType: 'auth-session',
    targetId: session.id,
    ipHash,
    details: { method },
  });
  return confirmedAt;
};

export interface IdentityConfirmationContext {
  session: StoredAuthSessionRecord;
  ipHash?: string | null;
}

/**
 * Confirm identity with the account password. An account with an
 * authenticator must present its code in the same request: both are checked,
 * and a failure never says which one was wrong, so a leaked session cannot be
 * used to test passwords.
 */
export const confirmIdentityWithPassword = async (
  context: IdentityConfirmationContext,
  credentials: { password: unknown; code?: unknown }
): Promise<number> => {
  const { session } = context;
  const ipHash = context.ipHash ?? null;
  if (
    typeof credentials.password !== 'string' ||
    credentials.password.length === 0 ||
    credentials.password.length > 1024
  ) {
    throw new IdentityConfirmationError('A password is required', 400);
  }
  await admitAttempt(session.user_id);

  const passwordValid = await userModel.verifyPasswordForUserId(
    session.user_id,
    credentials.password
  );
  if (!passwordValid) return failed(session, 'password', ipHash);

  const { totpEnabled } = await getMfaStatus(session.user_id);
  let method = 'password';
  if (totpEnabled) {
    // The code is only consumed once the password is known to be right, so a
    // wrong password never burns a one-time code.
    const code =
      typeof credentials.code === 'string' ? credentials.code.trim() : '';
    if (!code || code.length > 64) return failed(session, 'password', ipHash);
    const secondFactor = await verifySecondFactor(session.user_id, code);
    if (!secondFactor.verified) return failed(session, 'password', ipHash);
    method = `password+${secondFactor.method}`;
  }
  return recordConfirmation(session, method, ipHash);
};

/** Ceremony options for confirming identity with one of the account's passkeys. */
export const beginPasskeyIdentityConfirmation = async (
  context: IdentityConfirmationContext,
  requestHost: string
): Promise<{ challengeToken: string; publicKey: Record<string, unknown> }> => {
  const passkeys = await listPasskeys(context.session.user_id);
  if (passkeys.length === 0) {
    throw new IdentityConfirmationError(
      'This account has no passkey to confirm with',
      409
    );
  }
  return identityConfirmationOptions(context.session.user_id, requestHost);
};

/**
 * Confirm identity with a passkey. The assertion must verify the user, answer
 * a challenge issued to this account for this purpose, and come from one of
 * this account's own passkeys.
 */
export const confirmIdentityWithPasskey = async (
  context: IdentityConfirmationContext,
  submission: AssertionSubmission,
  requestHost: string
): Promise<number> => {
  const { session } = context;
  const ipHash = context.ipHash ?? null;
  await admitAttempt(session.user_id);
  try {
    await verifyPasskeyIdentityConfirmation(
      session.user_id,
      submission,
      requestHost
    );
  } catch (error) {
    if (error instanceof PasskeyError) {
      return failed(session, 'passkey', ipHash);
    }
    throw error;
  }
  return recordConfirmation(session, 'passkey', ipHash);
};
