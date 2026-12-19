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
 * Tying a browser session to a key only that browser holds.
 *
 * The browser creates a P-256 signing key that cannot be exported and
 * registers the public half once. From then on the session cookie carries a
 * short-lived credential, and only a signature from that key renews it. A
 * copied cookie therefore stops working within minutes, wherever it is taken
 * to.
 *
 * Challenges are stateless: an HMAC over the session, the credential
 * generation, the purpose and the issue time. Nothing is stored, so any
 * replica can verify a challenge another one issued.
 */

import {
  createHmac,
  createPublicKey,
  timingSafeEqual,
  verify,
} from 'node:crypto';
import { JWT_SECRET } from './authService.js';

export type KeyChallengePurpose = 'bind' | 'rotate';

const CHALLENGE_KEY = createHmac('sha256', JWT_SECRET)
  .update('libre-webui:session-key-challenge:v1')
  .digest();

const CHALLENGE_LIFETIME_MS = 2 * 60_000;
const CLOCK_SKEW_TOLERANCE_MS = 60_000;
const COORDINATE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{86}$/;

/**
 * Validate a browser public key and return its canonical stored form, or
 * null. Only an uncompressed P-256 public key is accepted: no private part,
 * no other curve, no extra members.
 */
export const normalizeBindingKey = (value: unknown): string | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const jwk = value as Record<string, unknown>;
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || 'd' in jwk) return null;
  if (typeof jwk.x !== 'string' || typeof jwk.y !== 'string') return null;
  if (!COORDINATE_PATTERN.test(jwk.x) || !COORDINATE_PATTERN.test(jwk.y)) {
    return null;
  }
  const canonical = { crv: 'P-256', kty: 'EC', x: jwk.x, y: jwk.y };
  try {
    // Rejects a point that is not on the curve.
    createPublicKey({ key: canonical, format: 'jwk' });
  } catch {
    return null;
  }
  return JSON.stringify(canonical);
};

const sign = (body: string): string =>
  createHmac('sha256', CHALLENGE_KEY).update(body).digest('base64url');

/** A challenge for one session, one credential generation and one purpose. */
export const issueKeyChallenge = (
  sessionId: string,
  generation: number,
  purpose: KeyChallengePurpose,
  now = Date.now()
): string => {
  const body = Buffer.from(
    JSON.stringify({
      v: 1,
      p: purpose,
      sid: sessionId,
      gen: generation,
      iat: now,
    }),
    'utf8'
  ).toString('base64url');
  return `${body}.${sign(body)}`;
};

/** Whether `challenge` was issued here, recently, for exactly this use. */
export const verifyKeyChallenge = (
  challenge: unknown,
  expected: {
    sessionId: string;
    generation: number;
    purpose: KeyChallengePurpose;
  },
  now = Date.now()
): boolean => {
  if (typeof challenge !== 'string' || challenge.length > 1024) return false;
  const separator = challenge.indexOf('.');
  if (separator <= 0) return false;
  const body = challenge.slice(0, separator);
  const presented = Buffer.from(challenge.slice(separator + 1));
  const computed = Buffer.from(sign(body));
  if (
    presented.length !== computed.length ||
    !timingSafeEqual(presented, computed)
  ) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(body, 'base64url').toString('utf8')
    );
    if (!parsed || typeof parsed !== 'object') return false;
    const claims = parsed as Record<string, unknown>;
    return (
      claims.v === 1 &&
      claims.p === expected.purpose &&
      claims.sid === expected.sessionId &&
      claims.gen === expected.generation &&
      typeof claims.iat === 'number' &&
      claims.iat - now <= CLOCK_SKEW_TOLERANCE_MS &&
      now - claims.iat <= CHALLENGE_LIFETIME_MS
    );
  } catch {
    return false;
  }
};

/**
 * Whether `signature` is the stored key's ECDSA P-256 / SHA-256 signature
 * over the challenge text, in the fixed-width form browsers produce.
 */
export const verifyKeyProof = (
  bindingKey: string,
  challenge: string,
  signature: unknown
): boolean => {
  if (typeof signature !== 'string' || !SIGNATURE_PATTERN.test(signature)) {
    return false;
  }
  try {
    const key = createPublicKey({
      key: JSON.parse(bindingKey) as Record<string, unknown>,
      format: 'jwk',
    });
    return verify(
      'sha256',
      Buffer.from(challenge, 'utf8'),
      { key, dsaEncoding: 'ieee-p1363' },
      Buffer.from(signature, 'base64url')
    );
  } catch {
    return false;
  }
};
