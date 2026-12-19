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

import { createHash } from 'node:crypto';
import type { PostgresMigration } from './postgresMigrationTypes.js';

/**
 * A session records when its holder last re-proved their identity, the
 * browser key it is bound to, and how often its cookie credential has been
 * renewed. Every column is nullable or defaulted, so rows written before the
 * migration, and by a replica that has not been replaced yet, keep their
 * meaning: never confirmed, not bound, never renewed.
 */
export const POSTGRES_AUTH_SESSION_HARDENING_SQL = `ALTER TABLE auth_sessions
  ADD COLUMN reauthenticated_at bigint,
  ADD COLUMN binding_key text,
  ADD COLUMN token_generation integer NOT NULL DEFAULT 0,
  ADD COLUMN rotated_at bigint;`;

const version = 31;
const name = 'auth-session-hardening';

export const POSTGRES_AUTH_SESSION_HARDENING_MIGRATION: PostgresMigration =
  Object.freeze({
    version,
    name,
    checksum: createHash('sha256')
      .update(`${version}\n${name}\n${POSTGRES_AUTH_SESSION_HARDENING_SQL}`)
      .digest('hex'),
    sql: POSTGRES_AUTH_SESSION_HARDENING_SQL,
    rollbackPlan:
      'ALTER TABLE auth_sessions DROP COLUMN reauthenticated_at, DROP COLUMN ' +
      'binding_key, DROP COLUMN token_generation, DROP COLUMN rotated_at; ' +
      'delete ledger row 31. Sessions keep working as plain sessions: every ' +
      'sensitive action asks for a fresh identity confirmation, and browser ' +
      'sessions lose their key binding and renewal counter.',
    minimumCompatibleVersion: 31,
  });
