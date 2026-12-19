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
 * Server-side auth sessions (IAM-04).
 *
 * Every issued JWT is bound to an `auth_sessions` row through its `sid`
 * claim. The database is authoritative: a revoked or expired row makes the
 * token unusable on the next request regardless of the JWT lifetime. The
 * coordinator topic is an advisory fan-out that lets other replicas and live
 * WebSocket connections react immediately.
 *
 * A token without a `sid` is not a session token and is never accepted. A
 * session ends at the earlier of two deadlines, both enforced by the query
 * that reads the row: an absolute one fixed at sign-in, and an idle one that
 * moves forward each time the session is used.
 */

import { randomUUID } from 'node:crypto';
import type {
  Coordinator,
  CoordinationUnsubscribe,
} from '../platform/coordination/types.js';
import { getInitializedCoordinator } from '../platform/coordination/service.js';
import { getPersistence } from '../persistence/index.js';
import type { StoredAuthSessionRecord } from '../persistence/index.js';
import { encryptionService } from './encryptionService.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('services:auth-sessions');

export const SESSION_REVOCATION_TOPIC = 'security.sessions.revoked.v1';

export interface SessionRevocationEvent {
  version: 1;
  userId: string;
  sessionIds: string[];
}

export interface SessionIssueMetadata {
  kind: string;
  ip?: string | undefined;
  userAgent?: string | undefined;
}

const LAST_SEEN_THROTTLE_MS = 60_000;

const DEFAULT_IDLE_TIMEOUT_MS = 3 * 24 * 60 * 60 * 1000;
const MINIMUM_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const IDLE_TIMEOUT_UNIT_MS: Record<string, number> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

/**
 * How long a session may go unused before it stops authenticating.
 * `SESSION_IDLE_TIMEOUT` takes a duration such as `30m`, `8h` or `3d`, or
 * `off`. A value that cannot be read stops the process: a typo must never
 * quietly switch the limit off.
 */
export const parseSessionIdleTimeout = (
  value = process.env.SESSION_IDLE_TIMEOUT
): number | null => {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return DEFAULT_IDLE_TIMEOUT_MS;
  if (normalized === 'off') return null;
  const match = /^(\d+)(s|m|h|d|w)$/.exec(normalized);
  if (!match) {
    throw new Error(
      `SESSION_IDLE_TIMEOUT must be a duration such as 30m, 8h or 3d, or "off"; got "${value}"`
    );
  }
  const unitMs = IDLE_TIMEOUT_UNIT_MS[match[2]];
  const timeout = Number.parseInt(match[1], 10) * unitMs;
  if (!Number.isSafeInteger(timeout) || timeout < MINIMUM_IDLE_TIMEOUT_MS) {
    throw new Error('SESSION_IDLE_TIMEOUT must be at least 5m');
  }
  return timeout;
};

const SESSION_IDLE_TIMEOUT_MS = parseSessionIdleTimeout();

/** The configured idle limit in milliseconds, or null when it is off. */
export const sessionIdleTimeoutMs = (): number | null =>
  SESSION_IDLE_TIMEOUT_MS;

const sessionIdleCutoff = (now: number): number | null =>
  SESSION_IDLE_TIMEOUT_MS === null ? null : now - SESSION_IDLE_TIMEOUT_MS;

export type SessionBindingMode = 'required' | 'preferred' | 'off';

/**
 * Whether browser sessions are tied to a key held by the browser.
 * `preferred` binds every browser that can hold a key, `required` also ends
 * a browser session that has not bound one shortly after sign-in, and `off`
 * never binds. An unreadable value stops the process.
 */
export const parseSessionBindingMode = (
  value = process.env.SESSION_BINDING
): SessionBindingMode => {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return 'preferred';
  if (
    normalized === 'required' ||
    normalized === 'preferred' ||
    normalized === 'off'
  ) {
    return normalized;
  }
  throw new Error(
    `SESSION_BINDING must be "required", "preferred" or "off"; got "${value}"`
  );
};

/**
 * Whether a session token may be presented in an Authorization header.
 * Native clients need it; an instance used only from browsers can switch it
 * off so a session can never be used outside the browser that holds its
 * cookie. API keys are not affected. An unreadable value stops the process.
 */
export const parseBearerSessionMode = (
  value = process.env.SESSION_BEARER_MODE
): boolean => {
  const normalized = value?.trim().toLowerCase();
  if (!normalized || normalized === 'on') return true;
  if (normalized === 'off') return false;
  throw new Error(`SESSION_BEARER_MODE must be "on" or "off"; got "${value}"`);
};

const SESSION_BINDING_MODE = parseSessionBindingMode();
const BEARER_SESSIONS_ENABLED = parseBearerSessionMode();

