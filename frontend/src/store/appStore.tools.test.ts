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
import { registerHooks } from 'node:module';
import test, { beforeEach } from 'node:test';
import type { ApiResponse, UserPreferences } from '@/types';

type Reply = ApiResponse<UserPreferences>;
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => {
    resolve = done;
  });
  return { promise, resolve };
};

const writes: Partial<UserPreferences>[] = [];
let read: () => Promise<Reply>;
let write: () => Promise<Reply>;
const storage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
};
Object.defineProperty(globalThis, 'localStorage', { value: storage });
Object.defineProperty(globalThis, 'window', {
  value: { location: { hostname: 'localhost' }, localStorage: storage },
});
Object.defineProperty(globalThis, '__toolPreferenceApi', {
  value: {
    getPreferences: () => read(),
    updatePreferences: (patch: Partial<UserPreferences>) => {
      writes.push(patch);
      return write();
    },
  },
});
const mockApi =
  'data:text/javascript,' +
  encodeURIComponent(
    'export const preferencesApi = globalThis.__toolPreferenceApi'
  );
registerHooks({
  resolve(specifier, context, nextResolve) {
    return specifier === '@/utils/api'
      ? { url: mockApi, shortCircuit: true }
      : nextResolve(specifier, context);
  },
});

const { useAppStore } = await import('./appStore');
const { session } = await import('@/utils/api/session');
const store = useAppStore.getState;
const selection = (disabledServerIds: string[]) => ({
  enabled: true,
  disabledBuiltinTools: [],
  disabledServerIds,
});

beforeEach(() => {
  store().clearUserState();
  session.acceptSignIn({ token: 'test-account' });
  writes.length = 0;
  read = async () => ({ success: true });
  write = async () => ({ success: true });
});

const holdFirstWrite = () => {
  const started = deferred<void>();
  const response = deferred<Reply>();
  write = () => {
    started.resolve();
    write = async () => ({ success: true });
    return response.promise;
  };
  return { started: started.promise, finish: response.resolve };
};

test('rapid picker edits stay optimistic and only the latest queued selection follows the active save', async () => {
  const first = holdFirstWrite();
  const save = store().updateToolPreference;
  const enabled = save('composerTools', selection([]));
  await first.started;
  const middle = save('composerTools', selection(['a']));
  const latest = save('composerTools', selection(['a', 'b']));
  assert.deepEqual(store().preferences.composerTools, selection(['a', 'b']));
  await save('showToolActivity', false);
  assert.deepEqual(writes, [
    { composerTools: selection([]) },
    { showToolActivity: false },
  ]);
  first.finish({ success: true });
  await Promise.all([enabled, middle, latest]);
  assert.deepEqual(writes.slice(2), [{ composerTools: selection(['a', 'b']) }]);
});

test('the activity switch saves in order even if the earlier request fails', async () => {
  const first = holdFirstWrite();
  const off = store().updateToolPreference('showToolActivity', false);
  await first.started;
  const on = store().updateToolPreference('showToolActivity', true);
  assert.equal(store().preferences.showToolActivity, true);
  first.finish({ success: false, error: 'Offline' });
  await Promise.all([off, on]);
  assert.deepEqual(writes, [
    { showToolActivity: false },
    { showToolActivity: true },
  ]);
  write = async () => ({ success: false, error: 'Offline' });
  await assert.rejects(
    store().updateToolPreference('showToolActivity', false),
    /Offline/
  );
});

test('an unrelated snapshot cannot replace tool preferences, but a fresh load can', async () => {
  const older = {
    ...store().preferences,
    showUsername: true,
    composerTools: selection([]),
    showToolActivity: true,
  };
  await store().updateToolPreference('composerTools', selection(['a']));
  await store().updateToolPreference('showToolActivity', false);
  store().setPreferences(older);
  assert.equal(store().preferences.showUsername, true);
  assert.equal(store().preferences.showToolActivity, false);
  assert.deepEqual(store().preferences.composerTools, selection(['a']));
  read = async () => ({ success: true, data: older });
  await store().loadPreferences();
  assert.equal(store().preferences.showToolActivity, true);
  assert.deepEqual(store().preferences.composerTools, selection([]));
});

test('a read started during one save and before another cannot undo either edit', async () => {
  const snapshot = {
    ...store().preferences,
    composerTools: selection([]),
    showToolActivity: true,
    showUsername: true,
  };
  const first = holdFirstWrite();
  const picker = store().updateToolPreference(
    'composerTools',
    selection(['a'])
  );
  await first.started;
  const started = deferred<void>();
  const stale = deferred<Reply>();
  read = () => {
    started.resolve();
    return stale.promise;
  };
  const loading = store().loadPreferences();
  await started.promise;
  first.finish({ success: true });
  await picker;
  await store().updateToolPreference('showToolActivity', false);
  stale.resolve({ success: true, data: snapshot });
  await loading;
  assert.equal(store().preferences.showToolActivity, false);
  assert.deepEqual(store().preferences.composerTools, selection(['a']));
  assert.equal(store().preferences.showUsername, true);
});

test('a new account can save while the previous account has a queued edit', async () => {
  const first = holdFirstWrite();
  const old = store().updateToolPreference('composerTools', selection([]));
  await first.started;
  const queued = store().updateToolPreference(
    'composerTools',
    selection(['a'])
  );
  store().clearUserState();
  session.acceptSignIn({ token: 'next-account' });
  await store().updateToolPreference('composerTools', selection(['b']));
  first.finish({ success: false, error: 'Old session' });
  await Promise.all([old, queued]);
  assert.deepEqual(writes, [
    { composerTools: selection([]) },
    { composerTools: selection(['b']) },
  ]);
  assert.deepEqual(store().preferences.composerTools, selection(['b']));
});
