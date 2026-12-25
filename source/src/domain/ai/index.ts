/**
 * domain/ai/index.ts — Public barrel exports for the vnext Unified AI Gateway Domain.
 */

export {
  SCOPE_GUARD_PROMPT,
  SAFETY_REVIEW_PROMPT,
  resolveScopeGuardTarget,
  applyExtraPrompts,
} from './scope-guard';

export {
  PresetRateLimiter,
  PresetConcurrencyLimiter,
  createAbortError,
  defaultSleep,
  type SleepFn,
  type PresetRateLimiterOptions,
} from './limiters';

export {
  estimateTextTokens,
  estimateMessagesTokens,
  effectiveContextBudgetTokens,
  trimMessagesToContextLimit,
  type TrimMessagesOptions,
} from './token-trimmer';

export {
  ApiCallLogBuffer,
  redactEndpointToHost,
  type StartCallLogInput,
  type FinishCallLogUpdate,
  type ApiCallLogBufferOptions,
} from './call-log-buffer';

export {
  isOpencodeGoEndpoint,
  resolveOpencodeGoUsageUrl,
  fetchOpencodeGoUsage,
  type FetchOpencodeGoUsageOptions,
} from './opencode-go-usage';

export {
  ProviderResponseError,
  DEFAULT_UNIQUE_SESSION_HEADER_NAME,
  sanitizeProviderErrorText,
  isRetryableHttpStatus,
  stripManagedClientHeaders,
  applyNonPrefillSupport,
  assertSafeHttpEndpoint,
  normalizeFinishReason,
  isIncompleteFinishReason,
  parseGeminiModel,
  geminiRejectsTrailingModelTurn,
  adaptGeminiReasoningEffort,
  rewriteTrailingAssistantForGemini,
  buildOpencodeSessionHeader,
  buildUniqueSessionHeader,
  buildCustomIncludeHeaderLines,
  buildDirectModelListRequest,
  buildProtocolRequest,
  buildTavernProxyRequest,
  detectEmbeddedProviderError,
  formatFromProtocol,
  parseHeaderLines,
  parseHeaderLinesStrict,
  resolveCustomApiFormat,
  usesAnthropicApiKey,
  usesGoogleGeminiApiKey,
  extractUsageMetadata,
  parseProtocolJsonResponse,
  parseProtocolSseStream,
  type ProviderResponseErrorOptions,
  type ProtocolRequestOptions,
  type TavernProxyRequestOptions,
  type ProtocolRequest,
  type ParsedProtocolResponse,
  type ParsedGeminiModel,
  type ParseProtocolResponseOptions,
  type ParseSseStreamOptions,
} from './protocol-adapter';

export {
  AiGatewayService,
  type AiGatewayOptions,
  type AiCallLogStartEvent,
  type AiCallLogFinishEvent,
} from './ai-gateway';
