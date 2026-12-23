/*
 * Libre WebUI
 * Copyright (C) 2025 Kroonen AI, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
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

const standupPrompt = {
  id: 'prompt-standup',
  slug: 'standup',
  title: 'Daily standup',
  description: 'Turns yesterday into a standup update',
  content: 'Write a standup update covering yesterday, today and blockers.',
  variables: [],
  tags: ['work'],
  version: 1,
  createdAt: 1_770_000_000_000,
  updatedAt: 1_770_000_000_000,
  ownerUserId: 'e2e-user',
};

test('the composer offers prompts on slash and inserts rendered content', async ({
  page,
}) => {
  await mockLibreWebUiApi(page, {
    sessions: [
      {
        id: 'composer-session',
        title: 'Composer',
        model: 'llama3.2:3b',
        createdAt: 1_770_000_000_000,
        updatedAt: 1_770_000_000_000,
        messages: [],
      },
    ],
  });
  await page.addInitScript(() => {
    localStorage.setItem('i18nextLng', 'en');
    localStorage.setItem('auth-token', 'e2e-token');
  });

  let promptListRequests = 0;
  await page.route(/\/api\/prompts(?:\/.*)?$/, async route => {
    promptListRequests += 1;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, data: [standupPrompt] }),
    });
  });

  // ChatInput, and with it the command menus, only mounts inside a session.
  await page.goto('/c/composer-session');
  const composer = page.locator('textarea[rows="1"][dir="auto"]');
  await expect(composer).toBeVisible();

  // The menu only exists once the draft opens with a slash.
  await expect(page.getByTestId('composer-suggestions')).toHaveCount(0);

  await composer.fill('/');
  const menu = page.getByTestId('composer-suggestions');
  await expect(menu).toBeVisible();
  await expect(menu).toContainText('/standup');
  await expect(menu).toContainText(standupPrompt.title);
  expect(promptListRequests).toBeGreaterThan(0);

  await menu.getByRole('option', { name: /Daily standup/ }).click();

  // A prompt with no variables goes straight into the draft.
  await expect(page.getByTestId('composer-suggestions')).toHaveCount(0);
  await expect(composer).toHaveValue(standupPrompt.content);
});

test('the welcome composer offers prompts on slash too', async ({ page }) => {
  await mockLibreWebUiApi(page, { sessions: [] });
  await page.addInitScript(() => {
    localStorage.setItem('i18nextLng', 'en');
    localStorage.setItem('auth-token', 'e2e-token');
  });
  await page.route(/\/api\/prompts(?:\/.*)?$/, async route => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, data: [standupPrompt] }),
    });
  });

  // A brand-new chat starts on the welcome screen, which has its own
  // composer — the command menus must work there as well.
  await page.goto('/chat');
  const composer = page.locator('textarea[rows="1"]').first();
  await expect(composer).toBeVisible();

  await composer.fill('/stand');
  const menu = page.getByTestId('composer-suggestions');
  await expect(menu).toBeVisible();
  await expect(menu).toContainText('/standup');

  await menu.getByRole('option', { name: /Daily standup/ }).click();
  await expect(composer).toHaveValue(standupPrompt.content);
});

const toolCatalog = {
  available: true,
  tools: [
    { name: 'web_search', sideEffect: false, source: 'builtin' },
    {
      name: 'petstore__addPet',
      sideEffect: true,
      source: 'openapi',
      serverId: 'srv-petstore',
      serverName: 'Petstore',
    },
  ],
};

test('the tool picker narrows a turn before it is sent', async ({ page }) => {
  await mockLibreWebUiApi(page, {
    sessions: [
      {
        id: 'picker-session',
        title: 'Picker',
        model: 'llama3.2:3b',
        createdAt: 1_770_000_000_000,
        updatedAt: 1_770_000_000_000,
        messages: [],
      },
    ],
  });
  await page.addInitScript(() => {
    localStorage.setItem('i18nextLng', 'en');
    localStorage.setItem('auth-token', 'e2e-token');
  });
  await page.route(/\/api\/tools\/catalog$/, async route => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, data: toolCatalog }),
    });
  });

  await page.goto('/c/picker-session');
  const button = page.getByTestId('composer-tools-button');
  await expect(button).toBeVisible();

  await button.click();
  const menu = page.getByTestId('composer-tools-menu');
  await expect(menu).toBeVisible();
  await expect(menu).toContainText('web_search');
  await expect(menu).toContainText('Petstore');

  // Turn tools on, then narrow the turn to the built-ins only.
  await page.getByTestId('composer-tools-enable').check();
  await menu
    .locator('label', { hasText: 'Petstore' })
    .getByTestId('composer-tool-option')
    .uncheck();
  await expect(button).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');

  const composer = page.locator('textarea[rows="1"][dir="auto"]');
  await composer.fill('What is new today?');
  await composer.press('Enter');

  await expect
    .poll(async () =>
      page.evaluate(() => {
        const sent = (
          window as unknown as {
            __libreChatStreams?: Array<{
              tools?: boolean;
              toolSelection?: { serverIds?: string[] };
            }>;
          }
        ).__libreChatStreams;
        return sent?.at(-1) ?? null;
      })
    )
    .toMatchObject({ tools: true, toolSelection: { serverIds: [] } });
});

test('the tool picker saves its selection to the account', async ({ page }) => {
  await mockLibreWebUiApi(page, {
    sessions: [
      {
        id: 'saved-picker-session',
        title: 'Saved picker',
        model: 'llama3.2:3b',
        createdAt: 1_770_000_000_000,
        updatedAt: 1_770_000_000_000,
        messages: [],
      },
    ],
    // A server that is not in the catalog right now was unticked earlier.
    preferences: {
      composerTools: {
        enabled: false,
        disabledBuiltinTools: [],
        disabledServerIds: ['srv-offline'],
      },
    },
  });
  await page.addInitScript(() => {
    localStorage.setItem('i18nextLng', 'en');
    localStorage.setItem('auth-token', 'e2e-token');
  });
  await page.route(/\/api\/tools\/catalog$/, async route => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, data: toolCatalog }),
    });
  });

  await page.goto('/c/saved-picker-session');
  const button = page.getByTestId('composer-tools-button');
  await expect(button).toHaveAttribute('aria-pressed', 'false');
  await button.click();

  const enabledSave = page.waitForRequest(
    request =>
      request.url().endsWith('/api/preferences') &&
      request.method() === 'PUT' &&
      request.postDataJSON().composerTools?.enabled === true
  );
  await page.getByTestId('composer-tools-enable').check();
  await enabledSave;

  // Unticking a server is saved too, and the unavailable one keeps its state.
  const selectionSave = page.waitForRequest(
    request =>
      request.url().endsWith('/api/preferences') &&
      request.method() === 'PUT' &&
      (request.postDataJSON().composerTools?.disabledServerIds ?? []).includes(
        'srv-petstore'
      )
  );
  await page
    .getByTestId('composer-tools-menu')
    .locator('label', { hasText: 'Petstore' })
    .getByTestId('composer-tool-option')
    .uncheck();
  expect((await selectionSave).postDataJSON().composerTools).toEqual({
    enabled: true,
    disabledBuiltinTools: [],
    disabledServerIds: ['srv-offline', 'srv-petstore'],
  });
});

test('a saved tool selection is back in a new chat and after a reload', async ({
  page,
}) => {
  await mockLibreWebUiApi(page, {
    sessions: [
      {
        id: 'restored-picker-session',
        title: 'Restored picker',
        model: 'llama3.2:3b',
        createdAt: 1_770_000_000_000,
        updatedAt: 1_770_000_000_000,
        messages: [],
      },
    ],
    preferences: {
      composerTools: {
        enabled: true,
        disabledBuiltinTools: [],
        disabledServerIds: ['srv-petstore'],
      },
    },
  });
  await page.addInitScript(() => {
    localStorage.setItem('i18nextLng', 'en');
    localStorage.setItem('auth-token', 'e2e-token');
  });
  await page.route(/\/api\/tools\/catalog$/, async route => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, data: toolCatalog }),
    });
  });

  const expectRestored = async () => {
    const button = page.getByTestId('composer-tools-button');
    await expect(button).toHaveAttribute('aria-pressed', 'true');
    await button.click();
    const menu = page.getByTestId('composer-tools-menu');
    await expect(page.getByTestId('composer-tools-enable')).toBeChecked();
    await expect(
      menu
        .locator('label', { hasText: 'Petstore' })
        .getByTestId('composer-tool-option')
    ).not.toBeChecked();
    await expect(
      menu
        .locator('label', { hasText: 'web_search' })
        .getByTestId('composer-tool-option')
    ).toBeChecked();
    await page.keyboard.press('Escape');
    await button.click();
  };

  // The welcome composer of a brand-new chat.
  await page.goto('/chat');
  await expectRestored();

  // An existing chat, then the same chat after a reload.
  await page.goto('/c/restored-picker-session');
  await expectRestored();
  await page.reload();
  await expectRestored();

  // The saved selection is what the next message is sent with.
  const composer = page.locator('textarea[rows="1"][dir="auto"]');
  await composer.fill('What is new today?');
  await composer.press('Enter');
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const sent = (
          window as unknown as {
            __libreChatStreams?: Array<{
              tools?: boolean;
              toolSelection?: { serverIds?: string[] };
            }>;
          }
        ).__libreChatStreams;
        return sent?.at(-1) ?? null;
      })
    )
    .toMatchObject({ tools: true, toolSelection: { serverIds: [] } });
});

test('a failed refresh disables tools until the picker recovers on focus', async ({
  page,
}) => {
  const sessionId = 'catalog-refresh';
  await mockLibreWebUiApi(page, {
    sessions: [
      {
        id: sessionId,
        title: 'Refresh',
        model: 'llama3.2:3b',
        createdAt: 1_770_000_000_000,
        updatedAt: 1_770_000_000_000,
        messages: [],
      },
    ],
    preferences: {
      composerTools: {
        enabled: true,
        disabledBuiltinTools: [],
        disabledServerIds: ['srv-petstore'],
      },
    },
  });
  let offline = false;
  await page.route('**/api/tools/catalog', route =>
    offline
      ? route.fulfill({ status: 503, json: { success: false } })
      : route.fulfill({ json: { success: true, data: toolCatalog } })
  );
  await page.goto(`/c/${sessionId}`);
  const button = page.getByTestId('composer-tools-button');
  await expect(button).toHaveAttribute('aria-pressed', 'true');
  offline = true;
  await button.click();
  await expect(button).toBeHidden();

  const composer = page.getByPlaceholder('Send a message');
  await composer.fill('Send without tools');
  await composer.press('Enter');
  await expect
    .poll(() =>
      page.evaluate(() => {
        const { __libreChatStreams } = window as unknown as {
          __libreChatStreams?: Array<{
            tools: boolean;
            toolSelection?: unknown;
          }>;
        };
        const turn = __libreChatStreams?.at(-1);
        return turn && [turn.tools, 'toolSelection' in turn];
      })
    )
    .toEqual([false, false]);

  offline = false;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(button).toHaveAttribute('aria-pressed', 'true');
  await expect(button).toHaveAttribute('aria-expanded', 'false');
  await button.click();
  await expect(
    page
      .getByTestId('composer-tools-menu')
      .locator('label', { hasText: 'Petstore' })
      .getByTestId('composer-tool-option')
  ).not.toBeChecked();
});

