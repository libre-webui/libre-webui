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

import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import toast from 'react-hot-toast';
import { create } from 'zustand';
import { useAppStore } from '@/store/appStore';
import { preferencesApi } from '@/utils/api';
import { toolsApi } from '@/utils/api/toolsApi';
import {
  composerToolsRequest,
  normalizeComposerTools,
  type ComposerToolCatalog,
  type ComposerToolsValue,
} from './composerTools';

interface ToolCatalogState {
  catalog: ComposerToolCatalog | null;
  refresh: () => Promise<void>;
}

/**
 * The tool catalog the picker shows, shared so that the composer can apply
 * the saved selection to it when a message is sent.
 */
export const useToolCatalogStore = create<ToolCatalogState>(set => ({
  catalog: null,
  refresh: async () => {
    try {
      const response = await toolsApi.getCatalog();
      if (!response.success || !response.data) return;
      set({
        catalog: {
          available: response.data.available,
          tools: response.data.tools,
        },
      });
    } catch {
      // Keep the last known catalog; the picker retries on its next open.
    }
  },
}));

/**
 * The account's tool selection for the composer. Both composers read and
 * write the same saved value, so a choice made once carries over to new
 * chats, reloads and other browsers.
 */
export const useComposerTools = (): {
  value: ComposerToolsValue;
  setValue: (value: ComposerToolsValue) => void;
  /** The tool fields for a message sent right now. */
  request: () => ReturnType<typeof composerToolsRequest>;
} => {
  const { t } = useTranslation();
  const saved = useAppStore(state => state.preferences.composerTools);
  const setPreferences = useAppStore(state => state.setPreferences);
  const value = useMemo(() => normalizeComposerTools(saved), [saved]);

  const setValue = useCallback(
    (next: ComposerToolsValue) => {
      const composerTools = normalizeComposerTools(next);
      setPreferences({ composerTools });
      preferencesApi.updatePreferences({ composerTools }).catch(error => {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        toast.error(
          t('settings.preferences.updateFailed', { error: errorMessage })
        );
      });
    },
    [setPreferences, t]
  );

  const request = useCallback(
    () => composerToolsRequest(value, useToolCatalogStore.getState().catalog),
    [value]
  );

  return { value, setValue, request };
};
