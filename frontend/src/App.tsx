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

import React, { useState, useCallback, Suspense } from 'react';
import {
  createBrowserRouter,
  createHashRouter,
  RouterProvider,
  Routes,
  Route,
  useNavigate,
  useLocation,
} from 'react-router';

// Initialize i18n
import '@/i18n';
import { isRTL } from '@/i18n';
import { useTranslation } from 'react-i18next';

const isElectron = window.location.protocol === 'file:';

// Draggable title bar area for Electron macOS
const ElectronTitleBar: React.FC = () => {
  if (!isElectron) return null;
  return (
    <div
      className='absolute top-0 left-0 right-0 h-8 z-50'
      style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
    />
  );
};
import toast, { Toaster, ToastBar, resolveValue } from 'react-hot-toast';
import { RefreshCw, X } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { ConfirmDialogHost } from '@/components/ui/ConfirmDialog';
import { IdentityConfirmationHost } from '@/components/IdentityConfirmationDialog';
import { LiveAnnouncerHost } from '@/components/ui/LiveAnnouncer';
import { Sidebar } from '@/components/Sidebar';
import { ProtectedRoute } from '@/components/ProtectedRoute';
import { ErrorBoundary, RouteErrorScreen } from '@/components/ErrorBoundary';
import { API_BASE_URL } from '@/utils/config';
import { session } from '@/utils/api/session';
import { clearExplicitLogout, takeReturnPath } from '@/utils/postLoginPath';
import { useWhatsNew } from '@/hooks/useWhatsNew';
import { DemoModeBanner } from '@/components/DemoModeBanner';
import { BackgroundRenderer } from '@/components/BackgroundRenderer';
import { normalizeBackgroundSettings } from '@/utils/backgroundSettings';
import { isWallpaperRoute } from '@/utils/wallpaper';
import { CelestialSky } from '@/components/CelestialSky';
import { AppTabBar } from '@/components/AppTabBar';
import { startNewChat, startNewWork } from '@/utils/appNavigation';
import { CommandPalette } from '@/components/CommandPalette';
import { LogoMark } from '@/components/LogoMark';
import { useAppStore } from '@/store/appStore';
import { useAuthStore } from '@/store/authStore';
import { useInitializeApp } from '@/hooks/useInitializeApp';
import { useScrollFades } from '@/hooks/useScrollFades';
import { useBackgroundWorkAnnouncements } from '@/hooks/useBackgroundWorkAnnouncements';
import { UserService } from '@/services/userService';
import {
  useKeyboardShortcuts,
  KeyboardShortcut,
} from '@/hooks/useKeyboardShortcuts';
import { cn } from '@/utils';
import { createLogger } from '@/utils/logger';
import websocketService from '@/utils/websocket';
import { armTTSAudioPlaybackUnlock } from '@/utils/ttsBatching';

const logger = createLogger('app');

