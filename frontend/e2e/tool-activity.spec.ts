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

const baseTimestamp = Date.now() - 60_000;

const toolCall = (
  id: string,
  name: string,
  status: 'succeeded' | 'failed'
) => ({
  id,
  name,
  arguments: '{"query":"weather"}',
  source: 'mcp' as const,
  serverName: 'Weather',
  sideEffect: false,
  status,
  resultPreview: status === 'failed' ? 'upstream timeout' : '{"ok":true}',
  isError: status === 'failed',
});

const session = {
  id: 'tool-activity-session',
  title: 'Tool activity',
  model: 'llama3.2:3b',
  messages: [
    {
      id: 'tool-activity-user',
      role: 'user' as const,
      content: 'What is the weather?',
      timestamp: baseTimestamp,
    },
    {
      id: 'tool-activity-assistant',
      role: 'assistant' as const,
      content: 'The forecast lookup worked, the radar one did not.',
      timestamp: baseTimestamp + 1_000,
      model: 'llama3.2:3b',
      providerMetadata: {
        toolCalls: [
          toolCall('call-ok', 'weather__forecast', 'succeeded'),
          toolCall('call-bad', 'weather__radar', 'failed'),
        ],
      },
    },
  ],
  createdAt: baseTimestamp,
  updatedAt: baseTimestamp + 1_000,
};

test('turning tool activity off hides finished tool cards but keeps failures', async ({
  page,
}) => {
  await mockLibreWebUiApi(page, { sessions: [session] });
  await page.goto(`/c/${session.id}`);

  // On by default: every call the reply made has its card.
  const cards = page.getByTestId('tool-call-card');
  await expect(cards).toHaveCount(2);
  await expect(cards.first()).toContainText('weather__forecast');

  await page.evaluate(() => {
    document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: ',',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      })
    );
  });
  await expect(page.getByTestId('settings-modal-panel')).toBeVisible();
  const toggle = page.getByTestId('show-tool-activity-toggle');
  await expect(toggle).toHaveAccessibleName('Show tool activity');
  await expect(toggle).toBeChecked();

  const preferenceSave = page.waitForRequest(
    request =>
      request.url().endsWith('/api/preferences') &&
      request.method() === 'PUT' &&
      request.postDataJSON().showToolActivity === false
  );
  await toggle.locator('..').click();
  await preferenceSave;
  await expect(toggle).not.toBeChecked();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('settings-modal-panel')).toBeHidden();

  // The successful call is gone; the failed one still explains the reply.
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText('weather__radar');
  await expect(page.getByText('weather__forecast')).toHaveCount(0);
  await expect(
    page.getByText('The forecast lookup worked, the radar one did not.')
  ).toBeVisible();
});

test('a saved preference keeps tool cards hidden on load', async ({ page }) => {
  await mockLibreWebUiApi(page, {
    sessions: [session],
    preferences: { showToolActivity: false },
  });
  await page.goto(`/c/${session.id}`);

  await expect(
    page.getByText('The forecast lookup worked, the radar one did not.')
  ).toBeVisible();
  await expect(page.getByTestId('tool-call-card')).toHaveCount(1);
  await expect(page.getByTestId('tool-call-card')).toContainText(
    'weather__radar'
  );
});
