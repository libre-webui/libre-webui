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

import { clearExplicitLogout } from '@/utils/postLoginPath';
import { useAuthStore } from '@/store/authStore';
import { useAppStore } from '@/store/appStore';
import type { ApiResponse, User } from '@/types';
import { authApi } from '@/utils/api';
import { api, isHttpError } from '@/utils/api/client';
import { session } from '@/utils/api/session';
import { isDemoMode } from '@/utils/demoMode';
import { createLogger } from '@/utils/logger';
import {
  SERVER_MARK_HEADER,
  type SessionDescription,
} from '@/utils/sessionTransport';

const logger = createLogger('user-service');

type SessionProbe =
  | { state: 'signed-in'; user: User; session: SessionDescription | null }
  | { state: 'signed-out' }
  /** The server could not say (unreachable, or still being updated). */
  | { state: 'unknown' };

/**
 * Ask the server who is signed in. The page cannot read the session cookie,
 * so this is the only way it knows.
 */
const probeSession = async (): Promise<SessionProbe> => {
  // A token left in page storage by an earlier release is traded for the
  // cookie first; it stays where it is until the trade has succeeded.
  if (session.holdsToken() && session.isCookieCapable()) {
    if ((await session.adopt()) === 'ended') return { state: 'signed-out' };
  }
  try {
    const response =
      await api.get<ApiResponse<{ user: User; session: SessionDescription }>>(
        '/auth/session'
      );
    const data = response.data?.data;
    if (response.data?.success && data?.user) {
      return {
        state: 'signed-in',
        user: data.user,
        session: data.session ?? null,
      };
    }
    return { state: 'unknown' };
  } catch (error) {
    if (!isHttpError(error)) {
      // The client reports a session the server declared over this way.
      return error instanceof Error && error.message === 'Session expired'
        ? { state: 'signed-out' }
        : { state: 'unknown' };
    }
    const response = error.response;
    const marked = response?.headers.has(SERVER_MARK_HEADER) === true;
    if (response?.status === 401 && marked) {
      const body = response.data as { code?: unknown } | null;
      // A refused bearer stays in storage only when recovery could not
      // establish whether a replacement cookie is already valid.
      if (session.holdsToken() && session.isCookieCapable()) {
        return { state: 'unknown' };
      }
      // Recovery already tried renewal. An unavailable renewal service says
      // nothing about whether the session ended; preserve the key and retry.
      if (
        body?.code === 'CREDENTIAL_EXPIRED' ||
        body?.code === 'CREDENTIAL_STALE'
      ) {
        return { state: 'unknown' };
      }
      return { state: 'signed-out' };
    }
    if (response?.status === 404 && !marked && session.holdsToken()) {
      // An instance that predates this route: ask it the way it understands.
      try {
        const legacy = await authApi.verifyToken();
        if (legacy.success && legacy.data) {
          return { state: 'signed-in', user: legacy.data, session: null };
        }
      } catch (legacyError) {
        if (
          legacyError instanceof Error &&
          legacyError.message === 'Session expired'
        ) {
          return { state: 'signed-out' };
        }
      }
    }
    return { state: 'unknown' };
  }
};

/** Pauses before asking again when the server could not say. */
const RESUME_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
let resumeTimer: ReturnType<typeof setTimeout> | null = null;
let resumeAttempts = 0;
/** The account this page has already loaded its data for. */
let resumedUserId: string | null = null;

export class UserService {
  /**
   * Initialize authentication state
   */
  static async initializeAuth(): Promise<void> {
    const { setLoading, setSystemInfo } = useAuthStore.getState();

    try {
      setLoading(true);
      logger.debug('Starting auth initialization...');

      // First, get system info
      logger.debug('Fetching system info...');
      const systemInfoResponse = await authApi.getSystemInfo();
      logger.debug('System info response:', systemInfoResponse);

      if (systemInfoResponse.success && systemInfoResponse.data) {
        logger.debug('Setting system info:', systemInfoResponse.data);
        setSystemInfo(systemInfoResponse.data);
        // Paint the administrator's default theme wherever this browser has
        // not chosen one (the sign-in page most of all).
        useAppStore
          .getState()
          .applyInstanceTheme(systemInfoResponse.data.defaultTheme);
      } else {
        logger.error('System info response failed:', systemInfoResponse);
      }

      // An instance that asks nobody to sign in has no session to resume,
      // unless this browser remembers one from before that changed.
      const remembered = useAuthStore.getState();
      const nothingToResume =
        remembered.systemInfo?.requiresAuth === false &&
        !remembered.isAuthenticated &&
        !session.holdsToken();
      if (!nothingToResume) await UserService.resumeSession();
    } catch (error) {
      logger.error('Auth initialization error:', error);
    } finally {
      setLoading(false);
    }
  }

  /**
   * Bring this tab in line with the session the browser holds: at start-up,
   * and whenever another tab signs in.
   */
  static async resumeSession(): Promise<void> {
    const store = useAuthStore.getState();
    if (isDemoMode()) {
      // The demo has no server: it resumes what it remembers.
      if (store.isAuthenticated && store.systemInfo && !resumedUserId) {
        const response = await authApi.verifyToken();
        if (response.success && response.data) {
          resumedUserId = response.data.id;
          store.login(response.data, null, store.systemInfo);
        }
      }
      return;
    }

    if (resumeTimer) clearTimeout(resumeTimer);
    resumeTimer = null;
    // A browser that remembers being signed in is treated as signed in until
    // the server says otherwise, so that its answer is acted on.
    if (store.isAuthenticated && !session.isSignedIn()) {
      session.noteSession(null);
    }
    const epoch = session.sessionEpoch();
    const probe = await probeSession();
    // A sign-in or sign-out that happened while the server was asked is
    // newer than its answer.
    if (session.sessionEpoch() !== epoch) return;

    const current = useAuthStore.getState();
    if (probe.state === 'signed-in') {
      clearExplicitLogout();
      resumeAttempts = 0;
      session.noteSession(probe.session);
      if (current.isAuthenticated && resumedUserId === probe.user.id) {
        // Same account as before: only its details may have changed.
        current.setUser(probe.user);
        void session.bind();
        return;
      }
      if (current.systemInfo) {
        resumedUserId = probe.user.id;
        current.login(probe.user, null, current.systemInfo);
      }
      return;
    }
    if (probe.state === 'signed-out') {
      resumeAttempts = 0;
      resumedUserId = null;
      if (current.isAuthenticated) current.logout();
      return;
    }
    // Unknown: keep what this browser remembers and ask again shortly. A
    // server that is restarting or half-way through an update must not put
    // anyone on the sign-in page.
    if (current.isAuthenticated || session.holdsToken()) {
      const delay =
        RESUME_RETRY_DELAYS_MS[
          Math.min(resumeAttempts, RESUME_RETRY_DELAYS_MS.length - 1)
        ];
      resumeAttempts += 1;
      logger.debug(`Session state unknown; asking again in ${delay}ms`);
      resumeTimer = setTimeout(() => {
        resumeTimer = null;
        void UserService.resumeSession();
      }, delay);
    }
  }
}
