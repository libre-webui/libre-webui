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
 * Scoped personal API tokens (IAM-05).
 *
 * Tokens are shown once at creation and stored only as a SHA-256 digest.
 * Each token carries an explicit scope list; the auth middleware maps the
 * requested route to a required scope, so a leaked notes-only token cannot
 * touch chats, media, or administration. Expiry, revocation, and last-use
 * are enforced and tracked server-side.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { getPersistence } from '../persistence/index.js';
import type { StoredApiTokenRecord } from '../persistence/index.js';
import { getCoordinator } from '../platform/coordination/service.js';
import {
  SHARED_COORDINATION_OPERATION_TIMEOUT_MS,
  withCoordinationTimeout,
} from '../platform/coordination/sharedAdmission.js';
import { encryptionService } from './encryptionService.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('services:api-tokens');

export const API_TOKEN_PREFIX = 'lwk_';

export const API_TOKEN_SCOPES = [
  'chat',
  'models',
  'documents',
  'notes',
  'personas',
  'prompts',
  'skills',
  'tools',
  'media',
  'work',
  'admin',
] as const;

export type ApiTokenScope = (typeof API_TOKEN_SCOPES)[number];

export const isApiTokenScope = (value: unknown): value is ApiTokenScope =>
  typeof value === 'string' &&
  (API_TOKEN_SCOPES as readonly string[]).includes(value);

/** Requests per minute allowed per token across every replica. */
const API_TOKEN_RATE_LIMIT = 600;
const API_TOKEN_RATE_WINDOW_MS = 60_000;
const LAST_USED_THROTTLE_MS = 60_000;
const MAX_TOKENS_PER_USER = 25;

const DEFAULT_TOKEN_TTL_DAYS = 90;
const DEFAULT_MAX_TOKEN_TTL_DAYS = 365;
const HARD_MAX_TOKEN_TTL_DAYS = 3650;
const DAY_MS = 24 * 60 * 60 * 1000;

const parseTtlDays = (
  name: string,
  value: string | undefined
): number | null => {
  const normalized = value?.trim();
  if (!normalized) return null;
  const days = /^\d+$/.test(normalized) ? Number.parseInt(normalized, 10) : NaN;
  if (
    !Number.isSafeInteger(days) ||
    days < 1 ||
    days > HARD_MAX_TOKEN_TTL_DAYS
  ) {
    throw new Error(
      `${name} must be a whole number of days from 1 to ${HARD_MAX_TOKEN_TTL_DAYS}; got "${value}"`
    );
  }
  return days;
};

export interface ApiTokenLifetimePolicy {
  /** Lifetime given to a key created without one. */
  defaultDays: number;
  /** The longest lifetime a key may be created with. */
  maxDays: number;
}

/**
 * Read the lifetime rules for new API keys. Every new key expires: a key
 * created without a lifetime gets the default, and none may exceed the
 * maximum. Unreadable configuration stops the process instead of falling
 * back to keys that never expire.
 */
export const parseApiTokenLifetimePolicy = (
  env: NodeJS.ProcessEnv = process.env
): ApiTokenLifetimePolicy => {
  const maxDays =
    parseTtlDays('API_TOKEN_MAX_TTL_DAYS', env.API_TOKEN_MAX_TTL_DAYS) ??
    DEFAULT_MAX_TOKEN_TTL_DAYS;
  const defaultDays =
    parseTtlDays(
      'API_TOKEN_DEFAULT_TTL_DAYS',
      env.API_TOKEN_DEFAULT_TTL_DAYS
    ) ?? Math.min(DEFAULT_TOKEN_TTL_DAYS, maxDays);
  if (defaultDays > maxDays) {
    throw new Error(
      'API_TOKEN_DEFAULT_TTL_DAYS must not exceed API_TOKEN_MAX_TTL_DAYS'
    );
  }
  return { defaultDays, maxDays };
};

const LIFETIME_POLICY = parseApiTokenLifetimePolicy();

export const apiTokenLifetimePolicy = (): ApiTokenLifetimePolicy =>
  LIFETIME_POLICY;

/** A request to create a key that cannot be honoured as asked. */
export class ApiTokenInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApiTokenInputError';
  }
}

/**
 * Route-prefix to scope mapping. Session management and account routes are
 * deliberately unreachable with an API token; unknown prefixes require the
 * admin scope so a new route family fails closed until mapped here.
 */
