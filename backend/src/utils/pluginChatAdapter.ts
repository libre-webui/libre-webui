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

import { createHash } from 'crypto';
import { isMistral5Model } from './pluginModelCatalog.js';
import { pluginContentChunks } from './pluginStreamAdapter.js';
import {
  bedrockAnthropicModelName,
  pluginChatProtocol,
} from './bedrockMantle.js';
import type {
  ChatMessage,
  GenerationOptions,
  Plugin,
  PluginApiMode,
  PluginResponse,
  ProviderToolSpec,
} from '../types/index.js';
import {
  buildOpenAIResponsesPayload,
  normalizeOpenAIResponsesResponse,
} from './openAIResponsesAdapter.js';
import {
  convertGeminiResponse,
  geminiSamplingConfig,
  resolveGeminiThinking,
  toGeminiContents,
  toGeminiTools,
} from './geminiProtocol.js';
import {
  fitThinkingBudget,
  normalizeThinkingPreference,
  standardThinkingEffort,
  thinkingBudgetTokens,
  thinkingEffort,
} from './thinkingOptions.js';

export type PluginVariables = Record<string, string | number | boolean>;

export interface PluginChatParameters {
  temperature: number;
  maxTokens?: number;
  topP?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  shouldStream: boolean;
}

export interface PluginChatPayloadResult {
  payload: Record<string, unknown>;
  headers?: Record<string, string>;
}

type OpenAICompatibleSamplingParameters = Partial<{
  temperature: number;
  top_p: number;
  frequency_penalty: number;
  presence_penalty: number;
}>;

const KIMI_CODE_FIXED_SAMPLING_VARIABLES = new Set([
  'temperature',
  'top_p',
  'frequency_penalty',
  'presence_penalty',
]);

const ANTHROPIC_LEGACY_SAMPLING_MODELS = new Set([
  'claude-haiku-4-5',
  'claude-haiku-4-5-20251001',
  'claude-opus-4-1',
  'claude-opus-4-1-20250805',
  'claude-opus-4-5',
  'claude-opus-4-5-20251101',
  'claude-opus-4-6',
  'claude-sonnet-4-5',
  'claude-sonnet-4-5-20250929',
  'claude-sonnet-4-6',
]);

/**
 * Documented max_tokens ceilings by model family, longest prefix first. A
 * thinking budget raised max_tokens past what the model accepts — 17,408 on
 * a model that stops at 8,192 is a 400 the user could not predict — so the
 * request is clamped to the ceiling and the budget shrinks with it. Unknown
 * families are not clamped: a wrong ceiling would truncate real replies.
 */
const ANTHROPIC_MAX_OUTPUT_TOKENS: ReadonlyArray<[string, number]> = [
  ['claude-3-7-sonnet', 64000],
  ['claude-3-5-sonnet', 8192],
  ['claude-3-5-haiku', 8192],
  ['claude-3-haiku', 4096],
  ['claude-3-opus', 4096],
  ['claude-3-sonnet', 4096],
  ['claude-sonnet-4-6', 128000],
  ['claude-sonnet-4', 64000],
  ['claude-haiku-4', 64000],
  ['claude-opus-4-8', 128000],
  ['claude-opus-4-7', 128000],
  ['claude-opus-4-6', 128000],
  ['claude-opus-4-5', 64000],
  ['claude-opus-4', 32000],
  ['claude-fable-5', 128000],
  ['claude-mythos-5', 128000],
  ['claude-opus-5', 128000],
  ['claude-sonnet-5', 128000],
  ['claude-haiku-5-5', 128000],
];

/**
 * Claude models that reject manual thinking budgets (`type: 'enabled'` is a
 * 400 from Claude Opus 4.7 on). Thinking on sends `adaptive`, and a named
 * level becomes `output_config.effort`. Left unset, the Claude 5 models think
 * adaptively and Opus 4.7 and 4.8 do not think. How each one switches
 * thinking off differs, so that is listed separately. Opus 4.6 and Sonnet 4.6
 * still take budgets (deprecated) and stay on them.
 */
const ANTHROPIC_ADAPTIVE_THINKING_MODELS = new Set([
  'claude-fable-5',
  'claude-fable-5-1',
  'claude-fable-5-2',
  'claude-mythos-preview',
  'claude-mythos-5',
  'claude-mythos-5-1',
  'claude-mythos-5-2',
  'claude-opus-4-7',
  'claude-opus-4-8',
  'claude-opus-5',
  'claude-opus-5-5',
  'claude-sonnet-5',
  'claude-sonnet-5-5',
  'claude-opus-5-6',
  'claude-sonnet-5-6',
  'claude-haiku-5-5',
]);

/**
 * Adaptive models whose lowest setting is `between_tools`, which keeps
 * up-front thinking off; they reject `disabled`.
 */
const ANTHROPIC_BETWEEN_TOOLS_MODELS = new Set(['claude-sonnet-5-5']);

