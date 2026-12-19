/*
 * Libre WebUI
 * Copyright (C) 2025 Kroonen AI, Inc.
 * Licensed under the Apache License, Version 2.0 (the "License");
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { PoolClient, QueryResultRow } from 'pg';
import type { PostgresRuntimeConfig } from './postgresConfig.js';
import {
  createPostgresDatabase,
  type PostgresDatabase,
  type PostgresQueryExecutor,
} from './postgresDatabase.js';
import { POSTGRES_MIGRATIONS } from './postgresMigrationRegistry.js';
import {
  PostgresMigrationError,
  runPostgresMigrationCoordinator,
} from './postgresMigrations.js';
import { inspectPostgresSchema } from './postgresSchemaInspector.js';
import {
  POSTGRES_SQLITE_IMPORT_SCHEMA_SQL,
  SQLITE_IMPORT_TABLE as IMPORT_TABLE,
  SQLITE_IMPORT_TABLE_STATE as IMPORT_TABLE_STATE,
  SQLITE_STORAGE_IMPORT_TABLE as STORAGE_IMPORT_TABLE,
} from './postgresImportState.js';
import {
  preflightSQLiteMigrationLedger,
  SQLITE_MIGRATION_CONTRACT,
} from './sqliteMigrations.js';
import { getPluginDefinitionFingerprint } from '../utils/pluginDefinitionTrust.js';
import type { Plugin } from '../types/index.js';
import { encodePostgresWorkMessageContent } from '../platform/workPersistence/workMessageContentCodec.js';

const IMPORT_LOCK = '6840141877227442765';
const BATCH_SIZE = 250;
const POSTGRES_TARGET_SCHEMA_VERSION =
  POSTGRES_MIGRATIONS[POSTGRES_MIGRATIONS.length - 1]!.version;

export type SQLiteToPostgresMigrationMode = 'dry-run' | 'apply' | 'validate';

type ValueKind = 'text' | 'integer' | 'number' | 'binary';

interface ColumnMapping {
  source: string;
  target: string;
  kind: ValueKind;
}

interface TableMapping {
  source: string;
  target: string;
  columns: readonly ColumnMapping[];
  sourceKey: readonly string[];
  targetKey: readonly string[];
  deferredColumns?: readonly string[];
  projectSourceRow?: (
    database: Database.Database,
    row: Record<string, unknown>
  ) => Record<string, unknown>;
  overridingSystemValue?: boolean;
  afterImport?: (client: PoolClient) => Promise<void>;
}

export interface SQLiteToPostgresTableReport {
  sourceTable: string;
  targetTable: string;
  rows: number;
  /** Checksum of the exact, untouched SQLite source rows. */
  checksum: string;
  status: 'planned' | 'imported' | 'resumed' | 'verified';
}

export interface SQLiteToPostgresMigrationPhaseAnalysis {
  name: string;
  items: number;
  checksum: string;
  warnings: string[];
  blockers: string[];
}

export interface SQLiteToPostgresMigrationPhaseReport {
  name: string;
  items: number;
  checksum: string;
  status: 'planned' | 'imported' | 'resumed' | 'verified';
}

export interface SQLiteToPostgresMigrationPhaseContext {
  sourceDatabase: Database.Database;
  sourcePath: string;
  target: PostgresQueryExecutor;
  sourceFingerprint: string;
}

/** Bounded extension seam for storage-aware conversion under the import lock. */
export interface SQLiteToPostgresMigrationPhase {
  analyze(input: {
    sourceDatabase: Database.Database;
    sourcePath: string;
  }): Promise<SQLiteToPostgresMigrationPhaseAnalysis>;
  apply(
    input: SQLiteToPostgresMigrationPhaseContext & { resume: boolean }
  ): Promise<void>;
  validate(input: SQLiteToPostgresMigrationPhaseContext): Promise<void>;
  rollback?(input: SQLiteToPostgresMigrationPhaseContext): Promise<void>;
  close?(): Promise<void>;
}

export interface SQLiteToPostgresMigrationReport {
  mode: SQLiteToPostgresMigrationMode;
  sourceSchemaVersion: number;
  sourceFingerprint: string;
  targetSchemaVersion: number | null;
  targetInitialized: boolean;
  targetEmpty: boolean;
  compatible: boolean;
  resumed: boolean;
  tables: SQLiteToPostgresTableReport[];
  phases: SQLiteToPostgresMigrationPhaseReport[];
  warnings: string[];
  blockers: string[];
}

export interface SQLiteToPostgresMigrationOptions {
  sourcePath: string;
  /** Defaults to the source data directory's `plugins` child. */
  sourcePluginsPath?: string;
  postgres: PostgresRuntimeConfig;
  mode: SQLiteToPostgresMigrationMode;
  resume?: boolean;
  storagePhase?: SQLiteToPostgresMigrationPhase;
}

interface SourceTableManifest {
  mapping: TableMapping;
  rows: number;
  /** Checksum of the untouched SQLite rows; this is part of import identity. */
  checksum: string;
  /** Checksum of the deterministic rows expected in PostgreSQL. */
  targetChecksum: string;
}

interface SourceAnalysis {
  database: Database.Database;
  sourcePath: string;
  schemaVersion: number;
  fingerprint: string;
  tables: SourceTableManifest[];
  phases: Array<{
    implementation: SQLiteToPostgresMigrationPhase;
    analysis: SQLiteToPostgresMigrationPhaseAnalysis;
  }>;
  warnings: string[];
  blockers: string[];
}

interface TargetInspection {
  initialized: boolean;
  schemaVersion: number | null;
  structurallyCompatible: boolean;
  resumableSchemaPrefix: boolean;
  empty: boolean;
  importStatus: 'absent' | 'running' | 'complete' | 'failed';
  importFingerprint: string | null;
}

interface ImportRow extends QueryResultRow {
  source_fingerprint: string;
  status: 'running' | 'complete' | 'failed';
}

interface ImportTableRow extends QueryResultRow {
  source_table: string;
  target_table: string;
  row_count: string | number;
  checksum: string;
  status: 'complete';
}

export class SQLiteToPostgresMigrationError extends Error {
  constructor(
    message: string,
    readonly report?: SQLiteToPostgresMigrationReport
  ) {
    super(message);
    this.name = 'SQLiteToPostgresMigrationError';
  }
}

const quote = (identifier: string): string => {
  if (!/^[a-z_][a-z0-9_]*$/.test(identifier)) {
    throw new Error('Unsafe persistence identifier');
  }
  return `"${identifier}"`;
};

const mappedColumns = (
  names: readonly string[],
  options: {
    rename?: Readonly<Record<string, string>>;
    integers?: readonly string[];
    numbers?: readonly string[];
    binary?: readonly string[];
  } = {}
): ColumnMapping[] => {
  const integers = new Set(options.integers ?? []);
  const numbers = new Set(options.numbers ?? []);
  const binary = new Set(options.binary ?? []);
  return names.map(source => ({
    source,
    target: options.rename?.[source] ?? source,
    kind: binary.has(source)
      ? 'binary'
      : integers.has(source)
        ? 'integer'
        : numbers.has(source)
          ? 'number'
          : 'text',
  }));
};

const table = (
  source: string,
  target: string,
  names: readonly string[],
  key: readonly string[],
  options: Parameters<typeof mappedColumns>[1] &
    Pick<
      TableMapping,
      | 'deferredColumns'
      | 'projectSourceRow'
      | 'overridingSystemValue'
      | 'afterImport'
    > = {}
): TableMapping => ({
  source,
  target,
  columns: mappedColumns(names, options),
  sourceKey: key,
  targetKey: key.map(column => options.rename?.[column] ?? column),
  ...(options.deferredColumns
    ? { deferredColumns: options.deferredColumns }
    : {}),
  ...(options.projectSourceRow
    ? { projectSourceRow: options.projectSourceRow }
    : {}),
  ...(options.overridingSystemValue ? { overridingSystemValue: true } : {}),
  ...(options.afterImport ? { afterImport: options.afterImport } : {}),
});

const sessionMessageParentLookups = new WeakMap<
  Database.Database,
  (parentId: unknown) => boolean
>();

const projectSessionMessageRow = (
  database: Database.Database,
  row: Record<string, unknown>
): Record<string, unknown> => {
  const parentId = row.parent_id;
  if (parentId === null || parentId === undefined) return row;
  let parentExists = sessionMessageParentLookups.get(database);
  if (!parentExists) {
    const statement = database.prepare(
      'SELECT 1 FROM session_messages WHERE id = ?'
    );
    parentExists = candidate => Boolean(statement.get(candidate));
    sessionMessageParentLookups.set(database, parentExists);
  }
  // SQLite never constrained this legacy branch-group pointer. PostgreSQL
  // does, so preserve every resolvable value and deterministically clear only
  // references whose message no longer exists.
  return parentExists(parentId) ? row : { ...row, parent_id: null };
};

const projectWorkMessageRow = (
  _database: Database.Database,
  row: Record<string, unknown>
): Record<string, unknown> => {
  if (typeof row.content !== 'string') return row;
  return { ...row, content: encodePostgresWorkMessageContent(row.content) };
};

const timestamps = [
  'created_at',
  'updated_at',
  'uploaded_at',
  'timestamp',
  'approved_at',
  'approved_at',
  'activated_at',
  'consent_confirmed_at',
  'started_at',
  'finished_at',
  'available_at',
  'lease_expires_at',
  'cancellation_requested_at',
  'last_heartbeat_at',
  'occurred_at',
  'last_accessed',
  'last_updated',
] as const;