export const sessionBindingMode = (): SessionBindingMode =>
  SESSION_BINDING_MODE;
export const bearerSessionsEnabled = (): boolean => BEARER_SESSIONS_ENABLED;

/**
 * After a credential is renewed, the one it replaced keeps working for this
 * long, so requests already on their way are not refused.
 */
export const SESSION_ROTATION_GRACE_MS = 60_000;

/**
 * With SESSION_BINDING=required, how long a browser session may run before it
 * has bound its key.
 */
export const UNBOUND_SESSION_GRACE_MS = 2 * 60_000;

export type CredentialGeneration = 'current' | 'previous' | 'stale';

/**
 * Where a cookie credential stands against its session. `previous` is the
 * credential replaced by the last renewal; whether it is still acceptable
 * depends on who asks, so the caller decides.
 */
export const classifyCredentialGeneration = (
  session: Pick<StoredAuthSessionRecord, 'token_generation'>,
  generation: number
): CredentialGeneration => {
  if (generation === session.token_generation) return 'current';
  if (generation === session.token_generation - 1) return 'previous';
  return 'stale';
};

/** True while the credential replaced by the last renewal is still accepted. */
export const withinRotationGrace = (
  session: Pick<StoredAuthSessionRecord, 'rotated_at'>,
  now = Date.now()
): boolean =>
  session.rotated_at !== null &&
  now - session.rotated_at <= SESSION_ROTATION_GRACE_MS;
const PURGE_EVERY_N_READS = 1_000;
let readsSincePurge = 0;

type SessionRevocationListener = (event: SessionRevocationEvent) => void;

const listeners = new Set<SessionRevocationListener>();
let subscription:
  | { coordinator: Coordinator; unsubscribe: CoordinationUnsubscribe }
  | undefined;

const isRevocationEvent = (value: unknown): value is SessionRevocationEvent => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.version === 1 &&
    typeof candidate.userId === 'string' &&
    Array.isArray(candidate.sessionIds) &&
    candidate.sessionIds.every(id => typeof id === 'string')
  );
};

const dispatch = (event: SessionRevocationEvent): void => {
  for (const listener of [...listeners]) {
    try {
      listener(event);
    } catch {
      // The database stays authoritative; a broken consumer must not stop
      // other live connections from being closed.
      logger.warn('A session revocation listener failed');
    }
  }
};

/** Register for advisory revocation events (e.g. to close live sockets). */
export const registerSessionRevocationListener = (
  listener: SessionRevocationListener
): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const ensureSessionRevocationSubscription = async (): Promise<void> => {
  const coordinator = getInitializedCoordinator();
  if (!coordinator) return;
  if (subscription?.coordinator === coordinator) return;
  const previous = subscription;
  subscription = undefined;
  if (previous) await previous.unsubscribe().catch(() => undefined);
  const unsubscribe = await coordinator.subscribe<unknown>(
    SESSION_REVOCATION_TOPIC,
    event => {
      if (!isRevocationEvent(event.payload)) {
        logger.warn('Ignoring an invalid session revocation message');
        return;
      }
      dispatch(event.payload);
    }
  );
  subscription = { coordinator, unsubscribe };
};

const publishRevocation = async (
  userId: string,
  sessionIds: string[]
): Promise<void> => {
  const event: SessionRevocationEvent = { version: 1, userId, sessionIds };
  // Local listeners first: revocation must reach this replica's sockets even
  // when the coordinator is degraded.
  dispatch(event);
  try {
    const coordinator = getInitializedCoordinator();
    if (!coordinator) return;
    await ensureSessionRevocationSubscription();
    await coordinator.publish(SESSION_REVOCATION_TOPIC, event);
    await coordinator.revoke(`user-sessions:${userId}`).catch(() => undefined);
  } catch {
    // The revoked rows are already committed; every replica enforces them on
    // its next database read even without the advisory fan-out.
    logger.warn('Session revocation publication failed');
  }
};

const security = () => getPersistence(encryptionService).repositories.security;

const purgeOpportunistically = async (): Promise<void> => {
  readsSincePurge += 1;
  if (readsSincePurge < PURGE_EVERY_N_READS) return;
  readsSincePurge = 0;
  try {
    // Keep expired rows for seven days so the session inventory can show
    // recently expired devices before they disappear.
    await security().authSessions.deleteExpired(
      Date.now() - 7 * 24 * 60 * 60 * 1000
    );
  } catch (error) {
    logger.warn('Expired session purge failed', { error });
  }
};

export interface SessionCreationOptions {
  /** When the person signed in, if this row continues an earlier session. */
  createdAt?: number;
  /** A fresh identity proof attested at sign-in (an OIDC `auth_time`). */
  reauthenticatedAt?: number | null;
  /** When this row's first credential was issued, if not at sign-in. */
  credentialsIssuedAt?: number | null;
}

