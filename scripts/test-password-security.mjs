import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const { validatePasswordStrength } = await import(
  pathToFileURL(path.resolve('backend/dist/utils/hash.js')).href
);

test('password policy rejects weak and bcrypt-truncated passwords', () => {
  assert.equal(validatePasswordStrength(null).isValid, false);
  assert.equal(validatePasswordStrength('short').isValid, false);
  assert.equal(
    validatePasswordStrength('long-but-no-uppercase-or-number').isValid,
    false
  );
  assert.equal(validatePasswordStrength(`Aa1${'x'.repeat(70)}`).isValid, false);
  assert.equal(validatePasswordStrength('Strong-Password-123').isValid, true);
});

test('password policy is enforced by public and administrator APIs', () => {
  for (const file of [
    'backend/src/routes/auth.ts',
    'backend/src/routes/users.ts',
    'backend/src/services/authService.ts',
  ]) {
    assert.match(
      fs.readFileSync(path.resolve(file), 'utf8'),
      /validatePasswordStrength/,
      file
    );
  }
});

test('sign-in spends the same work on an unknown account as on a known one', async () => {
  const os = await import('node:os');
  const dataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'libre-password-timing-')
  );
  process.env.DATA_DIR = dataDir;
  process.env.ENCRYPTION_KEY = '4'.repeat(64);
  process.env.JWT_SECRET = 'password-timing-test-secret-long-enough';
  process.env.ENABLE_SIGNUP = 'true';
  const load = file =>
    import(pathToFileURL(path.resolve('backend/dist', file)).href);
  const [{ userModel }, database] = await Promise.all([
    load('models/userModel.js'),
    load('db.js'),
  ]);
  try {
    const user = await userModel.createUser({
      username: 'timing_user',
      email: 'timing@example.test',
      password: 'Timing-Test-Password-1!',
      role: 'user',
    });
    const stored = database
      .getDatabase()
      .prepare('SELECT password_hash FROM users WHERE id = ?')
      .get(user.id);
    assert.match(stored.password_hash, /^\$2[aby]\$12\$/, 'bcrypt cost 12');

    const time = async run => {
      const started = process.hrtime.bigint();
      const outcome = await run();
      return {
        outcome,
        ms: Number(process.hrtime.bigint() - started) / 1e6,
      };
    };
    const median = values =>
      [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
    const known = [];
    const unknown = [];
    for (let round = 0; round < 3; round += 1) {
      const wrong = await time(() =>
        userModel.verifyPassword('timing_user', 'Wrong-Password-1!')
      );
      assert.equal(wrong.outcome, null);
      known.push(wrong.ms);
      const missing = await time(() =>
        userModel.verifyPassword(`no_such_user_${round}`, 'Wrong-Password-1!')
      );
      assert.equal(missing.outcome, null);
      unknown.push(missing.ms);
    }
    // Before the fix an unknown name returned without hashing anything, in
    // well under a millisecond against tens of milliseconds for a known one.
    assert.ok(
      median(unknown) > median(known) * 0.5,
      `unknown ${median(unknown).toFixed(1)}ms vs known ${median(known).toFixed(1)}ms`
    );

    assert.equal(
      await userModel.verifyPasswordForUserId(
        user.id,
        'Timing-Test-Password-1!'
      ),
      true
    );
    assert.equal(
      await userModel.verifyPasswordForUserId(user.id, 'Wrong-Password-1!'),
      false
    );
    assert.equal(
      await userModel.verifyPasswordForUserId('no-such-id', 'anything'),
      false
    );
  } finally {
    database.closeDatabase();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
