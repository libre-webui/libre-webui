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

import type { SessionDescription } from '@/utils/sessionTransport';

export interface ToolActivity {
  toolCallId: string;
  name: string;
  phase: string; // 'start' | 'update' | 'result'
  startedAt: number;
}

export type ChatToolCallStatus =
  | 'awaiting_approval'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'denied'
  | 'cancelled';

/** A native tool call executed within one assistant turn. */
export interface ChatToolCall {
  id: string;
  name: string;
  arguments: string;
  source: 'builtin' | 'openapi' | 'mcp';
  serverId?: string;
  serverName?: string;
  sideEffect: boolean;
  status: ChatToolCallStatus;
  startedAt?: number;
  finishedAt?: number;
  error?: string;
  resultPreview?: string;
  isError?: boolean;
}

/** A side-effecting tool call waiting for the user's decision. */
export interface ChatToolApprovalRequest {
  approvalId: string;
  messageId: string;
  toolCall: ChatToolCall;
  expiresAt: number;
}

export interface GenerationStatistics {
  total_duration?: number; // Total time in nanoseconds
  load_duration?: number; // Model load time in nanoseconds
  prompt_eval_count?: number; // Number of tokens in the prompt
  prompt_eval_duration?: number; // Time spent evaluating prompt in nanoseconds
  eval_count?: number; // Number of tokens generated
  eval_duration?: number; // Time spent generating in nanoseconds
  tokens_per_second?: number; // Calculated tokens/second
  created_at?: string; // Timestamp from Ollama
  model?: string; // Model used for generation
  thinking_duration_ms?: number; // Wall-clock time of the reasoning phase, measured client-side
}

export interface Artifact {
  id: string;
  type:
    'html' | 'react' | 'svg' | 'mermaid' | 'chart' | 'code' | 'text' | 'json';
  title: string;
  content: string;
  language?: string; // For code artifacts
  description?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  thinking?: string;
  timestamp: number;
  model?: string;
  providerMetadata?: Record<string, unknown>;
  images?: string[]; // Base64 encoded images for multimodal support
  statistics?: GenerationStatistics; // Generation statistics from Ollama
  artifacts?: Artifact[]; // Artifacts associated with this message
  // Branching support
  parentId?: string; // ID of the original message this is a variant of
  branchIndex?: number; // Index within branch group (0 = original)
  isActive?: boolean; // Whether this is the active variant
  siblingCount?: number; // Total number of variants (including this one)
  rating?: number; // User feedback: 1 = liked, -1 = disliked
}

export interface ChatSession {
  id: string;
  title: string;
  messages: ChatMessage[];
  model: string;
  providerType?: ChatProviderType | null;
  providerId?: string | null;
  createdAt: number;
  updatedAt: number;
  personaId?: string | null;
  isPrivate?: boolean; // Private sessions are not saved to backend
  archived?: boolean; // Hidden from the sidebar until unarchived
  settings?: ChatSessionSettings; // Per-chat overrides applied over global defaults
  folderId?: string | null; // Optional folder this chat lives in
  pinned?: boolean; // Kept in the sidebar's Pinned group
  /** Present when the session belongs to someone else and is shared with us. */
  shared?: { ownerUserId: string; permission: 'read' | 'write' };
}

export interface PromptQueueEntry {
  id: string;
  content: string;
}

export interface ChatSessionSettings {
  generationOptions?: Partial<GenerationOptions>;
  knowledgeCollectionIds?: string[]; // Collections whose documents join this chat's context
  /** False opts this chat out of server-wide context compaction. */
  compaction?: boolean;
  /** True sends full document content instead of retrieved excerpts. */
  fullDocumentContext?: boolean;
  /** Prompts queued while a generation runs, sent in order afterwards. */
  promptQueue?: PromptQueueEntry[];
  /** Provenance of a whole-chat fork. */
  forkedFrom?: {
    sessionId: string;
    messageId?: string;
    title?: string;
    forkedAt: number;
  };
  /** The questions a decision model answers about each message. */
  decisionQuestions?: DecisionQuestions;
}

