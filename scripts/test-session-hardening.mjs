/*
 * Session hardening, end to end over HTTP against the built backend.
 *
 * Covers the browser cookie transport and its exact-origin rule, credential
 * separation between cookie and bearer, the idle and absolute deadlines,
 * sign-out with an expired credential, adoption of a script-held token, key
 * binding and renewal, identity confirmation in front of sensitive actions,
 * API key lifetimes, and the user-management gates and audit trail.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { initializeWorkTestPlatform } from './lib/work-test-platform.mjs';

const requireBackend = createRequire(path.resolve('backend/package.json'));
const express = requireBackend('express');
const jwt = requireBackend('jsonwebtoken');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'libre-session-hard-'));
const NAMED_ORIGIN = 'https://named.example.test';
process.env.DATA_DIR = dataDir;
process.env.ENCRYPTION_KEY = '3'.repeat(64);
process.env.JWT_SECRET = 'session-hardening-test-secret-that-is-long-enough';
process.env.ENABLE_SIGNUP = 'true';
process.env.NODE_ENV = 'production';
process.env.CORS_ORIGIN = `${NAMED_ORIGIN},*`;
delete process.env.BASE_URL;
delete process.env.SESSION_IDLE_TIMEOUT;
delete process.env.SESSION_BINDING;
delete process.env.SESSION_BEARER_MODE;
delete process.env.IDENTITY_CONFIRMATION_MODE;
delete process.env.IDENTITY_CONFIRMATION_WINDOW_SECONDS;
delete process.env.API_TOKEN_DEFAULT_TTL_DAYS;
delete process.env.API_TOKEN_MAX_TTL_DAYS;
delete process.env.JWT_EXPIRES_IN;
delete process.env.MFA_REQUIRED_MODE;

const importBuilt = file =>
  import(pathToFileURL(path.resolve('backend/dist', file)).href);

// The same persistence, coordinator and job runtime the server starts with:
// rate limits are counted by the coordinator, and deleting an account drains
// its durable jobs.
const closePlatform = await initializeWorkTestPlatform(process.cwd());

const [
  authModule,
  { optionalAuth },
  sessions,
  { default: authRouter },
  { default: authSessionRouter },
  { default: usersRouter },
  { userModel },
  identity,
  apiTokens,
  audit,
  origins,
  binding,
  { oidcOAuthService },
  mfa,
  websocket,
  avatars,
  database,
  sessionCookies,
] = await Promise.all([
  importBuilt('services/authService.js'),
  importBuilt('middleware/auth.js'),
  importBuilt('services/authSessionService.js'),
  importBuilt('routes/auth.js'),
  importBuilt('routes/authSession.js'),
  importBuilt('routes/users.js'),
  importBuilt('models/userModel.js'),
  importBuilt('services/identityConfirmationService.js'),
  importBuilt('services/apiTokenService.js'),
  importBuilt('services/securityAuditService.js'),
  importBuilt('utils/requestOrigin.js'),
  importBuilt('services/sessionBindingService.js'),
  importBuilt('services/simpleOidcOAuth.js'),
  importBuilt('services/mfaService.js'),
  importBuilt('websocketServer.js'),
  importBuilt('utils/avatar.js'),
  importBuilt('db.js'),
  importBuilt('services/sessionCookieService.js'),
]);
const { authService } = authModule;

const app = express();
// Each test request names its own client address, so the per-address sign-in
// limiter never couples one test to another.
app.set('trust proxy', true);
app.use(sessionCookies.announceSessionProtocol);
app.use(express.json({ limit: '4mb' }));
app.use('/api/auth', optionalAuth);
app.use('/api/auth', authSessionRouter);
app.use('/api/auth', authRouter);
app.use('/api/users', optionalAuth, usersRouter);
const server = http.createServer(app);
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});
const { port } = server.address();
const HOST = `127.0.0.1:${port}`;
const OWN_ORIGIN = `http://${HOST}`;

after(async () => {
  await new Promise(resolve => server.close(resolve));
  await closePlatform();
  database.closeDatabase();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

let clientCounter = 0;
const nextClientAddress = () => {
  clientCounter += 1;
  return `198.51.100.${(clientCounter % 250) + 1}`;
};

/** One HTTP request with full control over its headers. */
const call = (method, target, options = {}) =>
  new Promise((resolve, reject) => {
    const payload =
      options.body === undefined ? undefined : JSON.stringify(options.body);
    const headers = {
      'x-forwarded-for': options.address ?? nextClientAddress(),
      ...(payload !== undefined
        ? {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
          }
        : {}),
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.bearer ? { authorization: `Bearer ${options.bearer}` } : {}),
      ...(options.origin ? { origin: options.origin } : {}),
      ...(options.headers ?? {}),
    };
    const request = http.request(
      { host: '127.0.0.1', port, method, path: target, headers },
      response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let body = null;
          try {
            body = text ? JSON.parse(text) : null;
          } catch {
            body = text;
          }
          resolve({
            status: response.statusCode,
            headers: response.headers,
            setCookies: response.headers['set-cookie'] ?? [],
            text,
            body,
          });
        });
      }
    );
    request.on('error', reject);
    if (payload !== undefined) request.write(payload);
    request.end();
  });

/** The `name=value` pair of the session cookie a response set, if any. */
const sessionCookieOf = response => {
  const line = response.setCookies.find(
    cookie =>
      /^(?:__Host-)?libre_session=/.test(cookie) &&
      !/^(?:__Host-)?libre_session=;/.test(cookie)
  );
  return line ? line.split(';')[0] : null;
};
const cookieValue = pair =>
  decodeURIComponent(pair.split('=').slice(1).join('='));
const clearsSessionCookie = response =>
  response.setCookies.some(cookie => /^libre_session=;/.test(cookie));
const decode = token =>
  JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());

const db = () => database.getDatabase();
const sessionRow = id =>
  db().prepare('SELECT * FROM auth_sessions WHERE id = ?').get(id);
const setSession = (id, columns) => {
  const names = Object.keys(columns);
  db()
    .prepare(
      `UPDATE auth_sessions SET ${names.map(name => `${name} = ?`).join(', ')} WHERE id = ?`
    )
    .run(...names.map(name => columns[name]), id);
};

const PASSWORD = 'Hardening-Test-Password-1!';
let admin;

/** Sign in as the web application does and return its cookie session. */
const webSignIn = async (username = 'hardening_admin', password = PASSWORD) => {
  const response = await call('POST', '/api/auth/login', {
    origin: OWN_ORIGIN,
    headers: { 'x-libre-client': 'web' },
    body: { username, password },
  });
  assert.equal(response.status, 200, response.text);
  const cookie = sessionCookieOf(response);
  assert.ok(cookie, 'the web sign-in sets the session cookie');
  return {
    response,
    cookie,
    sessionId: decode(cookieValue(cookie)).sid,
  };
};

/** A cookie session created without going through the sign-in limiter. */
const directCookieSession = async (user, kind = 'password', options = {}) => {
  const token = await authService.issueSession(user, { kind }, options);
  const sessionId = decode(token).sid;
  const session = await sessions.getValidSession(sessionId);
  const credential = authService.generateCookieToken(user, session);
  return {
    token,
    sessionId,
    cookie: `libre_session=${encodeURIComponent(credential.token)}`,
  };
};

const cookieFor = async (user, sessionId, now) => {
  const session = await sessions.findSessionById(sessionId);
  const credential = authService.generateCookieToken(user, session, now);
  return `libre_session=${encodeURIComponent(credential.token)}`;
};

const createKey = async () => {
  const pair = await globalThis.crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign', 'verify']
  );
  const jwk = await globalThis.crypto.subtle.exportKey('jwk', pair.publicKey);
  return {
    publicKey: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y },
    sign: async challenge =>
      Buffer.from(
        await globalThis.crypto.subtle.sign(
          { name: 'ECDSA', hash: 'SHA-256' },
          pair.privateKey,
          new TextEncoder().encode(challenge)
        )
      ).toString('base64url'),
  };
};

const bindSession = async (cookie, key) => {
  const first = await call('POST', '/api/auth/session/bind', {
    cookie,
    origin: OWN_ORIGIN,
    body: {},
  });
  assert.equal(first.status, 200, first.text);
  const challenge = first.body.data.challenge;
  const second = await call('POST', '/api/auth/session/bind', {
    cookie,
    origin: OWN_ORIGIN,
    body: {
      publicKey: key.publicKey,
      challenge,
      signature: await key.sign(challenge),
    },
  });
  return second;
};

const rotate = async (cookie, key) => {
  const first = await call('POST', '/api/auth/session/rotate', {
    cookie,
    origin: OWN_ORIGIN,
    body: {},
  });
  if (first.status !== 200 || !first.body?.data?.challenge) return first;
  const challenge = first.body.data.challenge;
  return call('POST', '/api/auth/session/rotate', {
    cookie,
    origin: OWN_ORIGIN,
    body: { challenge, signature: await key.sign(challenge) },
  });
};

const auditActions = async (action, actorUserId) =>
  (await audit.queryAuditEvents({ action, actorUserId, limit: 50 })) ?? [];

test('setup: the first account becomes the administrator', async () => {
  const result = await authService.signup(
    'hardening_admin',
    PASSWORD,
    'hardening@example.test',
    { kind: 'signup' }
  );
  assert.equal(result?.status, 'authenticated');
  admin = result.user;
  assert.equal(admin.role, 'admin');
});

/* ------------------------------------------------------- cookie transport */