test('the tool picker fits a short viewport and scrolls its options', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 520 });
  await mockLibreWebUiApi(page, {
    sessions: [
      {
        id: 'short-session',
        title: 'Short',
        model: 'llama3.2:3b',
        createdAt: 1_770_000_000_000,
        updatedAt: 1_770_000_000_000,
        messages: [],
      },
    ],
  });
  await page.addInitScript(() => {
    localStorage.setItem('i18nextLng', 'en');
    localStorage.setItem('auth-token', 'e2e-token');
  });
  const tallCatalog = {
    ...toolCatalog,
    tools: [
      ...Array.from({ length: 30 }, (_, index) => ({
        name: `builtin_tool_${index}`,
        sideEffect: false,
        source: 'builtin',
      })),
      ...toolCatalog.tools,
    ],
  };
  await page.route(/\/api\/tools\/catalog$/, async route => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, data: tallCatalog }),
    });
  });

  await page.goto('/c/short-session');
  const button = page.getByTestId('composer-tools-button');
  await expect(button).toBeVisible();
  await button.click();
  const menu = page.getByTestId('composer-tools-menu');
  await expect(menu).toBeVisible();

  // The whole menu stays on screen, above the trigger, and its top row is
  // really reachable (not clipped by the chat pane under the tab bar).
  const box = await menu.boundingBox();
  const trigger = await button.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.y + box!.height).toBeLessThanOrEqual(trigger!.y);
  // The chat pane (main) clips its overflow under the tab bar, so the menu
  // must start below the pane's top edge, not merely below the viewport's.
  const pane = await page.locator('main').first().boundingBox();
  expect(box!.y).toBeGreaterThanOrEqual(pane!.y);

  // The option list scrolls inside while the toggle and hint stay visible.
  const options = page.getByTestId('composer-tools-options');
  const scrolls = await options.evaluate(
    element => element.scrollHeight > element.clientHeight + 1
  );
  expect(scrolls).toBe(true);
  await expect(page.getByTestId('composer-tools-enable')).toBeVisible();
  await expect(menu).toContainText('Side-effecting calls');
});

