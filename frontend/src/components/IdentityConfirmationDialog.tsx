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
import { useLocation } from 'react-router';
import { useTranslation } from 'react-i18next';
import { Button, Input, ModalShell } from '@/components/ui';
import { useAuthStore } from '@/store/authStore';
import { authApi } from '@/utils/api';
import { isHttpError } from '@/utils/api/client';
import { API_BASE_URL } from '@/utils/config';
import {
  setIdentityConfirmationHandler,
  type IdentityConfirmationRequirement,
  type IdentityProvider,
} from '@/utils/identityConfirmation';
import { rememberReturnPath } from '@/utils/postLoginPath';
import { getPasskeyAssertion, passkeysSupported } from '@/utils/webauthnClient';

interface PendingConfirmation {
  requirement: IdentityConfirmationRequirement;
  resolve: (confirmed: boolean) => void;
}

const PROVIDER_NAMES: Record<IdentityProvider, string> = {
  github: 'GitHub',
  huggingface: 'Hugging Face',
  oidc: 'SSO',
};

/**
 * Mount once near the app root. When the server refuses a sensitive action
 * until the person has recently proved who they are, this asks them, and the
 * refused request is sent again once the server has accepted the proof.
 */
export const IdentityConfirmationHost: React.FC = () => {
  const [pending, setPending] = useState<PendingConfirmation | null>(null);

  useEffect(() => {
    const removeHandler = setIdentityConfirmationHandler(
      requirement =>
        new Promise<boolean>(resolve => {
          setPending({ requirement, resolve });
        })
    );
    // A session that ends while the question is open has nothing to confirm.
    const stopWatching = useAuthStore.subscribe(state => {
      if (state.isAuthenticated) return;
      setPending(current => {
        current?.resolve(false);
        return null;
      });
    });
    return () => {
      removeHandler();
      stopWatching();
    };
  }, []);

  if (!pending) return null;
  return (
    <IdentityConfirmationView
      requirement={pending.requirement}
      onSettle={confirmed => {
        pending.resolve(confirmed);
        setPending(null);
      }}
    />
  );
};

