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

const systemInfo = {
  requiresAuth: true,
  hasUsers: true,
  userCount: 1,
  signupEnabled: true,
  version: '0.17.0-e2e',
  turnstile: { enabled: false },
};

for (const provider of ['github', 'huggingface', 'oidc']) {
  test(`${provider} remembers guarded destination only when sign-in starts`, async ({
    page,
  }) => {
    await mockLibreWebUiApi(page, { systemInfo });
    await page.route('**/auth/oauth/*/status', route =>
      route.fulfill({ json: { configured: true } })
    );
    await page.goto('/notes?view=all#saved');
    const label =
      provider === 'github'
        ? 'GitHub'
        : provider === 'huggingface'
          ? 'Hugging Face'
          : 'Single sign-on';
    const button = page.getByRole('button', { name: `Continue with ${label}` });
    await expect(button).toBeVisible();
    expect(
      await page.evaluate(() => sessionStorage.getItem('libre-webui:return-to'))
    ).toBeNull();
    await page.route(`**/auth/oauth/${provider}`, route =>
      route.fulfill({
        contentType: 'text/html',
        body: '<p>Provider sign-in</p>',
      })
    );
    await button.click();
    await expect(page.getByText('Provider sign-in')).toBeVisible();
    expect(
      await page.evaluate(() => sessionStorage.getItem('libre-webui:return-to'))
    ).toBe('/notes?view=all#saved');
    await page.route('**/auth/oauth/exchange', route =>
      route.fulfill({
        json: {
          success: true,
          data: {
            user: { id: 'e2e-user', username: 'e2e', role: 'user' },
            token: 'e2e-token',
            systemInfo,
          },
        },
      })
    );
    await page.goto('/?auth=success');
    await expect(page).toHaveURL(/\/notes\?view=all#saved$/);
    expect(
      await page.evaluate(() => sessionStorage.getItem('libre-webui:return-to'))
    ).toBeNull();
  });
}

for (const callback of ['/login', '/login?auth=error', '/?auth=success']) {
  test(`discard return destination after cancelled or failed sign-in: ${callback}`, async ({
    page,
  }) => {
    await mockLibreWebUiApi(page, { systemInfo });
    await page.goto('/login');
    await expect(
      page.getByRole('heading', { name: 'Welcome Back' })
    ).toBeVisible();
    await page.evaluate(() =>
      sessionStorage.setItem('libre-webui:return-to', '/notes')
    );
    await page.route('**/auth/oauth/exchange', route =>
      route.fulfill({ status: 401, json: { success: false } })
    );
    await page.goto(callback);
    await expect(
      page.getByRole('heading', { name: 'Welcome Back' })
    ).toBeVisible();
    expect(
      await page.evaluate(() => sessionStorage.getItem('libre-webui:return-to'))
    ).toBeNull();
  });
}