test('the welcome composer offers the tool picker too', async ({ page }) => {
  await mockLibreWebUiApi(page, { sessions: [] });
  await page.addInitScript(() => {
    localStorage.setItem('i18nextLng', 'en');
    localStorage.setItem('auth-token', 'e2e-token');
  });
  await page.route(/\/api\/tools\/catalog$/, async route => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, data: toolCatalog }),
    });
  });

  await page.goto('/chat');
  const button = page.getByTestId('composer-tools-button');
  await expect(button).toBeVisible();
  await button.click();
  await expect(page.getByTestId('composer-tools-menu')).toBeVisible();
  await expect(page.getByTestId('composer-tools-menu')).toContainText(
    'Petstore'
  );
});

test('a bare slash with an empty library points at the settings panel', async ({
  page,
}) => {
  await mockLibreWebUiApi(page, { sessions: [] });
  await page.addInitScript(() => {
    localStorage.setItem('i18nextLng', 'en');
    localStorage.setItem('auth-token', 'e2e-token');
  });
  await page.route(/\/api\/prompts(?:\/.*)?$/, async route => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, data: [] }),
    });
  });

  await page.goto('/chat');
  const composer = page.locator('textarea[rows="1"]').first();
  await expect(composer).toBeVisible();

  await composer.fill('/');
  const empty = page.getByTestId('composer-suggestions-empty');
  await expect(empty).toBeVisible();
  await expect(empty).toContainText('Settings');
});
