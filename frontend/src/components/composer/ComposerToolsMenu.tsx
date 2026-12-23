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

/**
 * The composer's tool picker: the wrench opens a menu with a master switch
 * and one checkbox per built-in tool and per registered server, so a turn
 * can run with exactly the tools the user wants. The selection only narrows
 * what the account (and the active profile) already allows. It is saved to
 * the account, so it stays the same in the next chat and after a reload.
 */

import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Wrench } from 'lucide-react';
import { cn } from '@/utils';
import { Button } from '@/components/ui';
import { useAuthStore } from '@/store/authStore';
import {
  catalogBuiltinIds,
  catalogServers,
  toggleDisabledId,
  type ComposerToolCatalog,
  type ComposerToolsValue,
} from './composerTools';
import { useToolCatalogStore } from './useComposerTools';

interface ComposerToolsMenuProps {
  value: ComposerToolsValue;
  onChange: (value: ComposerToolsValue) => void;
  disabled?: boolean;
  buttonClassName?: string;
}

export const ComposerToolsMenu: React.FC<ComposerToolsMenuProps> = props => {
  const userId = useAuthStore(state => state.user?.id);
  const loaded = useToolCatalogStore(state => state.getCatalog());
  const refreshCatalog = useToolCatalogStore(state => state.refresh);

  // When a refresh fails the trigger disappears. Retry on focus so a
  // transient failure doesn't require a page reload.
  useEffect(() => {
    void refreshCatalog();
    const retryUnavailableCatalog = () => {
      if (!useToolCatalogStore.getState().getCatalog()) void refreshCatalog();
    };
    window.addEventListener('focus', retryUnavailableCatalog);
    return () => window.removeEventListener('focus', retryUnavailableCatalog);
  }, [refreshCatalog, userId]);

  if (!loaded?.available || !loaded.tools.length) return null;
  return <ToolPicker {...props} catalog={loaded.tools} />;
};

// Unmount the open menu when the catalog disappears. Recovery restores
// the trigger without reopening a menu the user can no longer see.
const ToolPicker: React.FC<
  ComposerToolsMenuProps & { catalog: ComposerToolCatalog['tools'] }