const TABLE_MAPPINGS: readonly TableMapping[] = Object.freeze([
  table(
    'users',
    'users',
    [
      'id',
      'username',
      'email',
      'email_lookup',
      'password_hash',
      'role',
      'account_status',
      'approved_at',
      'approved_by',
      'avatar',
      'created_at',
      'updated_at',
    ],
    ['id'],
    { integers: timestamps }
  ),
  table(
    'personas',
    'personas',
    [
      'id',
      'user_id',
      'name',
      'description',
      'model',
      'parameters',
      'avatar',
      'background',
      'embedding_model',
      'memory_settings',
      'mutation_settings',
      'bindings',
      'created_at',
      'updated_at',
    ],
    ['id'],
    { integers: timestamps }
  ),
  table(
    'session_folders',
    'session_folders',
    ['id', 'user_id', 'name', 'created_at', 'updated_at'],
    ['id'],
    { integers: timestamps }
  ),
  table(
    'knowledge_collections',
    'knowledge_collections',
    ['id', 'user_id', 'name', 'created_at', 'updated_at'],
    ['id'],
    { integers: timestamps }
  ),
  table(
    'sessions',
    'sessions',
    [
      'id',
      'user_id',
      'title',
      'model',
      'persona_id',
      'provider_type',
      'provider_id',
      'created_at',
      'updated_at',
      'archived',
      'settings',
      'folder_id',
      'pinned',
    ],
    ['id'],
    { integers: [...timestamps, 'archived', 'pinned'] }
  ),
  table(
    'session_messages',
    'session_messages',
    [
      'id',
      'session_id',
      'role',
      'content',
      'thinking',
      'timestamp',
      'message_index',
      'model',
      'provider_metadata',
      'images',
      'statistics',
      'artifacts',
      'parent_id',
      'branch_index',
      'is_active',
      'rating',
    ],
    ['id'],
    {
      integers: [
        ...timestamps,
        'message_index',
        'branch_index',
        'is_active',
        'rating',
      ],
      deferredColumns: ['parent_id'],
      projectSourceRow: projectSessionMessageRow,
    }
  ),
  table(
    'notes',
    'notes',
    ['id', 'user_id', 'title', 'content', 'pinned', 'created_at', 'updated_at'],
    ['id'],
    { integers: [...timestamps, 'pinned'] }
  ),
  table(
    'note_revisions',
    'note_revisions',
    ['id', 'note_id', 'title', 'content', 'created_at'],
    ['id'],
    { integers: ['created_at'] }
  ),
  table(
    'note_attachments',
    'note_attachments',
    [
      'id',
      'note_id',
      'blob_id',
      'filename',
      'content_type',
      'size',
      'created_at',
    ],
    ['id'],
    { integers: ['size', 'created_at'] }
  ),
  table(
    'documents',
    'documents',
    [
      'id',
      'user_id',
      'filename',
      'title',
      'content',
      'file_type',
      'size',
      'session_id',
      'collection_id',
      'metadata',
      'uploaded_at',
      'created_at',
      'updated_at',
    ],
    ['id'],
    { integers: [...timestamps, 'size'] }
  ),
  table(
    'document_chunks',
    'document_chunks',
    [
      'id',
      'document_id',
      'chunk_index',
      'content',
      'start_char',
      'end_char',
      'embedding',
      'created_at',
    ],
    ['id'],
    {
      integers: [...timestamps, 'chunk_index', 'start_char', 'end_char'],
    }
  ),
  table(
    'user_preferences',
    'user_preferences',
    ['id', 'user_id', 'key', 'value', 'created_at', 'updated_at'],
    ['id'],
    { integers: timestamps }
  ),
  table(
    'system_settings',
    'system_settings',
    ['key', 'value', 'updated_at'],
    ['key'],
    { integers: timestamps }
  ),
  table(
    'plugin_credentials',
    'plugin_credentials',
    [
      'id',
      'user_id',
      'plugin_id',
      'api_key',
      'routing_auth_fingerprint',
      'created_at',
      'updated_at',
    ],
    ['id'],
    { integers: timestamps }
  ),
  table(
    'plugin_variables',
    'plugin_variables',
    [
      'id',
      'user_id',
      'plugin_id',
      'variable_name',
      'variable_value',
      'is_encrypted',
      'created_at',
      'updated_at',
    ],
    ['id'],
    { integers: [...timestamps, 'is_encrypted'] }
  ),
  table(
    'plugin_discovered_models',
    'plugin_discovered_models',
    ['user_id', 'plugin_id', 'models_json', 'updated_at'],
    ['user_id', 'plugin_id'],
    { integers: timestamps }
  ),
  table(
    'plugin_discovered_capability_models',
    'plugin_discovered_capability_models',
    ['user_id', 'plugin_id', 'capability', 'models_json', 'updated_at'],
    ['user_id', 'plugin_id', 'capability'],
    { integers: timestamps }
  ),
  table(
    'plugin_activations',
    'plugin_activations',
    ['user_id', 'plugin_id', 'activated_at'],
    ['user_id', 'plugin_id'],
    { integers: timestamps }
  ),
  table(
    'plugin_definition_approvals',
    'plugin_definition_approvals',
    [
      'plugin_id',
      'definition_fingerprint',
      'source_path',
      'approved_by_user_id',
      'approved_at',
    ],
    ['plugin_id'],
    { integers: timestamps }
  ),
  table(
    'plugin_definitions',
    'plugin_definitions',
    [
      'plugin_id',
      'definition_json',
      'definition_fingerprint',
      'approved_by_user_id',
      'approved_at',
      'created_at',
      'updated_at',
    ],
    ['plugin_id'],
    { integers: timestamps }
  ),
  table(
    'plugin_usage_events',
    'plugin_usage_events',
    [
      'id',
      'user_id',
      'plugin_id',
      'plugin_name',
      'capability',
      'model',
      'status',
      'prompt_tokens',
      'completion_tokens',
      'total_tokens',
      'input_units',
      'output_units',
      'unit_kind',
      'duration_ms',
      'created_at',
    ],
    ['id'],
    {
      integers: [
        ...timestamps,
        'prompt_tokens',
        'completion_tokens',
        'total_tokens',
        'input_units',
        'output_units',
        'duration_ms',
      ],
    }
  ),
  table(
    'voice_profiles',
    'voice_profiles',
    [
      'id',
      'user_id',
      'name',
      'name_lookup',
      'plugin_id',
      'model',
      'routing_fingerprint',
      'reference_audio',
      'reference_text',
      'audio_mime_type',
      'audio_format',
      'audio_size',
      'consent_confirmed_at',
      'consent_expires_at',
      'revoked_at',
      'transfer_count',
      'last_transfer_at',
      'created_at',
      'updated_at',
    ],
    ['id'],
    {
      integers: [
        ...timestamps,
        'audio_size',
        'consent_expires_at',
        'revoked_at',
        'transfer_count',
        'last_transfer_at',
      ],
      binary: ['name', 'reference_audio', 'reference_text'],
    }
  ),
  table(
    'persona_memories',
    'platform_persona_memories',
    [
      'id',
      'user_id',
      'persona_id',
      'content',
      'timestamp',
      'context',
      'importance_score',
      'memory_type',
      'access_count',
      'last_accessed',
      'decay_factor',
      'consolidated_from',
    ],
    ['id'],
    {
      rename: {
        content: 'encrypted_content',
        context: 'encrypted_context',
        consolidated_from: 'encrypted_consolidated_from',
      },
      integers: [...timestamps, 'access_count'],
      numbers: ['importance_score', 'decay_factor'],
    }
  ),
  table(
    'persona_states',
    'platform_persona_states',
    [
      'persona_id',
      'user_id',
      'runtime_state',
      'mutation_log',
      'last_updated',
      'version',
    ],
    ['persona_id'],
    {
      rename: {
        runtime_state: 'encrypted_runtime_state',
        mutation_log: 'encrypted_mutation_log',
      },
      integers: [...timestamps, 'version'],
    }
  ),
  table(
    'media_generation_jobs',
    'platform_media_generation_jobs',
    [
      'id',
      'user_id',
      'provider_job_id',
      'plugin_id',
      'model',
      'prompt',
      'status',
      'options_json',
      'gallery_id',
      'error',
      'created_at',
      'updated_at',
    ],
    ['id'],
    {
      rename: {
        prompt: 'encrypted_prompt',
        options_json: 'encrypted_options',
        error: 'encrypted_error',
      },
      integers: timestamps,
    }
  ),
  table(
    'platform_event_stream_heads',
    'platform_event_stream_heads',
    ['stream_id', 'last_sequence'],
    ['stream_id'],
    { integers: ['last_sequence'] }
  ),
  table(
    'platform_jobs',
    'platform_jobs',
    [
      'id',
      'job_type',
      'actor_user_id',
      'state',
      'payload_format',
      'payload',
      'idempotency_scope',
      'idempotency_key_hash',
      'request_fingerprint',
      'priority',
      'attempt_count',
      'max_attempts',
      'available_at',
      'lease_owner',
      'lease_token',
      'lease_expires_at',
      'cancellation_requested_at',
      'cancellation_reason',
      'progress_current',
      'progress_total',
      'progress_message',
      'result_reference',
      'error_code',
      'error_summary',
      'created_at',
      'updated_at',
      'started_at',
      'finished_at',
    ],
    ['id'],
    {
      integers: [
        ...timestamps,
        'priority',
        'attempt_count',
        'max_attempts',
        'lease_token',
        'progress_current',
        'progress_total',
      ],
    }
  ),
  table(
    'platform_job_attempts',
    'platform_job_attempts',
    [
      'job_id',
      'attempt_number',
      'lease_token',
      'worker_id',
      'started_at',
      'last_heartbeat_at',
      'finished_at',
      'outcome',
      'error_code',
      'error_summary',
    ],
    ['job_id', 'attempt_number'],
    {
      integers: [...timestamps, 'attempt_number', 'lease_token'],
    }
  ),
  table(
    'platform_events',
    'platform_events',
    [
      'global_cursor',
      'event_id',
      'request_fingerprint',
      'stream_id',
      'stream_sequence',
      'event_type',
      'subject_id',
      'actor_user_id',
      'payload_format',
      'payload',
      'occurred_at',
    ],
    ['global_cursor'],
    {
      integers: [...timestamps, 'global_cursor', 'stream_sequence'],
      overridingSystemValue: true,
      afterImport: async client => {
        await client.query(
          `SELECT setval(
             pg_get_serial_sequence('platform_events', 'global_cursor'),
             GREATEST(COALESCE((SELECT MAX(global_cursor) FROM platform_events), 0), 1),
             EXISTS(SELECT 1 FROM platform_events)
           )`
        );
      },
    }
  ),
  table(
    'platform_resource_deletion_tombstones',
    'platform_resource_deletion_tombstones',
    [
      'resource_type',
      'resource_id',
      'owner_user_id',
      'deletion_incarnation',
      'deletion_token',
      'deleted_at',
      'completed_at',
    ],
    ['resource_type', 'resource_id'],
    {
      integers: ['deletion_incarnation', 'deleted_at', 'completed_at'],
    }
  ),
  table(
    'work_policies',
    'work_policies',
    [
      'id',
      'name',
      'image',
      'memory_limit',
      'cpu_limit',
      'pids_limit',
      'network_default',
      'workspace_size',
      'idle_timeout_ms',
      'gui_enabled',
      'takeover_enabled',
      'approvals_required',
      'created_at',
      'updated_at',
    ],
    ['id'],
    {
      integers: [
        ...timestamps,
        'pids_limit',
        'network_default',
        'idle_timeout_ms',
        'gui_enabled',
        'takeover_enabled',
        'approvals_required',
      ],
    }
  ),
  table(
    'work_tasks',
    'work_tasks',
    [
      'id',
      'user_id',
      'title',
      'model',
      'provider_type',
      'provider_id',
      'status',
      'network_enabled',
      'volume_name',
      'container_name',
      'host_path',
      'policy_id',
      'preview_url',
      'preview_status',
      'persona_id',
      'status_blurb',
      'is_agent',
      'last_seen_at',
      'approvals_enabled',
      'created_at',
      'updated_at',
    ],
    ['id'],
    {
      integers: [
        ...timestamps,
        'network_enabled',
        'is_agent',
        'last_seen_at',
        'approvals_enabled',
      ],
    }
  ),
  table(
    'work_runs',
    'work_runs',
    [
      'id',
      'task_id',
      'model',
      'provider_type',
      'provider_id',
      'status',
      'error',
      'created_at',
      'started_at',
      'finished_at',
      'summary',
      'changed_files',
      'exit_state',
      'think',
    ],
    ['id'],
    { integers: timestamps }
  ),
  table(
    'work_messages',
    'work_messages',
    [
      'id',
      'task_id',
      'run_id',
      'role',
      'kind',
      'content',
      'metadata',
      'message_index',
      'created_at',
    ],
    ['id'],
    {
      integers: [...timestamps, 'message_index'],
      projectSourceRow: projectWorkMessageRow,
    }
  ),
  table(
    'work_approvals',
    'work_approvals',
    [
      'id',
      'task_id',
      'run_id',
      'user_id',
      'tool_call_id',
      'tool_name',
      'summary',
      'status',
      'scope',
      'created_at',
      'resolved_at',
      'expires_at',
    ],
    ['id'],
    {
      integers: [...timestamps, 'resolved_at', 'expires_at'],
    }
  ),
  table(
    'work_approval_rules',
    'work_approval_rules',
    ['id', 'task_id', 'user_id', 'tool_name', 'pattern', 'created_at'],
    ['id'],
    { integers: timestamps }
  ),
  table(
    'user_groups',
    'user_groups',
    ['id', 'name', 'description', 'created_by', 'created_at', 'updated_at'],
    ['id'],
    { integers: timestamps }
  ),
  table(
    'user_group_members',
    'user_group_members',
    ['group_id', 'user_id', 'added_by', 'added_at'],
    ['group_id', 'user_id'],
    { integers: [...timestamps, 'added_at'] }
  ),
  table(
    'resource_grants',
    'resource_grants',
    [
      'id',
      'resource_type',
      'resource_id',
      'owner_user_id',
      'principal_type',
      'principal_id',
      'permission',
      'created_by',
      'created_at',
    ],
    ['id'],
    { integers: timestamps }
  ),
  table(
    'auth_sessions',
    'auth_sessions',
    [
      'id',
      'user_id',
      'kind',
      'ip_hash',
      'user_agent',
      'created_at',
      'last_seen_at',
      'expires_at',
      'revoked_at',
      'revoked_by',
      'reauthenticated_at',
      'binding_key',
      'token_generation',
      'rotated_at',
    ],
    ['id'],
    {
      integers: [
        ...timestamps,
        'last_seen_at',
        'expires_at',
        'revoked_at',
        'reauthenticated_at',
        'token_generation',
        'rotated_at',
      ],
    }
  ),
  table(
    'api_tokens',
    'api_tokens',
    [
      'id',
      'user_id',
      'name',
      'token_hash',
      'token_prefix',
      'scopes',
      'created_at',
      'expires_at',
      'last_used_at',
      'revoked_at',
    ],
    ['id'],
    {
      integers: [...timestamps, 'expires_at', 'last_used_at', 'revoked_at'],
    }
  ),
  table(
    'oauth_identities',
    'oauth_identities',
    ['provider', 'subject', 'user_id', 'email', 'created_at', 'updated_at'],
    ['provider', 'subject'],
    { integers: timestamps }
  ),
  table(
    'security_audit_events',
    'security_audit_events',
    [
      'id',
      'occurred_at',
      'actor_user_id',
      'actor_kind',
      'action',
      'target_type',
      'target_id',
      'result',
      'request_id',
      'ip_hash',
      'details',
    ],
    ['id'],
    { integers: timestamps }
  ),
  table(
    'calendars',
    'calendars',
    ['id', 'user_id', 'name', 'color', 'created_at', 'updated_at'],
    ['id'],
    { integers: timestamps }
  ),
  table(
    'calendar_events',
    'calendar_events',
    [
      'id',
      'user_id',
      'title',
      'notes',
      'start_at',
      'end_at',
      'all_day',
      'recurrence',
      'calendar_id',
      'reminder_minutes',
      'last_reminded_occurrence',
      'created_at',
      'updated_at',
    ],
    ['id'],
    {
      integers: [
        ...timestamps,
        'start_at',
        'end_at',
        'all_day',
        'reminder_minutes',
        'last_reminded_occurrence',
      ],
    }
  ),
  table(
    'automations',
    'automations',
    [
      'id',
      'user_id',
      'name',
      'instructions',
      'triggers',
      'provider',
      'model',
      'notify',
      'status',
      'target',
      'work_policy_id',
      'work_task_id',
      'webhook_secret_hash',
      'next_run_at',
      'last_run_at',
      'created_at',
      'updated_at',
    ],
    ['id'],
    { integers: [...timestamps, 'next_run_at', 'last_run_at'] }
  ),
  table(
    'automation_runs',
    'automation_runs',
    [
      'id',
      'automation_id',
      'user_id',
      'scheduled_for',
      'started_at',
      'finished_at',
      'status',
      'session_id',
      'assistant_message_id',
      'work_task_id',
      'error',
      'seen_at',
      'created_at',
    ],
    ['id'],
    { integers: [...timestamps, 'scheduled_for', 'seen_at'] }
  ),
  table(
    'tool_servers',
    'tool_servers',
    [
      'id',
      'user_id',
      'name',
      'description',
      'kind',
      'base_url',
      'spec',
      'spec_digest',
      'spec_revision',
      'auth_mode',
      'auth_header',
      'access_mode',
      'enabled',
      'timeout_ms',
      'max_response_bytes',
      'created_at',
      'updated_at',
    ],
    ['id'],
    {
      integers: [
        ...timestamps,
        'spec_revision',
        'enabled',
        'timeout_ms',
        'max_response_bytes',
      ],
    }
  ),
  table(
    'tool_server_tools',
    'tool_server_tools',
    [
      'id',
      'server_id',
      'name',
      'description',
      'params_schema',
      'detail',
      'side_effect',
      'enabled',
      'created_at',
      'updated_at',
    ],
    ['id'],
    { integers: [...timestamps, 'side_effect', 'enabled'] }
  ),
  table(
    'tool_server_credentials',
    'tool_server_credentials',
    ['id', 'server_id', 'user_id', 'secret', 'created_at', 'updated_at'],
    ['id'],
    { integers: timestamps }
  ),
  table(
    'tool_approvals',
    'tool_approvals',
    [
      'id',
      'user_id',
      'session_id',
      'server_id',
      'tool_name',
      'call_id',
      'arguments_digest',
      'scope',
      'status',
      'created_at',
      'resolved_at',
      'expires_at',
    ],
    ['id'],
    { integers: [...timestamps, 'resolved_at', 'expires_at'] }
  ),
  table(
    'prompts',
    'prompts',
    [
      'id',
      'user_id',
      'slug',
      'title',
      'description',
      'content',
      'variables',
      'tags',
      'version',
      'created_at',
      'updated_at',
    ],
    ['id'],
    { integers: [...timestamps, 'version'] }
  ),
  table(
    'prompt_versions',
    'prompt_versions',
    ['id', 'prompt_id', 'version', 'content', 'variables', 'created_at'],
    ['id'],
    { integers: [...timestamps, 'version'] }
  ),
  table(
    'skills',
    'skills',
    [
      'id',
      'user_id',
      'slug',
      'name',
      'description',
      'instructions',
      'enabled',
      'version',
      'created_at',
      'updated_at',
      'approval_policy',
      'approval_tools',
    ],
    ['id'],
    { integers: [...timestamps, 'enabled', 'version'] }
  ),
  table(
    'skill_versions',
    'skill_versions',
    ['id', 'skill_id', 'version', 'instructions', 'created_at'],
    ['id'],
    { integers: [...timestamps, 'version'] }
  ),
  table(
    'skill_files',
    'skill_files',
    ['id', 'skill_id', 'path', 'content', 'size', 'created_at', 'updated_at'],
    ['id'],
    { integers: [...timestamps, 'size'] }
  ),
  table(
    'channels',
    'channels',
    [
      'id',
      'type',
      'name',
      'description',
      'dm_key',
      'created_by',
      'created_at',
      'updated_at',
      'archived_at',
    ],
    ['id'],
    { integers: [...timestamps, 'archived_at'] }
  ),
  table(
    'channel_members',
    'channel_members',
    ['channel_id', 'user_id', 'role', 'joined_at', 'last_read_at'],
    ['channel_id', 'user_id'],
    { integers: ['joined_at', 'last_read_at'] }
  ),
  table(
    'channel_messages',
    'channel_messages',
    [
      'id',
      'channel_id',
      'user_id',
      'parent_id',
      'author_kind',
      'model',
      'content',
      'metadata',
      'created_at',
      'updated_at',
      'edited_at',
      'deleted_at',
      'pinned_at',
      'pinned_by',
    ],
    ['id'],
    {
      integers: [...timestamps, 'edited_at', 'deleted_at', 'pinned_at'],
    }
  ),
  table(
    'channel_reactions',
    'channel_reactions',
    ['id', 'message_id', 'user_id', 'emoji', 'created_at'],
    ['id'],
    { integers: timestamps }
  ),
  table(
    'channel_attachments',
    'channel_attachments',
    [
      'id',
      'message_id',
      'channel_id',
      'blob_id',
      'filename',
      'content_type',
      'size',
      'created_by',
      'created_at',
    ],
    ['id'],
    { integers: [...timestamps, 'size'] }
  ),
  table(
    'notifications',
    'notifications',
    [
      'id',
      'user_id',
      'type',
      'title',
      'body',
      'href',
      'source_key',
      'created_at',
      'read_at',
    ],
    ['id'],
    { integers: [...timestamps, 'read_at'] }
  ),
  table(
    'webhook_targets',
    'webhook_targets',
    [
      'id',
      'name',
      'url',
      'secret',
      'events',
      'enabled',
      'created_by',
      'created_at',
      'updated_at',
    ],
    ['id'],
    { integers: [...timestamps, 'enabled'] }
  ),
  table(
    'model_tariffs',
    'model_tariffs',
    [
      'id',
      'plugin_id',
      'model',
      'input_per_million',
      'output_per_million',
      'unit_price',
      'currency',
      'effective_from',
      'created_by',
      'created_at',
    ],
    ['id'],
    {
      integers: [...timestamps, 'effective_from'],
      numbers: ['input_per_million', 'output_per_million', 'unit_price'],
    }
  ),
  table(
    'usage_budgets',
    'usage_budgets',
    [
      'id',
      'name',
      'principal_type',
      'principal_id',
      'period',
      'amount_usd',
      'mode',
      'created_by',
      'created_at',
      'updated_at',
    ],
    ['id'],
    { integers: [...timestamps], numbers: ['amount_usd'] }
  ),
  table(
    'message_feedback',
    'message_feedback',
    [
      'id',
      'user_id',
      'session_id',
      'message_id',
      'rating',
      'tags',
      'comment',
      'model',
      'plugin_id',
      'snapshot',
      'created_at',
      'updated_at',
    ],
    ['id'],
    { integers: [...timestamps, 'rating'] }
  ),
  table(
    'arena_votes',
    'arena_votes',
    [
      'id',
      'user_id',
      'compare_group',
      'model_a',
      'model_b',
      'winner',
      'created_at',
    ],
    ['id'],
    { integers: [...timestamps] }
  ),
  table(
    'eval_sets',
    'eval_sets',
    [
      'id',
      'user_id',
      'name',
      'description',
      'items',
      'created_at',
      'updated_at',
    ],
    ['id'],
    { integers: [...timestamps] }
  ),
  table(
    'eval_runs',
    'eval_runs',
    [
      'id',
      'set_id',
      'user_id',
      'label',
      'plugin_id',
      'model',
      'status',
      'results',
      'error',
      'created_at',
      'updated_at',
      'completed_at',
    ],
    ['id'],
    { integers: [...timestamps, 'completed_at'] }
  ),
  table(
    'user_mfa',
    'user_mfa',
    [
      'user_id',
      'totp_secret',
      'activated_at',
      'last_used_step',
      'created_at',
      'updated_at',
    ],
    ['user_id'],
    { integers: [...timestamps, 'last_used_step'] }
  ),
  table(
    'mfa_recovery_codes',
    'mfa_recovery_codes',
    ['id', 'user_id', 'code_lookup', 'created_at', 'used_at'],
    ['id'],
    { integers: [...timestamps, 'used_at'] }
  ),
  table(
    'webauthn_credentials',
    'webauthn_credentials',
    [
      'id',
      'user_id',
      'credential_lookup',
      'credential_data',
      'name',
      'sign_count',
      'created_at',
      'last_used_at',
    ],
    ['id'],
    { integers: [...timestamps, 'sign_count', 'last_used_at'] }
  ),
  table(
    'push_subscriptions',
    'push_subscriptions',
    [
      'id',
      'user_id',
      'session_id',
      'endpoint_lookup',
      'subscription',
      'user_agent',
      'created_at',
      'last_used_at',
    ],
    ['id'],
    { integers: [...timestamps, 'last_used_at'] }
  ),
  table(
    'recovery_drills',
    'recovery_drills',
    [
      'id',
      'status',
      'origin',
      'started_at',
      'finished_at',
      'snapshot_bytes',
      'rpo_seconds',
      'restore_ms',
      'error',
      'report',
      'created_by',
      'created_at',
    ],
    ['id'],
    {
      integers: [...timestamps, 'snapshot_bytes', 'rpo_seconds', 'restore_ms'],
    }
  ),
]);

