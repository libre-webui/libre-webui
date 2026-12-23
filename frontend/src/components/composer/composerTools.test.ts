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

test('a deselected server that is unavailable is ignored, not sent', () => {
  assert.deepEqual(
    composerToolsRequest(
      {
        enabled: true,
        disabledBuiltinTools: [],
        disabledServerIds: ['srv-offline'],
      },
      catalog
    ),
    { tools: true }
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
