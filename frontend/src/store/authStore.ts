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
import { persist } from 'zustand/middleware';
import { User, SystemInfo } from '@/types';
import type { WorkAccess } from '@/types/work';
import { useChatStore } from '@/store/chatStore';
import { useAppStore } from '@/store/appStore';
import { usePluginStore } from '@/store/pluginStore';
import { useWorkStore } from '@/store/workStore';
import { ollamaApi } from '@/utils/api';
import { isDemoMode } from '@/utils/demoMode';
import { createLogger } from '@/utils/logger';
import { clearAllWorkDrafts } from '@/utils/workDrafts';
import { session } from '@/utils/api/session';
import {
  endedByExplicitLogout,
  noteExplicitLogout,
} from '@/utils/postLoginPath';
import type { SignInCredentials } from '@/utils/sessionTransport';
import websocketService from '@/utils/websocket';

const logger = createLogger('auth-store');

interface AuthState {
  user: User | null;
  systemInfo: SystemInfo | null;
  workAccess: WorkAccess | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  /**
   * Record a signed-in account. `credentials` is what a sign-in response
   * carried (a session description, or a token where no cookie can be held);
   * pass null when the session was already there and has only been verified.
   */
  login: (
    user: User,
    credentials: SignInCredentials | null,
    systemInfo: SystemInfo
  ) => void;
  /** Forget the account in this tab. The server is told by the caller. */
  logout: () => void;
  setUser: (user: User) => void;
  setSystemInfo: (systemInfo: SystemInfo) => void;
  setLoading: (loading: boolean) => void;
  isAdmin: () => boolean;
  requiresAuth: () => boolean;
  canUseWork: () => boolean;
  canUseStrands: () => boolean;
  refreshWorkAccess: () => Promise<void>;
}

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({
      user: null,
      systemInfo: null,
      workAccess: null,
      isAuthenticated: false,
      isLoading: false,

      login: (user, credentials, systemInfo) => {
        const isSameUser = get().user?.id === user.id;

        // The session itself lives in a cookie script cannot read; nothing
        // about it is kept in this store.
        if (credentials) session.acceptSignIn(credentials);

        // Clear chat store state when a new user logs in
        const chatStore = useChatStore.getState();
        if (chatStore.clearAllState) {
          chatStore.clearAllState();
        }
        useWorkStore.getState().clearAllState();

        // Preserve the verified user's hydrated preferences on page refresh, but
        // clear them and any unsaved Work drafts when the authenticated user
        // actually changes.
        if (!isSameUser) {
          clearAllWorkDrafts();
          const appStore = useAppStore.getState();
          appStore.clearUserState();
        }

        set({
          user,
          systemInfo,
          isAuthenticated: true,
          isLoading: false,
        });

        // Tie the session to a key held by this browser. Nothing waits for
        // it: an unbound session works, a bound one cannot be replayed from
        // a copied cookie.
        void session.bind();

        // Reinitialize models and sessions after login
        setTimeout(async () => {
          try {
            // Get required stores
            const pluginStore = usePluginStore.getState();

            logger.debug('Reinitializing app after login...');

            // Reconnect WebSocket with the new token. A WebSocket problem
            // must not abort the data loading below — streaming recovers
            // through its own reconnect loop.
            logger.debug('Reconnecting WebSocket with auth token...');
            try {
              await websocketService.reconnect();
            } catch (websocketError) {
              logger.warn(
                'WebSocket reconnect after login failed; continuing app initialization:',
                websocketError
              );
            }

            // Ollama is optional when the user has a configured plugin model.
            // Its health check must not block the rest of post-login loading.
            try {
              const healthResponse = await ollamaApi.checkHealth();
              if (!healthResponse.success && !isDemoMode()) {
                logger.warn('Ollama service not available after login');
              }
            } catch (healthError) {
              logger.warn(
                'Ollama health check failed after login; continuing provider initialization:',
                healthError
              );
            }

            // Load the new user's data
            const currentAppStore = useAppStore.getState();
            await Promise.all([
              chatStore.loadModels(),
              chatStore.loadSessions(),
              chatStore.loadPreferences(),
              currentAppStore.loadPreferences(),
              pluginStore.loadPlugins(),
              get().refreshWorkAccess(),
            ]);
            logger.debug('Reinitialized app after login');
          } catch (error) {
            logger.error('Failed to reinitialize app after login:', error);
          }
        }, 100);
      },

      logout: () => {
        session.clear(endedByExplicitLogout());

        // Disconnect WebSocket to clear authentication
        logger.debug('Disconnecting WebSocket on logout...');
        websocketService.disconnect();

        // Clear chat store state when logging out
        const chatStore = useChatStore.getState();
        if (chatStore.clearAllState) {
          chatStore.clearAllState();
        }
        useWorkStore.getState().clearAllState();
        clearAllWorkDrafts();

        // Clear app store user-specific state (background, preferences)
        const appStore = useAppStore.getState();
        appStore.clearUserState();

        set({
          user: null,
          workAccess: null,
          isAuthenticated: false,
          isLoading: false,
        });
      },

      setUser: (user: User) => {
        set({ user });
      },

      setSystemInfo: (systemInfo: SystemInfo) => {
        set({ systemInfo });
      },

      setLoading: (loading: boolean) => {
        set({ isLoading: loading });
      },

      isAdmin: () => {
        const { user } = get();
        return user?.role === 'admin';
      },

      requiresAuth: () => {
        const { systemInfo } = get();
        return systemInfo?.requiresAuth ?? false;
      },

      // Whether the interface should offer Work. Administrators always may;
      // other users may when an administrator has opened Work to all users
      // (reported by the backend through /work/access). The backend enforces
      // this on every request regardless of what the interface shows.
      canUseWork: () => {
        const { systemInfo, user, workAccess } = get();
        if (systemInfo?.requiresAuth === false) return true;
        if (user?.role === 'admin') return true;
        return workAccess?.allowed === true;
      },

      // Whether the interface should offer the Strands agent engine. The
      // access mode comes from system info and starts disabled; the backend
      // enforces it on every request regardless of what is shown here.
      canUseStrands: () => {
        const { systemInfo, user } = get();
        const mode = systemInfo?.strandsAccess ?? 'disabled';
        if (mode === 'disabled') return false;
        if (systemInfo?.requiresAuth === false) return true;
        if (mode === 'all-users') return Boolean(user);
        return user?.role === 'admin';
      },

      refreshWorkAccess: async () => {
        try {
          const { workApi } = await import('@/utils/api/workApi');
          const response = await workApi.access();
          if (response.success && response.data) {
            set({ workAccess: response.data });
          }
        } catch (error) {
          logger.debug('Could not load Work access mode:', error);
        }
      },
    }),
    {
      name: 'auth-store',
      partialize: state => ({
        user: state.user,
        systemInfo: state.systemInfo,
        workAccess: state.workAccess,
        isAuthenticated: state.isAuthenticated,
      }),
    }
  )
);

// The session ended on the server (revoked, expired, idle too long). Forget
// the account here; the route guard shows the sign-in page and remembers
// where to return to.
session.onEnded(() => {
  if (useAuthStore.getState().isAuthenticated) {
    useAuthStore.getState().logout();
  }
});

// Follow what other tabs of this browser do with the session.
session.subscribe(message => {
  if (message.type === 'signed-out') {
    if (message.deliberate) noteExplicitLogout();
    if (useAuthStore.getState().isAuthenticated) {
      useAuthStore.getState().logout();
    }
  } else if (message.type === 'signed-in') {
    void import('@/services/userService').then(({ UserService }) =>
      UserService.resumeSession()
    );
  }
});

// A tab that comes back into view renews a credential that ran out while
// nobody was looking, before the first request needs it.
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void session.ensureFresh();
  });
}
