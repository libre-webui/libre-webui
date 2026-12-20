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

import { personaModel } from '../models/personaModel.js';
import preferencesService from './preferencesService.js';
import {
  Persona,
  CreatePersonaRequest,
  UpdatePersonaRequest,
  PersonaExport,
} from '../types/index.js';
import { createLogger } from '../utils/logger.js';
import { getPlatformStorageRuntime } from '../platform/storage/index.js';
import { transactionalResourceDeletionEnqueuer } from '../platform/jobs/resourceDeletionEnqueuer.js';
import { getPersistence } from '../persistence/index.js';
import { encryptionService } from './encryptionService.js';
import {
  grantedResourceIdsFor,
  sharedMetaFor,
} from './sharedResourceAccess.js';

const logger = createLogger('services:persona-service');

const MAX_BINDING_IDS = 32;
const MAX_BINDING_ID_LENGTH = 128;

const normalizeBindingIds = (
  value: unknown,
  field: string
): string[] | undefined => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new Error(`Profile binding ${field} must be an array of ids`);
  }
  if (value.length > MAX_BINDING_IDS) {
    throw new Error(
      `Profile binding ${field} may reference at most ${MAX_BINDING_IDS} entries`
    );
  }
  const ids = value.map(entry => {
    if (
      typeof entry !== 'string' ||
      !entry.trim() ||
      entry.length > MAX_BINDING_ID_LENGTH
    ) {
      throw new Error(`Profile binding ${field} contains an invalid id`);
    }
    return entry;
  });
  return [...new Set(ids)];
};

/**
 * Validate assistant-profile bindings and advance their revision counter.
 * Bound ids are revalidated against the invoking user's permissions when the
 * persona is used, never at bind time alone.
 */
export function normalizePersonaBindings(
  bindings: Persona['bindings'],
  previous: Persona['bindings'] | undefined
): NonNullable<Persona['bindings']> {
  if (!bindings || typeof bindings !== 'object') {
    throw new Error('Profile bindings must be an object');
  }
  const knowledge = normalizeBindingIds(
    bindings.knowledge_collection_ids,
    'knowledge_collection_ids'
  );
  const servers = normalizeBindingIds(
    bindings.tool_server_ids,
    'tool_server_ids'
  );
  const builtins = normalizeBindingIds(bindings.builtin_tools, 'builtin_tools');
  const skills = normalizeBindingIds(bindings.skill_ids, 'skill_ids');
  if (
    bindings.prompt_id !== undefined &&
    (typeof bindings.prompt_id !== 'string' ||
      !bindings.prompt_id.trim() ||
      bindings.prompt_id.length > MAX_BINDING_ID_LENGTH)
  ) {
    throw new Error('Profile binding prompt_id is invalid');
  }
  if (bindings.voice !== undefined) {
    if (
      !bindings.voice ||
      typeof bindings.voice !== 'object' ||
      typeof bindings.voice.plugin_id !== 'string' ||
      !bindings.voice.plugin_id.trim() ||
      typeof bindings.voice.voice !== 'string' ||
      !bindings.voice.voice.trim()
    ) {
      throw new Error('Profile binding voice is invalid');
    }
  }
  return {
    ...(knowledge ? { knowledge_collection_ids: knowledge } : {}),
    ...(servers ? { tool_server_ids: servers } : {}),
    ...(builtins ? { builtin_tools: builtins } : {}),
    ...(skills ? { skill_ids: skills } : {}),
    ...(bindings.prompt_id ? { prompt_id: bindings.prompt_id } : {}),
    ...(bindings.voice
      ? {
          voice: {
            plugin_id: bindings.voice.plugin_id,
            voice: bindings.voice.voice,
          },
        }
      : {}),
    version: (previous?.version ?? 0) + 1,
  };
}

/** The persona does not exist, or is not the caller's to see. */
export class PersonaNotFoundError extends Error {
  constructor() {
    super('Persona not found');
    this.name = 'PersonaNotFoundError';
  }
}

export class PersonaService {
  /**
   * Get all personas for a user with optional advanced features
   */
  async getPersonas(userId: string = 'default'): Promise<Persona[]> {
    const basePersonas = await personaModel.getPersonas(userId);

    // Check each persona for advanced features and merge them
    const enhancedPersonas = await Promise.all(
      basePersonas.map(async (persona): Promise<Persona> => {
        // Check if this persona has advanced features stored
        const advancedFeatures = await this.getAdvancedFeatures(
          persona.id,
          userId
        );

        return {
          ...persona,
          ...advancedFeatures,
        };
      })
    );

    return enhancedPersonas;
  }

