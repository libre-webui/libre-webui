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
import test from 'node:test';
import type { ApiResponse } from '@/types';
import { createToolCatalogStore } from './composerToolCatalog';
import {
  DEFAULT_COMPOSER_TOOLS,
  composerToolsRequest,
  normalizeComposerTools,
  toggleDisabledId,
  type ComposerToolCatalog,
} from './composerTools';

const catalog: ComposerToolCatalog = {
  available: true,
  tools: [
    { name: 'web_search', sideEffect: false, source: 'builtin' },
    { name: 'read_note', sideEffect: false, source: 'builtin' },
    {
      name: 'petstore__addPet',
      sideEffect: true,
      source: 'openapi',
      serverId: 'srv-petstore',
      serverName: 'Petstore',
    },
    {
      name: 'weather__forecast',
      sideEffect: false,
      source: 'mcp',
      serverId: 'srv-weather',
      serverName: 'Weather',
    },
  ],
};

test('tools that are off send nothing', () => {
  assert.deepEqual(composerToolsRequest(DEFAULT_COMPOSER_TOOLS, catalog), {});
});

test('tools on with nothing deselected offers everything', () => {
  assert.deepEqual(
    composerToolsRequest({ ...DEFAULT_COMPOSER_TOOLS, enabled: true }, catalog),
    { tools: true }
  );
});

test('deselected entries narrow the turn to the rest of the catalog', () => {
  assert.deepEqual(
    composerToolsRequest(
      {
        enabled: true,
        disabledBuiltinTools: ['read_note'],
        disabledServerIds: ['srv-petstore'],
      },
      catalog
    ),
    {
      tools: true,
      toolSelection: {
        builtinTools: ['web_search'],
        serverIds: ['srv-weather'],
      },
    }
  );
});

test('a server added after the choice was saved starts selected', () => {
  const grown: ComposerToolCatalog = {
    ...catalog,
    tools: [
      ...catalog.tools,
      {
        name: 'git__log',
        sideEffect: false,
        source: 'mcp',
        serverId: 'srv-git',
        serverName: 'Git',
      },
    ],
  };
  assert.deepEqual(
    composerToolsRequest(
      {
        enabled: true,
        disabledBuiltinTools: [],
        disabledServerIds: ['srv-petstore'],
      },
      grown
    ),
    { tools: true, toolSelection: { serverIds: ['srv-weather', 'srv-git'] } }
  );
});

test('an unavailable deselected server still requires explicit allowed servers', () => {
  assert.deepEqual(
    composerToolsRequest(
      {
        enabled: true,
        disabledBuiltinTools: [],
        disabledServerIds: ['srv-offline'],
      },
      catalog
    ),
    {
      tools: true,
      toolSelection: { serverIds: ['srv-petstore', 'srv-weather'] },
    }
  );
});

test('no tools are sent without a usable catalog', () => {
  const on = { ...DEFAULT_COMPOSER_TOOLS, enabled: true };
  assert.deepEqual(composerToolsRequest(on, null), {});
  assert.deepEqual(
    composerToolsRequest(on, { available: false, tools: catalog.tools }),
    {}
  );
  assert.deepEqual(
    composerToolsRequest(on, { available: true, tools: [] }),
    {}
  );
});

test('toggling keeps ids the current catalog does not list', () => {
  const afterOff = toggleDisabledId(['srv-offline'], 'srv-petstore');
  assert.deepEqual(afterOff, ['srv-offline', 'srv-petstore']);
  assert.deepEqual(toggleDisabledId(afterOff, 'srv-petstore'), ['srv-offline']);
});

test('a saved selection is read defensively', () => {
  assert.deepEqual(normalizeComposerTools(undefined), DEFAULT_COMPOSER_TOOLS);
  assert.deepEqual(normalizeComposerTools('yes'), DEFAULT_COMPOSER_TOOLS);
  assert.deepEqual(
    normalizeComposerTools({
      enabled: 'true',
      disabledBuiltinTools: ['a', 'a', '', 7, 'x'.repeat(200)],
      disabledServerIds: 'srv',
    }),
    { enabled: false, disabledBuiltinTools: ['a'], disabledServerIds: [] }
  );
});

