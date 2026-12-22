import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const { createApplicationCors, createCorsMiddleware } = await import(
  pathToFileURL(path.resolve('backend/dist/middleware/cors.js')).href
);
const requestOrigin = await import(
  pathToFileURL(path.resolve('backend/dist/utils/requestOrigin.js')).href
);
const { createCorsOriginPolicy } = await import(
  pathToFileURL(path.resolve('backend/dist/utils/corsOriginPolicy.js')).href
);
const { default: express } = await import('express');

const ALLOWED = 'http://allowed.example.test';

const startApp = async ({
  allowedOrigins = [ALLOWED],
  allowNetworkOrigins = false,
} = {}) => {
  const app = express();
  app.use(
    createCorsMiddleware({
      isOriginAllowed: createCorsOriginPolicy({
        allowedOrigins,
        allowNetworkOrigins,
      }),
      rejection: () => new Error('Not allowed by CORS'),
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
      allowedHeaders: ['Content-Type', 'Authorization'],
      credentialedOrigins: () => allowedOrigins,
    })
  );
  app.get('/ping', (_req, res) => {
    res.vary('Accept-Encoding');
    res.json({ ok: true });
  });
  app.use((error, _req, res, _next) => {
    res.status(500).json({ error: error.message });
  });
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise(resolve => server.close(resolve)) };
};

test('an allowed origin is echoed with credentials and Vary', async () => {
  const { base, close } = await startApp();
  try {
    const response = await fetch(`${base}/ping`, {
      headers: { Origin: ALLOWED },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), ALLOWED);
    assert.equal(
      response.headers.get('access-control-allow-credentials'),
      'true'
    );
    assert.equal(response.headers.get('vary'), 'Origin, Accept-Encoding');
    assert.deepEqual(await response.json(), { ok: true });
  } finally {
    await close();
  }
});

test('a preflight is answered with 204 and the configured methods and headers', async () => {
  const { base, close } = await startApp();
  try {
    const response = await fetch(`${base}/ping`, {
      method: 'OPTIONS',
      headers: {
        Origin: ALLOWED,
        'Access-Control-Request-Method': 'PUT',
        'Access-Control-Request-Headers': 'authorization,x-custom',
      },
    });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('access-control-allow-origin'), ALLOWED);
    assert.equal(
      response.headers.get('access-control-allow-methods'),
      'GET,POST,PUT,PATCH,DELETE'
    );
    assert.equal(
      response.headers.get('access-control-allow-headers'),
      'Content-Type,Authorization'
    );
    assert.equal(response.headers.get('content-length'), '0');
    assert.equal(await response.text(), '');
  } finally {
    await close();
  }
});