> = ({ value, onChange, disabled = false, buttonClassName, catalog }) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  // The menu opens upward, so it may only be as tall as the space between
  // the trigger and the top of the viewport (like the tab bar's menus). The
  // option list scrolls inside that box; the toggle and hint stay pinned.
  const [maxHeight, setMaxHeight] = useState<number | undefined>(undefined);
  useLayoutEffect(() => {
    if (!open) return;
    const measure = () => {
      const container = containerRef.current;
      if (!container) return;
      const triggerTop = container.getBoundingClientRect().top;
      // The chat pane clips its overflow, so the usable space ends at the
      // nearest clipping ancestor's top edge, not at the viewport's.
      let clipTop = 0;
      for (
        let ancestor = container.parentElement;
        ancestor && ancestor !== document.body;
        ancestor = ancestor.parentElement
      ) {
        const { overflowY, overflowX } = getComputedStyle(ancestor);
        if (overflowY !== 'visible' || overflowX !== 'visible') {
          clipTop = Math.max(clipTop, ancestor.getBoundingClientRect().top);
        }
      }
      // 8px gap above the trigger (mb-2) plus 16px breathing room at the top.
      setMaxHeight(Math.max(160, Math.floor(triggerTop - clipTop - 24)));
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [open]);

  const builtinIds = catalogBuiltinIds(catalog);
  const servers = catalogServers(catalog);
  const disabledBuiltins = new Set(value.disabledBuiltinTools);
  const disabledServers = new Set(value.disabledServerIds);

  const checkboxRow = (
    key: string,
    label: string,
    hint: string | undefined,
    checked: boolean,
    onToggle: () => void
  ) => (
    <label
      key={key}
      className={cn(
        'flex cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-gray-50 dark:hover:bg-dark-100',
        !value.enabled && 'opacity-50'
      )}
      onClickCapture={
        value.enabled
          ? undefined
          : event => {
              // A dimmed row means tools are off: the first click anywhere
              // just turns them on, keeping the shown selection intact.
              event.preventDefault();
              event.stopPropagation();
              onChange({ ...value, enabled: true });
            }
      }
    >
      <input
        type='checkbox'
        checked={checked}
        disabled={!value.enabled}
        onChange={onToggle}
        data-testid='composer-tool-option'
        className='mt-0.5 h-3.5 w-3.5 accent-primary-600'
      />
      <span className='min-w-0'>
        <span
          className='block truncate text-gray-800 dark:text-gray-200'
          dir='ltr'
        >
          {label}
        </span>
        {hint && (
          <span className='block truncate text-xs text-gray-500 dark:text-gray-400'>
            {hint}
          </span>
        )}
      </span>
    </label>
  );

  return (
    <div ref={containerRef} className='relative shrink-0'>
      <Button
        type='button'
        variant='ghost'
        size='sm'
        disabled={disabled}
        onClick={() => {
          if (!open) void useToolCatalogStore.getState().refresh();
          setOpen(current => !current);
        }}
        className={cn(
          'h-9 w-9 p-0 rounded-full shrink-0 flex items-center justify-center',
          'text-ink-muted hover:bg-interactive-hover hover:text-ink',
          'transition-colors duration-150 touch-manipulation',
          value.enabled &&
            'bg-primary-50 text-primary-600 dark:bg-primary-900/25 dark:text-primary-400',
          buttonClassName
        )}
        title={
          value.enabled ? t('chat.input.toolsOn') : t('chat.input.toolsOff')
        }
        aria-pressed={value.enabled}
        aria-expanded={open}
        data-testid='composer-tools-button'
      >
        <Wrench className='h-4 w-4' />
      </Button>

      {open && (
        <div
          className='absolute bottom-full inset-s-0 z-30 mb-2 flex w-72 flex-col rounded-xl border border-gray-200 bg-white p-2 shadow-lg dark:border-dark-200 dark:bg-dark-50'
          style={{ maxHeight }}
          data-testid='composer-tools-menu'
        >
          <label className='flex shrink-0 cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-sm font-medium text-gray-800 dark:text-gray-200'>
            {t('composer.toolsMenu.enable')}
            <input
              type='checkbox'
              checked={value.enabled}
              onChange={() => onChange({ ...value, enabled: !value.enabled })}
              data-testid='composer-tools-enable'
              className='h-3.5 w-3.5 accent-primary-600'
            />
          </label>

          <div
            className='min-h-0 flex-1 overflow-y-auto overscroll-contain'
            data-testid='composer-tools-options'
          >
            {builtinIds.length > 0 && (
              <>
                <p className='mt-1 px-2 text-[11px] font-medium uppercase tracking-wide text-gray-400 dark:text-dark-500 rtl:tracking-normal'>
                  {t('composer.toolsMenu.builtin')}
                </p>
                {builtinIds.map(name =>
                  checkboxRow(
                    name,
                    name,
                    undefined,
                    !disabledBuiltins.has(name),
                    () =>
                      onChange({
                        ...value,
                        enabled: true,
                        disabledBuiltinTools: toggleDisabledId(
                          value.disabledBuiltinTools,
                          name
                        ),
                      })
                  )
                )}
              </>
            )}

            {servers.length > 0 && (
              <>
                <p className='mt-1 px-2 text-[11px] font-medium uppercase tracking-wide text-gray-400 dark:text-dark-500 rtl:tracking-normal'>
                  {t('composer.toolsMenu.servers')}
                </p>
                {servers.map(([id, name]) =>
                  checkboxRow(
                    id,
                    name,
                    undefined,
                    !disabledServers.has(id),
                    () =>
                      onChange({
                        ...value,
                        enabled: true,
                        disabledServerIds: toggleDisabledId(
                          value.disabledServerIds,
                          id
                        ),
                      })
                  )
                )}
              </>
            )}
          </div>

          <p className='mt-1 shrink-0 border-t border-gray-100 px-2 pb-0.5 pt-1.5 text-[11px] leading-4 text-gray-400 dark:border-dark-200 dark:text-dark-500'>
            {t('composer.toolsMenu.hint')}
          </p>
        </div>
      )}
    </div>
  );
};
