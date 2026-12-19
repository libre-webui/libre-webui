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

import type { ApiResponse } from '@/types';
import { isDemoMode } from '@/utils/demoMode';
import { API_BASE_URL, logConfigInfo } from '@/utils/config';
import { createLogger } from '@/utils/logger';
import {
  confirmIdentity,
  readIdentityConfirmationRequirement,
} from '@/utils/identityConfirmation';
import { SERVER_MARK_HEADER } from '@/utils/sessionTransport';
import {
  createHttpClient,
  type HttpClient,
  type HttpError,
  type HttpResponse,
} from './httpClient';
import { session } from './session';

export { HttpError, isHttpError } from './httpClient';
export type { HttpClient, HttpRequestConfig, HttpResponse } from './httpClient';

export const logger = createLogger('api');

logConfigInfo();
logger.debug('User agent:', navigator.userAgent);
logger.debug('Demo mode detected:', isDemoMode());

export const createDemoResponse = <T>(
  data: T,
  success = true
): Promise<ApiResponse<T>> => {
  return new Promise(resolve => {
    setTimeout(() => {
      resolve({
        success,
        data,
        error: success ? undefined : 'Demo mode: Backend not available',
      });
    }, 500);
  });
};

const API_TIMEOUT = import.meta.env?.VITE_API_TIMEOUT
  ? parseInt(import.meta.env.VITE_API_TIMEOUT)
  : 300000;

/** Bookkeeping the client keeps on a request between attempts. */
interface RequestContext {
  /** How many times the request has been sent again after a 401. */
  attempt?: number;
  /** Whether the last attempt carried a token from page storage. */
  sentWithToken?: boolean;
  /** The person already confirmed their identity for this request. */
  identityConfirmed?: boolean;
}

const contextOf = (error: HttpError): RequestContext =>
  (error.config.context ?? {}) as RequestContext;

const handleApiError = async (error: HttpError): Promise<HttpResponse> => {
  const response = error.response;

  if (response?.status === 401) {
    const context = contextOf(error);
    const attempt = context.attempt ?? 0;
    const body = response.data as { code?: unknown } | null;
    const recovery = await session.recover({
      code: typeof body?.code === 'string' ? body.code : undefined,
      marked: response.headers.has(SERVER_MARK_HEADER),
      sentWithToken: context.sentWithToken === true,
      attempt,
    });
    if (recovery === 'retry') {
      return api.request({
        ...error.config,
        context: { ...context, attempt: attempt + 1 },
      });
    }
    if (recovery === 'signed-out') {
      // The auth store hears about it from the session and shows the sign-in
      // page; the page the person was on is kept as the place to return to.
      logger.warn('The session has ended.');
      throw new Error('Session expired');
    }
    throw error;
  }

  // A sensitive action needs a recent proof of identity. Ask for it, then
  // send the refused request again, once.
  const requirement =
    response?.status === 403
      ? readIdentityConfirmationRequirement(response.data)
      : null;
  if (requirement && contextOf(error).identityConfirmed !== true) {
    if (await confirmIdentity(requirement)) {
      return api.request({
        ...error.config,
        context: { ...contextOf(error), identityConfirmed: true },
      });
    }
    throw error;
  }

  // A 403 from a Work endpoint usually means an administrator changed the
  // access mode mid-session. Re-sync the stored access so the interface
  // stops (or starts) offering Work without requiring a re-login. The
  // access probe itself sits outside the Work gate, so this cannot loop.
  if (
    response?.status === 403 &&
    (error.config?.url ?? '').startsWith('/work') &&
    error.config?.url !== '/work/access'
  ) {
    import('@/store/authStore').then(({ useAuthStore }) => {
      void useAuthStore.getState().refreshWorkAccess();
    });
  }

  logger.error('API Error:', error);
  throw error;
};

const SESSION_HEADER_NAMES = new Set(['authorization', 'x-libre-client']);

export const api: HttpClient = createHttpClient({
  baseURL: API_BASE_URL,
  timeout: API_TIMEOUT,
  onRequest: config => {
    // Built afresh for every attempt: a request sent again after its token
    // was traded for the cookie must not carry the old token.
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(config.headers || {})) {
      if (!SESSION_HEADER_NAMES.has(name.toLowerCase())) headers[name] = value;
    }
    return {
      ...config,
      headers: { ...headers, ...session.requestHeaders() },
      context: { ...config.context, sentWithToken: session.holdsToken() },
    };
  },
  onError: handleApiError,
});

export default api;
