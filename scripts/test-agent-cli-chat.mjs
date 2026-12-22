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
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Agents are disabled by default; these tests exercise the persisted
// admin opt-in against a throwaway database.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'libre-agent-cli-'));
const previousDataDir = process.env.DATA_DIR;
process.env.DATA_DIR = dataDir;
process.env.ENCRYPTION_KEY ||= '0'.repeat(64);
// This suite tests CLI model lists independently of host engine settings.
process.env.LIBRE_STRANDS_ACCESS = 'disabled';
delete process.env.AGENT_CLI_MODELS_ENABLED;

const distUrl = name =>
  pathToFileURL(path.join(__dirname, '..', 'backend', 'dist', name)).href;
const serviceUrl = distUrl(path.join('services', 'agentCliService.js'));

const {
  AGENT_CLI_DEFINITIONS,
  parseOpencodeLine,
  parsePiLine,
  parseClaudeLine,
  parseCodexLine,
  parseKiroLine,
  parseMuseLine,
  default: agentCliService,
} = await import(serviceUrl);
const { agentCliTokenUsage } = await import(
  distUrl('services/agentCliUsage.js')
);
const {
  getAgentCliModelsEnabled,
  setAgentCliModelsEnabled,
  agentCliModelsEnabledLockedByEnv,
} = await import(distUrl(path.join('services', 'agentAccessService.js')));
const { closeDatabase } = await import(distUrl('db.js'));

// The feature ships disabled; opt in for the tests that list models.
assert.equal(await getAgentCliModelsEnabled(), false);
await setAgentCliModelsEnabled(true);

