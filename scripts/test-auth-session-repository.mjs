/*
 * The session repository contract, on SQLite and on PostgreSQL.
 *
 * SQLite always runs. PostgreSQL runs when TEST_POSTGRES_URL names a
 * disposable database, as it does in CI.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { assertAuthSessionRepositoryContract } from './lib/auth-session-repository-contract.mjs';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'libre-session-repo-'));
process.env.DATA_DIR = dataDir;
process.env.ENCRYPTION_KEY = '2'.repeat(64);
process.env.JWT_SECRET = 'session-repository-test-secret-long-enough';

const importBuilt = file =>
  import(pathToFileURL(path.resolve('backend/dist', file)).href);

test('SQLite enforces the session repository contract', async t => {
  const [{ getPersistence, closePersistence }, { encryptionService }, db] =
    await Promise.all([
      importBuilt('persistence/index.js'),
      importBuilt('services/encryptionService.js'),
      importBuilt('db.js'),
    ]);
  t.after(async () => {
    await closePersistence();
    db.closeDatabase();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const now = Date.now();
  db.getDatabase()
    .prepare(
      `INSERT INTO users
         (id, username, email, password_hash, role, account_status, avatar,
          created_at, updated_at)
       VALUES (?, ?, NULL, 'unused', 'user', 'active', NULL, ?, ?)`
    )
    .run('session-contract-user', 'session_contract_user', now, now);
  await assertAuthSessionRepositoryContract(
    getPersistence(encryptionService).repositories.security.authSessions,
    'session-contract-user'
  );
});

const integrationUrl = process.env.TEST_POSTGRES_URL?.trim();

test(
  'PostgreSQL enforces the session repository contract',
  { skip: integrationUrl ? false : 'TEST_POSTGRES_URL is not configured' },
  async t => {
    const parsed = new URL(integrationUrl);
    assert.match(
      parsed.pathname.slice(1),
      /test/i,
      'TEST_POSTGRES_URL must name a disposable test database'
    );
    const [
      { resolvePostgresRuntimeConfig },
      { createPostgresDatabase },
      { initializePostgresPersistence },
    ] = await Promise.all([
      importBuilt('persistence/postgresConfig.js'),
      importBuilt('persistence/postgresDatabase.js'),
      importBuilt('persistence/postgresPersistence.js'),
    ]);
    const schema = `libre_session_repo_${process.pid}_${Date.now()}`;
    const bootstrap = createPostgresDatabase(
      resolvePostgresRuntimeConfig({
        DATABASE_URL: integrationUrl,
        DATABASE_SSL_MODE: 'disable',
        POSTGRES_APPLICATION_NAME: 'libre-session-repo-bootstrap',
      })
    );
    await bootstrap.query(`CREATE SCHEMA ${schema}`);
    t.after(async () => {
      await bootstrap.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await bootstrap.close();
    });

    const schemaUrl = new URL(integrationUrl);
    schemaUrl.searchParams.set('options', `-c search_path=${schema},public`);
    const prefix = 'a'.repeat(32);
    const suffix = 'b'.repeat(32);
    const codec = {
      encrypt: plaintext =>
        `${prefix}:${Buffer.from(plaintext, 'utf8').toString('hex')}:${suffix}`,
      decryptAuthenticated: ciphertext =>
        Buffer.from(ciphertext.split(':')[1], 'hex').toString('utf8'),
      decryptBuffer: ciphertext => Buffer.from(ciphertext),
      isEncrypted: value =>
        new RegExp(`^${prefix}:[0-9a-f]+:${suffix}$`).test(value),
      lookupToken: plaintext =>
        createHash('sha256').update(plaintext.toLowerCase()).digest('hex'),
    };
    const persistence = await initializePostgresPersistence(
      resolvePostgresRuntimeConfig({
        DATABASE_URL: schemaUrl.toString(),
        DATABASE_SSL_MODE: 'disable',
        POSTGRES_APPLICATION_NAME: 'libre-session-repo-test',
        POSTGRES_MIGRATION_LOCK_TIMEOUT_MS: '10000',
      }),
      codec
    );
    t.after(() => persistence.close());

    // The migration added the columns with the types the repository expects.
    const columns = await persistence.database.query(
      `SELECT column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = 'auth_sessions'
          AND column_name IN
            ('reauthenticated_at', 'binding_key', 'token_generation',
             'rotated_at')
        ORDER BY column_name`,
      [schema]
    );
    assert.deepEqual(
      columns.rows.map(row => [
        row.column_name,
        row.data_type,
        row.is_nullable,
      ]),
      [
        ['binding_key', 'text', 'YES'],
        ['reauthenticated_at', 'bigint', 'YES'],
        ['rotated_at', 'bigint', 'YES'],
        ['token_generation', 'integer', 'NO'],
      ]
    );

    const now = Date.now();
    await persistence.database.query(
      `INSERT INTO users
         (id, username, email, password_hash, role, account_status, avatar,
          created_at, updated_at)
       VALUES ($1, $2, NULL, 'unused', 'user', 'active', NULL, $3, $3)`,
      ['session-contract-user', 'session_contract_user', now]
    );
    await assertAuthSessionRepositoryContract(
      persistence.repositories.security.authSessions,
      'session-contract-user'
    );
  }
);