const PATH_SCOPES: ReadonlyArray<{ prefix: string; scope: ApiTokenScope }> = [
  { prefix: '/api/chat', scope: 'chat' },
  { prefix: '/api/preferences', scope: 'chat' },
  { prefix: '/api/search', scope: 'chat' },
  { prefix: '/api/jobs', scope: 'chat' },
  // Decisions are inference like chat; the access toggle stays admin-only.
  { prefix: '/api/decisions', scope: 'chat' },
  { prefix: '/api/ollama', scope: 'models' },
  { prefix: '/api/huggingface-hub', scope: 'models' },
  { prefix: '/api/documents', scope: 'documents' },
  { prefix: '/api/embeddings', scope: 'documents' },
  { prefix: '/api/notes', scope: 'notes' },
  { prefix: '/api/personas', scope: 'personas' },
  { prefix: '/api/prompts', scope: 'prompts' },
  { prefix: '/api/skills', scope: 'skills' },
  { prefix: '/api/tools', scope: 'tools' },
  { prefix: '/api/tts', scope: 'media' },
  { prefix: '/api/stt', scope: 'media' },
  { prefix: '/api/image-gen', scope: 'media' },
  { prefix: '/api/media', scope: 'media' },
  { prefix: '/api/artifacts', scope: 'media' },
  { prefix: '/api/work', scope: 'work' },
  { prefix: '/api/agent-clis', scope: 'work' },
  { prefix: '/api/health', scope: 'chat' },
  // The OpenAI-compatible surface is the primary consumer of API keys.
  { prefix: '/v1', scope: 'chat' },
];

const FORBIDDEN_PREFIXES = ['/api/auth'];

/** ASCII letters only: exactly the difference the router's matching ignores. */
const lowerAscii = (value: string): string =>
  value.replace(/[A-Z]/g, letter => letter.toLowerCase());

/** True for the route family itself and everything beneath it. */
const withinFamily = (path: string, prefix: string): boolean =>
  path === prefix || path.startsWith(`${prefix}/`);

export class ApiTokenScopeError extends Error {
  constructor(readonly requiredScope: ApiTokenScope | null) {
    super(
      requiredScope
        ? `This API token is missing the '${requiredScope}' scope`
        : 'This route cannot be used with an API token'
    );
    this.name = 'ApiTokenScopeError';
  }
}

export class ApiTokenRateLimitError extends Error {
  constructor() {
    super('API token rate limit exceeded');
    this.name = 'ApiTokenRateLimitError';
  }
}

export class ApiTokenRateLimitUnavailableError extends Error {
  constructor() {
    super('API token rate limiting is unavailable');
    this.name = 'ApiTokenRateLimitUnavailableError';
  }
}

const tokens = () =>
  getPersistence(encryptionService).repositories.security.apiTokens;

export const hashApiToken = (token: string): string =>
  createHash('sha256').update(token).digest('hex');

export const looksLikeApiToken = (bearer: string): boolean =>
  bearer.startsWith(API_TOKEN_PREFIX);

export const parseTokenScopes = (
  record: StoredApiTokenRecord
): ApiTokenScope[] => {
  try {
    const parsed: unknown = JSON.parse(record.scopes);
    if (Array.isArray(parsed)) return parsed.filter(isApiTokenScope);
  } catch {
    // fall through to empty scopes: an unreadable list must fail closed.
  }
  return [];
};

export interface CreatedApiToken {
  token: string;
  record: StoredApiTokenRecord;
}

