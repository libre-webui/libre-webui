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

import type { ToolCatalogEntry } from '@/utils/api/toolsApi';
import type { ComposerToolsPreference } from '@/types';

/**
 * The composer's tool selection, saved to the account. It records what the
 * user turned off, not what is on: a tool or server added later starts
 * selected, and one that is briefly unavailable keeps its state.
 */
export type ComposerToolsValue = ComposerToolsPreference;

export const DEFAULT_COMPOSER_TOOLS: ComposerToolsValue = {
  enabled: false,
  disabledBuiltinTools: [],
  disabledServerIds: [],
};

const MAX_SAVED_IDS = 256;
const MAX_ID_LENGTH = 128;

const cleanIds = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  const ids = value.filter(
    (entry): entry is string =>
      typeof entry === 'string' &&
      entry.trim().length > 0 &&
      entry.length <= MAX_ID_LENGTH
  );
  return [...new Set(ids)].slice(0, MAX_SAVED_IDS);
};

/** Read a saved selection defensively: it comes from storage or the server. */
export const normalizeComposerTools = (value: unknown): ComposerToolsValue => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return DEFAULT_COMPOSER_TOOLS;
  }
  const record = value as Record<string, unknown>;
  return {
    enabled: record.enabled === true,
    disabledBuiltinTools: cleanIds(record.disabledBuiltinTools),
    disabledServerIds: cleanIds(record.disabledServerIds),
  };
};

/** Flip one id in a list of deselected ids. */
export const toggleDisabledId = (current: string[], id: string): string[] =>
  current.includes(id)
    ? current.filter(entry => entry !== id)
    : cleanIds([...current, id]);

/** What the picker last loaded; null until the first answer arrives. */
export interface ComposerToolCatalog {
  available: boolean;
  tools: ToolCatalogEntry[];
}

export const catalogBuiltinIds = (tools: ToolCatalogEntry[]): string[] =>
  tools.filter(entry => entry.source === 'builtin').map(entry => entry.name);

export const catalogServers = (
  tools: ToolCatalogEntry[]
): Array<[id: string, name: string]> => {
  const servers = new Map<string, string>();
  for (const entry of tools) {
    if (entry.serverId) {
      servers.set(entry.serverId, entry.serverName ?? entry.serverId);
    }
  }
  return [...servers.entries()];
};

/**
 * The request fields the composer sends for one turn. The server takes the
 * ids to offer, so the saved deselections are applied to the current catalog
 * here. Without a usable catalog nothing is sent: the picker is hidden then,
 * and a turn never carries tools the user cannot see or switch off.
 */
export const composerToolsRequest = (
  value: ComposerToolsValue,
  catalog: ComposerToolCatalog | null
): {
  tools?: true;
  toolSelection?: { builtinTools?: string[]; serverIds?: string[] };
} => {
  if (!value.enabled) return {};
  if (!catalog || !catalog.available || catalog.tools.length === 0) return {};
  const builtinIds = catalogBuiltinIds(catalog.tools);
  const serverIds = catalogServers(catalog.tools).map(([id]) => id);
  const disabledBuiltins = new Set(value.disabledBuiltinTools);
  const disabledServers = new Set(value.disabledServerIds);
  const offeredBuiltins = builtinIds.filter(id => !disabledBuiltins.has(id));
  const offeredServers = serverIds.filter(id => !disabledServers.has(id));
  // An omitted list means "all" at execution time. Keep the explicit list
  // even when a deselected server is offline and may return before send.
  const selection = {
    ...(disabledBuiltins.size > 0 ? { builtinTools: offeredBuiltins } : {}),
    ...(disabledServers.size > 0 ? { serverIds: offeredServers } : {}),
  };
  return {
    tools: true,
    ...(Object.keys(selection).length > 0 ? { toolSelection: selection } : {}),
  };
};
