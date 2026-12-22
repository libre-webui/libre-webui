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

import {
  isProviderRequestCancelled,
  providerRequest,
} from '../utils/providerFetch.js';
import {
  EmbeddingConfig,
  EmbeddingModel,
  OllamaEmbeddingsResponse,
  Plugin,
} from '../types/index.js';
import {
  assertSafePluginEndpoint,
  applyModelEndpointTemplate,
  buildPluginAuthHeaders,
  resolvePluginOperationEndpoint,
  validatePluginModel,
} from '../utils/pluginValidation.js';
import type { PluginUsageEventInput } from './pluginUsageService.js';

type PluginVariables = Record<string, string | number | boolean>;

type MaybePromise<T> = T | Promise<T>;

/** The object shapes embedding providers return; arrays are read directly. */
interface EmbeddingProviderPayload {
  embeddings?: unknown;
  data?: unknown;
  usage?: {
    prompt_tokens?: number;
    total_tokens?: number;
  };
}

// The existing OpenAI-compatible embedding route is derived from Chat.
// Its text embedding IDs can be absent from the provider's chat listing.
// Keep these suggestions separate from the plugin's chat model_map.
const BUNDLED_EMBEDDINGS = new Map<string, readonly string[]>([
  [
    'openai',
    [
      'text-embedding-3-small',
      'text-embedding-3-large',
      'text-embedding-ada-002',
    ],
  ],
  [
    'mistral',
    [
      'mistral-embed',
      'mistral-embed-2312',
      'codestral-embed',
      'codestral-embed-2505',
    ],
  ],
  // https://openrouter.ai/api/v1/embeddings/models (text input)
  [
    'openrouter',
    [
      'amazon/titan-embed-image-v1',
      'amazon/titan-embed-text-v1',
      'amazon/titan-embed-text-v2',
      'baai/bge-base-en-v1.5',
      'baai/bge-large-en-v1.5',
      'baai/bge-m3',
      'cohere/embed-5-fast',
      'cohere/embed-5-pro',
      'cohere/embed-english-v3.0',
      'cohere/embed-multilingual-v3.0',
      'cohere/embed-v4',
      'google/gemini-embedding-001',
      'google/gemini-embedding-2',
      'google/gemini-embedding-2-preview',
      'intfloat/e5-base-v2',
      'intfloat/e5-large-v2',
      'intfloat/multilingual-e5-large',
      'mistralai/codestral-embed-2505',
      'mistralai/mistral-embed-2312',
      'mongodb/voyage-4',
      'mongodb/voyage-4-large',
      'mongodb/voyage-4-lite',
      'mongodb/voyage-code-4',
      'mongodb/voyage-multimodal-3.5',
      'nvidia/nemotron-3.5-embed-1b',
      'nvidia/nemotron-3.5-embed-1b:free',
      'nvidia/nemotron-3.5-embed-8b:free',
      'openai/text-embedding-3-large',
      'openai/text-embedding-3-small',
      'openai/text-embedding-ada-002',
      'perplexity/pplx-embed-v1-0.6b',
      'perplexity/pplx-embed-v1-4b',
      'perplexity/pplx-embed-v2-context-0.6b',
      'perplexity/pplx-embed-v2-context-9b',
      'qwen/qwen3-embedding-4b',
      'qwen/qwen3-embedding-8b',
      'sentence-transformers/all-minilm-l12-v2',
      'sentence-transformers/all-minilm-l6-v2',
      'sentence-transformers/all-mpnet-base-v2',
      'sentence-transformers/multi-qa-mpnet-base-dot-v1',
      'sentence-transformers/paraphrase-minilm-l6-v2',
      'thenlper/gte-base',
      'thenlper/gte-large',
    ],
  ],
]);

export interface PluginEmbeddingServiceDependencies {
  usesTrustedBundledRouting?(plugin: Plugin): boolean;
  getAllPlugins(userId?: string): MaybePromise<Plugin[]>;
  getApiKey(plugin: Plugin, userId?: string): MaybePromise<string | null>;
  getPluginVariables(
    plugin: Plugin,
    userId?: string
  ): MaybePromise<PluginVariables>;
  validateEndpointUrl(endpoint: string): string;
  recordUsage?(usage: PluginUsageEventInput): void;
}

export class PluginEmbeddingService {
  constructor(private readonly deps: PluginEmbeddingServiceDependencies) {}