interface SourceTextNulField {
  table: string;
  column: string;
  rows: number;
}

const sourceTextNulInventoryCache = new WeakMap<
  Database.Database,
  SourceTextNulField[]
>();

const sourceTextNulInventory = (
  database: Database.Database
): readonly SourceTextNulField[] => {
  const cached = sourceTextNulInventoryCache.get(database);
  if (cached) return cached;
  const inventory: SourceTextNulField[] = [];
  for (const mapping of TABLE_MAPPINGS) {
    const columns = mapping.columns.filter(column => column.kind === 'text');
    if (columns.length === 0) continue;
    const counts = database
      .prepare(
        `SELECT ${columns
          .map(
            column =>
              `COUNT(*) FILTER (WHERE instr(${quote(column.source)}, char(0)) > 0) AS ${quote(column.source)}`
          )
          .join(', ')}
           FROM ${quote(mapping.source)}`
      )
      .get() as Record<string, unknown>;
    for (const column of columns) {
      const rows = safeCount(counts[column.source]);
      if (rows > 0) {
        inventory.push({ table: mapping.source, column: column.source, rows });
      }
    }
  }
  sourceTextNulInventoryCache.set(database, inventory);
  return inventory;
};

const TARGET_DOMAIN_TABLES = Object.freeze([
  ...new Set([
    ...TABLE_MAPPINGS.map(mapping => mapping.target),
    'platform_blob_objects',
    'platform_generated_media',
    'platform_blob_references',
    'platform_blob_quota_usage',
    'platform_blob_quota_reservations',
    'platform_blob_quota_objects',
    'platform_vector_entries',
    'platform_vector_acl',
  ]),
]);

