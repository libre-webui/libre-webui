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

import { expect, test, type Page } from '@playwright/test';
import { mockLibreWebUiApi } from './lib/mockApi';

const systemInfo = {
  requiresAuth: true,
  hasUsers: true,
  userCount: 1,
  version: '0.15.0-e2e',
  turnstile: { enabled: false },
};
const alice = {
  id: 'continuity-alice',
  username: 'alice',
  email: 'alice@example.test',
  role: 'admin' as const,
  token: 'continuity-alice-token',
};
const RETURN_NOTICE = 'Sign in to return to the page you were on.';

const signIn = async (page: Page) => {
  await page.getByLabel('Username').fill(alice.username);
  await page.getByLabel('Password').fill('password');
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
};

const signOut = async (page: Page) => {
  await page.getByText(alice.username, { exact: true }).click();
  await page.getByRole('button', { name: 'Log out' }).click();
};

test('signing out or in in one tab applies to the other tabs', async ({
  context,
}) => {
  const first = await context.newPage();
  const second = await context.newPage();
  for (const page of [first, second]) {
    await mockLibreWebUiApi(page, { systemInfo, authUsers: [alice] });
  }

  await first.goto('/login');
  await signIn(first);
  await expect(first).toHaveURL(url => url.pathname === '/');

  // The second tab opens signed in: the browser holds one session.
  await second.goto('/calendar');
  await expect(second).toHaveURL(/\/calendar$/);
  await expect(second.getByLabel('Username')).toHaveCount(0);

  await signOut(first);
  await expect(first).toHaveURL(/\/login$/);
  // The other tab follows without a request of its own being refused, and
  // a deliberate sign-out does not offer to return anywhere.
  await expect(second).toHaveURL(/\/login$/);
  await expect(second.getByText(RETURN_NOTICE)).toHaveCount(0);
  await expect(first.getByText(RETURN_NOTICE)).toHaveCount(0);

  await signIn(first);
  await expect(first).toHaveURL(url => url.pathname === '/');
  await expect(second).toHaveURL(url => url.pathname === '/');
  await expect(second.getByLabel('Username')).toHaveCount(0);

  // A later server expiry in the resumed tab belongs to this new visit.
  let ended = false;
  let armed = true;
  await second.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (armed && path.startsWith('/api/notes')) ended = true;
    if (!ended || /\/api\/auth\/(login|system-info)$/.test(path)) {
      await route.fallback();
      return;
    }
    await route.fulfill({
      status: 401,
      headers: { 'x-libre-auth': '1' },
      json: { success: false, code: 'SESSION_ENDED', message: 'Session ended' },
    });
  });
  await second.getByRole('link', { name: 'Notes' }).click();
  await expect(second).toHaveURL(/\/login$/);
  await expect(second.getByText(RETURN_NOTICE)).toBeVisible();
  armed = false;
  ended = false;
  await signIn(second);
  await expect(second).toHaveURL(/\/notes$/);
});

/**
 * Answers the session routes the way the server does for a page it serves
 * itself: signing in sets a cookie the page cannot read and returns no token,
 * and the page learns who is signed in by asking.
 */
const serveCookieSession = async (page: Page, bound = false) => {
  let signedIn = false;
  const headers = { 'x-libre-auth': '1' };
  const user = {
    id: alice.id,
    username: alice.username,
    email: alice.email,
    role: alice.role,
    status: 'active',
    avatar: null,
    createdAt: '2026-06-21T00:00:00.000Z',
    updatedAt: '2026-06-21T00:00:00.000Z',
  };
  const description = {
    transport: 'cookie',
    expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    idleTimeoutSeconds: 259_200,
    credentialExpiresAt: null,
    bound,
    binding: bound ? 'preferred' : 'off',
  };
  await page.route('**/api/auth/login', async route => {
    signedIn = true;
    await route.fulfill({
      headers,
      json: {
        success: true,
        data: { user, session: description, systemInfo },
      },
    });
  });
  await page.route('**/api/auth/session', async route => {
    await route.fulfill(
      signedIn
        ? {
            headers,
            json: { success: true, data: { user, session: description } },
          }
        : {
            status: 401,
            headers,
            json: {
              success: false,
              code: 'AUTH_REQUIRED',
              message: 'Authentication required',
            },
          }
    );
  });
  return { user, description };
};

