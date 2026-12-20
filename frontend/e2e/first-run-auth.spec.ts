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

import { expect, test } from '@playwright/test';
import { mockLibreWebUiApi } from './lib/mockApi';

for (const { transport, outcome } of [
  { transport: 'cookie', outcome: 'complete' },
  { transport: 'bearer', outcome: 'complete' },
  { transport: 'cookie', outcome: 'sign-out' },
  { transport: 'cookie', outcome: 'account-switch' },
] as const) {
  test(`first administrator using ${transport}: ${outcome}`, async ({
    page,
  }) => {
    const systemInfo = {
      requiresAuth: true,
      hasUsers: false,
      userCount: 0,
      signupEnabled: true,
      version: '0.46.3-e2e',
      turnstile: { enabled: false },
    };
    await mockLibreWebUiApi(page, { systemInfo });
    let registered = false;
    await page.route('**/api/auth/session', route =>
      route.fulfill({
        json: {
          success: registered,
          data: registered
            ? {
                user: { id: 'first-admin', username: 'admin', role: 'admin' },
                session: null,
              }
            : undefined,
        },
      })
    );
    await page.route('**/api/auth/signup', route => {
      registered = true;
      return route.fulfill({
        json: {
          success: true,
          data: {
            user: { id: 'first-admin', username: 'admin', role: 'admin' },
            systemInfo: { ...systemInfo, hasUsers: true, userCount: 1 },
            ...(transport === 'cookie'
              ? {
                  session: {
                    transport: 'cookie',
                    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
                    idleTimeoutSeconds: null,
                    credentialExpiresAt: null,
                    bound: false,
                    binding: 'off',
                  },
                }
              : { token: 'first-admin-test-token' }),
          },
        },
      });
    });
    let confirmed = false;
    await page.route('**/api/auth/identity-confirmation', async route => {
      expect(route.request().postDataJSON()).toEqual({
        password: 'Admin-test-pass-123!',
      });
      confirmed = true;
      await route.fulfill({
        json: { success: true, data: { confirmed: true } },
      });
    });
    await page.route('**/api/auth/encryption-key', route =>
      route.fulfill(
        confirmed
          ? {
              json: {
                success: true,
                data: { encryptionKey: 'test-backup-key' },
              },
            }
          : {
              status: 403,
              json: {
                success: false,
                code: 'IDENTITY_CONFIRMATION_REQUIRED',
                data: {
                  methods: ['password'],
                  secondFactorRequired: false,
                  provider: null,
                  windowSeconds: 300,
                },
              },
            }
      )
    );

    await page.goto('/');
    await page.getByRole('button', { name: 'Create Admin Account' }).click();
    await page.getByPlaceholder('Enter admin username').fill('admin');
    await page
      .getByPlaceholder('Enter password (at least 12 characters)')
      .fill('Admin-test-pass-123!');
    await page
      .getByPlaceholder('Confirm your password')
      .fill('Admin-test-pass-123!');
    await page
      .getByRole('button', { name: 'Create Admin', exact: true })
      .click();

    await expect(
      page.getByRole('heading', { name: 'Save Your Encryption Key' })
    ).toBeVisible();
    await expect(
      page.getByTestId('identity-confirmation-dialog')
    ).toBeVisible();
    await page
      .getByTestId('identity-confirmation-password')
      .fill('Admin-test-pass-123!');
    await page.getByTestId('identity-confirmation-submit').click();
    await expect(page.getByTestId('encryption-key-value')).toHaveText(
      'test-backup-key'
    );
    await expect(
      page.getByRole('button', { name: 'Continue to Libre WebUI' })
    ).toBeDisabled();
    if (outcome !== 'complete') {
      if (outcome === 'account-switch') {
        await page.route('**/api/auth/session', route =>
          route.fulfill({
            json: {
              success: true,
              data: {
                user: { id: 'other-user', username: 'other', role: 'user' },
                session: null,
              },
            },
          })
        );
      }
      await page.evaluate(
        type => {
          const channel = new BroadcastChannel('libre-webui-session');
          channel.postMessage({ type });
          channel.close();
        },
        outcome === 'sign-out' ? 'signed-out' : 'signed-in'
      );
      await expect(page.getByTestId('encryption-key-value')).toHaveCount(0);
      await expect(
        page.getByRole('heading', { name: 'Save Your Encryption Key' })
      ).toHaveCount(0);
      await page.route('**/api/auth/session', route =>
        route.fulfill({
          json: {
            success: true,
            data: {
              user: { id: 'first-admin', username: 'admin', role: 'admin' },
              session: null,
            },
          },
        })
      );
      await page.evaluate(() => {
        const channel = new BroadcastChannel('libre-webui-session');
        channel.postMessage({ type: 'signed-in' });
        channel.close();
      });
      await expect(page.getByTestId('home-page')).toBeVisible();
      await expect(page.getByTestId('encryption-key-value')).toHaveCount(0);
      return;
    }
    await page.getByRole('checkbox').check();
    await page.getByRole('button', { name: 'Continue to Libre WebUI' }).click();
    await expect(
      page.getByRole('heading', { name: 'Connect your models' })
    ).toBeVisible();
    await page.getByRole('button', { name: /Skip for now/ }).click();
    await expect(page.getByTestId('home-page')).toBeVisible();
    await expect(
      page.getByRole('heading', { name: 'Create Admin Account' })
    ).toHaveCount(0);
  });
}

for (const approvalRequired of [false, true]) {
  test(`ordinary cookie registration ${approvalRequired ? 'awaits approval' : 'signs in'}`, async ({
    page,
  }) => {
    const systemInfo = {
      requiresAuth: true,
      hasUsers: true,
      userCount: 1,
      signupEnabled: true,
      version: '0.46.3-e2e',
      turnstile: { enabled: false },
    };
    await mockLibreWebUiApi(page, { systemInfo });
    await page.route('**/api/auth/signup', route =>
      route.fulfill({
        json: {
          success: true,
          data: {
            user: {
              id: 'registered-user',
              username: 'registered',
              role: 'user',
            },
            systemInfo,
            ...(approvalRequired
              ? { approvalRequired: true }
              : {
                  session: {
                    transport: 'cookie',
                    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
                    idleTimeoutSeconds: null,
                    credentialExpiresAt: null,
                    bound: false,
                    binding: 'off',
                  },
                }),
          },
        },
      })
    );
    await page.goto('/login');
    await page.getByRole('button', { name: 'Sign up here' }).click();
    await page.getByLabel('Username', { exact: true }).fill('registered');
    await page
      .getByLabel('Password', { exact: true })
      .fill('Admin-test-pass-123!');
    await page
      .getByLabel('Confirm Password', { exact: true })
      .fill('Admin-test-pass-123!');
    await page
      .getByRole('button', { name: 'Create Account', exact: true })
      .click();
    if (approvalRequired) {
      await expect(page.getByTestId('signup-approval-pending')).toBeVisible();
      await expect(page.getByTestId('home-page')).toHaveCount(0);
    } else {
      await expect(page.getByTestId('home-page')).toBeVisible();
      await expect(page.getByTestId('signup-approval-pending')).toHaveCount(0);
    }
  });
}