export const createApiToken = async (
  userId: string,
  input: { name: string; scopes: ApiTokenScope[]; expiresInDays?: unknown }
): Promise<CreatedApiToken> => {
  const name = input.name.trim();
  if (!name || name.length > 128) {
    throw new ApiTokenInputError(
      'Token name must be between 1 and 128 characters'
    );
  }
  const scopes = [...new Set(input.scopes)].filter(isApiTokenScope);
  if (scopes.length === 0) {
    throw new ApiTokenInputError('At least one valid scope is required');
  }
  const { defaultDays, maxDays } = apiTokenLifetimePolicy();
  let lifetimeDays = defaultDays;
  if (input.expiresInDays !== undefined) {
    // A lifetime that is present but unusable is refused. Quietly ignoring
    // it would hand back a key with a lifetime nobody asked for.
    if (
      typeof input.expiresInDays !== 'number' ||
      !Number.isSafeInteger(input.expiresInDays) ||
      input.expiresInDays < 1 ||
      input.expiresInDays > maxDays
    ) {
      throw new ApiTokenInputError(
        `Token lifetime must be a whole number of days from 1 to ${maxDays}`
      );
    }
    lifetimeDays = input.expiresInDays;
  }
  const existing = await tokens().listByUser(userId);
  if (
    existing.filter(item => item.revoked_at === null).length >=
    MAX_TOKENS_PER_USER
  ) {
    throw new ApiTokenInputError(
      `A user may hold at most ${MAX_TOKENS_PER_USER} tokens`
    );
  }
  const secret = `${API_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  const now = Date.now();
  const record: StoredApiTokenRecord = {
    id: randomUUID(),
    user_id: userId,
    name,
    token_hash: hashApiToken(secret),
    token_prefix: secret.slice(0, 12),
    scopes: JSON.stringify(scopes),
    created_at: now,
    expires_at: now + lifetimeDays * DAY_MS,
    last_used_at: null,
    revoked_at: null,
  };
  await tokens().insert(record);
  return { token: secret, record };
};

/** Only the permissions and identifiers needed to admit a request. */
export interface ApiGrant {
  userId: string;
  tokenId: string;
  scopes: ApiTokenScope[];
  lastUsedAt: number | null;
}

/** Keep the credential, lookup digest and display prefix inside the lookup. */
export const resolveApiGrant = async (
  bearer: string
): Promise<ApiGrant | null> => {
  if (!looksLikeApiToken(bearer)) return null;
  const record = await tokens().findByHash(hashApiToken(bearer));
  if (!record) return null;
  if (record.revoked_at !== null) return null;
  if (record.expires_at !== null && record.expires_at <= Date.now()) {
    return null;
  }
  return {
    userId: record.user_id,
    tokenId: record.id,
    scopes: parseTokenScopes(record),
    lastUsedAt: record.last_used_at,
  };
};

/**
 * Per-key rate limit, counted across every replica. When the shared counter
 * cannot be reached the request is refused: an uncounted request is an
 * unlimited one.
 */
export const consumeApiTokenRateLimit = async (
  tokenId: string
): Promise<void> => {
  let allowed: boolean;
  try {
    const result = await withCoordinationTimeout(
      getCoordinator().consumeRateLimit(
        `api-token:${tokenId}`,
        API_TOKEN_RATE_LIMIT,
        API_TOKEN_RATE_WINDOW_MS
      ),
      SHARED_COORDINATION_OPERATION_TIMEOUT_MS
    );
    allowed = result.allowed;
  } catch (error) {
    logger.warn('API token rate limiting is unavailable', {
      error: error instanceof Error ? error.message : String(error),
    });
    throw new ApiTokenRateLimitUnavailableError();
  }
  if (!allowed) throw new ApiTokenRateLimitError();
};

export const touchApiTokenUse = async (grant: ApiGrant): Promise<void> => {
  const now = Date.now();
  if (
    grant.lastUsedAt !== null &&
    now - grant.lastUsedAt < LAST_USED_THROTTLE_MS
  ) {
    return;
  }
  await tokens()
    .touchLastUsed(grant.tokenId, now)
    .catch(() => undefined);
};

/**
 * The path the router is acting on: the mount it matched plus what remains.
 *
 * The request target as the client wrote it is not used. It need not be a
 * path at all (an absolute-form request line carries a whole URL), and it is
 * the router, not the client's spelling, that decides which handler runs.
 * Null when the router has not described the request; the caller must treat
 * that as barred.
 */
export const routedPathOf = (req: {
  baseUrl?: unknown;
  path?: unknown;
}): string | null =>
  typeof req.baseUrl === 'string' && typeof req.path === 'string'
    ? `${req.baseUrl}${req.path}`
    : null;

/**
 * The scope a request path requires, or null when tokens are barred from the
 * route family entirely.
 *
 * The router matches a path without regard to letter case, so the path is
 * judged the same way: `/API/auth` is the account routes whatever the client
 * typed. A value that is not a path is barred outright. A mapped prefix
 * covers its own route family only, so a longer name is another, unmapped
 * family and needs the admin scope.
 */
export const requiredScopeForPath = (path: unknown): ApiTokenScope | null => {
  if (typeof path !== 'string' || !path.startsWith('/')) return null;
  const routed = lowerAscii(path);
  if (FORBIDDEN_PREFIXES.some(prefix => routed.startsWith(prefix))) return null;
  const match = PATH_SCOPES.find(entry => withinFamily(routed, entry.prefix));
  return match ? match.scope : 'admin';
};

export const assertTokenAllowsPath = (
  grant: ApiGrant,
  path: string | null
): void => {
  const { scopes } = grant;
  const required = requiredScopeForPath(path);
  if (required === null) throw new ApiTokenScopeError(null);
  if (scopes.includes('admin') || scopes.includes(required)) return;
  throw new ApiTokenScopeError(required);
};

export const listTokensForUser = (
  userId: string
): Promise<StoredApiTokenRecord[]> => tokens().listByUser(userId);

export const listAllTokens = (): Promise<StoredApiTokenRecord[]> =>
  tokens().listAll();

export const findTokenById = (
  tokenId: string
): Promise<StoredApiTokenRecord | null> => tokens().findById(tokenId);

export const revokeApiToken = async (tokenId: string): Promise<boolean> =>
  tokens().revoke(tokenId, Date.now());

/** Public projection: never exposes the hash. */
export const toPublicToken = (record: StoredApiTokenRecord) => ({
  id: record.id,
  name: record.name,
  tokenPrefix: record.token_prefix,
  scopes: parseTokenScopes(record),
  createdAt: new Date(record.created_at).toISOString(),
  expiresAt: record.expires_at
    ? new Date(record.expires_at).toISOString()
    : null,
  // A key from before lifetimes were mandatory. It keeps working; replace it.
  neverExpires: record.expires_at === null,
  lastUsedAt: record.last_used_at
    ? new Date(record.last_used_at).toISOString()
    : null,
  revokedAt: record.revoked_at
    ? new Date(record.revoked_at).toISOString()
    : null,
});
