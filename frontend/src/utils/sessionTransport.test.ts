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

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LEGACY_TOKEN_KEY,
  SERVER_MARK_HEADER,
  SessionTransport,
  resolveCookieCapability,
  type SessionDescription,
  type SessionKeyHolder,
  type SessionMessage,
} from './sessionTransport';

type Call = { url: string; init: RequestInit };
type Responder = (call: Call) => Response | Promise<Response>;

const API = 'https://chat.example.test/api';

const json = (body: unknown, status = 200, marked = true): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      ...(marked ? { [SERVER_MARK_HEADER]: '1' } : {}),
    },
  });

const refusal = (code: string | undefined, marked = true): Response =>
  json({ success: false, ...(code ? { code } : {}) }, 401, marked);

const description = (
  overrides: Partial<SessionDescription> = {}
): SessionDescription => ({
  transport: 'cookie',
  expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
  idleTimeoutSeconds: 259_200,
  credentialExpiresAt: null,
  bound: false,
  binding: 'preferred',
  ...overrides,
});

const memoryStorage = (initial: Record<string, string> = {}) => {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
};

const memoryKeys = (): SessionKeyHolder & { pair: CryptoKeyPair | null } => {
  const holder = {
    pair: null as CryptoKeyPair | null,
    load: async () => holder.pair,
    save: async (pair: CryptoKeyPair) => {
      holder.pair = pair;
    },
    clear: async () => {
      holder.pair = null;
    },
  };
  return holder;
};

const harness = (
  respond: Responder,
  options: {
    storage?: ReturnType<typeof memoryStorage>;
    cookieCapable?: boolean;
    keys?: SessionKeyHolder | null;
  } = {}
) => {
  const calls: Call[] = [];
  const pauses: number[] = [];
  const storage = options.storage ?? memoryStorage();
  const transport = new SessionTransport(
    {
      apiBaseUrl: API,
      cookieCapable: options.cookieCapable ?? true,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const call = { url: String(input), init: init ?? {} };
        calls.push(call);
        return respond(call);
      }) as typeof fetch,
      storage,
      now: () => Date.now(),
      sleep: async milliseconds => {
        pauses.push(milliseconds);
      },
    },
    options.keys === undefined ? memoryKeys() : options.keys
  );
  return { transport, calls, pauses, storage };
};

const headersOfCall = (call: Call): Record<string, string> =>
  call.init.headers as Record<string, string>;

const pathOf = (call: Call): string => call.url.slice(API.length);

test('the cookie is used only by a page served from the origin of the API', () => {
  const page = {
    protocol: 'https:',
    origin: 'https://chat.example.test',
  };
  assert.equal(resolveCookieCapability(page, '/api'), true);
  assert.equal(resolveCookieCapability(page, API), true);
  assert.equal(
    resolveCookieCapability(page, 'https://api.example.test/api'),
    false
  );
  assert.equal(
    resolveCookieCapability(page, 'https://chat.example.test:8443/api'),
    false
  );
  assert.equal(
    resolveCookieCapability(page, 'http://chat.example.test/api'),
    false
  );
  // The desktop shell loads the interface from file://.
  assert.equal(
    resolveCookieCapability(
      { protocol: 'file:', origin: 'null' },
      'http://localhost:3001/api'
    ),
    false
  );
});

test('a web page asks for a cookie and holds no credential of its own', () => {
  const { transport, storage } = harness(() => json({}));
  assert.deepEqual(transport.requestHeaders(), { 'X-Libre-Client': 'web' });
  transport.acceptSignIn({ session: description() });
  assert.equal(transport.isSignedIn(), true);
  assert.equal(transport.holdsToken(), false);
  assert.equal(storage.values.has(LEGACY_TOKEN_KEY), false);
  assert.deepEqual(transport.requestHeaders(), { 'X-Libre-Client': 'web' });
});

test('a page on another origin keeps a token and never asks for a cookie', () => {
  const { transport, storage } = harness(() => json({}), {
    cookieCapable: false,
  });
  assert.deepEqual(transport.requestHeaders(), {});
  transport.acceptSignIn({ token: 'session-token' });
  assert.equal(storage.values.get(LEGACY_TOKEN_KEY), 'session-token');
  assert.deepEqual(transport.requestHeaders(), {
    Authorization: 'Bearer session-token',
  });
});