/**
 * Adaptive models that accept `disabled`. Claude Opus 5 and Haiku 5.5 accept
 * it only at high effort or below; off sends no effort, so the request runs at
 * the model's default level (high and medium). Adaptive models in neither set
 * (Fable 5.x, Mythos 5.x, Opus 5.5/5.6 and Sonnet 5.6) have no way to switch thinking off.
 */
const ANTHROPIC_DISABLED_THINKING_MODELS = new Set([
  'claude-haiku-5-5',
  'claude-opus-4-7',
  'claude-opus-4-8',
  'claude-opus-5',
  'claude-sonnet-5',
]);

/** Room for adaptive thinking plus the answer when no ceiling was set. */
const ANTHROPIC_ADAPTIVE_DEFAULT_MAX_TOKENS = 16384;

function anthropicAdaptiveThinking(
  model: string,
  think: GenerationOptions['think']
): Record<string, unknown> {
  const preference = normalizeThinkingPreference(think);
  if (preference === undefined) return {};
  if (preference === false) {
    if (ANTHROPIC_BETWEEN_TOOLS_MODELS.has(model)) {
      return { thinking: { type: 'between_tools' } };
    }
    return ANTHROPIC_DISABLED_THINKING_MODELS.has(model)
      ? { thinking: { type: 'disabled' } }
      : {};
  }
  return {
    thinking: { type: 'adaptive' },
    ...(preference === true ? {} : { output_config: { effort: preference } }),
  };
}

export function anthropicMaxOutputTokens(model: string): number | undefined {
  const name = bedrockAnthropicModelName(model).toLowerCase();
  for (const [prefix, ceiling] of ANTHROPIC_MAX_OUTPUT_TOKENS) {
    if (name.startsWith(prefix)) return ceiling;
  }
  return undefined;
}

// OpenRouter uses dotted versions. Its catalog lists the same output limit
// and fixed sampling for these two models on both OpenAI-compatible routes.
function isOpenRouterClaude56(
  plugin: Pick<Plugin, 'id'>,
  model: string | undefined
): boolean {
  return (
    plugin.id === 'openrouter' &&
    (model === 'anthropic/claude-opus-5.6' ||
      model === 'anthropic/claude-sonnet-5.6')
  );
}

export function resolvePluginChatParameters(
  plugin: Pick<Plugin, 'id'>,
  model: string,
  options: GenerationOptions = {},
  pluginVars: PluginVariables = {}
): PluginChatParameters {
  const maxTokens =
    options.num_predict === -1
      ? undefined
      : (options.num_predict ?? (pluginVars.max_tokens as number | undefined));
  return {
    temperature:
      options.temperature ??
      (pluginVars.temperature as number | undefined) ??
      0.7,
    maxTokens:
      maxTokens !== undefined && isOpenRouterClaude56(plugin, model)
        ? Math.min(maxTokens, 128000)
        : maxTokens,
    topP:
      options.top_p ?? (pluginVars.top_p as number | undefined) ?? undefined,
    frequencyPenalty:
      (pluginVars.frequency_penalty as number | undefined) ?? undefined,
    presencePenalty:
      (pluginVars.presence_penalty as number | undefined) ?? undefined,
    shouldStream: (pluginVars.stream as boolean | undefined) ?? false,
  };
}

export function applyPluginDefinitionPolicy(plugin: Plugin): Plugin {
  if (plugin.id !== 'kimi-code' || !plugin.variables) {
    return plugin;
  }

  const variables = plugin.variables.filter(
    variable => !KIMI_CODE_FIXED_SAMPLING_VARIABLES.has(variable.name)
  );
  return variables.length === plugin.variables.length
    ? plugin
    : { ...plugin, variables };
}

const OPENAI_PRO_MODEL = /^gpt-5\.[245]-pro(?:-\d{4}-\d{2}-\d{2})?$/;

const OPENAI_CODEX_53_MODEL = /^gpt-5\.3-codex(?:-\d{4}-\d{2}-\d{2})?$/;

const OPENAI_CYBER_MODEL =
  /^gpt-(?:5\.5-cyber-preview|5\.6-cyber|6-cyber|6\.2-cyber)$/;
const OPENAI_DAYBREAK_ALIAS = /^gpt-daybreak-(?:blue|red)-latest$/;

/** Only an explicitly selected Cyber model needs a program field. */
export function openAIResponseAccess(
  plugin: Pick<Plugin, 'id'>,
  model: string
) {
  return plugin.id === 'openai' && OPENAI_CYBER_MODEL.test(model)
    ? { cyber: 'daybreak_red' }
    : undefined;
}