after(() => {
  closeDatabase();
  if (previousDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = previousDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const collect = () => {
  const chunks = [];
  return {
    chunks,
    queue: { push: chunk => chunks.push(chunk) },
    state: { emittedContent: false, itemErrors: [], partTextLengths: {} },
  };
};

const definition = id =>
  AGENT_CLI_DEFINITIONS.find(candidate => candidate.id === id);

test('every agent CLI passes an explicit model through to its argv', () => {
  assert.deepEqual(definition('claude-code').buildArgs('opus').slice(-2), [
    '--model',
    'opus',
  ]);
  assert.deepEqual(definition('codex').buildArgs('gpt-5.4').slice(-3), [
    '-m',
    'gpt-5.4',
    '-',
  ]);
  assert.deepEqual(
    definition('opencode').buildArgs('openai/gpt-5.4').slice(-2),
    ['-m', 'openai/gpt-5.4']
  );
  assert.deepEqual(definition('pi').buildArgs('provider/model').slice(-2), [
    '--model',
    'provider/model',
  ]);
  assert.deepEqual(
    definition('kiro').buildArgs('claude-sonnet-4.6').slice(-2),
    ['--model', 'claude-sonnet-4.6']
  );
  assert.deepEqual(definition('muse').buildArgs('muse-spark-1.3').slice(-2), [
    '--model',
    'muse-spark-1.3',
  ]);
});

test('muse runs headless with approvals off and its own sandbox on', () => {
  const muse = definition('muse');
  const args = muse.buildArgs();
  assert.deepEqual(args.slice(0, 3), ['exec', '--json', '--no-session-log']);
  const approval = args.indexOf('--approval-mode');
  assert.deepEqual(args.slice(approval, approval + 2), [
    '--approval-mode',
    'never',
  ]);
  assert.ok(!args.includes('--yolo'), 'the host run keeps its sandbox');
  assert.equal(muse.promptFileOption, '--prompt-file');
  assert.equal(muse.scratchWorkspace, true);
  assert.ok(
    !muse.modelOptions.some(option => option.id === 'muse-spark-1.1'),
    'Spark 1.1 is available only through the Meta API'
  );
  assert.deepEqual(
    muse.modelOptions.map(option => option.id),
    [
      'muse-ember-1.0',
      'muse-spark-1.3',
      'muse-spark-1.3-contributor',
      'muse-wonder-1.0',
      'muse-ember-1.1',
      'muse-spark-1.2',
      'muse-wonder-full-1.0',
    ]
  );
});

test('muse parser streams the main run and falls back to its terminal text', () => {
  const record = (type, payload) =>
    JSON.stringify({
      schema_version: 1,
      stream: { kind: 'session', id: 'muse-session' },
      payload_type: type,
      payload,
    });
  const run = id => ({ kind: 'run', id });
  const streamed = collect();
  for (const line of [
    record('run.lifecycle.started', { run_stream: run('r1') }),
    record('run.output.delta', { run_stream: run('r1'), text: 'Hel' }),
    record('run.output.delta', { run_stream: run('child'), text: 'LGTM' }),
    record('run.output.delta', { run_stream: run('r1'), text: 'lo' }),
    record('run.terminal.completed', {
      run_stream: run('r1'),
      terminal: 'completed',
      text: 'Hello',
    }),
  ]) {
    parseMuseLine(line, streamed.queue, streamed.state);
  }
  assert.deepEqual(streamed.chunks, [
    { type: 'content', content: 'Hel' },
    { type: 'content', content: 'lo' },
  ]);
  assert.equal(streamed.state.agentSessionId, 'muse-session');

  const whole = collect();
  parseMuseLine(
    record('run.terminal.completed', { terminal: 'completed', text: 'Hi' }),
    whole.queue,
    whole.state
  );
  assert.deepEqual(whole.chunks, [{ type: 'content', content: 'Hi' }]);

  const failed = collect();
  assert.throws(
    () =>
      parseMuseLine(
        record('run.terminal.failed', {
          terminal: 'failed',
          reason: 'quota exhausted',
        }),
        failed.queue,
        failed.state
      ),
    /Muse Code failed: quota exhausted/
  );
});

test('Codex lists the GPT-6 family alongside the bundled ChatGPT models', async () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-model-list-'));
  const binary = path.join(binDir, 'codex');
  // Listing fixed Codex choices only checks the binary; it must not run it.
  fs.writeFileSync(binary, '');
  fs.chmodSync(binary, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = binDir;
  try {
    const models = await agentCliService.listAgentModels();
    const plugin = JSON.parse(
      fs.readFileSync(
        path.join(__dirname, '..', 'plugins', 'codex-oauth.json'),
        'utf8'
      )
    );
    assert.deepEqual(
      models.map(model => model.id),
      ['codex', ...plugin.model_map.map(model => `codex:${model}`)]
    );
    for (const [model, label] of [
      ['gpt-6.3-astra', 'GPT-6.3 Astra'],
      ['gpt-6.2-astra', 'GPT-6.2 Astra'],
      ['gpt-6.2-sol', 'GPT-6.2 Sol'],
      ['gpt-6-astra', 'GPT-6 Astra'],
      ['gpt-6.1-sol', 'GPT-6.1 Sol'],
      ['gpt-6.1-terra', 'GPT-6.1 Terra'],
      ['gpt-6-sol', 'GPT-6 Sol'],
      ['gpt-6-luna', 'GPT-6 Luna'],
    ]) {
      const listed = models.find(
        candidate => candidate.id === `codex:${model}`
      );
      assert.equal(listed?.name, `Codex · ${label}`);
      assert.equal(listed?.agentId, 'codex');
      assert.deepEqual(definition('codex').buildArgs(model).slice(-3), [
        '-m',
        model,
        '-',
      ]);
    }
    assert.equal(
      models.find(model => model.id === 'codex:gpt-5.5')?.name,
      'Codex · GPT-5.5'
    );
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test('Claude Code lists explicit Sonnet 5.5, Opus 5.5, and Haiku 5.5 while preserving its default and aliases', async () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-model-list-'));
  const binary = path.join(binDir, 'claude');
  fs.writeFileSync(binary, '');
  fs.chmodSync(binary, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = binDir;
  try {
    const models = await agentCliService.listAgentModels();
    assert.deepEqual(
      models.map(model => model.id),
      [
        'claude-code',
        'claude-code:sonnet',
        'claude-code:claude-sonnet-5-5',
        'claude-code:opus',
        'claude-code:claude-opus-5-5',
        'claude-code:claude-fable-5-2',
        'claude-code:haiku',
        'claude-code:claude-haiku-5-5',
        'claude-code:claude-opus-5-6',
        'claude-code:claude-sonnet-5-6',
        'claude-code:fable',
        'claude-code:claude-fable-5-1',
        'claude-code:claude-fable-5',
        'claude-code:claude-opus-5',
        'claude-code:claude-opus-4-8',
        'claude-code:claude-opus-4-7',
        'claude-code:claude-opus-4-6',
        'claude-code:claude-sonnet-5',
        'claude-code:claude-sonnet-4-6',
        'claude-code:claude-haiku-4-5-20251001',
      ]
    );
    const opus = models.find(
      model => model.id === 'claude-code:claude-opus-5-5'
    );
    assert.equal(opus?.name, 'Claude Code · Opus 5.5');
    assert.equal(opus?.agentId, 'claude-code');
    assert.deepEqual(
      definition('claude-code').buildArgs('claude-opus-5-5').slice(-2),
      ['--model', 'claude-opus-5-5']
    );
    const sonnet = models.find(
      model => model.id === 'claude-code:claude-sonnet-5-5'
    );
    assert.equal(sonnet?.name, 'Claude Code · Sonnet 5.5');
    assert.equal(sonnet?.agentId, 'claude-code');
    assert.deepEqual(
      definition('claude-code').buildArgs('claude-sonnet-5-5').slice(-2),
      ['--model', 'claude-sonnet-5-5']
    );
    const fable = models.find(
      model => model.id === 'claude-code:claude-fable-5-2'
    );
    assert.equal(fable?.name, 'Claude Code · Fable 5.2');
    assert.equal(fable?.agentId, 'claude-code');
    assert.deepEqual(
      definition('claude-code').buildArgs('claude-fable-5-2').slice(-2),
      ['--model', 'claude-fable-5-2']
    );
    const haiku = models.find(
      model => model.id === 'claude-code:claude-haiku-5-5'
    );
    assert.equal(haiku?.name, 'Claude Code · Haiku 5.5');
    assert.equal(haiku?.agentId, 'claude-code');
    assert.deepEqual(
      definition('claude-code').buildArgs('claude-haiku-5-5').slice(-2),
      ['--model', 'claude-haiku-5-5']
    );
    assert.ok(!definition('claude-code').buildArgs().includes('--model'));
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test('pi runs stateless, tool-less, with a neutral system prompt', () => {
  const args = definition('pi').buildArgs();
  assert.ok(
    args.includes('--no-session'),
    'must not touch the server user session store'
  );
  assert.ok(
    args.includes('--no-tools'),
    'chat replies must not run local tools'
  );
  const promptIndex = args.indexOf('--system-prompt');
  assert.ok(promptIndex !== -1, 'personal persona config must be overridden');
  assert.match(args[promptIndex + 1], /helpful assistant/);
});

test('opencode requires an explicit model', () => {
  assert.equal(definition('opencode').requiresModel, true);
});

test('kiro runs non-interactive stream-json on the V3 engine without trust flags', () => {
  const args = definition('kiro').buildArgs();
  assert.deepEqual(args.slice(0, 2), ['chat', '--no-interactive']);
  const outputIndex = args.indexOf('--output-format');
  assert.deepEqual(args.slice(outputIndex, outputIndex + 2), [
    '--output-format',
    'stream-json',
  ]);
  const engineIndex = args.indexOf('--agent-engine');
  assert.deepEqual(args.slice(engineIndex, engineIndex + 2), [
    '--agent-engine',
    'v3',
  ]);
  // V3 knows its built-in default agent as `vibe`. The V2 name `kiro_default`
  // is not found on V3, and a headless run then fails at init.
  const agentIndex = args.indexOf('--agent');
  assert.deepEqual(
    args.slice(agentIndex, agentIndex + 2),
    ['--agent', 'vibe'],
    'pin the V3 built-in default agent by its V3 name'
  );
  assert.ok(!args.includes('--model'));
  assert.ok(
    !args.some(argument => argument.startsWith('--trust')),
    'a chat turn must not auto-approve tool calls'
  );
});

test('kiro parser streams message chunks and falls back to the finished text', () => {
  const { chunks, queue, state } = collect();
  const lines = [
    '{"type":"runStarted","data":{"engine":"v3","payloadSchema":"acp","acpProtocolVersion":1}}',
    '{"type":"sessionUpdate","data":{"sessionId":"sess-1","update":{"sessionUpdate":"available_commands_update","availableCommands":[]}}}',
    '{"type":"sessionUpdate","data":{"sessionId":"sess-1","update":{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"hm"}}}}',
    '{"type":"sessionUpdate","data":{"sessionId":"sess-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"po"}}}}',
    '{"type":"sessionUpdate","data":{"sessionId":"sess-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"ng"}}}}',
    '{"type":"runFinished","data":{"sessionId":"sess-1","status":"success","stopReason":"end_turn","finalText":"pong","finalTextTruncated":false}}',
  ];
  for (const line of lines) parseKiroLine(line, queue, state);
  assert.equal(state.agentSessionId, 'sess-1');
  assert.deepEqual(
    chunks
      .filter(chunk => chunk.type === 'content')
      .map(chunk => chunk.content),
    ['po', 'ng']
  );
  assert.deepEqual(
    chunks
      .filter(chunk => chunk.type === 'reasoning')
      .map(chunk => chunk.content),
    ['hm']
  );

  // A run without streamed chunks still yields the finished text.
  const fallback = collect();
  parseKiroLine(
    '{"type":"runFinished","data":{"sessionId":"sess-2","status":"success","stopReason":"end_turn","finalText":"pong","finalTextTruncated":false}}',
    fallback.queue,
    fallback.state
  );
  assert.deepEqual(fallback.chunks, [{ type: 'content', content: 'pong' }]);
});

test('kiro parser surfaces run failures', () => {
  const { queue, state } = collect();
  assert.throws(
    () =>
      parseKiroLine(
        '{"type":"runError","data":{"sessionId":"sess-3","message":"boom"}}',
        queue,
        state
      ),
    /Kiro failed: boom/
  );
  // Kiro CLI 2.27 fails a headless run at init when --agent names no agent.
  assert.throws(
    () =>
      parseKiroLine(
        '{"type":"runError","data":{"sessionId":"sess-4","stage":"init","message":"agent \\"kiro_default\\" not found, using \\"default\\""}}',
        queue,
        state
      ),
    /Kiro failed: agent "kiro_default" not found/
  );
  assert.throws(
    () =>
      parseKiroLine(
        '{"type":"runFinished","data":{"sessionId":"sess-3","status":"error"}}',
        queue,
        state
      ),
    /Kiro failed: error/
  );
});

test('Kiro lists the models its CLI reports beside its configured default', async () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-model-list-'));
  const binary = path.join(binDir, 'kiro-cli');
  const catalog = JSON.stringify({
    models: [
      { model_id: 'claude-sonnet-4.6', model_name: 'Claude Sonnet 4.6' },
      { model_id: 'claude-opus-4.8', model_name: 'Claude Opus 4.8' },
    ],
  });
  fs.writeFileSync(
    binary,
    [
      '#!/bin/sh',
      'if [ "$1" = "chat" ] && [ "$2" = "--list-models" ]; then',
      `  printf '%s\\n' ${JSON.stringify(catalog)}`,
      'fi',
      '',
    ].join('\n')
  );
  fs.chmodSync(binary, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = binDir;
  try {
    const models = await agentCliService.listAgentModels();
    const ids = models.map(model => model.id);
    assert.deepEqual(ids, [
      'kiro',
      'kiro:claude-sonnet-4.6',
      'kiro:claude-opus-4.8',
    ]);
    assert.equal(
      models.find(model => model.id === 'kiro:claude-opus-4.8')?.name,
      'Kiro · Claude Opus 4.8'
    );
    assert.ok(
      models.every(
        model =>
          model.id === model.agentId || model.id.startsWith(`${model.agentId}:`)
      )
    );
  } finally {
    process.env.PATH = previousPath;
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test('Kiro keeps its default entry when the catalog cannot be read', async () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-no-catalog-'));
  const binary = path.join(binDir, 'kiro-cli');
  fs.writeFileSync(binary, '#!/bin/sh\necho "not json"\n');
  fs.chmodSync(binary, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = binDir;
  try {
    const models = await agentCliService.listAgentModels();
    assert.deepEqual(
      models.map(model => model.id),
      ['kiro']
    );
  } finally {
    process.env.PATH = previousPath;
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test('pi parser streams text deltas and falls back to the final message', () => {
  const { chunks, queue, state } = collect();
  const lines = [
    '{"type":"session","version":3,"id":"sess-1","timestamp":"t","cwd":"/"}',
    '{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","contentIndex":0,"delta":"hm"}}',
    '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":1,"delta":"po"}}',
    '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":1,"delta":"ng"}}',
  ];
  for (const line of lines) parsePiLine(line, queue, state);
  assert.equal(state.agentSessionId, 'sess-1');
  assert.deepEqual(
    chunks
      .filter(chunk => chunk.type === 'content')
      .map(chunk => chunk.content),
    ['po', 'ng']
  );
  assert.deepEqual(
    chunks
      .filter(chunk => chunk.type === 'reasoning')
      .map(chunk => chunk.content),
    ['hm']
  );

  // A run without deltas still yields the final text from turn_end.
  const fallback = collect();
  parsePiLine(
    '{"type":"turn_end","message":{"role":"assistant","content":[{"type":"thinking","thinking":"x"},{"type":"text","text":"pong"}]}}',
    fallback.queue,
    fallback.state
  );
  assert.deepEqual(fallback.chunks, [{ type: 'content', content: 'pong' }]);
});

test('opencode parser emits completed parts once and surfaces error events', () => {
  const { chunks, queue, state } = collect();
  const textEvent =
    '{"type":"text","timestamp":1,"sessionID":"ses_1","part":{"id":"prt_1","messageID":"msg_1","sessionID":"ses_1","type":"text","text":"pong","time":{"start":1,"end":2}}}';
  parseOpencodeLine(
    '{"type":"step_start","timestamp":1,"sessionID":"ses_1","part":{"id":"prt_0","type":"step-start"}}',
    queue,
    state
  );
  parseOpencodeLine(textEvent, queue, state);
  parseOpencodeLine(textEvent, queue, state); // duplicate part must not double-emit
  assert.equal(state.agentSessionId, 'ses_1');
  assert.deepEqual(chunks, [{ type: 'content', content: 'pong' }]);

  const failed = collect();
  parseOpencodeLine(
    '{"type":"error","timestamp":1,"error":{"name":"ProviderAuthError","data":{"providerID":"openai","message":"Token refresh failed: 401"}}}',
    failed.queue,
    failed.state
  );
  assert.deepEqual(failed.state.itemErrors, ['Token refresh failed: 401']);
  assert.equal(failed.state.emittedContent, false);
});

test('claude parser still handles partial stream events', () => {
  const { chunks, queue, state } = collect();
  parseClaudeLine(
    '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"pong"}}}',
    queue,
    state
  );
  assert.deepEqual(chunks, [{ type: 'content', content: 'pong' }]);
});

test('listAgentModels expands CLIs into per-model entries with a shared agentId', async () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-test-'));
  const fakeCli = (name, body) => {
    const file = path.join(binDir, name);
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`);
    fs.chmodSync(file, 0o755);
  };
  fakeCli('claude', 'exit 0');
  fakeCli(
    'opencode',
    [
      'if [ "$1" = "models" ]; then',
      '  echo "opencode/big-pickle"',
      '  echo "openai/gpt-5.4"',
      '  echo "not a model line"',
      'fi',
    ].join('\n')
  );

  const previousPath = process.env.PATH;
  process.env.PATH = binDir;
  try {
    const models = await agentCliService.listAgentModels();
    const ids = models.map(model => model.id);
    assert.deepEqual(ids, [
      'claude-code',
      'claude-code:sonnet',
      'claude-code:claude-sonnet-5-5',
      'claude-code:opus',
      'claude-code:claude-opus-5-5',
      'claude-code:claude-fable-5-2',
      'claude-code:haiku',
      'claude-code:claude-haiku-5-5',
      'claude-code:claude-opus-5-6',
      'claude-code:claude-sonnet-5-6',
      'claude-code:fable',
      'claude-code:claude-fable-5-1',
      'claude-code:claude-fable-5',
      'claude-code:claude-opus-5',
      'claude-code:claude-opus-4-8',
      'claude-code:claude-opus-4-7',
      'claude-code:claude-opus-4-6',
      'claude-code:claude-sonnet-5',
      'claude-code:claude-sonnet-4-6',
      'claude-code:claude-haiku-4-5-20251001',
      'opencode:opencode/big-pickle',
      'opencode:openai/gpt-5.4',
    ]);
    assert.ok(
      models.every(
        model =>
          model.id === model.agentId || model.id.startsWith(`${model.agentId}:`)
      )
    );
    // opencode has no CLI-default entry: a model is required.
    assert.ok(!ids.includes('opencode'));
    const discovered = models.find(
      model => model.id === 'opencode:openai/gpt-5.4'
    );
    assert.equal(discovered.name, 'OpenCode · openai/gpt-5.4');
  } finally {
    process.env.PATH = previousPath;
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test('agents follow the persisted opt-in and the environment pin', async () => {
  // Disabled: no models are offered and access assertions fail closed.
  await setAgentCliModelsEnabled(false);
  assert.equal(await getAgentCliModelsEnabled(), false);
  assert.deepEqual(await agentCliService.listAgentModels(), []);
  await assert.rejects(
    agentCliService.assertAgentAccess('nobody'),
    /disabled/i
  );

  // Enabled again: the persisted setting turns the feature back on.
  await setAgentCliModelsEnabled(true);
  assert.equal(await getAgentCliModelsEnabled(), true);

  // The environment variable pins the value either way and locks the toggle.
  process.env.AGENT_CLI_MODELS_ENABLED = 'false';
  try {
    assert.equal(await getAgentCliModelsEnabled(), false);
    assert.equal(agentCliModelsEnabledLockedByEnv(), true);
    assert.deepEqual(await agentCliService.listAgentModels(), []);
  } finally {
    delete process.env.AGENT_CLI_MODELS_ENABLED;
  }
  assert.equal(agentCliModelsEnabledLockedByEnv(), false);
  assert.equal(await getAgentCliModelsEnabled(), true);
});

// Protocol references: Codex rust-v0.154.0 exec_events.rs and
// event_processor_with_jsonl_output.rs; OpenCode v1.18.31 run.ts and
// session/session.ts getUsage; official @anthropic-ai/claude-agent-sdk ModelUsage;
// installed Pi 0.84.3 json-event.js and pi-ai Usage declaration.
const parseEvents = (parse, events, item = collect()) => {
  for (const event of events)
    parse(JSON.stringify(event), item.queue, item.state);
  return item;
};

test('Codex cumulative totals include caches/reasoning once and replace repeated terminal snapshots', () => {
  const item = parseEvents(parseCodexLine, [
    { type: 'turn.started' },
    {
      type: 'turn.completed',
      usage: {
        input_tokens: 100,
        cached_input_tokens: 60,
        cache_write_input_tokens: 10,
        output_tokens: 20,
        reasoning_output_tokens: 5,
      },
    },
    {
      type: 'turn.completed',
      usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 20 },
    },
  ]);
  assert.deepEqual(agentCliTokenUsage(item.state.usage), {
    promptTokens: 100,
    completionTokens: 20,
    totalTokens: 120,
  });
  parseEvents(
    parseCodexLine,
    [
      { type: 'turn.started' },
      {
        type: 'turn.completed',
        usage: {
          input_tokens: 150,
          cached_input_tokens: 90,
          output_tokens: 40,
        },
      },
    ],
    item
  );
  assert.deepEqual(agentCliTokenUsage(item.state.usage), {
    promptTokens: 150,
    completionTokens: 40,
    totalTokens: 190,
  });
  assert.throws(
    () =>
      parseEvents(
        parseCodexLine,
        [{ type: 'error', message: 'fatal fixture' }],
        item
      ),
    /fatal fixture/
  );
});

test('Claude message snapshots merge by message identity and authoritative per-model totals are not added twice', () => {
  const item = parseEvents(parseClaudeLine, [
    {
      type: 'stream_event',
      parent_tool_use_id: null,
      event: {
        type: 'message_start',
        message: {
          id: 'main',
          usage: {
            input_tokens: 10,
            output_tokens: 0,
            cache_read_input_tokens: 20,
            cache_creation_input_tokens: 5,
          },
        },
      },
    },
    {
      type: 'stream_event',
      parent_tool_use_id: 'subtask',
      event: {
        type: 'message_start',
        message: { id: 'child', usage: { input_tokens: 2, output_tokens: 0 } },
      },
    },
    {
      type: 'stream_event',
      parent_tool_use_id: null,
      event: { type: 'message_delta', usage: { output_tokens: 5 } },
    },
    {
      type: 'stream_event',
      parent_tool_use_id: 'subtask',
      event: { type: 'message_delta', usage: { output_tokens: 7 } },
    },
    {
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        id: 'main',
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: 20,
          cache_creation_input_tokens: 5,
        },
      },
    },
  ]);
  assert.deepEqual(agentCliTokenUsage(item.state.usage), {
    promptTokens: 37,
    completionTokens: 12,
    totalTokens: 49,
  });
  const terminal = {
    type: 'result',
    result: 'fixture',
    usage: { input_tokens: 10, output_tokens: 5 },
    modelUsage: {
      main: {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadInputTokens: 20,
        cacheCreationInputTokens: 5,
        thinkingTokens: 3,
      },
      child: {
        inputTokens: 2,
        outputTokens: 7,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
    },
  };
  parseEvents(parseClaudeLine, [terminal, terminal], item);
  assert.deepEqual(agentCliTokenUsage(item.state.usage), {
    promptTokens: 37,
    completionTokens: 12,
    totalTokens: 49,
  });
  const failed = {
    type: 'result',
    is_error: true,
    result: 'failure',
    usage: { input_tokens: 0, output_tokens: 0 },
  };
  assert.throws(() => parseEvents(parseClaudeLine, [failed], item), /failure/);
  assert.equal(agentCliTokenUsage(item.state.usage).totalTokens, 49);
  const legacy = parseEvents(parseClaudeLine, [
    {
      type: 'result',
      result: 'legacy',
      usage: {
        input_tokens: 3,
        output_tokens: 2,
        cache_read_input_tokens: 7,
        cache_creation_input_tokens: 11,
      },
    },
  ]);
  assert.deepEqual(agentCliTokenUsage(legacy.state.usage), {
    promptTokens: 21,
    completionTokens: 2,
    totalTokens: 23,
  });
});

test('OpenCode sums distinct step costs and deduplicates repeated part snapshots with disjoint reasoning', () => {
  const step = (id, tokens) => ({
    type: 'step_finish',
    part: { id, type: 'step-finish', tokens },
  });
  const first = step('one', {
    input: 2,
    output: 3,
    reasoning: 5,
    cache: { read: 7, write: 11 },
    total: 28,
  });
  const item = parseEvents(parseOpencodeLine, [
    first,
    first,
    step('one', { output: 4, total: 29 }),
    step('two', {
      input: 1,
      output: 2,
      reasoning: 4,
      cache: { read: 5, write: 0 },
      total: 12,
    }),
  ]);
  assert.deepEqual(agentCliTokenUsage(item.state.usage), {
    promptTokens: 26,
    completionTokens: 15,
    totalTokens: 41,
  });
});

test('Pi repeated update/end snapshots count each turn once even when reply text already streamed', () => {
  const zero = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
  };
  const first = {
    input: 2,
    output: 6,
    cacheRead: 5,
    cacheWrite: 7,
    reasoning: 4,
    totalTokens: 20,
  };
  const second = {
    input: 1,
    output: 2,
    cacheRead: 3,
    cacheWrite: 4,
    totalTokens: 10,
  };
  const item = parseEvents(parsePiLine, [
    { type: 'turn_start' },
    {
      type: 'message_update',
      usage: zero,
      assistantMessageEvent: { type: 'text_delta', delta: 'reply' },
    },
  ]);
  assert.equal(
    agentCliTokenUsage(item.state.usage),
    undefined,
    'initial synthetic zero snapshots are not provider reports'
  );
  const completed = usage => ({
    role: 'assistant',
    usage,
    content: [{ type: 'text', text: 'reply' }],
  });
  parseEvents(
    parsePiLine,
    [
      {
        type: 'message_update',
        usage: first,
        assistantMessageEvent: { type: 'text_delta', delta: ' continued' },
      },
      { type: 'message_end', message: completed(first) },
      { type: 'turn_end', message: completed(first) },
      { type: 'agent_end', messages: [completed(first)] },
      { type: 'turn_start' },
      { type: 'message_end', message: completed(second) },
      { type: 'turn_end', message: completed(second) },
      { type: 'agent_end', messages: [completed(first), completed(second)] },
    ],
    item
  );
  assert.deepEqual(agentCliTokenUsage(item.state.usage), {
    promptTokens: 22,
    completionTokens: 8,
    totalTokens: 30,
  });
  const reportedZero = parseEvents(parsePiLine, [
    { type: 'turn_end', message: completed(zero) },
  ]);
  assert.deepEqual(agentCliTokenUsage(reportedZero.state.usage), {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
  });
});

test('missing or malformed CLI usage remains unmetered without deriving tokens from text', () => {
  for (const [parse, event] of [
    [parseClaudeLine, { type: 'result', result: 'many words here' }],
    [
      parseCodexLine,
      {
        type: 'turn.completed',
        usage: { input_tokens: '10', output_tokens: -2 },
      },
    ],
    [
      parseOpencodeLine,
      {
        type: 'step_finish',
        part: { id: 'bad', type: 'step-finish', tokens: { input: null } },
      },
    ],
    [
      parsePiLine,
      {
        type: 'turn_end',
        message: {
          role: 'assistant',
          usage: {},
          content: [{ type: 'text', text: 'reply' }],
        },
      },
    ],
  ])
    assert.equal(
      agentCliTokenUsage(parseEvents(parse, [event]).state.usage),
      undefined
    );
});

async function cliProcessFixture(
  t,
  command,
  events,
  { exitCode = 0, wait = false } = {}
) {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), 'agent-usage-process-')
  );
  const pidFile = path.join(directory, 'pid');
  const argsFile = path.join(directory, 'args.json');
  const program = [
    `#!${process.execPath}`,
    "const fs = require('node:fs');",
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
    `fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));`,
    ...(wait
      ? ["process.on('SIGTERM', () => {});", 'setInterval(() => {}, 1000);']
      : []),
    'process.stdin.resume();',
    "process.stdin.on('end', () => {",
    `process.stdout.write(${JSON.stringify(events.map(event => JSON.stringify(event)).join('\n') + '\n')});`,
    ...(!wait ? [`setTimeout(() => process.exit(${exitCode}), 10);`] : []),
    '});',
  ].join('\n');
  fs.writeFileSync(path.join(directory, command), program, { mode: 0o755 });
  const previousPath = process.env.PATH;
  process.env.PATH = directory;
  t.after(async () => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      try {
        process.kill(pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { directory, pidFile, argsFile };
}

const cliFixtureEvents = {
  'claude-code': [
    {
      type: 'result',
      result: 'fixture reply',
      modelUsage: {
        fixture: {
          inputTokens: 5,
          outputTokens: 2,
          cacheReadInputTokens: 3,
          cacheCreationInputTokens: 4,
        },
      },
    },
  ],
  codex: [
    {
      type: 'turn.completed',
      usage: {
        input_tokens: 12,
        output_tokens: 2,
        cached_input_tokens: 3,
        cache_write_input_tokens: 4,
        reasoning_output_tokens: 1,
      },
    },
    {
      type: 'item.completed',
      item: { id: 'reply', type: 'agent_message', text: 'fixture reply' },
    },
  ],
  opencode: [
    {
      type: 'step_finish',
      part: {
        id: 'step',
        type: 'step-finish',
        tokens: {
          input: 5,
          output: 1,
          reasoning: 1,
          cache: { read: 3, write: 4 },
          total: 14,
        },
      },
    },
    {
      type: 'text',
      part: { id: 'reply', type: 'text', text: 'fixture reply' },
    },
  ],
  muse: [
    {
      stream: { kind: 'session', id: 'muse-session' },
      payload_type: 'run.output.delta',
      payload: { text: 'fixture reply' },
    },
    {
      stream: { kind: 'exec.usage', id: 'muse-session' },
      payload_type: 'run.usage',
      payload: {
        models: [
          {
            model: 'fixture',
            input_tokens: 12,
            cached_tokens: 3,
            output_tokens: 2,
            reasoning_tokens: 1,
          },
        ],
      },
    },
    {
      stream: { kind: 'session', id: 'muse-session' },
      payload_type: 'run.terminal.completed',
      payload: { terminal: 'completed', text: 'fixture reply' },
    },
  ],
  pi: [
    { type: 'turn_start' },
    {
      type: 'message_update',
      usage: {
        input: 5,
        output: 2,
        cacheRead: 3,
        cacheWrite: 4,
        totalTokens: 14,
      },
      assistantMessageEvent: { type: 'text_delta', delta: 'fixture reply' },
    },
    {
      type: 'turn_end',
      message: {
        role: 'assistant',
        usage: {
          input: 5,
          output: 2,
          cacheRead: 3,
          cacheWrite: 4,
          totalTokens: 14,
        },
        content: [{ type: 'text', text: 'fixture reply' }],
      },
    },
  ],
};

let cliUsageAdmin;
async function cliUsageActor() {
  if (!cliUsageAdmin) {
    const { userModel } = await import(distUrl('models/userModel.js'));
    cliUsageAdmin = await userModel.createUser({
      username: 'cli_usage_fixture',
      email: 'cli-usage@example.test',
      password: 'Cli-Usage-Fixture-1!',
      role: 'admin',
      accountStatus: 'active',
    });
  }
  return cliUsageAdmin.id;
}

for (const [agent, model] of [
  ['claude-code', 'fixture/model'],
  ['codex', 'fixture/model'],
  ['muse', 'muse-spark-1.3-contributor'],
  ['opencode', 'fixture/model'],
  ['pi', 'fixture/model'],
  ['claude-code', 'claude-sonnet-5-5'],
  ['claude-code', 'claude-opus-5-5'],
  ['claude-code', 'claude-haiku-5-5'],
  ['claude-code', 'claude-fable-5-2'],
  ['claude-code', 'claude-opus-5-6'],
  ['claude-code', 'claude-sonnet-5-6'],
  ['muse', 'muse-wonder-full-1.0'],
  ['muse', 'muse-ember-1.0'],
  ['codex', 'gpt-6.1-sol'],
  ['codex', 'gpt-6.1-terra'],
  ['codex', 'gpt-6-sol'],
  ['codex', 'gpt-6-luna'],
]) {
  test(`${agent}:${model} records one metered successful process invocation`, async t => {
    const actor = await cliUsageActor();
    const definition = AGENT_CLI_DEFINITIONS.find(item => item.id === agent);
    const fixture = await cliProcessFixture(
      t,
      definition.command,
      cliFixtureEvents[agent]
    );
    const { default: usageService } = await import(
      distUrl('services/pluginUsageService.js')
    );
    const records = [];
    t.mock.method(usageService, 'record', async input => {
      records.push(input);
    });
    const chunks = [];
    for await (const chunk of agentCliService.executeAgentStreamRequest(
      agent,
      [{ id: 'user', role: 'user', content: 'Fixture only', timestamp: 1 }],
      actor,
      { model: `${agent}:${model}`, cwd: fixture.directory }
    ))
      chunks.push(chunk);
    const args = JSON.parse(fs.readFileSync(fixture.argsFile, 'utf8'));
    const modelFlag = ['codex', 'opencode'].includes(agent) ? '-m' : '--model';
    assert.ok(args.includes(modelFlag));
    assert.equal(args[args.indexOf(modelFlag) + 1], model);
    assert.equal(records.length, 1);
    assert.equal(records[0].pluginId, `agent-cli:${agent}`);
    assert.equal(records[0].model, `${agent}:${model}`);
    assert.equal(records[0].userId, actor);
    assert.equal(records[0].status, 'success');
    assert.deepEqual(records[0].tokens, {
      promptTokens: 12,
      completionTokens: 2,
      totalTokens: 14,
    });
    assert.equal(chunks.filter(chunk => chunk.type === 'usage').length, 1);
    assert.equal(chunks.at(-1).type, 'done');
  });
}

test('muse reads a private prompt file and writes only to a scratch workspace', async t => {
  const actor = await cliUsageActor();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-turn-'));
  const seenFile = path.join(directory, 'seen.json');
  const program = [
    `#!${process.execPath}`,
    "const fs = require('node:fs');",
    'const args = process.argv.slice(2);',
    "const promptFile = args[args.indexOf('--prompt-file') + 1];",
    "const stdin = fs.readFileSync(0, 'utf8');",
    `fs.writeFileSync(${JSON.stringify(seenFile)}, JSON.stringify({ cwd: process.cwd(), promptFile, prompt: fs.readFileSync(promptFile, 'utf8'), mode: fs.statSync(promptFile).mode & 0o777, stdin }));`,
    "fs.writeFileSync('scratch.txt', 'written by the agent');",
    `process.stdout.write(${JSON.stringify(
      JSON.stringify({
        stream: { kind: 'session', id: 's' },
        payload_type: 'run.terminal.completed',
        payload: { terminal: 'completed', text: 'done' },
      }) + '\n'
    )});`,
  ].join('\n');
  fs.writeFileSync(path.join(directory, 'muse'), program, { mode: 0o755 });
  const previousPath = process.env.PATH;
  process.env.PATH = directory;
  t.after(() => {
    process.env.PATH = previousPath;
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const chunks = [];
  for await (const chunk of agentCliService.executeAgentStreamRequest(
    'muse',
    [{ id: 'user', role: 'user', content: 'Line "one"\ntwo', timestamp: 1 }],
    actor,
    { model: 'muse' }
  ))
    chunks.push(chunk);
  assert.deepEqual(
    chunks.filter(chunk => chunk.type === 'content'),
    [{ type: 'content', content: 'done' }]
  );
  const seen = JSON.parse(fs.readFileSync(seenFile, 'utf8'));
  assert.match(seen.prompt, /User: Line "one"\ntwo/);
  assert.equal(seen.stdin, '', 'the prompt is not also piped');
  assert.equal(seen.mode, 0o600);
  assert.notEqual(path.resolve(seen.cwd), path.resolve(os.homedir()));
  // One private turn directory holds both; macOS may report its real path.
  assert.equal(
    path.basename(path.dirname(seen.cwd)),
    path.basename(path.dirname(seen.promptFile))
  );
  assert.equal(
    fs.existsSync(path.dirname(seen.promptFile)),
    false,
    'the turn directory, prompt, and scratch writes are gone afterwards'
  );
});

test('kiro records one successful invocation whose stream has no token counters', async t => {
  const actor = await cliUsageActor();
  const definition = AGENT_CLI_DEFINITIONS.find(item => item.id === 'kiro');
  const fixture = await cliProcessFixture(t, definition.command, [
    {
      type: 'sessionUpdate',
      data: {
        sessionId: 'sess-fixture',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'fixture reply' },
        },
      },
    },
    {
      type: 'runFinished',
      data: {
        sessionId: 'sess-fixture',
        status: 'success',
        stopReason: 'end_turn',
        finalText: 'fixture reply',
        finalTextTruncated: false,
      },
    },
  ]);
  const { default: usageService } = await import(
    distUrl('services/pluginUsageService.js')
  );
  const records = [];
  t.mock.method(usageService, 'record', async input => {
    records.push(input);
  });
  const chunks = [];
  for await (const chunk of agentCliService.executeAgentStreamRequest(
    'kiro',
    [{ id: 'user', role: 'user', content: 'Fixture only', timestamp: 1 }],
    actor,
    { model: 'kiro:claude-sonnet-4.6', cwd: fixture.directory }
  ))
    chunks.push(chunk);
  const args = JSON.parse(fs.readFileSync(fixture.argsFile, 'utf8'));
  assert.equal(args[args.indexOf('--model') + 1], 'claude-sonnet-4.6');
  assert.equal(records.length, 1);
  assert.equal(records[0].pluginId, 'agent-cli:kiro');
  assert.equal(records[0].status, 'success');
  assert.equal(records[0].tokens, undefined);
  assert.equal(chunks.filter(chunk => chunk.type === 'usage').length, 0);
  assert.equal(chunks.at(-1).type, 'done');
  assert.equal(chunks.at(-1).providerMetadata?.agentSessionId, 'sess-fixture');
});

test('a nonzero CLI exit with partial text records failure with its reported tokens', async t => {
  const fixture = await cliProcessFixture(t, 'codex', cliFixtureEvents.codex, {
    exitCode: 2,
  });
  const { default: usageService } = await import(
    distUrl('services/pluginUsageService.js')
  );
  const records = [];
  t.mock.method(usageService, 'record', async input => {
    records.push(input);
  });
  await assert.rejects(async () => {
    await Array.fromAsync(
      agentCliService.executeAgentStreamRequest(
        'codex',
        [{ id: 'u', role: 'user', content: 'Fixture', timestamp: 1 }],
        await cliUsageActor(),
        { cwd: fixture.directory }
      )
    );
  }, /exited unsuccessfully/);
  assert.equal(records.length, 1);
  assert.equal(records[0].status, 'error');
  assert.equal(records[0].tokens.totalTokens, 14);
});

for (const stop of ['abort', 'return', 'throw']) {
  test(`CLI consumer ${stop} stops the fixture process and records one cancellation`, async t => {
    const fixture = await cliProcessFixture(
      t,
      'codex',
      cliFixtureEvents.codex,
      { wait: true }
    );
    const { default: usageService } = await import(
      distUrl('services/pluginUsageService.js')
    );
    const records = [];
    t.mock.method(usageService, 'record', async input => {
      records.push(input);
    });
    const controller = new AbortController();
    const stream = agentCliService.executeAgentStreamRequest(
      'codex',
      [{ id: 'u', role: 'user', content: 'Fixture', timestamp: 1 }],
      await cliUsageActor(),
      { cwd: fixture.directory, signal: controller.signal }
    );
    assert.equal((await stream.next()).value.type, 'content');
    if (stop === 'abort') {
      controller.abort(new Error('Stop fixture CLI'));
      await assert.rejects(stream.next(), /Stop fixture CLI/);
    } else if (stop === 'return') await stream.return();
    else
      await assert.rejects(
        stream.throw(new Error('Consumer failed')),
        /Consumer failed/
      );
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 'cancelled');
    assert.equal(records[0].tokens.totalTokens, 14);
    const pid = Number(fs.readFileSync(fixture.pidFile, 'utf8'));
    let alive = true;
    for (let attempt = 0; alive && attempt < 150; attempt++) {
      try {
        process.kill(pid, 0);
        await new Promise(resolve => setTimeout(resolve, 10));
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
        alive = false;
      }
    }
    assert.equal(
      alive,
      false,
      'SIGKILL follows ignored SIGTERM within the bounded cleanup window'
    );
    assert.equal(records.length, 1);
  });
}

test('Chat and Work keep late CLI choices and list Pi provider models offline', async t => {
  const { findInstalledAgentCli } = await import(serviceUrl);
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-catalog-'));
  const previousPath = process.env.PATH;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    fs.rmSync(binDir, { recursive: true, force: true });
  });
  const cli = (name, args, data) =>
    fs.writeFileSync(
      path.join(binDir, name),
      [
        '#!/bin/sh',
        `[ "$*" = "${args}" ] || exit 1`,
        "printf '%s\\n' '" + data + "'",
        '',
      ].join('\n'),
      { mode: 0o755 }
    );
  const ids = Array.from({ length: 75 }, (_, i) => 'example/model-' + i);
  const claude = ['anthropic/claude-opus-5-6', 'anthropic/claude-sonnet-5-6'];
  const router = [
    'openrouter/anthropic/claude-opus-5.6',
    'openrouter/anthropic/claude-sonnet-5.6',
  ];
  cli(
    'opencode',
    'models',
    [...ids, ids[0], 'other/nested/model:free', ...claude, ...router].join('\n')
  );
  cli(
    'kiro-cli',
    'chat --list-models --format json --no-interactive',
    JSON.stringify({
      models: ids.map((_, i) => ({
        model_id: 'model-' + i,
        model_name: 'Choice ' + i,
      })),
    })
  );
  cli(
    'pi',
    '--offline --no-extensions --list-models',
    [
      'provider  model  context  max-out  thinking  images',
      'example  team/model-v1  128K  16K  yes  no',
      'other    team/model-v1  1M  32K  no  yes',
      'other    team/model-v1  1M  32K  no  yes',
      'anthropic   claude-opus-5-6             1M  128K  yes  yes',
      'anthropic   claude-sonnet-5-6           1M  128K  yes  yes',
      'openrouter  anthropic/claude-opus-5.6   1M  128K  yes  yes',
      'openrouter  anthropic/claude-sonnet-5.6 1M  128K  yes  yes',
      'No other models were found.',
    ].join('\n')
  );
  process.env.PATH = binDir;
  const listed = await agentCliService.listAgentModels();
  for (const [id, expected] of [
    ['opencode', [...ids, 'other/nested/model:free', ...claude, ...router]],
    ['kiro', ids.map((_, i) => 'model-' + i)],
    [
      'pi',
      ['example/team/model-v1', 'other/team/model-v1', ...claude, ...router],
    ],
  ]) {
    const installed = await findInstalledAgentCli(id);
    assert.deepEqual(
      installed.options.map(option => option.id),
      expected,
      id
    );
    assert.deepEqual(
      listed.filter(m => m.agentId === id && m.id !== id).map(m => m.id),
      expected.map(model => id + ':' + model),
      id
    );
  }
  assert.ok(listed.some(m => m.id === 'pi'));
});

test('CLI discovery rejects partial output when the process fails', async t => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-partial-'));
  t.after(() => fs.rmSync(binDir, { recursive: true, force: true }));
  const binary = path.join(binDir, 'opencode');
  fs.writeFileSync(binary, '#!/bin/sh\necho provider/model\nexit 1\n', {
    mode: 0o755,
  });
  assert.deepEqual(await definition('opencode').discoverModels(binary), []);
});
