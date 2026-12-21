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

/**
 * How this browser holds its session.
 *
 * The web application keeps no credential that script can read. The session
 * lives in an HttpOnly cookie the browser attaches by itself; this module
 * only remembers facts about it (when its credential must be renewed, whether
 * it is tied to a key held here) and asks the server whenever it needs to
 * know more.
 *
 * A token in page storage remains in two cases. A browser that signed in
 * before the cookie existed holds one; it is traded for a cookie session at
 * the first opportunity and deleted. And an interface that is not served
 * from the API's own origin (the desktop shell on file://, a separately
 * hosted frontend) cannot hold this server's cookie and keeps using a token.
 *
 * Nothing here imports React or the stores, so it can be tested in Node.
 */

export type SessionBindingMode = 'required' | 'preferred' | 'off';

export interface SessionDescription {
  transport: 'cookie' | 'bearer';
  expiresAt: string;
  idleTimeoutSeconds: number | null;
  credentialExpiresAt: string | null;
  bound: boolean;
  binding: SessionBindingMode;
}

/** What a sign-in response may carry. */
export interface SignInCredentials {
  /** Present when the server answered with a token instead of a cookie. */
  token?: string | null;
  /** Present when the server set the session cookie. */
  session?: SessionDescription | null;
}

export type SessionMessage =
  | { type: 'signed-in'; transport?: 'cookie' | 'bearer' }
  | {
      type: 'signed-out';
      /** The person signed out on purpose, as opposed to the session ending. */
      deliberate?: boolean;
    }
  | { type: 'adopted' }
  | { type: 'renewed'; credentialExpiresAt: string | null };

/** What to do with a request the server answered with 401. */
export type Recovery =
  /** Send the request again now. */
  | 'retry'
  /** The session is over; it has been forgotten locally. */
  | 'signed-out'
  /** The 401 is the answer to this request; hand it to the caller. */
  | 'give-up';

export type RenewalOutcome = 'renewed' | 'ended' | 'unavailable';

export interface UnauthorizedResponse {
  /** The `code` member of the response body, if any. */
  code: string | undefined;
  /** Whether the response carried this server's mark. */
  marked: boolean;
  /** Whether the refused request was sent with a token from page storage. */
  sentWithToken: boolean;
  /** How many times the request has been sent again already. */
  attempt: number;
}

export const LEGACY_TOKEN_KEY = 'auth-token';
/** The response header a current server puts on everything it sends. */
export const SERVER_MARK_HEADER = 'x-libre-auth';
const PERSISTED_STORE_KEY = 'auth-store';
const CHANNEL_NAME = 'libre-webui-session';
const KEY_DATABASE = 'libre-webui-session';
const KEY_STORE = 'keys';
const KEY_ID = 'binding';
const RENEW_LOCK = 'libre-webui-session-renew';
const BIND_LOCK = 'libre-webui-session-bind';
const ADOPT_LOCK = 'libre-webui-session-adopt';
/** Renew this long before the credential runs out. */
const RENEW_MARGIN_MS = 5 * 60_000;
/** Pauses before sending again a request an unmarked 401 answered. */
const UNMARKED_RETRY_DELAYS_MS = [300, 1_000, 2_500];

const SESSION_OVER_CODES = new Set([
  'AUTH_REQUIRED',
  'SESSION_ENDED',
  'BEARER_DISABLED',
  'KEY_PROOF_INVALID',
]);
const RENEWABLE_CODES = new Set(['CREDENTIAL_EXPIRED', 'CREDENTIAL_STALE']);

export interface SessionEnvironment {
  apiBaseUrl: string;
  /** Whether this page is served from the API's own origin. */
  cookieCapable: boolean;
  fetch: typeof fetch;
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  now: () => number;
  /** Wait between attempts; replaceable in tests. */
  sleep?: (milliseconds: number) => Promise<void>;
}

