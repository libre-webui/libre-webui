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

import type { NextFunction, Request, Response } from 'express';
import {
  createCorsOriginPolicy,
  parseCorsOrigin,
} from '../utils/corsOriginPolicy.js';
import { SESSION_PROTOCOL_HEADER } from '../services/sessionCookieService.js';
import { credentialedOriginsForRequest } from '../utils/requestOrigin.js';

/**
 * A browser origin this server does not serve. It is the caller's mistake,
 * not the server's: the error handler answers it with 403.
 */
export class OriginNotAllowedError extends Error {
  readonly status = 403;
  constructor() {
    super('Not allowed by CORS');
    this.name = 'OriginNotAllowedError';
  }
}

export interface CorsOptions {
  /** Additional requests allowed to read without browser credentials. */
  isOriginAllowed: (origin: string | undefined, req: Request) => boolean;
  /** Exact HTTP(S) origins that can read with browser credentials. */
  credentialedOrigins?: (req: Request) => readonly string[];
  /** Error raised for a refused origin. Default: "Not allowed by CORS". */
  rejection?: (origin: string | undefined) => Error;
  methods?: string[];
  allowedHeaders?: string[];
  /** Response headers a cross-origin page may read. */
  exposedHeaders?: string[];
}

const appendVary = (res: Response, field: string) => {
  const current = res.getHeader('Vary');
  if (!current) {
    res.setHeader('Vary', field);
    return;
  }
  const existing = String(current)
    .split(',')
    .map(value => value.trim())
    .filter(Boolean);
  if (existing.includes('*')) return;
  if (!existing.some(value => value.toLowerCase() === field.toLowerCase())) {
    res.setHeader('Vary', [...existing, field].join(', '));
  }
};

export const createCorsMiddleware = (options: CorsOptions) => {
  const methods = (
    options.methods || ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE']
  ).join(',');
  const allowedHeaders = options.allowedHeaders?.join(',');
  const exposedHeaders = options.exposedHeaders?.join(',');
  const rejection = options.rejection || (() => new OriginNotAllowedError());

  return (req: Request, res: Response, next: NextFunction) => {
    const requestOrigin: unknown = req.headers.origin;
    // Never choose one value from a malformed multi-origin request or reflect
    // an unexpected runtime value as a response header.
    if (requestOrigin !== undefined && typeof requestOrigin !== 'string') {
      return next(rejection(undefined));
    }
    const origin =
      requestOrigin === undefined ? undefined : parseCorsOrigin(requestOrigin);
    if (requestOrigin !== undefined && !origin) {
      return next(rejection(requestOrigin));
    }
    // Both headers in a credentialed response come from one exact grant.
    // A broad read policy can never supply the value used for that grant.
    const trusted =
      origin &&
      !origin.opaque &&
      (origin.protocol === 'https:' || origin.protocol === 'http:')
        ? options
            .credentialedOrigins?.(req)
            .find(entry => entry === origin.value)
        : undefined;
    if (trusted !== undefined) {
      res.setHeader('Access-Control-Allow-Origin', trusted);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
    } else {
      if (!options.isOriginAllowed(requestOrigin, req)) {
        return next(rejection(requestOrigin));
      }
      if (origin) setReadOnlyOrigin(res, origin.opaque ? '*' : origin.value);
    }
    appendVary(res, 'Origin');

    if (req.method !== 'OPTIONS') {
      if (exposedHeaders && requestOrigin !== undefined) {
        res.setHeader('Access-Control-Expose-Headers', exposedHeaders);
      }
      return next();
    }

    res.setHeader('Access-Control-Allow-Methods', methods);
    if (allowedHeaders) {
      res.setHeader('Access-Control-Allow-Headers', allowedHeaders);
    } else {
      const requested = req.headers['access-control-request-headers'];
      if (requested) {
        res.setHeader('Access-Control-Allow-Headers', requested);
        appendVary(res, 'Access-Control-Request-Headers');
      }
    }
    res.statusCode = 204;
    res.setHeader('Content-Length', '0');
    res.end();
  };
};

/** An approved opaque request can only receive a credential-free response.
 * The browser rejects '*' with credentials, even if a later handler adds them.
 * Other requests still need their own grant and vary by Origin.
 */
function setReadOnlyOrigin(res: Response, origin: string): void {
  res.removeHeader('Access-Control-Allow-Credentials');
  res.setHeader('Access-Control-Allow-Origin', origin);
}

export interface ApplicationCorsOptions {
  /** Origins from CORS_ORIGIN, or the development defaults. */
  listedOrigins: readonly string[];
  /** Accept private-network origins (development and Docker LAN access). */
  allowNetworkOrigins: boolean;
}

/**
 * The application's CORS middleware.
 *
 * Two questions are kept apart. Whether an origin may read responses at all:
 * this server's own origin, a listed origin, "*", or a private-network
 * origin where those are accepted. And whether the browser may attach the
 * session cookie for it: only this server's own origin and origins named
 * exactly in CORS_ORIGIN or BASE_URL. "*" and network ranges never qualify,
 * so widening who can read never widens who can act as a signed-in user.
 */
export const createApplicationCors = ({
  listedOrigins,
  allowNetworkOrigins,
}: ApplicationCorsOptions) => {
  const isListedOrigin = createCorsOriginPolicy({
    allowedOrigins: listedOrigins,
    allowNetworkOrigins,
  });
  return createCorsMiddleware({
    isOriginAllowed: isListedOrigin,
    credentialedOrigins: credentialedOriginsForRequest,
    rejection: () => new OriginNotAllowedError(),
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Libre-Client'],
    // A page on another origin must be able to tell this server's own 401
    // from one a proxy in front of it produced.
    exposedHeaders: [SESSION_PROTOCOL_HEADER],
  });
};
