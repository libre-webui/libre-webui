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

import { coordinatedRateLimit } from './coordinatedRateLimit.js';
import rateLimit from './sharedRateLimit.js';

/**
 * Rate limiters shared by the routers mounted at /api/auth. Each is created
 * once here, so both routers count against the same buckets.
 */

// Rate limiter for general auth routes. This bucket also serves the session
// and API-token management endpoints, so it is sized to never starve an
// interactive user; the credential endpoints keep their own strict
// coordinated limiters above.
export const generalAuthRateLimiter = rateLimit({
  keyPrefix: 'auth-general',
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 300, // limit each IP to 300 requests per windowMs
  message: {
    success: false,
    message: 'Too many requests, please try again later',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Identity confirmations: a strict shared bucket in front of the per-account
// and per-session limits the confirmation service enforces itself.
export const identityConfirmationRateLimiter = coordinatedRateLimit({
  keyPrefix: 'security.identity-confirmation',
  windowMs: 15 * 60 * 1000,
  limit: 30,
  message: 'Too many confirmation attempts, please try again later',
});