export function openAIModelSupportsMode(
  model: string,
  mode: PluginApiMode
): boolean {
  if (
    OPENAI_PRO_MODEL.test(model) ||
    OPENAI_CODEX_53_MODEL.test(model) ||
    OPENAI_CYBER_MODEL.test(model) ||
    OPENAI_DAYBREAK_ALIAS.test(model)
  ) {
    return mode === 'responses';
  }
  if (/^gpt-(?:4o(?:-mini)?-)?audio(?:[.-]|$)/.test(model))
    return mode === 'chat_completions';
  if (/^gpt-(?:4o(?:-mini)?-)?(?:live|realtime)(?:[.-]|$)/.test(model))
    return false;
  return true;
}

/** Codex OAuth requires SSE. GPT-5.5 Pro returns one Responses document. */
export function shouldStreamResponses(
  plugin: Pick<Plugin, 'id'>,
  model: string,
  requested: boolean
): boolean {
  if (plugin.id === 'codex-oauth') return true;
  if (
    plugin.id === 'openai' &&
    /^gpt-5\.5-pro(?:-\d{4}-\d{2}-\d{2})?$/.test(model)
  )
    return false;
  return requested;
}

/**
 * OpenAI's reasoning models, GPT-5 onward and the o-series, take no sampling
 * parameters. The GPT-6.2 guide says to leave temperature and top_p out of
 * Chat Completions and Responses requests, OpenRouter lists neither these nor
 * the penalties for any of them, and the ChatGPT-backed codex endpoint
 * answers them with a 400. They also take their answer cap as
 * `max_completion_tokens`, which replaced `max_tokens` in Chat Completions.
 */
export function openAIModelIsReasoningOnly(model: string): boolean {
  const name = model.toLowerCase().replace(/^openai\//, '');
  if (/^o\d/.test(name) || OPENAI_DAYBREAK_ALIAS.test(name)) return true;
  const match = /^gpt-(?:daybreak-blue-)?(\d+)/.exec(name);
  return match !== null && Number(match[1]) >= 5;
}

function omitsOpenAISampling(
  plugin: Pick<Plugin, 'id'>,
  model: string | undefined
): boolean {
  if (!model) return false;
  if (plugin.id === 'bedrock' && model.startsWith('openai.')) {
    return openAIModelIsReasoningOnly(model.slice('openai.'.length));
  }
  return plugin.id === 'openai' && openAIModelIsReasoningOnly(model);
}

/** The Chat Completions field an answer cap goes out under. */
export function openAICompatibleTokenLimitField(
  plugin: Pick<Plugin, 'id'>,
  model: string
): 'max_tokens' | 'max_completion_tokens' {
  return omitsOpenAISampling(plugin, model)
    ? 'max_completion_tokens'
    : 'max_tokens';
}

export function getOpenAICompatibleSamplingParameters(
  plugin: Pick<Plugin, 'id'>,
  params: PluginChatParameters,
  model?: string
): OpenAICompatibleSamplingParameters {
  // Kimi Code models choose fixed sampling values for their active mode and
  // reject generic application preferences. Moonshot recommends omitting
  // these fields instead of sending explicit fixed values.
  if (
    plugin.id === 'kimi-code' ||
    omitsOpenAISampling(plugin, model) ||
    isOpenRouterClaude56(plugin, model)
  ) {
    return {};
  }

  return {
    temperature: params.temperature,
    top_p: params.topP,
    frequency_penalty: params.frequencyPenalty,
    presence_penalty: params.presencePenalty,
  };
}

/**
 * DeepSeek toggles reasoning with a `thinking` object on its OpenAI-compatible
 * Chat Completions endpoint instead of relying on `reasoning_effort` alone.
 * Reasoning is on by default there, so the toggle is sent only when the user
 * actually chose a thinking preference; an unset preference keeps the
 * provider's own default.
 *
 * llama.cpp's server hands `chat_template_kwargs` to the model's chat
 * template, and hybrid reasoners such as Qwen read `enable_thinking` there.
 * They think by default and ignore `reasoning_effort`, so without the switch
 * "thinking off" never reaches them and a short side task (follow-ups, a
 * summary) spends its whole budget reasoning and comes back empty.
 *
 * The MLX plugin talks to one of two servers. mlx_lm.server reads the same
 * `chat_template_kwargs`; the mlx-vlm server that runs Ternary Bonsai 2.5
 * reads a top-level `enable_thinking`. Each ignores the other's field, so
 * both are sent.
 */
export function getOpenAICompatibleThinkingParameters(
  plugin: Pick<Plugin, 'id'>,
  think: unknown
): Record<string, unknown> {
  if (
    plugin.id !== 'deepseek' &&
    plugin.id !== 'llama-cpp' &&
    plugin.id !== 'mlx-lm'
  ) {
    return {};
  }
  const preference = normalizeThinkingPreference(think);
  if (preference === undefined) return {};
  const enableThinking = preference !== false;
  if (plugin.id === 'llama-cpp') {
    return { chat_template_kwargs: { enable_thinking: enableThinking } };
  }
  if (plugin.id === 'mlx-lm') {
    return {
      enable_thinking: enableThinking,
      chat_template_kwargs: { enable_thinking: enableThinking },
    };
  }
  return {
    thinking: { type: preference === false ? 'disabled' : 'enabled' },
  };
}

/** OpenAI Chat Completions-style tool definitions from provider-neutral specs. */
export function toOpenAICompatibleTools(
  tools: readonly ProviderToolSpec[] | undefined
): Array<Record<string, unknown>> | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map(tool => ({
    type: 'function',
    function: {
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      parameters: tool.parameters ?? { type: 'object', properties: {} },
    },
  }));
}