test('the copy of the token an earlier release kept in the persisted store is removed', () => {
  const storage = memoryStorage({
    'auth-store': JSON.stringify({
      state: { user: { id: 'u1' }, token: 'old-token', isAuthenticated: true },
      version: 0,
    }),
  });
  harness(() => json({}), { storage });
  const persisted = JSON.parse(storage.values.get('auth-store')!);
  assert.equal('token' in persisted.state, false);
  assert.equal(persisted.state.isAuthenticated, true);
});

test('a cookie sign-in removes a token left behind by an earlier release', () => {
  const storage = memoryStorage({ [LEGACY_TOKEN_KEY]: 'old-token' });
  const { transport } = harness(() => json({}), { storage });
  assert.equal(transport.holdsToken(), true);
  transport.acceptSignIn({ session: description() });
  assert.equal(transport.holdsToken(), false);
  assert.equal(storage.values.has(LEGACY_TOKEN_KEY), false);
});

test('a stored token is traded for the cookie and deleted only once the server confirms', async () => {
  const storage = memoryStorage({ [LEGACY_TOKEN_KEY]: 'old-token' });
  const { transport, calls } = harness(
    () => json({ success: true, data: { session: description() } }),
    { storage }
  );
  assert.equal(await transport.adopt(), 'adopted');
  assert.equal(pathOf(calls[0]), '/auth/session/adopt');
  assert.equal(headersOfCall(calls[0]).Authorization, 'Bearer old-token');
  assert.equal(headersOfCall(calls[0])['X-Libre-Client'], 'web');
  assert.equal(storage.values.has(LEGACY_TOKEN_KEY), false);
  assert.equal(transport.holdsToken(), false);
  assert.equal(transport.session()?.transport, 'cookie');
});

test('an instance that cannot trade the token yet leaves it in place', async () => {
  for (const respond of [
    () => new Response('Not found', { status: 404 }),
    () => new Response('Bad gateway', { status: 502 }),
    () => refusal(undefined, false),
    () => {
      throw new TypeError('network down');
    },
  ] as Responder[]) {
    const storage = memoryStorage({ [LEGACY_TOKEN_KEY]: 'old-token' });
    const { transport } = harness(respond, { storage });
    let ended = false;
    transport.onEnded(() => {
      ended = true;
    });
    assert.equal(await transport.adopt(), 'pending');
    assert.equal(storage.values.get(LEGACY_TOKEN_KEY), 'old-token');
    assert.equal(transport.isSignedIn(), true);
    assert.equal(ended, false);
    transport.clear();
  }
});

test('adoption checks for the installed cookie after an interrupted response', async () => {
  const storage = memoryStorage({ [LEGACY_TOKEN_KEY]: 'old-token' });
  let first = true;
  const { transport, calls } = harness(
    call => {
      if (pathOf(call) === '/auth/session/adopt') {
        if (first) {
          first = false;
          // The browser received Set-Cookie but the response body was lost.
          return new Response('{', { status: 200 });
        }
        return refusal('SESSION_ENDED');
      }
      assert.equal(pathOf(call), '/auth/session');
      assert.equal('Authorization' in headersOfCall(call), false);
      return json({ success: true, data: { session: description() } });
    },
    { storage }
  );
  assert.equal(await transport.adopt(), 'pending');
  assert.equal(await transport.adopt(), 'adopted');
  assert.equal(calls.length, 3);
  assert.equal(storage.values.has(LEGACY_TOKEN_KEY), false);
  assert.equal(transport.session()?.transport, 'cookie');
  assert.equal(transport.isSignedIn(), true);
  transport.clear();
});

