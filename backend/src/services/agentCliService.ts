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

import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ChatMessage } from '../types/index.js';
import { PluginStreamChunk } from '../utils/pluginStreaming.js';
import { userHasStrandsAccess } from './strandsAccessService.js';
import { userModel } from '../models/userModel.js';
import { createLogger } from '../utils/logger.js';
import { getAgentCliModelsEnabled } from './agentAccessService.js';
import pluginUsageService from './pluginUsageService.js';
import {
  agentCliTokenUsage,
  captureAgentCliUsage,
  type AgentCliUsageState,
} from './agentCliUsage.js';
import {
  ChatGenerationCancelledError,
  throwIfChatGenerationCancelled,
} from '../utils/chatCancellation.js';

const logger = createLogger('agent-cli');

export interface AgentCliModelOption {
  /** Model identifier passed to the CLI; selector id is "<cliId>:<id>". */
  id: string;
  /** Human-readable label shown next to the CLI name. */
  label: string;
}

export interface AgentCliDefinition {
  /** Stable id used as providerId, e.g. "claude-code". */
  id: string;
  /** Human-readable name shown in the model selector. */
  name: string;
  /** Binary looked up on PATH. */
  command: string;
  parser: 'claude' | 'codex' | 'kiro' | 'muse' | 'opencode' | 'pi';
  buildArgs: (model?: string) => string[];
  /**
   * Set when the CLI reads its prompt from a file named by this option
   * rather than from stdin. The file is private to the turn and removed
   * when it ends.
   */
  promptFileOption?: string;
  /**
   * Run in a scratch workspace removed after the turn, unless the caller
   * names a working directory: for a CLI whose own sandbox lets it write
   * wherever it runs, so a chat reply cannot change files in the server
   * user's home.
   */
  scratchWorkspace?: boolean;
  /** Fixed model choices offered beside the CLI-default entry. */
  modelOptions?: AgentCliModelOption[];
  /** Discover model choices from the installed CLI; results are cached. */
  discoverModels?: (binaryPath: string) => Promise<AgentCliModelOption[]>;
  /**
   * Omit the CLI-default entry: running this CLI without an explicit model
   * depends on local user configuration that may be broken or absent.
   */
  requiresModel?: boolean;
  /**
   * Runs inside this server rather than as a child process.
   *
   * The embedded Strands engine is a library, not an executable, so it has
   * no binary to resolve on PATH and no stdout to parse. Its turns arrive as
   * engine events instead, so availability is decided by the account's
   * Strands access rather than by a filesystem lookup.
   */
  inProcess?: boolean;
}

export interface AgentCliModel {
  id: string;
  name: string;
  command: string;
  binaryPath: string;
  /** CLI id — used as the chat providerId for every entry of this CLI. */
  agentId: string;
}

const NEUTRAL_SYSTEM_PROMPT =
  'You are a helpful assistant replying in a chat conversation.';