const TARGET_CONTROL_TABLES = new Set([
  'libre_schema_migrations',
  'libre_schema_compatibility',
  IMPORT_TABLE,
  IMPORT_TABLE_STATE,
  STORAGE_IMPORT_TABLE,
]);

const canonical = (value: unknown, kind: ValueKind): string => {
  if (value === null || value === undefined) return 'null';
  if (kind === 'binary') {
    if (!Buffer.isBuffer(value))
      throw new Error('Expected binary SQLite value');
    return `binary:${value.toString('base64')}`;
  }
  if (kind === 'integer') {
    if (typeof value === 'bigint') return `integer:${value.toString()}`;
    if (typeof value === 'number' && Number.isSafeInteger(value)) {
      return `integer:${value}`;
    }
    if (typeof value === 'string' && /^-?\d+$/.test(value)) {
      return `integer:${BigInt(value).toString()}`;
    }
    throw new Error('Expected an exact integer persistence value');
  }
  if (kind === 'number') {
    const parsed = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(parsed)) throw new Error('Expected a finite number');
    return `number:${parsed}`;
  }
  if (typeof value !== 'string')
    throw new Error('Expected text persistence value');
  return `text:${value}`;
};

const checksumRows = (
  rows: Iterable<Record<string, unknown>>,
  columns: readonly ColumnMapping[],
  side: 'source' | 'target'
): { rows: number; checksum: string } => {
  const hash = createHash('sha256');
  let count = 0;
  for (const row of rows) {
    hash.update(
      JSON.stringify(
        columns.map(column =>
          canonical(
            row[side === 'source' ? column.source : column.target],
            column.kind
          )
        )
      )
    );
    hash.update('\n');
    count += 1;
  }
  return { rows: count, checksum: hash.digest('hex') };
};

const sourceManifest = (
  database: Database.Database,
  mapping: TableMapping
): SourceTableManifest => {
  const selected = mapping.columns
    .map(column => quote(column.source))
    .join(', ');
  const order = mapping.sourceKey.map(quote).join(', ');
  const rows = database
    .prepare(
      `SELECT ${selected} FROM ${quote(mapping.source)} ORDER BY ${order}`
    )
    .iterate() as Iterable<Record<string, unknown>>;
  const source = checksumRows(rows, mapping.columns, 'source');
  if (!mapping.projectSourceRow) {
    return { mapping, ...source, targetChecksum: source.checksum };
  }
  const projectedRows = database
    .prepare(
      `SELECT ${selected} FROM ${quote(mapping.source)} ORDER BY ${order}`
    )
    .iterate() as Iterable<Record<string, unknown>>;
  const target = checksumRows(
    (function* () {
      for (const row of projectedRows) {
        yield mapping.projectSourceRow!(database, row);
      }
    })(),
    mapping.columns,
    'source'
  );
  if (target.rows !== source.rows) {
    throw new Error('SQLite import projection changed a table row count');
  }
  return {
    mapping,
    ...source,
    targetChecksum: target.checksum,
  };
};

const safeCount = (value: unknown): number => {
  const parsed = typeof value === 'bigint' ? Number(value) : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error('Persistence row count exceeds the supported range');
  }
  return parsed;
};

const sqliteCount = (database: Database.Database, sql: string): number => {
  const row = database.prepare(sql).get() as { count: unknown };
  return safeCount(row.count);
};