function toAnthropicTools(
  tools: readonly ProviderToolSpec[] | undefined
): Array<Record<string, unknown>> | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map(tool => ({
    name: tool.name,
    ...(tool.description ? { description: tool.description } : {}),
    input_schema: tool.parameters ?? { type: 'object', properties: {} },
  }));
}

const parseToolArguments = (value: string): Record<string, unknown> => {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
};

function splitDataUrlImage(image: string): {
  mediaType: string;
  base64Data: string;
} {
  if (!image.startsWith('data:')) {
    return {
      mediaType: 'image/jpeg',
      base64Data: image,
    };
  }

  const match = image.match(/^data:([^;]+);base64,(.+)$/);
  return {
    mediaType: match?.[1] || 'image/jpeg',
    base64Data: match?.[2] || image,
  };
}

export function toOpenAICompatibleMessages(
  messages: ChatMessage[],
  options: {
    preserveProviderMetadata?: boolean;
    includeReasoning?: boolean;
    /** Wire field for replayed reasoning; DeepSeek names it reasoning_content. */
    reasoningField?: 'reasoning' | 'reasoning_content';
  } = {}
): Array<{
  role: string;
  content:
    | string
    | Array<
        | { type: 'text'; text: string }
        | { type: 'image_url'; image_url: { url: string } }
      >;
  providerMetadata?: Record<string, unknown>;
  reasoning?: string;
  reasoning_content?: string;
  tool_calls?: ChatMessage['tool_calls'];
  tool_call_id?: string;
}> {
  return messages.map(message => {
    const providerMetadata = options.preserveProviderMetadata
      ? message.providerMetadata
      : undefined;
    const reasoningWire =
      options.includeReasoning && message.thinking
        ? { [options.reasoningField ?? 'reasoning']: message.thinking }
        : {};
    const toolWire = {
      ...(message.tool_calls?.length ? { tool_calls: message.tool_calls } : {}),
      ...(message.tool_call_id ? { tool_call_id: message.tool_call_id } : {}),
    };
    if (message.images && message.images.length > 0) {
      const content: Array<
        | { type: 'text'; text: string }
        | { type: 'image_url'; image_url: { url: string } }
      > = [];

      for (const image of message.images) {
        const imageUrl = image.startsWith('data:')
          ? image
          : `data:image/jpeg;base64,${image}`;
        content.push({ type: 'image_url', image_url: { url: imageUrl } });
      }

      if (message.content) {
        content.push({ type: 'text', text: message.content });
      }

      return {
        role: message.role,
        content,
        ...reasoningWire,
        ...(providerMetadata ? { providerMetadata } : {}),
        ...toolWire,
      };
    }

    return {
      role: message.role,
      content: message.content,
      ...reasoningWire,
      ...(providerMetadata ? { providerMetadata } : {}),
      ...toolWire,
    };
  });
}

type AnthropicContentBlock =
  | { type: 'text'; text: string }
  | {
      type: 'image';
      source: { type: 'base64'; media_type: string; data: string };
    }
  | Record<string, unknown>;

function toAnthropicMessages(messages: ChatMessage[]): Array<{
  role: string;
  content: string | AnthropicContentBlock[];
}> {
  return messages.map(message => {
    // In-turn tool results travel back as user tool_result blocks.
    if (message.role === 'tool') {
      return {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: message.tool_call_id ?? '',
            content: message.content,
          },
        ],
      };
    }

    // An in-turn assistant round that requested tools replays its thinking
    // blocks verbatim (Anthropic requires them ahead of tool results), then
    // its text, then the tool_use blocks.
    if (message.role === 'assistant' && message.tool_calls?.length) {
      const thinkingBlocks = Array.isArray(
        message.providerMetadata?.anthropicThinkingBlocks
      )
        ? (message.providerMetadata
            .anthropicThinkingBlocks as AnthropicContentBlock[])
        : [];
      return {
        role: 'assistant',
        content: [
          ...thinkingBlocks,
          ...(message.content
            ? [{ type: 'text', text: message.content } as const]
            : []),
          ...message.tool_calls.map(call => ({
            type: 'tool_use',
            id: call.id,
            name: call.function.name,
            input: parseToolArguments(call.function.arguments),
          })),
        ],
      };
    }

    if (message.images && message.images.length > 0) {
      const content: Array<
        | { type: 'text'; text: string }
        | {
            type: 'image';
            source: { type: 'base64'; media_type: string; data: string };
          }
      > = [];

      for (const image of message.images) {
        const { mediaType, base64Data } = splitDataUrlImage(image);
        content.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: mediaType,
            data: base64Data,
          },
        });
      }

      if (message.content) {
        content.push({
          type: 'text',
          text: message.content,
        });
      }

      return {
        role: message.role,
        content,
      };
    }

    return {
      role: message.role,
      content: message.content,
    };
  });
}