/** One question for a decision model. */
export type DecisionQuestion =
  | {
      type: 'choice';
      instructions: string;
      /** Option name to its description; null leaves the bare name. */
      criteria: Record<string, string | null>;
    }
  | {
      type: 'noul';
      instructions: string;
      criteria?: { true?: string; false?: string };
    }
  | {
      type: 'score';
      instructions: string;
      /** Levels from the lowest (score 0) to the highest. */
      criteria: string[];
    };

export type DecisionQuestions = Record<string, DecisionQuestion>;

export type DecisionAnswer =
  | {
      type: 'choice';
      choice: string;
      probabilities: Record<string, number>;
      confidence?: number;
    }
  | { type: 'noul'; noul: number; confidence?: number }
  | {
      type: 'score';
      score: number;
      legend: Record<string, string>;
      probabilities: Record<string, number>;
      confidence?: number;
    }
  | { type: 'refusal' };

/** What a decision model's chat reply carries in its provider metadata. */
export type DecisionReplyMetadata =
  | { kind: 'state' | 'cleared' }
  | {
      kind: 'answers';
      mode: 'questions' | 'interactive';
      model: string;
      provider: string;
      questions: DecisionQuestions;
      answers: Record<string, DecisionAnswer>;
      usage?: {
        inputTokens?: number;
        outputTokens?: number;
        cachedTokens?: number;
        costUsd?: number;
      };
    };

/** A decision model as GET /api/decisions/models lists it. */
export interface DecisionModelEntry {
  id: string;
  providerType: 'ollama' | 'plugin';
  providerId?: string;
  providerName: string;
  images?: boolean;
}

export interface SessionFolder {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
}

export interface Note {
  id: string;
  title: string;
  content: string;
  pinned?: boolean;
  createdAt: number;
  updatedAt: number;
  /** Present when the note belongs to someone else and is shared with us. */
  shared?: { ownerUserId: string; permission: 'read' | 'write' };
}

export interface NoteRevision {
  id: string;
  noteId: string;
  title: string;
  content: string;
  createdAt: number;
}

export interface NoteAttachment {
  id: string;
  noteId: string;
  filename: string;
  contentType: string;
  size: number;
  createdAt: number;
}

export type AutomationTrigger =
  /**
   * Fires when an in-app notification of `event` reaches the owner, with an
   * optional case-insensitive substring test against the title. Event
   * triggers have no schedule, so they never produce a next-run time.
   */
  | { kind: 'event'; event: NotificationType; match?: string }
  | { kind: 'once'; at: number }
  | { kind: 'hourly'; minute: number; startHour?: number; endHour?: number }
  | { kind: 'daily'; hour: number; minute: number }
  | { kind: 'weekly'; dayOfWeek: number; hour: number; minute: number }
  | { kind: 'monthly'; dayOfMonth: number; hour: number; minute: number }
  | {
      kind: 'yearly';
      month: number;
      dayOfMonth: number;
      hour: number;
      minute: number;
    };

export interface CalendarEvent {
  id: string;
  title: string;
  notes?: string;
  startAt: number;
  endAt?: number;
  allDay: boolean;
  recurrence?: AutomationTrigger;
  /** Named calendar this event belongs to; absent = the default calendar. */
  calendarId?: string;
  /** Minutes before the start when an in-app reminder fires. */
  reminderMinutes?: number;
  createdAt: number;
  updatedAt: number;
  /** Present on server-expanded occurrences of a recurring event. */
  baseEventId?: string;
  /** Present on events from a calendar shared with us. */
  shared?: { ownerUserId: string; permission: 'read' | 'write' };
}

export interface Calendar {
  id: string;
  name: string;
  color?: string;
  createdAt: number;
  updatedAt: number;
  /** Present when the calendar belongs to someone else and is shared with us. */
  shared?: { ownerUserId: string; permission: 'read' | 'write' };
}

export type ChannelType = 'public' | 'private' | 'dm';
export type ChannelRole = 'owner' | 'member';

export interface Channel {
  id: string;
  type: ChannelType;
  name: string;
  description?: string;
  createdBy?: string | null;
  createdAt: number;
  updatedAt: number;
  archivedAt?: number;
}

export interface ChannelSummary extends Channel {
  role?: ChannelRole;
  isMember: boolean;
  memberCount?: number;
  unreadCount?: number;
  latestMessageAt?: number | null;
  lastReadAt?: number;
  dmPeer?: { userId: string; username: string };
}

