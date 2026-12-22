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

import type { Request } from 'express';

/**
 * Which browser origins may act with a signed-in user's cookie.
 *
 * A cookie is sent by the browser on its own, so a request that carries one
 * proves nothing about which page made it. The rule here is exact: the
 * request must come from the origin it was addressed to, or from an origin
 * the operator listed by name. Wildcards, private-network ranges and the
 * opaque `null` origin never qualify.
 */

const DEVELOPMENT_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
] as const;

const serializedOrigin = (value: string): string | null => {
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
};

/** Origins the operator named exactly in CORS_ORIGIN or BASE_URL. */
export const namedTrustedOrigins = (
  env: NodeJS.ProcessEnv = process.env
): ReadonlySet<string> => {
  const origins = new Set<string>();
  const configured = env.CORS_ORIGIN?.split(',') ?? [];
  for (const entry of configured) {
    const origin = serializedOrigin(entry);
    // Only an entry that is itself a plain origin counts; "*" and "null" are
    // not origins and can never be trusted with a cookie.
    if (origin && origin === entry.trim()) origins.add(origin);
  }
  const baseOrigin = env.BASE_URL ? serializedOrigin(env.BASE_URL) : null;
  if (baseOrigin) origins.add(baseOrigin);
  if (configured.length === 0 && env.NODE_ENV !== 'production') {
    for (const origin of DEVELOPMENT_ORIGINS) origins.add(origin);
  }
  return origins;
};

let cachedTrustedOrigins: ReadonlySet<string> | undefined;

const trustedOrigins = (): ReadonlySet<string> => {
  cachedTrustedOrigins ??= namedTrustedOrigins();
  return cachedTrustedOrigins;
};

/** Test hook: re-read the environment on the next check. */
export const resetTrustedOriginsForTests = (): void => {
  cachedTrustedOrigins = undefined;
};

const firstHeaderValue = (value: string | string[] | undefined): string =>
  (Array.isArray(value) ? value[0] : value)?.split(',')[0]?.trim() ?? '';

/**
 * Whether the browser reached this server over HTTPS. A TLS proxy that is not
 * configured as trusted still announces the scheme; believing that claim can
 * only make a cookie stricter, never weaker.
 */
export const isHttpsRequest = (req: Request): boolean =>
  req.secure ||
  req.protocol === 'https' ||
  firstHeaderValue(req.headers['x-forwarded-proto']).toLowerCase() === 'https';

/**
 * The host names this request was addressed to: the Host header, and the
 * forwarded host when the operator configured Express to trust the proxy.
 */
const addressedHosts = (req: Request): string[] => {
  const hosts = [firstHeaderValue(req.headers.host)];
  try {
    // Express derives this from X-Forwarded-Host only under `trust proxy`.
    if (typeof req.host === 'string') hosts.push(req.host);
  } catch {
    // A malformed forwarded host is simply not a host we were addressed by.
  }
  return hosts.map(host => host.trim().toLowerCase()).filter(Boolean);
};

/** Build the server's own origins independently of the browser's Origin. */
const ownOrigins = (req: Request): string[] => {
  // An HTTPS page can reach us through a TLS proxy over HTTP. Once HTTPS
  // is known, never grant the plain-HTTP page of the same host access.
  const schemes = isHttpsRequest(req) ? ['https'] : ['https', 'http'];
  const origins: string[] = [];
  for (const host of new Set(addressedHosts(req))) {
    for (const scheme of schemes) {
      const candidate = `${scheme}://${host}`;
      // Discard malformed hosts instead of normalizing them into trusted ones.
      if (serializedOrigin(candidate) === candidate) origins.push(candidate);
    }
  }
  return origins;
};

export const isOwnOrigin = (req: Request, origin: string): boolean =>
  ownOrigins(req).includes(origin);

/** The exact HTTP(S) origins eligible for credentialed CORS responses. */
export const credentialedOriginsForRequest = (
  req: Request
): readonly string[] => [...trustedOrigins(), ...ownOrigins(req)];

/** Whether `origin` may send and receive cookie credentials. */
export const isCredentialedOrigin = (req: Request, origin: unknown): boolean =>
  typeof origin === 'string' &&
  origin !== 'null' &&
  (trustedOrigins().has(origin) || isOwnOrigin(req, origin));

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Decide whether a request that presents the session cookie may use it.
 *
 * - With an Origin header, that origin must be trusted, whatever the method.
 * - Without one, a browser's Sec-Fetch-Site must say the request came from
 *   this origin, or from the user directly (address bar, bookmark) for a
 *   read.
 * - With neither header, only a read is accepted: a state-changing request
 *   must always say where it came from.
 */
export const mayUseSessionCookie = (req: Request): boolean => {
  const origin = req.headers.origin;
  if (origin !== undefined) return isCredentialedOrigin(req, origin);
  const safe = SAFE_METHODS.has(req.method.toUpperCase());
  const site = firstHeaderValue(req.headers['sec-fetch-site']).toLowerCase();
  if (site) return site === 'same-origin' || (site === 'none' && safe);
  return safe;
};
