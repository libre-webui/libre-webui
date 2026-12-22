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

import { createHash } from 'crypto';
import { Plugin } from '../types/index.js';

/**
 * These hashes are a build-shipped trust anchor outside writable plugin JSON.
 * Update the matching entry intentionally whenever a bundled manifest changes.
 */
export const BUNDLED_PLUGIN_DEFINITION_FINGERPRINTS: Readonly<
  Record<string, string>
> = Object.freeze({
  anthropic: '79e4eb42098d96fdc90724aa25f2af5b59ad0564b93ed78ad712fcdb89439cc9',
  baseten: 'bc52bbf52e16bf41919c8f8c73023aa718e68e4feda865a45170c19fe0a91673',
  bedrock: 'a312899acf0579836588d1f6860ec369eb219d3b6051a71d38fed40789329281',
  'codex-oauth':
    'beede660c75989bf4d3de147d84df507358e5f7543bd89d760047ffcb27c599c',
  comfyui: 'eaefe81897b58bffdf92bae8f0d0b675a062af276d5379e43147d6a0adaf0f47',
  deepseek: '03e4cdf4e40244029ee2866f04701c987da23e22e27eef018eaf8a0cddcee030',
  elevenlabs:
    'dcaf36dc7c0674b86ffe5a64fad20d9c86c8be35de51bc50d1d1f30a8d80a62e',
  gemini: 'b748b6c18d23c9f779ac4cd9df969bac251b7a1a1c7e1a3d895dc7eba21990da',
  github: '482f22da003d73fe0d6684572dc2d959b46d7f8dbecf0f92205c2b4ef2f03817',
  groq: '0efd59a6e25d10abb681479c925d8eca4f7a2baa25aa5f1c1686b6ecafcb6799',
  huggingface:
    '06e65d37b7724c183df32bec7be8f29dc3ce66c94cd77ccb65c8d90d0b815ea2',
  'kimi-code':
    '9926d7fa5fac6dcf62aae30c24161907d98a25f36eb4ee7e0e8d25240e6fb172',
  'kyutai-tts-1.6b':
    'd280ba89d43d23c1554c524cbccf4da4a40f9be5672d3e925c87484719d56d2f',
  'kyutai-tts':
    '22b48b58b8d7d3021e6c0163771830e2e4e4d973466e700def41fe85ec90644f',
  'llama-cpp':
    '3f33346f01c22fd051c342a2dad66497c8b1a5562cab731f96bd646d04e21101',
  'longcat-audiodit':
    'ac898aaad95181722b4f53303edd4939a9f9b0fcd0c5a8126f39fa80e45cba25',
  meta: 'ebedb2f2df1421883d0da986f6ab38a6d9213a23f5c4602a164c51ac61644b7e',
  mistral: 'a1a5822a4bdfd35a68e573e661589baa1cd7908d6b06cd031f1df6e007e17884',
  'mlx-lm': '574f5b9469c48c1defe1664ac149a94ba3f80ab53ca615a13e148c450be402fb',
  modal: '1393d2461ea7cfb5ad3ce7227ea10381052fff79a896b37647ca9ed00bc01096',
  'openai-tts':
    'ebc3677f4f0ef2ec1628408d59a9e273059cc50d2f9d462e7a3b7f0c4eefe843',
  openai: 'b37e2090cb8da90bb5f522a8f731b76975b6e2bdcf89bf24bb6a590dc9a406a8',
  openrouter:
    '9b6e5397b550a12f1bb06ea47cd1fa65d41d480a9d657fd5677b7f3aacd199c1',
  'qwen-tts':
    '3a663efb46a9a228a78f850996b8006e886a67c32b52d0e31627586f856a9ba9',
});

const RUNTIME_DEFINITION_FIELDS = new Set([
  'active',
  'created_at',
  'updated_at',
]);

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .filter(key => (value as Record<string, unknown>)[key] !== undefined)
        .map(key => [
          key,
          canonicalize((value as Record<string, unknown>)[key]),
        ])
    );
  }
  return value;
}

export function getPluginDefinitionFingerprint(plugin: Plugin): string {
  const definition = Object.fromEntries(
    Object.entries(plugin as unknown as Record<string, unknown>).filter(
      ([key]) => !RUNTIME_DEFINITION_FIELDS.has(key)
    )
  );
  return createHash('sha256')
    .update(JSON.stringify(canonicalize(definition)))
    .digest('hex');
}

const MODEL_PLACEHOLDER = '{model}';

