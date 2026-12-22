/**
 * AI transport contracts: API presets, completion requests/responses, prompt
 * segments, and API call log entries.
 *
 * Persisted preset keys (customApiFormat, max_tokens, ...) mirror the stored
 * settings schema verbatim and must not be renamed.
 */

export const API_PROVIDER_TYPES = [
  'openai_compat',
  'openai_responses',
  'claude_messages',
  'gemini_interactions',
  'gemini_generate_content',
] as const;

/** Wire protocol shared by the Tavern bridge (`custom_api_format`) and direct send. */
export type ApiProviderType = (typeof API_PROVIDER_TYPES)[number];

export const API_SEND_CHANNELS = ['tavern', 'direct'] as const;
export type ApiSendChannel = (typeof API_SEND_CHANNELS)[number];

export const API_PROMPT_POST_PROCESSING_VALUES = [
  '',
  'merge',
  'semi',
  'strict',
  'single',
  'merge_tools',
  'semi_tools',
  'strict_tools',
] as const;
export type ApiPromptPostProcessing = (typeof API_PROMPT_POST_PROCESSING_VALUES)[number];

export const REASONING_EFFORTS = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'false',
  'auto',
] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

/** Feature buckets an extra prompt can be attached to. Order is the UI order. */
export const EXTRA_PROMPT_TARGET_KEYS = [
  'fill',
  'plot',
  'continuation',
  'agent',
  'optimize',
  'template',
  'summary',
  'worldbook',
  'tokenSavings',
] as const;
export type ExtraPromptTarget = (typeof EXTRA_PROMPT_TARGET_KEYS)[number];
export type ExtraPromptTargets = Record<ExtraPromptTarget, boolean>;

/** Extra prompt kinds in insertion order: scope guard first, safety review second. */
export const EXTRA_PROMPT_KINDS = ['scopeGuard', 'safetyReview'] as const;
export type ExtraPromptKind = (typeof EXTRA_PROMPT_KINDS)[number];
export type ExtraPromptsConfig = Record<ExtraPromptKind, ExtraPromptTargets>;

export const CLIENT_HEADER_PRESET_NONE = '__none__';

export const CLIENT_HEADER_PRESET_IDS = [
  'claude-code',
  'zcode',
  'codex-cli',
  'gemini-cli',
  'qwen-code',
  'roo-code',
  'opencode',
  'kilo-code',
  'grok-build',
  'mimo-code',
  'deepseek-harness',
  'openclaw',
  'open-design',
  'cline',
  'iflow',
  'cherry-studio',
  'lobehub',
  'goose',
  'continue',
  'librechat',
  'hermes-agent',
] as const;
export type ClientHeaderPresetId = (typeof CLIENT_HEADER_PRESET_IDS)[number];
/** `__none__` is the dropdown sentinel that strips all managed header keys. */
export type ClientHeaderPresetSelection = ClientHeaderPresetId | typeof CLIENT_HEADER_PRESET_NONE;

export interface ClientHeaderPreset {
  id: ClientHeaderPresetId;
  label: string;
  /** Raw `Name: Value` lines merged into `apiConfig.requestHeaders`. */
  headers: string[];
}

/** Session namespaces map to log source labels and extra-prompt targets. */
export const AI_CALL_NAMESPACES = [
  'table-fill',
  'plot',
  'agent-decision',
  'agent-skillify',
  'content-replace',
  'template-assistant',
  'summary',
  'worldbook-ai',
  'token-savings',
  'connection-test',
] as const;
export type KnownAiCallNamespace = (typeof AI_CALL_NAMESPACES)[number];
/** Continuation namespaces are dynamic and always prefixed with `cont-`. */
export type AiCallNamespace = KnownAiCallNamespace | `cont-${string}`;

/** Minimal connection descriptor used by lightweight endpoints (e.g. support assistant). */
export interface ApiEndpointConfig {
  url: string;
  apiKey: string;
  model: string;
  customApiFormat: ApiProviderType;
  sendChannel: ApiSendChannel;
  max_tokens?: number;
  temperature?: number;
}

/** Normalized persisted `apiConfig`. Unknown keys are preserved passthrough body params. */
export interface ApiConfig extends ApiEndpointConfig {
  max_tokens: number;
  /** Legacy alias written alongside `max_tokens` by the normalizer. */
  maxTokens?: number;
  temperature: number;
  bodyParams: string;
  excludeBodyParams: string;
  requestHeaders: string;
  customApiFormat: ApiProviderType;
  sendChannel: ApiSendChannel;
  promptPostProcessing: ApiPromptPostProcessing;
  preserveMultipleSystem: boolean;
  extraPrompts: ExtraPromptsConfig;
  contextLimitTokens?: number;
  maxConcurrency?: number;
  streamingEnabled?: boolean;
  reasoningEffort?: ReasoningEffort;
  uniqueSessionHeaderEnabled?: boolean;
  uniqueSessionHeaderName?: string;
  [key: string]: unknown;
}

export interface ApiPreset {
  name: string;
  apiMode: 'custom';
  apiConfig: ApiConfig;
  nonPrefillSupport?: boolean;
  publicServiceMode?: boolean;
  jsonFormatOutput?: boolean;
}

