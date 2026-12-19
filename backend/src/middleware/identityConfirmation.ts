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

import type { NextFunction, Response } from 'express';
import { getValidSession } from '../services/authSessionService.js';
import {
  IDENTITY_CONFIRMATION_REQUIRED_CODE,
  getIdentityConfirmationState,
  getIdentityConfirmationOptions,
  getIdentityConfirmationPolicy,
} from '../services/identityConfirmationService.js';
import { createLogger } from '../utils/logger.js';
import { AUTH_FAILURE_CODES, type AuthenticatedRequest } from './auth.js';

const logger = createLogger('middleware:identity-confirmation');

export interface IdentityConfirmationGateOptions {
  /**
   * Let an API key through. A key cannot confirm an identity, so by default
   * it cannot perform a gated action at all. Administration routes allow it:
   * an admin-scoped key was itself created behind this gate.
   */
  allowApiToken?: boolean;
}

/**
 * Gate for actions that create lasting access or change who can sign in.
 * Runs after `authenticate`. The session must carry a recent identity proof;
 * otherwise the request is refused with a code the client answers by asking
 * the person to confirm, and then repeats.
 */
export const requireIdentityConfirmation =
  (options: IdentityConfirmationGateOptions = {}) =>
  async (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    if (!req.user || !req.auth) {
      res.status(401).json({
        success: false,
        code: AUTH_FAILURE_CODES.required,
        message: 'Authentication required',
      });
      return;
    }
    if (req.auth.kind === 'api-token') {
      if (options.allowApiToken) {
        next();
        return;
      }
      res.status(403).json({
        success: false,
        code: AUTH_FAILURE_CODES.tokenScope,
        message: 'This action cannot be performed with an API token',
      });
      return;
    }
    try {
      const policy = await getIdentityConfirmationPolicy();
      if (policy.mode !== 'required') {
        next();
        return;
      }
      const session = await getValidSession(req.auth.sessionId);
      if (!session || session.user_id !== req.user.userId) {
        res.status(401).json({
          success: false,
          code: AUTH_FAILURE_CODES.ended,
          message: 'This session has been signed out',
        });
        return;
      }
      if ((await getIdentityConfirmationState(session, policy)).confirmed) {
        next();
        return;
      }
      const methods = await getIdentityConfirmationOptions(
        session.user_id,
        session.kind
      );
      res.set('Cache-Control', 'no-store');
      res.status(403).json({
        success: false,
        code: IDENTITY_CONFIRMATION_REQUIRED_CODE,
        message: 'Confirm your identity to continue',
        data: { ...methods, windowSeconds: policy.windowSeconds },
      });
    } catch (error) {
      // The gate could not be evaluated, so the action does not happen.
      logger.error('Identity confirmation check failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      res.status(503).json({
        success: false,
        message: 'Identity confirmation is temporarily unavailable',
      });
    }
  };
