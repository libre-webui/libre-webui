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
 * The secret that signs sessions: a weak or published JWT_SECRET is refused,
 * and without one the server keeps a generated secret in the data directory
 * so that a restart does not end every session.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const moduleUrl = pathToFileURL(
  path.resolve('backend/dist/services/signingSecret.js')
).href;
const {
  MINIMUM_SIGNING_SECRET_LENGTH,
  SIGNING_SECRET_FILE,
  dataDirectoryKeepsSigningSecret,
  resolveSigningSecret,
} = await import(moduleUrl);

const temporaryDirectory = () =>
  fs.mkdtempSync(path.join(os.tmpdir(), 'libre-signing-secret-'));
const posix = process.platform !== 'win32';

test('a configured secret is used exactly as given and nothing is written', () => {
  const dataDirectory = temporaryDirectory();
  const configured = `  ${'s'.repeat(MINIMUM_SIGNING_SECRET_LENGTH)}\n`;
  assert.deepEqual(
    resolveSigningSecret({ JWT_SECRET: configured }, { dataDirectory }),
    { secret: configured, source: 'environment' }
  );
  assert.deepEqual(fs.readdirSync(dataDirectory), []);
  assert.equal(dataDirectoryKeepsSigningSecret(dataDirectory), false);
});

test('a short secret stops the server', () => {
  const dataDirectory = temporaryDirectory();
  for (const weak of [
    'secret',
    'changeme',
    's'.repeat(31),
    ` ${'s'.repeat(31)} `,
  ]) {
    assert.throws(
      () => resolveSigningSecret({ JWT_SECRET: weak }, { dataDirectory }),
      /JWT_SECRET must be at least 32 characters long/
    );
  }
  assert.deepEqual(fs.readdirSync(dataDirectory), []);
});

test('a secret copied from the example configuration stops the server', () => {
  const dataDirectory = temporaryDirectory();
  for (const published of [
    'your-super-secret-jwt-key-change-this-in-production',
    'your-64-character-hexadecimal-secret-here',
    'replace-with-a-long-random-secret',
    'replace-with-a-long-random-value',
    'replace-with-the-output-of-openssl-rand-hex-64',
    'REPLACE_WITH_64_HEX_JWT_SECRET',
  ]) {
    assert.throws(
      () => resolveSigningSecret({ JWT_SECRET: published }, { dataDirectory }),
      /JWT_SECRET is a value from the example configuration/,
      published
    );
  }
  // Every example file in the repository is covered by the rule above.
  for (const file of [
    'backend/.env.example',
    '.env.production',
    'deploy/private/.env.example',
    'deploy/team/.env.example',
  ]) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const example = line.match(/^#?\s*JWT_SECRET=(.+)$/)?.[1]?.trim();
      if (!example) continue;
      assert.throws(
        () => resolveSigningSecret({ JWT_SECRET: example }, { dataDirectory }),
        /JWT_SECRET/,
        `${file} shows a secret the server would accept`
      );
    }
  }
});

test('without JWT_SECRET one secret is generated, kept and used again', () => {
  const dataDirectory = path.join(temporaryDirectory(), 'data');
  for (const env of [{}, { JWT_SECRET: '' }, { JWT_SECRET: '   ' }]) {
    const first = resolveSigningSecret(env, { dataDirectory });
    assert.equal(first.source, 'data-directory');
    assert.match(first.secret, /^[a-f0-9]{128}$/);
    const file = path.join(dataDirectory, SIGNING_SECRET_FILE);
    assert.equal(fs.readFileSync(file, 'utf8'), first.secret);
    if (posix) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    // The next start reads the same secret: sessions survive a restart.
    assert.deepEqual(resolveSigningSecret(env, { dataDirectory }), first);
    assert.equal(dataDirectoryKeepsSigningSecret(dataDirectory), true);
  }
});

