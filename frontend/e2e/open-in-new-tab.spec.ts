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

const createdAt = Date.now();
const session = {
  id: 'beside-garden',
  title: 'Garden planning beside the current chat',
  model: 'llama3.2:3b',
  messages: [],
  createdAt,
  updatedAt: createdAt,
};

const chooseFromChatMenu = async (page: Page, action: string) => {
  const sidebar = page.getByTestId('sidebar');
  const chat = sidebar.getByRole('button', {
    name: session.title,
    exact: true,
  });
  await chat.focus();
  await page.keyboard.press('Tab');
  await expect(sidebar.getByTestId('sidebar-session-actions')).toBeFocused();
  await page.keyboard.press('Enter');
  const menu = page.getByTestId('sidebar-session-menu');
  // The action carries one name or the other, never both.
  await expect(
    menu.getByRole('menuitem', { name: /^Open in new / })
  ).toHaveCount(1);
  await menu.getByRole('menuitem', { name: action, exact: true }).click();
};

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('i18nextLng', 'en'));
});

test('a chat opens in a new browser tab', async ({ page, context }) => {
  await mockLibreWebUiApi(page, { sessions: [session] });
  await page.goto('/chat');

  const opened = context.waitForEvent('page');
  await chooseFromChatMenu(page, 'Open in new tab');
  const tab = await opened;
  await expect(tab).toHaveURL(/\/c\/beside-garden$/);
  // The new tab holds no handle on the one it came from.
  expect(await tab.evaluate(() => window.opener)).toBeNull();
  await tab.close();
  await expect(page).toHaveURL(/\/chat$/);
});

test('the desktop app is asked for a window, and the action says so', async ({
  page,
  context,
}) => {
  // What the desktop app's preload gives the page.
  await page.addInitScript(() => {
    const asked: string[] = [];
    Object.assign(window, {
      desktopAsked: asked,
      electronAPI: {
        isElectron: true,
        openWindow: (address: string) => {
          asked.push(address);
        },
      },
    });
  });
  await mockLibreWebUiApi(page, { sessions: [session] });
  await page.goto('/chat');

  await chooseFromChatMenu(page, 'Open in new window');
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { desktopAsked: string[] }).desktopAsked
      )
    )
    .toEqual(['/c/beside-garden']);
  expect(context.pages()).toHaveLength(1);
  await expect(page).toHaveURL(/\/chat$/);
});