export interface ChannelMember {
  userId: string;
  username: string;
  role: ChannelRole;
  joinedAt: number;
}

export interface ChannelReaction {
  emoji: string;
  count: number;
  mine: boolean;
}

export interface ChannelAttachment {
  id: string;
  filename: string;
  contentType: string;
  size: number;
}

export interface ChannelMessage {
  id: string;
  channelId: string;
  parentId?: string;
  authorKind: 'user' | 'model';
  model?: string;
  author?: { userId: string; username: string } | null;
  content: string;
  createdAt: number;
  updatedAt: number;
  editedAt?: number;
  deleted?: boolean;
  pinnedAt?: number;
  replyCount?: number;
  reactions?: ChannelReaction[];
  attachments?: ChannelAttachment[];
  pending?: boolean;
  error?: string;
  /** Bounded summaries of the tools an @model reply ran, if any. */
  toolCalls?: ChatToolCall[];
}

export type NotificationType =
  | 'channel-mention'
  | 'channel-dm'
  | 'channel-invite'
  | 'share'
  | 'automation-failed'
  | 'calendar-reminder'
  | 'media-ready'
  | 'media-failed'
  | 'budget-alert'
  | 'work-run-finished'
  | 'work-run-attention'
  | 'work-takeover'
  | 'work-approval'
  | 'system';

export interface AppNotification {
  id: string;
  type: NotificationType;
  title: string;
  body?: string;
  href?: string;
  createdAt: number;
  readAt?: number;
}

export type AutomationNotify = 'app' | 'off';
export type AutomationStatus = 'active' | 'paused';
export type AutomationRunStatus = 'queued' | 'running' | 'succeeded' | 'failed';

export type AutomationTarget = 'chat' | 'work';

export interface Automation {
  id: string;
  name: string;
  instructions: string;
  triggers: AutomationTrigger[];
  /** `providerType[:providerId]`; absent means Auto. */
  provider?: string;
  model?: string;
  notify: AutomationNotify;
  status: AutomationStatus;
  target?: AutomationTarget;
  /** Named Work policy applied when the target is 'work'. */
  workPolicyId?: string;
  /** Existing Work task (agent) each fire runs inside; absent = new task per fire. */
  workTaskId?: string;
  nextRunAt?: number;
  lastRunAt?: number;
  /** True when an inbound webhook secret is set for this automation. */
  webhookEnabled?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface AutomationRun {
  id: string;
  automationId: string;
  scheduledFor: number;
  startedAt?: number;
  finishedAt?: number;
  status: AutomationRunStatus;
  sessionId?: string;
  /** The Work task a 'work'-target run created. */
  workTaskId?: string;
  error?: string;
  seen: boolean;
  createdAt: number;
}

export type ChatProviderType = 'ollama' | 'plugin' | 'agent';

export interface ChatModelSelection {
  model: string;
  providerType?: ChatProviderType | null;
  providerId?: string | null;
}

export interface OllamaModel {
  name: string;
  model?: string;
  size: number;
  digest: string;
  modified_at: string;
  expires_at?: string;
  size_vram?: number;
  details?: {
    parent_model?: string;
    format?: string;
    family?: string;
    families?: string[];
    parameter_size?: string;
    quantization_level?: string;
  };
  // Plugin-specific fields
  isPlugin?: boolean;
  pluginId?: string;
  pluginName?: string;
  // Persona-specific fields
  isPersona?: boolean;
  personaName?: string;
  personaDescription?: string;
  // Agent-CLI fields (installed coding agents exposed as chat models)
  isAgent?: boolean;
  agentName?: string;
  /** CLI id shared by every entry of one agent CLI; the chat providerId. */
  agentId?: string;
  isLegacySelection?: boolean;
  isUnavailable?: boolean;
  /** Why an unavailable entry cannot be used, when the server said. */
  unavailableReason?: string;
  /**
   * Tokens the model can hold, when that is known. Ollama reports it through
   * the model's own defaults; provider models carry whatever their listing
   * published.
   */
  contextLength?: number;
  /**
   * Whether the model reasons, when the provider's listing or its family
   * says. Absent means unknown, and unknown keeps the thinking control
   * offered — the same fail-open rule Ollama models follow.
   */
  reasoningSupport?: boolean;
  /**
   * A decision model: it answers typed questions with probabilities through
   * its decision API and never writes text.
   */
  isDecision?: boolean;
  /** Whether the decision model reads images, when that is known. */
  decisionImages?: boolean;
}

/** How hard a model should think: off, on, or one of the named levels. */
export type ThinkingLevel = 'low' | 'medium' | 'high' | 'xhigh';
export type ThinkingPreference = boolean | ThinkingLevel;

export interface GenerationOptions {
  // Core parameters
  temperature?: number; // 0.0-2.0, default 0.8
  top_p?: number; // 0.0-1.0, default 0.9
  top_k?: number; // 1-100, default 40
  min_p?: number; // 0.0-1.0, default 0.0
  typical_p?: number; // 0.0-1.0, default 0.7