test(
  'a kept secret that was made readable to others is closed again',
  {
    skip: posix ? false : 'POSIX file modes only',
  },
  () => {
    const dataDirectory = temporaryDirectory();
    const { secret } = resolveSigningSecret({}, { dataDirectory });
    const file = path.join(dataDirectory, SIGNING_SECRET_FILE);
    fs.chmodSync(file, 0o644);
    assert.equal(resolveSigningSecret({}, { dataDirectory }).secret, secret);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
);

test('a kept secret that cannot be trusted stops the server', () => {
  const malformed = temporaryDirectory();
  fs.writeFileSync(path.join(malformed, SIGNING_SECRET_FILE), 'short');
  assert.throws(
    () => resolveSigningSecret({}, { dataDirectory: malformed }),
    /does not hold a signing secret/
  );
  assert.equal(dataDirectoryKeepsSigningSecret(malformed), false);

  const empty = temporaryDirectory();
  fs.writeFileSync(path.join(empty, SIGNING_SECRET_FILE), '');
  assert.throws(
    () => resolveSigningSecret({}, { dataDirectory: empty }),
    /does not hold a signing secret/
  );

  if (posix) {
    // A link could point the server at a secret someone else chose.
    const linked = temporaryDirectory();
    const elsewhere = path.join(temporaryDirectory(), 'chosen');
    fs.writeFileSync(elsewhere, 'a'.repeat(128));
    fs.symlinkSync(elsewhere, path.join(linked, SIGNING_SECRET_FILE));
    assert.throws(
      () => resolveSigningSecret({}, { dataDirectory: linked }),
      /must be a regular file/
    );
    const hardLinked = temporaryDirectory();
    fs.linkSync(elsewhere, path.join(hardLinked, SIGNING_SECRET_FILE));
    assert.throws(
      () => resolveSigningSecret({}, { dataDirectory: hardLinked }),
      /must be a regular file/
    );
  }
});

test('a secret that cannot be kept lasts for the process and says why', () => {
  // The data directory's place is taken by a file, so nothing can be kept.
  const blocked = path.join(temporaryDirectory(), 'not-a-directory');
  fs.writeFileSync(blocked, '');
  const first = resolveSigningSecret({}, { dataDirectory: blocked });
  const second = resolveSigningSecret({}, { dataDirectory: blocked });
  assert.equal(first.source, 'process');
  assert.match(first.secret, /^[a-f0-9]{128}$/);
  assert.ok(first.reason);
  assert.notEqual(first.secret, second.secret);
});

test('two server processes without JWT_SECRET sign with the same secret', () => {
  const dataDirectory = temporaryDirectory();
  const script = `
    const { JWT_SECRET } = await import(${JSON.stringify(
      pathToFileURL(path.resolve('backend/dist/services/authService.js')).href
    )});
    const { createHash } = await import('node:crypto');
    console.log('fingerprint=' + createHash('sha256').update(JWT_SECRET).digest('hex'));
    process.exit(0);
  `;
  const start = () => {
    const env = {
      ...process.env,
      DATA_DIR: dataDirectory,
      ENCRYPTION_KEY: '7'.repeat(64),
    };
    delete env.JWT_SECRET;
    const result = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', script],
      { env, encoding: 'utf8' }
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.match(/fingerprint=([a-f0-9]{64})/)?.[1];
  };
  const first = start();
  assert.ok(first);
  assert.equal(start(), first);
  assert.equal(dataDirectoryKeepsSigningSecret(dataDirectory), true);
});

test('a weak JWT_SECRET stops the auth service from loading', () => {
  const script = `await import(${JSON.stringify(
    pathToFileURL(path.resolve('backend/dist/services/authService.js')).href
  )});`;
  const result = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', script],
    {
      env: {
        ...process.env,
        DATA_DIR: temporaryDirectory(),
        ENCRYPTION_KEY: '7'.repeat(64),
        JWT_SECRET: 'changeme',
      },
      encoding: 'utf8',
    }
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /JWT_SECRET must be at least 32 characters long/);
});

test('the v0.46.3 development example uses a private, persistent solo key', () => {
  const dataDirectory = temporaryDirectory();
  const published = 'your-super-secret-jwt-key-change-this-in-production';
  const envUrl = pathToFileURL(path.resolve('backend/dist/env.js')).href;
  const script = `
    await import(${JSON.stringify(envUrl)});
    const { signingSecret } = await import(${JSON.stringify(moduleUrl)});
    const { secret, source } = signingSecret();
    if (secret === ${JSON.stringify(published)}) process.exit(2);
    console.log(source);
  `;
  const start = overrides =>
    spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      env: {
        DATA_DIR: dataDirectory,
        NODE_ENV: 'development',
        JWT_SECRET: published,
        ...overrides,
      },
    });
  for (const overrides of [
    { NODE_ENV: 'production' },
    { LIBRE_PLATFORM_MODE: 'TEAM' },
    { DATABASE_BACKEND: 'postgres' },
    { DOCKER_ENV: 'true' },
    { JWT_SECRET: 'too-short' },
    { JWT_SECRET: 'replace-with-another-placeholder' },
  ]) {
    const run = start(overrides);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /JWT_SECRET/);
  }
  assert.deepEqual(fs.readdirSync(dataDirectory), []);
  const first = start({});
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /data-directory/);
  const file = path.join(dataDirectory, SIGNING_SECRET_FILE);
  const kept = fs.readFileSync(file, 'utf8');
  assert.match(kept, /^[a-f0-9]{128}$/);
  if (posix) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const second = start({ NODE_ENV: '', npm_lifecycle_event: 'dev' });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /data-directory/);
  assert.equal(fs.readFileSync(file, 'utf8'), kept);
  const configured = start({ JWT_SECRET: 's'.repeat(48) });
  assert.equal(configured.status, 0, configured.stderr);
  assert.match(configured.stdout, /environment/);
});
