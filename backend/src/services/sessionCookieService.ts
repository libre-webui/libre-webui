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

import type { CookieOptions, NextFunction, Request, Response } from 'express';
import { isHttpsRequest } from '../utils/requestOrigin.js';

/**
 * The browser session cookie.
 *
 * The cookie is HttpOnly, so page script can never read the credential, and
 * SameSite=Strict, so the browser only attaches it to requests made by this
 * site. Over HTTPS it carries the `__Host-` prefix: the browser then refuses
 * any cookie of that name that is not Secure, host-only and path "/", which
 * stops another subdomain or a plain-HTTP page from planting one.
 */

const PLAIN_COOKIE_NAME = 'libre_session';
const HOST_COOKIE_NAME = '__Host-libre_session';

/** The request header a web client sends to ask for a cookie session. */
export const WEB_CLIENT_HEADER = 'x-libre-client';

/** True when the client is the web application and wants a cookie session. */
export const isWebClient = (req: Request): boolean => {
  const value = req.headers[WEB_CLIENT_HEADER];
  return (Array.isArray(value) ? value[0] : value)?.trim() === 'web';
};

/**
 * A response header present on every answer from this server. A client that
 * receives a 401 without it knows the 401 was not written by a server that
 * marks why it refused (a proxy, or an instance still being updated) and so
 * says nothing about whether the session is over.
 */
export const SESSION_PROTOCOL_HEADER = 'X-Libre-Auth';

export const announceSessionProtocol = (
  _req: Request,
  res: Response,
  next: NextFunction
): void => {
  res.setHeader(SESSION_PROTOCOL_HEADER, '1');
  next();
};

const cookieName = (req: Request): string =>
  isHttpsRequest(req) ? HOST_COOKIE_NAME : PLAIN_COOKIE_NAME;

const baseOptions = (req: Request): CookieOptions => ({
  httpOnly: true,
  secure: isHttpsRequest(req),
  sameSite: 'strict',
  path: '/',
});

const readCookie = (req: Request, name: string): string | undefined => {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const item of header.split(';')) {
    const separator = item.indexOf('=');
    if (separator < 0) continue;
    if (item.slice(0, separator).trim() !== name) continue;
    const rawValue = item.slice(separator + 1).trim();
    try {
      return decodeURIComponent(rawValue) || undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
};

/**
 * The session credential the browser sent, if any. Over HTTPS only the
 * `__Host-` cookie is read: the unprefixed name could have been set by
 * another host of the same site and must not be believed.
 */
export const readSessionCookie = (req: Request): string | undefined =>
  readCookie(req, cookieName(req));

/**
 * Set the session cookie. It lasts until the session's absolute deadline even
 * when the credential inside is short-lived, because the browser must still
 * present an expired credential to renew it.
 */
export const setSessionCookie = (
  req: Request,
  res: Response,
  token: string,
  sessionExpiresAt: number
): void => {
  res.cookie(cookieName(req), token, {
    ...baseOptions(req),
    expires: new Date(sessionExpiresAt),
  });
};

/** Remove the session cookie under both of its names. */
export const clearSessionCookie = (req: Request, res: Response): void => {
  res.clearCookie(PLAIN_COOKIE_NAME, {
    httpOnly: true,
    secure: false,
    sameSite: 'strict',
    path: '/',
  });
  if (isHttpsRequest(req)) {
    res.clearCookie(HOST_COOKIE_NAME, baseOptions(req));
  }
};