test('an unavailable cookie check cannot discard a completed exchange', async () => {
  for (const unavailable of [
    () => json({}, 503),
    () => new Response('{', { status: 200 }),
    () => {
      throw new TypeError('connection closed');
    },
  ]) {
    const storage = memoryStorage({ [LEGACY_TOKEN_KEY]: 'old-token' });
    const keys = memoryKeys();
    const pair = {} as CryptoKeyPair;
    await keys.save(pair);
    let ready = false;
    const { transport } = harness(
      call => {
        if (pathOf(call) === '/auth/session/adopt')
          return refusal('SESSION_ENDED');
        assert.equal(pathOf(call), '/auth/session');
        assert.equal('Authorization' in headersOfCall(call), false);
        if (!ready) return unavailable();
        return json({
          success: true,
          data: { session: description({ bound: true }) },
        });
      },
      { storage, keys }
    );
    let ended = 0;
    transport.onEnded(() => {
      ended += 1;
    });
    assert.equal(await transport.adopt(), 'pending');
    assert.equal(
      await transport.recover({
        code: 'SESSION_ENDED',
        marked: true,
        sentWithToken: true,
        attempt: 0,
      }),
      'give-up'
    );
    assert.equal(ended, 0);
    assert.equal(keys.pair, pair);
    ready = true;
    assert.equal(await transport.adopt(), 'adopted');
    assert.equal(transport.holdsToken(), false);
    assert.equal(transport.session()?.bound, true);
    assert.equal(keys.pair, pair);
    transport.clear();
  }
});

test('a token the server declares over ends the session', async () => {
  const storage = memoryStorage({ [LEGACY_TOKEN_KEY]: 'old-token' });
  const { transport } = harness(() => refusal('SESSION_ENDED'), { storage });
  let ended = 0;
  transport.onEnded(() => {
    ended += 1;
  });
  assert.equal(await transport.adopt(), 'ended');
  assert.equal(ended, 1);
  assert.equal(storage.values.has(LEGACY_TOKEN_KEY), false);
  assert.equal(transport.isSignedIn(), false);
});

test('a 401 without the mark of this server never ends a cookie session', async () => {
  const { transport, pauses } = harness(() => json({}));
  transport.acceptSignIn({ session: description() });
  let ended = false;
  transport.onEnded(() => {
    ended = true;
  });
  const unmarked = { code: undefined, marked: false, sentWithToken: false };
  assert.equal(await transport.recover({ ...unmarked, attempt: 0 }), 'retry');
  assert.equal(await transport.recover({ ...unmarked, attempt: 1 }), 'retry');
  assert.equal(await transport.recover({ ...unmarked, attempt: 2 }), 'retry');
  assert.equal(await transport.recover({ ...unmarked, attempt: 3 }), 'give-up');
  assert.deepEqual(pauses, [300, 1000, 2500]);
  assert.equal(ended, false);
  assert.equal(transport.isSignedIn(), true);
});

test('a stored token that keeps being refused without the mark is over', async () => {
  // An instance that predates the mark answers an expired token this way,
  // and there is no cookie session to fall back on.
  const storage = memoryStorage({ [LEGACY_TOKEN_KEY]: 'old-token' });
  const { transport, calls, pauses } = harness(
    () => refusal(undefined, false),
    {
      storage,
    }
  );
  let ended = 0;
  transport.onEnded(() => {
    ended += 1;
  });
  const unmarked = { code: undefined, marked: false, sentWithToken: true };
  assert.equal(await transport.recover({ ...unmarked, attempt: 0 }), 'retry');
  assert.equal(await transport.recover({ ...unmarked, attempt: 1 }), 'retry');
  assert.equal(await transport.recover({ ...unmarked, attempt: 2 }), 'retry');
  assert.equal(ended, 0);
  assert.equal(storage.values.has(LEGACY_TOKEN_KEY), true);
  assert.equal(
    await transport.recover({ ...unmarked, attempt: 3 }),
    'signed-out'
  );
  assert.deepEqual(pauses, [300, 1000, 2500]);
  // The cookie was asked first, without the refused token.
  assert.equal(pathOf(calls[0]), '/auth/session');
  assert.equal('Authorization' in headersOfCall(calls[0]), false);
  assert.equal(ended, 1);
  assert.equal(storage.values.has(LEGACY_TOKEN_KEY), false);
  assert.equal(transport.isSignedIn(), false);
});

test('a marked 401 about the request itself is handed back at once', async () => {
  const { transport, pauses, calls } = harness(() => json({}));
  transport.acceptSignIn({ session: description() });
  // A wrong password during identity confirmation, for example.
  assert.equal(
    await transport.recover({
      code: undefined,
      marked: true,
      sentWithToken: false,
      attempt: 0,
    }),
    'give-up'
  );
  assert.equal(pauses.length, 0);
  assert.equal(calls.length, 0);
  assert.equal(transport.isSignedIn(), true);
});

