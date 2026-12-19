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
 * Validation for an avatar a client submits.
 *
 * An avatar is shown to everyone who sees the account, so whatever is stored
 * is loaded by other people's browsers. A remote URL there would report each
 * viewer's address and timing to a host the uploader chose. Only an image
 * embedded in the value itself is accepted.
 */

const MAX_AVATAR_LENGTH = 3_000_000;
const AVATAR_PATTERN =
  /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;

export type AvatarInput =
  | { ok: true; avatar: string | null | undefined }
  | { ok: false; message: string };

/**
 * Read a submitted avatar. `undefined` leaves the avatar alone, `null` or an
 * empty string clears it, and a value equal to the one already stored is an
 * unchanged form field rather than a new submission.
 */
export const readAvatarInput = (
  value: unknown,
  current?: string | null
): AvatarInput => {
  if (value === undefined) return { ok: true, avatar: undefined };
  if (value === null || value === '') return { ok: true, avatar: null };
  if (typeof value === 'string' && current && value === current) {
    return { ok: true, avatar: undefined };
  }
  if (
    typeof value !== 'string' ||
    value.length > MAX_AVATAR_LENGTH ||
    !AVATAR_PATTERN.test(value)
  ) {
    return {
      ok: false,
      message:
        'The avatar must be an uploaded PNG, JPEG, WebP or GIF image of at most 2 MB',
    };
  }
  return { ok: true, avatar: value };
};

const EMBEDDED_AVATAR_PREFIX = /^data:image\/(?:png|jpeg|webp|gif);base64,/;

/**
 * The avatar to hand to clients. A value stored before submissions were
 * validated may be a remote address; it is never sent on, so no browser is
 * made to fetch it. Only the prefix is examined: a data URL of a raster
 * image cannot reach the network whatever follows.
 */
export const displayableAvatar = (
  stored: string | null | undefined
): string | null =>
  typeof stored === 'string' && EMBEDDED_AVATAR_PREFIX.test(stored)
    ? stored
    : null;
