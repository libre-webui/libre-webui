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

import React, { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'react-hot-toast';
import { Button, Select } from '@/components/ui';
import { SettingsToggle } from '@/components/settings/SettingsToggle';
import { authApi } from '@/utils/api';
import type { IdentityConfirmationPolicy } from '@/utils/api/authApi';

/** How long a proof of identity stays good, in minutes. */
const WINDOW_MINUTES = [1, 5, 10, 15, 30, 60];

/**
 * Administrator policy for identity confirmation: whether sensitive actions
 * need a recent proof of identity, and how recent. The backend enforces the
 * policy on every such request; this card only reads and writes it. Relaxing
 * it is itself a sensitive action, so the server asks for confirmation first.
 */
export const IdentityConfirmationPolicySettings: React.FC = () => {
  const { t } = useTranslation();
  const requireId = useId();
  const [policy, setPolicy] = useState<IdentityConfirmationPolicy | null>(null);
  const [saving, setSaving] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    authApi
      .getIdentityConfirmationPolicy()
      .then(response => {
        if (cancelled) return;
        if (response.success && response.data) {
          setPolicy(response.data);
        } else {
          setLoadFailed(true);
        }
      })
      .catch(() => {
        if (!cancelled) setLoadFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [loadAttempt]);

  const save = async (update: {
    mode?: 'required' | 'off';
    windowSeconds?: number;
  }) => {
    setSaving(true);
    try {
      const response = await authApi.setIdentityConfirmationPolicy(update);
      if (!response.success || !response.data) {
        throw new Error(response.error || 'Policy update failed.');
      }
      setPolicy(response.data);
      toast.success(t('userManager.identityPolicy.saved'));
    } catch {
      toast.error(t('userManager.identityPolicy.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const minutes = policy ? Math.round(policy.windowSeconds / 60) : 5;
  const windowOptions = [...new Set([...WINDOW_MINUTES, minutes])]
    .sort((left, right) => left - right)
    .map(value => ({ value: String(value), label: String(value) }));

  return (
    <div className='rounded-lg border border-gray-200 dark:border-dark-300 bg-white dark:bg-dark-100 p-4'>
      <div className='flex items-start justify-between gap-4'>
        <div>
          <h4 className='text-sm font-medium text-gray-900 dark:text-gray-100'>
            {t('userManager.identityPolicy.title')}
          </h4>
          <p className='text-xs text-gray-500 dark:text-gray-400 mt-1'>
            {t('userManager.identityPolicy.description')}
          </p>
        </div>
        {policy === null && loadFailed && (
          <Button
            size='sm'
            variant='outline'
            onClick={() => {
              setLoadFailed(false);
              setLoadAttempt(attempt => attempt + 1);
            }}
          >
            {t('common.retry')}
          </Button>
        )}
      </div>
      <div className='mt-3 flex items-center justify-between gap-4'>
        <div>
          <p
            id={requireId}
            className='text-sm text-gray-900 dark:text-gray-100'
          >
            {t('userManager.identityPolicy.require')}
          </p>
          <p className='text-xs text-gray-500 dark:text-gray-400'>
            {policy?.modeLocked
              ? t('userManager.identityPolicy.lockedByEnv')
              : t('userManager.identityPolicy.requireHint')}
          </p>
        </div>
        <SettingsToggle
          aria-labelledby={requireId}
          checked={policy?.mode === 'required'}
          disabled={policy === null || policy.modeLocked || saving}
          onChange={checked =>
            void save({ mode: checked ? 'required' : 'off' })
          }
        />
      </div>
      <div className='mt-3 max-w-xs'>
        <Select
          label={t('userManager.identityPolicy.windowLabel')}
          helper={
            policy?.windowLocked
              ? t('userManager.identityPolicy.lockedByEnv')
              : undefined
          }
          value={String(minutes)}
          options={windowOptions}
          disabled={
            policy === null ||
            policy.windowLocked ||
            policy.mode !== 'required' ||
            saving
          }
          onChange={event =>
            void save({ windowSeconds: Number(event.target.value) * 60 })
          }
        />
      </div>
    </div>
  );
};

export default IdentityConfirmationPolicySettings;
