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

import express, { Request, Response } from 'express';
import embeddingService from '../services/embeddingService.js';
import ollamaService from '../services/ollamaService.js';
import chatGenerationService from '../services/chatGenerationService.js';
import { ApiResponse, OllamaModel, getErrorMessage } from '../types/index.js';
import {
  authenticate,
  AuthenticatedRequest,
  requireAdmin,
} from '../middleware/auth.js';
import {
  getOllamaLibraryModels,
  type RemoteModelInfo,
} from '../utils/ollamaLibrary.js';
import {
  getModelDownloadMode,
  isModelDownloadMode,
  setModelDownloadMode,
  userCanDownloadModels,
} from '../services/modelAccessService.js';
import {
  getOllamaRuntimeSettings,
  setOllamaRuntimeSettings,
  type OllamaRuntimeSettings,
} from '../services/ollamaSettingsService.js';
import {
  getHiddenModels,
  getModelMetadata,
  getModelOrder,
  getStarredModels,
  setHiddenModels,
  setModelMetadata,
  setModelOrder,
  setStarredModels,
  type ModelMetadata,
} from '../services/modelVisibilityService.js';
import { userModel } from '../models/userModel.js';
import {
  abortChatGenerationOnResponseClose,
  isChatGenerationCancelled,
} from '../utils/chatCancellation.js';

const router = express.Router();
router.use(authenticate);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '';
const isTextInput = (value: unknown): boolean =>
  typeof value === 'string' ||
  (Array.isArray(value) && value.every(entry => typeof entry === 'string'));
const fieldsOf = (body: unknown): Record<string, unknown> =>
  body && typeof body === 'object' ? (body as Record<string, unknown>) : {};

/**
 * Like requireAdmin, but for model pulls: administrators always pass, other
 * active users pass when an administrator has opened model downloads to all
 * users. Authorization follows current database state on every request.
 */
const requireModelDownloadAccess = async (
  req: AuthenticatedRequest,
  res: Response,
  next: express.NextFunction
): Promise<void> => {
  if (!req.user) {
    res.status(403).json({
      success: false,
      message: 'Model downloads require an account.',
    });
    return;
  }
  const currentUser = await userModel.getUserById(req.user.userId);
  if (!currentUser || !(await userCanDownloadModels(currentUser))) {
    res.status(403).json({
      success: false,
      message: 'Model downloads are restricted to administrators.',
    });
    return;
  }
  next();
};

// Runtime settings: whether the Ollama provider is active and where it lives.
// Read is available to any authenticated user (the UI needs it to hide
// Ollama surfaces); changes are admin-only.
router.get(
  '/settings',
  authenticate,
  requireAdmin,
  async (
    _req: AuthenticatedRequest,
    res: Response<ApiResponse<OllamaRuntimeSettings>>
  ): Promise<void> => {
    try {
      res.json({ success: true, data: await getOllamaRuntimeSettings() });
    } catch (error: unknown) {
      res.status(500).json({
        success: false,
        error: getErrorMessage(error, 'Failed to load Ollama settings'),
      });
    }
  }
);

router.put(
  '/settings',
  authenticate,
  requireAdmin,
  async (
    req: AuthenticatedRequest,
    res: Response<ApiResponse<OllamaRuntimeSettings>>
  ): Promise<void> => {
    try {
      const { enabled, baseUrl } = (req.body ?? {}) as {
        enabled?: unknown;
        baseUrl?: unknown;
      };
      const update: { enabled?: boolean; baseUrl?: string } = {};
      if (enabled !== undefined) {
        if (typeof enabled !== 'boolean') {
          res
            .status(400)
            .json({ success: false, error: 'enabled must be a boolean' });
          return;
        }
        update.enabled = enabled;
      }
      if (baseUrl !== undefined) {
        if (typeof baseUrl !== 'string') {
          res
            .status(400)
            .json({ success: false, error: 'baseUrl must be a string' });
          return;
        }
        update.baseUrl = baseUrl;
      }
      const settings = await setOllamaRuntimeSettings(update);
      res.json({ success: true, data: settings });
    } catch (error: unknown) {
      res.status(400).json({
        success: false,
        error: getErrorMessage(error, 'Failed to update Ollama settings'),
      });
    }
  }
);

