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
 * The secret that signs sessions and the keys derived from it.
 *
 * `JWT_SECRET`, when set, is the secret. A value shorter than 32 characters,
 * or one copied from this project's own examples, is refused: anyone holding
 * one signed token could find a short secret by trying candidates, and anyone
 * at all knows the examples.
 *
 * When it is not set, a secret is generated once and kept in the data
 * directory, readable by the server's account only, so sessions survive a
 * restart. Only when it cannot be kept does the process run on a secret of
 * its own, which ends every session when the process stops.
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveDataDirectory } from '../utils/dataDirectory.js';

export const MINIMUM_SIGNING_SECRET_LENGTH = 32;
export const SIGNING_SECRET_FILE = '.jwt_secret';

const KEPT_SECRET = /^[a-f0-9]{128}$/;
// Values shown in this project's example files and guides.
const PUBLISHED_EXAMPLE = /^(?:your[-_]|replace[-_]with[-_])/i;

export type SigningSecretSource = 'environment' | 'data-directory' | 'process';

export interface SigningSecret {
  secret: string;
  source: SigningSecretSource;
  /** Why the secret could not be kept, when the source is `process`. */
  reason?: string;
}

const errorCode = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | null)?.code;

/** The secret kept in the data directory, or null when there is none yet. */
const readKeptSecret = (
  file: string,
  purpose: 'startup' | 'inspection'
): string | null => {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
  if (!stat.isFile() || stat.nlink !== 1) {
    throw new Error(
      `${file} must be a regular file; refusing to read the signing secret through it`
    );
  }
  const kept = fs.readFileSync(file, 'utf8').trim();
  if (!KEPT_SECRET.test(kept)) {
    throw new Error(
      `${file} does not hold a signing secret. Remove it to have a new one generated, which signs everyone out, or set JWT_SECRET.`
    );
  }
  if (purpose === 'startup' && (stat.mode & 0o077) !== 0) {
    // Written by this server with 0600; put it back if something widened it.
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // A filesystem without POSIX modes: the directory's own access applies.
    }
  }
  return kept;
};

/** Whether the data directory keeps a usable signing secret. Never returns it. */
export const dataDirectoryKeepsSigningSecret = (
  dataDirectory: string
): boolean => {
  try {
    return (
      readKeptSecret(
        path.join(dataDirectory, SIGNING_SECRET_FILE),
        'inspection'
      ) !== null
    );
  } catch {
    return false;
  }
};

export const resolveSigningSecret = (
  env: NodeJS.ProcessEnv = process.env,
  options: { dataDirectory?: string } = {}
): SigningSecret => {
  const configured = env.JWT_SECRET;
  if (configured !== undefined && configured.trim() !== '') {
    const value = configured.trim();
    if (PUBLISHED_EXAMPLE.test(value)) {
      throw new Error(
        'JWT_SECRET is a value from the example configuration, which anyone can read. Replace it with a long random value, for example the output of "openssl rand -hex 64", or remove it to have one generated and kept in the data directory.'
      );
    }
    if (value.length < MINIMUM_SIGNING_SECRET_LENGTH) {
      throw new Error(
        `JWT_SECRET must be at least ${MINIMUM_SIGNING_SECRET_LENGTH} characters long. Replace it with a long random value, for example the output of "openssl rand -hex 64", or remove it to have one generated and kept in the data directory. Either signs everyone out once.`
      );
    }
    // The value is used exactly as given, so an existing deployment keeps its
    // sessions.
    return { secret: configured, source: 'environment' };
  }

  const generated = randomBytes(64).toString('hex');
  let file: string;
  try {
    file = path.join(
      options.dataDirectory ?? resolveDataDirectory(env),
      SIGNING_SECRET_FILE
    );
  } catch (error) {
    return {
      secret: generated,
      source: 'process',
      reason: error instanceof Error ? error.message : String(error),
    };
  }

  const kept = readKeptSecret(file, 'startup');
  if (kept) return { secret: kept, source: 'data-directory' };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Exclusive: a process that starts at the same moment keeps the secret
    // of whichever created the file.
    fs.writeFileSync(file, generated, { flag: 'wx', mode: 0o600 });
    return { secret: generated, source: 'data-directory' };
  } catch (error) {
    if (errorCode(error) === 'EEXIST') {
      const winner = readKeptSecret(file, 'startup');
      if (winner) return { secret: winner, source: 'data-directory' };
    }
    return {
      secret: generated,
      source: 'process',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
};

let resolved: SigningSecret | undefined;

/** The secret of this process, resolved once. */
export const signingSecret = (): SigningSecret =>
  (resolved ??= resolveSigningSecret());
