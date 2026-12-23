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

import { create } from 'zustand';
import type { ApiResponse } from '@/types';
import type { ComposerToolCatalog } from './composerTools';

interface ToolCatalogState {
  catalog: ComposerToolCatalog | null;
  refresh: () => Promise<void>;
  invalidate: () => void;
  getCatalog: () => ComposerToolCatalog | null;
}

/** A failed or superseded refresh must never restore a stale tool selection. */
export const createToolCatalogStore = (
  fetchCatalog: () => Promise<ApiResponse<ComposerToolCatalog>>,
  sessionEpoch: () => number
) => {
  let revision = 0;
  let catalogEpoch: number | null = null;
  return create<ToolCatalogState>((set, get) => ({
    catalog: null,
    getCatalog: () => (catalogEpoch === sessionEpoch() ? get().catalog : null),
    invalidate: () => {
      revision += 1;
      catalogEpoch = null;
      set({ catalog: null });
    },
    refresh: async () => {
      const requestRevision = ++revision;
      const requestEpoch = sessionEpoch();
      // A catalog from a previous session is unusable even while loading.
      if (catalogEpoch !== requestEpoch) set({ catalog: null });
      let catalog: ComposerToolCatalog | null = null;
      try {
        const response = await fetchCatalog();
        if (
          response.success &&
          response.data &&
          Array.isArray(response.data.tools)
        ) {
          catalog = response.data;
        }
      } catch {
        // Both HTTP failures and transport failures revoke the cached catalog.
      }
      if (requestRevision !== revision || requestEpoch !== sessionEpoch()) {
        return;
      }
      catalogEpoch = requestEpoch;
      set({ catalog });
    },
  }));
};