  // Generation control
  num_predict?: number; // Number of tokens to predict, default 128
  seed?: number; // Random seed for reproducible outputs
  repeat_last_n?: number; // How far back to look for repetition, default 64
  repeat_penalty?: number; // Penalty for repetition, default 1.1
  presence_penalty?: number; // Penalty for token presence, default 0.0
  frequency_penalty?: number; // Penalty for token frequency, default 0.0
  penalize_newline?: boolean; // Penalize newlines, default true

  // Context and processing
  num_ctx?: number; // Context window size, default 2048
  num_batch?: number; // Batch size for processing, default 512
  num_keep?: number; // Number of tokens to keep from prompt

  // Advanced options
  stop?: string[]; // Stop sequences
  numa?: boolean; // Enable NUMA support
  num_thread?: number; // Number of threads to use
  num_gpu?: number; // Number of GPU layers
  main_gpu?: number; // Main GPU to use
  use_mmap?: boolean; // Use memory mapping

  // Model behavior
  format?: string | Record<string, unknown>; // Response format (json, etc.)
  raw?: boolean; // Skip prompt templating
  keep_alive?: string; // Keep model in memory duration

  /**
   * How hard the model should think before answering. Unset leaves the choice
   * to the provider; the server translates the rest into whatever the provider
   * behind the model expects. `null` clears a stored setting, which a missing
   * key cannot do once one has been saved.
   */
  think?: ThinkingPreference | null;
}

export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  message?: string;
  code?: string;
}

export interface WebSocketMessage {
  type:
    | 'connected'
    | 'user_message'
    | 'assistant_chunk'
    | 'assistant_complete'
    | 'assistant_cancelled'
    | 'tool_status'
    | 'error';
  data: unknown;
}

export interface Theme {
  mode: 'light' | 'dark' | 'amoled' | 'celestial';
  adaptToAccent?: boolean;
  accent?:
    | 'violet'
    | 'blue'
    | 'cyan'
    | 'teal'
    | 'emerald'
    | 'amber'
    | 'rose'
    | 'slate'
    | 'custom';
  customAccent?: string;
}

export interface TTSSettings {
  enabled: boolean;
  autoPlay: boolean;
  model: string;
  voice: string;
  voiceProfileId?: string;
  speed: number;
  pluginId?: string;
  streamSentences?: boolean; // Generate phrase-aware batches ahead for continuous playback
}

export interface ImageGenSettings {
  enabled: boolean;
  model: string;
  size: string;
  quality: string;
  style: string;
  pluginId?: string;
}

// Generated image for gallery
export interface GeneratedImage {
  id: string;
  userId: string;
  prompt: string;
  model: string;
  imageData: string; // base64 data URL
  size?: string;
  quality?: string;
  createdAt: number;
}

export type GeneratedMediaKind = 'image' | 'video' | 'audio';

export interface GeneratedMedia {
  id: string;
  userId: string;
  kind: GeneratedMediaKind;
  prompt: string;
  model: string;
  pluginId?: string;
  mediaData: string;
  mimeType: string;
  size?: string;
  quality?: string;
  metadata?: Record<string, unknown>;
  createdAt: number;
}

export interface TitleSettings {
  autoTitle: boolean;
  taskModel: string;
  taskProviderType?: ChatProviderType | null;
  taskProviderId?: string | null;
}