const sourceBlockers = (
  database: Database.Database,
  storagePhaseConfigured: boolean
): string[] => {
  const blockers: string[] = [];
  const blockedTables = [
    ['generated_images', 'gallery media requires coordinated blob transfer'],
    [
      'platform_blob_references',
      'blob references require coordinated blob transfer',
    ],
    [
      'platform_blob_quota_usage',
      'blob quota state requires coordinated blob transfer',
    ],
    [
      'platform_blob_quota_reservations',
      'blob reservations require coordinated blob transfer',
    ],
    [
      'platform_blob_quota_objects',
      'blob quota objects require coordinated blob transfer',
    ],
    [
      'platform_vector_entries',
      'encrypted embedded vectors require authenticated decrypt-and-reindex',
    ],
    ['platform_vector_acl', 'vector ACL rows depend on converted vectors'],
    [
      'platform_vector_attributes',
      'vector attributes depend on converted vectors',
    ],
  ] as const;
  if (!storagePhaseConfigured) {
    for (const [tableName, reason] of blockedTables) {
      const count = sqliteCount(
        database,
        `SELECT COUNT(*) AS count FROM ${quote(tableName)}`
      );
      if (count > 0) blockers.push(`${tableName}: ${count} row(s); ${reason}`);
    }
  }
  const linkedMediaJobs = sqliteCount(
    database,
    'SELECT COUNT(*) AS count FROM media_generation_jobs WHERE gallery_id IS NOT NULL'
  );
  if (!storagePhaseConfigured && linkedMediaJobs > 0) {
    blockers.push(
      `media_generation_jobs: ${linkedMediaJobs} row(s) reference gallery media that must be transferred first`
    );
  }
  const missingVoiceLookups = sqliteCount(
    database,
    'SELECT COUNT(*) AS count FROM voice_profiles WHERE name_lookup IS NULL'
  );
  if (missingVoiceLookups > 0) {
    blockers.push(
      `voice_profiles: ${missingVoiceLookups} row(s) lack keyed name lookups; start the current SQLite release once with the correct encryption key before migration`
    );
  }
  const unsupportedNulFields = sourceTextNulInventory(database).filter(
    field => !(field.table === 'work_messages' && field.column === 'content')
  );
  if (unsupportedNulFields.length > 0) {
    const maximumDetails = 8;
    const details = unsupportedNulFields
      .slice(0, maximumDetails)
      .map(field => `${field.table}.${field.column}: ${field.rows} row(s)`)
      .join(', ');
    const remainder = unsupportedNulFields.length - maximumDetails;
    blockers.push(
      `PostgreSQL text cannot represent U+0000 in mapped source fields: ${details}${remainder > 0 ? `, and ${remainder} more field(s)` : ''}`
    );
  }
  return blockers;
};

const sourceWarnings = (
  database: Database.Database,
  storagePhaseConfigured: boolean
): string[] => {
  const warnings: string[] = [];
  const danglingMessageParents = sqliteCount(
    database,
    `SELECT COUNT(*) AS count
       FROM session_messages AS child
       LEFT JOIN session_messages AS parent ON parent.id = child.parent_id
      WHERE child.parent_id IS NOT NULL AND parent.id IS NULL`
  );
  if (danglingMessageParents > 0) {
    const subject =
      danglingMessageParents === 1
        ? 'session-message parent reference points'
        : 'session-message parent references point';
    warnings.push(
      `${danglingMessageParents} ${subject} to absent messages and will be imported as NULL; source rows and source checksums remain unchanged.`
    );
  }
  const nulWorkMessages = sourceTextNulInventory(database).find(
    field => field.table === 'work_messages' && field.column === 'content'
  )?.rows;
  if (nulWorkMessages) {
    const subject =
      nulWorkMessages === 1
        ? 'Work-message content row contains'
        : 'Work-message content rows contain';
    warnings.push(
      `${nulWorkMessages} ${subject} U+0000 and will use PostgreSQL's reversible JSON-string storage; logical content and raw source checksums remain unchanged.`
    );
  }
  if (!storagePhaseConfigured) {
    const embeddedMemories = sqliteCount(
      database,
      'SELECT COUNT(*) AS count FROM persona_memories WHERE embedding IS NOT NULL'
    );
    if (embeddedMemories > 0) {
      warnings.push(
        `${embeddedMemories} legacy persona-memory embedding(s) are derived data and must be rebuilt in the selected PostgreSQL vector store; encrypted memory payloads are preserved exactly.`
      );
    }
  }
  return warnings;
};

interface SourceFile {
  suffix: '' | '-wal';
  path: string;
  stat: fs.BigIntStats;
}

const sameFileState = (left: fs.BigIntStats, right: fs.BigIntStats): boolean =>
  left.dev === right.dev &&
  left.ino === right.ino &&
  left.nlink === right.nlink &&
  left.size === right.size &&
  left.mtimeNs === right.mtimeNs &&
  left.ctimeNs === right.ctimeNs;

const sourceFiles = (sourcePath: string): SourceFile[] => {
  const result: SourceFile[] = [];
  for (const suffix of ['', '-wal'] as const) {
    const candidate = `${sourcePath}${suffix}`;
    let stat: fs.BigIntStats;
    try {
      stat = fs.lstatSync(candidate, { bigint: true });
    } catch (error) {
      if (
        suffix === '-wal' &&
        (error as NodeJS.ErrnoException).code === 'ENOENT'
      ) {
        continue;
      }
      throw new Error('Unable to inspect the SQLite migration source');
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) {
      throw new Error(
        'SQLite migration sources must be single-link regular files'
      );
    }
    result.push({ suffix, path: candidate, stat });
  }
  return result;
};

const copySourceFile = (source: SourceFile, destination: string): void => {
  const sourceDescriptor = fs.openSync(
    source.path,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)
  );
  let destinationDescriptor: number | undefined;
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    const opened = fs.fstatSync(sourceDescriptor, { bigint: true });
    if (!sameFileState(opened, source.stat)) {
      throw new Error('SQLite migration source changed before snapshot');
    }
    destinationDescriptor = fs.openSync(
      destination,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      0o600
    );
    let bytesRead = 0;
    while (
      (bytesRead = fs.readSync(
        sourceDescriptor,
        buffer,
        0,
        buffer.length,
        null
      )) > 0
    ) {
      let offset = 0;
      while (offset < bytesRead) {
        offset += fs.writeSync(
          destinationDescriptor,
          buffer,
          offset,
          bytesRead - offset
        );
      }
    }
    fs.fsyncSync(destinationDescriptor);
    const after = fs.fstatSync(sourceDescriptor, { bigint: true });
    if (!sameFileState(after, source.stat)) {
      throw new Error('SQLite migration source changed during snapshot');
    }
  } finally {
    buffer.fill(0);
    if (destinationDescriptor !== undefined)
      fs.closeSync(destinationDescriptor);
    fs.closeSync(sourceDescriptor);
  }
};

const PLUGIN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_PLUGIN_DEFINITION_BYTES = 8 * 1024 * 1024;

const readStablePluginDefinition = (
  filePath: string,
  expected: fs.BigIntStats
): string => {
  if (
    !expected.isFile() ||
    expected.isSymbolicLink() ||
    expected.nlink !== 1n ||
    expected.size > BigInt(MAX_PLUGIN_DEFINITION_BYTES)
  ) {
    throw new Error(
      'Plugin migration sources must be bounded single-link regular files'
    );
  }
  const descriptor = fs.openSync(
    filePath,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)
  );
  try {
    const opened = fs.fstatSync(descriptor, { bigint: true });
    if (!sameFileState(expected, opened)) {
      throw new Error('Plugin definition changed before migration snapshot');
    }
    const content = fs.readFileSync(descriptor, 'utf8');
    const after = fs.fstatSync(descriptor, { bigint: true });
    if (!sameFileState(expected, after)) {
      throw new Error('Plugin definition changed during migration snapshot');
    }
    return content;
  } finally {
    fs.closeSync(descriptor);
  }
};

/** Capture node-local definitions into the private SQLite snapshot only. */
const capturePluginDefinitions = (
  database: Database.Database,
  configuredDirectory: string
): void => {
  const directory = path.resolve(configuredDirectory);
  let directoryStat: fs.BigIntStats;
  try {
    directoryStat = fs.lstatSync(directory, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error('Unable to inspect the plugin migration source directory');
  }
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
    throw new Error(
      'Plugin migration source must be a physical directory, not a link'
    );
  }
  const entries = fs
    .readdirSync(directory, { withFileTypes: true })
    .filter(
      entry => entry.name.endsWith('.json') && !entry.name.startsWith('.')
    )
    .sort((left, right) => left.name.localeCompare(right.name));
  const approval = database.prepare(
    `SELECT definition_fingerprint, source_path, approved_by_user_id, approved_at
       FROM plugin_definition_approvals WHERE plugin_id = ?`
  );
  const upsert = database.prepare(
    `INSERT INTO plugin_definitions
       (plugin_id, definition_json, definition_fingerprint,
        approved_by_user_id, approved_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(plugin_id) DO UPDATE SET
       definition_json = excluded.definition_json,
       definition_fingerprint = excluded.definition_fingerprint,
       approved_by_user_id = excluded.approved_by_user_id,
       approved_at = excluded.approved_at,
       created_at = excluded.created_at,
       updated_at = excluded.updated_at`
  );
  const capture = database.transaction(() => {
    for (const entry of entries) {
      const pluginId = path.basename(entry.name, '.json');
      if (!PLUGIN_ID_PATTERN.test(pluginId)) {
        throw new Error('Plugin migration source has an invalid definition ID');
      }
      const filePath = path.join(directory, entry.name);
      const stat = fs.lstatSync(filePath, { bigint: true });
      if (!entry.isFile() || entry.isSymbolicLink()) {
        throw new Error(
          'Plugin migration source contains an unsafe definition'
        );
      }
      const content = readStablePluginDefinition(filePath, stat);
      let fingerprint = createHash('sha256').update(content).digest('hex');
      let createdAt = Number(stat.birthtimeMs);
      let updatedAt = Number(stat.mtimeMs);
      let definitionMatchesId = false;
      try {
        const parsed = JSON.parse(content) as Plugin;
        definitionMatchesId =
          typeof parsed === 'object' &&
          parsed !== null &&
          parsed.id === pluginId;
        if (definitionMatchesId) {
          fingerprint = getPluginDefinitionFingerprint(parsed);
          if (Number.isSafeInteger(parsed.created_at)) {
            createdAt = parsed.created_at!;
          }
          if (Number.isSafeInteger(parsed.updated_at)) {
            updatedAt = parsed.updated_at!;
          }
        }
      } catch {
        // Preserve malformed bytes as an unapproved quarantine shadow.
      }
      const existingApproval = approval.get(pluginId) as
        | {
            definition_fingerprint: string;
            source_path: string;
            approved_by_user_id: string;
            approved_at: number;
          }
        | undefined;
      const approved =
        definitionMatchesId &&
        existingApproval?.definition_fingerprint === fingerprint &&
        path.resolve(existingApproval.source_path) === path.resolve(filePath);
      upsert.run(
        pluginId,
        content,
        fingerprint,
        approved ? existingApproval!.approved_by_user_id : null,
        approved ? existingApproval!.approved_at : null,
        createdAt,
        updatedAt
      );
    }
  });
  capture();
};