// Health check
router.get(
  '/health',
  async (
    req: Request,
    res: Response<ApiResponse<{ status: string }>>
  ): Promise<void> => {
    try {
      const settings = await getOllamaRuntimeSettings();
      if (!settings.enabled) {
        // Disabled is a deliberate state, not a failure: answer 200 so
        // clients stop probing and never surface "unavailable" noise.
        res.json({
          success: true,
          data: { status: 'disabled' },
          message: 'Ollama provider is disabled by admin settings',
        });
        return;
      }
      const isHealthy = await ollamaService.isHealthy();

      if (isHealthy) {
        res.json({
          success: true,
          data: { status: 'healthy' },
          message: 'Ollama service is running',
        });
      } else {
        res.status(503).json({
          success: false,
          error: 'Ollama service is not available',
        });
      }
    } catch (error: unknown) {
      res.status(500).json({
        success: false,
        error: getErrorMessage(error, 'Health check failed'),
      });
    }
  }
);

// Get available models
router.get(
  '/models',
  async (
    req: AuthenticatedRequest,
    res: Response<ApiResponse<OllamaModel[]>>
  ): Promise<void> => {
    try {
      if (!(await getOllamaRuntimeSettings()).enabled) {
        // Disabled provider lists no models — instantly, with no network
        // attempt, so pollers and pickers stay quiet on plugin-only setups.
        res.json({ success: true, data: [] });
        return;
      }
      const models = await ollamaService.getModels();
      // Administrators always see the full list; for other users the models
      // an administrator hid stay out of the listing. This trims what the
      // pickers offer — it is not a chat authorization gate.
      let visibleModels = models;
      if (req.user?.role !== 'admin') {
        const hidden = new Set(await getHiddenModels());
        if (hidden.size > 0) {
          visibleModels = models.filter(model => !hidden.has(model.name));
        }
      }
      res.json({
        success: true,
        data: visibleModels,
      });
    } catch (error: unknown) {
      res.status(500).json({
        success: false,
        error: getErrorMessage(error, 'Failed to get models'),
      });
    }
  }
);

// Who may pull models. Read is open to any authenticated user so the
// interface can decide whether to offer download affordances; changing the
// mode is admin-only.
router.get(
  '/models/access',
  async (req: AuthenticatedRequest, res: Response) => {
    const currentUser = req.user
      ? await userModel.getUserById(req.user.userId)
      : null;
    res.json({
      success: true,
      data: {
        mode: await getModelDownloadMode(),
        allowed: currentUser ? await userCanDownloadModels(currentUser) : false,
      },
    });
  }
);

router.put(
  '/models/access',
  requireAdmin,
  async (req: Request, res: Response): Promise<void> => {
    const mode = req.body?.mode;
    if (!isModelDownloadMode(mode)) {
      res.status(400).json({
        success: false,
        error: 'mode must be "admins" or "all-users".',
      });
      return;
    }
    await setModelDownloadMode(mode);
    res.json({ success: true, data: { mode: await getModelDownloadMode() } });
  }
);

// Shared model-list curation. Read is open to any authenticated user so every
// interface can apply the same visibility, priority, order, and presentation;
// changes are admin-only. Registered before /models/:modelName so "visibility"
// is never taken for a model name.
router.get(
  '/models/visibility',
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const [hidden, order, starred, metadata] = await Promise.all([
      getHiddenModels(),
      getModelOrder(),
      getStarredModels(),
      getModelMetadata(),
    ]);
    res.json({ success: true, data: { hidden, order, starred, metadata } });
  }
);