/**
 * Anthropic prices thinking in tokens and takes it as its own block. The
 * budget has to fit inside max_tokens with room left for the answer; an
 * explicit user ceiling shrinks the budget rather than being raised, and the
 * model's own documented ceiling bounds them both. Adaptive models take no
 * budget, so max_tokens is left to the user or a roomy default. Chat and Work
 * both build Anthropic requests from this, so the two cannot drift.
 */
export function resolveAnthropicThinking(
  model: string,
  think: unknown,
  requestedMaxTokens: number | undefined,
  /** Ceiling for a non-adaptive request that asked for no budget. */
  defaultMaxTokens = 1024
): {
  maxTokens: number;
  /** Set when a manual budget went out; sampling parameters must then stay off. */
  budgetTokens?: number;
  fields: Record<string, unknown>;
} {
  const anthropicModel = bedrockAnthropicModelName(model);
  const adaptive = ANTHROPIC_ADAPTIVE_THINKING_MODELS.has(anthropicModel);
  const levelBudget = adaptive ? undefined : thinkingBudgetTokens(think);
  const fitted =
    levelBudget === undefined
      ? undefined
      : fitThinkingBudget(requestedMaxTokens, levelBudget);
  const modelCeiling = anthropicMaxOutputTokens(model);
  let budgetTokens = fitted?.budgetTokens;
  let maxTokens =
    fitted?.maxTokens ??
    requestedMaxTokens ??
    (adaptive ? ANTHROPIC_ADAPTIVE_DEFAULT_MAX_TOKENS : defaultMaxTokens);
  if (modelCeiling !== undefined && maxTokens > modelCeiling) {
    maxTokens = modelCeiling;
    if (budgetTokens !== undefined) {
      budgetTokens = Math.max(
        1024,
        Math.min(budgetTokens, modelCeiling - 1024)
      );
    }
  }
  return {
    maxTokens,
    budgetTokens,
    fields: {
      ...(budgetTokens !== undefined
        ? { thinking: { type: 'enabled', budget_tokens: budgetTokens } }
        : {}),
      ...(adaptive
        ? anthropicAdaptiveThinking(
            anthropicModel,
            think as GenerationOptions['think']
          )
        : {}),
    },
  };
}

const EXTRA_HIGH_REASONING_EFFORT: Readonly<Record<string, string>> = {
  // DeepSeek lists none, low, high, and max; it would quietly run `xhigh` at
  // high, so extra high asks for max.
  deepseek: 'max',
  // OpenRouter lists `xhigh` for `reasoning_effort` and maps it to the
  // nearest level each model supports.
  openrouter: 'xhigh',
};

/**
 * OpenAI's model pages list `xhigh` for every GPT model from 5.4 on (5.4 and
 * its mini and nano, 5.5, 5.6, and the GPT-6 family). Older models, and
 * gpt-5.3-codex-spark, which has no model page, are left at high.
 */
export function openAIModelTakesExtraHigh(model: string): boolean {
  const match =
    /^(?:openai\/)?gpt-(?:daybreak-blue-)?(\d+)(?:\.(\d+))?(?![\d.])/.exec(
      model.toLowerCase()
    );
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2] ?? 0);
  return major > 5 || (major === 5 && minor >= 4);
}

/**
 * The named effort an OpenAI-style provider receives. Extra high goes out as
 * the provider's own level above high where its docs list one for the model:
 * OpenAI's `xhigh` on the GPT models whose pages list it, DeepSeek's `max`,
 * and OpenRouter's `xhigh`. Everywhere else it asks for `high`, which every
 * reasoning model accepts.
 */