// Lazy load pages for code splitting
const HomePage = React.lazy(() => import('@/pages/HomePage'));
const ChatPage = React.lazy(() => import('@/pages/ChatPage'));
// The release-notes modal is the only thing on the first paint that renders
// markdown; loading it on demand keeps the markdown stack off the sign-in
// page and out of every session that has already dismissed the notes.
const WhatsNewModal = React.lazy(() =>
  import('@/components/WhatsNewModal').then(module => ({
    default: module.WhatsNewModal,
  }))
);
const PersonasPage = React.lazy(() => import('@/pages/PersonasPage'));
const GalleryPage = React.lazy(() => import('@/pages/GalleryPage'));
const NotesPage = React.lazy(() => import('@/pages/NotesPage'));
const CalendarPage = React.lazy(() => import('@/pages/CalendarPage'));
const AutomationsPage = React.lazy(() => import('@/pages/AutomationsPage'));
const StrandsPage = React.lazy(() => import('@/pages/StrandsPage'));
const ChannelsPage = React.lazy(() => import('@/pages/ChannelsPage'));
const WorkPage = React.lazy(() => import('@/pages/WorkPage'));
const UserManagementPage = React.lazy(
  () => import('@/pages/UserManagementPage')
);
const PluginUsagePage = React.lazy(() => import('@/pages/PluginUsagePage'));
const EvaluationsPage = React.lazy(() => import('@/pages/EvaluationsPage'));
const SystemPage = React.lazy(() => import('@/pages/SystemPage'));
const ArtifactDemoPage = React.lazy(() => import('@/pages/ArtifactDemoPage'));
const SettingsModal = React.lazy(() =>
  import('@/components/SettingsModal').then(module => ({
    default: module.SettingsModal,
  }))
);
const ArtifactSlideOutPanel = React.lazy(() =>
  import('@/components/ArtifactSlideOutPanel').then(module => ({
    default: module.ArtifactSlideOutPanel,
  }))
);
const FirstTimeSetup = React.lazy(() =>
  import('@/components/FirstTimeSetup').then(module => ({
    default: module.FirstTimeSetup,
  }))
);

// Import LoginPage directly (not lazy) to avoid suspense issues during auth redirects
import { LoginPage } from '@/pages/LoginPage';
import NotFoundPage from '@/pages/NotFoundPage';

const BACKEND_RETRY_LIMIT = 15;

// Loading component
const PageLoader = () => {
  const { t } = useTranslation();
  return (
    <div className='flex h-full items-center justify-center'>
      <div role='status' className='flex flex-col items-center gap-3'>
        <div
          aria-hidden='true'
          className='h-8 w-8 rounded-full border-4 border-line border-t-primary-500 animate-spin dark:border-t-primary-400'
        />
        <div className='text-sm text-ink-muted'>{t('common.loading')}</div>
      </div>
    </div>
  );
};

const SidebarLayoutSpacer: React.FC<{ isOpen: boolean; compact: boolean }> = ({
  isOpen,
  compact,
}) => (
  <div
    aria-hidden='true'
    data-sidebar-layout-spacer=''
    className={cn(
      'hidden md:block shrink-0 transition-[width] duration-200 ease-out motion-reduce:transition-none',
      isOpen ? (compact ? 'w-16' : 'w-72') : 'w-0'
    )}
  />
);

// Reserves room for the artifact panel so the chat splits beside it on
// desktop instead of being covered. The panel itself is fixed-positioned and
// fills exactly this space.
const ArtifactLayoutSpacer: React.FC = () => {
  const { artifactPanelOpen, artifactPanelWidth, artifactPanelResizing } =
    useAppStore();
  return (
    <div
      aria-hidden='true'
      className={cn(
        'hidden md:block shrink-0',
        !artifactPanelResizing && 'transition-[width] duration-300 ease-out'
      )}
      style={{ width: artifactPanelOpen ? artifactPanelWidth : 0 }}
    />
  );
};

interface ShellLayoutProps {
  sidebarOpen: boolean;
  sidebarCompact: boolean;
  onCloseSidebar: () => void;
  showDemoBanner: boolean;
  demoMessage?: string;
  children: React.ReactNode;
}