test('a failed sign-in is not retried and ends nothing', async () => {
  const { transport, pauses } = harness(() => json({}));
  let ended = false;
  transport.onEnded(() => {
    ended = true;
  });
  for (const marked of [true, false]) {
    assert.equal(
      await transport.recover({
        code: undefined,
        marked,
        sentWithToken: false,
        attempt: 0,
      }),
      'give-up'
    );
  }
  assert.equal(pauses.length, 0);
  assert.equal(ended, false);
});

test('only a marked end of session signs out, once, and tells the page', async () => {
  for (const code of ['SESSION_ENDED', 'AUTH_REQUIRED', 'BEARER_DISABLED']) {
    const { transport } = harness(() => json({}));
    transport.acceptSignIn({ session: description() });
    let ended = 0;
    transport.onEnded(() => {
      ended += 1;
    });
    assert.equal(
      await transport.recover({
        code,
        marked: true,
        sentWithToken: false,
        attempt: 0,
      }),
      'signed-out'
    );
    assert.equal(ended, 1);
    assert.equal(transport.isSignedIn(), false);
  }
});

test('a refused token is dropped without signing out when the cookie has taken over', async () => {
  const storage = memoryStorage({ [LEGACY_TOKEN_KEY]: 'old-token' });
  const { transport, calls } = harness(
    () => json({ success: true, data: { session: description() } }),
    { storage }
  );
  let ended = false;
  transport.onEnded(() => {
    ended = true;
  });
  assert.equal(
    await transport.recover({
      code: 'SESSION_ENDED',
      marked: true,
      sentWithToken: true,
      attempt: 0,
    }),
    'retry'
  );
  assert.equal(pathOf(calls[0]), '/auth/session');
  // The probe carries the cookie only, never the refused token.
  assert.equal('Authorization' in headersOfCall(calls[0]), false);
  assert.equal(storage.values.has(LEGACY_TOKEN_KEY), false);
  assert.equal(transport.holdsToken(), false);
  assert.equal(transport.isSignedIn(), true);
  assert.equal(ended, false);
});

test('the session is tied to a key that never leaves the browser', async () => {
  const keys = memoryKeys();
  let registered: {
    publicKey: JsonWebKey;
    challenge: string;
    signature: string;
  } | null = null;
  let stored: CryptoKeyPair | null = null;
  const { transport, calls } = harness(
    call => {
      const path = pathOf(call);
      if (path === '/auth/session') {
        return json({ success: true, data: { session: description() } });
      }
      const body = JSON.parse(String(call.init.body));
      if (!body.challenge) {
        return json({ success: true, data: { challenge: 'challenge-1' } });
      }
      // The key is in the browser's store before the server learns of it.
      stored = keys.pair;
      registered = body;
      return json({
        success: true,
        data: {
          session: description({
            bound: true,
            credentialExpiresAt: new Date(Date.now() + 1_800_000).toISOString(),
          }),
        },
      });
    },
    { keys }
  );
  transport.acceptSignIn({ session: description() });
  assert.equal(await transport.bind(), true);
  assert.ok(registered);
  assert.ok(stored);
  const proof = registered as {
    publicKey: JsonWebKey;
    challenge: string;
    signature: string;
  };
  assert.deepEqual(Object.keys(proof.publicKey).sort(), [
    'crv',
    'kty',
    'x',
    'y',
  ]);
  assert.equal(proof.publicKey.crv, 'P-256');
  assert.equal(keys.pair!.privateKey.extractable, false);
  const verifier = await crypto.subtle.importKey(
    'jwk',
    proof.publicKey,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify']
  );
  assert.equal(
    await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      verifier,
      Buffer.from(proof.signature, 'base64url'),
      new TextEncoder().encode('challenge-1')
    ),
    true
  );
  assert.equal(transport.session()?.bound, true);
  // Asking again does nothing: a session keeps its first key.
  const before = calls.length;
  assert.equal(await transport.bind(), false);
  assert.equal(calls.length, before);
});

test('binding is skipped where it is switched off or a token is in use', async () => {
  const off = harness(() => json({}));
  off.transport.acceptSignIn({ session: description({ binding: 'off' }) });
  assert.equal(await off.transport.bind(), false);
  assert.equal(off.calls.length, 0);

  const bearer = harness(() => json({}), { cookieCapable: false });
  bearer.transport.acceptSignIn({ token: 'session-token' });
  assert.equal(await bearer.transport.bind(), false);
  assert.equal(bearer.calls.length, 0);
});