export interface SessionKeyHolder {
  load(): Promise<CryptoKeyPair | null>;
  save(pair: CryptoKeyPair): Promise<void>;
  clear(): Promise<void>;
}

/**
 * The browser keeps this server's cookie for a page only when the page and
 * the API share one origin. Everything else stays on a token.
 */
export const resolveCookieCapability = (
  page: { protocol: string; origin: string },
  apiBaseUrl: string
): boolean => {
  if (page.protocol !== 'http:' && page.protocol !== 'https:') return false;
  try {
    return new URL(apiBaseUrl, page.origin).origin === page.origin;
  } catch {
    return false;
  }
};

const base64Url = (bytes: ArrayBuffer): string => {
  let binary = '';
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
};

const openKeyDatabase = (): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    const request = indexedDB.open(KEY_DATABASE, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(KEY_STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

const withKeyStore = async <T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> => {
  const database = await openKeyDatabase();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(KEY_STORE, mode);
      const request = run(transaction.objectStore(KEY_STORE));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    database.close();
  }
};

/**
 * The browser key lives in IndexedDB as a CryptoKey that cannot be exported:
 * script can ask the browser to sign with it, but can never read it out.
 */
const browserKeyHolder: SessionKeyHolder = {
  load: async () =>
    ((await withKeyStore('readonly', store => store.get(KEY_ID))) as
      CryptoKeyPair | undefined) ?? null,
  save: async pair => {
    await withKeyStore('readwrite', store => store.put(pair, KEY_ID));
  },
  clear: async () => {
    await withKeyStore('readwrite', store => store.delete(KEY_ID));
  },
};

const canHoldKeys = (): boolean =>
  typeof indexedDB !== 'undefined' &&
  typeof crypto !== 'undefined' &&
  typeof crypto.subtle !== 'undefined';

/** Run `task` while no other tab runs one under the same name. */
const exclusively = async <T>(
  name: string,
  task: () => Promise<T>
): Promise<T> => {
  const locks =
    typeof navigator !== 'undefined'
      ? (navigator as Navigator & { locks?: LockManager }).locks
      : undefined;
  if (!locks) return task();
  return locks.request(name, task) as Promise<T>;
};

/** In Node (tests) a pending timer or channel must not hold the process. */
const inBackground = <T>(handle: T): T => {
  (handle as { unref?: () => void }).unref?.();
  return handle;
};

const headersOf = (
  headers: HeadersInit | undefined
): Record<string, string> => {
  if (!headers) return {};
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    return Object.fromEntries(headers.entries());
  }
  if (Array.isArray(headers)) return Object.fromEntries(headers);
  return { ...(headers as Record<string, string>) };
};

const codeOf = async (response: Response): Promise<string | undefined> => {
  try {
    const body = (await response.clone().json()) as { code?: unknown } | null;
    return typeof body?.code === 'string' ? body.code : undefined;
  } catch {
    return undefined;
  }
};

interface SessionBody {
  code?: string;
  data?: {
    challenge?: string;
    session?: SessionDescription;
  };
}

const bodyOf = async (response: Response): Promise<SessionBody | null> =>
  (await response.json().catch(() => null)) as SessionBody | null;

export class SessionTransport {
  private bearerToken: string | null = null;
  private description: SessionDescription | null = null;
  private signedIn = false;
  private epoch = 0;
  private channel: BroadcastChannel | null = null;
  private renewal: Promise<RenewalOutcome> | null = null;
  private renewTimer: ReturnType<typeof setTimeout> | null = null;
  private adoptTimer: ReturnType<typeof setTimeout> | null = null;
  private adoptAttempts = 0;
  private listeners = new Set<(message: SessionMessage) => void>();
  private endedListeners = new Set<() => void>();
  private readonly keys: SessionKeyHolder | null;
  /** Whether the token in memory is also the one in page storage. */
  private tokenPersisted = false;
  private waitingForStoredToken = false;