test('the web application receives an HttpOnly cookie and no token', async () => {
  const { response, cookie } = await webSignIn();
  const line = response.setCookies.find(value =>
    value.startsWith('libre_session=')
  );
  assert.match(line, /; HttpOnly/i);
  assert.match(line, /; SameSite=Strict/i);
  assert.match(line, /; Path=\//i);
  assert.doesNotMatch(line, /; Secure/i, 'plain HTTP cannot carry Secure');
  assert.doesNotMatch(line, /Domain=/i, 'the cookie is host-only');
  assert.equal(response.body.data.token, undefined);
  assert.doesNotMatch(
    response.text,
    /eyJ[A-Za-z0-9_-]+\.eyJ/,
    'no signed token appears anywhere in the response body'
  );
  assert.equal(response.body.data.session.transport, 'cookie');
  assert.equal(response.body.data.session.bound, false);
  assert.equal(response.body.data.session.idleTimeoutSeconds, 3 * 86400);
  assert.match(response.headers['cache-control'] ?? '', /no-store/);
  assert.equal(response.body.data.user.id, admin.id);

  const state = await call('GET', '/api/auth/session', { cookie });
  assert.equal(state.status, 200, state.text);
  assert.equal(state.body.data.user.id, admin.id);
  assert.equal(state.body.data.session.transport, 'cookie');
});

test('over HTTPS the cookie is Secure and carries the __Host- prefix', async () => {
  const response = await call('POST', '/api/auth/login', {
    origin: `https://${HOST}`,
    headers: { 'x-libre-client': 'web', 'x-forwarded-proto': 'https' },
    body: { username: 'hardening_admin', password: PASSWORD },
  });
  assert.equal(response.status, 200, response.text);
  const line = response.setCookies.find(value =>
    value.startsWith('__Host-libre_session=')
  );
  assert.ok(line, 'the HTTPS cookie uses the __Host- name');
  assert.match(line, /; Secure/i);
  assert.match(line, /; HttpOnly/i);
  assert.match(line, /; SameSite=Strict/i);
  assert.match(line, /; Path=\//i);
  assert.doesNotMatch(line, /Domain=/i);

  // Over HTTPS only the prefixed cookie is believed: an unprefixed one could
  // have been planted by another host of the same site.
  const prefixed = line.split(';')[0];
  const value = prefixed.slice('__Host-libre_session='.length);
  const planted = await call('GET', '/api/auth/session', {
    cookie: `libre_session=${value}`,
    headers: { 'x-forwarded-proto': 'https' },
  });
  assert.equal(planted.status, 401);
  assert.equal(planted.body.code, 'AUTH_REQUIRED');
  const genuine = await call('GET', '/api/auth/session', {
    cookie: prefixed,
    headers: { 'x-forwarded-proto': 'https' },
  });
  assert.equal(genuine.status, 200, genuine.text);
});

test('a client that is not the web application still receives a token', async () => {
  const response = await call('POST', '/api/auth/login', {
    body: { username: 'hardening_admin', password: PASSWORD },
  });
  assert.equal(response.status, 200, response.text);
  assert.equal(
    sessionCookieOf(response),
    null,
    'no cookie for a native client'
  );
  const token = response.body.data.token;
  assert.ok(token);
  const state = await call('GET', '/api/auth/session', { bearer: token });
  assert.equal(state.status, 200);
  assert.equal(state.body.data.session.transport, 'bearer');
  assert.equal(state.body.data.session.credentialExpiresAt, null);
});

test('a page on another site cannot sign this browser in', async () => {
  const before = (await sessions.listSessionsForUser(admin.id)).filter(
    row => row.revoked_at === null
  ).length;
  for (const origin of ['https://evil.example.test', 'null']) {
    const response = await call('POST', '/api/auth/login', {
      origin,
      headers: { 'x-libre-client': 'web' },
      body: { username: 'hardening_admin', password: PASSWORD },
    });
    assert.equal(response.status, 403, response.text);
    assert.equal(response.body.code, 'CROSS_ORIGIN_REQUEST');
    assert.equal(sessionCookieOf(response), null);
  }
  const after = (await sessions.listSessionsForUser(admin.id)).filter(
    row => row.revoked_at === null
  ).length;
  assert.equal(after, before, 'the refused sign-ins left no live session');
});

test('the cookie is honoured only for requests made by this site', async () => {
  const { cookie } = await directCookieSession(admin);
  const get = (headers, origin) =>
    call('GET', '/api/auth/session', { cookie, headers, origin });
  const post = (headers, origin) =>
    call('POST', '/api/auth/sessions/revoke-others', {
      cookie,
      headers,
      origin,
      body: {},
    });

  // Reads: a bare request (address bar, native HTTP client) is accepted.
  assert.equal((await get()).status, 200);
  assert.equal((await get({ 'sec-fetch-site': 'same-origin' })).status, 200);
  assert.equal((await get({ 'sec-fetch-site': 'none' })).status, 200);
  for (const site of ['cross-site', 'same-site']) {
    const refused = await get({ 'sec-fetch-site': site });
    assert.equal(refused.status, 403, site);
    assert.equal(refused.body.code, 'CROSS_ORIGIN_REQUEST');
  }

  // Any request that names an origin must name a trusted one.
  for (const origin of [
    'https://evil.example.test',
    'null',
    `http://${HOST}.evil.example.test`,
    `http://127.0.0.1:${port + 1}`,
    'http://192.168.1.20:8080',
    'http://localhost:5173',
  ]) {
    const refused = await get(undefined, origin);
    assert.equal(refused.status, 403, origin);
    assert.equal(refused.body.code, 'CROSS_ORIGIN_REQUEST');
    assert.equal(
      clearsSessionCookie(refused),
      false,
      'a cross-site request must not be able to sign the browser out'
    );
  }
  assert.equal((await get(undefined, OWN_ORIGIN)).status, 200);
  assert.equal((await get(undefined, NAMED_ORIGIN)).status, 200);

  // Writes must always say where they came from.
  const bare = await post();
  assert.equal(bare.status, 403);
  assert.equal(bare.body.code, 'CROSS_ORIGIN_REQUEST');
  assert.equal((await post({ 'sec-fetch-site': 'none' })).status, 403);
  assert.equal((await post({ 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal(
    (await post(undefined, 'https://evil.example.test')).status,
    403
  );
  assert.equal((await post({ 'sec-fetch-site': 'same-origin' })).status, 200);
  assert.equal((await post(undefined, OWN_ORIGIN)).status, 200);
  assert.equal((await post(undefined, NAMED_ORIGIN)).status, 200);
});

test('the origin rule decides exactly, never by wildcard or network range', () => {
  const request = (headers, method = 'GET') => ({
    method,
    headers: { host: 'chat.example.test', ...headers },
    protocol: 'http',
    secure: false,
  });
  const named = origins.namedTrustedOrigins({
    CORS_ORIGIN: 'https://a.example.test, *, null, https://b.example.test/path',
    BASE_URL: 'https://base.example.test/app',
    NODE_ENV: 'production',
  });
  assert.deepEqual([...named].sort(), [
    'https://a.example.test',
    'https://base.example.test',
  ]);
  assert.equal(
    origins.namedTrustedOrigins({ NODE_ENV: 'production' }).size,
    0,
    'production trusts no foreign origin by default'
  );

  assert.equal(
    origins.isOwnOrigin(request({}), 'http://chat.example.test'),
    true
  );
  // An HTTPS page behind a TLS proxy reaches the server over HTTP.
  assert.equal(
    origins.isOwnOrigin(request({}), 'https://chat.example.test'),
    true
  );
  assert.equal(
    origins.isOwnOrigin(request({}), 'http://chat.example.test:8080'),
    false
  );
  assert.equal(
    origins.isOwnOrigin(request({}), 'http://evil.chat.example.test'),
    false
  );
  assert.equal(
    origins.isOwnOrigin(request({}), 'http://chat.example.test/'),
    false,
    'only a bare origin is an origin'
  );
  assert.equal(
    origins.isOwnOrigin(
      { ...request({}), protocol: 'https', secure: true },
      'http://chat.example.test'
    ),
    false,
    'a plain-HTTP page is never the origin of an HTTPS server'
  );
  // A TLS proxy the operator has not marked as trusted leaves the server
  // seeing plain HTTP, yet still announces the scheme the browser used. That
  // announcement is enough to refuse the plain-HTTP page of the same host.
  for (const announced of ['https', 'HTTPS', 'https, http']) {
    const proxied = request({ 'x-forwarded-proto': announced });
    assert.equal(
      origins.isOwnOrigin(proxied, 'http://chat.example.test'),
      false,
      `a plain-HTTP page is refused when the proxy announces "${announced}"`
    );
    assert.equal(
      origins.isCredentialedOrigin(proxied, 'http://chat.example.test'),
      false
    );
    assert.equal(
      origins.isOwnOrigin(proxied, 'https://chat.example.test'),
      true,
      'the HTTPS page of the same host is still this server'
    );
    for (const method of ['GET', 'POST', 'DELETE']) {
      assert.equal(
        origins.mayUseSessionCookie(
          request(
            {
              'x-forwarded-proto': announced,
              origin: 'http://chat.example.test',
            },
            method
          )
        ),
        false,
        `${method} from the plain-HTTP page may not use the cookie`
      );
    }
  }
  // Only an announced HTTPS changes the answer: a proxy that says plain HTTP
  // leaves the plain-HTTP page as this server's own origin.
  assert.equal(
    origins.isOwnOrigin(
      request({ 'x-forwarded-proto': 'http' }),
      'http://chat.example.test'
    ),
    true
  );
  assert.equal(origins.isCredentialedOrigin(request({}), 'null'), false);
  assert.equal(origins.isCredentialedOrigin(request({}), undefined), false);
  assert.equal(origins.isCredentialedOrigin(request({}), '*'), false);
  assert.equal(
    origins.isCredentialedOrigin(request({}), 'http://10.0.0.5:3000'),
    false
  );

  assert.equal(origins.mayUseSessionCookie(request({}, 'GET')), true);
  assert.equal(origins.mayUseSessionCookie(request({}, 'HEAD')), true);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    assert.equal(origins.mayUseSessionCookie(request({}, method)), false);
    assert.equal(
      origins.mayUseSessionCookie(
        request({ 'sec-fetch-site': 'same-origin' }, method)
      ),
      true
    );
    assert.equal(
      origins.mayUseSessionCookie(
        request({ 'sec-fetch-site': 'none' }, method)
      ),
      false
    );
    // A trusted Sec-Fetch-Site never rescues an untrusted Origin.
    assert.equal(
      origins.mayUseSessionCookie(
        request(
          {
            origin: 'https://evil.example.test',
            'sec-fetch-site': 'same-origin',
          },
          method
        )
      ),
      false
    );
  }
});

test('a cookie credential is not a bearer token, and the reverse', async () => {
  const { cookie, token, sessionId } = await directCookieSession(admin);
  const credential = cookieValue(cookie);

  const asBearer = await call('GET', '/api/auth/session', {
    bearer: credential,
  });
  assert.equal(asBearer.status, 401);
  assert.equal(asBearer.body.code, 'SESSION_ENDED');
  assert.equal(authService.verifyToken(credential), null);

  const asCookie = await call('GET', '/api/auth/session', {
    cookie: `libre_session=${encodeURIComponent(token)}`,
  });
  assert.equal(asCookie.status, 401);
  assert.equal(asCookie.body.code, 'SESSION_ENDED');
  assert.equal(authService.verifyCookieToken(token), null);

  // Both still work in their own place.
  assert.equal(
    (await call('GET', '/api/auth/session', { cookie })).status,
    200
  );
  assert.equal(
    (await call('GET', '/api/auth/session', { bearer: token })).status,
    200
  );
  assert.equal(decode(credential).sid, sessionId);
});

test('a token cannot choose how it is verified', async () => {
  const { sessionId } = await directCookieSession(admin);
  const claims = {
    userId: admin.id,
    username: admin.username,
    role: 'admin',
    sid: sessionId,
  };
  const hs512 = jwt.sign(claims, process.env.JWT_SECRET, {
    algorithm: 'HS512',
    expiresIn: '1h',
  });
  const unsigned = jwt.sign(claims, '', { algorithm: 'none', expiresIn: '1h' });
  const wrongKey = jwt.sign(claims, 'not-the-secret', {
    algorithm: 'HS256',
    expiresIn: '1h',
  });
  for (const forged of [hs512, unsigned, wrongKey]) {
    assert.equal(authService.verifyToken(forged), null);
    const response = await call('GET', '/api/auth/session', { bearer: forged });
    assert.equal(response.status, 401);
  }
  const genuine = jwt.sign(claims, process.env.JWT_SECRET, {
    algorithm: 'HS256',
    expiresIn: '1h',
  });
  assert.equal(
    (await call('GET', '/api/auth/session', { bearer: genuine })).status,
    200
  );
});

test('after a provider sign-in the browser returns to this deployment', async () => {
  const previous = {
    CORS_ORIGIN: process.env.CORS_ORIGIN,
    BASE_URL: process.env.BASE_URL,
    NODE_ENV: process.env.NODE_ENV,
  };
  const landing = async settings => {
    for (const name of Object.keys(previous)) delete process.env[name];
    Object.assign(process.env, settings);
    const response = await call(
      'GET',
      '/api/auth/oauth/github/callback?code=x&state=y'
    );
    assert.equal(response.status, 302);
    return response.headers.location.replace(/\?error=.*$/, '');
  };
  try {
    // Nothing configured: the server's own pages, never a development address.
    assert.equal(await landing({ NODE_ENV: 'production' }), '/');
    // "*" is not an address a browser can be sent to.
    assert.equal(
      await landing({ NODE_ENV: 'production', CORS_ORIGIN: '*' }),
      '/'
    );
    assert.equal(
      await landing({
        NODE_ENV: 'production',
        CORS_ORIGIN: '*',
        BASE_URL: 'https://base.example.test/',
      }),
      'https://base.example.test/'
    );
    // The first origin the operator named wins, as before.
    assert.equal(
      await landing({
        NODE_ENV: 'production',
        CORS_ORIGIN: '*, https://a.example.test/ ,https://b.example.test',
        BASE_URL: 'https://base.example.test',
      }),
      'https://a.example.test/'
    );
    // Outside production the development server stays the default.
    assert.equal(
      await landing({ NODE_ENV: 'development' }),
      'http://localhost:5173/'
    );
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('a provider sign-in never hands the page a token', async () => {
  const bearer = await authService.issueSession(admin, {
    kind: 'oauth:github',
  });
  // The exchange is asked the way an old or hostile page would ask: without
  // declaring itself the web application.
  const response = await call('POST', '/api/auth/oauth/exchange', {
    cookie: `libre_oauth_session=${encodeURIComponent(bearer)}`,
    origin: OWN_ORIGIN,
    body: {},
  });
  assert.equal(response.status, 200, response.text);
  assert.equal(response.body.data.token, undefined);
  assert.doesNotMatch(response.text, /eyJ[A-Za-z0-9_-]+\.eyJ/);
  assert.ok(sessionCookieOf(response));
  assert.equal(response.body.data.session.transport, 'cookie');
});

test('the provider hand-off is spent only by a page this server trusts', async () => {
  const transfer = async () =>
    `libre_oauth_session=${encodeURIComponent(
      await authService.issueSession(admin, { kind: 'oauth:github' })
    )}`;
  const liveSessions = async () =>
    (await sessions.listSessionsForUser(admin.id)).filter(
      row => row.revoked_at === null
    ).length;

  // A page elsewhere, an opaque origin, and a request that does not say
  // where it came from: none may spend the hand-off, none receives anything,
  // and the hand-off stays for the page it was meant for.
  const refused = [
    { origin: 'https://evil.example.test' },
    { origin: 'null' },
    { origin: `http://127.0.0.1:${port + 1}` },
    {},
    { headers: { 'sec-fetch-site': 'same-site' } },
    { headers: { 'sec-fetch-site': 'cross-site' } },
    {
      origin: 'https://evil.example.test',
      headers: { 'x-libre-client': 'web' },
    },
  ];
  for (const attempt of refused) {
    const cookie = await transfer();
    const before = await liveSessions();
    const response = await call('POST', '/api/auth/oauth/exchange', {
      cookie,
      body: {},
      ...attempt,
    });
    const label = JSON.stringify(attempt);
    assert.equal(response.status, 403, `${label}: ${response.text}`);
    assert.equal(response.body.code, 'CROSS_ORIGIN_REQUEST', label);
    assert.doesNotMatch(response.text, /eyJ[A-Za-z0-9_-]+\.eyJ/, label);
    assert.equal(sessionCookieOf(response), null, label);
    assert.deepEqual(response.setCookies, [], `${label}: hand-off kept`);
    assert.equal(await liveSessions(), before, label);

    // The page it was meant for can still finish the sign-in.
    const finished = await call('POST', '/api/auth/oauth/exchange', {
      cookie,
      origin: OWN_ORIGIN,
      body: {},
    });
    assert.equal(finished.status, 200, `${label}: ${finished.text}`);
    assert.ok(sessionCookieOf(finished), label);
  }

  // An interface the operator hosts on another origin, named exactly, holds
  // no cookie of this server: it receives the token it has always used, and
  // no cookie is set for it.
  const named = await call('POST', '/api/auth/oauth/exchange', {
    cookie: await transfer(),
    origin: NAMED_ORIGIN,
    body: {},
  });
  assert.equal(named.status, 200, named.text);
  assert.equal(typeof named.body.data.token, 'string');
  assert.equal(named.body.data.session, undefined);
  assert.equal(sessionCookieOf(named), null);
  assert.equal(decode(named.body.data.token).userId, admin.id);

  // This server's own page never receives a token, declared or not.
  for (const headers of [{}, { 'x-libre-client': 'web' }]) {
    const own = await call('POST', '/api/auth/oauth/exchange', {
      cookie: await transfer(),
      origin: OWN_ORIGIN,
      headers,
      body: {},
    });
    assert.equal(own.status, 200, own.text);
    assert.equal(own.body.data.token, undefined);
    assert.doesNotMatch(own.text, /eyJ[A-Za-z0-9_-]+\.eyJ/);
    assert.equal(own.body.data.session.transport, 'cookie');
    assert.ok(sessionCookieOf(own));
  }

  // The hand-off is single use.
  const cookie = await transfer();
  const first = await call('POST', '/api/auth/oauth/exchange', {
    cookie,
    origin: OWN_ORIGIN,
    body: {},
  });
  assert.equal(first.status, 200, first.text);
  assert.ok(
    first.setCookies.some(value => /^libre_oauth_session=;/.test(value)),
    'the hand-off cookie is cleared once spent'
  );
});

test('every answer says it comes from this server', async () => {
  // A refusal about the request itself carries no code. The mark is how the
  // interface tells it from a 401 written by something in front of the
  // server, which it would otherwise retry.
  const wrongPassword = await call('POST', '/api/auth/login', {
    origin: OWN_ORIGIN,
    headers: { 'x-libre-client': 'web' },
    body: { username: 'hardening_admin', password: 'not-the-password' },
  });
  assert.equal(wrongPassword.status, 401, wrongPassword.text);
  assert.equal(wrongPassword.body.code, undefined);
  assert.equal(wrongPassword.headers['x-libre-auth'], '1');

  const signedOut = await call('GET', '/api/auth/session');
  assert.equal(signedOut.status, 401, signedOut.text);
  assert.equal(signedOut.body.code, 'AUTH_REQUIRED');
  assert.equal(signedOut.headers['x-libre-auth'], '1');

  const missingHandOff = await call('POST', '/api/auth/oauth/exchange', {
    origin: OWN_ORIGIN,
    body: {},
  });
  assert.equal(missingHandOff.status, 401, missingHandOff.text);
  assert.equal(missingHandOff.headers['x-libre-auth'], '1');

  const crossOrigin = await call('POST', '/api/auth/oauth/exchange', {
    origin: 'https://evil.example.test',
    body: {},
  });
  assert.equal(crossOrigin.status, 403);
  assert.equal(crossOrigin.headers['x-libre-auth'], '1');

  const publicInfo = await call('GET', '/api/auth/system-info');
  assert.equal(publicInfo.status, 200, publicInfo.text);
  assert.equal(publicInfo.headers['x-libre-auth'], '1');

  const notFound = await call('GET', '/api/auth/no-such-route');
  assert.equal(notFound.status, 404);
  assert.equal(notFound.headers['x-libre-auth'], '1');
});

test('signing in again in the same browser ends the session it replaces', async () => {
  const first = await webSignIn();
  const response = await call('POST', '/api/auth/login', {
    origin: OWN_ORIGIN,
    cookie: first.cookie,
    headers: { 'x-libre-client': 'web' },
    body: { username: 'hardening_admin', password: PASSWORD },
  });
  assert.equal(response.status, 200, response.text);
  assert.notEqual(sessionRow(first.sessionId).revoked_at, null);
  assert.equal(
    (await call('GET', '/api/auth/session', { cookie: first.cookie })).status,
    401
  );
});

/* --------------------------------------------------------------- deadlines */

test('a session ends when idle too long, and at its absolute deadline', async () => {
  const idle = await directCookieSession(admin);
  setSession(idle.sessionId, {
    last_seen_at: Date.now() - 3 * 86_400_000 - 1000,
  });
  const idleResponse = await call('GET', '/api/auth/session', {
    cookie: idle.cookie,
  });
  assert.equal(idleResponse.status, 401);
  assert.equal(idleResponse.body.code, 'SESSION_ENDED');
  assert.equal(clearsSessionCookie(idleResponse), true);
  assert.equal(
    (await call('GET', '/api/auth/session', { bearer: idle.token })).status,
    401,
    'the idle deadline applies to a bearer token as well'
  );
  // The refused request did not bring the session back to life.
  assert.ok(sessionRow(idle.sessionId).last_seen_at < Date.now() - 86_400_000);
  assert.equal(sessions.sessionEndReason(sessionRow(idle.sessionId)), 'idle');

  // Just inside the limit the session works, and using it moves the deadline.
  const active = await directCookieSession(admin);
  setSession(active.sessionId, {
    last_seen_at: Date.now() - 3 * 86_400_000 + 60_000,
  });
  assert.equal(
    (await call('GET', '/api/auth/session', { cookie: active.cookie })).status,
    200
  );
  assert.ok(sessionRow(active.sessionId).last_seen_at > Date.now() - 10_000);

  // The absolute deadline cannot be moved by activity. The credential itself
  // is still unexpired here: the database row decides.
  const expired = await directCookieSession(admin);
  setSession(expired.sessionId, { expires_at: Date.now() - 1 });
  const expiredResponse = await call('GET', '/api/auth/session', {
    cookie: expired.cookie,
  });
  assert.equal(expiredResponse.status, 401);
  assert.equal(expiredResponse.body.code, 'SESSION_ENDED');
  assert.equal(
    sessions.sessionEndReason(sessionRow(expired.sessionId)),
    'expired'
  );
});

test('deadline settings fail closed', () => {
  assert.equal(sessions.parseSessionIdleTimeout(undefined), 3 * 86_400_000);
  assert.equal(sessions.parseSessionIdleTimeout(' 30m '), 30 * 60_000);
  assert.equal(sessions.parseSessionIdleTimeout('8H'), 8 * 3_600_000);
  assert.equal(sessions.parseSessionIdleTimeout('off'), null);
  for (const bad of ['0', '15', 'soon', '4m', '1s', '-1h', 'offf', '3 d']) {
    assert.throws(
      () => sessions.parseSessionIdleTimeout(bad),
      /SESSION_IDLE_TIMEOUT/,
      bad
    );
  }

  assert.equal(authModule.parseJwtLifetime(undefined), '7d');
  assert.equal(authModule.parseJwtLifetime('12h'), '12h');
  assert.equal(authModule.parseJwtLifetime('3600'), 3600);
  assert.equal(authModule.parseJwtLifetime('90d'), '90d');
  // Longer than the cap is shortened to the cap, never honoured.
  assert.equal(authModule.parseJwtLifetime('91d'), '90d');
  assert.equal(authModule.parseJwtLifetime('100y'), '90d');
  assert.equal(authModule.parseJwtLifetime('999999999999'), '90d');
  // Zero and unreadable values fall back to the default, never to "forever".
  for (const bad of ['0', '0d', '500ms', 'never', '-1d', '7 days', '1e9d']) {
    assert.equal(authModule.parseJwtLifetime(bad), '7d', bad);
  }
  assert.equal(authModule.jwtLifetimeMs('90d'), 90 * 86_400_000);

  assert.equal(sessions.parseSessionBindingMode(undefined), 'preferred');
  assert.equal(sessions.parseSessionBindingMode('Required'), 'required');
  assert.equal(sessions.parseSessionBindingMode('off'), 'off');
  assert.throws(
    () => sessions.parseSessionBindingMode('strict'),
    /SESSION_BINDING/
  );
  assert.equal(sessions.parseBearerSessionMode(undefined), true);
  assert.equal(sessions.parseBearerSessionMode('off'), false);
  assert.throws(
    () => sessions.parseBearerSessionMode('false'),
    /SESSION_BEARER_MODE/
  );
});

/* -------------------------------------------------------------- revocation */

test('a revoked session cannot read the profile', async () => {
  const session = await directCookieSession(admin);
  for (const route of ['/api/auth/me', '/api/auth/verify']) {
    const live = await call('GET', route, { bearer: session.token });
    assert.equal(live.status, 200, route);
    assert.equal(live.body.data.id, admin.id);
  }
  await sessions.revokeAuthSession(session.sessionId, admin.id);
  for (const route of ['/api/auth/me', '/api/auth/verify']) {
    for (const credentials of [
      { bearer: session.token },
      { cookie: session.cookie },
    ]) {
      const response = await call('GET', route, credentials);
      assert.equal(response.status, 401, route);
      assert.equal(response.body.code, 'SESSION_ENDED');
      assert.equal(response.body.data, undefined);
    }
  }
  assert.equal(await authService.getUserFromToken(session.token), null);
});

test('sign-out revokes the session even when the credential has expired', async () => {
  const session = await directCookieSession(admin);
  const key = await createKey();
  const bound = await bindSession(session.cookie, key);
  assert.equal(bound.status, 200, bound.text);

  // A bound session's credential lasts thirty minutes. Mint one that ran out
  // a minute ago, as a browser would hold after a long pause.
  const stale = await cookieFor(
    admin,
    session.sessionId,
    Date.now() - 31 * 60_000
  );
  const probe = await call('GET', '/api/auth/session', { cookie: stale });
  assert.equal(probe.status, 401);
  assert.equal(probe.body.code, 'CREDENTIAL_EXPIRED');

  const foreign = await call('POST', '/api/auth/logout', {
    cookie: stale,
    origin: 'https://evil.example.test',
    body: {},
  });
  assert.equal(foreign.status, 403, 'another site cannot sign the browser out');
  assert.equal(sessionRow(session.sessionId).revoked_at, null);

  const response = await call('POST', '/api/auth/logout', {
    cookie: stale,
    origin: OWN_ORIGIN,
    body: {},
  });
  assert.equal(response.status, 200, response.text);
  assert.equal(clearsSessionCookie(response), true);
  assert.notEqual(sessionRow(session.sessionId).revoked_at, null);

  // A bearer sign-out revokes too, and a request with nothing still succeeds.
  const native = await directCookieSession(admin);
  assert.equal(
    (await call('POST', '/api/auth/logout', { bearer: native.token, body: {} }))
      .status,
    200
  );
  assert.notEqual(sessionRow(native.sessionId).revoked_at, null);
  assert.equal(
    (await call('POST', '/api/auth/logout', { origin: OWN_ORIGIN, body: {} }))
      .status,
    200
  );
});

/* ---------------------------------------------------------------- adoption */

test('a script-held token is exchanged for a cookie session and then dies', async () => {
  const legacy = await authService.issueSession(admin, { kind: 'password' });
  const legacySid = decode(legacy).sid;
  // The old session signed in a while ago and has a known deadline.
  const createdAt = Date.now() - 2 * 3_600_000;
  const expiresAt = Date.now() + 5 * 3_600_000;
  setSession(legacySid, { created_at: createdAt, expires_at: expiresAt });

  const foreign = await call('POST', '/api/auth/session/adopt', {
    bearer: legacy,
    origin: 'https://evil.example.test',
    body: {},
  });
  assert.equal(foreign.status, 403);
  assert.equal(sessionRow(legacySid).revoked_at, null);

  const response = await call('POST', '/api/auth/session/adopt', {
    bearer: legacy,
    origin: OWN_ORIGIN,
    headers: { 'x-libre-client': 'web' },
    body: {},
  });
  assert.equal(response.status, 200, response.text);
  assert.equal(response.body.data.token, undefined);
  assert.doesNotMatch(response.text, /eyJ[A-Za-z0-9_-]+\.eyJ/);
  const cookie = sessionCookieOf(response);
  assert.ok(cookie);
  const adoptedSid = decode(cookieValue(cookie)).sid;
  assert.notEqual(adoptedSid, legacySid);

  // The old token is dead everywhere.
  assert.notEqual(sessionRow(legacySid).revoked_at, null);
  const old = await call('GET', '/api/auth/session', { bearer: legacy });
  assert.equal(old.status, 401);
  assert.equal(old.body.code, 'SESSION_ENDED');
  const again = await call('POST', '/api/auth/session/adopt', {
    bearer: legacy,
    origin: OWN_ORIGIN,
    body: {},
  });
  assert.equal(again.status, 401, 'an adopted token cannot be adopted twice');

  // The new session continues the old one: it is neither younger nor
  // longer-lived, so adoption is not a way to extend a session.
  const adopted = sessionRow(adoptedSid);
  assert.equal(adopted.created_at, createdAt);
  assert.equal(adopted.expires_at, expiresAt);
  assert.equal(adopted.kind, 'password');
  assert.equal(adopted.user_id, admin.id);
  assert.equal(
    new Date(response.body.data.session.expiresAt).getTime(),
    expiresAt
  );

  const state = await call('GET', '/api/auth/session', { cookie });
  assert.equal(state.status, 200);
  // Adoption is not a fresh sign-in: the two-hour-old proof stays two hours old.
  assert.equal(state.body.data.identity.confirmed, false);

  // API keys and cookies are not session tokens to adopt.
  const key = await apiTokens.createApiToken(admin.id, {
    name: 'adopt-probe',
    scopes: ['chat'],
  });
  assert.equal(
    (
      await call('POST', '/api/auth/session/adopt', {
        bearer: key.token,
        origin: OWN_ORIGIN,
        body: {},
      })
    ).status,
    400
  );
  assert.equal(
    (
      await call('POST', '/api/auth/session/adopt', {
        cookie,
        origin: OWN_ORIGIN,
        body: {},
      })
    ).status,
    400
  );
  assert.equal(
    (await auditActions('auth.session.adopt', admin.id)).length >= 1,
    true
  );
});

/* ------------------------------------------------------ binding & renewal */

test('a bound session is renewed only by its own key', async () => {
  const session = await directCookieSession(admin);
  const key = await createKey();

  // Registration needs a proof made with the key being registered.
  const challengeResponse = await call('POST', '/api/auth/session/bind', {
    cookie: session.cookie,
    origin: OWN_ORIGIN,
    body: {},
  });
  const challenge = challengeResponse.body.data.challenge;
  const stranger = await createKey();
  const mismatched = await call('POST', '/api/auth/session/bind', {
    cookie: session.cookie,
    origin: OWN_ORIGIN,
    body: {
      publicKey: key.publicKey,
      challenge,
      signature: await stranger.sign(challenge),
    },
  });
  assert.equal(mismatched.status, 400);
  assert.equal(mismatched.body.code, 'KEY_PROOF_INVALID');
  assert.equal(sessionRow(session.sessionId).binding_key, null);

  const bound = await bindSession(session.cookie, key);
  assert.equal(bound.status, 200, bound.text);
  assert.equal(bound.body.data.session.bound, true);
  const boundCookie = sessionCookieOf(bound);
  assert.ok(boundCookie);
  const lifetime =
    new Date(bound.body.data.session.credentialExpiresAt).getTime() -
    Date.now();
  assert.ok(lifetime > 25 * 60_000 && lifetime <= 30 * 60_000 + 1000);
  let row = sessionRow(session.sessionId);
  assert.equal(row.token_generation, 1);
  assert.deepEqual(JSON.parse(row.binding_key), {
    crv: 'P-256',
    kty: 'EC',
    x: key.publicKey.x,
    y: key.publicKey.y,
  });
  assert.equal(
    (await auditActions('auth.session.bind', admin.id)).length >= 1,
    true
  );

  // A session keeps its first key.
  const rebind = await call('POST', '/api/auth/session/bind', {
    cookie: boundCookie,
    origin: OWN_ORIGIN,
    body: {},
  });
  assert.equal(rebind.status, 409);
  assert.equal(rebind.body.code, 'ALREADY_BOUND');
  assert.equal(sessionRow(session.sessionId).binding_key, row.binding_key);

  // The credential from before the binding keeps working for a minute only.
  assert.equal(
    (await call('GET', '/api/auth/session', { cookie: session.cookie })).status,
    200,
    'inside the grace period the replaced credential still works'
  );
  setSession(session.sessionId, { rotated_at: Date.now() - 61_000 });
  const retired = await call('GET', '/api/auth/session', {
    cookie: session.cookie,
  });
  assert.equal(retired.status, 401);
  assert.equal(retired.body.code, 'CREDENTIAL_STALE');
  assert.equal(
    clearsSessionCookie(retired),
    false,
    'a replaced credential is refused without ending the session'
  );
  assert.equal(sessionRow(session.sessionId).revoked_at, null);
  assert.equal(
    (await call('GET', '/api/auth/session', { cookie: boundCookie })).status,
    200
  );
  await new Promise(resolve => setTimeout(resolve, 50));
  const staleEvents = await auditActions(
    'auth.session.stale-credential',
    admin.id
  );
  assert.ok(
    staleEvents.some(event => event.target_id === session.sessionId),
    'use of a replaced credential is recorded'
  );

  // Renewal: a challenge first, then a signature from the bound key.
  const cross = await call('POST', '/api/auth/session/rotate', {
    cookie: boundCookie,
    origin: 'https://evil.example.test',
    body: {},
  });
  assert.equal(cross.status, 403);
  const wrong = await rotate(boundCookie, stranger);
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.code, 'KEY_PROOF_INVALID');
  assert.equal(sessionRow(session.sessionId).token_generation, 1);

  const renewed = await rotate(boundCookie, key);
  assert.equal(renewed.status, 200, renewed.text);
  assert.equal(renewed.body.data.rotated, true);
  const renewedCookie = sessionCookieOf(renewed);
  assert.ok(renewedCookie);
  assert.equal(decode(cookieValue(renewedCookie)).gen, 2);
  assert.equal(sessionRow(session.sessionId).token_generation, 2);

  // The answer to a renewal can be lost. Asking again from the credential
  // that was renewed gives the current credential again and advances nothing,
  // however long ago the renewal happened.
  setSession(session.sessionId, { rotated_at: Date.now() - 10 * 60_000 });
  const repeated = await rotate(boundCookie, key);
  assert.equal(repeated.status, 200, repeated.text);
  assert.equal(decode(cookieValue(sessionCookieOf(repeated))).gen, 2);
  assert.equal(sessionRow(session.sessionId).token_generation, 2);
  // Without the key, that same older credential is worth nothing.
  const olderWithoutKey = await call('GET', '/api/auth/session', {
    cookie: boundCookie,
  });
  assert.equal(olderWithoutKey.status, 401);
  assert.equal(olderWithoutKey.body.code, 'CREDENTIAL_STALE');
  assert.equal((await rotate(boundCookie, stranger)).status, 401);

  // A credential past its thirty minutes is renewed all the same.
  const expiredCredential = await cookieFor(
    admin,
    session.sessionId,
    Date.now() - 45 * 60_000
  );
  assert.equal(
    (await call('GET', '/api/auth/session', { cookie: expiredCredential })).body
      .code,
    'CREDENTIAL_EXPIRED'
  );
  const revived = await rotate(expiredCredential, key);
  assert.equal(revived.status, 200, revived.text);
  assert.equal(sessionRow(session.sessionId).token_generation, 3);
  const current = sessionCookieOf(revived);
  assert.equal(
    (await call('GET', '/api/auth/session', { cookie: current })).status,
    200
  );

  // A challenge is for one credential generation and one purpose.
  const reuseChallenge = (
    await call('POST', '/api/auth/session/rotate', {
      cookie: current,
      origin: OWN_ORIGIN,
      body: {},
    })
  ).body.data.challenge;
  const next = await call('POST', '/api/auth/session/rotate', {
    cookie: current,
    origin: OWN_ORIGIN,
    body: {
      challenge: reuseChallenge,
      signature: await key.sign(reuseChallenge),
    },
  });
  assert.equal(next.status, 200);
  const replay = await call('POST', '/api/auth/session/rotate', {
    cookie: sessionCookieOf(next),
    origin: OWN_ORIGIN,
    body: {
      challenge: reuseChallenge,
      signature: await key.sign(reuseChallenge),
    },
  });
  assert.equal(replay.status, 401, 'a used challenge does not renew again');
  assert.equal(replay.body.code, 'KEY_PROOF_INVALID');

  // Two renewals behind is not the browser that renews: the session's
  // cookie is dropped and the attempt is recorded.
  const ancient = await call('POST', '/api/auth/session/rotate', {
    cookie: boundCookie,
    origin: OWN_ORIGIN,
    body: {},
  });
  assert.equal(ancient.status, 401);
  assert.equal(ancient.body.code, 'SESSION_ENDED');

  // The idle and absolute deadlines still apply to a renewal.
  setSession(session.sessionId, { expires_at: Date.now() - 1 });
  const afterDeadline = await rotate(sessionCookieOf(next), key);
  assert.equal(afterDeadline.status, 401);
  assert.equal(afterDeadline.body.code, 'SESSION_ENDED');
});

test('only a real P-256 public key can be registered', async () => {
  const key = await createKey();
  assert.ok(binding.normalizeBindingKey(key.publicKey));
  const bad = [
    null,
    'key',
    [],
    { ...key.publicKey, d: 'AAAA' },
    { ...key.publicKey, crv: 'P-384' },
    { ...key.publicKey, kty: 'RSA' },
    { ...key.publicKey, x: 'short' },
    { kty: 'EC', crv: 'P-256', x: key.publicKey.x },
    // Well-formed coordinates that are not a point on the curve.
    { kty: 'EC', crv: 'P-256', x: 'A'.repeat(43), y: 'A'.repeat(43) },
  ];
  for (const candidate of bad) {
    assert.equal(binding.normalizeBindingKey(candidate), null);
  }
  // Extra members are dropped, not stored.
  const stored = binding.normalizeBindingKey({
    ...key.publicKey,
    kid: 'x',
    ext: true,
  });
  assert.deepEqual(Object.keys(JSON.parse(stored)), ['crv', 'kty', 'x', 'y']);

  const now = Date.now();
  const challenge = binding.issueKeyChallenge('sid-1', 4, 'rotate', now);
  const expected = { sessionId: 'sid-1', generation: 4, purpose: 'rotate' };
  assert.equal(binding.verifyKeyChallenge(challenge, expected, now), true);
  assert.equal(
    binding.verifyKeyChallenge(
      challenge,
      { ...expected, purpose: 'bind' },
      now
    ),
    false
  );
  assert.equal(
    binding.verifyKeyChallenge(challenge, { ...expected, generation: 5 }, now),
    false
  );
  assert.equal(
    binding.verifyKeyChallenge(
      challenge,
      { ...expected, sessionId: 'sid-2' },
      now
    ),
    false
  );
  assert.equal(
    binding.verifyKeyChallenge(challenge, expected, now + 121_000),
    false,
    'a challenge expires'
  );
  const [body, mac] = challenge.split('.');
  const tampered = `${Buffer.from(
    Buffer.from(body, 'base64url').toString().replace('"gen":4', '"gen":9')
  ).toString('base64url')}.${mac}`;
  assert.equal(
    binding.verifyKeyChallenge(tampered, { ...expected, generation: 9 }, now),
    false
  );
  assert.equal(
    binding.verifyKeyProof(stored, challenge, await key.sign(challenge)),
    true
  );
  assert.equal(
    binding.verifyKeyProof(stored, `${challenge}x`, await key.sign(challenge)),
    false
  );
  assert.equal(binding.verifyKeyProof(stored, challenge, 'AAAA'), false);
});

/* ---------------------------------------------------- identity confirmation */

const SENSITIVE_REQUESTS = [
  ['POST', '/api/auth/tokens', { name: 'probe', scopes: ['chat'] }],
  ['POST', '/api/auth/passkeys/register-options', {}],
  ['POST', '/api/auth/passkeys/register', {}],
  ['DELETE', '/api/auth/passkeys/not-a-passkey', undefined],
  ['POST', '/api/auth/mfa/enroll', {}],
  ['POST', '/api/auth/mfa/activate', { code: '000000' }],
  ['POST', '/api/auth/mfa/disable', { code: '000000' }],
  ['POST', '/api/auth/mfa/recovery-codes', { code: '000000' }],
  ['PUT', '/api/auth/mfa/policy', { mode: 'optional' }],
  ['PUT', '/api/auth/identity-confirmation/policy', { mode: 'off' }],
  ['GET', '/api/auth/encryption-key', undefined],
  [
    'POST',
    '/api/users',
    {
      username: 'gated_user',
      email: 'gated@example.test',
      password: PASSWORD,
      role: 'user',
    },
  ],
  ['PATCH', '/api/users/some-user', { role: 'admin' }],
  ['PATCH', '/api/users/some-user/approve', {}],
  ['POST', '/api/users/some-user/mfa/reset', {}],
  ['DELETE', '/api/users/some-user', undefined],
];

test('sensitive actions demand a recent identity proof', async () => {
  const session = await directCookieSession(admin);
  // The sign-in is ten minutes old: outside the five-minute window.
  setSession(session.sessionId, { created_at: Date.now() - 10 * 60_000 });
  const usersBefore = await userModel.getUserCount();

  for (const [method, target, body] of SENSITIVE_REQUESTS) {
    const response = await call(method, target, {
      cookie: session.cookie,
      origin: OWN_ORIGIN,
      body,
    });
    assert.equal(response.status, 403, `${method} ${target}: ${response.text}`);
    assert.equal(
      response.body.code,
      'IDENTITY_CONFIRMATION_REQUIRED',
      `${method} ${target}`
    );
    assert.deepEqual(response.body.data.methods, ['password']);
    assert.equal(response.body.data.secondFactorRequired, false);
    assert.equal(response.body.data.windowSeconds, 300);
  }
  // Nothing happened behind the refusals.
  assert.equal(await userModel.getUserCount(), usersBefore);
  assert.equal(
    (await identity.getIdentityConfirmationPolicy()).mode,
    'required'
  );
  assert.equal(
    (await apiTokens.listTokensForUser(admin.id)).some(
      token => token.name === 'probe'
    ),
    false
  );

  const state = await call('GET', '/api/auth/identity-confirmation', {
    cookie: session.cookie,
  });
  assert.equal(state.status, 200);
  assert.equal(state.body.data.required, true);
  assert.equal(state.body.data.confirmed, false);

  // A wrong password does not confirm, and does not say why.
  const wrong = await call('POST', '/api/auth/identity-confirmation', {
    cookie: session.cookie,
    origin: OWN_ORIGIN,
    body: { password: 'not-the-password' },
  });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.message, 'Your identity could not be confirmed');
  assert.equal(sessionRow(session.sessionId).reauthenticated_at, null);

  const confirmed = await call('POST', '/api/auth/identity-confirmation', {
    cookie: session.cookie,
    origin: OWN_ORIGIN,
    body: { password: PASSWORD },
  });
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.body.data.confirmed, true);
  assert.ok(
    sessionRow(session.sessionId).reauthenticated_at > Date.now() - 5000
  );

  // The same request now goes through.
  const created = await call('POST', '/api/auth/tokens', {
    cookie: session.cookie,
    origin: OWN_ORIGIN,
    body: { name: 'after-confirmation', scopes: ['chat'] },
  });
  assert.equal(created.status, 201, created.text);
  assert.match(created.headers['cache-control'] ?? '', /no-store/);

  // The confirmation belongs to this session alone.
  const other = await directCookieSession(admin);
  setSession(other.sessionId, { created_at: Date.now() - 10 * 60_000 });
  const otherAttempt = await call('POST', '/api/auth/tokens', {
    cookie: other.cookie,
    origin: OWN_ORIGIN,
    body: { name: 'other-session', scopes: ['chat'] },
  });
  assert.equal(otherAttempt.status, 403);

  // And it runs out.
  setSession(session.sessionId, {
    reauthenticated_at: Date.now() - 301_000,
  });
  const lapsed = await call('POST', '/api/auth/tokens', {
    cookie: session.cookie,
    origin: OWN_ORIGIN,
    body: { name: 'lapsed', scopes: ['chat'] },
  });
  assert.equal(lapsed.status, 403);
  assert.equal(lapsed.body.code, 'IDENTITY_CONFIRMATION_REQUIRED');

  // A confirmation stamped in the future by a wrong clock is not trusted.
  setSession(session.sessionId, {
    reauthenticated_at: Date.now() + 3_600_000,
  });
  assert.equal(
    (
      await call('POST', '/api/auth/tokens', {
        cookie: session.cookie,
        origin: OWN_ORIGIN,
        body: { name: 'future', scopes: ['chat'] },
      })
    ).status,
    403
  );

  const events = await auditActions('auth.identity.confirm', admin.id);
  assert.ok(events.some(event => event.result === 'success'));
  assert.ok(events.some(event => event.result === 'failure'));
});

test('a fresh password sign-in is itself the proof', async () => {
  const { cookie } = await webSignIn();
  const response = await call('POST', '/api/auth/tokens', {
    cookie,
    origin: OWN_ORIGIN,
    body: { name: 'fresh-sign-in', scopes: ['chat'] },
  });
  assert.equal(response.status, 201, response.text);
});

test('a session that cannot prove its owner is ended', async () => {
  const session = await directCookieSession(admin);
  setSession(session.sessionId, { created_at: Date.now() - 10 * 60_000 });
  let last;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    last = await call('POST', '/api/auth/identity-confirmation', {
      cookie: session.cookie,
      origin: OWN_ORIGIN,
      body: { password: `wrong-password-${attempt}` },
    });
    assert.equal(last.status, 401, `attempt ${attempt}`);
  }
  assert.equal(last.body.code, 'SESSION_ENDED');
  assert.equal(clearsSessionCookie(last), true);
  assert.notEqual(sessionRow(session.sessionId).revoked_at, null);
  // The right password no longer helps this session.
  const late = await call('POST', '/api/auth/identity-confirmation', {
    cookie: session.cookie,
    origin: OWN_ORIGIN,
    body: { password: PASSWORD },
  });
  assert.equal(late.status, 401);
  const lockouts = await auditActions('auth.identity.lockout', admin.id);
  assert.ok(lockouts.some(event => event.target_id === session.sessionId));
});

test('a token client confirms too, and a wrong password keeps its session', async () => {
  // What a native client holds: a session token sent in the Authorization
  // header, with no cookie and no Origin. Its own account, so the attempts
  // made here are not counted against the administrator the other tests use.
  const operator = await userModel.createUser({
    username: 'native_operator',
    email: 'native-operator@example.test',
    password: PASSWORD,
    role: 'admin',
  });
  let createdId = null;
  try {
    const bearer = await authService.issueSession(operator, {
      kind: 'password',
    });
    const sessionId = decode(bearer).sid;
    setSession(sessionId, { created_at: Date.now() - 10 * 60_000 });
    const createUser = () =>
      call('POST', '/api/users', {
        bearer,
        body: {
          username: 'native_managed',
          email: 'native-managed@example.test',
          password: PASSWORD,
          role: 'user',
        },
      });

    const usersBefore = await userModel.getUserCount();
    const refused = await createUser();
    assert.equal(refused.status, 403, refused.text);
    assert.equal(refused.body.code, 'IDENTITY_CONFIRMATION_REQUIRED');
    assert.deepEqual(refused.body.data.methods, ['password']);
    assert.equal(refused.body.data.secondFactorRequired, false);
    assert.equal(await userModel.getUserCount(), usersBefore);

    const state = await call('GET', '/api/auth/identity-confirmation', {
      bearer,
    });
    assert.equal(state.status, 200, state.text);
    assert.equal(state.body.data.confirmed, false);
    assert.deepEqual(state.body.data.methods, ['password']);

    // A refused answer carries no code. The code is how a client tells a
    // session that is over from an answer that was wrong, so a mistyped
    // password must never look like the first.
    const wrong = await call('POST', '/api/auth/identity-confirmation', {
      bearer,
      body: { password: 'not-the-password' },
    });
    assert.equal(wrong.status, 401);
    assert.deepEqual(Object.keys(wrong.body).sort(), ['message', 'success']);
    assert.equal(sessionRow(sessionId).revoked_at, null);
    assert.equal(
      (await call('GET', '/api/auth/verify', { bearer })).status,
      200
    );

    const confirmed = await call('POST', '/api/auth/identity-confirmation', {
      bearer,
      body: { password: PASSWORD },
    });
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.equal(confirmed.body.data.confirmed, true);

    // The refused action, repeated as it was, now goes through.
    const created = await createUser();
    assert.equal(created.status, 201, created.text);
    createdId = created.body.data.id;

    // When the session really is over, the answer says so with a code.
    await sessions.revokeAuthSession(sessionId, 'test');
    const over = await call('POST', '/api/auth/identity-confirmation', {
      bearer,
      body: { password: PASSWORD },
    });
    assert.equal(over.status, 401);
    assert.equal(over.body.code, 'SESSION_ENDED');
  } finally {
    if (createdId) await userModel.deleteUser(createdId);
    await userModel.deleteUser(operator.id);
  }
});

test('a passkey outranks a sign-in the provider cannot vouch for', async () => {
  const policy = { mode: 'required', windowSeconds: 300 };
  const now = Date.now();
  const confirmed = (session, holdsPasskey) =>
    identity.evaluateIdentityConfirmation(session, policy, now, holdsPasskey)
      .confirmed;
  for (const kind of ['oauth:github', 'oauth:huggingface']) {
    const session = { kind, created_at: now, reauthenticated_at: null };
    // Without a passkey, signing in again is the only proof there is.
    assert.equal(confirmed(session, false), true, kind);
    // With one, the sign-in the provider cannot vouch for stops counting.
    assert.equal(confirmed(session, true), false, kind);
    assert.equal(
      confirmed({ ...session, reauthenticated_at: now - 1000 }, true),
      true,
      kind
    );
  }
  // A sign-in that presented a credential is not affected by a passkey.
  for (const kind of ['password', 'password+totp', 'passkey', 'signup']) {
    assert.equal(
      confirmed({ kind, created_at: now, reauthenticated_at: null }, true),
      true,
      kind
    );
  }

  // Over HTTP, for an account that signed in through GitHub.
  const bearer = await authService.issueSession(admin, {
    kind: 'oauth:github',
  });
  const state = async () =>
    (await call('GET', '/api/auth/identity-confirmation', { bearer })).body
      .data;
  const createKey = () =>
    call('POST', '/api/auth/tokens', {
      bearer,
      body: { name: 'unvouched-probe', scopes: ['chat'] },
    });

  let current = await state();
  assert.equal(current.confirmed, true);
  assert.deepEqual(current.methods, ['provider']);
  assert.equal(current.provider, 'github');

  db()
    .prepare(
      `INSERT INTO webauthn_credentials
         (id, user_id, credential_lookup, credential_data, name, sign_count, created_at)
       VALUES (?, ?, ?, ?, ?, 0, ?)`
    )
    .run(
      'unvouched-passkey',
      admin.id,
      'unvouched-passkey-lookup',
      'unused-in-this-test',
      'Security key',
      now
    );
  try {
    current = await state();
    assert.equal(current.confirmed, false);
    assert.deepEqual(current.methods, ['passkey']);
    assert.equal(current.provider, null);

    const refused = await createKey();
    assert.equal(refused.status, 403, refused.text);
    assert.equal(refused.body.code, 'IDENTITY_CONFIRMATION_REQUIRED');
    assert.deepEqual(refused.body.data.methods, ['passkey']);
    assert.equal(refused.body.data.provider, null);
    assert.equal(
      (await apiTokens.listTokensForUser(admin.id)).some(
        token => token.name === 'unvouched-probe'
      ),
      false
    );
  } finally {
    db()
      .prepare('DELETE FROM webauthn_credentials WHERE id = ?')
      .run('unvouched-passkey');
  }
});

test('a provider sign-in counts only when the provider vouches for it', async () => {
  const policy = { mode: 'required', windowSeconds: 300 };
  const now = Date.now();
  const evaluate = session =>
    identity.evaluateIdentityConfirmation(session, policy, now).confirmed;

  assert.equal(
    evaluate({ kind: 'password', created_at: now, reauthenticated_at: null }),
    true
  );
  assert.equal(
    evaluate({
      kind: 'password+totp',
      created_at: now,
      reauthenticated_at: null,
    }),
    true
  );
  assert.equal(
    evaluate({ kind: 'passkey', created_at: now, reauthenticated_at: null }),
    true
  );
  // A silent single sign-on is not an identity proof.
  assert.equal(
    evaluate({ kind: 'oidc', created_at: now, reauthenticated_at: null }),
    false
  );
  assert.equal(
    evaluate({ kind: 'oidc', created_at: now, reauthenticated_at: now - 1000 }),
    true
  );
  // An unknown kind is not a proof either.
  assert.equal(
    evaluate({
      kind: 'something-new',
      created_at: now,
      reauthenticated_at: null,
    }),
    false
  );
  assert.equal(
    identity.evaluateIdentityConfirmation(
      { kind: 'oidc', created_at: now, reauthenticated_at: null },
      { mode: 'off', windowSeconds: 300 },
      now
    ).confirmed,
    true
  );

  // Only the provider's own statement of a recent authentication counts.
  const fresh = claims =>
    oidcOAuthService.freshAuthenticationTime({ sub: 's', ...claims }, 300, now);
  assert.equal(fresh({}), null);
  assert.equal(fresh({ auth_time: 'now' }), null);
  assert.equal(fresh({ auth_time: Math.floor(now / 1000) - 301 }), null);
  assert.equal(fresh({ auth_time: Math.floor(now / 1000) + 120 }), null);
  const recent = Math.floor(now / 1000) - 20;
  assert.equal(fresh({ auth_time: recent }), recent * 1000);

  // End to end: an OIDC session that just signed in is still asked.
  const oidc = await directCookieSession(admin, 'oidc');
  const asked = await call('POST', '/api/auth/tokens', {
    cookie: oidc.cookie,
    origin: OWN_ORIGIN,
    body: { name: 'oidc-silent', scopes: ['chat'] },
  });
  assert.equal(asked.status, 403);
  assert.deepEqual(asked.body.data.methods, ['provider']);
  assert.equal(asked.body.data.provider, 'oidc');

  const attested = await directCookieSession(admin, 'oidc', {
    reauthenticatedAt: Date.now() - 1000,
  });
  const allowed = await call('POST', '/api/auth/tokens', {
    cookie: attested.cookie,
    origin: OWN_ORIGIN,
    body: { name: 'oidc-attested', scopes: ['chat'] },
  });
  assert.equal(allowed.status, 201, allowed.text);
});

test('an API key cannot perform an account-security action', async () => {
  const key = await apiTokens.createApiToken(admin.id, {
    name: 'admin-automation',
    scopes: ['admin'],
  });
  const forbidden = await call('POST', '/api/auth/tokens', {
    bearer: key.token,
    body: { name: 'from-a-key', scopes: ['chat'] },
  });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.code, 'TOKEN_SCOPE');

  // User administration is what an admin-scoped key is for: it was created
  // behind the confirmation gate itself.
  const created = await call('POST', '/api/users', {
    bearer: key.token,
    body: {
      username: 'key_created_user',
      email: 'key-created@example.test',
      password: PASSWORD,
      role: 'user',
    },
  });
  assert.equal(created.status, 201, created.text);
  const events = await auditActions('admin.user.create', admin.id);
  const event = events.find(row => row.target_id === created.body.data.id);
  assert.ok(event, 'user creation is audited');
  assert.equal(event.actor_kind, 'api-token');

  // A chat-scoped key cannot.
  const limited = await apiTokens.createApiToken(admin.id, {
    name: 'chat-only',
    scopes: ['chat'],
  });
  const refused = await call('DELETE', `/api/users/${created.body.data.id}`, {
    bearer: limited.token,
  });
  assert.equal(refused.status, 403);
});

test('an API key is barred from account routes however the path is spelled', async () => {
  const key = await apiTokens.createApiToken(admin.id, {
    name: 'admin-key-path-spelling',
    scopes: ['admin'],
  });
  const liveSessions = async () =>
    (await sessions.listSessionsForUser(admin.id)).filter(
      row => row.revoked_at === null
    ).length;
  const before = await liveSessions();

  // The router matches a path without regard to letter case and accepts an
  // absolute-form request line. The key must be refused on every spelling
  // that reaches the account routes, not only on the usual one.
  const spellings = usual => [
    usual,
    usual.toUpperCase(),
    usual.replace('/api/auth', '/API/auth'),
    usual.replace('/api/auth', '/api/AUTH'),
    usual.replace('/api/auth', '/Api/Auth'),
    `${usual}/`,
    `${usual}?next=/api/chat`,
    `http://${HOST}${usual}`,
    `http://${HOST}${usual.replace('/api/auth', '/API/Auth')}`,
    `http://other.example.test${usual}`,
  ];
  for (const usual of ['/api/auth/sessions', '/api/auth/tokens']) {
    for (const target of spellings(usual)) {
      const refused = await call('GET', target, { bearer: key.token });
      assert.equal(refused.status, 403, `GET ${target}`);
      assert.equal(refused.body.code, 'TOKEN_SCOPE', target);
    }
  }

  // The same holds for requests that change something.
  for (const target of [
    '/API/auth/sessions/revoke-others',
    `http://${HOST}/api/auth/sessions/revoke-others`,
  ]) {
    const revoke = await call('POST', target, { bearer: key.token, body: {} });
    assert.equal(revoke.status, 403, `POST ${target}`);
    assert.equal(revoke.body.code, 'TOKEN_SCOPE', target);
  }
  assert.equal(await liveSessions(), before, 'the key ended no session');
  for (const target of [
    `/API/auth/tokens/${key.record.id}`,
    `http://${HOST}/api/auth/tokens/${key.record.id}`,
  ]) {
    const removal = await call('DELETE', target, { bearer: key.token });
    assert.equal(removal.status, 403, `DELETE ${target}`);
    assert.equal(removal.body.code, 'TOKEN_SCOPE', target);
  }
  assert.equal(
    (await apiTokens.findTokenById(key.record.id))?.revoked_at ?? null,
    null,
    'the key could not revoke a key'
  );

  // Spelling does not change what a key is for, either: the scope follows
  // the route that runs.
  for (const target of [
    '/api/users',
    '/API/Users',
    `http://${HOST}/api/users`,
  ]) {
    const listed = await call('GET', target, { bearer: key.token });
    assert.equal(listed.status, 200, `GET ${target}`);
  }
  const limited = await apiTokens.createApiToken(admin.id, {
    name: 'chat-only-path-spelling',
    scopes: ['chat'],
  });
  for (const target of [
    '/api/users',
    '/API/Users',
    `http://${HOST}/api/users`,
  ]) {
    const refused = await call('GET', target, { bearer: limited.token });
    assert.equal(refused.status, 403, `GET ${target}`);
    assert.equal(refused.body.code, 'TOKEN_SCOPE', target);
  }
});

test('the policy cannot be relaxed without confirming, and reads fail closed', async () => {
  const session = await directCookieSession(admin);
  const relaxed = await call('PUT', '/api/auth/identity-confirmation/policy', {
    cookie: session.cookie,
    origin: OWN_ORIGIN,
    body: { mode: 'off', windowSeconds: 600 },
  });
  assert.equal(relaxed.status, 200, relaxed.text);
  assert.equal(relaxed.body.data.mode, 'off');
  assert.equal(relaxed.body.data.windowSeconds, 600);

  // Turning it back on needs no proof; then the new window applies.
  setSession(session.sessionId, { created_at: Date.now() - 20 * 60_000 });
  const restored = await call('PUT', '/api/auth/identity-confirmation/policy', {
    cookie: session.cookie,
    origin: OWN_ORIGIN,
    body: { mode: 'required', windowSeconds: 300 },
  });
  assert.equal(restored.status, 200, restored.text);
  // Re-enabling does not make an old sign-in fresh.
  const blocked = await call('PUT', '/api/auth/identity-confirmation/policy', {
    cookie: session.cookie,
    origin: OWN_ORIGIN,
    body: { mode: 'off' },
  });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.code, 'IDENTITY_CONFIRMATION_REQUIRED');

  for (const body of [
    { mode: 'sometimes' },
    { windowSeconds: 30 },
    { windowSeconds: 86_400 },
    { windowSeconds: '300; DROP' },
    {},
  ]) {
    const fresh = await directCookieSession(admin);
    const response = await call(
      'PUT',
      '/api/auth/identity-confirmation/policy',
      { cookie: fresh.cookie, origin: OWN_ORIGIN, body }
    );
    assert.equal(response.status, 400, JSON.stringify(body));
  }
  assert.deepEqual(
    {
      mode: (await identity.getIdentityConfirmationPolicy()).mode,
      windowSeconds: (await identity.getIdentityConfirmationPolicy())
        .windowSeconds,
    },
    { mode: 'required', windowSeconds: 300 }
  );

  // A stored value nobody can read is the strict default, not "off".
  db()
    .prepare(
      `INSERT INTO system_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    )
    .run('identity_confirmation_mode', 'garbage', Date.now());
  assert.equal(
    (await identity.getIdentityConfirmationPolicy()).mode,
    'required'
  );
  db()
    .prepare('DELETE FROM system_settings WHERE key = ?')
    .run('identity_confirmation_mode');
});

/* ---------------------------------------------------------------- API keys */

test('every new API key expires', async () => {
  const policy = apiTokens.apiTokenLifetimePolicy();
  assert.deepEqual(policy, { defaultDays: 90, maxDays: 365 });
  const day = 86_400_000;

  const before = Date.now();
  const byDefault = await apiTokens.createApiToken(admin.id, {
    name: 'default-lifetime',
    scopes: ['chat'],
  });
  assert.ok(byDefault.record.expires_at >= before + 90 * day);
  assert.ok(byDefault.record.expires_at <= Date.now() + 90 * day);
  assert.equal(apiTokens.toPublicToken(byDefault.record).neverExpires, false);

  const chosen = await apiTokens.createApiToken(admin.id, {
    name: 'chosen-lifetime',
    scopes: ['chat'],
    expiresInDays: 365,
  });
  assert.ok(chosen.record.expires_at <= Date.now() + 365 * day);

  for (const expiresInDays of [
    0,
    -1,
    366,
    3650,
    1.5,
    '30',
    null,
    NaN,
    Infinity,
  ]) {
    await assert.rejects(
      apiTokens.createApiToken(admin.id, {
        name: 'refused-lifetime',
        scopes: ['chat'],
        expiresInDays,
      }),
      /Token lifetime must be a whole number of days from 1 to 365/,
      String(expiresInDays)
    );
  }
  assert.equal(
    (await apiTokens.listTokensForUser(admin.id)).some(
      token => token.name === 'refused-lifetime'
    ),
    false
  );

  // Over HTTP the same refusal is a 400, and the policy is readable.
  const session = await directCookieSession(admin);
  const refused = await call('POST', '/api/auth/tokens', {
    cookie: session.cookie,
    origin: OWN_ORIGIN,
    body: { name: 'http-refused', scopes: ['chat'], expiresInDays: 0 },
  });
  assert.equal(refused.status, 400, refused.text);
  const read = await call('GET', '/api/auth/tokens/policy', {
    cookie: session.cookie,
  });
  assert.deepEqual(read.body.data, policy);

  // A key from before lifetimes were mandatory keeps working and is flagged.
  assert.equal(
    apiTokens.toPublicToken({ ...byDefault.record, expires_at: null })
      .neverExpires,
    true
  );

  assert.deepEqual(apiTokens.parseApiTokenLifetimePolicy({}), policy);
  assert.deepEqual(
    apiTokens.parseApiTokenLifetimePolicy({
      API_TOKEN_DEFAULT_TTL_DAYS: '30',
      API_TOKEN_MAX_TTL_DAYS: '60',
    }),
    { defaultDays: 30, maxDays: 60 }
  );
  // A shorter maximum pulls the default down with it.
  assert.deepEqual(
    apiTokens.parseApiTokenLifetimePolicy({ API_TOKEN_MAX_TTL_DAYS: '7' }),
    { defaultDays: 7, maxDays: 7 }
  );
  for (const env of [
    { API_TOKEN_DEFAULT_TTL_DAYS: '0' },
    { API_TOKEN_DEFAULT_TTL_DAYS: 'never' },
    { API_TOKEN_MAX_TTL_DAYS: '99999' },
    { API_TOKEN_DEFAULT_TTL_DAYS: '400' },
    { API_TOKEN_DEFAULT_TTL_DAYS: '90', API_TOKEN_MAX_TTL_DAYS: '30' },
  ]) {
    assert.throws(
      () => apiTokens.parseApiTokenLifetimePolicy(env),
      /API_TOKEN_/,
      JSON.stringify(env)
    );
  }
});

/* --------------------------------------------------------- user management */

test('how many accounts exist is told to administrators only', async () => {
  const actual = await userModel.getUserCount();
  assert.ok(actual > 1, 'this test needs more than one account');
  const info = async options =>
    (await call('GET', '/api/auth/system-info', options)).body.data;

  // The sign-in page needs to know whether anyone has registered, not how
  // many did.
  const anonymous = await info();
  assert.equal(anonymous.hasUsers, true);
  assert.equal(anonymous.userCount, 1);

  const member = await userModel.getUserById(
    (await userModel.getUserByUsername('key_created_user')).id
  );
  assert.equal(member.role, 'user');
  const memberSession = await directCookieSession(member);
  assert.equal((await info({ cookie: memberSession.cookie })).userCount, 1);

  const adminSession = await directCookieSession(admin);
  assert.equal((await info({ cookie: adminSession.cookie })).userCount, actual);
});

test('sign-in reports the exact account count only to administrators', async () => {
  const member = await userModel.createUser({
    username: 'count_member',
    email: 'count-member@example.test',
    password: PASSWORD,
    role: 'user',
  });
  const actual = await userModel.getUserCount();
  assert.ok(actual > 1);
  for (const user of [admin, member]) {
    for (const headers of [{}, { 'x-libre-client': 'web' }]) {
      const login = await call('POST', '/api/auth/login', {
        origin: OWN_ORIGIN,
        headers,
        body: { username: user.username, password: PASSWORD },
      });
      assert.equal(login.status, 200);
      assert.equal(
        login.body.data.systemInfo.userCount,
        user.role === 'admin' ? actual : 1
      );
    }
  }

  // The setup gate still needs the real count, independent of display policy.
  const session = await directCookieSession(admin);
  const setup = await call('GET', '/api/auth/encryption-key', {
    cookie: session.cookie,
  });
  assert.equal(setup.status, 403);
  assert.match(setup.body.message, /first-time setup/);
});

test('pending registration only reports whether accounts exist', async () => {
  const signup = await call('POST', '/api/auth/signup', {
    origin: OWN_ORIGIN,
    body: {
      username: 'count_pending',
      email: 'count-pending@example.test',
      password: PASSWORD,
    },
  });
  assert.equal(signup.status, 202);
  assert.equal(signup.body.data.approvalRequired, true);
  assert.equal(signup.body.data.systemInfo.hasUsers, true);
  assert.equal(signup.body.data.systemInfo.userCount, 1);
});

test('user creation finishes its audit write before replying', async t => {
  const { getPersistence } = await importBuilt('persistence/index.js');
  const repository = getPersistence().repositories.security.audit;
  const insert = repository.insert.bind(repository);
  const json = app.response.json;
  const order = [];

  // SQLite can write synchronously. Model a pending PostgreSQL insert and
  // observe when Express sends the reply, independent of network timing.
  t.mock.method(repository, 'insert', async event => {
    if (event.action !== 'admin.user.create') return insert(event);
    await new Promise(resolve => setImmediate(resolve));
    await insert(event);
    order.push('audit');
  });
  t.mock.method(app.response, 'json', function (body) {
    order.push('reply');
    return json.call(this, body);
  });

  const session = await directCookieSession(admin);
  const created = await call('POST', '/api/users', {
    cookie: session.cookie,
    origin: OWN_ORIGIN,
    body: {
      username: 'audit_order',
      email: 'audit-order@example.test',
      password: PASSWORD,
      role: 'user',
    },
  });
  assert.equal(created.status, 201, created.text);
  assert.deepEqual(order, ['audit', 'reply']);
});

test('user management is audited, and a new password ends old sessions', async () => {
  const session = await directCookieSession(admin);
  const post = (target, body, method = 'POST') =>
    call(method, target, { cookie: session.cookie, origin: OWN_ORIGIN, body });

  const created = await post('/api/users', {
    username: 'managed_user',
    email: 'managed@example.test',
    password: PASSWORD,
    role: 'user',
  });
  assert.equal(created.status, 201, created.text);
  const managed = created.body.data;

  const theirs = await directCookieSession(managed);
  const theirSecond = await directCookieSession(managed);
  assert.equal(
    (await call('GET', '/api/auth/session', { cookie: theirs.cookie })).status,
    200
  );

  // A change that is not the password leaves their sessions alone.
  const renamed = await post(
    `/api/users/${managed.id}`,
    { email: 'managed-renamed@example.test' },
    'PATCH'
  );
  assert.equal(renamed.status, 200, renamed.text);
  assert.equal(sessionRow(theirs.sessionId).revoked_at, null);

  const NEW_PASSWORD = 'Hardening-Replaced-Password-2!';
  const changed = await post(
    `/api/users/${managed.id}`,
    { password: NEW_PASSWORD, role: 'admin' },
    'PATCH'
  );
  assert.equal(changed.status, 200, changed.text);
  for (const stale of [theirs, theirSecond]) {
    assert.notEqual(sessionRow(stale.sessionId).revoked_at, null);
    const response = await call('GET', '/api/auth/session', {
      cookie: stale.cookie,
    });
    assert.equal(response.status, 401);
    assert.equal(response.body.code, 'SESSION_ENDED');
  }
  assert.equal(sessionRow(session.sessionId).revoked_at, null);
  assert.equal(
    await userModel.verifyPasswordForUserId(managed.id, PASSWORD),
    false
  );
  assert.equal(
    await userModel.verifyPasswordForUserId(managed.id, NEW_PASSWORD),
    true
  );

  // An administrator changing their own password keeps the session they are
  // using and loses every other one.
  const elsewhere = await directCookieSession(admin);
  const own = await post(
    `/api/users/${admin.id}`,
    { password: PASSWORD },
    'PATCH'
  );
  assert.equal(own.status, 200, own.text);
  assert.equal(sessionRow(session.sessionId).revoked_at, null);
  assert.notEqual(sessionRow(elsewhere.sessionId).revoked_at, null);

  const removed = await post(`/api/users/${managed.id}`, undefined, 'DELETE');
  assert.equal(removed.status, 200, removed.text);

  const createdEvents = await auditActions('admin.user.create', admin.id);
  assert.ok(createdEvents.some(event => event.target_id === managed.id));
  const updates = (await auditActions('admin.user.update', admin.id)).filter(
    event => event.target_id === managed.id
  );
  assert.equal(updates.length, 2);
  const details = updates.map(event => JSON.parse(event.details ?? '{}'));
  const passwordChange = details.find(entry =>
    entry.changed?.includes('password')
  );
  assert.ok(passwordChange);
  assert.deepEqual([...passwordChange.changed].sort(), ['password', 'role']);
  assert.equal(passwordChange.previousRole, 'user');
  assert.equal(passwordChange.role, 'admin');
  assert.equal(passwordChange.sessionsRevoked, 2);
  assert.doesNotMatch(
    JSON.stringify(details),
    /Hardening-/,
    'the audit trail never holds a password'
  );
  const deletions = await auditActions('admin.user.delete', admin.id);
  assert.ok(deletions.some(event => event.target_id === managed.id));
});

test('an avatar must be an embedded image', async () => {
  const png = `data:image/png;base64,${Buffer.from('not-really-a-png').toString('base64')}`;
  assert.deepEqual(avatars.readAvatarInput(undefined), {
    ok: true,
    avatar: undefined,
  });
  assert.deepEqual(avatars.readAvatarInput(null), { ok: true, avatar: null });
  assert.deepEqual(avatars.readAvatarInput(''), { ok: true, avatar: null });
  assert.deepEqual(avatars.readAvatarInput(png), { ok: true, avatar: png });
  for (const bad of [
    'https://tracker.example.test/pixel.png',
    '//tracker.example.test/pixel.png',
    'javascript:alert(1)',
    'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
    'data:text/html;base64,PGI+eDwvYj4=',
    'data:image/png;base64,****',
    `data:image/png;base64,${'A'.repeat(3_000_001)}`,
    42,
    { url: png },
  ]) {
    assert.equal(
      avatars.readAvatarInput(bad).ok,
      false,
      String(bad).slice(0, 40)
    );
  }
  // An unchanged value from a form is not a new submission.
  assert.deepEqual(
    avatars.readAvatarInput(
      'https://avatars.example.test/u/1',
      'https://avatars.example.test/u/1'
    ),
    { ok: true, avatar: undefined }
  );

  const session = await directCookieSession(admin);
  const refused = await call('PATCH', '/api/users/me/avatar', {
    cookie: session.cookie,
    origin: OWN_ORIGIN,
    body: { avatar: 'https://tracker.example.test/pixel.png' },
  });
  assert.equal(refused.status, 400, refused.text);
  assert.equal((await userModel.getUserById(admin.id)).avatar, null);
  const accepted = await call('PATCH', '/api/users/me/avatar', {
    cookie: session.cookie,
    origin: OWN_ORIGIN,
    body: { avatar: png },
  });
  assert.equal(accepted.status, 200, accepted.text);
  assert.equal((await userModel.getUserById(admin.id)).avatar, png);

  // A remote address stored by an earlier release is never handed to a
  // client: no browser is made to fetch it.
  const stored = db().prepare('SELECT avatar FROM users WHERE id = ?');
  const store = db().prepare('UPDATE users SET avatar = ? WHERE id = ?');
  for (const legacy of [
    'https://tracker.example.test/pixel.png',
    '//tracker.example.test/pixel.png',
    'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
    'data:text/html;base64,PGI+eDwvYj4=',
    'javascript:alert(1)',
  ]) {
    store.run(legacy, admin.id);
    assert.equal(stored.get(admin.id).avatar, legacy);
    assert.equal((await userModel.getUserById(admin.id)).avatar, null, legacy);
    const profile = await call('GET', '/api/auth/session', {
      cookie: session.cookie,
    });
    assert.equal(profile.status, 200, profile.text);
    assert.equal(profile.body.data.user.avatar, null, legacy);
    assert.equal(profile.text.includes('tracker.example.test'), false);
  }
  store.run(png, admin.id);
  assert.equal((await userModel.getUserById(admin.id)).avatar, png);
});

/* -------------------------------------------------------------------- misc */

test('the session inventory says which sessions are over, and why', async () => {
  const session = await directCookieSession(admin);
  const idle = await directCookieSession(admin);
  setSession(idle.sessionId, { last_seen_at: Date.now() - 4 * 86_400_000 });
  const response = await call('GET', '/api/auth/sessions', {
    cookie: session.cookie,
  });
  assert.equal(response.status, 200);
  const byId = new Map(response.body.data.map(row => [row.id, row]));
  assert.equal(byId.get(session.sessionId).endedReason, null);
  assert.equal(byId.get(session.sessionId).current, true);
  assert.equal(byId.get(idle.sessionId).endedReason, 'idle');
  assert.ok(
    response.body.data.some(row => row.endedReason === 'revoked'),
    'revoked sessions are listed as revoked'
  );
  assert.doesNotMatch(response.text, /binding_key|"x":/);
});

test('a WebSocket page must come from this host unless an origin is named', () => {
  const none = [undefined, undefined];
  const allowed = websocket.isAllowedWebSocketOrigin;
  assert.equal(allowed(undefined, none, 'chat.example.test'), true);
  assert.equal(
    allowed('https://chat.example.test', none, 'chat.example.test'),
    true
  );
  assert.equal(
    allowed('https://evil.example.test', none, 'chat.example.test'),
    false,
    'nothing configured means this host only, not everyone'
  );
  assert.equal(allowed('https://evil.example.test', none, undefined), false);
  assert.equal(allowed('null', none, 'chat.example.test'), false);
  assert.equal(allowed('file://', none, ''), false);
  assert.equal(
    allowed('https://chat.example.test.evil.test', none, 'chat.example.test'),
    false
  );
  assert.equal(
    allowed(
      'https://named.example.test',
      ['https://named.example.test'],
      'chat.example.test'
    ),
    true
  );

  // A server reached over HTTPS does not take the plain-HTTP page of its own
  // host: anyone on the network path can write that page.
  assert.equal(
    allowed('http://chat.example.test', none, 'chat.example.test', true),
    false
  );
  assert.equal(
    allowed('https://chat.example.test', none, 'chat.example.test', true),
    true
  );
  assert.equal(
    allowed('http://chat.example.test', none, 'chat.example.test', false),
    true,
    'a plain-HTTP deployment still serves its own page'
  );
  assert.equal(
    allowed(
      'http://named.example.test',
      ['http://named.example.test'],
      'chat.example.test',
      true
    ),
    true,
    'an origin the operator named is taken exactly as named'
  );

  // How an upgrade request shows it came over HTTPS: the socket itself, or
  // the scheme a proxy announced, trusted or not.
  const upgrade = (headers, encrypted = false) => ({
    headers,
    socket: { encrypted },
  });
  assert.equal(websocket.isHttpsUpgrade(upgrade({})), false);
  assert.equal(websocket.isHttpsUpgrade(upgrade({}, true)), true);
  for (const announced of ['https', 'HTTPS', 'wss', 'https, http']) {
    assert.equal(
      websocket.isHttpsUpgrade(upgrade({ 'x-forwarded-proto': announced })),
      true,
      announced
    );
  }
  assert.equal(
    websocket.isHttpsUpgrade(upgrade({ 'x-forwarded-proto': 'http' })),
    false
  );
});

test('switching bearer sessions off leaves the cookie as the only way in', () => {
  const script = `
    import { pathToFileURL } from 'node:url';
    import path from 'node:path';
    const load = file => import(pathToFileURL(path.resolve('backend/dist', file)).href);
    const coordination = await load('platform/coordination/service.js');
    await coordination.initializeCoordinator();
    const { authService } = await load('services/authService.js');
    const { authenticate } = await load('middleware/auth.js');
    const sessions = await load('services/authSessionService.js');
    const db = await load('db.js');
    const result = await authService.signup('bearer_off', ${JSON.stringify(PASSWORD)}, 'off@example.test', { kind: 'signup' });
    const run = headers => new Promise(resolve => {
      const req = { method: 'GET', headers, originalUrl: '/api/chat/sessions', baseUrl: '', path: '/api/chat/sessions', protocol: 'http', secure: false };
      const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, set() { return this; }, clearCookie() { return this; }, json(body) { resolve({ status: this.statusCode, code: body.code }); } };
      authenticate(req, res, () => resolve({ status: 200 }));
    });
    const sid = JSON.parse(Buffer.from(result.token.split('.')[1], 'base64url')).sid;
    const session = await sessions.getValidSession(sid);
    const cookie = authService.generateCookieToken(result.user, session).token;
    const key = await (await load('services/apiTokenService.js')).createApiToken(result.user.id, { name: 'k', scopes: ['chat'] });
    const out = {
      enabled: sessions.bearerSessionsEnabled(),
      bearer: await run({ authorization: 'Bearer ' + result.token, host: 'h' }),
      cookie: await run({ cookie: 'libre_session=' + cookie, host: 'h' }),
      apiKey: await run({ authorization: 'Bearer ' + key.token, host: 'h' }),
    };
    await coordination.closeCoordinator();
    db.closeDatabase();
    console.log('RESULT ' + JSON.stringify(out));
  `;
  const childDir = fs.mkdtempSync(path.join(os.tmpdir(), 'libre-bearer-off-'));
  try {
    const child = spawnSync(
      process.execPath,
      ['--input-type=module', '--eval', script],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
        env: {
          ...process.env,
          DATA_DIR: childDir,
          SESSION_BEARER_MODE: 'off',
        },
      }
    );
    assert.equal(child.status, 0, child.stderr);
    const line = child.stdout
      .split('\n')
      .find(value => value.startsWith('RESULT '));
    assert.ok(line, child.stdout);
    const out = JSON.parse(line.slice('RESULT '.length));
    assert.equal(out.enabled, false);
    assert.deepEqual(out.bearer, { status: 401, code: 'BEARER_DISABLED' });
    assert.equal(out.cookie.status, 200);
    assert.equal(out.apiKey.status, 200, 'API keys are unaffected');
  } finally {
    fs.rmSync(childDir, { recursive: true, force: true });
  }

  // An unreadable setting stops the process instead of choosing for it.
  const broken = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `await import(${JSON.stringify(
        pathToFileURL(
          path.resolve('backend/dist/services/authSessionService.js')
        ).href
      )});`,
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, SESSION_IDLE_TIMEOUT: 'forever' },
    }
  );
  assert.notEqual(broken.status, 0);
  assert.match(broken.stderr, /SESSION_IDLE_TIMEOUT/);
});

test('an unreadable MFA policy is an error, never "optional"', async () => {
  assert.equal(await mfa.getMfaRequiredMode(), 'optional');
  db()
    .prepare(
      `INSERT INTO system_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    )
    .run('mfa_required_mode', 'required', Date.now());
  assert.equal(await mfa.getMfaRequiredMode(), 'required');

  // Storage fails. This runs last: it breaks the settings table on purpose.
  db().exec('ALTER TABLE system_settings RENAME TO system_settings_broken');
  try {
    await assert.rejects(mfa.getMfaRequiredMode());
    await assert.rejects(mfa.loginRequirement(admin.id));
    // The identity confirmation policy, read through the same table, falls
    // back to its strict default rather than to "off".
    assert.equal(
      (await identity.getIdentityConfirmationPolicy()).mode,
      'required'
    );
  } finally {
    db().exec('ALTER TABLE system_settings_broken RENAME TO system_settings');
  }
});

test('sign-in attempts are limited per account, whatever address they come from', async () => {
  await userModel.createUser({
    username: 'limited_account',
    email: 'limited@example.test',
    password: PASSWORD,
    role: 'user',
  });
  const attempt = (username, password) =>
    call('POST', '/api/auth/login', { body: { username, password } });

  // Every attempt comes from its own address, so the per-address budget never
  // applies. Twenty are answered on their merits; after that the account
  // itself is closed to password sign-in for the rest of the window.
  for (const username of ['limited_account', 'no_such_account']) {
    for (let index = 0; index < 20; index += 1) {
      const wrong = await attempt(username, `wrong-${index}`);
      assert.equal(wrong.status, 401, `${username} attempt ${index + 1}`);
    }
    for (const spelled of [username, username.toUpperCase(), ` ${username} `]) {
      const limited = await attempt(spelled, 'wrong-again');
      assert.equal(limited.status, 429, `${spelled} after the budget`);
      assert.ok(limited.headers['retry-after'], 'says when to come back');
    }
  }
  // The right password does not get through a closed account either, or the
  // limit would tell a guesser when they have it.
  assert.equal((await attempt('limited_account', PASSWORD)).status, 429);

  // Another account is not affected.
  const other = await attempt('hardening_admin', 'not-the-password');
  assert.equal(other.status, 401);
  // A request that names no account is answered as before, uncounted.
  assert.equal((await attempt('', 'x')).status, 400);
});
