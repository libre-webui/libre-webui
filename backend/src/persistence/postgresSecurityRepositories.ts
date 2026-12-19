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

import type { PoolClient, QueryResultRow } from 'pg';
import type {
  ApiTokenRepository,
  AuthSessionRepository,
  GrantPrincipalType,
  GroupRepository,
  MfaRepository,
  OAuthIdentityRepository,
  ResourceGrantRepository,
  SecurityAuditRepository,
  SecurityRepositories,
  SecurityAuditQuery,
  StoredApiTokenRecord,
  StoredAuthSessionRecord,
  StoredGroupMemberRecord,
  StoredGroupRecord,
  StoredMfaRecoveryCodeRecord,
  StoredOAuthIdentityRecord,
  StoredResourceGrantRecord,
  StoredSecurityAuditEventRecord,
  StoredUserMfaRecord,
  StoredWebAuthnCredentialRecord,
  WebAuthnCredentialRepository,
} from './securityTypes.js';
import type { PostgresDatabase } from './postgresDatabase.js';

type NumericRow = QueryResultRow & Record<string, unknown>;

const number = (value: unknown, field: string): number => {
  const converted = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(converted)) {
    throw new Error(`PostgreSQL returned an invalid ${field}`);
  }
  return converted;
};

const nullableNumber = (value: unknown, field: string): number | null =>
  value === null || value === undefined ? null : number(value, field);

const changes = (rowCount: number | null): number => rowCount ?? 0;

const group = (row: NumericRow): StoredGroupRecord => ({
  ...(row as unknown as StoredGroupRecord),
  created_at: number(row.created_at, 'group created_at'),
  updated_at: number(row.updated_at, 'group updated_at'),
});

const groupMember = (row: NumericRow): StoredGroupMemberRecord => ({
  ...(row as unknown as StoredGroupMemberRecord),
  added_at: number(row.added_at, 'group member added_at'),
});

const grant = (row: NumericRow): StoredResourceGrantRecord => ({
  ...(row as unknown as StoredResourceGrantRecord),
  created_at: number(row.created_at, 'grant created_at'),
});

const authSession = (row: NumericRow): StoredAuthSessionRecord => ({
  ...(row as unknown as StoredAuthSessionRecord),
  created_at: number(row.created_at, 'session created_at'),
  last_seen_at: number(row.last_seen_at, 'session last_seen_at'),
  expires_at: number(row.expires_at, 'session expires_at'),
  revoked_at: nullableNumber(row.revoked_at, 'session revoked_at'),
  reauthenticated_at: nullableNumber(
    row.reauthenticated_at,
    'session reauthenticated_at'
  ),
  binding_key:
    typeof row.binding_key === 'string' && row.binding_key
      ? row.binding_key
      : null,
  token_generation: number(row.token_generation, 'session token_generation'),
  rotated_at: nullableNumber(row.rotated_at, 'session rotated_at'),
});

const apiToken = (row: NumericRow): StoredApiTokenRecord => ({
  ...(row as unknown as StoredApiTokenRecord),
  created_at: number(row.created_at, 'token created_at'),
  expires_at: nullableNumber(row.expires_at, 'token expires_at'),
  last_used_at: nullableNumber(row.last_used_at, 'token last_used_at'),
  revoked_at: nullableNumber(row.revoked_at, 'token revoked_at'),
});

const oauthIdentity = (row: NumericRow): StoredOAuthIdentityRecord => ({
  ...(row as unknown as StoredOAuthIdentityRecord),
  created_at: number(row.created_at, 'identity created_at'),
  updated_at: number(row.updated_at, 'identity updated_at'),
});

const auditEvent = (row: NumericRow): StoredSecurityAuditEventRecord => ({
  ...(row as unknown as StoredSecurityAuditEventRecord),
  occurred_at: number(row.occurred_at, 'audit occurred_at'),
});