test('unavailable opt-outs send explicit empty lists for absent categories', () => {
  const value = {
    enabled: true,
    disabledBuiltinTools: ['offline_builtin'],
    disabledServerIds: ['srv-offline'],
  };
  assert.deepEqual(
    composerToolsRequest(value, {
      available: true,
      tools: [catalog.tools[0]!],
    }),
    {
      tools: true,
      toolSelection: { builtinTools: ['web_search'], serverIds: [] },
    }
  );
  assert.deepEqual(
    composerToolsRequest(value, {
      available: true,
      tools: [catalog.tools[2]!],
    }),
    {
      tools: true,
      toolSelection: { builtinTools: [], serverIds: ['srv-petstore'] },
    }
  );
  assert.deepEqual(value.disabledBuiltinTools, ['offline_builtin']);
  assert.deepEqual(value.disabledServerIds, ['srv-offline']);
});

const catalogHarness = () => {
  let epoch = 0;
  const pending: Array<{
    resolve: (value: ApiResponse<ComposerToolCatalog>) => void;
    reject: (error: Error) => void;
  }> = [];
  const store = createToolCatalogStore(
    () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
    () => epoch
  );
  return {
    store,
    pending,
    changeSession: () => {
      epoch += 1;
    },
  };
};

for (const failure of ['unsuccessful', 'missing-data', 'thrown'] as const) {
  test(`${failure} refresh clears cached tools and a later refresh recovers`, async () => {
    const { store, pending } = catalogHarness();
    const initial = store.getState().refresh();
    pending[0]!.resolve({ success: true, data: catalog });
    await initial;
    assert.deepEqual(store.getState().getCatalog(), catalog);

    const failed = store.getState().refresh();
    if (failure === 'thrown') pending[1]!.reject(new Error('offline'));
    else
      pending[1]!.resolve(
        failure === 'missing-data' ? { success: true } : { success: false }
      );
    await failed;
    assert.equal(store.getState().catalog, null);
    assert.deepEqual(
      composerToolsRequest(
        { ...DEFAULT_COMPOSER_TOOLS, enabled: true },
        store.getState().getCatalog()
      ),
      {}
    );

    const recovered = store.getState().refresh();
    pending[2]!.resolve({ success: true, data: catalog });
    await recovered;
    assert.deepEqual(store.getState().getCatalog(), catalog);
  });
}

test('an older successful refresh cannot undo a newer failed refresh', async () => {
  const { store, pending } = catalogHarness();
  const older = store.getState().refresh();
  const newer = store.getState().refresh();
  pending[1]!.resolve({ success: false });
  await newer;
  pending[0]!.resolve({ success: true, data: catalog });
  await older;
  assert.equal(store.getState().catalog, null);
});

test('an older failed refresh cannot clear a newer successful refresh', async () => {
  const { store, pending } = catalogHarness();
  const older = store.getState().refresh();
  const newer = store.getState().refresh();
  pending[1]!.resolve({ success: true, data: catalog });
  await newer;
  pending[0]!.reject(new Error('offline'));
  await older;
  assert.deepEqual(store.getState().getCatalog(), catalog);
});

test('a session change rejects cached and in-flight catalogs', async () => {
  const { store, pending, changeSession } = catalogHarness();
  const initial = store.getState().refresh();
  pending[0]!.resolve({ success: true, data: catalog });
  await initial;
  const stale = store.getState().refresh();
  changeSession();
  assert.equal(store.getState().getCatalog(), null);
  store.getState().invalidate();
  const current = store.getState().refresh();
  pending[2]!.resolve({ success: true, data: { available: false, tools: [] } });
  await current;
  pending[1]!.resolve({ success: true, data: catalog });
  await stale;
  assert.deepEqual(store.getState().getCatalog(), {
    available: false,
    tools: [],
  });
});

test('a response crossing a session change is discarded without invalidation', async () => {
  const { store, pending, changeSession } = catalogHarness();
  const stale = store.getState().refresh();
  changeSession();
  pending[0]!.resolve({ success: true, data: catalog });
  await stale;
  assert.equal(store.getState().getCatalog(), null);
  assert.equal(store.getState().catalog, null);
});