test('a request without an Origin gets no allow-origin header but still Vary', async () => {
  const { base, close } = await startApp();
  try {
    const response = await fetch(`${base}/ping`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    assert.equal(
      response.headers.get('access-control-allow-credentials'),
      null
    );
    assert.equal(response.headers.get('vary'), 'Origin, Accept-Encoding');
  } finally {
    await close();
  }
});

test('a wildcard or opaque origin can never authorize credentials, even on preflight', async () => {
  const { base, close } = await startApp({
    allowedOrigins: ['*', 'null', ALLOWED],
    allowNetworkOrigins: true,
  });
  try {
    for (const method of ['GET', 'OPTIONS']) {
      for (const origin of [
        ALLOWED,
        'null',
        'https://reader.example.test',
        'http://192.168.1.2:8080',
      ]) {
        const response = await fetch(`${base}/ping`, {
          method,
          headers: { Origin: origin, 'Access-Control-Request-Method': 'GET' },
        });
        assert.equal(response.status, method === 'OPTIONS' ? 204 : 200);
        assert.equal(
          response.headers.get('access-control-allow-origin'),
          origin === 'null' ? '*' : origin
        );
        assert.equal(
          response.headers.get('access-control-allow-credentials'),
          origin === ALLOWED ? 'true' : null,
          `${method} ${origin}`
        );
        await response.arrayBuffer();
      }
    }
  } finally {
    await close();
  }
});

test('an explicit opaque read grant does not admit any other origin', async () => {
  const { base, close } = await startApp({ allowedOrigins: ['null'] });
  try {
    for (const method of ['GET', 'OPTIONS']) {
      const read = await fetch(`${base}/ping`, {
        method,
        headers: { Origin: 'null' },
      });
      assert.equal(read.status, method === 'OPTIONS' ? 204 : 200);
      assert.equal(read.headers.get('access-control-allow-origin'), '*');
      assert.equal(read.headers.get('access-control-allow-credentials'), null);
      assert.match(read.headers.get('vary'), /\bOrigin\b/);
      await read.arrayBuffer();
      const denied = await fetch(`${base}/ping`, {
        method,
        headers: { Origin: ALLOWED },
      });
      assert.equal(denied.status, 500); // Test app's rejection handler.
      assert.equal(denied.headers.get('access-control-allow-origin'), null);
      assert.equal(
        denied.headers.get('access-control-allow-credentials'),
        null
      );
      await denied.arrayBuffer();
    }
  } finally {
    await close();
  }
});

test('a read-only response clears an earlier credential header', () => {
  const middleware = createCorsMiddleware({
    isOriginAllowed: createCorsOriginPolicy({
      allowedOrigins: ['*'],
      allowNetworkOrigins: false,
    }),
  });
  for (const origin of ['null', ALLOWED]) {
    const req = { method: 'GET', headers: { origin } };
    const res = new http.ServerResponse(req);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    middleware(req, res, assert.ifError);
    assert.equal(res.getHeader('Access-Control-Allow-Credentials'), undefined);
    assert.equal(
      res.getHeader('Access-Control-Allow-Origin'),
      origin === 'null' ? '*' : origin
    );
  }
});

test('a rejected origin reaches the error handler', async () => {
  const { base, close } = await startApp();
  try {
    const response = await fetch(`${base}/ping`, {
      headers: { Origin: 'http://evil.example.test' },
    });
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: 'Not allowed by CORS' });
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  } finally {
    await close();
  }
});

test('Docker and development origins require exact localhost or an allowed literal IPv4 address', () => {
  const policy = createCorsOriginPolicy({
    allowedOrigins: [ALLOWED],
    allowNetworkOrigins: true,
  });
  for (const origin of [
    'http://localhost:8080',
    'https://localhost',
    'http://127.0.0.1',
    'http://127.255.255.255:3001',
    'http://10.0.0.1',
    'https://10.255.255.255',
    'http://172.16.0.1',
    'http://172.31.255.255',
    'http://192.168.0.1',
    'http://192.168.255.255',
    'http://100.64.0.1',
    'http://100.127.255.255',
  ]) {
    assert.equal(policy(origin), true, origin);
  }
  for (const origin of [
    'https://localhost.attacker.example',
    'https://localhostevil.example',
    'https://127.attacker.example',
    'https://127.0.0.1.attacker.example',
    'https://10.attacker.example',
    'https://172.16.attacker.example',
    'https://192.168.attacker.example',
    'https://100.64.attacker.example',
    'http://localhost.',
    'http://sub.localhost',
    'http://126.255.255.255',
    'http://128.0.0.1',
    'http://172.15.255.255',
    'http://172.32.0.1',
    'http://192.169.0.1',
    'http://100.63.255.255',
    'http://100.128.0.1',
    'http://169.254.1.1',
    'http://[::1]',
    'http://[fd00::1]',
    'http://[::ffff:7f00:1]',
    'ftp://127.0.0.1',
    'chrome-extension://localhost',
  ]) {
    assert.equal(policy(origin), false, origin);
  }
});