const userMfa = (row: NumericRow): StoredUserMfaRecord => ({
  ...(row as unknown as StoredUserMfaRecord),
  activated_at: nullableNumber(row.activated_at, 'mfa activated_at'),
  last_used_step: nullableNumber(row.last_used_step, 'mfa last_used_step'),
  created_at: number(row.created_at, 'mfa created_at'),
  updated_at: number(row.updated_at, 'mfa updated_at'),
});

const mfaRecoveryCode = (row: NumericRow): StoredMfaRecoveryCodeRecord => ({
  ...(row as unknown as StoredMfaRecoveryCodeRecord),
  created_at: number(row.created_at, 'recovery code created_at'),
  used_at: nullableNumber(row.used_at, 'recovery code used_at'),
});

const webauthnCredential = (
  row: NumericRow
): StoredWebAuthnCredentialRecord => ({
  ...(row as unknown as StoredWebAuthnCredentialRecord),
  sign_count: number(row.sign_count, 'credential sign_count'),
  created_at: number(row.created_at, 'credential created_at'),
  last_used_at: nullableNumber(row.last_used_at, 'credential last_used_at'),
});

class PostgresGroupRepository implements GroupRepository {
  constructor(private readonly database: PostgresDatabase) {}

  async list(): Promise<StoredGroupRecord[]> {
    const result = await this.database.query(
      'SELECT * FROM user_groups ORDER BY name'
    );
    return result.rows.map(group);
  }

  async findById(groupId: string): Promise<StoredGroupRecord | null> {
    const result = await this.database.query(
      'SELECT * FROM user_groups WHERE id = $1',
      [groupId]
    );
    return result.rows[0] ? group(result.rows[0]) : null;
  }

  async findByName(name: string): Promise<StoredGroupRecord | null> {
    const result = await this.database.query(
      'SELECT * FROM user_groups WHERE name = $1',
      [name]
    );
    return result.rows[0] ? group(result.rows[0]) : null;
  }

