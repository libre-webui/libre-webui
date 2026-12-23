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
import { useAppStore } from '@/store/appStore';
import { useAuthStore } from '@/store/authStore';
import { session } from '@/utils/api/session';
import { toolsApi } from '@/utils/api/toolsApi';
import { createToolCatalogStore } from './composerToolCatalog';
import {
  composerToolsRequest,
  normalizeComposerTools,
  type ComposerToolsValue,
} from './composerTools';

/** Shared by the picker and the request built when a message is sent. */
export const useToolCatalogStore = createToolCatalogStore(
  () => toolsApi.getCatalog(),
  () => session.sessionEpoch()
);

useAuthStore.subscribe((state, previous) => {
  if (state.user?.id !== previous.user?.id) {
    useToolCatalogStore.getState().invalidate();
  }
});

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
  const updateToolPreference = useAppStore(state => state.updateToolPreference);
  const value = useMemo(() => normalizeComposerTools(saved), [saved]);

  const setValue = useCallback(
    (next: ComposerToolsValue) => {
      const composerTools = normalizeComposerTools(next);
      updateToolPreference('composerTools', composerTools).catch(error => {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        toast.error(
          t('settings.preferences.updateFailed', { error: errorMessage })
        );
      });
    },
    [updateToolPreference, t]
  );

  const request = useCallback(
    () =>
      composerToolsRequest(value, useToolCatalogStore.getState().getCatalog()),
    [value]
  );

  return { value, setValue, request };
};