  private async bundledEmbeddingModels(
    plugin: Plugin,
    userId?: string
  ): Promise<readonly string[]> {
    const models = BUNDLED_EMBEDDINGS.get(plugin.id);
    if (
      !models ||
      plugin.capabilities?.embedding ||
      !this.deps.usesTrustedBundledRouting?.(plugin)
    )
      return [];
    const vars = await this.deps.getPluginVariables(plugin, userId);
    if (
      resolvePluginOperationEndpoint(plugin.endpoint, vars) !==
        plugin.endpoint ||
      (vars.base_url && vars.base_url !== plugin.base_url) ||
      vars.api_path ||
      vars.models_endpoint ||
      vars.embedding_endpoint
    )
      return [];
    // An account-specific list of embedding IDs takes precedence.
    if (plugin.model_map.some(id => models.includes(id))) return [];
    return models;
  }

  async getPluginForEmbedding(
    model: string,
    pluginId?: string,
    userId?: string
  ): Promise<Plugin | null> {
    const allPlugins = await this.deps.getAllPlugins(userId);

    for (const plugin of allPlugins) {
      if (pluginId && plugin.id !== pluginId) {
        continue;
      }

      const embeddingCapability = this.getEmbeddingCapability(plugin);
      const supportsEmbedding =
        embeddingCapability?.model_map.includes(model) ||
        ((plugin.type === 'embedding' ||
          plugin.type === 'completion' ||
          plugin.type === 'chat') &&
          plugin.model_map.includes(model)) ||
        // A fallback must never choose a provider for an unqualified name.
        (pluginId === plugin.id &&
          (await this.bundledEmbeddingModels(plugin, userId)).includes(model));

      if (!supportsEmbedding) {
        continue;
      }

      const noAuthRequired =
        (embeddingCapability?.config as Record<string, unknown> | undefined)
          ?.no_auth_required === true;
      const apiKey = await this.deps.getApiKey(plugin, userId);
      if (apiKey || noAuthRequired) {
        return plugin;
      }
    }

    return null;
  }

  async getAvailableEmbeddingModels(userId?: string): Promise<
    Array<{
      model: string;
      plugin: string;
      pluginName: string;
      provider: EmbeddingModel['provider'];
      description?: string;
      fromEmbeddingCapability?: boolean;
    }>
  > {
    const models: Array<{
      model: string;
      plugin: string;
      pluginName: string;
      provider: EmbeddingModel['provider'];
      description?: string;
      fromEmbeddingCapability?: boolean;
    }> = [];
    const allPlugins = await this.deps.getAllPlugins(userId);

    for (const plugin of allPlugins) {
      const embeddingCapability = this.getEmbeddingCapability(plugin);
      const noAuthRequired =
        (embeddingCapability?.config as Record<string, unknown> | undefined)
          ?.no_auth_required === true;
      const apiKey = await this.deps.getApiKey(plugin, userId);
      if (!apiKey && !noAuthRequired) {
        continue;
      }

      const provider: EmbeddingModel['provider'] =
        plugin.id === 'huggingface' ? 'huggingface' : 'openai';
      const modelMap =
        embeddingCapability?.model_map ||
        ((plugin.type === 'embedding' ||
          plugin.type === 'completion' ||
          plugin.type === 'chat') &&
        Array.isArray(plugin.model_map)
          ? plugin.model_map
          : []);

      const bundled = await this.bundledEmbeddingModels(plugin, userId);
      for (const model of [...modelMap, ...bundled]) {
        const declared =
          Boolean(embeddingCapability) || bundled.includes(model);
        models.push({
          model,
          plugin: plugin.id,
          pluginName: plugin.name,
          provider,
          description: declared
            ? 'Embedding provider'
            : 'OpenAI-compatible provider',
          fromEmbeddingCapability: declared,
        });
      }
    }

    return models;
  }