export function reasoningEffortFor(
  plugin: Pick<Plugin, 'id'>,
  model: string,
  think: unknown
): string | undefined {
  const level = thinkingEffort(think);
  if (plugin.id === 'openai') {
    if (OPENAI_PRO_MODEL.test(model) && level === 'low') return 'medium';
    if (
      level === 'xhigh' &&
      (OPENAI_PRO_MODEL.test(model) || OPENAI_CODEX_53_MODEL.test(model))
    ) {
      return 'xhigh';
    }
  }
  // These models have no medium or off mode. Leave the default intact for both.
  if (
    (plugin.id === 'kimi-code' && /^k3(?:\.|$|-)/.test(model)) ||
    ((plugin.id === 'mistral' || plugin.id === 'huggingface') &&
      isMistral5Model(model)) ||
    (plugin.id === 'mistral' && model.startsWith('zai-glm-5-3'))
  ) {
    if (level === 'medium') return undefined;
    return level === 'xhigh' ? 'max' : level;
  }
  if (level !== 'xhigh') return standardThinkingEffort(think);
  if (
    plugin.id === 'bedrock' &&
    model.startsWith('openai.') &&
    openAIModelTakesExtraHigh(model.slice('openai.'.length))
  )
    return 'xhigh';
  const providerLevel = EXTRA_HIGH_REASONING_EFFORT[plugin.id];
  if (providerLevel) return providerLevel;
  if (
    (plugin.id === 'openai' || plugin.id === 'codex-oauth') &&
    openAIModelTakesExtraHigh(model)
  ) {
    return 'xhigh';
  }
  return 'high';
}

/**
 * Reasoning fields for OpenAI-compatible Chat Completions. OpenAI and the
 * providers that copy its shape name the levels instead of budgeting tokens.
 * Nothing is sent unless thinking was asked for: the field is unknown to
 * models that do not reason. DeepSeek documents low, high and max only; its
 * middle is the provider default, so a plain "thinking on" preference sends
 * no effort at all, and it toggles thinking with its own object. Most of
 * Baseten's models take the same levels and reason by default, so the middle
 * is left to the model there too, and thinking off is an explicit `none`.
 */
export function openAICompatibleReasoningFields(
  plugin: Pick<Plugin, 'id'>,
  model: string,
  think: unknown
): Record<string, unknown> {
  // Small 4 and Medium 3.5 accept only high or none, unlike Large 4.
  if (
    plugin.id === 'mistral' &&
    /^mistral-(?:small-(?:2603|4-0-26-03|latest)|medium-(?:3-5(?:-26-04)?|latest))$/.test(
      model
    )
  ) {
    const preference = normalizeThinkingPreference(think);
    return preference === undefined
      ? {}
      : { reasoning_effort: preference === false ? 'none' : 'high' };
  }
  if (plugin.id === 'baseten' && normalizeThinkingPreference(think) === false) {
    return { reasoning_effort: 'none' };
  }
  const thinkingLevel = reasoningEffortFor(plugin, model, think);
  const effort =
    (plugin.id === 'deepseek' || plugin.id === 'baseten') &&
    thinkingLevel === 'medium'
      ? undefined
      : thinkingLevel;
  return {
    ...(effort ? { reasoning_effort: effort } : {}),
    ...getOpenAICompatibleThinkingParameters(plugin, think),
  };
}

function buildAnthropicChatPayload(
  model: string,
  messages: ChatMessage[],
  options: GenerationOptions,
  params: PluginChatParameters
): PluginChatPayloadResult {
  const systemMessages = messages.filter(message => message.role === 'system');
  const nonSystemMessages = messages.filter(
    message => message.role !== 'system'
  );

  const thinking = resolveAnthropicThinking(
    model,
    options.think,
    params.maxTokens
  );
  const budgetTokens = thinking.budgetTokens;

  const anthropicTools = toAnthropicTools(options.tools);
  const payload: Record<string, unknown> = {
    model,
    messages: toAnthropicMessages(nonSystemMessages),
    max_tokens: thinking.maxTokens,
    stop_sequences: options.stop,
    stream: params.shouldStream,
    ...(anthropicTools ? { tools: anthropicTools } : {}),
    ...thinking.fields,
  };

  // Anthropic rejects non-default sampling parameters on Claude Opus 4.7 and
  // newer model families. Unknown model IDs are treated as current so models
  // found through discovery remain safe as Anthropic expands the catalog.
  // Extended thinking rejects them on every model, so a request that reasons
  // sends none. Turning thinking off is left to the model's own default: the
  // parameter itself is unknown to the models that never reasoned.
  if (
    budgetTokens === undefined &&
    ANTHROPIC_LEGACY_SAMPLING_MODELS.has(bedrockAnthropicModelName(model))
  ) {
    if (params.topP !== undefined && params.topP < 1) {
      payload.top_p = params.topP;
    } else {
      payload.temperature = params.temperature;
    }
  }

  if (systemMessages.length > 0) {
    payload.system = systemMessages.map(message => message.content).join('\n');
  }

  return {
    payload,
    headers: {
      'anthropic-version': '2023-06-01',
    },
  };
}

/**
 * Gemini's own request shape: the whole conversation as `contents`, the
 * system prompt as `systemInstruction`, and tools as function declarations.
 * The stream flag is not part of it; streaming is a different method on the
 * same model, which the caller picks with `geminiStreamingEndpoint`.
 */