/** True when every `{model}` sits after the host of an absolute URL. */
function modelPlaceholderStaysInPath(value: string): boolean {
  let index = value.indexOf(MODEL_PLACEHOLDER);
  while (index !== -1) {
    if (!/^[a-z][a-z\d+.-]*:\/\/[^/?#]*[/?#]/i.test(value.slice(0, index))) {
      return false;
    }
    index = value.indexOf(MODEL_PLACEHOLDER, index + MODEL_PLACEHOLDER.length);
  }
  return true;
}

function someString(
  value: unknown,
  predicate: (text: string) => boolean
): boolean {
  if (typeof value === 'string') return predicate(value);
  if (Array.isArray(value)) {
    return value.some(item => someString(item, predicate));
  }
  if (value && typeof value === 'object') {
    return Object.values(value).some(item => someString(item, predicate));
  }
  return false;
}

/** Model catalog fields: which models exist, never where a request goes. */
const MODEL_CATALOG_FIELDS = ['model_map', 'model_context', 'model_reasoning'];

const withoutCatalog = (value: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(value).filter(([key]) => !MODEL_CATALOG_FIELDS.includes(key))
  );

// v0.46.3 bound the full Hugging Face manifest because variable descriptions
// contain `{model}`. Keep that digest only for its audited, unchanged routing
// definition; catalog additions alone must not strand existing credentials.
const HUGGING_FACE_CATALOG_FREE_FINGERPRINT =
  'ce44d68a77836ad9244dd60b7f397245d4e3e18b1bfb749363868f3eb67fca40';
const HUGGING_FACE_V0463_FINGERPRINT =
  'be7e0840746816d6adaf6638a36d1339b7a557f7a2b0994c1574782977578a24';

const ABSOLUTE_URL = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

function originOf(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  try {
    return new URL(value.replace(/\{model\}/g, 'model')).origin;
  } catch {
    return undefined;
  }
}

/**
 * Whether a decision capability sends the key nowhere the chat route does
 * not already go: a relative path under the provider's own API root, or an
 * endpoint on the chat endpoint's origin. Such a capability adds a request
 * shape, not a destination, so it does not change what a saved key is
 * bound to, and adding one to a provider keeps every saved key.
 */
function decisionStaysOnChatOrigin(
  plugin: Record<string, unknown>,
  capability: unknown
): boolean {
  if (!capability || typeof capability !== 'object') return false;
  const { endpoint, config } = capability as {
    endpoint?: unknown;
    config?: { path?: unknown; models_path?: unknown };
  };
  for (const relative of [config?.path, config?.models_path]) {
    if (relative === undefined) continue;
    if (typeof relative !== 'string' || ABSOLUTE_URL.test(relative.trim())) {
      return false;
    }
  }
  if (typeof config?.path === 'string') return true;
  const chatOrigin = originOf(plugin.endpoint);
  return chatOrigin !== undefined && originOf(endpoint) === chatOrigin;
}

/**
 * Definition fingerprint that binds a saved credential. The model catalogs,
 * top-level and per capability, are left out so adding a model does not
 * strand every saved key. When a `{model}` placeholder could pick the
 * destination host, the catalog is routing and stays bound.
 */
export function getCredentialBindingDefinitionFingerprint(
  plugin: Plugin,
  connectionValues: unknown = []
): string {
  const definition = withoutCatalog(
    plugin as unknown as Record<string, unknown>
  );
  if (plugin.id === 'huggingface') {
    const capabilityEntries = Object.entries(plugin.capabilities ?? {});
    const catalogFreeDefinition = {
      ...definition,
      capabilities: Object.fromEntries(
        capabilityEntries.map(([name, capability]) => [
          name,
          capability && typeof capability === 'object'
            ? withoutCatalog(capability as unknown as Record<string, unknown>)
            : capability,
        ])
      ),
    };
    if (
      getPluginDefinitionFingerprint(
        catalogFreeDefinition as unknown as Plugin
      ) === HUGGING_FACE_CATALOG_FREE_FINGERPRINT &&
      !someString(
        [
          plugin.endpoint,
          ...capabilityEntries.map(([, capability]) => capability?.endpoint),
          connectionValues,
        ],
        text => !modelPlaceholderStaysInPath(text)
      )
    ) {
      return HUGGING_FACE_V0463_FINGERPRINT;
    }
  }
  if (
    someString(
      [plugin, connectionValues],
      text => !modelPlaceholderStaysInPath(text)
    )
  ) {
    return getPluginDefinitionFingerprint(plugin);
  }
  const capabilities = definition.capabilities;
  if (capabilities && typeof capabilities === 'object') {
    const bound = Object.entries(capabilities as Record<string, unknown>)
      .filter(
        ([name, capability]) =>
          !(
            name === 'decision' &&
            decisionStaysOnChatOrigin(definition, capability)
          )
      )
      .map(([name, capability]) => [
        name,
        capability && typeof capability === 'object'
          ? withoutCatalog(capability as Record<string, unknown>)
          : capability,
      ]);
    if (bound.length > 0 || Object.keys(capabilities).length === 0) {
      definition.capabilities = Object.fromEntries(bound);
    } else {
      // Only the unbound decision capability was there: hash as before it.
      delete definition.capabilities;
    }
  }
  return getPluginDefinitionFingerprint(definition as unknown as Plugin);
}

export function matchesBundledPluginTrustAnchor(plugin: Plugin): boolean {
  return (
    BUNDLED_PLUGIN_DEFINITION_FINGERPRINTS[plugin.id] ===
    getPluginDefinitionFingerprint(plugin)
  );
}