// The single app frame: sidebar + tab strip + routed content card.
const ShellLayout: React.FC<ShellLayoutProps> = ({
  sidebarOpen,
  sidebarCompact,
  onCloseSidebar,
  showDemoBanner,
  demoMessage,
  children,
}) => {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  // The shell only renders for an authorized workspace, so Work runs that
  // finish off-screen can be announced from here on any page.
  const workEnabled = useAuthStore(state => state.canUseWork());
  useBackgroundWorkAnnouncements(workEnabled);
  const savedBackground = useAppStore(
    state => state.preferences.backgroundSettings
  );
  const backgroundImage = useAppStore(state => state.backgroundImage);
  const chatWallpaper = useAppStore(state => state.chatWallpaper);
  const background = normalizeBackgroundSettings(savedBackground);
  const accountImage = backgroundImage ?? background.imageUrl;
  // A persona's background takes the account image's place in its chats and
  // follows the same switch, style, blur and intensity. Someone who never set
  // a wallpaper of their own still sees persona backgrounds.
  const wallpaperSource = chatWallpaper || accountImage;
  const hasWallpaper =
    isWallpaperRoute(pathname) &&
    (background.enabled || (Boolean(chatWallpaper) && !accountImage)) &&
    background.opacity > 0 &&
    Boolean(wallpaperSource);

  return (
    <div
      className='relative flex h-dvh min-h-0 overflow-hidden bg-sidebar text-ink'
      data-app-shell=''
    >
      <a
        href='#app-main'
        className='sr-only focus:not-sr-only focus:fixed focus:inset-s-3 focus:top-3 focus:z-2147483647 focus:rounded-xl focus:bg-ink focus:px-4 focus:py-2.5 focus:text-sm focus:font-medium focus:text-ink-inverse focus:shadow-overlay'
      >
        {t('common.skipToContent')}
      </a>
      <ElectronTitleBar />
      <CelestialSky />
      <Sidebar isOpen={sidebarOpen} onClose={onCloseSidebar} />
      <SidebarLayoutSpacer isOpen={sidebarOpen} compact={sidebarCompact} />
      <div
        data-testid='app-shell-content'
        className={cn(
          'relative z-10 flex min-h-0 min-w-0 flex-1 basis-0 flex-col bg-transparent transition-[margin,background-color] duration-200 ease-out motion-reduce:transition-none lg:pb-2 lg:pe-2',
          isElectron ? 'pt-8' : 'lg:pt-1.5',
          sidebarOpen ? 'max-md:ms-16' : 'max-md:ms-0'
        )}
      >
        {showDemoBanner && <DemoModeBanner message={demoMessage} />}
        <AppTabBar />
        <main
          id='app-main'
          tabIndex={-1}
          data-app-main=''
          data-wallpaper={hasWallpaper ? 'true' : undefined}
          className='relative isolate min-h-0 flex-1 overflow-hidden bg-canvas focus:outline-hidden lg:rounded-3xl lg:border lg:border-black/6 dark:lg:border-white/[0.07] lg:shadow-[0_1px_2px_rgba(0,0,0,0.03),0_18px_60px_rgba(15,23,42,0.04)]'
        >
          <BackgroundRenderer
            active={hasWallpaper}
            source={chatWallpaper ?? undefined}
          />
          <div
            className='relative z-10 h-full min-h-0'
            data-wallpaper-content=''
          >
            <ErrorBoundary resetKey={pathname}>
              <Suspense fallback={<PageLoader />}>{children}</Suspense>
            </ErrorBoundary>
          </div>
        </main>
      </div>
      <ArtifactLayoutSpacer />
    </div>
  );
};

