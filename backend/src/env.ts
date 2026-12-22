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

import { existsSync } from 'node:fs';
import path from 'node:path';
import { loadEnvFile } from 'node:process';
import { BACKEND_DIRECTORY } from './utils/dataDirectory.js';

// Development configuration lives at backend/.env regardless of launch cwd.
// A root .env remains a lower-priority compatibility source for root scripts;
// neither file overrides variables explicitly supplied by the operator, and
// the first file loaded wins over the second, since loadEnvFile never
// replaces a variable that is already set.
for (const envFile of [
  path.join(BACKEND_DIRECTORY, '.env'),
  path.join(BACKEND_DIRECTORY, '..', '.env'),
]) {
  if (!existsSync(envFile)) continue;
  try {
    loadEnvFile(envFile);
  } catch (error) {
    // A file that vanished between the check and the read is not an error;
    // anything else (unreadable, malformed) still surfaces at startup.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

// v0.46.3 shipped this public value in backend/.env.example. A local
// developer who copied the file should get the same private, persistent
// key as a fresh install. Never sign with the published example.
if (
  process.env.JWT_SECRET?.trim() ===
    'your-super-secret-jwt-key-change-this-in-production' &&
  (process.env.NODE_ENV === 'development' ||
    (!process.env.NODE_ENV && process.env.npm_lifecycle_event === 'dev')) &&
  (process.env.LIBRE_PLATFORM_MODE?.trim().toLowerCase() || 'solo') ===
    'solo' &&
  (process.env.DATABASE_BACKEND?.trim().toLowerCase() || 'sqlite') ===
    'sqlite' &&
  process.env.DOCKER_ENV !== 'true'
) {
  delete process.env.JWT_SECRET;
  console.warn(
    'Ignoring the public v0.46.3 development JWT_SECRET. Local sessions will use a private signing key.'
  );
}

// Export a flag to confirm env is loaded
export const ENV_LOADED = true;
