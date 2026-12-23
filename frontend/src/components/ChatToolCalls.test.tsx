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
import { renderToStaticMarkup } from 'react-dom/server';
import { ChatToolCallList } from './ChatToolCalls';
import type { ChatToolCall } from '@/types';

const call = (
  id: string,
  status: ChatToolCall['status'],
  name = `tool_${id}`
): ChatToolCall => ({
  id,
  name,
  arguments: '{}',
  source: 'mcp',
  sideEffect: false,
  status,
});

const count = (html: string, testId: string) =>
  html.split(`data-testid="${testId}"`).length - 1;

test('every call gets a card while tool activity is shown', () => {
  const html = renderToStaticMarkup(
    <ChatToolCallList
      calls={[
        call('a', 'running'),
        call('b', 'succeeded'),
        call('c', 'failed'),
      ]}
    />
  );
  assert.equal(count(html, 'tool-call-card'), 3);
  assert.equal(count(html, 'tool-call-running-line'), 0);
});

test('quiet mode drops finished calls and keeps a line for running ones', () => {
  const html = renderToStaticMarkup(
    <ChatToolCallList
      quiet
      calls={[
        call('a', 'succeeded', 'search_done'),
        call('b', 'running', 'search_live'),
        call('c', 'cancelled', 'search_cancelled'),
        call('d', 'awaiting_approval', 'search_waiting'),
      ]}
    />
  );
  assert.equal(count(html, 'tool-call-card'), 0);
  assert.equal(count(html, 'tool-call-running-line'), 1);
  assert.match(html, /search_live/);
  assert.doesNotMatch(html, /search_done|search_cancelled|search_waiting/);
});

test('quiet mode still shows failed and denied calls as cards', () => {
  const html = renderToStaticMarkup(
    <ChatToolCallList
      quiet
      calls={[
        call('a', 'succeeded', 'went_fine'),
        call('b', 'failed', 'went_wrong'),
        call('c', 'denied', 'was_denied'),
      ]}
    />
  );
  assert.equal(count(html, 'tool-call-card'), 2);
  assert.match(html, /went_wrong/);
  assert.match(html, /was_denied/);
  assert.doesNotMatch(html, /went_fine/);
});

test('quiet mode renders nothing when every call succeeded', () => {
  const html = renderToStaticMarkup(
    <ChatToolCallList quiet calls={[call('a', 'succeeded')]} />
  );
  assert.equal(html, '');
});