export interface EmailNotificationPreferences {
  channelMentions: boolean;
  automationRuns: boolean;
}

/**
 * The composer's saved tool selection. It lists what the user turned off, so
 * tools and servers added later start selected.
 */
export interface ComposerToolsPreference {
  enabled: boolean;
  disabledBuiltinTools: string[];
  disabledServerIds: string[];
}

export interface UserPreferences {
  theme: Theme;
  defaultModel: string;
  defaultProviderType?: ChatProviderType | null;
  defaultProviderId?: string | null;
  visionModel?: string;
  visionProviderType?: ChatProviderType | null;
  visionProviderId?: string | null;
  systemMessage: string;
  generationOptions: GenerationOptions;
  /**
   * Per-model overrides, keyed by model name. Anything set here wins over both
   * the global options above and what the model's own modelfile recommends.
   */
  modelGenerationOptions?: Record<string, Partial<GenerationOptions>>;
  embeddingSettings: {
    enabled: boolean;
    model: string;
    chunkSize: number;
    chunkOverlap: number;
    similarityThreshold: number;
  };
  ttsSettings?: TTSSettings;
  imageGenSettings?: ImageGenSettings;
  titleSettings?: TitleSettings;
  showUsername: boolean; // If true, show username in chat; if false, show "you"
  showFollowUpSuggestions?: boolean; // Suggest follow-up messages after responses
  autoOpenArtifactPanel?: boolean; // Open the artifact panel when a response generates one
  hapticFeedbackEnabled?: boolean; // Android Vibration API; unsupported platforms no-op
  wideMode?: boolean; // Content columns and pages use the whole window width
  showToolActivity?: boolean; // Show tool call cards in chats; off keeps only running, failed and denied calls
  composerTools?: ComposerToolsPreference; // Tool picker selection, kept across chats and sessions
  workRemoteProviderDisclosureDismissed: boolean;
  emailNotifications?: EmailNotificationPreferences;
  backgroundSettings?: {
    enabled: boolean;
    imageUrl: string;
    blurAmount: number;
    opacity: number;
    effect?: 'dither' | 'original' | 'blur';
  };
}

// Additional types for API calls
export interface ChatGenerationOptions {
  temperature?: number;
  top_p?: number;
  top_k?: number;
  num_predict?: number;
  stop?: string[];
  format?: string | Record<string, unknown>;
  tools?: Record<string, unknown>[];
  think?: boolean;
  keep_alive?: string;
}

export interface StreamingCallbacks {
  onMessage: (data: ChatMessage | { content: string; done?: boolean }) => void;
  onError?: (error: Error) => void;
  onComplete?: () => void;
}

export interface ModelCreatePayload {
  name?: string; // For model name when creating
  model: string;
  modelfile?: string; // For Ollama modelfile content
  from?: string;
  files?: Record<string, string>;
  adapters?: Record<string, string>;
  template?: string;
  license?: string | string[];
  system?: string;
  parameters?: Record<string, unknown>;
  messages?: Record<string, unknown>[];
  stream?: boolean;
  quantize?: string;
}

export interface EmbeddingPayload {
  model: string;
  input?: string | string[];
  prompt?: string; // Legacy embedding API support
  truncate?: boolean;
  options?: Record<string, unknown>;
  keep_alive?: string;
}

export interface EmbeddingResponse {
  embeddings: number[][];
}

export interface RunningModel {
  name: string;
  model: string;
  size: number;
  digest: string;
  details?: Record<string, unknown>;
  expires_at?: string;
  size_vram?: number;
}

// Plugin system types
export interface PluginAuthConfig {
  header: string; // e.g., "x-api-key", "Authorization"
  prefix?: string; // e.g., "Bearer ", "Token "
  key_env: string; // Environment variable name
}

export type PluginApiMode = 'chat_completions' | 'responses';

export type PluginVariableType = 'string' | 'number' | 'boolean' | 'select';

export interface PluginVariableDefinition {
  name: string;
  type: PluginVariableType;
  label: string;
  description?: string;
  default?: string | number | boolean;
  required?: boolean;
  sensitive?: boolean;
  options?: string[]; // for 'select' type
  min?: number; // for 'number' type
  max?: number; // for 'number' type
}