const AppContent: React.FC = () => {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();

  const [settingsOpen, setSettingsOpen] = useState(false);
  // Which settings tab to open on; the shortcuts key jumps straight to its own.
  const [settingsTab, setSettingsTab] = useState<string | undefined>(undefined);
  // User Management is a Settings tab; /users and the sidebar shortcut open it.
  const openUserManagement = useCallback(() => {
    setSettingsTab('users');
    setSettingsOpen(true);
  }, []);
  const [retryCount, setRetryCount] = useState(0);
  const [setupComplete, setSetupComplete] = useState(false);
  const [setupAdminId, setSetupAdminId] = useState<string | null>(null);
  const {
    sidebarOpen,
    sidebarCompact,
    setSidebarOpen,
    setSidebarCompact,
    toggleSidebar,
    toggleSidebarCompact,
    toggleTheme,
    preferences,
    artifactPanelOpen,
    closeArtifactPanel,
  } = useAppStore();
  const {
    systemInfo,
    user,
    isLoading: authLoading,
    isAuthenticated,
  } = useAuthStore();
  const { isDemoMode, demoConfig } = useAppStore();
  const hasWorkspaceAccess =
    systemInfo?.requiresAuth === false || isAuthenticated;
  const whatsNew = useWhatsNew();

  // Browser autoplay permission is transient. Arm the shared TTS output on
  // the next real gesture so a response can start speaking after its network
  // request completes, even when auto-play was saved in an earlier session.
  React.useEffect(() => {
    if (
      !preferences.ttsSettings?.enabled ||
      !preferences.ttsSettings.autoPlay
    ) {
      return;
    }
    return armTTSAudioPlaybackUnlock();
  }, [preferences.ttsSettings?.autoPlay, preferences.ttsSettings?.enabled]);

  // Wide mode drops the reading-width caps through the `wide:` CSS variant,
  // which keys off this attribute on <html>.
  React.useEffect(() => {
    const root = document.documentElement;
    if (preferences.wideMode === true) {
      root.dataset.layout = 'wide';
    } else {
      delete root.dataset.layout;
    }
  }, [preferences.wideMode]);

  // Handle OAuth callback FIRST - before any routing or initialization
  const [oauthProcessed, setOauthProcessed] = React.useState(false);
  const processingRef = React.useRef(false);

  React.useEffect(() => {
    const processOAuthCallback = async () => {
      // Prevent multiple simultaneous executions
      if (processingRef.current) {
        logger.debug('OAuth already processing, skipping...');
        return;
      }

      logger.debug('Starting OAuth callback processing...');
      processingRef.current = true;

      const urlParams = new URLSearchParams(window.location.search);
      const authStatus = urlParams.get('auth');

      // Cancelled or failed provider visits must not leave a stale destination.
      if (authStatus !== 'success') takeReturnPath();

      if (authStatus === 'success') {
        let signedIn = false;
        try {
          // The transfer cookie rides this one request; the answer is the
          // session cookie, never a token, when this page is served by the
          // API's own origin.
          const response = await fetch(`${API_BASE_URL}/auth/oauth/exchange`, {
            method: 'POST',
            credentials: 'include',
            headers: session.isCookieCapable()
              ? { 'X-Libre-Client': 'web' }
              : undefined,
          });

          if (response.ok) {
            const data = await response.json();
            if (data.success && data.data) {
              const { login } = useAuthStore.getState();
              login(data.data.user, data.data, data.data.systemInfo);
              clearExplicitLogout();
              signedIn = true;
              logger.debug('OAuth login successful');
              toast.success(t('auth.oauth.loginSuccess'));
            } else {
              toast.error(t('auth.oauth.completionFailed'));
            }
          } else {
            toast.error(t('auth.oauth.verificationFailed'));
          }
        } catch (error) {
          logger.error('OAuth processing error:', error);
          toast.error(t('auth.oauth.authenticationFailed'));
        }

        // Clean up URL regardless of success/failure
        window.history.replaceState(
          {},
          document.title,
          window.location.pathname
        );

        // A round trip made to confirm identity returns to the page it
        // started from.
        const returnTo = takeReturnPath();
        if (signedIn && returnTo) navigate(returnTo, { replace: true });
      }

      logger.debug('OAuth processing completed');
      setOauthProcessed(true);
      processingRef.current = false;
    };

    processOAuthCallback();
  }, [t, navigate]);

  // Initialize the app only after OAuth is processed
  useInitializeApp();
  useScrollFades();

  // Define keyboard shortcuts
  const shortcuts: KeyboardShortcut[] = [
    {
      key: 'b',
      metaKey: true,
      action: () => {
        // On desktop (lg screens), always keep sidebar open and toggle compact mode
        // On mobile, allow closing/opening the sidebar
        if (window.innerWidth >= 1024) {
          // lg breakpoint
          // Desktop behavior: If closed, open in expanded mode, otherwise toggle compact
          if (!sidebarOpen) {
            setSidebarCompact(false);
            toggleSidebar();
          } else {
            toggleSidebarCompact();
          }
        } else {
          // Mobile behavior: Toggle open/closed, always open in expanded mode
          if (!sidebarOpen && sidebarCompact) {
            setSidebarCompact(false);
          }
          toggleSidebar();
        }
      },
      description: t('keyboard.toggleSidebar'),
    },
    {
      key: ',',
      metaKey: true,
      action: () => {
        setSettingsTab(undefined);
        setSettingsOpen(true);
      },
      description: t('keyboard.openSettings'),
    },
    {
      key: 'o',
      metaKey: true,
      shiftKey: true,
      action: () => startNewChat(navigate),
      description: t('keyboard.newChat'),
    },
    {
      key: 'u',
      metaKey: true,
      shiftKey: true,
      action: () => {
        if (useAuthStore.getState().canUseWork()) {
          startNewWork(navigate);
        }
      },
      description: t('keyboard.newWork'),
    },
    {
      key: 'd',
      metaKey: true,
      action: toggleTheme,
      description: t('keyboard.toggleDarkMode'),
    },
    {
      key: '?',
      action: () => {
        setSettingsTab('shortcuts');
        setSettingsOpen(true);
      },
      description: t('keyboard.showShortcuts'),
    },
  ];

  // Enable keyboard shortcuts
  useKeyboardShortcuts(shortcuts, hasWorkspaceAccess);

  // Global overlays live outside ProtectedRoute, so they must be closed and
  // hidden explicitly whenever the authenticated workspace becomes
  // unavailable (logout, expiry, or an unauthenticated /login visit).
  React.useEffect(() => {
    if (hasWorkspaceAccess) return;

    const frame = window.requestAnimationFrame(() => {
      setSettingsOpen(false);
      closeArtifactPanel();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [closeArtifactPanel, hasWorkspaceAccess]);

  // Initialize WebSocket connection
  React.useEffect(() => {
    if (!hasWorkspaceAccess) {
      websocketService.disconnect();
      return;
    }

    websocketService.connect().catch(logger.error);

    return () => {
      websocketService.disconnect();
    };
  }, [hasWorkspaceAccess]);

  // Auto-retry connection to backend when it's not available
  React.useEffect(() => {
    if (!systemInfo && !authLoading && retryCount < BACKEND_RETRY_LIMIT) {
      const timer = setTimeout(async () => {
        setRetryCount(c => c + 1);
        try {
          // Re-run auth initialization to check if backend is now available
          await UserService.initializeAuth();
        } catch {
          // Will retry on next interval
        }
      }, 2000);
      return () => clearTimeout(timer);
    }
  }, [systemInfo, authLoading, retryCount]);

  const retainingSetup =
    !setupComplete &&
    isAuthenticated &&
    setupAdminId !== null &&
    user?.id === setupAdminId;

  // A session change ends this browser's setup continuation permanently,
  // including when the original administrator signs in again later.
  if (
    setupAdminId !== null &&
    (!isAuthenticated || user?.id !== setupAdminId)
  ) {
    setSetupAdminId(null);
    setSetupComplete(true);
  }

  const retriesExhausted = retryCount >= BACKEND_RETRY_LIMIT;

  // Enter first-time setup mode when conditions are met (derived from auth/system state)
  const inFirstTimeSetup =
    !setupComplete &&
    (retainingSetup ||
      (setupAdminId === null &&
        !isAuthenticated &&
        systemInfo?.requiresAuth === true &&
        systemInfo?.hasUsers === false));

  // Show loading spinner while initializing auth
  if (authLoading && !retainingSetup) {
    return (
      <div className='min-h-dvh bg-canvas flex flex-col justify-center py-12 sm:px-6 lg:px-8'>
        <div className='sm:mx-auto sm:w-full sm:max-w-md'>
          <div className='flex flex-col items-center'>
            <LogoMark size='lg' className='text-ink' />
          </div>
        </div>

        <div role='status' className='mt-8 flex flex-col items-center gap-4'>
          <div
            aria-hidden='true'
            className='w-8 h-8 border-4 border-line border-t-primary-500 dark:border-t-primary-400 rounded-full animate-spin'
          />
          <span className='sr-only'>{t('common.loading')}</span>
        </div>
      </div>
    );
  }

  // Show loading screen while waiting for backend
  if (!systemInfo) {
    return (
      <div className='min-h-dvh bg-canvas flex items-center justify-center p-4'>
        <div className='max-w-sm text-center'>
          <div className='mb-8'>
            <LogoMark size='lg' className='mx-auto text-ink' />
          </div>
          {retriesExhausted ? (
            // Stop implying progress once automatic retries have ended.
            <div role='alert' className='space-y-4'>
              <p className='text-sm font-medium text-ink'>
                {t('appInitialization.backendConnectionFailed')}
              </p>
              <p className='text-sm text-ink-muted'>
                {t('appInitialization.backendUnreachableHint')}
              </p>
              <Button type='button' onClick={() => setRetryCount(0)}>
                <RefreshCw className='h-4 w-4' />
                {t('common.retry')}
              </Button>
            </div>
          ) : (
            <div role='status'>
              <div className='flex justify-center mb-4'>
                <div
                  aria-hidden='true'
                  className='w-8 h-8 border-4 border-line border-t-primary-500 dark:border-t-primary-400 rounded-full animate-spin'
                />
              </div>
              <p className='text-ink-muted text-sm'>
                {retryCount > 0
                  ? t('appInitialization.connecting', {
                      attempt: retryCount,
                      total: BACKEND_RETRY_LIMIT,
                    })
                  : t('appInitialization.startingUp')}
              </p>
            </div>
          )}
        </div>
      </div>
    );
  }

  // Show FirstTimeSetup if we're in setup mode and haven't completed it
  if (inFirstTimeSetup && !setupComplete) {
    return (
      <ErrorBoundary>
        <IdentityConfirmationHost />
        <Suspense fallback={<PageLoader />}>
          <FirstTimeSetup
            // Login updates hasUsers immediately; keep the wizard mounted
            // until the administrator finishes saving the encryption key.
            onAdminCreated={setSetupAdminId}
            onComplete={() => {
              setSetupComplete(true);
              setSetupAdminId(null);
            }}
          />
        </Suspense>
      </ErrorBoundary>
    );
  }

  // Show loading state while processing OAuth
  if (!oauthProcessed) {
    return (
      <div
        role='status'
        className='min-h-dvh bg-canvas flex items-center justify-center'
      >
        <div
          aria-hidden='true'
          className='w-8 h-8 border-4 border-line border-t-primary-500 dark:border-t-primary-400 rounded-full animate-spin'
        />
        <span className='sr-only'>{t('common.loading')}</span>
      </div>
    );
  }

  return (
    <>
      {/* Show full layout only if system doesn't require auth or user is authenticated */}
      {!systemInfo.requiresAuth ? (
        // No auth required - show full layout
        <ShellLayout
          sidebarOpen={sidebarOpen}
          sidebarCompact={sidebarCompact}
          onCloseSidebar={() => setSidebarOpen(false)}
          showDemoBanner={isDemoMode && demoConfig.showBanner}
          demoMessage={demoConfig.message}
        >
          <Routes>
            <Route path='/' element={<HomePage />} />
            <Route path='/chat' element={<ChatPage />} />
            <Route path='/c/:sessionId' element={<ChatPage />} />
            <Route path='/personas' element={<PersonasPage />} />
            <Route path='/gallery' element={<GalleryPage />} />
            <Route path='/notes' element={<NotesPage />} />
            <Route path='/calendar' element={<CalendarPage />} />
            <Route path='/automations' element={<AutomationsPage />} />
            <Route path='/channels' element={<ChannelsPage />} />
            <Route
              path='/work'
              element={
                <ProtectedRoute requireWork={true}>
                  <WorkPage />
                </ProtectedRoute>
              }
            />
            <Route
              path='/work/:taskId'
              element={
                <ProtectedRoute requireWork={true}>
                  <WorkPage />
                </ProtectedRoute>
              }
            />
            <Route
              path='/strands'
              element={
                <ProtectedRoute requireStrands={true}>
                  <StrandsPage />
                </ProtectedRoute>
              }
            />
            <Route
              path='/usage'
              element={
                <ProtectedRoute requireAdmin={true}>
                  <PluginUsagePage />
                </ProtectedRoute>
              }
            />
            <Route path='/evaluations' element={<EvaluationsPage />} />
            <Route
              path='/system'
              element={
                <ProtectedRoute requireAdmin={true}>
                  <SystemPage />
                </ProtectedRoute>
              }
            />
            <Route path='/artifacts' element={<ArtifactDemoPage />} />
            <Route path='/login' element={<LoginPage />} />
            <Route path='*' element={<NotFoundPage />} />
          </Routes>
        </ShellLayout>
      ) : (
        // Auth required - show routes without main layout constraining login
        <Routes>
          <Route path='/login' element={<LoginPage />} />
          <Route
            path='/*'
            element={
              <ProtectedRoute>
                <ShellLayout
                  sidebarOpen={sidebarOpen}
                  sidebarCompact={sidebarCompact}
                  onCloseSidebar={() => setSidebarOpen(false)}
                  showDemoBanner={isDemoMode && demoConfig.showBanner}
                  demoMessage={demoConfig.message}
                >
                  <Routes>
                    <Route path='/' element={<HomePage />} />
                    <Route path='/chat' element={<ChatPage />} />
                    <Route path='/c/:sessionId' element={<ChatPage />} />
                    <Route path='/personas' element={<PersonasPage />} />
                    <Route path='/gallery' element={<GalleryPage />} />
                    <Route path='/notes' element={<NotesPage />} />
                    <Route path='/calendar' element={<CalendarPage />} />
                    <Route path='/automations' element={<AutomationsPage />} />
                    <Route path='/channels' element={<ChannelsPage />} />
                    <Route
                      path='/work'
                      element={
                        <ProtectedRoute requireWork={true}>
                          <WorkPage />
                        </ProtectedRoute>
                      }
                    />
                    <Route
                      path='/work/:taskId'
                      element={
                        <ProtectedRoute requireWork={true}>
                          <WorkPage />
                        </ProtectedRoute>
                      }
                    />
                    <Route
                      path='/strands'
                      element={
                        <ProtectedRoute requireStrands={true}>
                          <StrandsPage />
                        </ProtectedRoute>
                      }
                    />
                    <Route path='/artifacts' element={<ArtifactDemoPage />} />
                    <Route
                      path='/usage'
                      element={
                        <ProtectedRoute requireAdmin={true}>
                          <PluginUsagePage />
                        </ProtectedRoute>
                      }
                    />
                    <Route path='/evaluations' element={<EvaluationsPage />} />
                    <Route
                      path='/system'
                      element={
                        <ProtectedRoute requireAdmin={true}>
                          <SystemPage />
                        </ProtectedRoute>
                      }
                    />
                    <Route
                      path='/users'
                      element={
                        <ProtectedRoute requireAdmin={true}>
                          <UserManagementPage onOpen={openUserManagement} />
                        </ProtectedRoute>
                      }
                    />
                    <Route path='*' element={<NotFoundPage />} />
                  </Routes>
                </ShellLayout>
              </ProtectedRoute>
            }
          />
        </Routes>
      )}

      {/* Modals */}
      {hasWorkspaceAccess && settingsOpen && (
        <Suspense fallback={null}>
          <SettingsModal
            isOpen={settingsOpen}
            initialTab={settingsTab}
            onClose={() => setSettingsOpen(false)}
          />
        </Suspense>
      )}

      {hasWorkspaceAccess && whatsNew.open && whatsNew.notes && (
        <React.Suspense fallback={null}>
          <WhatsNewModal notes={whatsNew.notes} onDismiss={whatsNew.dismiss} />
        </React.Suspense>
      )}

      {/* Artifact slide-out panel */}
      {hasWorkspaceAccess && artifactPanelOpen && (
        <Suspense fallback={null}>
          <ArtifactSlideOutPanel />
        </Suspense>
      )}

      <ConfirmDialogHost />
      <IdentityConfirmationHost />
      <LiveAnnouncerHost />

      <Toaster
        position={isRTL(i18n.language) ? 'top-left' : 'top-right'}
        toastOptions={{
          duration: 4000,
          className: 'animate-slide-up',
          style: {
            background: 'var(--toast-bg)',
            color: 'var(--toast-color)',
            border: '1px solid var(--toast-border)',
            borderRadius: '0.75rem',
            boxShadow:
              '0 10px 15px -3px rgba(0, 0, 0, 0.1), 0 4px 6px -2px rgba(0, 0, 0, 0.05)',
          },
          success: {
            iconTheme: {
              primary: 'rgb(var(--color-primary-600))',
              secondary: '#ffffff',
            },
          },
          error: {
            // Errors stay long enough to read and never inherit the user's
            // accent color. Their alert role is applied where they render.
            duration: 7000,
            iconTheme: {
              primary: '#ef4444',
              secondary: '#ffffff',
            },
          },
        }}
        containerStyle={{
          top: 80, // Position below header (header height + some margin)
          insetInlineEnd: 20,
        }}
      >
        {notification =>
          notification.type === 'custom' ? (
            <>{resolveValue(notification.message, notification)}</>
          ) : (
            <ToastBar
              // react-hot-toast stamps every toast as a polite status when it
              // is created, which per-type options cannot override. Errors
              // must interrupt, so their message is promoted to an alert.
              toast={
                notification.type === 'error'
                  ? {
                      ...notification,
                      ariaProps: { role: 'alert', 'aria-live': 'assertive' },
                    }
                  : notification
              }
            >
              {({ icon, message }) => (
                <>
                  {icon}
                  {message}
                  <Button
                    type='button'
                    variant='ghost'
                    tabIndex={0}
                    className='h-11 w-11 shrink-0 p-0'
                    aria-label={t('common.close')}
                    title={t('common.close')}
                    data-testid='toast-dismiss-button'
                    onClick={() => toast.dismiss(notification.id)}
                  >
                    <X className='h-4 w-4' aria-hidden='true' />
                  </Button>
                </>
              )}
            </ToastBar>
          )
        }
      </Toaster>

      {hasWorkspaceAccess && (
        <CommandPalette
          onOpenSettings={() => {
            setSettingsTab(undefined);
            setSettingsOpen(true);
          }}
          onOpenSettingsTab={tab => {
            setSettingsTab(tab);
            setSettingsOpen(true);
          }}
        />
      )}
    </>
  );
};

// Data routers support navigation blockers used by the Work file editor.
// Electron still uses hash-based URLs because file:// cannot serve history
// fallbacks.
const appRoutes = [
  {
    path: '*',
    element: <AppContent />,
    errorElement: <RouteErrorScreen />,
  },
];
const appRouter = isElectron
  ? createHashRouter(appRoutes)
  : createBrowserRouter(appRoutes);

const App: React.FC = () => (
  <ErrorBoundary>
    <RouterProvider router={appRouter} />
  </ErrorBoundary>
);

export default App;
