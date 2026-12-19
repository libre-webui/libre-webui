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
import { openSettingsTab } from './lib/settingsTab';

const systemInfo = {
  requiresAuth: true,
  hasUsers: true,
  userCount: 1,
  version: '0.15.0-e2e',
  turnstile: { enabled: false },
};
const admin = {
  id: 'confirm-admin',
  username: 'admin',
  email: 'admin@example.test',
  role: 'admin' as const,
  token: 'confirm-admin-token',
};
const PASSWORD = 'Correct-Horse-Battery-1!';
// The server marks its own answers; the interface relies on the mark to tell
// a refusal about the request from one written by something in front of it.
const fromServer = { 'x-libre-auth': '1' };

/**
 * A server that refuses to create an API key until the session has
 * confirmed its owner, the way the real one does.
 */
const mockSensitiveAction = async (page: Page) => {
  const state = {
    confirmed: false,
    creations: [] as unknown[],
    confirmations: [] as Array<{ password?: string; code?: string }>,
  };
  await page.route('**/api/auth/tokens/policy', route =>
    route.fulfill({
      headers: fromServer,
      json: { success: true, data: { defaultDays: 90, maxDays: 365 } },
    })
  );
  await page.route('**/api/auth/tokens', async route => {
    const request = route.request();
    if (request.method() === 'GET') {
      await route.fulfill({
        headers: fromServer,
        json: { success: true, data: [] },
      });
      return;
    }
    if (request.method() !== 'POST') {
      await route.fallback();
      return;
    }
    state.creations.push(request.postDataJSON());
    if (!state.confirmed) {
      await route.fulfill({
        status: 403,
        headers: fromServer,
        json: {
          success: false,
          code: 'IDENTITY_CONFIRMATION_REQUIRED',
          message: 'Confirm your identity to continue',
          data: {
            methods: ['password'],
            secondFactorRequired: false,
            provider: null,
            windowSeconds: 300,
          },
        },
      });
      return;
    }
    await route.fulfill({
      status: 201,
      headers: fromServer,
      json: {
        success: true,
        data: {
          token: 'lwk_e2e_shown_once',
          record: {
            id: 'token-1',
            name: 'CI pipeline',
            tokenPrefix: 'lwk_e2e',
            scopes: ['chat'],
            createdAt: '2026-01-01T00:00:00.000Z',
            expiresAt: '2026-04-01T00:00:00.000Z',
            lastUsedAt: null,
            revokedAt: null,
          },
        },
      },
    });
  });
  await page.route('**/api/auth/identity-confirmation', async route => {
    const request = route.request();
    if (request.method() !== 'POST') {
      await route.fallback();
      return;
    }
    const body = request.postDataJSON() as { password?: string };
    state.confirmations.push(body);
    if (body.password !== PASSWORD) {
      await route.fulfill({
        status: 401,
        headers: fromServer,
        json: { success: false, message: 'Identity confirmation failed' },
      });
      return;
    }
    state.confirmed = true;
    await route.fulfill({
      headers: fromServer,
      json: {
        success: true,
        data: {
          required: true,
          confirmed: true,
          expiresAt: Date.now() + 300_000,
          windowSeconds: 300,
        },
      },
    });
  });
  return state;
};

const openApiKeys = async (page: Page) => {
  await mockLibreWebUiApi(page, { systemInfo, authUsers: [admin] });
  const state = await mockSensitiveAction(page);
  await page.addInitScript(
    token => localStorage.setItem('auth-token', token),
    admin.token
  );
  await page.goto('/');
  const panel = await openSettingsTab(page, 'api-keys');
  await panel.getByPlaceholder('e.g. CI pipeline').fill('CI pipeline');
  await panel.getByRole('checkbox', { name: 'chat', exact: true }).check();
  return { panel, state };
};

test('a sensitive action asks who is there once, then goes through by itself', async ({
  page,
}) => {
  const { panel, state } = await openApiKeys(page);
  await panel.getByRole('button', { name: 'Create key' }).click();

  const dialog = page.getByTestId('identity-confirmation-dialog');
  await expect(dialog).toBeVisible();
  expect(state.creations).toHaveLength(1);
  // The account offers a password only: no passkey or provider button.
  await expect(page.getByTestId('identity-confirmation-passkey')).toHaveCount(
    0
  );
  await expect(page.getByTestId('identity-confirmation-provider')).toHaveCount(
    0
  );
  await expect(page.getByTestId('identity-confirmation-code')).toHaveCount(0);

  // A wrong password is refused in the dialog. It is neither retried nor
  // treated as the end of the session.
  await page
    .getByTestId('identity-confirmation-password')
    .fill('not-the-password');
  await page.getByTestId('identity-confirmation-submit').click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(dialog).toBeVisible();
  expect(state.confirmations).toHaveLength(1);
  expect(state.creations).toHaveLength(1);
  await expect(page).toHaveURL(url => url.pathname === '/');

  await page.getByTestId('identity-confirmation-password').fill(PASSWORD);
  await page.getByTestId('identity-confirmation-submit').click();
  await expect(dialog).toHaveCount(0);

  // The refused request was sent again, unchanged, and nothing was asked of
  // the person a second time.
  await expect(page.getByTestId('new-api-key')).toContainText(
    'lwk_e2e_shown_once'
  );
  expect(state.confirmations).toHaveLength(2);
  expect(state.creations).toHaveLength(2);
  expect(state.creations[1]).toEqual(state.creations[0]);
  // The password went to the confirmation endpoint and nowhere else.
  expect(JSON.stringify(state.creations)).not.toContain(PASSWORD);
});

test('declining the confirmation leaves the action undone and the session intact', async ({
  page,
}) => {
  const { panel, state } = await openApiKeys(page);
  await panel.getByRole('button', { name: 'Create key' }).click();

  const dialog = page.getByTestId('identity-confirmation-dialog');
  await expect(dialog).toBeVisible();
  await page.getByTestId('identity-confirmation-cancel').click();
  await expect(dialog).toHaveCount(0);

  await expect(page.getByTestId('new-api-key')).toHaveCount(0);
  expect(state.creations).toHaveLength(1);
  expect(state.confirmations).toHaveLength(0);
  // Still signed in, on the same page, with the form as it was.
  await expect(page).toHaveURL(url => url.pathname === '/');
  await expect(panel.getByPlaceholder('e.g. CI pipeline')).toHaveValue(
    'CI pipeline'
  );
  await expect(panel.getByRole('button', { name: 'Create key' })).toBeEnabled();
});