export interface ApiPresetBinding {
  presetName: string;
  updatedAt: number;
}

export type ChatMessageRole = 'system' | 'user' | 'assistant' | 'tool';

/** OpenAI-shaped tool call as carried in bridge/direct wire message history. */
export interface ChatCompletionToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

/** Wire-format chat message. Roles are lowercased before reaching the transport. */
export interface ChatCompletionMessage {
  role: ChatMessageRole;
  content: string;
  tool_calls?: ChatCompletionToolCall[];
  tool_call_id?: string;
  reasoning_content?: string;
  name?: string;
}

export interface AiToolFunctionSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  strict?: boolean;
}

export interface AiToolDefinition {
  type: 'function';
  function: AiToolFunctionSchema;
}

export type AiToolChoice =
  | 'auto'
  | 'none'
  | 'required'
  | { type: 'function'; function: { name: string } };

/** Normalized tool call; `arguments` is always a JSON string. */
export interface AiToolCall {
  id?: string;
  name: string;
  arguments: string;
}

export interface AiTokenUsage {
  promptTokens?: number;
  completionTokens?: number;
  /** Prompt-cache hits; usually included in `promptTokens`. */
  cachedTokens?: number;
  cacheWriteTokens?: number;
}

export interface AiCompletionRequest {
  messages: readonly ChatCompletionMessage[];
  /** Preset to resolve; when omitted the explicit `apiConfig` or current config is used. */
  presetName?: string;
  apiConfig?: ApiConfig;
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  stream?: boolean;
  tools?: readonly AiToolDefinition[];
  toolChoice?: AiToolChoice;
  responseFormat?: Record<string, unknown>;
  promptCacheKey?: string;
  reasoningEffort?: ReasoningEffort;
  namespace?: AiCallNamespace;
  /** Secondary session-header scope (plot task id, fill group, ...). */
  subScope?: string;
  source?: string;
  signal?: AbortSignal | null;
  includeStreamUsage?: boolean;
}

export interface AiCompletionResponse {
  text: string;
  reasoningText?: string;
  /** Always present; empty when the reply had no tool calls. */
  toolCalls: AiToolCall[];
  finishReason?: string;
  truncated?: boolean;
  usage?: AiTokenUsage;
  rawText?: string;
  model?: string;
  durationMs?: number;
  httpStatus?: number;
}

export type PromptMainSlot = 'A' | 'B' | '';

/** Persisted prompt-group segment (`role` keeps legacy casing such as SYSTEM/USER/assistant). */
export interface PromptSegment {
  role: string;
  content: string;
  deletable: boolean;
  mainSlot?: PromptMainSlot;
  isMain?: boolean;
  isMain2?: boolean;
  /** Pseudo-role prompt-group marker used by template-assistant and keyword prompts. */
  pinned?: boolean;
  enabled?: boolean;
}

export interface PromptBuildResult {
  segments: PromptSegment[];
  messages: ChatCompletionMessage[];
  removedEmptySegments?: number;
  usedTableTokens?: string[];
  droppedWorldbookKeys?: string[];
  estimatedTokens?: number;
  stillOverContextLimit?: boolean;
  toolMode?: boolean;
}

export const API_CALL_STATUSES = ['pending', 'success', 'error', 'aborted'] as const;
export type ApiCallStatus = (typeof API_CALL_STATUSES)[number];
export type ApiCallChannel = 'direct' | 'tavern';
export type ApiCallKind = 'chat' | 'models' | 'embedding' | 'rerank';

export interface ApiCallHeaderEntry {
  name: string;
  value: string;
}

export interface ApiCallMessageEntry {
  role: string;
  content: string;
  toolCalls?: AiToolCall[];
  toolCallId?: string;
}

/** Persisted API call log entry (`shujuku_v120_apiCallLog_v1` / localStorage fallback). */
export interface ApiCallLogEntry {
  id: number;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  status: ApiCallStatus;
  channel: ApiCallChannel;
  kind: ApiCallKind;
  source: string;
  presetName?: string;
  model: string;
  format?: string;
  stream: boolean;
  method: string;
  url: string;
  proxyPath?: string;
  httpStatus?: number;
  requestHeaders: ApiCallHeaderEntry[];
  requestMessages?: ApiCallMessageEntry[];
  requestBodyText?: string;
  responseText?: string;
  reasoningText?: string;
  responseToolCalls?: AiToolCall[];
  responseRawText?: string;
  error?: string;
  usage?: AiTokenUsage;
}

export interface ApiCallLogPatch {
  status?: ApiCallStatus;
  httpStatus?: number;
  responseText?: string;
  reasoningText?: string;
  responseToolCalls?: AiToolCall[];
  responseRawText?: string;
  error?: string;
  usage?: AiTokenUsage | null;
  /** Keep existing `responseRawText` unless explicitly overwritten. */
  overwriteRawText?: boolean;
  /** Allow a terminal status (e.g. aborted → error) to be refined. */
  forceStatus?: boolean;
}

export interface ApiConnectionTestResult {
  ok: boolean;
  elapsedMs: number;
  reply?: string;
  note?: string;
  status?: number;
  error?: string;
}

export interface FetchModelsResult {
  success: boolean;
  models?: string[];
  error?: string;
}
