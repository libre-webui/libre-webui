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
import { openSettingsModal } from './lib/settingsTab';

test('model catalog failures share one alert across concurrent refreshes and settings', async ({
  page,
}) => {
  await mockLibreWebUiApi(page, { models: [] });
  const failure = 'Failed to fetch available models from Ollama';
  let requests = 0;
  await page.route('**/api/ollama/models', async route => {
    requests += 1;
    await route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ success: false, error: failure }),
    });
  });
  await page.goto('/chat');
  await expect(
    page.getByRole('alert').filter({ hasText: failure }).first()
  ).toBeVisible();

  // Exercise the same public store action used by startup and provider changes,
  // and await completion rather than sampling before a refresh has settled.
  const refresh = () =>
    page.evaluate(async () => {
      const modulePath = '/src/store/chatStore.ts';
      const { useChatStore } = await import(/* @vite-ignore */ modulePath);
      await Promise.all([
        useChatStore.getState().loadModels(),
        useChatStore.getState().loadModels(),
      ]);
    });
  await refresh();
  await expect(
    page.getByRole('alert').filter({ hasText: failure })
  ).toHaveCount(1);
  const beforeSettings = requests;
  await openSettingsModal(page);
  await expect.poll(() => requests).toBeGreaterThan(beforeSettings);
  await refresh();
  await expect(
    page.getByRole('alert').filter({ hasText: failure })
  ).toHaveCount(1);
});