router.put(
  '/models/visibility',
  requireAdmin,
  async (req: Request, res: Response): Promise<void> => {
    try {
      // Every field is optional: the catalog saves whichever parts changed.
      const body = (req.body ?? {}) as Record<string, unknown>;
      const hidden =
        body.hidden !== undefined
          ? await setHiddenModels(body.hidden as string[])
          : await getHiddenModels();
      const order =
        body.order !== undefined
          ? await setModelOrder(body.order as string[])
          : await getModelOrder();
      const starred =
        body.starred !== undefined
          ? await setStarredModels(body.starred as string[])
          : await getStarredModels();
      const metadata =
        body.metadata !== undefined
          ? await setModelMetadata(
              body.metadata as Record<string, ModelMetadata>
            )
          : await getModelMetadata();
      res.json({ success: true, data: { hidden, order, starred, metadata } });
    } catch (error: unknown) {
      res.status(400).json({
        success: false,
        error: getErrorMessage(error, 'Invalid model catalog settings'),
      });
    }
  }
);

// Pull all models
router.post(
  '/models/pull-all',
  requireAdmin,
  async (req: Request, res: Response<ApiResponse>): Promise<void> => {
    try {
      const result = await ollamaService.pullAllModels();
      res.json({
        success: result.success,
        data: result.results,
        message: result.success
          ? 'All models updated.'
          : 'Some models failed to update.',
      });
    } catch (error: unknown) {
      res.status(500).json({
        success: false,
        error: getErrorMessage(error, 'Failed to pull models'),
      });
    }
  }
);

// Pull all models with streaming progress (GET for Server-Sent Events)
router.get(
  '/models/pull-all/stream',
  requireAdmin,
  async (req: Request, res: Response): Promise<void> => {
    try {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');

      await ollamaService.pullAllModelsStream(
        progress => {
          res.write(
            `data: ${JSON.stringify({ type: 'progress', ...progress })}\n\n`
          );
        },
        () => {
          res.write(`data: ${JSON.stringify({ type: 'complete' })}\n\n`);
          res.end();
        },
        error => {
          res.write(`data: ${JSON.stringify({ type: 'error', error })}\n\n`);
          res.end();
        }
      );
    } catch (error: unknown) {
      res.write(
        `data: ${JSON.stringify({ type: 'error', error: getErrorMessage(error, 'Failed to pull models') })}\n\n`
      );
      res.end();
    }
  }
);

// Pull a new model (uses request body to support model names with slashes like hf.co/author/model:tag)
router.post(
  '/models/pull',
  requireModelDownloadAccess,
  async (req: Request, res: Response<ApiResponse>): Promise<void> => {
    try {
      const modelName = req.body.name as string;
      if (!modelName) {
        res.status(400).json({
          success: false,
          error: 'Model name is required in request body',
        });
        return;
      }
      await ollamaService.pullModel(modelName);

      res.json({
        success: true,
        message: `Model ${modelName} pulled successfully`,
      });
    } catch (error: unknown) {
      res.status(500).json({
        success: false,
        error: getErrorMessage(error, 'Failed to pull model'),
      });
    }
  }
);

// Pull a model with streaming progress
// Uses query param ?model= to support model names with slashes (e.g., hf.co/author/model)
router.get(
  '/pull/stream',
  requireModelDownloadAccess,
  async (req: Request, res: Response): Promise<void> => {
    try {
      const modelName = req.query.model as string;

      if (!modelName) {
        res
          .status(400)
          .json({ success: false, error: 'Model name is required' });
        return;
      }

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');

      await ollamaService.pullModelStream(
        modelName,
        progress => {
          res.write(
            `data: ${JSON.stringify({ type: 'progress', ...progress })}\n\n`
          );
        },
        error => {
          res.write(
            `data: ${JSON.stringify({ type: 'error', error: error.message })}\n\n`
          );
          res.end();
        },
        () => {
          res.write(`data: ${JSON.stringify({ type: 'complete' })}\n\n`);
          res.end();
        }
      );
    } catch (error: unknown) {
      res.write(
        `data: ${JSON.stringify({ type: 'error', error: getErrorMessage(error, 'Failed to pull model') })}\n\n`
      );
      res.end();
    }
  }
);

