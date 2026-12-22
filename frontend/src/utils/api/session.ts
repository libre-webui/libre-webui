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

import { API_BASE_URL } from '@/utils/config';
import {
  LEGACY_TOKEN_KEY,
  SessionTransport,
  resolveCookieCapability,
} from '@/utils/sessionTransport';

const pageStorage = (): Storage | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
};

const page =
  typeof window === 'undefined'
    ? { protocol: '', origin: '' }
    : {
        protocol: window.location?.protocol ?? '',
        origin: window.location?.origin ?? '',
      };

/** This tab's session. */
export const session = new SessionTransport({
  apiBaseUrl: API_BASE_URL,
  cookieCapable: resolveCookieCapability(page, API_BASE_URL),
  // Looked up at call time so a replaced global fetch is honoured.
  fetch: (input, init) => fetch(input, init),
  storage: pageStorage(),
  now: () => Date.now(),
});

if (
  typeof window !== 'undefined' &&
  typeof window.addEventListener === 'function'
) {
  window.addEventListener('storage', event => {
    if (event.key === LEGACY_TOKEN_KEY) session.storedTokenChanged();
  });
}

/**
 * `fetch` for requests to the API that do not go through the HTTP client
 * (event streams, uploads): it carries the session, renews it when needed,
 * and never signs anyone out over a 401 that does not say the session ended.
 */
export const authorizedFetch = (
  input: string | URL,
  init?: RequestInit
): Promise<Response> => session.authorizedFetch(input, init);