test('native production keeps explicit origins and wildcard opt-in, including explicit IPv6 and opaque origins', () => {
  const policy = createCorsOriginPolicy({
    allowedOrigins: [
      ALLOWED,
      'http://[::1]:3001',
      'chrome-extension://abcdefghijklmnop',
      'null',
    ],
    allowNetworkOrigins: false,
  });
  assert.equal(policy(undefined), true);
  assert.equal(policy(ALLOWED), true);
  assert.equal(policy('http://[::1]:3001'), true);
  assert.equal(policy('chrome-extension://abcdefghijklmnop'), true);
  assert.equal(policy('null'), true);
  assert.equal(policy('http://127.0.0.1:3001'), false);
  assert.equal(policy('http://localhost:3001'), false);
  assert.equal(policy('http://192.168.1.2:8080'), false);
  assert.equal(policy('http://[::1]:3002'), false);
  assert.equal(policy('https://unlisted.example'), false);
  const wildcard = createCorsOriginPolicy({
    allowedOrigins: ['*'],
    allowNetworkOrigins: false,
  });
  assert.equal(wildcard('https://unlisted.example'), true);
  assert.equal(wildcard('http://[::1]:3001'), true);
  assert.equal(wildcard('chrome-extension://abcdefghijklmnop'), true);
  assert.equal(wildcard('null'), true);
  assert.equal(
    createCorsOriginPolicy({
      allowedOrigins: [ALLOWED],
      allowNetworkOrigins: true,
    })('null'),
    false
  );
});

test('malformed and ambiguous Origin values cannot become trusted through parsing or a wildcard', () => {
  const invalidOrigins = [
    '',
    null,
    42,
    {},
    [ALLOWED],
    [ALLOWED, 'https://evil.example'],
    `${ALLOWED}, https://evil.example`,
    `${ALLOWED} https://evil.example`,
    'http://localhost/path',
    'http://localhost/',
    'http://localhost?query=value',
    'http://localhost#fragment',
    'http://localhost@evil.example',
    'http://user:password@localhost',
    'http://localhost:65536',
    'http://127.1',
    'http://2130706433',
    'http://0x7f000001',
    'http://0177.0.0.1',
    'http://192.168.999.1',
    'https://LOCALHOST',
    'http://localhost:80',
    ' http://localhost',
    'http://localhost\t',
    'http://local\nhost',
    'http://localhost\\evil',
    'file:///',
    'data:text/plain,fixture',
    'chrome-extension://abcdefghijklmnop/page.html',
  ];
  for (const allowedOrigins of [
    [ALLOWED],
    ['*'],
    invalidOrigins.filter(value => typeof value === 'string'),
  ]) {
    const policy = createCorsOriginPolicy({
      allowedOrigins,
      allowNetworkOrigins: true,
    });
    for (const origin of invalidOrigins) {
      assert.equal(policy(origin), false, JSON.stringify(origin));
    }
  }
});

test('actual Docker policy rejects hostname lookalikes without reflecting credentialed CORS headers', async () => {
  const { base, close } = await startApp({ allowNetworkOrigins: true });
  try {
    for (const origin of [
      'https://localhost.attacker.example',
      'https://127.attacker.example',
      'https://10.attacker.example',
      `${ALLOWED}, https://evil.example`,
    ]) {
      for (const method of ['GET', 'OPTIONS']) {
        const response = await fetch(`${base}/ping`, {
          method,
          headers: {
            Origin: origin,
            'Access-Control-Request-Method': 'POST',
          },
        });
        assert.equal(response.status, 500, `${method} ${origin}`);
        assert.equal(response.headers.get('access-control-allow-origin'), null);
        assert.equal(
          response.headers.get('access-control-allow-credentials'),
          null
        );
        await response.arrayBuffer();
      }
    }
    const response = await fetch(`${base}/ping`, {
      headers: { Origin: 'http://192.168.1.2:8080' },
    });
    assert.equal(response.status, 200);
    assert.equal(
      response.headers.get('access-control-allow-origin'),
      'http://192.168.1.2:8080'
    );
    assert.equal(
      response.headers.get('access-control-allow-credentials'),
      null,
      'the LAN read policy alone cannot grant credentials'
    );
    await response.arrayBuffer();
  } finally {
    await close();
  }
});

test('duplicate Origin headers are rejected rather than selecting an allowed entry', async () => {
  const { base, close } = await startApp({ allowNetworkOrigins: true });
  try {
    const response = await new Promise((resolve, reject) => {
      const request = http.get(
        `${base}/ping`,
        { headers: { Origin: [ALLOWED, 'https://evil.example'] } },
        result => {
          result.resume();
          result.on('end', () => resolve(result));
        }
      );
      request.on('error', reject);
    });
    assert.equal(response.statusCode, 500);
    assert.equal(response.headers['access-control-allow-origin'], undefined);
    assert.equal(
      response.headers['access-control-allow-credentials'],
      undefined
    );
  } finally {
    await close();
  }
});