function buildGeminiChatPayload(
  model: string,
  messages: ChatMessage[],
  options: GenerationOptions,
  params: PluginChatParameters
): PluginChatPayloadResult {
  const { systemInstruction, contents } = toGeminiContents(messages, model);
  const thinking = resolveGeminiThinking(
    model,
    options.think,
    params.maxTokens
  );
  const tools = toGeminiTools(options.tools);

  return {
    payload: {
      ...(systemInstruction ? { systemInstruction } : {}),
      contents,
      ...(tools ? { tools } : {}),
      generationConfig: {
        ...geminiSamplingConfig(model, params),
        ...(thinking.maxOutputTokens !== undefined
          ? { maxOutputTokens: thinking.maxOutputTokens }
          : {}),
        ...(options.stop?.length ? { stopSequences: options.stop } : {}),
        ...(thinking.thinkingConfig
          ? { thinkingConfig: thinking.thinkingConfig }
          : {}),
      },
    },
  };
}

function buildOpenAICompatibleChatPayload(
  plugin: Pick<Plugin, 'id'>,
  model: string,
  messages: ChatMessage[],
  options: GenerationOptions,
  params: PluginChatParameters
): PluginChatPayloadResult {
  const tools = toOpenAICompatibleTools(options.tools);
  // Replayed reasoning has no single wire name: OpenRouter reads `reasoning`,
  // while DeepSeek requires `reasoning_content` beside its tool calls, and
  // so does Baseten's Beam on every earlier assistant turn. They all
  // deliberately replay whatever thinking the session stored, even turns an
  // earlier provider produced: the provider treats it as context.
  const reasoningField: 'reasoning' | 'reasoning_content' =
    plugin.id === 'deepseek' || plugin.id === 'baseten'
      ? 'reasoning_content'
      : 'reasoning';

  return {
    payload: {
      model,
      messages: toOpenAICompatibleMessages(messages, {
        includeReasoning:
          plugin.id === 'openrouter' ||
          plugin.id === 'deepseek' ||
          plugin.id === 'baseten',
        reasoningField,
      }),
      ...getOpenAICompatibleSamplingParameters(plugin, params, model),
      [openAICompatibleTokenLimitField(plugin, model)]: params.maxTokens,
      // Meta's Muse models reason, and its API rejects stop sequences then.
      stop: plugin.id === 'meta' ? undefined : options.stop,
      stream: params.shouldStream,
      ...openAICompatibleReasoningFields(plugin, model, options.think),
      ...(tools ? { tools } : {}),
    },
  };
}

/** The header each provider reads a conversation's routing key from. */
const ROUTING_AFFINITY_HEADERS: ReadonlyMap<string, string> = new Map([
  ['modal', 'Modal-Routing-Affinity-Key'],
  ['baseten', 'x-session-affinity'],
]);

/**
 * Modal and Baseten route a request to the replica most likely to hold its
 * prompt prefix in cache when every request of a conversation carries the
 * same routing key. The key is derived from what the prefix starts with, the
 * model and the first user message, so it stays the same turn after turn and
 * changes when compaction rewrites the history, which is when Modal says a
 * new key belongs.
 */
export function providerRoutingHeaders(
  plugin: Pick<Plugin, 'id'>,
  model: string,
  messages: ReadonlyArray<{ role: string; content?: unknown }>
): Record<string, string> {
  const header = ROUTING_AFFINITY_HEADERS.get(plugin.id);
  if (!header) return {};
  const first = messages.find(message => message.role === 'user');
  if (!first) return {};
  const content =
    typeof first.content === 'string'
      ? first.content
      : JSON.stringify(first.content ?? '');
  const key = createHash('sha256')
    .update(JSON.stringify([model, content]))
    .digest('hex')
    .slice(0, 32);
  return { [header]: key };
}

export function buildPluginChatPayload(
  plugin: Plugin,
  model: string,
  messages: ChatMessage[],
  options: GenerationOptions = {},
  pluginVars: PluginVariables = {},
  streamOverride?: boolean,
  apiMode: PluginApiMode = 'chat_completions',
  providerStateScope?: string
): PluginChatPayloadResult {
  const result = buildPluginChatRequest(
    plugin,
    model,
    messages,
    options,
    pluginVars,
    streamOverride,
    apiMode,
    providerStateScope
  );
  const routing = providerRoutingHeaders(plugin, model, messages);
  if (Object.keys(routing).length === 0) return result;
  return { ...result, headers: { ...result.headers, ...routing } };
}

