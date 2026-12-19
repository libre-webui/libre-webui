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
 * The server refuses a sensitive action (creating an API key, changing a
 * second factor, managing accounts) until the person at the keyboard has
 * recently proved who they are. This module carries that refusal from the
 * HTTP client to the dialog that resolves it, and back.
 */

export type IdentityConfirmationMethod = 'password' | 'passkey' | 'provider';
export type IdentityProvider = 'github' | 'huggingface' | 'oidc';

/** The body of a 403 with the code IDENTITY_CONFIRMATION_REQUIRED. */
export interface IdentityConfirmationRequirement {
  methods: IdentityConfirmationMethod[];
  secondFactorRequired: boolean;
  provider: IdentityProvider | null;
  windowSeconds: number;
}

export const IDENTITY_CONFIRMATION_CODE = 'IDENTITY_CONFIRMATION_REQUIRED';

type Handler = (
  requirement: IdentityConfirmationRequirement
) => Promise<boolean>;

let handler: Handler | null = null;
let pending: Promise<boolean> | null = null;

/** Register the dialog that asks. Returns a function that removes it. */
export const setIdentityConfirmationHandler = (next: Handler): (() => void) => {
  handler = next;
  return () => {
    if (handler === next) handler = null;
  };
};

/**
 * Ask the person to confirm their identity. Resolves true once the server
 * has accepted the confirmation, false when they declined or nothing can
 * ask. Requests refused at the same moment share one dialog.
 */
export const confirmIdentity = (
  requirement: IdentityConfirmationRequirement
): Promise<boolean> => {
  if (!handler) return Promise.resolve(false);
  pending ??= handler(requirement)
    .catch(() => false)
    .finally(() => {
      pending = null;
    });
  return pending;
};

export const readIdentityConfirmationRequirement = (
  body: unknown
): IdentityConfirmationRequirement | null => {
  const payload = body as {
    code?: unknown;
    data?: Partial<IdentityConfirmationRequirement>;
  } | null;
  if (payload?.code !== IDENTITY_CONFIRMATION_CODE) return null;
  const methods = Array.isArray(payload.data?.methods)
    ? payload.data.methods.filter(
        (method): method is IdentityConfirmationMethod =>
          method === 'password' || method === 'passkey' || method === 'provider'
      )
    : [];
  const provider = payload.data?.provider;
  return {
    methods,
    secondFactorRequired: payload.data?.secondFactorRequired === true,
    provider:
      provider === 'github' || provider === 'huggingface' || provider === 'oidc'
        ? provider
        : null,
    windowSeconds:
      typeof payload.data?.windowSeconds === 'number'
        ? payload.data.windowSeconds
        : 0,
  };
};