export type PluginType =
  | 'completion'
  | 'embedding'
  | 'chat'
  | 'stt'
  | 'tts'
  | 'image'
  | 'audio'
  | 'video'
  | 'decision';

export type PluginCapabilityType =
  | 'completion'
  | 'embedding'
  | 'image'
  | 'stt'
  | 'tts'
  | 'audio'
  | 'video'
  | 'decision';

export interface PluginCapability {
  endpoint?: string;
  models_endpoint?: string;
  endpoint_variable?: string;
  model_map?: string[];
  config?: {
    endpoint_variable?: string;
    [key: string]: unknown;
  };
}

export type PluginCapabilities = Partial<
  Record<PluginCapabilityType, PluginCapability>
>;

export interface Plugin {
  id: string;
  name: string;
  type: PluginType;
  endpoint: string;
  api_mode?: PluginApiMode;
  base_url?: string;
  api_path?: string;
  auth: PluginAuthConfig;
  model_map: string[];
  /** Context window per model, where the provider publishes one. */
  model_context?: Record<string, number>;
  /** Whether each model reasons, where that is knowable; absent is unknown. */
  model_reasoning?: Record<string, boolean>;
  capabilities?: PluginCapabilities;
  variables?: PluginVariableDefinition[];
  active?: boolean;
  created_at?: number;
  updated_at?: number;
}

export interface PluginStatus {
  id: string;
  active: boolean;
  available: boolean;
  last_used?: number;
}

// Document and RAG types
export type DocumentFileType =
  | 'pdf'
  | 'txt'
  | 'md'
  | 'html'
  | 'code'
  | 'docx'
  | 'pptx'
  | 'xlsx'
  | 'csv'
  | 'image'
  | 'audio';

export interface DocumentSummary {
  id: string;
  filename: string;
  fileType: DocumentFileType;
  size: number;
  sessionId?: string;
  collectionId?: string;
  uploadedAt: number;
  /** Length of the extracted text, for context-size estimates. */
  contentChars?: number;
  /** Present when the async extraction pipeline reported an outcome. */
  processingStatus?: 'queued' | 'completed' | 'failed';
  processingError?: string;
}

export interface KnowledgeCollection {
  id: string;
  name: string;
  /** Present when the collection belongs to someone else and is shared with us. */
  shared?: { ownerUserId: string; permission: 'read' | 'write' };
  createdAt: number;
  updatedAt: number;
  documentCount?: number;
}

export interface DocumentDetail extends DocumentSummary {
  content: string;
}

export interface DocumentChunk {
  id: string;
  documentId: string;
  content: string;
  chunkIndex: number;
  startChar: number;
  endChar: number;
  filename?: string; // Added for context in search results
  embedding?: number[]; // Vector embedding for semantic search
}

// User and Authentication types
export type AccountStatus = 'pending' | 'active';