export const createAuthSession = async (
  userId: string,
  metadata: SessionIssueMetadata,
  expiresAt: number,
  options: SessionCreationOptions = {}
): Promise<StoredAuthSessionRecord> => {
  const now = Date.now();
  const record: StoredAuthSessionRecord = {
    id: randomUUID(),
    user_id: userId,
    kind: metadata.kind,
    ip_hash: null,
    user_agent: metadata.userAgent?.slice(0, 256) ?? null,
    created_at: Math.min(options.createdAt ?? now, now),
    last_seen_at: now,
    expires_at: expiresAt,
    revoked_at: null,
    revoked_by: null,
    reauthenticated_at: options.reauthenticatedAt ?? null,
    binding_key: null,
    token_generation: 0,
    rotated_at: options.credentialsIssuedAt ?? null,
  };
  if (metadata.ip) {
    const { hashClientIp } = await import('./securityAuditService.js');
    record.ip_hash = hashClientIp(metadata.ip);
  }
  await security().authSessions.insert(record);
  return record;
};

/**
 * A session usable for authentication right now, or null. The absolute and
 * idle deadlines are enforced by the query itself, never by this process's
 * view of a row it read earlier.
 */
export const getValidSession = async (
  sessionId: string
): Promise<StoredAuthSessionRecord | null> => {
  const now = Date.now();
  const record = await security().authSessions.findUsable(
    sessionId,
    now,
    sessionIdleCutoff(now)
  );
  await purgeOpportunistically();
  return record;
};

/**
 * Record that the session was used, which moves its idle deadline. Written at
 * most once a minute per session. The write carries the same conditions as
 * the read, so it can never revive a session that has ended.
 */
export const touchSessionThrottled = async (
  record: StoredAuthSessionRecord
): Promise<void> => {
  const now = Date.now();
  if (now - record.last_seen_at < LAST_SEEN_THROTTLE_MS) return;
  await security()
    .authSessions.touch(record.id, now, sessionIdleCutoff(now))
    .catch(() => undefined);
};

export type SessionEndReason = 'revoked' | 'expired' | 'idle';

/** Why a stored session no longer authenticates, or null while it does. */
export const sessionEndReason = (
  record: Pick<
    StoredAuthSessionRecord,
    'revoked_at' | 'expires_at' | 'last_seen_at'
  >,
  now = Date.now()
): SessionEndReason | null => {
  if (record.revoked_at !== null) return 'revoked';
  if (record.expires_at <= now) return 'expired';
  const cutoff = sessionIdleCutoff(now);
  if (cutoff !== null && record.last_seen_at <= cutoff) return 'idle';
  return null;
};

/**
 * Tie a session to the browser's public key. Succeeds once per session: a
 * session that already has a key keeps it. Binding also retires the
 * credential issued before it, so a copy taken earlier stops working.
 */
export const bindSessionKey = (
  sessionId: string,
  bindingKey: string
): Promise<boolean> =>
  security().authSessions.bindKey(sessionId, bindingKey, Date.now());

/**
 * Move a session to its next credential generation. Compare-and-swap: of two
 * renewals racing from the same generation, exactly one advances it.
 */
export const advanceSessionGeneration = (
  sessionId: string,
  expectedGeneration: number
): Promise<boolean> =>
  security().authSessions.advanceGeneration(
    sessionId,
    expectedGeneration,
    Date.now()
  );

export const listSessionsForUser = (
  userId: string
): Promise<StoredAuthSessionRecord[]> =>
  security().authSessions.listByUser(userId);

export const findSessionById = (
  sessionId: string
): Promise<StoredAuthSessionRecord | null> =>
  security().authSessions.findById(sessionId);

export const revokeAuthSession = async (
  sessionId: string,
  revokedBy: string
): Promise<boolean> => {
  const record = await security().authSessions.findById(sessionId);
  if (!record) return false;
  const revoked = await security().authSessions.revoke(
    sessionId,
    Date.now(),
    revokedBy
  );
  if (revoked) await publishRevocation(record.user_id, [sessionId]);
  return revoked;
};

/** Revoke every session for a user (optionally sparing the current one). */
export const revokeAllAuthSessions = async (
  userId: string,
  revokedBy: string,
  exceptSessionId?: string
): Promise<string[]> => {
  const revokedIds = await security().authSessions.revokeAllForUser(
    userId,
    Date.now(),
    revokedBy,
    exceptSessionId
  );
  if (revokedIds.length > 0) await publishRevocation(userId, revokedIds);
  return revokedIds;
};

export const closeSessionRevocationSubscription = async (): Promise<void> => {
  const current = subscription;
  subscription = undefined;
  listeners.clear();
  if (current) await current.unsubscribe().catch(() => undefined);
};