  constructor(
    private readonly environment: SessionEnvironment,
    keys?: SessionKeyHolder | null
  ) {
    this.keys =
      keys !== undefined ? keys : canHoldKeys() ? browserKeyHolder : null;
    this.bearerToken = this.storedToken();
    this.tokenPersisted = this.bearerToken !== null;
    this.signedIn = this.bearerToken !== null;
    this.scrubPersistedToken();
  }

  private storedToken(): string | null {
    try {
      return this.environment.storage?.getItem(LEGACY_TOKEN_KEY) || null;
    } catch {
      return null;
    }
  }

  /**
   * Earlier releases also kept a copy of the token inside the persisted auth
   * store. Remove it: the store no longer needs one.
   */
  private scrubPersistedToken(): void {
    const storage = this.environment.storage;
    if (!storage) return;
    try {
      const raw = storage.getItem(PERSISTED_STORE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as { state?: Record<string, unknown> };
      if (parsed.state && 'token' in parsed.state) {
        delete parsed.state.token;
        storage.setItem(PERSISTED_STORE_KEY, JSON.stringify(parsed));
      }
    } catch {
      // An unreadable store is rewritten by the store itself.
    }
  }

  /** Whether this page can hold the session cookie at all. */
  isCookieCapable(): boolean {
    return this.environment.cookieCapable;
  }

  /** Whether a token from page storage is still in use. */
  holdsToken(): boolean {
    return this.bearerToken !== null;
  }

  isSignedIn(): boolean {
    return this.signedIn;
  }

  /** Changes whenever the signed-in session changes; never a credential. */
  sessionEpoch(): number {
    return this.epoch;
  }

  session(): SessionDescription | null {
    return this.description;
  }

  /**
   * Headers that authenticate a request. With a cookie session there is
   * nothing to add except the marker that asks sign-in routes for a cookie.
   */
  requestHeaders(): Record<string, string> {
    if (this.bearerToken) {
      return { Authorization: `Bearer ${this.bearerToken}` };
    }
    return this.environment.cookieCapable ? { 'X-Libre-Client': 'web' } : {};
  }

  /** Record the outcome of a sign-in. */
  acceptSignIn(credentials: SignInCredentials): void {
    this.epoch += 1;
    this.signedIn = true;
    if (credentials.token) {
      // An interface on another origin, the desktop shell, or an instance
      // that has not been updated yet.
      this.setToken(credentials.token);
      this.setDescription(null);
      if (this.environment.cookieCapable) this.scheduleAdoption(0);
    } else {
      this.setToken(null);
      this.setDescription(credentials.session ?? null);
    }
    this.announce({
      type: 'signed-in',
      transport: credentials.token ? 'bearer' : 'cookie',
    });
  }

  /** Record what the server says about the current session. */
  noteSession(description: SessionDescription | null): void {
    this.signedIn = true;
    this.setDescription(description);
  }

  /**
   * Forget the session locally. The server is told by the sign-out request.
   * `deliberate` tells other tabs the person chose to sign out.
   */
  clear(deliberate = false): void {
    const changed = this.signedIn || this.bearerToken !== null;
    this.epoch += 1;
    this.signedIn = false;
    this.setToken(null);
    this.setDescription(null);
    if (this.adoptTimer) clearTimeout(this.adoptTimer);
    this.adoptTimer = null;
    this.adoptAttempts = 0;
    if (!changed) return;
    // Only the tab that ends the session drops the key and says so: a tab
    // that merely heard about it could otherwise delete the key of a
    // sign-in that happened in between.
    void this.keys?.clear().catch(() => undefined);
    this.announce({ type: 'signed-out', deliberate });
  }

  /** Another tab ended the session: follow it without saying so again. */
  private followSignOut(): void {
    this.waitingForStoredToken = false;
    this.epoch += 1;
    this.signedIn = false;
    this.bearerToken = null;
    this.tokenPersisted = false;
    this.setDescription(null);
    if (this.adoptTimer) clearTimeout(this.adoptTimer);
    this.adoptTimer = null;
    this.adoptAttempts = 0;
  }

  /** Listen for session changes made in other tabs. */
  subscribe(listener: (message: SessionMessage) => void): () => void {
    this.listeners.add(listener);
    this.openChannel();
    return () => this.listeners.delete(listener);
  }

  /** Listen for the server ending this tab's session. */
  onEnded(listener: () => void): () => void {
    this.endedListeners.add(listener);
    return () => this.endedListeners.delete(listener);
  }

  private end(): void {
    this.clear();
    for (const listener of [...this.endedListeners]) listener();
  }

  private openChannel(): void {
    if (this.channel || typeof BroadcastChannel === 'undefined') return;
    this.channel = inBackground(new BroadcastChannel(CHANNEL_NAME));
    this.channel.onmessage = event => {
      const message = event.data as SessionMessage | undefined;
      if (!message || typeof message.type !== 'string') return;
      if (message.type === 'signed-out') this.followSignOut();
      if (message.type === 'signed-in' || message.type === 'adopted') {
        // Firefox can deliver a sign-in before the matching storage event.
        // Never announce the token itself or probe the old server without it.
        if (message.type === 'signed-in') this.epoch += 1;
        this.bearerToken =
          message.type === 'adopted' || message.transport === 'cookie'
            ? null
            : this.storedToken();
        this.tokenPersisted = this.bearerToken !== null;
        this.waitingForStoredToken =
          message.type === 'signed-in' &&
          message.transport === 'bearer' &&
          !this.tokenPersisted;
        if (this.waitingForStoredToken) return;
      }
      if (message.type === 'renewed' && this.description) {
        this.setDescription({
          ...this.description,
          bound: true,
          credentialExpiresAt: message.credentialExpiresAt,
        });
      }
      for (const listener of [...this.listeners]) listener(message);
    };
  }

  /** Complete a peer sign-in only when its credential is actually readable. */
  storedTokenChanged(): void {
    if (!this.waitingForStoredToken) return;
    const token = this.storedToken();
    if (!token) return;
    this.waitingForStoredToken = false;
    this.bearerToken = token;
    this.tokenPersisted = true;
    for (const listener of [...this.listeners]) {
      listener({ type: 'signed-in', transport: 'bearer' });
    }
  }

  private announce(message: SessionMessage): void {
    this.openChannel();
    try {
      this.channel?.postMessage(message);
    } catch {
      // Other tabs learn the state from their next request.
    }
  }

  private setToken(token: string | null): void {
    this.waitingForStoredToken = false;
    this.bearerToken = token;
    this.tokenPersisted = false;
    const storage = this.environment.storage;
    if (!storage) return;
    try {
      if (token) {
        storage.setItem(LEGACY_TOKEN_KEY, token);
        this.tokenPersisted = true;
      } else {
        storage.removeItem(LEGACY_TOKEN_KEY);
      }
    } catch {
      // Storage can be unavailable (private mode); the token stays in memory.
    }
  }

  private setDescription(description: SessionDescription | null): void {
    this.description = description;
    if (this.renewTimer) clearTimeout(this.renewTimer);
    this.renewTimer = null;
    const due = this.renewalDueIn();
    if (due === null) return;
    // Renew ahead of time, but only while someone is looking: a tab left
    // open in the background must not keep an idle session alive.
    this.renewTimer = inBackground(
      setTimeout(
        () => {
          this.renewTimer = null;
          if (typeof document === 'undefined' || !document.hidden) {
            void this.renew();
          }
        },
        Math.min(Math.max(due, 1_000), 2_000_000_000)
      )
    );
  }

  /** Milliseconds until the credential should be renewed, or null if never. */
  private renewalDueIn(): number | null {
    const expiresAt = this.description?.credentialExpiresAt;
    if (!this.description?.bound || !expiresAt) return null;
    const expires = Date.parse(expiresAt);
    if (Number.isNaN(expires)) return null;
    return expires - RENEW_MARGIN_MS - this.environment.now();
  }

  private send(path: string, init: RequestInit = {}): Promise<Response> {
    return this.environment.fetch(`${this.environment.apiBaseUrl}${path}`, {
      ...init,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: {
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...this.requestHeaders(),
        ...headersOf(init.headers),
      },
    });
  }

  private pause(milliseconds: number): Promise<void> {
    return (
      this.environment.sleep?.(milliseconds) ??
      new Promise(resolve => setTimeout(resolve, milliseconds))
    );
  }

  /**
   * Trade a token held in page storage for a cookie session. The token stays
   * in place until the server confirms the trade, so a failure never signs
   * anyone out; an instance that cannot do the trade yet is asked again
   * later.
   */
  async adopt(): Promise<'adopted' | 'pending' | 'ended' | 'none'> {
    if (!this.bearerToken || !this.environment.cookieCapable) return 'none';
    return exclusively(ADOPT_LOCK, async () => {
      const stored = this.storedToken();
      if (stored === null && this.tokenPersisted) {
        // Another tab finished the trade while this one waited.
        this.bearerToken = null;
        this.tokenPersisted = false;
        return 'adopted' as const;
      }
      const token = stored ?? this.bearerToken;
      if (!token) return 'none' as const;
      let response: Response;
      try {
        response = await this.environment.fetch(
          `${this.environment.apiBaseUrl}/auth/session/adopt`,
          {
            method: 'POST',
            credentials: 'same-origin',
            cache: 'no-store',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
              'X-Libre-Client': 'web',
            },
            body: '{}',
          }
        );
      } catch {
        this.scheduleAdoption();
        return 'pending' as const;
      }
      const body = await bodyOf(response);
      if (response.ok && body?.data?.session) {
        this.setToken(null);
        this.setDescription(body.data.session);
        this.signedIn = true;
        this.adoptAttempts = 0;
        this.announce({ type: 'adopted' });
        return 'adopted' as const;
      }
      if (
        response.status === 401 &&
        body?.code !== undefined &&
        SESSION_OVER_CODES.has(body.code)
      ) {
        // The first exchange can set the cookie, then lose its response
        // body during replacement. Its bearer has already been retired.
        // Confirm the cookie independently before ending the session.
        const cookie = await this.checkCookieSession();
        if (cookie === 'unavailable') {
          this.scheduleAdoption();
          return 'pending' as const;
        }
        if (cookie === 'active') {
          this.adoptAttempts = 0;
          this.announce({ type: 'adopted' });
          return 'adopted' as const;
        }
        this.end();
        return 'ended' as const;
      }
      // Anything else (an instance not updated yet, a proxy error) is not a
      // verdict on the session. Keep the token and ask again later.
      this.scheduleAdoption();
      return 'pending' as const;
    });
  }