const withSourceSnapshot = async <T>(
  inputPath: string,
  inputPluginsPath: string | undefined,
  operation: (database: Database.Database) => Promise<T>
): Promise<T> => {
  const resolved = path.resolve(inputPath);
  const before = sourceFiles(resolved);
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), 'libre-sqlite-import-')
  );
  fs.chmodSync(directory, 0o700);
  const snapshotPath = path.join(directory, 'source.sqlite');
  let database: Database.Database | undefined;
  try {
    for (const source of before) {
      copySourceFile(source, `${snapshotPath}${source.suffix}`);
    }
    const after = sourceFiles(resolved);
    if (
      after.length !== before.length ||
      before.some(
        (source, index) =>
          source.suffix !== after[index]?.suffix ||
          !sameFileState(source.stat, after[index]!.stat)
      )
    ) {
      throw new Error(
        'SQLite migration source changed while it was being snapshotted; stop Libre and every worker before retrying'
      );
    }
    database = new Database(snapshotPath, { fileMustExist: true });
    if (database.pragma('quick_check', { simple: true }) !== 'ok') {
      throw new Error('SQLite migration snapshot failed quick_check');
    }
    capturePluginDefinitions(
      database,
      inputPluginsPath ?? path.join(path.dirname(resolved), 'plugins')
    );
    database.pragma('query_only = ON');
    if (
      database.prepare('SELECT * FROM pragma_foreign_key_check LIMIT 1').get()
    ) {
      throw new Error('SQLite migration snapshot has a foreign-key violation');
    }
    return await operation(database);
  } finally {
    database?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
};

const analyzeSource = async (
  database: Database.Database,
  sourcePath: string,
  storagePhase?: SQLiteToPostgresMigrationPhase
): Promise<SourceAnalysis> => {
  const compatibility = preflightSQLiteMigrationLedger(database);
  if (
    compatibility.status !== 'compatible' ||
    compatibility.currentVersion !== compatibility.targetVersion
  ) {
    throw new Error(
      'SQLite source must be started and fully migrated by this Libre release before PostgreSQL import'
    );
  }
  // Application timestamps/counters are safe JS integers, but reading them as
  // bigint avoids any accidental coercion while producing the migration
  // checksum. Run the existing schema inspector first because its PRAGMA sort
  // callbacks intentionally operate on ordinary numbers.
  database.defaultSafeIntegers(true);
  const tables = TABLE_MAPPINGS.map(mapping =>
    sourceManifest(database, mapping)
  );
  const phases = storagePhase
    ? [
        {
          implementation: storagePhase,
          analysis: await storagePhase.analyze({
            sourceDatabase: database,
            sourcePath,
          }),
        },
      ]
    : [];
  for (const phase of phases) {
    if (
      !/^[a-z][a-z0-9._-]{0,63}$/.test(phase.analysis.name) ||
      !Number.isSafeInteger(phase.analysis.items) ||
      phase.analysis.items < 0 ||
      !/^[0-9a-f]{64}$/.test(phase.analysis.checksum)
    ) {
      throw new Error('Storage migration phase returned an invalid manifest');
    }
  }
  const warnings = [
    ...sourceWarnings(database, Boolean(storagePhase)),
    ...phases.flatMap(phase => phase.analysis.warnings),
  ];
  const blockers = [
    ...sourceBlockers(database, Boolean(storagePhase)),
    ...phases.flatMap(phase => phase.analysis.blockers),
  ];
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        format: 1,
        sqliteMigrations: SQLITE_MIGRATION_CONTRACT,
        tables: tables.map(manifest => ({
          source: manifest.mapping.source,
          target: manifest.mapping.target,
          rows: manifest.rows,
          checksum: manifest.checksum,
        })),
        phases: phases.map(phase => ({
          name: phase.analysis.name,
          items: phase.analysis.items,
          checksum: phase.analysis.checksum,
        })),
      })
    )
    .digest('hex');
  return {
    database,
    sourcePath,
    schemaVersion: compatibility.currentVersion,
    fingerprint,
    tables,
    phases,
    warnings,
    blockers,
  };
};

const targetTablesPresent = async (
  database: PostgresQueryExecutor
): Promise<Set<string>> => {
  const result = await database.query<{ table_name: string }>(
    `SELECT table_name
       FROM information_schema.tables
      WHERE table_schema = current_schema()
        AND table_type = 'BASE TABLE'`
  );
  return new Set(result.rows.map(row => row.table_name));
};