const IdentityConfirmationView: React.FC<{
  requirement: IdentityConfirmationRequirement;
  onSettle: (confirmed: boolean) => void;
}> = ({ requirement, onSettle }) => {
  const { t } = useTranslation();
  const location = useLocation();
  const titleId = useId();
  const errorId = useId();
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canUsePassword = requirement.methods.includes('password');
  const canUsePasskey =
    requirement.methods.includes('passkey') && passkeysSupported();
  const provider = requirement.methods.includes('provider')
    ? requirement.provider
    : null;
  const providerName = provider ? PROVIDER_NAMES[provider] : '';

  const explain = (failure: unknown): string => {
    const status = isHttpError(failure) ? failure.response?.status : undefined;
    if (status === 401) return t('auth.identityConfirmation.failed');
    if (status === 429) return t('auth.identityConfirmation.tooManyAttempts');
    return t('auth.identityConfirmation.unavailable');
  };

  const submitPassword = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await authApi.confirmIdentityWithPassword({
        password,
        ...(code.trim() ? { code: code.trim() } : {}),
      });
      if (response.success && response.data?.confirmed) {
        onSettle(true);
        return;
      }
      setError(t('auth.identityConfirmation.failed'));
    } catch (failure) {
      setError(explain(failure));
    } finally {
      setPassword('');
      setCode('');
      setBusy(false);
    }
  };

  const confirmWithPasskey = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const options = await authApi.identityConfirmationPasskeyOptions();
      if (!options.success || !options.data) {
        setError(t('auth.identityConfirmation.unavailable'));
        return;
      }
      const credential = await getPasskeyAssertion(options.data.publicKey);
      const response = await authApi.confirmIdentityWithPasskey({
        challengeToken: options.data.challengeToken,
        credential,
      });
      if (response.success && response.data?.confirmed) {
        onSettle(true);
        return;
      }
      setError(t('auth.identityConfirmation.failed'));
    } catch (failure) {
      const name = (failure as { name?: string } | null)?.name;
      // The person dismissed the browser's passkey prompt.
      if (name !== 'NotAllowedError' && name !== 'AbortError') {
        setError(explain(failure));
      }
    } finally {
      setBusy(false);
    }
  };

  const confirmWithProvider = () => {
    if (!provider) return;
    // Signing in again leaves this page. Come back to it afterwards; the
    // action itself has to be repeated, which the dialog says.
    rememberReturnPath(location);
    window.location.href = `${API_BASE_URL}/auth/oauth/${provider}${
      provider === 'oidc' ? '?confirm=1' : ''
    }`;
  };

  const nothingToOffer = !canUsePassword && !canUsePasskey && !provider;

  return (
    <ModalShell
      titleId={titleId}
      title={t('auth.identityConfirmation.title')}
      subtitle={t('auth.identityConfirmation.description')}
      onClose={() => onSettle(false)}
      widthClassName='max-w-md'
      testId='identity-confirmation-dialog'
      footer={
        <Button
          type='button'
          variant='secondary'
          onClick={() => onSettle(false)}
          data-testid='identity-confirmation-cancel'
        >
          {t('common.cancel')}
        </Button>
      }
    >
      <div className='space-y-4'>
        {error && (
          <p
            id={errorId}
            role='alert'
            className='rounded-lg border border-error-500/40 bg-error-50 px-3 py-2 text-sm text-error-700 dark:bg-error-900/20 dark:text-error-300'
          >
            {error}
          </p>
        )}

        {nothingToOffer && (
          <p className='text-sm text-ink-muted'>
            {t('auth.identityConfirmation.noMethod')}
          </p>
        )}

        {canUsePassword && (
          <form onSubmit={submitPassword} className='space-y-3'>
            <Input
              type='password'
              autoComplete='current-password'
              label={t('auth.identityConfirmation.passwordLabel')}
              value={password}
              onChange={event => setPassword(event.target.value)}
              aria-describedby={error ? errorId : undefined}
              autoFocus
              data-testid='identity-confirmation-password'
            />
            {requirement.secondFactorRequired && (
              <Input
                type='text'
                inputMode='text'
                autoComplete='one-time-code'
                dir='ltr'
                label={t('auth.identityConfirmation.codeLabel')}
                value={code}
                onChange={event => setCode(event.target.value)}
                data-testid='identity-confirmation-code'
              />
            )}
            <Button
              type='submit'
              className='w-full'
              disabled={
                busy ||
                !password ||
                (requirement.secondFactorRequired && !code.trim())
              }
              data-testid='identity-confirmation-submit'
            >
              {busy
                ? t('auth.identityConfirmation.confirming')
                : t('auth.identityConfirmation.confirm')}
            </Button>
          </form>
        )}

        {canUsePasskey && (
          <Button
            type='button'
            variant={canUsePassword ? 'outline' : 'primary'}
            className='w-full'
            disabled={busy}
            onClick={() => void confirmWithPasskey()}
            data-testid='identity-confirmation-passkey'
          >
            {t('auth.identityConfirmation.usePasskey')}
          </Button>
        )}

        {provider && (
          <div className='space-y-2'>
            <Button
              type='button'
              variant={canUsePasskey ? 'outline' : 'primary'}
              className='w-full'
              disabled={busy}
              onClick={confirmWithProvider}
              data-testid='identity-confirmation-provider'
            >
              {t('auth.identityConfirmation.useProvider', {
                provider: providerName,
              })}
            </Button>
            <p className='text-xs text-ink-muted'>
              {t('auth.identityConfirmation.providerHint', {
                provider: providerName,
              })}
            </p>
          </div>
        )}
      </div>
    </ModalShell>
  );
};

export default IdentityConfirmationHost;