  async executeEmbeddingRequest(
    model: string,
    input: string | string[],
    pluginId?: string,
    userId?: string,
    signal?: AbortSignal
  ): Promise<OllamaEmbeddingsResponse> {
    validatePluginModel(model);

    const plugin = await this.getPluginForEmbedding(model, pluginId, userId);
    if (!plugin) {
      throw new Error(`No embedding plugin found for model: ${model}`);
    }

    const embeddingCapability = this.getEmbeddingCapability(plugin);
    const noAuthRequired =
      (embeddingCapability?.config as Record<string, unknown> | undefined)
        ?.no_auth_required === true;
    const pluginVars = await this.deps.getPluginVariables(plugin, userId);
    const endpointVariable =
      embeddingCapability?.config?.endpoint_variable ||
      (embeddingCapability && plugin.type !== 'embedding'
        ? 'embedding_endpoint'
        : 'endpoint');
    const endpointOverride = pluginVars[endpointVariable];
    let effectiveEndpoint = embeddingCapability?.endpoint || plugin.endpoint;
    if (endpointVariable === 'endpoint') {
      effectiveEndpoint = resolvePluginOperationEndpoint(
        effectiveEndpoint,
        pluginVars
      );
    } else if (
      typeof endpointOverride === 'string' &&
      endpointOverride.trim().length > 0
    ) {
      effectiveEndpoint = this.deps.validateEndpointUrl(
        endpointOverride.trim()
      );
    }

    const processedEndpoint =
      plugin.id === 'huggingface'
        ? applyModelEndpointTemplate(effectiveEndpoint, model)
        : getEmbeddingEndpoint(effectiveEndpoint);
    assertSafePluginEndpoint(processedEndpoint, 'embedding endpoint');

    const apiKey = await this.deps.getApiKey(plugin, userId);
    if (!apiKey && !noAuthRequired) {
      throw new Error(
        `API key not found for plugin ${plugin.id} (save a provider credential in Settings)`
      );
    }

    const headers = buildPluginAuthHeaders(plugin, apiKey, processedEndpoint);

    const startedAt = Date.now();
    try {
      const response = await providerRequest({
        url: processedEndpoint,
        method: 'POST',
        json:
          plugin.id === 'huggingface' ? { inputs: input } : { model, input },
        headers,
        timeoutMs: 60000,
        signal,
      });
      const body = response.data;
      const payload = (
        body && typeof body === 'object' ? body : {}
      ) as EmbeddingProviderPayload;

      let result: OllamaEmbeddingsResponse;
      if (
        Array.isArray(body) &&
        body.every(value => typeof value === 'number')
      ) {
        result = { embeddings: [body as number[]] };
      } else if (
        Array.isArray(body) &&
        body.every(
          value =>
            Array.isArray(value) &&
            value.every(component => typeof component === 'number')
        )
      ) {
        result = { embeddings: body as number[][] };
      } else if (Array.isArray(payload.embeddings)) {
        result = { embeddings: payload.embeddings as number[][] };
      } else if (Array.isArray(payload.data)) {
        result = {
          embeddings: payload.data
            .map((entry: { embedding?: number[] }) => entry.embedding)
            .filter((embedding: unknown): embedding is number[] =>
              Array.isArray(embedding)
            ),
        };
      } else {
        throw new Error('Embedding provider returned an unexpected response');
      }

      const usage = payload.usage;
      this.deps.recordUsage?.({
        userId,
        pluginId: plugin.id,
        pluginName: plugin.name,
        capability: 'embedding',
        model,
        status: 'success',
        durationMs: Date.now() - startedAt,
        inputUnits: Array.isArray(input) ? input.length : 1,
        unitKind: 'inputs',
        tokens:
          typeof usage?.total_tokens === 'number' ||
          typeof usage?.prompt_tokens === 'number'
            ? {
                promptTokens: usage.prompt_tokens ?? usage.total_tokens ?? 0,
                completionTokens: 0,
                totalTokens: usage.total_tokens ?? usage.prompt_tokens ?? 0,
              }
            : undefined,
      });
      return result;
    } catch (error) {
      const cancelled =
        signal?.aborted === true || isProviderRequestCancelled(error);
      this.deps.recordUsage?.({
        userId,
        pluginId: plugin.id,
        pluginName: plugin.name,
        capability: 'embedding',
        model,
        status: cancelled ? 'cancelled' : 'error',
        durationMs: Date.now() - startedAt,
        inputUnits: Array.isArray(input) ? input.length : 1,
        unitKind: 'inputs',
      });
      throw error;
    }
  }

  private getEmbeddingCapability(plugin: Plugin):
    | {
        endpoint: string;
        model_map: string[];
        config?: EmbeddingConfig;
      }
    | undefined {
    return plugin.capabilities?.embedding;
  }
}

export function getEmbeddingEndpoint(endpoint: string): string {
  const url = new URL(endpoint);
  url.search = '';

  if (url.pathname.endsWith('/embeddings')) {
    return url.toString();
  }

  if (url.pathname.endsWith('/chat/completions')) {
    url.pathname = `${url.pathname.slice(0, -'/chat/completions'.length)}/embeddings`;
    return url.toString();
  }

  if (url.pathname.endsWith('/completions')) {
    url.pathname = `${url.pathname.slice(0, -'/completions'.length)}/embeddings`;
    return url.toString();
  }

  if (url.pathname.endsWith('/models')) {
    url.pathname = `${url.pathname.slice(0, -'/models'.length)}/embeddings`;
    return url.toString();
  }

  const basePath =
    url.pathname === '/'
      ? ''
      : url.pathname.endsWith('/')
        ? url.pathname.slice(0, -1)
        : url.pathname;
  url.pathname = `${basePath}/embeddings`;
  return url.toString();
}
