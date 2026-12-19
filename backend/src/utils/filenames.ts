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

const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Recovers a filename that releases before 0.46.3 stored after multer
 * decoded the UTF-8 bytes of a multipart filename as latin1 (see
 * multipartUpload.ts). Only applies when every code point fits in one byte,
 * at least one is non-ASCII, and those bytes form valid UTF-8: a genuine
 * latin1 name such as "café.txt" is not valid UTF-8 as bytes and comes back
 * unchanged.
 */
export const repairLatin1Mojibake = (name: string): string => {
  let hasHighByte = false;
  for (let index = 0; index < name.length; index += 1) {
    const code = name.charCodeAt(index);
    if (code > 0xff) return name;
    if (code >= 0x80) hasHighByte = true;
  }
  if (!hasHighByte) return name;
  try {
    return strictUtf8.decode(Buffer.from(name, 'latin1'));
  } catch {
    return name;
  }
};

/**
 * Shortens a filename to fit a byte budget (the encrypted blob stores keep
 * at most 255 UTF-8 bytes, which is 127 Cyrillic or 85 CJK characters)
 * without splitting a character and keeping a short extension intact.
 */
export const boundFilenameBytes = (name: string, maxBytes = 255): string => {
  if (Buffer.byteLength(name, 'utf8') <= maxBytes) return name;
  const dot = name.lastIndexOf('.');
  const extension = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : '';
  const budget = maxBytes - Buffer.byteLength(extension, 'utf8');
  let stem = '';
  let used = 0;
  for (const character of name.slice(0, name.length - extension.length)) {
    const size = Buffer.byteLength(character, 'utf8');
    if (used + size > budget) break;
    stem += character;
    used += size;
  }
  return `${stem}${extension}`;
};

const encodeRfc5987 = (value: string): string =>
  encodeURIComponent(value).replace(
    /['()*]/g,
    character =>
      `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`
  );

/**
 * Builds an RFC 6266 Content-Disposition value for any filename.
 *
 * Node rejects header values with code points above 0xFF
 * (ERR_INVALID_CHAR), so a Cyrillic, CJK or emoji name cannot go into the
 * plain `filename` parameter. Such names travel in the RFC 5987
 * `filename*=UTF-8''...` parameter, which every current browser prefers, and
 * the plain parameter carries an ASCII fallback for older clients.
 */
export const contentDisposition = (
  filename: string,
  disposition: 'attachment' | 'inline' = 'attachment'
): string => {
  const name =
    filename
      .replace(/\p{Cc}/gu, '')
      .replace(/[\\/]/g, '_')
      .trim() || 'download';
  const fallback = name
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\%]/g, '_');
  if (fallback === name) {
    return `${disposition}; filename="${fallback}"`;
  }
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encodeRfc5987(name)}`;
};

/**
 * Turns a user-chosen name (persona, calendar, ...) into a filename stem
 * while keeping letters and digits from every script. Earlier exports
 * reduced "Помічник" to "________".
 */
export const filenameStem = (
  name: string,
  fallback: string,
  separator: '_' | '-' = '_'
): string => {
  const stem = name
    .replace(/[^\p{L}\p{M}\p{N}_-]+/gu, separator)
    .replace(separator === '_' ? /^_+|_+$/g : /^-+|-+$/g, '');
  return stem || fallback;
};

/**
 * Content-Security-Policy for a response whose bytes and type were chosen by
 * whoever uploaded the file. Opened directly in a browser, such a file would
 * otherwise run as a page of this site, with the visitor's session. The
 * sandbox gives it an origin of its own and no script, plugins or requests.
 */
export const UNTRUSTED_CONTENT_CSP = "default-src 'none'; sandbox";