test('middleware rejects malformed origins before invoking a permissive callback', () => {
  for (const origin of [
    [ALLOWED],
    [ALLOWED, 'https://evil.example'],
    42,
    null,
    `${ALLOWED}/path`,
    `${ALLOWED}, https://elsewhere.example.test`,
    'https://reader.example.test:443',
  ]) {
    let policyCalls = 0;
    let rejection;
    const middleware = createCorsMiddleware({
      isOriginAllowed: () => {
        policyCalls += 1;
        return true;
      },
      credentialedOrigins: () => assert.fail('unexpected credential lookup'),
    });
    middleware(
      { method: 'GET', headers: { origin } },
      {
        setHeader: () => assert.fail('malformed origins must not be reflected'),
      },
      error => {
        rejection = error;
      }
    );
    assert.equal(policyCalls, 0);
    assert.match(rejection.message, /Not allowed by CORS/);
  }
});

test('cookies are offered only to this server and to origins named exactly', async () => {
  const previous = {
    CORS_ORIGIN: process.env.CORS_ORIGIN,
    BASE_URL: process.env.BASE_URL,
    NODE_ENV: process.env.NODE_ENV,
  };
  process.env.CORS_ORIGIN = `${ALLOWED},*`;
  const baseOrigin = 'https://base.example.test';
  process.env.BASE_URL = `${baseOrigin}/app`;
  process.env.NODE_ENV = 'production';
  requestOrigin.resetTrustedOriginsForTests();

  const app = express();
  // The Docker and development configuration: "*" listed and private-network
  // origins accepted. Neither may ever receive the cookie.
  app.use(
    createApplicationCors({
      listedOrigins: [ALLOWED, '*'],
      allowNetworkOrigins: true,
    })
  );
  app.get('/ping', (_req, res) => res.json({ ok: true }));
  app.use((error, _req, res, _next) => {
    res.status(500).json({ error: error.message });
  });
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const own = `http://127.0.0.1:${server.address().port}`;
  const probe = async (origin, init = {}) => {
    const response = await fetch(`${own}/ping`, {
      ...init,
      headers: { ...(origin ? { Origin: origin } : {}), ...init.headers },
    });
    return {
      status: response.status,
      origin: response.headers.get('access-control-allow-origin'),
      credentials: response.headers.get('access-control-allow-credentials'),
      headers: response.headers.get('access-control-allow-headers'),
      exposed: response.headers.get('access-control-expose-headers'),
    };
  };
  try {
    // This server's own origin and an exactly named one may send the cookie.
    for (const trusted of [own, ALLOWED, baseOrigin]) {
      const result = await probe(trusted);
      assert.equal(result.status, 200, trusted);
      assert.equal(result.origin, trusted);
      assert.equal(result.credentials, 'true', trusted);
    }
    // Readable, but never with the cookie: the wildcard, a private-network
    // origin, and another port of this very host.
    for (const readable of [
      'https://anywhere.example.test',
      'https://base.example.test:8443',
      'http://192.168.1.20:3000',
      'http://localhost:5173',
      `http://127.0.0.1:${server.address().port + 1}`,
    ]) {
      const result = await probe(readable);
      assert.equal(result.status, 200, readable);
      assert.equal(result.origin, readable);
      assert.equal(result.credentials, null, readable);
    }
    for (const origin of ['null', undefined]) {
      const result = await probe(origin);
      assert.equal(result.credentials, null);
      assert.equal(result.origin, origin === 'null' ? '*' : null);
    }

    // This server does not trust its proxy, so it sees plain HTTP. When the
    // proxy announces that the browser used HTTPS, the plain-HTTP page of
    // this host is no longer this server's origin and gets no cookie.
    const downgraded = await probe(own, {
      headers: { 'X-Forwarded-Proto': 'https' },
    });
    assert.equal(downgraded.status, 200);
    assert.equal(downgraded.credentials, null);
    const secure = await probe(own.replace('http://', 'https://'), {
      headers: { 'X-Forwarded-Proto': 'https' },
    });
    assert.equal(secure.status, 200);
    assert.equal(secure.credentials, 'true');

    // A page on another origin can read the mark that tells this server's
    // own answers from those of a proxy in front of it, and nothing else.
    for (const reader of [own, ALLOWED, 'https://anywhere.example.test']) {
      assert.equal((await probe(reader)).exposed, 'X-Libre-Auth', reader);
    }
    assert.equal(
      (await probe(undefined)).exposed,
      null,
      'a request without an Origin is not a cross-origin read'
    );

    const preflight = await probe(own, {
      method: 'OPTIONS',
      headers: {
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'x-libre-client',
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.credentials, 'true');
    assert.match(preflight.headers, /X-Libre-Client/);
    assert.equal(preflight.exposed, null);
  } finally {
    await new Promise(resolve => server.close(resolve));
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    requestOrigin.resetTrustedOriginsForTests();
  }
});

test('strict production grants only named, base and addressed origins', async t => {
  const previous = {
    CORS_ORIGIN: process.env.CORS_ORIGIN,
    BASE_URL: process.env.BASE_URL,
    NODE_ENV: process.env.NODE_ENV,
  };
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    requestOrigin.resetTrustedOriginsForTests();
  });
  process.env.NODE_ENV = 'production';
  process.env.CORS_ORIGIN = ALLOWED;
  process.env.BASE_URL = 'https://base.example.test/app';
  requestOrigin.resetTrustedOriginsForTests();

  const app = express();
  app.use(
    createApplicationCors({
      listedOrigins: [ALLOWED],
      allowNetworkOrigins: false,
    })
  );
  app.get('/ping', (_req, res) => res.end());
  app.use((err, _req, res, _next) => res.status(err.status).end());
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const own = `http://127.0.0.1:${server.address().port}`;
  for (const method of ['GET', 'OPTIONS']) {
    for (const [origin, allowed] of [
      [own, true],
      [ALLOWED, true],
      ['https://base.example.test', true],
      ['https://base.example.test:8443', false],
      ['https://forwarded.example.test', false],
      ['http://192.168.1.2:8080', false],
      ['null', false],
    ]) {
      const response = await fetch(`${own}/ping`, {
        method,
        headers: {
          Origin: origin,
          'X-Forwarded-Host': 'forwarded.example.test',
        },
      });
      assert.equal(
        response.status,
        allowed ? (method === 'GET' ? 200 : 204) : 403,
        origin
      );
      assert.equal(
        response.headers.get('access-control-allow-origin'),
        allowed ? origin : null
      );
      assert.equal(
        response.headers.get('access-control-allow-credentials'),
        allowed ? 'true' : null
      );
      await response.arrayBuffer();
    }
  }
});