// Delete a model (uses query param ?name= to support model names with slashes like hf.co/author/model:tag)
router.delete(
  '/models',
  requireAdmin,
  async (req: Request, res: Response<ApiResponse>): Promise<void> => {
    try {
      const modelName = req.query.name as string;
      if (!modelName) {
        res.status(400).json({
          success: false,
          error: 'Model name is required as query parameter',
        });
        return;
      }
      await ollamaService.deleteModel(modelName);

      res.json({
        success: true,
        message: `Model ${modelName} deleted successfully`,
      });
    } catch (error: unknown) {
      res.status(500).json({
        success: false,
        error: getErrorMessage(error, 'Failed to delete model'),
      });
    }
  }
);

// Show model information (uses query param ?name= to support model names with slashes like hf.co/author/model:tag)
router.get(
  '/models/show',
  async (req: Request, res: Response<ApiResponse>): Promise<void> => {
    try {
      const modelName = req.query.name as string;
      if (!modelName) {
        res.status(400).json({
          success: false,
          error: 'Model name is required as query parameter',
        });
        return;
      }
      const verbose = req.query.verbose === 'true';
      const data = await ollamaService.showModel(modelName, verbose);
      res.json({ success: true, data });
    } catch (error: unknown) {
      res.status(500).json({
        success: false,
        error: getErrorMessage(error, 'Failed to show model'),
      });
    }
  }
);

/**
 * What a model recommends for its own generation. The settings UI uses this to
 * show, and to return to, the model's own values rather than a fixed default.
 */
router.get(
  '/models/:modelName/defaults',
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    try {
      const requestedName = decodeURIComponent(req.params.modelName as string);
      // A persona is not an Ollama model — its backing model answers.
      const modelName = await chatGenerationService.resolveActualModelName(
        requestedName,
        req.user?.userId || 'default'
      );
      const defaults = await ollamaService.getModelDefaults(modelName);

      res.json({
        success: true,
        data: {
          model: modelName,
          options: defaults.options,
          trainedContextLength: defaults.trainedContextLength,
          contextCapped: defaults.contextCapped,
          capabilities: defaults.capabilities,
          supportsThinking: defaults.supportsThinking,
        },
      });
    } catch (error: unknown) {
      res.status(500).json({
        success: false,
        error: getErrorMessage(error, 'Failed to read model defaults'),
      });
    }
  }
);

// Create a model
router.post(
  '/models',
  requireAdmin,
  async (req: Request, res: Response<ApiResponse>): Promise<void> => {
    try {
      await ollamaService.createModel(req.body);
      res.json({ success: true, message: 'Model created successfully' });
    } catch (error: unknown) {
      res.status(500).json({
        success: false,
        error: getErrorMessage(error, 'Failed to create model'),
      });
    }
  }
);

// Copy a model
router.post(
  '/models/copy',
  requireAdmin,
  async (req: Request, res: Response<ApiResponse>): Promise<void> => {
    try {
      const { source, destination } = req.body;
      await ollamaService.copyModel(source, destination);
      res.json({ success: true, message: 'Model copied successfully' });
    } catch (error: unknown) {
      res.status(500).json({
        success: false,
        error: getErrorMessage(error, 'Failed to copy model'),
      });
    }
  }
);

// Push a model (uses request body to support model names with slashes like hf.co/author/model:tag)
router.post(
  '/models/push',
  requireAdmin,
  async (req: Request, res: Response<ApiResponse>): Promise<void> => {
    try {
      const modelName = req.body.name as string;
      if (!modelName) {
        res.status(400).json({
          success: false,
          error: 'Model name is required in request body',
        });
        return;
      }
      await ollamaService.pushModel(modelName);
      res.json({
        success: true,
        message: `Model ${modelName} pushed successfully`,
      });
    } catch (error: unknown) {
      res.status(500).json({
        success: false,
        error: getErrorMessage(error, 'Failed to push model'),
      });
    }
  }
);