export const AGENT_CLI_DEFINITIONS: AgentCliDefinition[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    command: 'claude',
    parser: 'claude',
    // -p reads the prompt from stdin; stream-json gives line-delimited events.
    buildArgs: model => [
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      ...(model ? ['--model', model] : []),
    ],
    modelOptions: [
      { id: 'sonnet', label: 'Sonnet' },
      { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
      { id: 'opus', label: 'Opus' },
      { id: 'claude-opus-5-5', label: 'Opus 5.5' },
      { id: 'claude-fable-5-2', label: 'Fable 5.2' },
      { id: 'haiku', label: 'Haiku' },
      { id: 'claude-haiku-5-5', label: 'Haiku 5.5' },
      { id: 'claude-opus-5-6', label: 'Opus 5.6' },
      { id: 'claude-sonnet-5-6', label: 'Sonnet 5.6' },
      { id: 'fable', label: 'Fable' },
      { id: 'claude-fable-5-1', label: 'Fable 5.1' },
      { id: 'claude-fable-5', label: 'Fable 5' },
      { id: 'claude-opus-5', label: 'Opus 5' },
      { id: 'claude-opus-4-8', label: 'Opus 4.8' },
      { id: 'claude-opus-4-7', label: 'Opus 4.7' },
      { id: 'claude-opus-4-6', label: 'Opus 4.6' },
      { id: 'claude-sonnet-5', label: 'Sonnet 5' },
      { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
      { id: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5' },
    ],
  },
  {
    id: 'strands',
    name: 'Strands',
    // No binary: this agent runs in-process through the Strands engine.
    command: 'strands',
    parser: 'pi',
    inProcess: true,
    buildArgs: () => [],
  },
  {
    id: 'codex',
    name: 'Codex',
    command: 'codex',
    parser: 'codex',
    buildArgs: model => [
      'exec',
      '--json',
      '--skip-git-repo-check',
      ...(model ? ['-m', model] : []),
      '-',
    ],
    // The ChatGPT sign-in family from learn.chatgpt.com/docs/models.
    modelOptions: [
      { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' },
      { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
      { id: 'gpt-6-astra', label: 'GPT-6 Astra' },
      { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' },
      { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
      { id: 'gpt-6-sol', label: 'GPT-6 Sol' },
      { id: 'gpt-6-luna', label: 'GPT-6 Luna' },
      { id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol' },
      { id: 'gpt-5.6-terra', label: 'GPT-5.6 Terra' },
      { id: 'gpt-5.6-luna', label: 'GPT-5.6 Luna' },
      { id: 'gpt-5.5', label: 'GPT-5.5' },
      { id: 'gpt-5.3-codex-spark', label: 'GPT-5.3 Codex Spark' },
      { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra' },
    ],
  },
  {
    id: 'kiro',
    name: 'Kiro',
    command: 'kiro-cli',
    parser: 'kiro',
    // --no-interactive reads the prompt from stdin and stream-json emits JSON
    // Lines. V3 and its built-in default agent are pinned (so an explicit
    // --model takes effect and a custom chat.defaultAgent cannot apply). V3
    // names that agent `vibe`: the V2 name `kiro_default` is unknown to V3,
    // and a headless run fails at init rather than falling back. No trust
    // flag is passed: only what the server user's Kiro permissions already
    // allow runs (reads are trusted by default), and anything that would
    // need approval is denied under --no-interactive. Kiro reports credit
    // metering, not token counters, so turns stay unmetered.
    buildArgs: model => [
      'chat',
      '--no-interactive',
      '--output-format',
      'stream-json',
      '--agent-engine',
      'v3',
      '--agent',
      'vibe',
      ...(model ? ['--model', model] : []),
    ],
    discoverModels: binaryPath =>
      discoverCliModels(
        binaryPath,
        ['chat', '--list-models', '--format', 'json', '--no-interactive'],
        parseKiroCatalog
      ),
  },
  {
    id: 'muse',
    name: 'Muse Code',
    command: 'muse',
    parser: 'muse',
    // Headless runs never stop for an approval: nobody could answer it.
    // Muse's own sandbox stays on and keeps writes inside the workspace.
    buildArgs: model => [
      'exec',
      '--json',
      '--no-session-log',
      '--approval-mode',
      'never',
      ...(model ? ['--model', model] : []),
    ],
    promptFileOption: '--prompt-file',
    scratchWorkspace: true,
    // Muse Code also offers subscription models outside the Meta Model API.
    modelOptions: [
      { id: 'muse-ember-1.0', label: 'Muse Ember 1.0' },
      { id: 'muse-spark-1.3', label: 'Muse Spark 1.3' },
      {
        id: 'muse-spark-1.3-contributor',
        label: 'Muse Spark 1.3 Contributor',
      },
      { id: 'muse-wonder-1.0', label: 'Muse Wonder 1.0' },
      { id: 'muse-ember-1.1', label: 'Muse Ember 1.1' },
      { id: 'muse-spark-1.2', label: 'Muse Spark 1.2' },
      { id: 'muse-spark-1.1', label: 'Muse Spark 1.1' },
      { id: 'muse-wonder-full-1.0', label: 'Muse Wonder Full 1.0' },
    ],
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    command: 'opencode',
    parser: 'opencode',
    // The prompt arrives on stdin (read to EOF). A model is required because
    // the CLI-default can point at an unreachable local server and hang until
    // our timeout.
    requiresModel: true,
    buildArgs: model => [
      'run',
      '--format',
      'json',
      ...(model ? ['-m', model] : []),
    ],
    discoverModels: binaryPath =>
      discoverCliModels(binaryPath, ['models'], parseOpencodeCatalog),
  },
  {
    id: 'pi',
    name: 'Pi',
    command: 'pi',
    parser: 'pi',
    // --no-session keeps chats out of the server user's pi session store and
    // the neutral system prompt overrides any personal persona configured for
    // the server user's own pi usage.
    buildArgs: model => [
      '-p',
      '--mode',
      'json',
      '--no-session',
      '--no-tools',
      '--system-prompt',
      NEUTRAL_SYSTEM_PROMPT,
      ...(model ? ['--model', model] : []),
    ],
    discoverModels: binaryPath =>
      discoverCliModels(
        binaryPath,
        ['--offline', '--no-extensions', '--list-models'],
        parsePiCatalog
      ),
  },
];

const AGENT_TIMEOUT_MS = Math.max(
  30_000,
  parseInt(process.env.AGENT_CLI_TIMEOUT_MS || '600000', 10) || 600_000
);
const MAX_OUTPUT_CHARS = 2_000_000;
const MAX_STDERR_CHARS = 8_000;
const MAX_CONTEXT_MESSAGES = 30;

const agentsEnabled = (): Promise<boolean> => getAgentCliModelsEnabled();

export function resolveBinary(command: string): string | null {
  const pathValue = process.env.PATH || '';
  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // keep scanning
    }
  }
  return null;
}

const MODEL_DISCOVERY_TIMEOUT_MS = 10_000;
const MODEL_DISCOVERY_TTL_MS = 5 * 60_000;
// Bound the process output, not the number of models in a valid catalogue.
const MAX_DISCOVERY_BYTES = 2_000_000;
const discoveryCache = new Map<
  string,
  { at: number; options: AgentCliModelOption[] }
>();

/** Spawn one discovery command, parse its stdout, and cache the options. */
async function discoverCliModels(
  binaryPath: string,
  args: string[],
  parse: (output: string) => AgentCliModelOption[]
): Promise<AgentCliModelOption[]> {
  const cacheKey = `${binaryPath} ${args.join(' ')}`;
  const cached = discoveryCache.get(cacheKey);
  if (cached && Date.now() - cached.at < MODEL_DISCOVERY_TTL_MS) {
    return cached.options;
  }
  const options = await new Promise<AgentCliModelOption[]>(resolve => {
    const child = spawn(binaryPath, args, {
      env: process.env,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve([]);
    }, MODEL_DISCOVERY_TIMEOUT_MS);
    child.stdout.on('data', (data: Buffer) => {
      size += data.length;
      if (size > MAX_DISCOVERY_BYTES) child.kill('SIGKILL');
      else chunks.push(data);
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve([]);
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0 || size > MAX_DISCOVERY_BYTES) return resolve([]);
      const seen = new Set<string>();
      resolve(
        parse(Buffer.concat(chunks).toString('utf8')).filter(({ id }) => {
          if (!/^[\w./:@+-]{1,200}$/.test(id) || seen.has(id)) return false;
          seen.add(id);
          return true;
        })
      );
    });
  });
  discoveryCache.set(cacheKey, { at: Date.now(), options });
  return options;
}

/** `opencode models` prints one provider/model id per line. */
function parseOpencodeCatalog(output: string): AgentCliModelOption[] {
  return output
    .split('\n')
    .map(line => line.trim())
    .filter(line => /^[\w.-]+\/[\w./:@+-]+$/.test(line))
    .map(id => ({ id, label: id }));
}

/** Pi prints a padded table. Keep the provider, even for nested model IDs. */
function parsePiCatalog(output: string): AgentCliModelOption[] {
  const lines = output.split('\n').map(line => line.trim());
  const header = lines.findIndex(line =>
    /^provider\s+model\s+context\s+max-out\s+thinking\s+images$/.test(line)
  );
  if (header === -1) return [];
  const options: AgentCliModelOption[] = [];
  for (const line of lines.slice(header + 1)) {
    const row =
      /^([\w.-]+)\s+([\w./:@+-]+)\s+\d+(?:\.\d+)?[KM]?\s+\d+(?:\.\d+)?[KM]?\s+(?:yes|no)\s+(?:yes|no)$/.exec(
        line
      );
    if (!row) continue;
    const id = row[1] + '/' + row[2];
    options.push({ id, label: id });
  }
  return options;
}

/** Rows arrive as `{ models: [{ model_id, model_name }] }`. */
function parseKiroCatalog(output: string): AgentCliModelOption[] {
  try {
    const parsed = JSON.parse(output) as { models?: unknown } | null;
    const catalogue = parsed?.models;
    if (!Array.isArray(catalogue)) return [];
    const options: AgentCliModelOption[] = [];
    for (const row of catalogue) {
      if (!row || typeof row !== 'object') continue;
      const record = row as { model_id?: unknown; model_name?: unknown };
      if (typeof record.model_id !== 'string' || !record.model_id) continue;
      options.push({
        id: record.model_id,
        label:
          typeof record.model_name === 'string' && record.model_name
            ? record.model_name
            : record.model_id,
      });
    }
    return options;
  } catch {
    return [];
  }
}

function roleLabel(role: ChatMessage['role']): string {
  if (role === 'assistant') return 'Assistant';
  if (role === 'system') return 'System';
  return 'User';
}

export function buildAgentPrompt(messages: readonly ChatMessage[]): string {
  const context = messages.slice(-MAX_CONTEXT_MESSAGES);
  const transcript = context
    .map(message => `${roleLabel(message.role)}: ${message.content}`)
    .join('\n\n');

  return [
    'You are the assistant in an ongoing chat conversation. The conversation so far:',
    '',
    transcript,
    '',
    'Reply to the last user message. Respond with the reply text only — no role prefix.',
  ].join('\n');
}

/** Simple push-based async queue bridging child-process events to a generator. */
class ChunkQueue {
  private chunks: PluginStreamChunk[] = [];
  private waiters: Array<() => void> = [];
  private finished = false;
  private failure: Error | null = null;

  push(chunk: PluginStreamChunk) {
    if (this.finished) return;
    this.chunks.push(chunk);
    this.wake();
  }

  finish(error?: Error) {
    if (this.finished) return;
    this.finished = true;
    this.failure = error ?? null;
    this.wake();
  }

  private wake() {
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) waiter();
  }

  async *drain(): AsyncGenerator<PluginStreamChunk, void, unknown> {
    for (;;) {
      while (this.chunks.length > 0) {
        yield this.chunks.shift() as PluginStreamChunk;
      }
      if (this.finished) {
        if (this.failure) throw this.failure;
        return;
      }
      await new Promise<void>(resolve => this.waiters.push(resolve));
    }
  }
}

export interface AgentParserSink {
  push(chunk: PluginStreamChunk): void;
}

export interface ParserState {
  emittedContent: boolean;
  agentSessionId?: string;
  itemErrors: string[];
  /** Per-part emitted text length for parsers that stream snapshots. */
  partTextLengths: Record<string, number>;
  /** The run a Muse turn answers in; its child runs are not the reply. */
  mainRunId?: string;
  usage?: AgentCliUsageState;
}

export function parseClaudeLine(
  line: string,
  queue: AgentParserSink,
  state: ParserState
): void {
  const event = JSON.parse(line) as Record<string, unknown>;
  captureAgentCliUsage('claude', event, state);
  if (event.type === 'system' && event.subtype === 'init') {
    if (typeof event.session_id === 'string') {
      state.agentSessionId = event.session_id;
    }
    return;
  }
  if (event.type === 'stream_event') {
    const inner = event.event as
      | {
          type?: string;
          delta?: { type?: string; text?: string; thinking?: string };
        }
      | undefined;
    if (inner?.type === 'content_block_delta') {
      if (inner.delta?.type === 'text_delta' && inner.delta.text) {
        state.emittedContent = true;
        queue.push({ type: 'content', content: inner.delta.text });
      } else if (
        inner.delta?.type === 'thinking_delta' &&
        inner.delta.thinking
      ) {
        queue.push({ type: 'reasoning', content: inner.delta.thinking });
      }
    }
    return;
  }
  if (event.type === 'result') {
    if (event.is_error) {
      const detail =
        typeof event.result === 'string' ? event.result : 'agent error';
      throw new Error(`Claude Code failed: ${detail}`);
    }
    // Older CLIs without partial events still return the final text here.
    if (!state.emittedContent && typeof event.result === 'string') {
      state.emittedContent = true;
      queue.push({ type: 'content', content: event.result });
    }
  }
}

export function parseCodexLine(
  line: string,
  queue: AgentParserSink,
  state: ParserState
): void {
  const event = JSON.parse(line) as Record<string, unknown>;
  captureAgentCliUsage('codex', event, state);
  if (event.type === 'thread.started' && typeof event.thread_id === 'string') {
    state.agentSessionId = event.thread_id;
    return;
  }
  if (event.type === 'item.completed') {
    const item = event.item as
      { type?: string; text?: string; message?: string } | undefined;
    if (item?.type === 'agent_message' && item.text) {
      state.emittedContent = true;
      queue.push({ type: 'content', content: item.text });
    } else if (item?.type === 'reasoning' && item.text) {
      queue.push({ type: 'reasoning', content: item.text });
    } else if (item?.type === 'error' && (item.message || item.text)) {
      // Codex reports non-fatal warnings as error items; only surface them if
      // the run produces no answer at all.
      state.itemErrors.push(item.message || item.text || 'unknown error');
    }
    return;
  }
  if (event.type === 'turn.failed') {
    const error = event.error as { message?: string } | undefined;
    throw new Error(`Codex failed: ${error?.message || 'turn failed'}`);
  }
  if (event.type === 'error') {
    throw new Error(
      `Codex failed: ${typeof event.message === 'string' ? event.message : 'agent error'}`
    );
  }
}

export function parseOpencodeLine(
  line: string,
  queue: AgentParserSink,
  state: ParserState
): void {
  const event = JSON.parse(line) as Record<string, unknown>;
  captureAgentCliUsage('opencode', event, state);
  if (typeof event.sessionID === 'string' && !state.agentSessionId) {
    state.agentSessionId = event.sessionID;
  }
  if (event.type === 'error') {
    const error = event.error as
      { name?: string; data?: { message?: string } } | undefined;
    state.itemErrors.push(
      error?.data?.message || error?.name || 'opencode error'
    );
    return;
  }
  const part = event.part as
    | { id?: string; type?: string; text?: string; ignored?: boolean }
    | undefined;
  if (!part || typeof part.type !== 'string' || part.ignored) return;

  // v1.16 emits each text/reasoning part once, complete, when it finishes —
  // there is no delta stream. The part-id guard dedupes defensively.
  if (
    (part.type === 'text' || part.type === 'reasoning') &&
    typeof part.text === 'string' &&
    part.text
  ) {
    const key = `${part.type}:${part.id || 'default'}`;
    if (state.partTextLengths[key]) return;
    state.partTextLengths[key] = part.text.length;
    if (part.type === 'text') {
      state.emittedContent = true;
      queue.push({ type: 'content', content: part.text });
    } else {
      queue.push({ type: 'reasoning', content: part.text });
    }
  }
}

export function parsePiLine(
  line: string,
  queue: AgentParserSink,
  state: ParserState
): void {
  const event = JSON.parse(line) as Record<string, unknown>;
  captureAgentCliUsage('pi', event, state);
  if (event.type === 'session' && typeof event.id === 'string') {
    state.agentSessionId = event.id;
    return;
  }
  if (event.type === 'message_update') {
    const inner = event.assistantMessageEvent as
      { type?: string; delta?: string } | undefined;
    if (inner?.type === 'text_delta' && inner.delta) {
      state.emittedContent = true;
      queue.push({ type: 'content', content: inner.delta });
    } else if (inner?.type === 'thinking_delta' && inner.delta) {
      queue.push({ type: 'reasoning', content: inner.delta });
    }
    return;
  }
  if (event.type === 'turn_end' && !state.emittedContent) {
    const message = event.message as
      | { role?: string; content?: Array<{ type?: string; text?: string }> }
      | undefined;
    if (message?.role === 'assistant') {
      const text = (message.content || [])
        .filter(item => item.type === 'text' && item.text)
        .map(item => item.text)
        .join('');
      if (text) {
        state.emittedContent = true;
        queue.push({ type: 'content', content: text });
      }
    }
    return;
  }
  if (event.type === 'error') {
    const detail =
      typeof event.message === 'string' ? event.message : 'agent error';
    state.itemErrors.push(detail);
  }
}

/**
 * Muse Code's exec stream is its session event log: one record per line,
 * keyed by `payload_type`. The reply streams as output deltas of the main
 * run and is repeated whole in the terminal record.
 */
export function parseMuseLine(
  line: string,
  queue: AgentParserSink,
  state: ParserState
): void {
  const event = JSON.parse(line) as Record<string, unknown>;
  captureAgentCliUsage('muse', event, state);
  const stream = event.stream as { kind?: unknown; id?: unknown } | undefined;
  if (
    stream?.kind === 'session' &&
    typeof stream.id === 'string' &&
    !state.agentSessionId
  ) {
    state.agentSessionId = stream.id;
  }
  const payload = event.payload as
    | {
        text?: unknown;
        reason?: unknown;
        terminal?: unknown;
        run_stream?: { id?: unknown };
      }
    | undefined;
  if (!payload) return;
  const runId =
    typeof payload.run_stream?.id === 'string'
      ? payload.run_stream.id
      : undefined;
  if (event.payload_type === 'run.lifecycle.started') {
    state.mainRunId ??= runId;
    return;
  }
  // Subagents and background reviewers run as child runs of their own.
  if (state.mainRunId && runId && runId !== state.mainRunId) return;
  if (event.payload_type === 'run.output.delta') {
    if (typeof payload.text === 'string' && payload.text) {
      state.emittedContent = true;
      queue.push({ type: 'content', content: payload.text });
    }
    return;
  }
  if (event.payload_type === 'run.terminal.completed') {
    if (
      !state.emittedContent &&
      typeof payload.text === 'string' &&
      payload.text
    ) {
      state.emittedContent = true;
      queue.push({ type: 'content', content: payload.text });
    }
    return;
  }
  if (
    event.payload_type === 'run.terminal.failed' ||
    event.payload_type === 'run.terminal.cancelled'
  ) {
    const detail =
      typeof payload.reason === 'string' && payload.reason
        ? payload.reason
        : String(payload.terminal ?? 'failed');
    throw new Error(`Muse Code failed: ${detail}`);
  }
}

/** Kiro streams text blocks as `{ type: 'text', text }` inside updates. */
function kiroContentText(content: unknown): string | undefined {
  if (typeof content === 'string' && content) return content;
  if (!content || typeof content !== 'object') return undefined;
  const text = (content as { text?: unknown }).text;
  return typeof text === 'string' && text ? text : undefined;
}

export function parseKiroLine(
  line: string,
  queue: AgentParserSink,
  state: ParserState
): void {
  const event = JSON.parse(line) as Record<string, unknown>;
  const data = event.data as
    | {
        sessionId?: unknown;
        update?: unknown;
        finalText?: unknown;
        status?: unknown;
        message?: unknown;
      }
    | undefined;
  if (
    typeof data?.sessionId === 'string' &&
    data.sessionId &&
    !state.agentSessionId
  ) {
    state.agentSessionId = data.sessionId;
  }
  if (event.type === 'runError') {
    const detail =
      typeof data?.message === 'string' ? data.message : 'agent error';
    throw new Error(`Kiro failed: ${detail}`);
  }
  if (event.type === 'runFinished') {
    if (typeof data?.status === 'string' && data.status !== 'success') {
      throw new Error(`Kiro failed: ${data.status}`);
    }
    // A run without streamed chunks still returns its finished text here.
    if (
      !state.emittedContent &&
      typeof data?.finalText === 'string' &&
      data.finalText
    ) {
      state.emittedContent = true;
      queue.push({ type: 'content', content: data.finalText });
    }
    return;
  }
  if (event.type !== 'sessionUpdate') return;
  const update = data?.update as
    { sessionUpdate?: unknown; content?: unknown } | undefined;
  if (!update || typeof update.sessionUpdate !== 'string') return;
  const text = kiroContentText(update.content);
  if (!text) return;
  if (update.sessionUpdate === 'agent_message_chunk') {
    state.emittedContent = true;
    queue.push({ type: 'content', content: text });
  } else if (update.sessionUpdate === 'agent_thought_chunk') {
    queue.push({ type: 'reasoning', content: text });
  }
}

/** The model choices Chat offers for one installed CLI. */
async function agentCliModelOptions(
  definition: AgentCliDefinition,
  binaryPath: string
): Promise<AgentCliModelOption[]> {
  let options = definition.modelOptions ?? [];
  if (definition.discoverModels) {
    try {
      const discovered = await definition.discoverModels(binaryPath);
      if (discovered.length > 0) options = discovered;
    } catch (error) {
      logger.warn(`Model discovery failed for ${definition.command}:`, error);
    }
  }
  return options;
}

export interface InstalledAgentCli {
  binaryPath: string;
  /** Chat lists no CLI-default entry for this CLI. */
  requiresModel: boolean;
  options: AgentCliModelOption[];
}

/**
 * One CLI exactly as Chat sees it on this server: where it is installed and
 * the model choices Chat lists for it. Null when it is not on the PATH.
 * Work offers the same entries, so the two pickers cannot drift apart.
 */
export async function findInstalledAgentCli(
  id: string
): Promise<InstalledAgentCli | null> {
  const definition = AGENT_CLI_DEFINITIONS.find(
    item => item.id === id && !item.inProcess
  );
  if (!definition) return null;
  const binaryPath = resolveBinary(definition.command);
  if (!binaryPath) return null;
  return {
    binaryPath,
    requiresModel: definition.requiresModel === true,
    options: await agentCliModelOptions(definition, binaryPath),
  };
}

export class AgentCliService {
  async listAgentModels(userId?: string): Promise<AgentCliModel[]> {
    // Installed CLIs need the server opt-in and, for an account, admin; the
    // embedded Strands engine is listed on its own access mode. A call with
    // no account is internal and sees only the server opt-in.
    const cliAllowed =
      (await agentsEnabled()) &&
      (userId === undefined || (await this.isAdminUser(userId)));
    const models: AgentCliModel[] = [];
    for (const definition of AGENT_CLI_DEFINITIONS) {
      if (!definition.inProcess && !cliAllowed) continue;
      // An in-process agent exists when its engine is enabled, not when a
      // binary is on PATH, so availability is asked of the engine itself.
      if (definition.inProcess) {
        try {
          if (!(await this.inProcessAgentAvailable(definition.id, userId)))
            continue;
        } catch (error) {
          // An optional embedded engine must never hide installed CLI agents.
          logger.warn(`Embedded agent ${definition.id} is unavailable`, error);
          continue;
        }
        models.push({
          id: definition.id,
          name: definition.name,
          command: definition.command,
          binaryPath: '',
          agentId: definition.id,
        });
        if (definition.id === 'strands' && userId) {
          try {
            const { listStrandsModels } = await import('../strands/catalog.js');
            for (const model of await listStrandsModels(userId)) {
              models.push({
                id: `strands:${model.id}`,
                name: `${definition.name} · ${model.name} (${model.providerName})`,
                command: definition.command,
                binaryPath: '',
                agentId: definition.id,
              });
            }
          } catch (error) {
            logger.warn('Strands model discovery is unavailable', error);
          }
        }
        continue;
      }
      const binaryPath = resolveBinary(definition.command);
      if (!binaryPath) continue;

      if (!definition.requiresModel) {
        models.push({
          id: definition.id,
          name: definition.name,
          command: definition.command,
          binaryPath,
          agentId: definition.id,
        });
      }

      for (const option of await agentCliModelOptions(definition, binaryPath)) {
        models.push({
          id: `${definition.id}:${option.id}`,
          name: `${definition.name} · ${option.label}`,
          command: definition.command,
          binaryPath,
          agentId: definition.id,
        });
      }
    }
    return models;
  }

  /**
   * Whether an in-process agent can serve a turn for this account right now.
   * Strands follows its own access mode, read live on every call.
   * @param agentId - the in-process agent to check.
   * @param userId - the requesting account.
   * @returns true when the agent is available.
   */
  async inProcessAgentAvailable(
    agentId: string,
    userId?: string
  ): Promise<boolean> {
    if (agentId !== 'strands' || !userId) return false;
    const user = await userModel.getUserById(userId);
    if (!user) return false;
    return userHasStrandsAccess(user);
  }

  async isAdminUser(userId: string): Promise<boolean> {
    const user = await userModel.getUserById(userId);
    return user?.role === 'admin';
  }

  /**
   * Serve one turn from an in-process agent, in the pipeline's chunk shape.
   *
   * The engine is not a process, so there is no prompt to pipe and no stdout
   * to parse: the turn arrives as engine events, and this maps them onto the
   * same chunk vocabulary the CLI parsers produce. Tool calls the engine makes
   * are not surfaced as chunks because the engine executes them itself; a
   * turn therefore reads as the assistant's text.
   *
   * @param definition - the in-process agent definition.
   * @param messages - conversation so far, oldest first.
   * @param userId - the requesting account.
   * @param options - model override and cancellation.
   */
  private async *executeInProcessAgentStreamRequest(
    definition: AgentCliDefinition,
    messages: readonly ChatMessage[],
    userId: string,
    options: { cwd?: string; model?: string; signal?: AbortSignal }
  ): AsyncGenerator<PluginStreamChunk, void, unknown> {
    if (!(await this.inProcessAgentAvailable(definition.id, userId))) {
      throw new Error(`${definition.name} is not enabled for this account.`);
    }
    throwIfChatGenerationCancelled(options.signal);
    const signal = AbortSignal.any([
      ...(options.signal ? [options.signal] : []),
      AbortSignal.timeout(AGENT_TIMEOUT_MS),
    ]);
    const { getStrandsEngine } = await import('../strands/runtime.js');
    const engine = await getStrandsEngine();
    let outputCharacters = 0;
    try {
      for await (const event of engine.chatTurn(userId, messages, {
        model: options.model ?? definition.id,
        signal,
      })) {
        throwIfChatGenerationCancelled(signal);
        if (event.type === 'text' || event.type === 'reasoning') {
          outputCharacters += event.text.length;
          if (outputCharacters > MAX_OUTPUT_CHARS) {
            throw new Error('Embedded agent output exceeded the limit.');
          }
          yield {
            type: event.type === 'reasoning' ? 'reasoning' : 'content',
            content: event.text,
          };
        } else if (event.type === 'error') {
          throw new Error(event.message);
        } else if (event.type === 'done') {
          if (event.usage) {
            yield {
              type: 'usage',
              usage: {
                promptTokens: event.usage.inputTokens,
                completionTokens: event.usage.outputTokens,
                totalTokens: event.usage.inputTokens + event.usage.outputTokens,
              },
            };
          }
          yield { type: 'done', doneReason: event.stopReason };
        }
      }
    } catch (error) {
      if (options.signal?.aborted) throw new ChatGenerationCancelledError();
      throw error;
    }
  }

  async assertAgentAccess(
    userId: string,
    agentId?: string
  ): Promise<AgentCliDefinition[]> {
    if (agentId === 'strands') {
      // Strands is governed by its own access mode, not the CLI opt-in.
      if (!(await this.inProcessAgentAvailable(agentId, userId))) {
        throw new Error('Strands is not enabled for this account.');
      }
      return AGENT_CLI_DEFINITIONS;
    }
    if (!(await agentsEnabled())) {
      throw new Error('Agent CLI models are disabled on this server.');
    }
    if (!(await this.isAdminUser(userId))) {
      throw new Error('Agent CLI models require an admin account.');
    }
    return AGENT_CLI_DEFINITIONS;
  }

  async *executeAgentStreamRequest(
    agentId: string,
    messages: readonly ChatMessage[],
    userId: string,
    options: { cwd?: string; model?: string; signal?: AbortSignal } = {}
  ): AsyncGenerator<PluginStreamChunk, void, unknown> {
    throwIfChatGenerationCancelled(options.signal);
    await this.assertAgentAccess(userId, agentId);
    const definition = AGENT_CLI_DEFINITIONS.find(
      candidate => candidate.id === agentId
    );
    if (!definition) {
      throw new Error(`Unknown agent CLI "${agentId}".`);
    }
    if (definition.inProcess) {
      yield* this.executeInProcessAgentStreamRequest(
        definition,
        messages,
        userId,
        options
      );
      return;
    }
    const binaryPath = resolveBinary(definition.command);
    if (!binaryPath) {
      throw new Error(
        `The "${definition.command}" CLI is not installed on this server.`
      );
    }

    // Selector entries are "<cliId>" (CLI default) or "<cliId>:<model>".
    const model =
      options.model && options.model.startsWith(`${definition.id}:`)
        ? options.model.slice(definition.id.length + 1)
        : undefined;
    if (definition.requiresModel && !model) {
      throw new Error(
        `${definition.name} needs an explicit model — pick one from the Agents group.`
      );
    }

    const prompt = buildAgentPrompt(messages);
    // A private directory per turn, for the prompt file and the scratch
    // workspace of the CLIs that use them; removed when the turn ends.
    const turnDirectory =
      definition.promptFileOption || definition.scratchWorkspace
        ? fs.mkdtempSync(path.join(os.tmpdir(), 'libre-agent-turn-'))
        : undefined;
    const removeTurnDirectory = () => {
      if (turnDirectory) {
        fs.rmSync(turnDirectory, { recursive: true, force: true });
      }
    };
    let promptArgs: string[] = [];
    let cwd =
      options.cwd && fs.existsSync(options.cwd) ? options.cwd : os.homedir();
    try {
      if (turnDirectory && definition.promptFileOption) {
        const promptFile = path.join(turnDirectory, 'prompt.md');
        fs.writeFileSync(promptFile, prompt, { mode: 0o600 });
        promptArgs = [definition.promptFileOption, promptFile];
      }
      if (turnDirectory && definition.scratchWorkspace && !options.cwd) {
        cwd = path.join(turnDirectory, 'workspace');
        fs.mkdirSync(cwd, { mode: 0o700 });
      }
    } catch (error) {
      removeTurnDirectory();
      throw error;
    }
    const queue = new ChunkQueue();
    const state: ParserState = {
      emittedContent: false,
      itemErrors: [],
      partTextLengths: {},
    };
    const parseLine = {
      claude: parseClaudeLine,
      codex: parseCodexLine,
      kiro: parseKiroLine,
      muse: parseMuseLine,
      opencode: parseOpencodeLine,
      pi: parsePiLine,
    }[definition.parser];

    logger.info(
      `Spawning agent CLI ${definition.id} (${binaryPath}) in ${cwd} for user ${userId}`
    );

    const child = spawn(
      binaryPath,
      [...definition.buildArgs(model), ...promptArgs],
      {
        cwd,
        env: process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );

    let stdoutBuffer = '';
    let stderrBuffer = '';
    let totalChars = 0;
    let settled = false;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
    const startedAt = Date.now();

    const recordUsage = (status: 'success' | 'error' | 'cancelled') => {
      pluginUsageService.record({
        userId,
        pluginId: `agent-cli:${definition.id}`,
        pluginName: definition.name,
        capability: 'chat',
        model: options.model || definition.id,
        status,
        durationMs: Date.now() - startedAt,
        tokens: agentCliTokenUsage(state.usage),
      });
    };

    const timeout = setTimeout(() => {
      fail(new Error(`Agent CLI timed out after ${AGENT_TIMEOUT_MS}ms.`));
      child.kill('SIGKILL');
    }, AGENT_TIMEOUT_MS);

    const cleanup = () => {
      clearTimeout(timeout);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      options.signal?.removeEventListener('abort', cancel);
    };

    const fail = (error: Error, status: 'error' | 'cancelled' = 'error') => {
      if (settled) return;
      settled = true;
      cleanup();
      recordUsage(status);
      queue.finish(error);
    };

    const succeed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      recordUsage('success');
      const usage = agentCliTokenUsage(state.usage);
      if (usage) queue.push({ type: 'usage', usage });
      const metadata: Record<string, unknown> = { agentCli: definition.id };
      if (state.agentSessionId) {
        metadata.agentSessionId = state.agentSessionId;
      }
      queue.push({ type: 'done', providerMetadata: metadata });
      queue.finish();
    };

    const cancel = () => {
      const reason =
        options.signal?.reason instanceof Error
          ? options.signal.reason
          : new ChatGenerationCancelledError();
      fail(reason, 'cancelled');
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        forceKillTimer = setTimeout(() => child.kill('SIGKILL'), 1_000);
        forceKillTimer.unref?.();
      }
    };

    options.signal?.addEventListener('abort', cancel, { once: true });
    if (options.signal?.aborted) cancel();

    const handleLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) return;
      try {
        parseLine(trimmed, queue, state);
      } catch (error) {
        if (error instanceof SyntaxError) return; // partial/non-JSON line
        fail(error instanceof Error ? error : new Error(String(error)));
        child.kill('SIGKILL');
      }
    };

    child.stdout.on('data', (data: Buffer) => {
      if (settled) return;
      totalChars += data.length;
      if (totalChars > MAX_OUTPUT_CHARS) {
        fail(new Error('Agent CLI output exceeded the size limit.'));
        child.kill('SIGKILL');
        return;
      }
      stdoutBuffer += data.toString();
      let newlineIndex = stdoutBuffer.indexOf('\n');
      while (newlineIndex !== -1) {
        handleLine(stdoutBuffer.slice(0, newlineIndex));
        stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
        newlineIndex = stdoutBuffer.indexOf('\n');
      }
    });

    child.stderr.on('data', (data: Buffer) => {
      if (stderrBuffer.length < MAX_STDERR_CHARS) {
        stderrBuffer += data.toString().slice(0, MAX_STDERR_CHARS);
      }
    });

    child.on('error', error => {
      fail(
        new Error(`Failed to start ${definition.command}: ${error.message}`)
      );
    });

    child.on('close', (code, signal) => {
      if (stdoutBuffer && !settled) handleLine(stdoutBuffer);
      if (settled) {
        if (forceKillTimer) clearTimeout(forceKillTimer);
        return;
      }
      if (code !== 0) {
        fail(
          new Error(
            `${definition.name} exited unsuccessfully (${signal || code}).`
          )
        );
        return;
      }
      if (state.emittedContent) {
        succeed();
        return;
      }
      const detail =
        state.itemErrors[0] || stderrBuffer.trim() || `exit code ${code}`;
      fail(new Error(`${definition.name} produced no reply (${detail}).`));
    });

    child.stdin.on('error', () => {
      // The CLI may exit before consuming the prompt; close handles reporting.
    });
    if (!settled) {
      if (!promptArgs.length) child.stdin.write(prompt);
      child.stdin.end();
    }

    try {
      yield* queue.drain();
    } finally {
      // Iterator return/throw is also cancellation, even if no external
      // AbortSignal fired. Stop the process and finalize its one usage row.
      if (!settled) cancel();
      removeTurnDirectory();
    }
  }
}

const agentCliService = new AgentCliService();
export default agentCliService;
