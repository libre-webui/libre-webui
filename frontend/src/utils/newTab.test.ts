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
import assert from 'node:assert/strict';
import test from 'node:test';
import { openRouteInNewTab, opensInNewWindow } from './newTab';

const environment = (protocol: string, desktop?: object) => {
  const opened: unknown[][] = [];
  const asked: unknown[] = [];
  return {
    opened,
    asked,
    location: { protocol },
    open: (...call: unknown[]) => {
      opened.push(call);
      return null;
    },
    electronAPI: desktop,
    openWindow: (address: unknown) => {
      asked.push(address);
    },
  };
};

test('a browser opens the route in a new tab, with no way back', () => {
  const browser = environment('https:');
  openRouteInNewTab('/c/abc', browser);
  assert.deepEqual(browser.opened, [
    ['/c/abc', '_blank', 'noopener,noreferrer'],
  ]);
});

test('the desktop app is asked for a window instead of opening one', () => {
  const desktop = environment('http:');
  desktop.electronAPI = { openWindow: desktop.openWindow };
  openRouteInNewTab('/work/7', desktop);
  assert.deepEqual(desktop.asked, ['/work/7']);
  assert.deepEqual(desktop.opened, [], 'window.open is not used as well');
});

test('the bundled desktop copy asks for its hash route', () => {
  const bundled = environment('file:');
  bundled.electronAPI = { openWindow: bundled.openWindow };
  openRouteInNewTab('/c/abc', bundled);
  assert.deepEqual(bundled.asked, ['#/c/abc']);
  assert.deepEqual(bundled.opened, []);
});

test('a desktop app without the call falls back to the browser way', () => {
  const older = environment('file:', { isElectron: true });
  openRouteInNewTab('/c/abc', older);
  assert.deepEqual(older.opened, [
    ['#/c/abc', '_blank', 'noopener,noreferrer'],
  ]);

  const odd = environment('https:', { openWindow: 'not a function' });
  openRouteInNewTab('/c/abc', odd);
  assert.deepEqual(odd.opened, [['/c/abc', '_blank', 'noopener,noreferrer']]);
});

test('the action is a window only where the desktop app opens one', () => {
  assert.equal(opensInNewWindow({}), false, 'a browser opens a tab');
  assert.equal(opensInNewWindow({ electronAPI: { openWindow() {} } }), true);
  // An older desktop app opens nothing new itself, so the label stays.
  assert.equal(opensInNewWindow({ electronAPI: {} }), false);
  assert.equal(
    opensInNewWindow({
      electronAPI: { openWindow: 'not a function' } as object,
    }),
    false
  );
});