test('production names no foreign origin unless CORS_ORIGIN does', () => {
  const source = fs.readFileSync(path.resolve('backend/src/index.ts'), 'utf8');
  const start = source.indexOf('const corsOrigins =');
  const block = source.slice(start, source.indexOf(');', start));
  assert.match(block, /isProduction\s*\?\s*\[\]/);
  assert.equal(
    requestOrigin.namedTrustedOrigins({ NODE_ENV: 'production' }).size,
    0
  );
  assert.deepEqual(
    [...requestOrigin.namedTrustedOrigins({ NODE_ENV: 'development' })].sort(),
    ['http://127.0.0.1:5173', 'http://localhost:5173']
  );
});

test('the application answers a refused origin with 403, not a server error', async () => {
  const { errorHandler } = await import(
    pathToFileURL(path.resolve('backend/dist/middleware/index.js')).href
  );
  const app = express();
  app.use(
    createApplicationCors({ listedOrigins: [], allowNetworkOrigins: false })
  );
  app.get('/ping', (_req, res) => res.json({ ok: true }));
  app.use(errorHandler);
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const method of ['GET', 'POST', 'OPTIONS']) {
      const response = await fetch(`${base}/ping`, {
        method,
        headers: { Origin: 'https://evil.example.test' },
      });
      assert.equal(response.status, 403, method);
      assert.deepEqual(await response.json(), {
        success: false,
        code: 'ORIGIN_NOT_ALLOWED',
        error: 'Not allowed by CORS',
      });
      assert.equal(response.headers.get('access-control-allow-origin'), null);
    }
    assert.equal((await fetch(`${base}/ping`)).status, 200);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
