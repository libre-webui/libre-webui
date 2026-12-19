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
import test, { afterEach } from 'node:test';
import { parseArtifacts } from './artifactParser';

const hostile = 'Report <img src=x onerror=globalThis.__artifactTitleRan=true>';
const message = (title: string): string =>
  `<artifact type="html" title="${title}"><button>Run</button></artifact>`;

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'document');
  Reflect.deleteProperty(globalThis, 'DOMParser');
  Reflect.deleteProperty(globalThis, '__artifactTitleRan');
});

test('a title written by a model is never parsed into the live page', () => {
  const touched: string[] = [];
  // Any use of the page's own document to parse the title is the flaw: an
  // element created there starts loading images and runs their handlers.
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: new Proxy(
      {},
      {
        get: (_target, property) => {
          touched.push(String(property));
          throw new Error(`document.${String(property)} must not be used`);
        },
      }
    ),
  });
  const parsedInputs: Array<{ text: string; type: string }> = [];
  class InertParser {
    parseFromString(text: string, type: string) {
      parsedInputs.push({ text, type });
      return { body: { textContent: 'Report ' } };
    }
  }
  Object.defineProperty(globalThis, 'DOMParser', {
    configurable: true,
    value: InertParser,
  });

  const result = parseArtifacts(message(hostile));
  assert.equal(result.artifacts.length, 1);
  assert.equal(result.artifacts[0].title, 'Report');
  assert.deepEqual(touched, []);
  assert.deepEqual(parsedInputs, [{ text: hostile, type: 'text/html' }]);
  assert.equal(
    (globalThis as { __artifactTitleRan?: boolean }).__artifactTitleRan,
    undefined
  );
});

test('without a DOM the title is reduced to its text', () => {
  const result = parseArtifacts(message(hostile));
  assert.equal(result.artifacts.length, 1);
  assert.equal(result.artifacts[0].title.includes('<'), false);
  assert.equal(result.artifacts[0].title.includes('onerror'), false);
  assert.match(result.artifacts[0].title, /^Report/);
});