  /**
   * Get advanced features for a persona if they exist
   */
  private async getAdvancedFeatures(
    personaId: string,
    userId: string
  ): Promise<{
    embedding_model?: string;
    memory_settings?: {
      enabled: boolean;
      max_memories: number;
      auto_cleanup: boolean;
      retention_days: number;
    };
    mutation_settings?: {
      enabled: boolean;
      sensitivity: 'low' | 'medium' | 'high';
      auto_adapt: boolean;
    };
  }> {
    try {
      const platform = getPlatformStorageRuntime();
      const persona = await platform.domains.personas.findByOwner(
        personaId,
        userId
      );
      if (!persona) return {};
      const [memoryCount, state] = await Promise.all([
        platform.domains.memories.countByOwner(userId, personaId),
        platform.domains.personaStates.findByOwner(personaId, userId),
      ]);

      // If persona has memories, state, or stored advanced settings, return advanced features
      if (
        memoryCount > 0 ||
        state ||
        persona.embedding_model ||
        persona.memory_settings ||
        persona.mutation_settings
      ) {
        return {
          embedding_model:
            persona.embedding_model ||
            (await preferencesService.getDefaultEmbeddingModel(userId)),
          memory_settings: persona.memory_settings || {
            enabled: true,
            max_memories: 1000,
            auto_cleanup: true,
            retention_days: 90,
          },
          mutation_settings: persona.mutation_settings || {
            enabled: true,
            sensitivity: 'medium' as const,
            auto_adapt: true,
          },
        };
      }

      return {};
    } catch (_error) {
      // If tables don't exist or error occurs, return empty
      return {};
    }
  }

  /**
   * Get all personas for a user (original method)
   */
  async getBasicPersonas(userId: string = 'default'): Promise<Persona[]> {
    return await personaModel.getPersonas(userId);
  }

  /**
   * Loads a persona shared with the actor through a grant, re-authorized on
   * every resolution. Shared personas surface only the basic definition —
   * never the owner's memories or evolution state.
   */
  private async getSharedPersona(
    id: string,
    userId: string
  ): Promise<Persona | null> {
    const ownerUserId = await getPersistence(
      encryptionService
    ).repositories.resources.archive.ownerOf('persona', id);
    if (!ownerUserId || ownerUserId === userId) return null;
    const shared = await sharedMetaFor({ userId }, 'persona', id, ownerUserId);
    if (!shared) return null;
    const persona = await personaModel.getPersonaById(id, ownerUserId);
    return persona ? { ...persona, shared } : null;
  }

  /**
   * Get a specific persona by ID with optional advanced features. Falls
   * back to a read-only shared view when the actor holds a grant.
   */
  async getPersonaById(
    id: string,
    userId: string = 'default'
  ): Promise<Persona | null> {
    const basePersona = await personaModel.getPersonaById(id, userId);
    if (!basePersona) {
      return this.getSharedPersona(id, userId);
    }

    // Check for advanced features and merge them
    const advancedFeatures = await this.getAdvancedFeatures(id, userId);

    return {
      ...basePersona,
      ...advancedFeatures,
    };
  }

  /**
   * Get a specific persona by ID (basic version). Falls back to a
   * read-only shared view when the actor holds a grant.
   */
  async getBasicPersonaById(
    id: string,
    userId: string = 'default'
  ): Promise<Persona | null> {
    const persona = await personaModel.getPersonaById(id, userId);
    if (persona) return persona;
    return this.getSharedPersona(id, userId);
  }

  /** Own personas followed by personas shared with the actor. */
  async getPersonasWithShared(userId: string): Promise<Persona[]> {
    const own = await this.getPersonas(userId);
    const sharedIds = await grantedResourceIdsFor(
      { userId },
      'persona',
      new Set(own.map(persona => persona.id))
    );
    const shared: Persona[] = [];
    for (const personaId of sharedIds) {
      const persona = await this.getSharedPersona(personaId, userId);
      if (persona) shared.push(persona);
    }
    shared.sort((left, right) => right.updated_at - left.updated_at);
    return [...own, ...shared];
  }