export interface User {
  id: string;
  username: string;
  email: string | null;
  role: 'admin' | 'user';
  status: AccountStatus;
  approvedAt?: string | null;
  approvedBy?: string | null;
  avatar?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UserCreateRequest {
  username: string;
  email: string;
  password: string;
  role: 'admin' | 'user';
  avatar?: string | null;
}

export interface UserUpdateRequest {
  username?: string;
  email?: string | null;
  password?: string;
  role?: 'admin' | 'user';
  avatar?: string | null;
}

export interface LoginRequest {
  username: string;
  password: string;
  turnstileToken?: string;
}

export interface LoginResponse {
  user: User;
  /**
   * Present only when the server answered with a token instead of the
   * session cookie: an interface on another origin, or the desktop shell.
   */
  token?: string;
  /** Present when the server set the session cookie. */
  session?: SessionDescription;
  systemInfo: SystemInfo;
}

export interface PendingSignupResponse {
  user: User;
  approvalRequired: true;
  systemInfo: SystemInfo;
}

export type SignupResponse = LoginResponse | PendingSignupResponse;

export interface PendingApprovalSummary {
  count: number;
  latestCreatedAt: string | null;
}

/** Who may use the embedded Strands agent engine. */
export type StrandsAccessMode = 'disabled' | 'admins' | 'all-users';

export interface SystemInfo {
  requiresAuth: boolean;
  hasUsers: boolean;
  userCount: number;
  signupEnabled: boolean;
  agentCliModelsEnabled?: boolean; // Separate opt-in for installed agent chat models
  strandsAccess?: StrandsAccessMode; // Who may use the embedded Strands engine
  passkeysInUse?: boolean; // At least one passkey registered system-wide
  ollamaEnabled?: boolean; // False when the admin disabled the Ollama provider
  version?: string;
  turnstile?: {
    enabled: boolean;
    siteKey?: string;
  };
  defaultTheme?: Theme; // Administrator-chosen theme for the sign-in page and new accounts
}

// Embedding system types
export interface EmbeddingStatus {
  available: boolean;
  model: string;
  chunksWithEmbeddings: number;
  totalChunks: number;
}

// === Persona Types ===

export interface PersonaParameters {
  temperature?: number;
  top_p?: number;
  top_k?: number;
  context_window?: number;
  max_tokens?: number;
  system_prompt?: string;
  repeat_penalty?: number;
  presence_penalty?: number;
  frequency_penalty?: number;
}

// Shared type for advanced persona features to reduce duplication
export interface AdvancedFeatures {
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
  bindings?: PersonaBindings;
}

/**
 * Assistant-profile bindings: the resources a persona composes beyond its
 * model and generation parameters. Mirrors the backend shape (snake_case).
 * Every id is revalidated against the invoking user's effective permissions
 * when the persona is used, never at bind time alone.
 */
export interface PersonaBindings {
  knowledge_collection_ids?: string[];
  tool_server_ids?: string[];
  builtin_tools?: string[];
  skill_ids?: string[];
  prompt_id?: string;
  voice?: {
    plugin_id: string;
    voice: string;
  };
  /** Monotonic revision counter, incremented on every binding change. */
  version?: number;
}

export interface Persona extends AdvancedFeatures {
  id: string;
  user_id: string;
  name: string;
  description?: string;
  model: string;
  parameters: PersonaParameters;
  avatar?: string;
  background?: string;
  created_at: number;
  updated_at: number;
  is_favorite?: boolean;
  category?: string;
  /** Present when the persona belongs to someone else and is shared with us. */
  shared?: { ownerUserId: string; permission: 'read' | 'write' };
  // Advanced features (unified from legacy system)
}

export interface CreatePersonaRequest extends AdvancedFeatures {
  name: string;
  description?: string;
  model: string;
  parameters: PersonaParameters;
  avatar?: string;
  background?: string;
  // Advanced features
}

export interface UpdatePersonaRequest extends Partial<AdvancedFeatures> {
  name?: string;
  description?: string;
  model?: string;
  parameters?: PersonaParameters;
  avatar?: string;
  background?: string;
  is_favorite?: boolean;
  category?: string;
  // Advanced features
}

export interface PersonaExport extends AdvancedFeatures {
  name: string;
  description?: string;
  model: string;
  params: PersonaParameters;
  avatar?: string;
  background?: string;
  exportedAt: number;
  version: string;
  // Advanced features (include in export/import)
}

// === Persona Development Framework - Advanced Types ===

export interface EmbeddingModel {
  id: string;
  name: string;
  description: string;
  provider: 'ollama' | 'openai' | 'sentence-transformers' | 'huggingface';
  dimensions: number;
  rawModel?: string;
  isDetectedEmbedding?: boolean;
  pluginId?: string;
  pluginName?: string;
}

export interface PersonaMemoryEntry {
  id: string;
  user_id: string;
  persona_id: string;
  content: string;
  embedding?: number[];
  timestamp: number;
  context?: string;
  importance_score?: number;
}

export interface MemorySearchResult {
  entry: PersonaMemoryEntry;
  similarity_score: number;
  relevance_rank: number;
}

export interface MemoryStatus {
  status: 'active' | 'wiped' | 'backed_up';
  memory_count: number;
  last_backup?: number;
  size_mb: number;
}

export interface PersonaDNA {
  persona: Persona;
  state: Record<string, unknown>;
  memories: PersonaMemoryEntry[];
  mutation_log: Record<string, unknown>[];
  export_metadata: {
    exported_at: number;
    user_id: string;
    version: string;
    checksum: string;
  };
}