  async insert(record: StoredGroupRecord): Promise<void> {
    await this.database.query(
      `INSERT INTO user_groups
         (id, name, description, created_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        record.id,
        record.name,
        record.description,
        record.created_by,
        record.created_at,
        record.updated_at,
      ]
    );
  }

  async update(
    groupId: string,
    patch: { name?: string; description?: string | null; updated_at: number }
  ): Promise<boolean> {
    const assignments: string[] = [];
    const values: Array<string | number | null> = [];
    if (patch.name !== undefined) {
      values.push(patch.name);
      assignments.push(`name = $${values.length}`);
    }
    if (patch.description !== undefined) {
      values.push(patch.description);
      assignments.push(`description = $${values.length}`);
    }
    values.push(patch.updated_at);
    assignments.push(`updated_at = $${values.length}`);
    values.push(groupId);
    const result = await this.database.query(
      `UPDATE user_groups SET ${assignments.join(', ')} WHERE id = $${values.length}`,
      values
    );
    return changes(result.rowCount) > 0;
  }

  async delete(groupId: string): Promise<boolean> {
    const result = await this.database.query(
      'DELETE FROM user_groups WHERE id = $1',
      [groupId]
    );
    return changes(result.rowCount) > 0;
  }

  async listMembers(groupId: string): Promise<StoredGroupMemberRecord[]> {
    const result = await this.database.query(
      'SELECT * FROM user_group_members WHERE group_id = $1 ORDER BY added_at',
      [groupId]
    );
    return result.rows.map(groupMember);
  }

  async listGroupIdsForUser(userId: string): Promise<string[]> {
    const result = await this.database.query(
      'SELECT group_id FROM user_group_members WHERE user_id = $1',
      [userId]
    );
    return result.rows.map(row => String(row.group_id));
  }

  async listGroupsForUser(userId: string): Promise<StoredGroupRecord[]> {
    const result = await this.database.query(
      `SELECT g.* FROM user_groups g
         JOIN user_group_members m ON m.group_id = g.id
        WHERE m.user_id = $1
        ORDER BY g.name`,
      [userId]
    );
    return result.rows.map(group);
  }

  async addMember(member: StoredGroupMemberRecord): Promise<boolean> {
    const result = await this.database.query(
      `INSERT INTO user_group_members (group_id, user_id, added_by, added_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (group_id, user_id) DO NOTHING`,
      [member.group_id, member.user_id, member.added_by, member.added_at]
    );
    return changes(result.rowCount) > 0;
  }

  async removeMember(groupId: string, userId: string): Promise<boolean> {
    const result = await this.database.query(
      'DELETE FROM user_group_members WHERE group_id = $1 AND user_id = $2',
      [groupId, userId]
    );
    return changes(result.rowCount) > 0;
  }

  async removeUserFromAllGroups(userId: string): Promise<number> {
    const result = await this.database.query(
      'DELETE FROM user_group_members WHERE user_id = $1',
      [userId]
    );
    return changes(result.rowCount);
  }
}

class PostgresResourceGrantRepository implements ResourceGrantRepository {
  constructor(private readonly database: PostgresDatabase) {}

  async listForResource(
    resourceType: string,
    resourceId: string
  ): Promise<StoredResourceGrantRecord[]> {
    const result = await this.database.query(
      `SELECT * FROM resource_grants
        WHERE resource_type = $1 AND resource_id = $2
        ORDER BY created_at`,
      [resourceType, resourceId]
    );
    return result.rows.map(grant);
  }

  async listForPrincipal(
    principalType: GrantPrincipalType,
    principalId: string
  ): Promise<StoredResourceGrantRecord[]> {
    const result = await this.database.query(
      `SELECT * FROM resource_grants
        WHERE principal_type = $1 AND principal_id = $2
        ORDER BY created_at`,
      [principalType, principalId]
    );
    return result.rows.map(grant);
  }

  async findById(grantId: string): Promise<StoredResourceGrantRecord | null> {
    const result = await this.database.query(
      'SELECT * FROM resource_grants WHERE id = $1',
      [grantId]
    );
    return result.rows[0] ? grant(result.rows[0]) : null;
  }

  async listEffective(
    resourceType: string,
    resourceId: string,
    userId: string,
    groupIds: readonly string[]
  ): Promise<StoredResourceGrantRecord[]> {
    const values: Array<string> = [resourceType, resourceId, userId];
    let groupPredicate = '';
    if (groupIds.length) {
      const placeholders = groupIds.map(groupId => {
        values.push(groupId);
        return `$${values.length}`;
      });
      groupPredicate = ` OR (principal_type = 'group' AND principal_id IN (${placeholders.join(', ')}))`;
    }
    const result = await this.database.query(
      `SELECT * FROM resource_grants
        WHERE resource_type = $1 AND resource_id = $2
          AND ((principal_type = 'user' AND principal_id = $3)${groupPredicate})`,
      values
    );
    return result.rows.map(grant);
  }

  async upsert(record: StoredResourceGrantRecord): Promise<void> {
    await this.database.query(
      `INSERT INTO resource_grants
         (id, resource_type, resource_id, owner_user_id,
          principal_type, principal_id, permission, created_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (resource_type, resource_id, principal_type, principal_id)
       DO UPDATE SET permission = EXCLUDED.permission,
                     created_by = EXCLUDED.created_by,
                     created_at = EXCLUDED.created_at`,
      [
        record.id,
        record.resource_type,
        record.resource_id,
        record.owner_user_id,
        record.principal_type,
        record.principal_id,
        record.permission,
        record.created_by,
        record.created_at,
      ]
    );
  }

  async delete(grantId: string): Promise<boolean> {
    const result = await this.database.query(
      'DELETE FROM resource_grants WHERE id = $1',
      [grantId]
    );
    return changes(result.rowCount) > 0;
  }

  async deleteForResource(
    resourceType: string,
    resourceId: string
  ): Promise<number> {
    const result = await this.database.query(
      'DELETE FROM resource_grants WHERE resource_type = $1 AND resource_id = $2',
      [resourceType, resourceId]
    );
    return changes(result.rowCount);
  }

  async deleteForPrincipal(
    principalType: GrantPrincipalType,
    principalId: string
  ): Promise<number> {
    const result = await this.database.query(
      'DELETE FROM resource_grants WHERE principal_type = $1 AND principal_id = $2',
      [principalType, principalId]
    );
    return changes(result.rowCount);
  }

  async deleteForOwner(ownerUserId: string): Promise<number> {
    const result = await this.database.query(
      'DELETE FROM resource_grants WHERE owner_user_id = $1',
      [ownerUserId]
    );
    return changes(result.rowCount);
  }
}

class PostgresAuthSessionRepository implements AuthSessionRepository {
  constructor(private readonly database: PostgresDatabase) {}

  async insert(session: StoredAuthSessionRecord): Promise<void> {
    await this.database.query(
      `INSERT INTO auth_sessions
         (id, user_id, kind, ip_hash, user_agent,
          created_at, last_seen_at, expires_at, revoked_at, revoked_by,
          reauthenticated_at, binding_key, token_generation, rotated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [
        session.id,
        session.user_id,
        session.kind,
        session.ip_hash,
        session.user_agent,
        session.created_at,
        session.last_seen_at,
        session.expires_at,
        session.revoked_at,
        session.revoked_by,
        session.reauthenticated_at,
        session.binding_key,
        session.token_generation,
        session.rotated_at,
      ]
    );
  }

  async findById(sessionId: string): Promise<StoredAuthSessionRecord | null> {
    const result = await this.database.query(
      'SELECT * FROM auth_sessions WHERE id = $1',
      [sessionId]
    );
    return result.rows[0] ? authSession(result.rows[0]) : null;
  }

  async listByUser(userId: string): Promise<StoredAuthSessionRecord[]> {
    const result = await this.database.query(
      `SELECT * FROM auth_sessions
        WHERE user_id = $1
        ORDER BY last_seen_at DESC`,
      [userId]
    );
    return result.rows.map(authSession);
  }

  async findUsable(
    sessionId: string,
    now: number,
    idleCutoff: number | null
  ): Promise<StoredAuthSessionRecord | null> {
    const result = await this.database.query(
      `SELECT * FROM auth_sessions
        WHERE id = $1 AND revoked_at IS NULL AND expires_at > $2
          AND ($3::bigint IS NULL OR last_seen_at > $3::bigint)`,
      [sessionId, now, idleCutoff]
    );
    return result.rows[0] ? authSession(result.rows[0]) : null;
  }

  async touch(
    sessionId: string,
    lastSeenAt: number,
    idleCutoff: number | null
  ): Promise<boolean> {
    const result = await this.database.query(
      `UPDATE auth_sessions SET last_seen_at = $1
        WHERE id = $2 AND revoked_at IS NULL AND expires_at > $1
          AND ($3::bigint IS NULL OR last_seen_at > $3::bigint)`,
      [lastSeenAt, sessionId, idleCutoff]
    );
    return changes(result.rowCount) > 0;
  }

  async bindKey(
    sessionId: string,
    bindingKey: string,
    now: number
  ): Promise<boolean> {
    const result = await this.database.query(
      `UPDATE auth_sessions
          SET binding_key = $1,
              token_generation = token_generation + 1,
              rotated_at = $3
        WHERE id = $2 AND binding_key IS NULL
          AND revoked_at IS NULL AND expires_at > $3`,
      [bindingKey, sessionId, now]
    );
    return changes(result.rowCount) > 0;
  }

  async advanceGeneration(
    sessionId: string,
    expectedGeneration: number,
    rotatedAt: number
  ): Promise<boolean> {
    const result = await this.database.query(
      `UPDATE auth_sessions
          SET token_generation = token_generation + 1, rotated_at = $1
        WHERE id = $2 AND token_generation = $3
          AND revoked_at IS NULL AND expires_at > $1`,
      [rotatedAt, sessionId, expectedGeneration]
    );
    return changes(result.rowCount) > 0;
  }

  async markReauthenticated(
    sessionId: string,
    confirmedAt: number
  ): Promise<boolean> {
    const result = await this.database.query(
      `UPDATE auth_sessions SET reauthenticated_at = $1
        WHERE id = $2 AND revoked_at IS NULL AND expires_at > $1`,
      [confirmedAt, sessionId]
    );
    return changes(result.rowCount) > 0;
  }

  async revoke(
    sessionId: string,
    revokedAt: number,
    revokedBy: string
  ): Promise<boolean> {
    const result = await this.database.query(
      `UPDATE auth_sessions SET revoked_at = $1, revoked_by = $2
        WHERE id = $3 AND revoked_at IS NULL`,
      [revokedAt, revokedBy, sessionId]
    );
    return changes(result.rowCount) > 0;
  }

  async revokeAllForUser(
    userId: string,
    revokedAt: number,
    revokedBy: string,
    exceptSessionId?: string
  ): Promise<string[]> {
    const values: Array<string | number> = [revokedAt, revokedBy, userId];
    let exceptPredicate = '';
    if (exceptSessionId) {
      values.push(exceptSessionId);
      exceptPredicate = ` AND id != $${values.length}`;
    }
    const result = await this.database.query(
      `UPDATE auth_sessions SET revoked_at = $1, revoked_by = $2
        WHERE user_id = $3 AND revoked_at IS NULL${exceptPredicate}
        RETURNING id`,
      values
    );
    return result.rows.map(row => String(row.id));
  }

  async deleteExpired(before: number): Promise<number> {
    const result = await this.database.query(
      'DELETE FROM auth_sessions WHERE expires_at < $1',
      [before]
    );
    return changes(result.rowCount);
  }

  async deleteForUser(userId: string): Promise<number> {
    const result = await this.database.query(
      'DELETE FROM auth_sessions WHERE user_id = $1',
      [userId]
    );
    return changes(result.rowCount);
  }
}

class PostgresApiTokenRepository implements ApiTokenRepository {
  constructor(private readonly database: PostgresDatabase) {}

  async insert(token: StoredApiTokenRecord): Promise<void> {
    await this.database.query(
      `INSERT INTO api_tokens
         (id, user_id, name, token_hash, token_prefix, scopes,
          created_at, expires_at, last_used_at, revoked_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        token.id,
        token.user_id,
        token.name,
        token.token_hash,
        token.token_prefix,
        token.scopes,
        token.created_at,
        token.expires_at,
        token.last_used_at,
        token.revoked_at,
      ]
    );
  }

  async findByHash(tokenHash: string): Promise<StoredApiTokenRecord | null> {
    const result = await this.database.query(
      'SELECT * FROM api_tokens WHERE token_hash = $1',
      [tokenHash]
    );
    return result.rows[0] ? apiToken(result.rows[0]) : null;
  }

  async findById(tokenId: string): Promise<StoredApiTokenRecord | null> {
    const result = await this.database.query(
      'SELECT * FROM api_tokens WHERE id = $1',
      [tokenId]
    );
    return result.rows[0] ? apiToken(result.rows[0]) : null;
  }

  async listByUser(userId: string): Promise<StoredApiTokenRecord[]> {
    const result = await this.database.query(
      'SELECT * FROM api_tokens WHERE user_id = $1 ORDER BY created_at DESC',
      [userId]
    );
    return result.rows.map(apiToken);
  }

  async listAll(): Promise<StoredApiTokenRecord[]> {
    const result = await this.database.query(
      'SELECT * FROM api_tokens ORDER BY created_at DESC'
    );
    return result.rows.map(apiToken);
  }

  async touchLastUsed(tokenId: string, lastUsedAt: number): Promise<boolean> {
    const result = await this.database.query(
      'UPDATE api_tokens SET last_used_at = $1 WHERE id = $2',
      [lastUsedAt, tokenId]
    );
    return changes(result.rowCount) > 0;
  }

  async revoke(tokenId: string, revokedAt: number): Promise<boolean> {
    const result = await this.database.query(
      'UPDATE api_tokens SET revoked_at = $1 WHERE id = $2 AND revoked_at IS NULL',
      [revokedAt, tokenId]
    );
    return changes(result.rowCount) > 0;
  }

  async deleteForUser(userId: string): Promise<number> {
    const result = await this.database.query(
      'DELETE FROM api_tokens WHERE user_id = $1',
      [userId]
    );
    return changes(result.rowCount);
  }
}

class PostgresOAuthIdentityRepository implements OAuthIdentityRepository {
  constructor(private readonly database: PostgresDatabase) {}

  async find(
    provider: string,
    subject: string
  ): Promise<StoredOAuthIdentityRecord | null> {
    const result = await this.database.query(
      'SELECT * FROM oauth_identities WHERE provider = $1 AND subject = $2',
      [provider, subject]
    );
    return result.rows[0] ? oauthIdentity(result.rows[0]) : null;
  }

  async listByUser(userId: string): Promise<StoredOAuthIdentityRecord[]> {
    const result = await this.database.query(
      'SELECT * FROM oauth_identities WHERE user_id = $1 ORDER BY created_at',
      [userId]
    );
    return result.rows.map(oauthIdentity);
  }

  async upsert(identity: StoredOAuthIdentityRecord): Promise<void> {
    await this.database.query(
      `INSERT INTO oauth_identities
         (provider, subject, user_id, email, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (provider, subject) DO UPDATE SET
         user_id = EXCLUDED.user_id,
         email = EXCLUDED.email,
         updated_at = EXCLUDED.updated_at`,
      [
        identity.provider,
        identity.subject,
        identity.user_id,
        identity.email,
        identity.created_at,
        identity.updated_at,
      ]
    );
  }

  async deleteForUser(userId: string): Promise<number> {
    const result = await this.database.query(
      'DELETE FROM oauth_identities WHERE user_id = $1',
      [userId]
    );
    return changes(result.rowCount);
  }
}

class PostgresSecurityAuditRepository implements SecurityAuditRepository {
  constructor(private readonly database: PostgresDatabase) {}

  async insert(event: StoredSecurityAuditEventRecord): Promise<void> {
    await this.database.query(
      `INSERT INTO security_audit_events
         (id, occurred_at, actor_user_id, actor_kind, action,
          target_type, target_id, result, request_id, ip_hash, details)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        event.id,
        event.occurred_at,
        event.actor_user_id,
        event.actor_kind,
        event.action,
        event.target_type,
        event.target_id,
        event.result,
        event.request_id,
        event.ip_hash,
        event.details,
      ]
    );
  }

  async query(
    query: SecurityAuditQuery
  ): Promise<StoredSecurityAuditEventRecord[]> {
    const conditions: string[] = [];
    const values: Array<string | number> = [];
    if (query.action) {
      values.push(query.action);
      conditions.push(`action = $${values.length}`);
    }
    if (query.actorUserId) {
      values.push(query.actorUserId);
      conditions.push(`actor_user_id = $${values.length}`);
    }
    if (query.result) {
      values.push(query.result);
      conditions.push(`result = $${values.length}`);
    }
    if (query.targetType) {
      values.push(query.targetType);
      conditions.push(`target_type = $${values.length}`);
    }
    if (query.before !== undefined) {
      values.push(query.before);
      conditions.push(`occurred_at < $${values.length}`);
    }
    if (query.after !== undefined) {
      values.push(query.after);
      conditions.push(`occurred_at > $${values.length}`);
    }
    const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
    values.push(query.limit);
    const result = await this.database.query(
      `SELECT * FROM security_audit_events${where}
        ORDER BY occurred_at DESC, id DESC
        LIMIT $${values.length}`,
      values
    );
    return result.rows.map(auditEvent);
  }

  async deleteBefore(before: number): Promise<number> {
    const result = await this.database.query(
      'DELETE FROM security_audit_events WHERE occurred_at < $1',
      [before]
    );
    return changes(result.rowCount);
  }
}

class PostgresMfaRepository implements MfaRepository {
  constructor(private readonly database: PostgresDatabase) {}

  async find(userId: string): Promise<StoredUserMfaRecord | null> {
    const result = await this.database.query(
      'SELECT * FROM user_mfa WHERE user_id = $1',
      [userId]
    );
    return result.rows[0] ? userMfa(result.rows[0]) : null;
  }

  async upsert(record: StoredUserMfaRecord): Promise<void> {
    await this.database.query(
      `INSERT INTO user_mfa
         (user_id, totp_secret, activated_at, last_used_step,
          created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (user_id) DO UPDATE SET
         totp_secret = excluded.totp_secret,
         activated_at = excluded.activated_at,
         last_used_step = excluded.last_used_step,
         updated_at = excluded.updated_at`,
      [
        record.user_id,
        record.totp_secret,
        record.activated_at,
        record.last_used_step,
        record.created_at,
        record.updated_at,
      ]
    );
  }

  async activate(
    userId: string,
    activatedAt: number,
    updatedAt: number
  ): Promise<boolean> {
    const result = await this.database.query(
      `UPDATE user_mfa SET activated_at = $1, updated_at = $2
        WHERE user_id = $3 AND activated_at IS NULL`,
      [activatedAt, updatedAt, userId]
    );
    return changes(result.rowCount) > 0;
  }

  async markStepUsed(
    userId: string,
    step: number,
    updatedAt: number
  ): Promise<boolean> {
    const result = await this.database.query(
      `UPDATE user_mfa SET last_used_step = $1, updated_at = $2
        WHERE user_id = $3
          AND (last_used_step IS NULL OR last_used_step < $1)`,
      [step, updatedAt, userId]
    );
    return changes(result.rowCount) > 0;
  }

  async delete(userId: string): Promise<boolean> {
    return this.database.transaction(async client => {
      await client.query('DELETE FROM mfa_recovery_codes WHERE user_id = $1', [
        userId,
      ]);
      const result = await client.query(
        'DELETE FROM user_mfa WHERE user_id = $1',
        [userId]
      );
      return changes(result.rowCount) > 0;
    });
  }

  async replaceRecoveryCodes(
    userId: string,
    records: StoredMfaRecoveryCodeRecord[]
  ): Promise<void> {
    await this.database.transaction(async client => {
      await client.query('DELETE FROM mfa_recovery_codes WHERE user_id = $1', [
        userId,
      ]);
      for (const record of records) {
        await client.query(
          `INSERT INTO mfa_recovery_codes
             (id, user_id, code_lookup, created_at, used_at)
           VALUES ($1, $2, $3, $4, $5)`,
          [
            record.id,
            record.user_id,
            record.code_lookup,
            record.created_at,
            record.used_at,
          ]
        );
      }
    });
  }

  async findRecoveryCode(
    codeLookup: string
  ): Promise<StoredMfaRecoveryCodeRecord | null> {
    const result = await this.database.query(
      'SELECT * FROM mfa_recovery_codes WHERE code_lookup = $1',
      [codeLookup]
    );
    return result.rows[0] ? mfaRecoveryCode(result.rows[0]) : null;
  }

  async consumeRecoveryCode(id: string, usedAt: number): Promise<boolean> {
    const result = await this.database.query(
      `UPDATE mfa_recovery_codes SET used_at = $1
        WHERE id = $2 AND used_at IS NULL`,
      [usedAt, id]
    );
    return changes(result.rowCount) > 0;
  }

  async countUnusedRecoveryCodes(userId: string): Promise<number> {
    const result = await this.database.query(
      `SELECT COUNT(*) AS count FROM mfa_recovery_codes
        WHERE user_id = $1 AND used_at IS NULL`,
      [userId]
    );
    return number(result.rows[0]?.count, 'recovery code count');
  }

  async deleteRecoveryCodes(userId: string): Promise<number> {
    const result = await this.database.query(
      'DELETE FROM mfa_recovery_codes WHERE user_id = $1',
      [userId]
    );
    return changes(result.rowCount);
  }
}

class PostgresWebAuthnCredentialRepository implements WebAuthnCredentialRepository {
  constructor(private readonly database: PostgresDatabase) {}

  async insert(record: StoredWebAuthnCredentialRecord): Promise<void> {
    await this.database.query(
      `INSERT INTO webauthn_credentials
         (id, user_id, credential_lookup, credential_data, name,
          sign_count, created_at, last_used_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        record.id,
        record.user_id,
        record.credential_lookup,
        record.credential_data,
        record.name,
        record.sign_count,
        record.created_at,
        record.last_used_at,
      ]
    );
  }

  async findByLookup(
    credentialLookup: string
  ): Promise<StoredWebAuthnCredentialRecord | null> {
    const result = await this.database.query(
      'SELECT * FROM webauthn_credentials WHERE credential_lookup = $1',
      [credentialLookup]
    );
    return result.rows[0] ? webauthnCredential(result.rows[0]) : null;
  }

  async listByUser(userId: string): Promise<StoredWebAuthnCredentialRecord[]> {
    const result = await this.database.query(
      `SELECT * FROM webauthn_credentials
        WHERE user_id = $1
        ORDER BY created_at ASC`,
      [userId]
    );
    return result.rows.map(webauthnCredential);
  }

  async updateSignCount(
    id: string,
    signCount: number,
    lastUsedAt: number
  ): Promise<boolean> {
    const result = await this.database.query(
      `UPDATE webauthn_credentials SET sign_count = $1, last_used_at = $2
        WHERE id = $3`,
      [signCount, lastUsedAt, id]
    );
    return changes(result.rowCount) > 0;
  }

  async delete(id: string, userId: string): Promise<boolean> {
    const result = await this.database.query(
      'DELETE FROM webauthn_credentials WHERE id = $1 AND user_id = $2',
      [id, userId]
    );
    return changes(result.rowCount) > 0;
  }

  async deleteForUser(userId: string): Promise<number> {
    const result = await this.database.query(
      'DELETE FROM webauthn_credentials WHERE user_id = $1',
      [userId]
    );
    return changes(result.rowCount);
  }

  async countForUser(userId: string): Promise<number> {
    const result = await this.database.query(
      'SELECT COUNT(*) AS count FROM webauthn_credentials WHERE user_id = $1',
      [userId]
    );
    return number(result.rows[0]?.count, 'webauthn credential count');
  }

  async countAll(): Promise<number> {
    const result = await this.database.query(
      'SELECT COUNT(*) AS count FROM webauthn_credentials'
    );
    return number(result.rows[0]?.count, 'webauthn credential count');
  }
}

export const createPostgresSecurityRepositories = (
  database: PostgresDatabase
): SecurityRepositories => ({
  groups: new PostgresGroupRepository(database),
  grants: new PostgresResourceGrantRepository(database),
  authSessions: new PostgresAuthSessionRepository(database),
  apiTokens: new PostgresApiTokenRepository(database),
  oauthIdentities: new PostgresOAuthIdentityRepository(database),
  audit: new PostgresSecurityAuditRepository(database),
  mfa: new PostgresMfaRepository(database),
  webauthnCredentials: new PostgresWebAuthnCredentialRepository(database),
});

/** Create transaction-scoped repositories over one pinned pooled client. */
export const createPostgresTransactionalSecurityRepositories = (
  database: PostgresDatabase,
  client: PoolClient
): SecurityRepositories => {
  const transactionDatabase = {
    query: client.query.bind(client),
    transaction: async <T>(operation: (nested: PoolClient) => Promise<T>) =>
      operation(client),
  } as unknown as PostgresDatabase;
  return createPostgresSecurityRepositories(transactionDatabase);
};