  /**
   * Create a new persona with validation
   */
  async createPersona(
    data: CreatePersonaRequest,
    userId: string = 'default'
  ): Promise<Persona> {
    // Validate required fields
    if (!data.name || !data.name.trim()) {
      throw new Error('Persona name is required');
    }

    if (!data.model || !data.model.trim()) {
      throw new Error('Model is required');
    }

    // Check for duplicate name
    const existingPersona = await personaModel.getPersonaByName(
      data.name.trim(),
      userId
    );
    if (existingPersona) {
      throw new Error('A persona with this name already exists');
    }

    // Validate parameters
    if (!data.parameters) {
      throw new Error('Persona parameters are required');
    }

    // Set default parameters if not provided
    const parameters = {
      temperature: data.parameters.temperature ?? 0.7,
      top_p: data.parameters.top_p ?? 0.9,
      top_k: data.parameters.top_k ?? 40,
      context_window: data.parameters.context_window ?? 4096,
      max_tokens: data.parameters.max_tokens ?? 1024,
      system_prompt: data.parameters.system_prompt ?? '',
      repeat_penalty: data.parameters.repeat_penalty ?? 1.1,
      presence_penalty: data.parameters.presence_penalty ?? 0.0,
      frequency_penalty: data.parameters.frequency_penalty ?? 0.0,
    };

    // Validate parameter ranges
    if (parameters.temperature < 0 || parameters.temperature > 2) {
      throw new Error('Temperature must be between 0 and 2');
    }

    if (parameters.top_p < 0 || parameters.top_p > 1) {
      throw new Error('Top P must be between 0 and 1');
    }

    if (parameters.top_k < 1 || parameters.top_k > 100) {
      throw new Error('Top K must be between 1 and 100');
    }

    if (parameters.context_window < 128 || parameters.context_window > 131072) {
      throw new Error('Context window must be between 128 and 131072');
    }

    if (parameters.max_tokens < 1 || parameters.max_tokens > 8192) {
      throw new Error('Max tokens must be between 1 and 8192');
    }

    const personaData: CreatePersonaRequest = {
      ...data,
      name: data.name.trim(),
      model: data.model.trim(),
      parameters,
      ...(data.bindings !== undefined
        ? { bindings: normalizePersonaBindings(data.bindings, undefined) }
        : {}),
    };

    const createdPersona = await personaModel.createPersona(
      personaData,
      userId
    );

    // If advanced features are provided, initialize them
    if (data.memory_settings?.enabled || data.mutation_settings?.enabled) {
      await this.initializeAdvancedFeatures(createdPersona.id, userId, {
        embedding_model: data.embedding_model,
        memory_settings: data.memory_settings,
        mutation_settings: data.mutation_settings,
      });
    }

    // Return enhanced persona with advanced features if they were initialized
    return (
      (await this.getPersonaById(createdPersona.id, userId)) || createdPersona
    );
  }

  /**
   * Initialize advanced features for a persona
   */
  private async initializeAdvancedFeatures(
    personaId: string,
    userId: string,
    features: {
      embedding_model?: string;
      memory_settings?: {
        enabled: boolean;
        max_memories: number;
        auto_cleanup: boolean;
        retention_days: number;
      };
      mutation_settings?: {
        enabled: boolean;
        sensitivity: 'low' | 'medium' | 'high';
        auto_adapt: boolean;
      };
    }
  ): Promise<void> {
    try {
      // Initialize mutation engine state if mutation settings are enabled
      if (features.mutation_settings?.enabled) {
        const { mutationEngineService } =
          await import('./mutationEngineService.js');
        await mutationEngineService.initializePersonaState(personaId, userId);
      }
    } catch (error) {
      logger.error('Failed to initialize advanced features:', error);
      // Don't throw error - persona creation should still succeed
    }
  }

