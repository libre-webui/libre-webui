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

/** What the desktop app's preload offers the page, as far as this file uses it. */
interface DesktopBridge {
  openWindow?: (address: string) => void;
}

interface NewTabEnvironment {
  location: { protocol: string };
  open: (url: string, target: string, features: string) => unknown;
  electronAPI?: DesktopBridge;
}

const here = (): NewTabEnvironment => window as unknown as NewTabEnvironment;

/**
 * Whether a route opened beside the current view lands in a second window
 * rather than a tab: the desktop app has no tabs, and one that offers the
 * call opens a window. The action is labelled to match.
 */
export const opensInNewWindow = (
  environment: Pick<NewTabEnvironment, 'electronAPI'> = here()
): boolean => typeof environment.electronAPI?.openWindow === 'function';

/**
 * Opens one of the interface's own routes beside the current view: a new tab
 * in a browser, a second window in the desktop app.
 */
export const openRouteInNewTab = (
  route: string,
  environment: NewTabEnvironment = here()
): void => {
  // The desktop app's bundled copy runs from file:// with hash routing.
  const address =
    environment.location.protocol === 'file:' ? `#${route}` : route;
  // The desktop app gives no page a window through window.open, so the page
  // asks it for one. A desktop app from before that call existed falls
  // through to the browser's way.
  if (opensInNewWindow(environment)) {
    environment.electronAPI?.openWindow?.(address);
    return;
  }
  environment.open(address, '_blank', 'noopener,noreferrer');
};