// Generate embeddings
router.post(
  '/embed',
  async (
    req: AuthenticatedRequest,
    res: Response<ApiResponse>
  ): Promise<void> => {
    const { model, input } = fieldsOf(req.body);
    if (!isNonEmptyString(model) || !isTextInput(input)) {
      res.status(400).json({
        success: false,
        error: 'A model name and an input are required',
      });
      return;
    }
    try {
      const data = await embeddingService.generateEmbeddings(
        req.body,
        req.user?.userId
      );
      res.json({ success: true, data });
    } catch (error: unknown) {
      res.status(500).json({
        success: false,
        error: getErrorMessage(error, 'Failed to generate embeddings'),
      });
    }
  }
);

// List running models
router.get(
  '/running',
  async (req: Request, res: Response<ApiResponse>): Promise<void> => {
    try {
      const data = await ollamaService.listRunningModels();
      res.json({ success: true, data });
    } catch (error: unknown) {
      res.status(500).json({
        success: false,
        error: getErrorMessage(error, 'Failed to list running models'),
      });
    }
  }
);

// Unload a model from memory (free VRAM)
router.post(
  '/models/unload',
  requireAdmin,
  async (req: Request, res: Response<ApiResponse>): Promise<void> => {
    try {
      const modelName = req.body.name as string;
      if (!modelName) {
        res.status(400).json({
          success: false,
          error: 'Model name is required in request body',
        });
        return;
      }
      await ollamaService.unloadModel(modelName);
      res.json({
        success: true,
        message: `Model ${modelName} unloaded successfully`,
      });
    } catch (error: unknown) {
      res.status(500).json({
        success: false,
        error: getErrorMessage(error, 'Failed to unload model'),
      });
    }
  }
);

// Unload all running models from memory
router.post(
  '/models/unload-all',
  requireAdmin,
  async (req: Request, res: Response<ApiResponse>): Promise<void> => {
    try {
      await ollamaService.unloadAllModels();
      res.json({
        success: true,
        message: 'All models unloaded successfully',
      });
    } catch (error: unknown) {
      res.status(500).json({
        success: false,
        error: getErrorMessage(error, 'Failed to unload all models'),
      });
    }
  }
);

// Get Ollama version
router.get(
  '/version',
  async (req: Request, res: Response<ApiResponse>): Promise<void> => {
    try {
      const data = await ollamaService.getVersion();
      res.json({ success: true, data });
    } catch (error: unknown) {
      res.status(500).json({
        success: false,
        error: getErrorMessage(error, 'Failed to get version'),
      });
    }
  }
);

// Chat completion (non-streaming)
router.post(
  '/chat',
  async (req: Request, res: Response<ApiResponse>): Promise<void> => {
    const { model, messages } = fieldsOf(req.body);
    if (!isNonEmptyString(model) || !Array.isArray(messages)) {
      res.status(400).json({
        success: false,
        error: 'A model name and a list of messages are required',
      });
      return;
    }
    const { controller, cleanup } = abortChatGenerationOnResponseClose(res);
    try {
      const data = await ollamaService.generateChatResponse(
        req.body,
        controller.signal,
        { userId: (req as AuthenticatedRequest).user?.userId }
      );
      res.json({ success: true, data });
    } catch (error: unknown) {
      if (isChatGenerationCancelled(error, controller.signal)) {
        if (!res.writableEnded) res.status(499).end();
        return;
      }
      res.status(500).json({
        success: false,
        error: getErrorMessage(error, 'Failed to generate chat response'),
      });
    } finally {
      cleanup();
    }
  }
);

// Chat completion (streaming)
router.post(
  '/chat/stream',
  async (req: Request, res: Response): Promise<void> => {
    const { controller, cleanup } = abortChatGenerationOnResponseClose(res);
    const signal = controller.signal;
    try {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');

      await ollamaService.generateChatStreamResponse(
        req.body,
        chunk => {
          if (signal.aborted || res.writableEnded) return;
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        },
        error => {
          if (signal.aborted || res.writableEnded) return;
          res.write(`data: ${JSON.stringify({ error: error.message })}\n\n`);
          res.end();
        },
        () => {
          if (signal.aborted || res.writableEnded) return;
          res.write('data: [DONE]\n\n');
          res.end();
        },
        signal,
        { userId: (req as AuthenticatedRequest).user?.userId }
      );
    } catch (error: unknown) {
      if (isChatGenerationCancelled(error, signal)) {
        if (!res.writableEnded) res.end();
        return;
      }
      res.status(500).json({
        success: false,
        error: getErrorMessage(error, 'Failed to stream chat response'),
      });
    } finally {
      cleanup();
    }
  }
);