test('a session the server ended returns to the same page after signing in', async ({
  page,
}) => {
  await mockLibreWebUiApi(page, { systemInfo, authUsers: [alice] });

  // The session ends while the Notes page is being opened: from its first
  // request on, the server says the session is over. It marks the answer as
  // its own, which is what makes it a verdict and not a hiccup.
  let armed = false;
  let ended = false;
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (armed && path.startsWith('/api/notes')) ended = true;
    if (!ended || /\/api\/auth\/(login|system-info)$/.test(path)) {
      await route.fallback();
      return;
    }
    await route.fulfill({
      status: 401,
      headers: { 'x-libre-auth': '1' },
      json: {
        success: false,
        code: 'SESSION_ENDED',
        message: 'This session has been signed out',
      },
    });
  });

  await page.goto('/login');
  await signIn(page);
  await expect(page).toHaveURL(url => url.pathname === '/');
  await page.getByRole('link', { name: 'Calendar' }).click();
  await expect(page).toHaveURL(/\/calendar$/);
  expect(await page.evaluate(() => localStorage.getItem('auth-token'))).toBe(
    alice.token
  );

  armed = true;
  await page.getByRole('link', { name: 'Notes' }).click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByText(RETURN_NOTICE)).toBeVisible();
  // Nothing of the old session is left in page storage.
  expect(
    await page.evaluate(() => localStorage.getItem('auth-token'))
  ).toBeNull();

  armed = false;
  ended = false;
  await signIn(page);
  await expect(page).toHaveURL(/\/notes$/);
  await expect(page.getByLabel('Username')).toHaveCount(0);
});

test("an answer that is not the server's own never ends a cookie session", async ({
  page,
}) => {
  await mockLibreWebUiApi(page, { systemInfo, authUsers: [alice] });
  await serveCookieSession(page);
  await page.goto('/login');
  await signIn(page);
  await expect(page).toHaveURL(url => url.pathname === '/');
  await page.getByRole('link', { name: 'Calendar' }).click();
  await expect(page).toHaveURL(/\/calendar$/);
  // The session is a cookie: the page holds no credential of its own.
  expect(
    await page.evaluate(() => localStorage.getItem('auth-token'))
  ).toBeNull();

  // A proxy, or a replica that is still starting, answers 401 without the
  // server's mark and without a reason.
  let unavailable = true;
  let refused = 0;
  await page.route('**/api/**', async route => {
    if (!unavailable) {
      await route.fallback();
      return;
    }
    refused += 1;
    await route.fulfill({
      status: 401,
      contentType: 'text/html',
      body: '<html><body>401 Authorization Required</body></html>',
    });
  });

  await page.getByRole('link', { name: 'Notes' }).click();
  await expect.poll(() => refused).toBeGreaterThan(0);
  // Give the retries time to run out; the page must still be there.
  await page.waitForTimeout(5_000);
  await expect(page).toHaveURL(/\/notes$/);
  await expect(page.getByLabel('Username')).toHaveCount(0);

  // Once the server answers again, the same page works without signing in.
  unavailable = false;
  await page.reload();
  await expect(page).toHaveURL(/\/notes$/);
  await expect(page.getByLabel('Username')).toHaveCount(0);
});