  private scheduleAdoption(delay?: number): void {
    if (this.adoptTimer) clearTimeout(this.adoptTimer);
    const wait =
      delay ??
      Math.min(30_000 * 2 ** Math.min(this.adoptAttempts, 5), 15 * 60_000);
    this.adoptAttempts += 1;
    this.adoptTimer = inBackground(
      setTimeout(() => {
        this.adoptTimer = null;
        void this.adopt().then(outcome => {
          if (outcome === 'adopted') void this.bind();
        });
      }, wait)
    );
  }

  /**
   * Tie the cookie session to a key held by this browser, if it is not tied
   * to one yet. Safe to call at any time and from several tabs at once.
   */
  async bind(): Promise<boolean> {
    const keys = this.keys;
    if (!keys || this.bearerToken) return false;
    const wanted = (): boolean =>
      this.description?.transport === 'cookie' &&
      !this.description.bound &&
      this.description.binding !== 'off';
    if (!wanted()) return false;
    return exclusively(BIND_LOCK, async () => {
      try {
        // Another tab may have bound the session while this one waited.
        await this.refresh();
        if (!wanted()) return this.description?.bound === true;
        const first = await this.send('/auth/session/bind', {
          method: 'POST',
          body: '{}',
        });
        const challenge = (await bodyOf(first))?.data?.challenge;
        if (!first.ok || !challenge) return false;
        const pair = (await crypto.subtle.generateKey(
          { name: 'ECDSA', namedCurve: 'P-256' },
          false,
          ['sign', 'verify']
        )) as CryptoKeyPair;
        const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
        // Stored before it is registered: a key the server knows but this
        // browser lost would end the session at the first renewal.
        await keys.save(pair);
        const second = await this.send('/auth/session/bind', {
          method: 'POST',
          body: JSON.stringify({
            publicKey: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y },
            challenge,
            signature: await this.sign(pair, challenge),
          }),
        });
        const session = (await bodyOf(second))?.data?.session;
        if (!second.ok || !session) {
          await keys.clear().catch(() => undefined);
          return false;
        }
        this.setDescription(session);
        this.announce({
          type: 'renewed',
          credentialExpiresAt: session.credentialExpiresAt,
        });
        return true;
      } catch {
        return false;
      }
    });
  }

  private async sign(pair: CryptoKeyPair, challenge: string): Promise<string> {
    return base64Url(
      await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        pair.privateKey,
        new TextEncoder().encode(challenge)
      )
    );
  }

  /** Ask the server for the session's current state. */
  async refresh(): Promise<SessionDescription | null> {
    try {
      const response = await this.send('/auth/session');
      if (!response.ok) return null;
      const description = (await bodyOf(response))?.data?.session ?? null;
      if (description) this.setDescription(description);
      return description;
    } catch {
      return null;
    }
  }

  /**
   * Whether the cookie alone carries a live session: another tab may have
   * traded the token for it. The token is left out of this one request only.
   */
  private async checkCookieSession(): Promise<
    'active' | 'absent' | 'unavailable'
  > {
    try {
      const response = await this.environment.fetch(
        `${this.environment.apiBaseUrl}/auth/session`,
        {
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { 'X-Libre-Client': 'web' },
        }
      );
      // A legacy server has no cookie endpoint. A temporary outage, or a
      // truncated success response, cannot tell us whether the cookie works.
      if (
        response.status === 401 ||
        (response.status === 404 && !response.headers.has(SERVER_MARK_HEADER))
      ) {
        return 'absent';
      }
      if (!response.ok) return 'unavailable';
      const description = (await bodyOf(response))?.data?.session;
      if (description?.transport !== 'cookie') return 'unavailable';
      this.setToken(null);
      this.setDescription(description);
      this.signedIn = true;
      return 'active';
    } catch {
      return 'unavailable';
    }
  }

  /** Renew the credential if it is close to running out. */
  async ensureFresh(): Promise<void> {
    const due = this.renewalDueIn();
    if (due !== null && due <= 0) await this.renew();
  }

  /**
   * Renew the cookie credential with the browser key. Tabs take turns, and a
   * tab that waited checks whether another one already did the work.
   */
  renew(force = false): Promise<RenewalOutcome> {
    this.renewal ??= exclusively<RenewalOutcome>(RENEW_LOCK, async () => {
      try {
        if (!force) {
          const due = this.renewalDueIn();
          if (due !== null && due > 0) return 'renewed';
        }
        const first = await this.send('/auth/session/rotate', {
          method: 'POST',
          body: '{}',
        });
        const opening = await bodyOf(first);
        if (!first.ok) return this.renewalFailure(first, opening);
        if (opening?.data?.session) {
          // Not tied to a key: there is nothing to renew.
          this.setDescription(opening.data.session);
          return 'renewed';
        }
        const challenge = opening?.data?.challenge;
        if (!challenge) return 'unavailable';
        // Without the key this browser can never renew the session again.
        // Failing to read the key store is another matter: try again later.
        const pair = this.keys ? await this.keys.load() : null;
        if (!pair) return 'ended';
        const second = await this.send('/auth/session/rotate', {
          method: 'POST',
          body: JSON.stringify({
            challenge,
            signature: await this.sign(pair, challenge),
          }),
        });
        const closing = await bodyOf(second);
        if (!second.ok) return this.renewalFailure(second, closing);
        if (!closing?.data?.session) return 'unavailable';
        this.setDescription(closing.data.session);
        this.announce({
          type: 'renewed',
          credentialExpiresAt: closing.data.session.credentialExpiresAt,
        });
        return 'renewed';
      } catch {
        return 'unavailable';
      }
    }).finally(() => {
      this.renewal = null;
    });
    return this.renewal;
  }

  private renewalFailure(
    response: Response,
    body: SessionBody | null
  ): RenewalOutcome {
    return response.status === 401 &&
      body?.code !== undefined &&
      SESSION_OVER_CODES.has(body.code)
      ? 'ended'
      : 'unavailable';
  }

  /**
   * Decide what a 401 means.
   *
   * Only a 401 this server marked as the end of the session signs anyone
   * out. An expired or replaced credential is renewed and the request sent
   * again. A marked 401 with any other meaning (a wrong password, say) is
   * the answer to that request. A 401 without this server's mark was written
   * by something else, such as an instance still being updated, and says
   * nothing about the session: the request is tried again a few times and
   * then handed back, with the session left alone.
   */
  async recover(failure: UnauthorizedResponse): Promise<Recovery> {
    const { code, marked, sentWithToken, attempt } = failure;

    // Only a server that read a session cookie answers with these, so they
    // are handled even before this tab knows whether it is signed in: a
    // browser reopened after a while holds an expired credential and the key
    // to renew it.
    if (code !== undefined && RENEWABLE_CODES.has(code)) {
      if (attempt >= 2) return 'give-up';
      const outcome = await this.renew(true);
      if (outcome === 'renewed') return 'retry';
      if (outcome === 'unavailable') return 'give-up';
      this.end();
      return 'signed-out';
    }

    // A request made while signed out (the sign-in form) has no session to
    // recover.
    if (!this.signedIn && !sentWithToken) return 'give-up';

    if (code !== undefined && SESSION_OVER_CODES.has(code)) {
      if (sentWithToken) return this.recoverRefusedToken();
      this.end();
      return 'signed-out';
    }

    if (marked) return 'give-up';

    if (attempt < UNMARKED_RETRY_DELAYS_MS.length) {
      await this.pause(UNMARKED_RETRY_DELAYS_MS[attempt]);
      return 'retry';
    }
    if (!sentWithToken) return 'give-up';
    // A token only ever meets servers that may not mark their answers, so
    // for it a persistent 401 is the verdict, unless the cookie took over.
    return this.recoverRefusedToken();
  }

  private async recoverRefusedToken(): Promise<Recovery> {
    if (this.environment.cookieCapable) {
      const cookie = await this.checkCookieSession();
      if (cookie === 'active') return 'retry';
      if (cookie === 'unavailable') return 'give-up';
    }
    this.end();
    return 'signed-out';
  }

  /**
   * `fetch` for the API: adds the session, renews a credential that is about
   * to run out, and recovers from a 401 as `recover` describes. The body
   * must be one that can be sent again (a string, FormData or a Blob).
   */
  async authorizedFetch(
    input: string | URL,
    init: RequestInit = {}
  ): Promise<Response> {
    await this.ensureFresh();
    for (let attempt = 0; ; attempt += 1) {
      const sentWithToken = this.bearerToken !== null;
      const response = await this.environment.fetch(input, {
        credentials: 'same-origin',
        ...init,
        headers: { ...headersOf(init.headers), ...this.requestHeaders() },
      });
      if (response.status !== 401) return response;
      const recovery = await this.recover({
        code: await codeOf(response),
        marked: response.headers.has(SERVER_MARK_HEADER),
        sentWithToken,
        attempt,
      });
      if (recovery !== 'retry') return response;
    }
  }
}