// Check if blob exists
router.head(
  '/blobs/:digest',
  async (req: Request, res: Response): Promise<void> => {
    try {
      const digest = req.params.digest as string;
      // Only allow lowercase hex strings of length 64 (SHA256)
      if (!/^[a-f0-9]{64}$/.test(digest)) {
        res.status(400).json({ error: 'Invalid digest format' });
        return;
      }
      const exists = await ollamaService.checkBlobExists(digest);
      if (exists) {
        res.status(200).end();
      } else {
        res.status(404).end();
      }
    } catch (_error: unknown) {
      res.status(500).end();
    }
  }
);

// Push a blob
router.post(
  '/blobs/:digest',
  requireAdmin,
  async (req: Request, res: Response): Promise<void> => {
    try {
      const digest = req.params.digest as string;
      // Only allow lowercase hex strings of length 64 (SHA256)
      if (!/^[a-f0-9]{64}$/.test(digest)) {
        res.status(400).json({ error: 'Invalid digest format' });
        return;
      }
      // Handle raw binary data
      const chunks: Buffer[] = [];
      req.on('data', chunk => {
        chunks.push(chunk);
      });

      req.on('end', async () => {
        try {
          const data = Buffer.concat(chunks);
          await ollamaService.pushBlob(digest, data);
          res
            .status(201)
            .json({ success: true, message: 'Blob created successfully' });
        } catch (error: unknown) {
          res.status(400).json({
            success: false,
            error: getErrorMessage(error, 'Failed to create blob'),
          });
        }
      });
    } catch (error: unknown) {
      res.status(500).json({
        success: false,
        error: getErrorMessage(error, 'Failed to push blob'),
      });
    }
  }
);

// Legacy embeddings endpoint (deprecated)
router.post(
  '/embeddings',
  async (
    req: AuthenticatedRequest,
    res: Response<ApiResponse>
  ): Promise<void> => {
    const { model, prompt } = fieldsOf(req.body);
    if (!isNonEmptyString(model) || typeof prompt !== 'string') {
      res.status(400).json({
        success: false,
        error: 'A model name and a prompt are required',
      });
      return;
    }
    try {
      const data = await embeddingService.generateEmbeddings(
        {
          model: req.body.model,
          input: req.body.prompt,
          options: req.body.options,
          keep_alive: req.body.keep_alive,
        },
        req.user?.userId
      );
      res.json({
        success: true,
        data: { embedding: data.embeddings[0] || [] },
      });
    } catch (error: unknown) {
      res.status(500).json({
        success: false,
        error: getErrorMessage(error, 'Failed to generate legacy embeddings'),
      });
    }
  }
);

// Get popular models from Ollama library (from official ollama.com)
router.get(
  '/library',
  async (
    req: Request,
    res: Response<ApiResponse<RemoteModelInfo[]>>
  ): Promise<void> => {
    try {
      const search = (req.query.search as string) || '';
      const sort = (req.query.sort as string) || 'popular'; // popular, newest
      const category = (req.query.category as string) || ''; // vision, embedding, tools, cloud
      const pages = Math.min(
        Math.max(parseInt(req.query.pages as string) || 15, 1),
        20
      ); // fetch all ~11 pages by default

      const remoteModels = await getOllamaLibraryModels({
        search,
        sort,
        category,
        pages,
      });

      res.json({
        success: true,
        data: remoteModels,
      });
    } catch (error: unknown) {
      res.status(500).json({
        success: false,
        error: getErrorMessage(error, 'Failed to fetch library models'),
      });
    }
  }
);

export default router;