const boundSession = async (respond: Responder) => {
  const keys = memoryKeys();
  keys.pair = (await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign', 'verify']
  )) as CryptoKeyPair;
  const built = harness(respond, { keys });
  built.transport.acceptSignIn({
    session: description({
      bound: true,
      credentialExpiresAt: new Date(Date.now() + 1_800_000).toISOString(),
    }),
  });
  return { ...built, keys };
};

const renewed = (): Response =>
  json({
    success: true,
    data: {
      rotated: true,
      session: description({
        bound: true,
        credentialExpiresAt: new Date(Date.now() + 1_800_000).toISOString(),
      }),
    },
  });

test('an expired credential is renewed with the key and the request sent again', async () => {
  let rotations = 0;
  let attempts = 0;
  const { transport, calls } = await boundSession(call => {
    const path = pathOf(call);
    if (path === '/auth/session/rotate') {
      const body = JSON.parse(String(call.init.body));
      if (!body.challenge) {
        return json({ success: true, data: { challenge: 'renew-1' } });
      }
      assert.equal(body.challenge, 'renew-1');
      assert.match(body.signature, /^[A-Za-z0-9_-]{86}$/);
      rotations += 1;
      return renewed();
    }
    attempts += 1;
    return attempts === 1
      ? refusal('CREDENTIAL_EXPIRED')
      : json({ success: true, data: 'chat' });
  });
  let ended = false;
  transport.onEnded(() => {
    ended = true;
  });
  const response = await transport.authorizedFetch(`${API}/chat/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'kept' }),
  });
  assert.equal(response.status, 200);
  assert.equal(rotations, 1);
  assert.equal(attempts, 2);
  assert.equal(ended, false);
  // The request that is sent again is the same request.
  const sent = calls.filter(call => pathOf(call) === '/chat/sessions');
  assert.equal(sent[1].init.body, JSON.stringify({ title: 'kept' }));
  assert.equal(headersOfCall(sent[1])['X-Libre-Client'], 'web');
});

test('several requests refused at once share one renewal', async () => {
  let rotations = 0;
  const { transport } = await boundSession(async call => {
    const body = JSON.parse(String(call.init.body));
    if (!body.challenge) {
      return json({ success: true, data: { challenge: 'renew-2' } });
    }
    rotations += 1;
    await new Promise(resolve => setTimeout(resolve, 5));
    return renewed();
  });
  const expired = {
    code: 'CREDENTIAL_STALE',
    marked: true,
    sentWithToken: false,
    attempt: 0,
  };
  const outcomes = await Promise.all([
    transport.recover(expired),
    transport.recover(expired),
    transport.recover(expired),
  ]);
  assert.deepEqual(outcomes, ['retry', 'retry', 'retry']);
  assert.equal(rotations, 1);
});

test('a renewal the server cannot answer leaves the session alone', async () => {
  for (const respond of [
    () => new Response('Bad gateway', { status: 502 }),
    () => new Response('Not found', { status: 404 }),
    () => {
      throw new TypeError('network down');
    },
  ] as Responder[]) {
    const { transport } = await boundSession(respond);
    let ended = false;
    transport.onEnded(() => {
      ended = true;
    });
    assert.equal(await transport.renew(true), 'unavailable');
    assert.equal(
      await transport.recover({
        code: 'CREDENTIAL_EXPIRED',
        marked: true,
        sentWithToken: false,
        attempt: 0,
      }),
      'give-up'
    );
    assert.equal(ended, false);
    assert.equal(transport.isSignedIn(), true);
  }
});

test('a renewal the server refuses, or a lost key, ends the session', async () => {
  const refused = await boundSession(() => refusal('SESSION_ENDED'));
  assert.equal(await refused.transport.renew(true), 'ended');

  const lost = await boundSession(() =>
    json({ success: true, data: { challenge: 'renew-3' } })
  );
  lost.keys.pair = null;
  let ended = 0;
  lost.transport.onEnded(() => {
    ended += 1;
  });
  assert.equal(
    await lost.transport.recover({
      code: 'CREDENTIAL_EXPIRED',
      marked: true,
      sentWithToken: false,
      attempt: 0,
    }),
    'signed-out'
  );
  assert.equal(ended, 1);
});

test('a browser reopened with an expired credential renews before it knows it is signed in', async () => {
  const keys = memoryKeys();
  keys.pair = (await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign', 'verify']
  )) as CryptoKeyPair;
  const { transport } = harness(
    call => {
      const body = JSON.parse(String(call.init.body));
      return body.challenge
        ? renewed()
        : json({ success: true, data: { challenge: 'renew-4' } });
    },
    { keys }
  );
  assert.equal(transport.isSignedIn(), false);
  assert.equal(
    await transport.recover({
      code: 'CREDENTIAL_EXPIRED',
      marked: true,
      sentWithToken: false,
      attempt: 0,
    }),
    'retry'
  );
});

test('a request that keeps being refused after a renewal is not retried for ever', async () => {
  let sent = 0;
  const { transport } = await boundSession(call => {
    if (pathOf(call) === '/auth/session/rotate') {
      const body = JSON.parse(String(call.init.body));
      return body.challenge
        ? renewed()
        : json({ success: true, data: { challenge: 'renew-5' } });
    }
    sent += 1;
    return refusal('CREDENTIAL_EXPIRED');
  });
  const response = await transport.authorizedFetch(`${API}/chat/sessions`);
  assert.equal(response.status, 401);
  assert.equal(sent, 3);
  assert.equal(transport.isSignedIn(), true);
});

test('signing out in one tab signs the others out without an echo', async () => {
  const first = harness(() => json({}));
  const second = harness(() => json({}));
  first.transport.acceptSignIn({ session: description() });
  second.transport.noteSession(description());
  const heardBySecond: SessionMessage[] = [];
  const heardByFirst: SessionMessage[] = [];
  second.transport.subscribe(message => heardBySecond.push(message));
  first.transport.subscribe(message => heardByFirst.push(message));
  await new Promise(resolve => setTimeout(resolve, 20));
  heardBySecond.length = 0;
  heardByFirst.length = 0;

  first.transport.clear(true);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(heardBySecond, [{ type: 'signed-out', deliberate: true }]);
  assert.equal(second.transport.isSignedIn(), false);
  // The page reacts by clearing itself; that must not be announced again.
  second.transport.clear();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(heardByFirst, []);
});

test('a tab that only heard about a sign-out does not delete the key of the next sign-in', async () => {
  const firstKeys = memoryKeys();
  const sharedPair = (await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign', 'verify']
  )) as CryptoKeyPair;
  const second = harness(() => json({}), { keys: firstKeys });
  second.transport.noteSession(description());
  second.transport.subscribe(() => undefined);
  const first = harness(() => json({}));
  first.transport.acceptSignIn({ session: description() });
  await new Promise(resolve => setTimeout(resolve, 20));
  first.transport.clear(true);
  // The next sign-in stores its key before the other tab has reacted.
  firstKeys.pair = sharedPair;
  await new Promise(resolve => setTimeout(resolve, 20));
  second.transport.clear();
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(firstKeys.pair, sharedPair);
});

test('a sign-in broadcast can precede token visibility in the other tab', async () => {
  const storage = memoryStorage();
  const first = harness(() => json({}), { cookieCapable: false });
  const second = harness(() => json({}), { storage });
  const signIns: boolean[] = [];
  second.transport.subscribe(message => {
    if (message.type === 'signed-in')
      signIns.push(second.transport.holdsToken());
  });
  const heard = new Promise<void>(resolve => {
    const channel = new BroadcastChannel('libre-webui-session');
    channel.onmessage = event => {
      if (event.data?.type === 'signed-in') {
        channel.close();
        resolve();
      }
    };
  });
  first.transport.acceptSignIn({ token: 'legacy-sign-in' });
  await heard;
  assert.deepEqual(signIns, []);
  storage.setItem(LEGACY_TOKEN_KEY, 'legacy-sign-in');
  second.transport.storedTokenChanged();
  second.transport.storedTokenChanged();
  assert.deepEqual(signIns, [true]);
  assert.equal(
    second.transport.requestHeaders().Authorization,
    'Bearer legacy-sign-in'
  );
  first.transport.clear();
});