function buildPluginChatRequest(
  plugin: Plugin,
  model: string,
  messages: ChatMessage[],
  options: GenerationOptions,
  pluginVars: PluginVariables,
  streamOverride: boolean | undefined,
  apiMode: PluginApiMode,
  providerStateScope: string | undefined
): PluginChatPayloadResult {
  const params = resolvePluginChatParameters(
    plugin,
    model,
    options,
    pluginVars
  );
  if (streamOverride !== undefined) {
    params.shouldStream = streamOverride;
  }

  if (pluginChatProtocol(plugin, model) === 'anthropic') {
    return buildAnthropicChatPayload(model, messages, options, params);
  }

  if (plugin.id === 'gemini') {
    return buildGeminiChatPayload(model, messages, options, params);
  }

  if (apiMode === 'responses') {
    // The ChatGPT-backed codex endpoint rejects sampling parameters and an
    // answer cap outright; OpenAI's reasoning models take the cap only.
    const codexEndpoint = plugin.id === 'codex-oauth';
    const sampling = getOpenAICompatibleSamplingParameters(
      plugin,
      params,
      model
    );
    return {
      payload: buildOpenAIResponsesPayload(
        model,
        toOpenAICompatibleMessages(messages, {
          preserveProviderMetadata: true,
        }),
        {
          accessPrograms: openAIResponseAccess(plugin, model),
          ...(codexEndpoint
            ? {}
            : {
                max_tokens: params.maxTokens,
                temperature: sampling.temperature,
                top_p: sampling.top_p,
              }),
          stream: shouldStreamResponses(plugin, model, params.shouldStream),
          stateScope: providerStateScope,
          reasoningEffort: reasoningEffortFor(plugin, model, options.think),
          ...(options.tools?.length
            ? { tools: toOpenAICompatibleTools(options.tools) }
            : {}),
        }
      ),
    };
  }

  return buildOpenAICompatibleChatPayload(
    plugin,
    model,
    messages,
    options,
    params
  );
}

export function convertAnthropicResponse(
  anthropicResponse: Record<string, unknown>,
  model: string
): PluginResponse {
  const id =
    typeof anthropicResponse.id === 'string'
      ? anthropicResponse.id
      : `chatcmpl-${Date.now()}`;

  const stopReasonMap: Record<string, string> = {
    end_turn: 'stop',
    max_tokens: 'length',
    stop_sequence: 'stop',
    tool_use: 'tool_calls',
  };

  const stopReason =
    typeof anthropicResponse.stop_reason === 'string'
      ? stopReasonMap[anthropicResponse.stop_reason] || 'stop'
      : 'stop';

  let content = '';
  let reasoning = '';
  if (Array.isArray(anthropicResponse.content)) {
    for (const block of anthropicResponse.content) {
      if (!block || typeof block !== 'object' || !('type' in block)) continue;
      if (block.type === 'text' && 'text' in block) {
        if (typeof block.text === 'string') content += block.text;
      } else if (block.type === 'thinking' && 'thinking' in block) {
        // The streaming path renders these; a non-streaming reply must not
        // silently drop the reasoning the user paid for.
        if (typeof block.thinking === 'string') reasoning += block.thinking;
      }
    }
  }

  let usage;
  if (
    anthropicResponse.usage &&
    typeof anthropicResponse.usage === 'object' &&
    anthropicResponse.usage !== null
  ) {
    const usageObj = anthropicResponse.usage as Record<string, unknown>;
    const inputTokens =
      typeof usageObj.input_tokens === 'number' ? usageObj.input_tokens : 0;
    const outputTokens =
      typeof usageObj.output_tokens === 'number' ? usageObj.output_tokens : 0;

    usage = {
      prompt_tokens: inputTokens,
      completion_tokens: outputTokens,
      total_tokens: inputTokens + outputTokens,
    };
  }

  return {
    id,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content,
          ...(reasoning ? { reasoning_content: reasoning } : {}),
        },
        finish_reason: stopReason,
      },
    ],
    usage,
  };
}

export function convertProviderResponse(
  plugin: Plugin,
  response: Record<string, unknown>,
  model: string,
  apiMode: PluginApiMode = 'chat_completions',
  providerStateScope?: string
): PluginResponse {
  if (pluginChatProtocol(plugin, model) === 'anthropic') {
    return convertAnthropicResponse(response, model);
  }

  if (plugin.id === 'gemini') {
    return convertGeminiResponse(response, model);
  }

  if (apiMode === 'responses') {
    return normalizeOpenAIResponsesResponse(
      response,
      model,
      providerStateScope
    );
  }

  const choices = Array.isArray(response.choices)
    ? response.choices.map(choice => {
        const message = choice?.message;
        if (!Array.isArray(message?.content)) return choice;
        const chunks = pluginContentChunks(message.content);
        const reasoning = chunks
          .filter(chunk => chunk.type === 'reasoning')
          .map(chunk => chunk.content)
          .join('');
        if (!reasoning) return choice;
        return {
          ...choice,
          message: {
            ...message,
            content: chunks
              .filter(chunk => chunk.type === 'content')
              .map(chunk => chunk.content)
              .join(''),
            reasoning_content: reasoning,
          },
        };
      })
    : response.choices;
  return { ...response, choices } as unknown as PluginResponse;
}