const targetIsEmpty = async (
  database: PostgresQueryExecutor,
  present: ReadonlySet<string>
): Promise<boolean> => {
  const knownTables = new Set([
    ...TARGET_DOMAIN_TABLES,
    ...TARGET_CONTROL_TABLES,
  ]);
  if ([...present].some(tableName => !knownTables.has(tableName))) {
    return false;
  }
  for (const tableName of TARGET_DOMAIN_TABLES) {
    if (!present.has(tableName)) continue;
    const result = await database.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM ${quote(tableName)}`
    );
    if (result.rows[0]?.count !== '0') return false;
  }
  return true;
};

const inspectTarget = async (
  database: PostgresDatabase
): Promise<TargetInspection> => {
  const tables = await database.query<{
    ledger: string | null;
    imports: string | null;
  }>(
    `SELECT to_regclass('libre_schema_migrations')::text AS ledger,
            to_regclass('${IMPORT_TABLE}')::text AS imports`
  );
  const ledgerExists = Boolean(tables.rows[0]?.ledger);
  const importsExist = Boolean(tables.rows[0]?.imports);
  const present = await targetTablesPresent(database);
  // Before Libre has initialized the schema, *any* base table is structural
  // drift that the migration coordinator would reject. Once the exact ledger
  // exists, the application/control tables themselves are expected and
  // emptiness means they contain no imported domain rows and no unknown table.
  const empty = ledgerExists
    ? await targetIsEmpty(database, present)
    : present.size === 0;
  let schemaVersion: number | null = null;
  let structurallyCompatible = false;
  let resumableSchemaPrefix = false;
  if (ledgerExists) {
    const ledger = await database.query<{
      version: number;
      name: string;
      checksum: string;
    }>(
      `SELECT version, name, checksum
         FROM libre_schema_migrations
        ORDER BY version ASC`
    );
    const ledgerCompatible =
      ledger.rows.length === POSTGRES_MIGRATIONS.length &&
      POSTGRES_MIGRATIONS.every(
        (migration, index) =>
          Number(ledger.rows[index]?.version) === migration.version &&
          ledger.rows[index]?.name === migration.name &&
          ledger.rows[index]?.checksum === migration.checksum
      );
    const prefixMigrations = POSTGRES_MIGRATIONS.slice(0, ledger.rows.length);
    const workMessageContentVersion = POSTGRES_MIGRATIONS.find(
      migration => migration.name === 'work-message-content-json'
    )?.version;
    const supportedResumablePrefixes = new Set([
      POSTGRES_MIGRATIONS.length - 1,
      ...(workMessageContentVersion === undefined
        ? []
        : [workMessageContentVersion - 1]),
    ]);
    const ledgerPrefixCompatible =
      ledger.rows.length > 0 &&
      ledger.rows.length < POSTGRES_MIGRATIONS.length &&
      supportedResumablePrefixes.has(ledger.rows.length) &&
      prefixMigrations.every(
        (migration, index) =>
          Number(ledger.rows[index]?.version) === migration.version &&
          ledger.rows[index]?.name === migration.name &&
          ledger.rows[index]?.checksum === migration.checksum
      );
    schemaVersion = Number(ledger.rows[ledger.rows.length - 1]?.version ?? 0);
    if (ledgerCompatible) {
      structurallyCompatible = (
        await inspectPostgresSchema(database, POSTGRES_MIGRATIONS)
      ).compatible;
    } else if (ledgerPrefixCompatible) {
      resumableSchemaPrefix = (
        await inspectPostgresSchema(database, prefixMigrations)
      ).compatible;
    }
  }
  let importStatus: TargetInspection['importStatus'] = 'absent';
  let importFingerprint: string | null = null;
  if (importsExist) {
    const imports = await database.query<ImportRow>(
      `SELECT source_fingerprint, status
         FROM ${IMPORT_TABLE}
        ORDER BY created_at DESC
        LIMIT 2`
    );
    if (imports.rows.length > 1) {
      throw new Error('PostgreSQL contains multiple SQLite import identities');
    }
    const row = imports.rows[0];
    if (row) {
      importStatus = row.status;
      importFingerprint = row.source_fingerprint;
    }
  }
  return {
    initialized: ledgerExists,
    schemaVersion,
    structurallyCompatible,
    resumableSchemaPrefix,
    empty,
    importStatus,
    importFingerprint,
  };
};

const baseReport = (
  mode: SQLiteToPostgresMigrationMode,
  source: SourceAnalysis,
  target: TargetInspection,
  status: SQLiteToPostgresTableReport['status'],
  resume: boolean
): SQLiteToPostgresMigrationReport => {
  const hasImportIdentity = target.importStatus !== 'absent';
  const matchingImport =
    hasImportIdentity && target.importFingerprint === source.fingerprint;
  const completedImport = matchingImport && target.importStatus === 'complete';
  const incompleteImport =
    matchingImport &&
    (target.importStatus === 'running' || target.importStatus === 'failed');
  const resumableSchemaCandidate =
    target.resumableSchemaPrefix && incompleteImport;
  const resumableUpgrade = resumableSchemaCandidate && resume;
  const uninitializedTargetIsDirty = !target.initialized && !target.empty;
  const unjournaledInitializedTargetIsDirty =
    target.initialized &&
    target.structurallyCompatible &&
    !hasImportIdentity &&
    !target.empty;
  const mismatchedImport = hasImportIdentity && !matchingImport;
  const incompleteImportNeedsResume = incompleteImport && !resume;
  const currentSchemaCanApply =
    target.structurallyCompatible &&
    ((!hasImportIdentity && target.empty) ||
      completedImport ||
      (incompleteImport && resume));
  const targetCompatible =
    mode === 'validate'
      ? target.structurallyCompatible && completedImport
      : (!target.initialized && target.empty) ||
        currentSchemaCanApply ||
        resumableUpgrade;
  const unsupportedInitializedSchema =
    target.initialized &&
    !target.structurallyCompatible &&
    !resumableSchemaCandidate;
  return {
    mode,
    sourceSchemaVersion: source.schemaVersion,
    sourceFingerprint: source.fingerprint,
    targetSchemaVersion: target.schemaVersion,
    targetInitialized: target.initialized,
    targetEmpty: target.empty,
    compatible: source.blockers.length === 0 && targetCompatible,
    resumed: false,
    tables: source.tables.map(manifest => ({
      sourceTable: manifest.mapping.source,
      targetTable: manifest.mapping.target,
      rows: manifest.rows,
      checksum: manifest.checksum,
      status,
    })),
    phases: source.phases.map(phase => ({
      name: phase.analysis.name,
      items: phase.analysis.items,
      checksum: phase.analysis.checksum,
      status,
    })),
    warnings: [
      ...source.warnings,
      ...(resumableUpgrade
        ? [
            `PostgreSQL has the exact version ${target.schemaVersion} migration-ledger prefix and matching incomplete SQLite import; --resume can safely apply through version ${POSTGRES_TARGET_SCHEMA_VERSION} before continuing.`,
          ]
        : []),
    ],
    blockers: [
      ...source.blockers,
      ...(uninitializedTargetIsDirty
        ? [
            'PostgreSQL target schema is not empty; use a clean schema or the exact matching resumable import.',
          ]
        : []),
      ...(unjournaledInitializedTargetIsDirty
        ? [
            'PostgreSQL target contains domain rows without a SQLite import identity; use a clean schema or validate the original completed import.',
          ]
        : []),
      ...(mismatchedImport
        ? [
            'PostgreSQL target is associated with a different SQLite snapshot; use the exact matching source or a clean target.',
          ]
        : []),
      ...(incompleteImportNeedsResume
        ? [
            'PostgreSQL contains a matching incomplete SQLite import; rerun with resume enabled because this operation requires --resume.',
          ]
        : []),
      ...(unsupportedInitializedSchema
        ? [
            'PostgreSQL target schema is not structurally compatible with this SQLite import.',
          ]
        : []),
      ...(mode === 'validate' && !targetCompatible
        ? [
            'Validation requires the current PostgreSQL schema and the completed import identity for this SQLite snapshot.',
          ]
        : []),
    ],
  };
};

const createImportJournal = async (client: PoolClient): Promise<void> => {
  await client.query(POSTGRES_SQLITE_IMPORT_SCHEMA_SQL);
};

const updateCompatibility = async (
  client: PoolClient,
  status: 'migrating' | 'compatible' | 'incompatible',
  failureCode: string | null,
  schemaFingerprint?: string
): Promise<void> => {
  await client.query(
    `UPDATE libre_schema_compatibility
        SET status = $1, failure_code = $2,
            schema_fingerprint = COALESCE($3, schema_fingerprint),
            updated_at = $4
      WHERE singleton = 1`,
    [status, failureCode, schemaFingerprint ?? null, Date.now()]
  );
};

const readJournalTables = async (
  client: PoolClient,
  fingerprint: string
): Promise<Map<string, ImportTableRow>> => {
  const result = await client.query<ImportTableRow>(
    `SELECT source_table, target_table, row_count, checksum, status
       FROM ${IMPORT_TABLE_STATE}
      WHERE source_fingerprint = $1
      ORDER BY source_table ASC`,
    [fingerprint]
  );
  return new Map(result.rows.map(row => [row.source_table, row]));
};

const targetManifest = async (
  executor: PostgresQueryExecutor,
  mapping: TableMapping
): Promise<{ rows: number; checksum: string }> => {
  const selected = mapping.columns
    .map(column => quote(column.target))
    .join(', ');
  const order = mapping.targetKey.map(quote).join(', ');
  const hash = createHash('sha256');
  let offset = 0;
  let count = 0;
  while (true) {
    const result = await executor.query<
      Record<string, unknown> & QueryResultRow
    >(
      `SELECT ${selected}
         FROM ${quote(mapping.target)}
        ORDER BY ${order}
        LIMIT $1 OFFSET $2`,
      [BATCH_SIZE, offset]
    );
    for (const row of result.rows) {
      hash.update(
        JSON.stringify(
          mapping.columns.map(column =>
            canonical(row[column.target], column.kind)
          )
        )
      );
      hash.update('\n');
      count += 1;
    }
    if (result.rows.length < BATCH_SIZE) break;
    offset += result.rows.length;
  }
  return { rows: count, checksum: hash.digest('hex') };
};

const assertManifest = (
  source: SourceTableManifest,
  actual: { rows: number; checksum: string }
): void => {
  if (
    actual.rows !== source.rows ||
    actual.checksum !== source.targetChecksum
  ) {
    throw new Error(
      `PostgreSQL verification failed for imported table ${source.mapping.target}`
    );
  }
};

const insertSourceRows = async (
  database: Database.Database,
  client: PoolClient,
  mapping: TableMapping
): Promise<void> => {
  const selected = mapping.columns
    .map(column => quote(column.source))
    .join(', ');
  const order = mapping.sourceKey.map(quote).join(', ');
  let offset = 0;
  while (true) {
    const sourceRows = database
      .prepare(
        `SELECT ${selected}
           FROM ${quote(mapping.source)}
          ORDER BY ${order}
          LIMIT ? OFFSET ?`
      )
      .all(BATCH_SIZE, offset) as Array<Record<string, unknown>>;
    if (sourceRows.length === 0) break;
    const values: unknown[] = [];
    const tuples = sourceRows.map(sourceRow => {
      const row = mapping.projectSourceRow
        ? mapping.projectSourceRow(database, sourceRow)
        : sourceRow;
      const parameters = mapping.columns.map(column => {
        values.push(
          mapping.deferredColumns?.includes(column.target)
            ? null
            : row[column.source]
        );
        return `$${values.length}`;
      });
      return `(${parameters.join(', ')})`;
    });
    await client.query(
      `INSERT INTO ${quote(mapping.target)}
         (${mapping.columns.map(column => quote(column.target)).join(', ')})
       ${mapping.overridingSystemValue ? 'OVERRIDING SYSTEM VALUE' : ''}
       VALUES ${tuples.join(', ')}`,
      values
    );
    offset += sourceRows.length;
  }
  for (const targetColumn of mapping.deferredColumns ?? []) {
    const column = mapping.columns.find(item => item.target === targetColumn);
    if (!column) throw new Error('Invalid deferred import column');
    const primarySource = mapping.sourceKey[0];
    const primaryTarget = mapping.targetKey[0];
    if (!primarySource || !primaryTarget) {
      throw new Error('Deferred import requires a primary key');
    }
    const updates = database
      .prepare(
        `SELECT ${selected}
           FROM ${quote(mapping.source)}
          WHERE ${quote(column.source)} IS NOT NULL
          ORDER BY ${quote(primarySource)}`
      )
      .iterate() as Iterable<Record<string, unknown>>;
    for (const sourceRow of updates) {
      const update = mapping.projectSourceRow
        ? mapping.projectSourceRow(database, sourceRow)
        : sourceRow;
      if (update[column.source] === null) continue;
      await client.query(
        `UPDATE ${quote(mapping.target)}
            SET ${quote(targetColumn)} = $1
          WHERE ${quote(primaryTarget)} = $2`,
        [update[column.source], update[primarySource]]
      );
    }
  }
  await mapping.afterImport?.(client);
};

const importOneTable = async (
  client: PoolClient,
  source: SourceAnalysis,
  manifest: SourceTableManifest
): Promise<void> => {
  await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
  try {
    const current = await targetManifest(client, manifest.mapping);
    if (current.rows !== 0) {
      throw new Error(
        `PostgreSQL target table ${manifest.mapping.target} is not empty before import`
      );
    }
    await insertSourceRows(source.database, client, manifest.mapping);
    assertManifest(manifest, await targetManifest(client, manifest.mapping));
    await client.query(
      `INSERT INTO ${IMPORT_TABLE_STATE}
         (source_fingerprint, source_table, target_table, row_count,
          checksum, status, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'complete', $6)`,
      [
        source.fingerprint,
        manifest.mapping.source,
        manifest.mapping.target,
        manifest.rows,
        manifest.checksum,
        Date.now(),
      ]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
};

const validateCompletedImport = async (
  client: PoolClient,
  source: SourceAnalysis,
  report: SQLiteToPostgresMigrationReport
): Promise<void> => {
  const completed = await readJournalTables(client, source.fingerprint);
  for (const [index, manifest] of source.tables.entries()) {
    const journal = completed.get(manifest.mapping.source);
    if (
      !journal ||
      journal.target_table !== manifest.mapping.target ||
      safeCount(journal.row_count) !== manifest.rows ||
      journal.checksum !== manifest.checksum
    ) {
      throw new Error(
        `SQLite import journal is incomplete for ${manifest.mapping.source}`
      );
    }
    assertManifest(manifest, await targetManifest(client, manifest.mapping));
    report.tables[index]!.status = 'verified';
  }
};

const phaseContext = (
  source: SourceAnalysis,
  target: PostgresQueryExecutor
): SQLiteToPostgresMigrationPhaseContext => ({
  sourceDatabase: source.database,
  sourcePath: source.sourcePath,
  target,
  sourceFingerprint: source.fingerprint,
});

const applyStoragePhases = async (
  client: PoolClient,
  source: SourceAnalysis,
  report: SQLiteToPostgresMigrationReport,
  resume: boolean
): Promise<void> => {
  for (const [index, phase] of source.phases.entries()) {
    await phase.implementation.apply({
      ...phaseContext(source, client),
      resume,
    });
    report.phases[index]!.status = resume ? 'resumed' : 'imported';
    await phase.implementation.validate(phaseContext(source, client));
    report.phases[index]!.status = 'verified';
  }
};

const validateStoragePhases = async (
  client: PoolClient,
  source: SourceAnalysis,
  report: SQLiteToPostgresMigrationReport
): Promise<void> => {
  for (const [index, phase] of source.phases.entries()) {
    await phase.implementation.validate(phaseContext(source, client));
    report.phases[index]!.status = 'verified';
  }
};

const applyImport = async (
  database: PostgresDatabase,
  source: SourceAnalysis,
  report: SQLiteToPostgresMigrationReport,
  resume: boolean
): Promise<void> => {
  await database.withClient(async client => {
    await client.query('SELECT pg_advisory_lock($1::bigint)', [IMPORT_LOCK]);
    let primaryError: unknown;
    let ownsImportIdentity = false;
    try {
      await createImportJournal(client);
      const imports = await client.query<ImportRow>(
        `SELECT source_fingerprint, status FROM ${IMPORT_TABLE} FOR UPDATE`
      );
      if (imports.rows.length > 1) {
        throw new Error(
          'PostgreSQL contains multiple SQLite import identities'
        );
      }
      const existing = imports.rows[0];
      if (existing && existing.source_fingerprint !== source.fingerprint) {
        throw new Error(
          'PostgreSQL was already associated with a different SQLite snapshot'
        );
      }
      ownsImportIdentity = existing !== undefined;
      if (!existing) {
        const present = await targetTablesPresent(client);
        if (!(await targetIsEmpty(client, present))) {
          throw new Error(
            'PostgreSQL target is not empty and has no matching SQLite import journal'
          );
        }
        await client.query(
          `INSERT INTO ${IMPORT_TABLE}
             (source_fingerprint, source_schema_version, status, table_count,
              created_at, updated_at)
           VALUES ($1, $2, 'running', $3, $4, $4)`,
          [
            source.fingerprint,
            source.schemaVersion,
            source.tables.length,
            Date.now(),
          ]
        );
        ownsImportIdentity = true;
      } else if (existing.status === 'complete') {
        report.resumed = true;
        await validateCompletedImport(client, source, report);
        await validateStoragePhases(client, source, report);
        return;
      } else if (!resume) {
        throw new Error(
          'A matching SQLite import is incomplete; rerun explicitly with resume enabled'
        );
      } else {
        report.resumed = true;
        await client.query(
          `UPDATE ${IMPORT_TABLE}
              SET status = 'running', updated_at = $2
            WHERE source_fingerprint = $1`,
          [source.fingerprint, Date.now()]
        );
      }

      await updateCompatibility(client, 'migrating', 'sqlite_import_running');
      const completed = await readJournalTables(client, source.fingerprint);
      let storageApplied = false;
      for (const [index, manifest] of source.tables.entries()) {
        const journal = completed.get(manifest.mapping.source);
        if (journal) {
          if (
            journal.target_table !== manifest.mapping.target ||
            safeCount(journal.row_count) !== manifest.rows ||
            journal.checksum !== manifest.checksum
          ) {
            throw new Error(
              `SQLite import journal mismatch for ${manifest.mapping.source}`
            );
          }
          assertManifest(
            manifest,
            await targetManifest(client, manifest.mapping)
          );
          report.tables[index]!.status = 'resumed';
        } else {
          await importOneTable(client, source, manifest);
          report.tables[index]!.status = 'imported';
        }
        if (manifest.mapping.source === 'users') {
          await applyStoragePhases(client, source, report, resume);
          storageApplied = true;
        }
      }
      if (!storageApplied) {
        throw new Error(
          'SQLite import did not reach the storage phase boundary'
        );
      }
      await validateCompletedImport(client, source, report);
      await validateStoragePhases(client, source, report);
      const finishedAt = Date.now();
      await client.query(
        `UPDATE ${IMPORT_TABLE}
            SET status = 'complete', updated_at = $2, completed_at = $2
          WHERE source_fingerprint = $1`,
        [source.fingerprint, finishedAt]
      );
      const completedStructure = await inspectPostgresSchema(
        client,
        POSTGRES_MIGRATIONS
      );
      if (!completedStructure.compatible) {
        throw new Error(
          `Completed SQLite import produced incompatible PostgreSQL structure: ${completedStructure.problems
            .slice(0, 8)
            .join(', ')}`
        );
      }
      await updateCompatibility(
        client,
        'compatible',
        null,
        completedStructure.fingerprint
      );
    } catch (error) {
      primaryError = error;
      if (ownsImportIdentity) {
        await client
          .query(
            `UPDATE ${IMPORT_TABLE}
                SET status = 'failed', updated_at = $2
              WHERE source_fingerprint = $1`,
            [source.fingerprint, Date.now()]
          )
          .catch(() => undefined);
        await updateCompatibility(
          client,
          'incompatible',
          'sqlite_import_incomplete'
        ).catch(() => undefined);
      }
    }
    try {
      await client.query('SELECT pg_advisory_unlock($1::bigint)', [
        IMPORT_LOCK,
      ]);
    } catch (unlockError) {
      if (!primaryError) throw unlockError;
    }
    if (primaryError) throw primaryError;
  });
};

/**
 * Copy the relational SQLite domains into a clean PostgreSQL schema. The
 * source is inspected through a private immutable snapshot, ciphertext is
 * copied as opaque bytes/text, and each target table is verified before its
 * journal row commits. Physical blobs and encrypted embedded vectors require
 * their storage-aware migration and therefore fail closed here.
 */
export const migrateSQLiteToPostgres = async (
  options: SQLiteToPostgresMigrationOptions
): Promise<SQLiteToPostgresMigrationReport> =>
  withSourceSnapshot(
    options.sourcePath,
    options.sourcePluginsPath,
    async sourceDatabase => {
      try {
        const source = await analyzeSource(
          sourceDatabase,
          path.resolve(options.sourcePath),
          options.storagePhase
        );
        const database = createPostgresDatabase(options.postgres);
        try {
          let target = await inspectTarget(database);
          let report = baseReport(
            options.mode,
            source,
            target,
            'planned',
            options.resume === true
          );

          if (options.mode === 'dry-run') return report;
          if (source.blockers.length > 0) {
            throw new SQLiteToPostgresMigrationError(
              'SQLite source failed PostgreSQL migration preflight; inspect the reported blockers',
              report
            );
          }

          if (options.mode === 'validate') {
            if (!target.initialized || !target.structurallyCompatible) {
              throw new SQLiteToPostgresMigrationError(
                'PostgreSQL target schema is not structurally compatible',
                report
              );
            }
            if (
              target.importStatus !== 'complete' ||
              target.importFingerprint !== source.fingerprint
            ) {
              throw new SQLiteToPostgresMigrationError(
                'PostgreSQL target does not contain the completed import for this SQLite snapshot',
                report
              );
            }
            await database.withClient(async client => {
              await validateCompletedImport(client, source, report);
              await validateStoragePhases(client, source, report);
            });
            report.compatible = true;
            return report;
          }

          if (!report.compatible) {
            throw new SQLiteToPostgresMigrationError(
              `PostgreSQL target failed SQLite import preflight: ${report.blockers.join('; ')}`,
              report
            );
          }

          if (!target.initialized) {
            await runPostgresMigrationCoordinator(
              database,
              {
                migrationMode: 'apply',
                migrationLockTimeoutMs: options.postgres.migrationLockTimeoutMs,
              },
              POSTGRES_MIGRATIONS
            );
            target = await inspectTarget(database);
            report = baseReport(
              options.mode,
              source,
              target,
              'planned',
              options.resume === true
            );
          } else if (!target.structurallyCompatible) {
            const resumableUpgrade =
              target.resumableSchemaPrefix &&
              (target.importStatus === 'running' ||
                target.importStatus === 'failed') &&
              target.importFingerprint === source.fingerprint;
            if (!resumableUpgrade || options.resume !== true) {
              throw new SQLiteToPostgresMigrationError(
                resumableUpgrade
                  ? 'The matching incomplete SQLite import requires --resume before its PostgreSQL schema can be upgraded'
                  : 'PostgreSQL target schema is not structurally compatible',
                report
              );
            }
            try {
              await runPostgresMigrationCoordinator(
                database,
                {
                  migrationMode: 'apply',
                  migrationLockTimeoutMs:
                    options.postgres.migrationLockTimeoutMs,
                },
                POSTGRES_MIGRATIONS
              );
            } catch (error) {
              if (
                !(error instanceof PostgresMigrationError) ||
                !/incomplete SQLite import/i.test(
                  error.compatibility.reason ?? error.message
                )
              ) {
                throw error;
              }
            }
            target = await inspectTarget(database);
            report = baseReport(
              options.mode,
              source,
              target,
              'planned',
              options.resume === true
            );
            if (!target.structurallyCompatible) {
              throw new SQLiteToPostgresMigrationError(
                'PostgreSQL target schema did not reach the resumable import version',
                report
              );
            }
          }

          if (!report.compatible) {
            throw new SQLiteToPostgresMigrationError(
              `PostgreSQL target failed SQLite import preflight after schema initialization: ${report.blockers.join('; ')}`,
              report
            );
          }

          await applyImport(database, source, report, options.resume === true);
          report.compatible = true;
          report.targetInitialized = true;
          report.targetSchemaVersion = POSTGRES_TARGET_SCHEMA_VERSION;
          return report;
        } catch (error) {
          if (error instanceof SQLiteToPostgresMigrationError) throw error;
          throw new SQLiteToPostgresMigrationError(
            error instanceof Error ? error.message : 'SQLite import failed'
          );
        } finally {
          await database.close().catch(() => undefined);
        }
      } finally {
        await options.storagePhase?.close?.().catch(() => undefined);
      }
    }
  );