  /**
   * Update an existing persona with validation
   */
  async updatePersona(
    id: string,
    data: UpdatePersonaRequest,
    userId: string = 'default'
  ): Promise<Persona | null> {
    const existingPersona = await personaModel.getPersonaById(id, userId);
    if (!existingPersona) {
      throw new PersonaNotFoundError();
    }

    // Validate name if provided
    if (data.name !== undefined) {
      if (!data.name.trim()) {
        throw new Error('Persona name cannot be empty');
      }

      // Check for duplicate name (excluding current persona)
      const duplicatePersona = await personaModel.getPersonaByName(
        data.name.trim(),
        userId
      );
      if (duplicatePersona && duplicatePersona.id !== id) {
        throw new Error('A persona with this name already exists');
      }
    }

    // Validate model if provided
    if (data.model !== undefined && !data.model.trim()) {
      throw new Error('Model cannot be empty');
    }

    // Validate parameters if provided
    if (data.parameters) {
      if (data.parameters.temperature !== undefined) {
        if (
          data.parameters.temperature < 0 ||
          data.parameters.temperature > 2
        ) {
          throw new Error('Temperature must be between 0 and 2');
        }
      }

      if (data.parameters.top_p !== undefined) {
        if (data.parameters.top_p < 0 || data.parameters.top_p > 1) {
          throw new Error('Top P must be between 0 and 1');
        }
      }

      if (data.parameters.top_k !== undefined) {
        if (data.parameters.top_k < 1 || data.parameters.top_k > 100) {
          throw new Error('Top K must be between 1 and 100');
        }
      }

      if (data.parameters.context_window !== undefined) {
        if (
          data.parameters.context_window < 128 ||
          data.parameters.context_window > 131072
        ) {
          throw new Error('Context window must be between 128 and 131072');
        }
      }

      if (data.parameters.max_tokens !== undefined) {
        if (
          data.parameters.max_tokens < 1 ||
          data.parameters.max_tokens > 8192
        ) {
          throw new Error('Max tokens must be between 1 and 8192');
        }
      }
    }

    const updateData = { ...data };
    if (updateData.name) {
      updateData.name = updateData.name.trim();
    }
    if (updateData.model) {
      updateData.model = updateData.model.trim();
    }
    if (updateData.bindings !== undefined) {
      updateData.bindings = normalizePersonaBindings(
        updateData.bindings,
        existingPersona.bindings
      );
    }

    return await personaModel.updatePersona(id, updateData, userId);
  }

  /**
   * Delete a persona
   */
  async deletePersona(
    id: string,
    userId: string = 'default'
  ): Promise<boolean> {
    const existingPersona = await personaModel.getPersonaById(id, userId);
    if (!existingPersona) {
      throw new PersonaNotFoundError();
    }

    return getPlatformStorageRuntime().domains.personas.deleteAndEnqueue(
      id,
      userId,
      transactionalResourceDeletionEnqueuer
    );
  }

  /**
   * Export a persona as JSON
   */
  async exportPersona(
    id: string,
    userId: string = 'default'
  ): Promise<PersonaExport> {
    const persona = await personaModel.getPersonaById(id, userId);
    if (!persona) {
      throw new PersonaNotFoundError();
    }

    return {
      name: persona.name,
      description: persona.description,
      model: persona.model,
      params: persona.parameters,
      avatar: persona.avatar,
      background: persona.background,
      exportedAt: Date.now(),
      version: '1.0.0',
      // Include advanced features in export
      embedding_model: persona.embedding_model,
      memory_settings: persona.memory_settings,
      mutation_settings: persona.mutation_settings,
    };
  }

  /**
   * Import a persona from JSON
   */
  async importPersona(
    personaData: PersonaExport,
    userId: string = 'default'
  ): Promise<Persona> {
    // Validate import data
    if (!personaData.name || !personaData.model || !personaData.params) {
      throw new Error('Invalid persona data: missing required fields');
    }

    // Create persona request from import data
    const createRequest: CreatePersonaRequest = {
      name: personaData.name,
      description: personaData.description,
      model: personaData.model,
      parameters: personaData.params,
      avatar: personaData.avatar,
      background: personaData.background,
      // Include advanced features from import data
      embedding_model: personaData.embedding_model,
      memory_settings: personaData.memory_settings,
      mutation_settings: personaData.mutation_settings,
    };

    // Check if persona with same name exists and add suffix if needed
    let finalName = createRequest.name;
    let counter = 1;
    while (await personaModel.getPersonaByName(finalName, userId)) {
      finalName = `${createRequest.name} (${counter})`;
      counter++;
    }
    createRequest.name = finalName;

    return await this.createPersona(createRequest, userId);
  }

  /**
   * Get personas count for a user
   */
  async getPersonasCount(userId: string = 'default'): Promise<number> {
    return await personaModel.getPersonasCount(userId);
  }

  /**
   * Get default persona parameters
   */
  getDefaultParameters() {
    return {
      temperature: 0.7,
      top_p: 0.9,
      top_k: 40,
      context_window: 4096,
      max_tokens: 1024,
      system_prompt: '',
      repeat_penalty: 1.1,
      presence_penalty: 0.0,
      frequency_penalty: 0.0,
    };
  }
}

export const personaService = new PersonaService();