for (const code of ['CREDENTIAL_EXPIRED', 'CREDENTIAL_STALE']) {
  test(`${code} during reload keeps the session when renewal is temporarily unavailable`, async ({
    page,
  }) => {
    await mockLibreWebUiApi(page, { systemInfo, authUsers: [alice] });
    const { description } = await serveCookieSession(page, true);
    await page.goto('/login');
    await signIn(page);
    await expect(page).toHaveURL(url => url.pathname === '/');
    await page.getByRole('link', { name: 'Calendar' }).click();
    await expect(page).toHaveURL(/\/calendar$/);

    // Wait for the lazy route to finish before interrupting it with reload.
    await expect(page.getByTestId('calendar-month-grid')).toBeVisible();

    // Model an already bound browser, retaining its actual non-exportable key.
    const bindingKey = async (create = false) =>
      page.evaluate(async create => {
        const database = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open('libre-webui-session', 1);
          request.onupgradeneeded = () =>
            request.result.createObjectStore('keys');
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        try {
          const pair = create
            ? await crypto.subtle.generateKey(
                { name: 'ECDSA', namedCurve: 'P-256' },
                false,
                ['sign', 'verify']
              )
            : null;
          const stored = await new Promise<CryptoKeyPair | undefined>(
            (resolve, reject) => {
              const transaction = database.transaction(
                'keys',
                create ? 'readwrite' : 'readonly'
              );
              const store = transaction.objectStore('keys');
              const request = pair
                ? store.put(pair, 'binding')
                : store.get('binding');
              transaction.oncomplete = () => resolve(pair ?? request.result);
              transaction.onerror = () => reject(transaction.error);
            }
          );
          return stored
            ? await crypto.subtle.exportKey('jwk', stored.publicKey)
            : null;
        } finally {
          database.close();
        }
      }, create);
    const originalKey = await bindingKey(true);
    expect(originalKey).not.toBeNull();

    let unavailable = true;
    let renewed = false;
    let failedRotations = 0;
    let completedRotations = 0;
    await page.route('**/api/auth/session', async route => {
      if (renewed) return route.fallback();
      await route.fulfill({
        status: 401,
        headers: { 'x-libre-auth': '1' },
        json: { success: false, code },
      });
    });
    await page.route('**/api/auth/session/rotate', async route => {
      if (unavailable) {
        failedRotations += 1;
        await route.fulfill({ status: 503, json: { success: false } });
        return;
      }
      const body = route.request().postDataJSON();
      if (body.signature) {
        completedRotations += 1;
        renewed = true;
      }
      await route.fulfill({
        headers: { 'x-libre-auth': '1' },
        json: {
          success: true,
          data: body.signature
            ? { session: description }
            : { challenge: 'resume-challenge' },
        },
      });
    });

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect.poll(() => failedRotations).toBeGreaterThan(0);
    await expect(page).toHaveURL(/\/calendar$/);
    await expect(page.getByLabel('Username')).toHaveCount(0);
    expect(await bindingKey()).toEqual(originalKey);

    // Recovery must happen through the scheduled probe without another reload.
    unavailable = false;
    await expect.poll(() => completedRotations, { timeout: 10_000 }).toBe(1);
    await expect(page).toHaveURL(/\/calendar$/);
    expect(await bindingKey()).toEqual(originalKey);
  });
}

test('a retired token and unavailable cookie check recover without another login', async ({
  page,
}) => {
  await mockLibreWebUiApi(page, { systemInfo, authUsers: [alice] });
  await page.goto('/login');
  await signIn(page);
  await expect(page).toHaveURL(url => url.pathname === '/');
  await page.getByRole('link', { name: 'Calendar' }).click();
  await expect(page.getByTestId('calendar-month-grid')).toBeVisible();

  // An exchange on the previous page installed the cookie but lost its
  // response. The bearer is now retired, and a replica is restarting.
  const { user, description } = await serveCookieSession(page);
  const headers = { 'x-libre-auth': '1' };
  const retired = {
    status: 401,
    headers,
    json: { success: false, code: 'SESSION_ENDED' },
  };
  let available = false;
  let refused = 0;
  let unavailable = 0;
  await page.route('**/api/auth/session/adopt', route =>
    route.fulfill(retired)
  );
  await page.route('**/api/auth/session', async route => {
    if (route.request().headers().authorization) {
      refused += 1;
      await route.fulfill(retired);
    } else if (!available) {
      unavailable += 1;
      await route.fulfill({ status: 503, json: { success: false } });
    } else {
      await route.fulfill({
        headers,
        json: { success: true, data: { user, session: description } },
      });
    }
  });

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect.poll(() => unavailable).toBeGreaterThanOrEqual(2);
  expect(refused).toBeGreaterThan(0);
  await expect(page).toHaveURL(/\/calendar$/);
  available = true;
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('auth-token')), {
      timeout: 10_000,
    })
    .toBeNull();
  await expect(page.getByTestId('calendar-month-grid')).toBeVisible();
  await expect(page).toHaveURL(/\/calendar$/);
});
