import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import jwt from 'jsonwebtoken';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'libre-user-approval-'));
const databasePath = path.join(dataDir, 'data.sqlite');
const legacyDb = new Database(databasePath);
legacyDb.exec(`
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    username TEXT UNIQUE NOT NULL,
    email TEXT UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT DEFAULT 'user',
    avatar TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  INSERT INTO users (
    id, username, email, password_hash, role, avatar, created_at, updated_at
  ) VALUES (
    'default', 'admin', NULL, 'default', 'admin', NULL, 1, 1
  );
`);
legacyDb.close();

process.env.DATA_DIR = dataDir;
process.env.ENABLE_SIGNUP = 'false';
process.env.JWT_SECRET = 'user-approval-test-secret-that-is-long-enough';
process.env.ENCRYPTION_KEY ||= '0'.repeat(64);

const importBuilt = file =>
  import(pathToFileURL(path.resolve('backend/dist', file)).href);
const [
  { authService, JWT_SECRET },
  { userModel },
  { authenticate },
  database,
  { createAuthSession },
] = await Promise.all([
  importBuilt('services/authService.js'),
  importBuilt('models/userModel.js'),
  importBuilt('middleware/auth.js'),
  importBuilt('db.js'),
  importBuilt('services/authSessionService.js'),
]);

test('public registrations require administrator approval before authentication', async () => {
  try {
    const migratedDefault = await userModel.getUserById('default');
    assert.equal(migratedDefault?.status, 'active');

    const bootstrapCandidates = [
      {
        username: 'owner',
        password: 'Owner-Password-123',
        email: 'owner@example.test',
      },
      {
        username: 'racing-owner',
        password: 'Racing-Password-123',
        email: 'racing-owner@example.test',
      },
    ];
    const bootstrapAttempts = await Promise.all(
      bootstrapCandidates.map(account =>
        authService.signup(account.username, account.password, account.email)
      )
    );
    const bootstrap = bootstrapAttempts.find(
      result => result?.status === 'authenticated'
    );
    assert.ok(bootstrap);
    assert.equal(
      bootstrapAttempts.filter(result => result?.status === 'authenticated')
        .length,
      1
    );
    assert.equal(bootstrapAttempts.filter(result => result === null).length, 1);
    assert.equal(bootstrap?.status, 'authenticated');
    assert.equal(bootstrap?.user.role, 'admin');
    assert.equal(bootstrap?.user.status, 'active');
    assert.ok(bootstrap && 'token' in bootstrap);
    assert.deepEqual(await userModel.getPendingApprovalSummary(), {
      count: 0,
      latestCreatedAt: null,
    });

    process.env.ENABLE_SIGNUP = 'true';
    const pendingCredentials = {
      username: 'waiting',
      password: 'Waiting-Password-123',
      email: 'waiting@example.test',
    };
    const registration = await authService.signup(
      pendingCredentials.username,
      pendingCredentials.password,
      pendingCredentials.email
    );
    assert.ok(registration);

    assert.equal(registration?.status, 'pending');
    assert.equal(registration?.user.role, 'user');
    assert.equal(registration?.user.status, 'pending');
    assert.ok(registration && !('token' in registration));

    const pendingLogin = await authService.login(
      pendingCredentials.username,
      pendingCredentials.password
    );
    assert.equal(pendingLogin?.status, 'pending');
    assert.throws(
      () => authService.generateToken(registration.user),
      /inactive account/
    );

    // Even a correctly signed token for a real server-side session does not
    // admit an account that is still waiting for approval.
    const pendingSession = await createAuthSession(
      registration.user.id,
      { kind: 'password' },
      Date.now() + 5 * 60_000
    );
    const present = async claims => {
      const outcome = { status: 200, body: undefined, nextCalled: false };
      const response = {
        set() {
          return this;
        },
        setHeader() {
          return this;
        },
        getHeader() {
          return undefined;
        },
        append() {
          return this;
        },
        clearCookie() {
          return this;
        },
        status(status) {
          outcome.status = status;
          return this;
        },
        json(body) {
          outcome.body = body;
          return this;
        },
      };
      const token = jwt.sign(
        {
          userId: registration.user.id,
          username: registration.user.username,
          role: registration.user.role,
          ...claims,
        },
        JWT_SECRET,
        { algorithm: 'HS256', expiresIn: '5m' }
      );
      await authenticate(
        {
          method: 'GET',
          originalUrl: '/api/chat',
          headers: { authorization: `Bearer ${token}` },
        },
        response,
        () => {
          outcome.nextCalled = true;
        }
      );
      return outcome;
    };
    const pending = await present({ sid: pendingSession.id });
    assert.equal(pending.nextCalled, false);
    assert.equal(pending.status, 403);
    assert.equal(pending.body.code, 'ACCOUNT_PENDING');

    // A signed token that names no server-side session is not a session at
    // all, for a pending account as for any other.
    const sessionless = await present({});
    assert.equal(sessionless.nextCalled, false);
    assert.equal(sessionless.status, 401);
    assert.equal(sessionless.body.code, 'SESSION_ENDED');

    assert.deepEqual(await userModel.getPendingApprovalSummary(), {
      count: 1,
      latestCreatedAt: registration.user.createdAt,
    });
    const approved = await userModel.approveUser(
      registration.user.id,
      bootstrap.user.id
    );
    assert.equal(approved?.status, 'active');
    assert.equal(approved?.approvedBy, bootstrap.user.id);
    assert.equal((await userModel.getPendingApprovalSummary()).count, 0);

    const approvedLogin = await authService.login(
      pendingCredentials.username,
      pendingCredentials.password
    );
    assert.equal(approvedLogin?.status, 'authenticated');
    assert.ok(approvedLogin && 'token' in approvedLogin);
  } finally {
    database.closeDatabase();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
