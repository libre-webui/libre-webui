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
import test, { beforeEach } from 'node:test';

const storage = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  },
});
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: {
    localStorage: globalThis.localStorage,
    location: {
      protocol: 'https:',
      hostname: 'chat.example.test',
      origin: 'https://chat.example.test',
      pathname: '/c/abc',
      search: '',
      hash: '',
    },
  },
});

type Call = { url: string; init: RequestInit };
const calls: Call[] = [];
let respond: (call: Call) => Response | Promise<Response> = () =>
  new Response('{}', { status: 200 });
Object.defineProperty(globalThis, 'fetch', {
  configurable: true,
  writable: true,
  value: async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    return respond(call);
  },
});

const { api, isHttpError } = await import('./client');
const { session } = await import('./session');
const { setIdentityConfirmationHandler } =
  await import('@/utils/identityConfirmation');

const json = (body: unknown, status = 200, marked = true): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      ...(marked ? { 'x-libre-auth': '1' } : {}),
    },
  });

const cookieSession = {
  transport: 'cookie' as const,
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  idleTimeoutSeconds: null,
  credentialExpiresAt: null,
  bound: false,
  binding: 'off' as const,
};

const headersOf = (call: Call): Record<string, string> =>
  call.init.headers as Record<string, string>;

beforeEach(() => {
  calls.length = 0;
  session.clear();
  storage.clear();
  session.acceptSignIn({ session: cookieSession });
});

test('requests carry the web marker and no credential from page storage', async () => {
  respond = () => json({ success: true });
  await api.get('/chat/sessions');
  assert.equal(headersOf(calls[0])['X-Libre-Client'], 'web');
  assert.equal('Authorization' in headersOf(calls[0]), false);
  assert.equal(storage.has('auth-token'), false);
});

test('a refused sensitive action asks for identity confirmation and is sent again once', async () => {
  const asked: unknown[] = [];
  const remove = setIdentityConfirmationHandler(async requirement => {
    asked.push(requirement);
    return true;
  });
  try {
    let attempts = 0;
    respond = () => {
      attempts += 1;
      return attempts === 1
        ? json(
            {
              success: false,
              code: 'IDENTITY_CONFIRMATION_REQUIRED',
              data: {
                methods: ['password', 'passkey'],
                secondFactorRequired: true,
                provider: null,
                windowSeconds: 600,
              },
            },
            403
          )
        : json({ success: true, data: { id: 'key-1' } });
    };
    const response = await api.post('/auth/tokens', { name: 'ci' });
    assert.equal(response.data.data.id, 'key-1');
    assert.equal(attempts, 2);
    assert.deepEqual(asked, [
      {
        methods: ['password', 'passkey'],
        secondFactorRequired: true,
        provider: null,
        windowSeconds: 600,
      },
    ]);
    assert.equal(calls[1].init.body, JSON.stringify({ name: 'ci' }));

    // A server that still refuses after the confirmation is not asked about
    // in a loop.
    asked.length = 0;
    respond = () =>
      json(
        { success: false, code: 'IDENTITY_CONFIRMATION_REQUIRED', data: {} },
        403
      );
    await assert.rejects(api.post('/auth/tokens', { name: 'ci' }), error => {
      assert.ok(isHttpError(error));
      assert.equal(error.response?.status, 403);
      return true;
    });
    assert.equal(asked.length, 1);
  } finally {
    remove();
  }
});

test('declining the confirmation leaves the action refused', async () => {
  const remove = setIdentityConfirmationHandler(async () => false);
  try {
    respond = () =>
      json(
        { success: false, code: 'IDENTITY_CONFIRMATION_REQUIRED', data: {} },
        403
      );
    await assert.rejects(api.delete('/users/u2'), error => {
      assert.ok(isHttpError(error));
      assert.equal(error.response?.status, 403);
      return true;
    });
    assert.equal(calls.length, 1);
  } finally {
    remove();
  }
});

test('a wrong password reaches the form as a 401 and the session survives', async () => {
  respond = () =>
    json(
      { success: false, message: 'Your identity could not be confirmed' },
      401
    );
  await assert.rejects(
    api.post('/auth/identity-confirmation', { password: 'wrong' }),
    error => {
      assert.ok(isHttpError(error));
      assert.equal(error.response?.status, 401);
      return true;
    }
  );
  assert.equal(calls.length, 1);
  assert.equal(session.isSignedIn(), true);
});

test('a marked end of session signs out and is reported as such', async () => {
  let ended = 0;
  const remove = session.onEnded(() => {
    ended += 1;
  });
  try {
    respond = () => json({ success: false, code: 'SESSION_ENDED' }, 401);
    await assert.rejects(api.get('/chat/sessions'), /Session expired/);
    assert.equal(ended, 1);
    assert.equal(session.isSignedIn(), false);
  } finally {
    remove();
  }
});
