import type { AcuV2ApiMode, AcuV2ApiPreset } from '../stores/api-preset-store';
import { SCOPE_GUARD_TARGET_KEYS, type ScopeGuardTarget } from '../../domain/contracts';
import { normalizeExtraPromptsConfig } from '../../domain/settings/api-preset-manager';

export type ApiSendChannel_ACU = 'tavern' | 'direct';

export type ExtraPromptsTargetMap_ACU = Record<ScopeGuardTarget, boolean>;

export interface ExtraPromptsConfig_ACU {
  scopeGuard: ExtraPromptsTargetMap_ACU;
  safetyReview: ExtraPromptsTargetMap_ACU;
}

const API_PROMPT_POST_PROCESSING_DEFAULT_ACU = 'strict';
const DEFAULT_UNIQUE_SESSION_HEADER_NAME_ACU = 'x-unbirthdb-session';

const VALID_PROMPT_POST_PROCESSING = new Set([
  '',
  'strict',
  'merge',
  'semi',
  'single',
  'merge_tools',
  'semi_tools',
  'strict_tools',
  'single_tools',
]);

const VALID_REASONING_EFFORTS = [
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

const VALID_API_FORMATS = [
  'openai_compat',
  'openai_responses',
  'claude_messages',
  'gemini_interactions',
  'gemini_generate_content',
] as const;

function normalizePromptPostProcessing(raw: unknown): string {
  if (raw === '') return '';
  if (typeof raw !== 'string') return API_PROMPT_POST_PROCESSING_DEFAULT_ACU;
  const value = raw.trim();
  if (VALID_PROMPT_POST_PROCESSING.has(value)) return value;
  return API_PROMPT_POST_PROCESSING_DEFAULT_ACU;
}

function normalizeApiSendChannel(raw: unknown): ApiSendChannel_ACU {
  return raw === 'direct' ? 'direct' : 'tavern';
}

function normalizeContextLimitTokens(raw: unknown): number | undefined {
  if (raw === '' || raw === null || raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  return Math.max(1, Math.floor(num));
}

function normalizePresetMaxConcurrency(raw: unknown): number | undefined {
  if (raw === '' || raw === null || raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  return Math.max(1, Math.floor(num));
}

function normalizeUniqueSessionHeaderName(raw: unknown): string {
  const value = String(raw ?? '').trim().toLowerCase();
  if (!value) return '';
  return /^[a-z0-9_-]+$/i.test(value) ? value : '';
}

function createEmptyTargetMap(): ExtraPromptsTargetMap_ACU {
  return {
    fill: false,
    plot: false,
    continuation: false,
    agent: false,
    optimize: false,
    template: false,
    summary: false,
    worldbook: false,
    tokenSavings: false,
  };
}

function createDefaultExtraPromptsConfig(): ExtraPromptsConfig_ACU {
  return {
    scopeGuard: createEmptyTargetMap(),
    safetyReview: createEmptyTargetMap(),
  };
}

function normalizeUiExtraPromptsConfig(raw: unknown): ExtraPromptsConfig_ACU {
  const normalized = normalizeExtraPromptsConfig(raw);
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawScope = record.scopeGuard && typeof record.scopeGuard === 'object' && !Array.isArray(record.scopeGuard)
    ? (record.scopeGuard as Record<string, unknown>)
    : null;
  const rawSafety = record.safetyReview && typeof record.safetyReview === 'object' && !Array.isArray(record.safetyReview)
    ? (record.safetyReview as Record<string, unknown>)
    : null;

  const toMap = (
    rawMap: Record<string, unknown> | null,
    normalizedList: readonly ScopeGuardTarget[],
  ): ExtraPromptsTargetMap_ACU => {
    const out = createEmptyTargetMap();
    const set = new Set<ScopeGuardTarget>(normalizedList);
    for (const key of SCOPE_GUARD_TARGET_KEYS) {
      if (rawMap && Object.prototype.hasOwnProperty.call(rawMap, key) && typeof rawMap[key] === 'boolean') {
        out[key] = rawMap[key] === true;
      } else {
        out[key] = set.has(key);
      }
    }
    return out;
  };

  return {
    scopeGuard: toMap(rawScope, normalized.scopeGuardTargets),
    safetyReview: toMap(rawSafety, normalized.safetyReviewTargets),
  };
}

export interface ApiPresetDraft {
  name: string;
  apiMode: AcuV2ApiMode;
  url: string;
  apiKey: string;
  model: string;
  max_tokens: number;
  contextLimitTokens: number | '';
  maxConcurrency: number | '';
  temperature: number;
  bodyParams: string;
  excludeBodyParams: string;
  requestHeaders: string;
  nonPrefillSupport: boolean;
  streamingEnabled?: boolean;
  reasoningEffort?: string;
  publicServiceMode: boolean;
  jsonFormatOutput: boolean;
  customApiFormat: string;
  promptPostProcessing: string;
  preserveMultipleSystem: boolean;
  sendChannel: ApiSendChannel_ACU;
  extraPrompts: ExtraPromptsConfig_ACU;
  uniqueSessionHeaderEnabled: boolean;
  uniqueSessionHeaderName: string;
}

export type ConnectionMode = 'custom';

export function createEmptyApiPresetDraft(): ApiPresetDraft {
  return {
    name: '',
    apiMode: 'custom',
    url: '',
    apiKey: '',
    model: '',
    max_tokens: 60000,
    contextLimitTokens: '',
    maxConcurrency: '',
    temperature: 1,
    bodyParams: '',
    excludeBodyParams: '',
    requestHeaders: '',
    nonPrefillSupport: false,
    jsonFormatOutput: false,
    streamingEnabled: false,
    reasoningEffort: 'medium',
    publicServiceMode: false,
    customApiFormat: 'openai_compat',
    promptPostProcessing: API_PROMPT_POST_PROCESSING_DEFAULT_ACU,
    preserveMultipleSystem: true,
    sendChannel: 'tavern',
    extraPrompts: createDefaultExtraPromptsConfig(),
    uniqueSessionHeaderEnabled: false,
    uniqueSessionHeaderName: '',
  };
}

export function apiPresetDraftFromPreset(preset: AcuV2ApiPreset): ApiPresetDraft {
  const cfg = preset.apiConfig as unknown as Record<string, unknown>;
  const uniqueSessionHeaderEnabled = cfg.uniqueSessionHeaderEnabled === true;
  const savedUniqueHeaderName = normalizeUniqueSessionHeaderName(cfg.uniqueSessionHeaderName);
  return {
    name: preset.name,
    apiMode: preset.apiMode,
    url: preset.apiConfig.url || '',
    apiKey: preset.apiConfig.apiKey || '',
    model: preset.apiConfig.model || '',
    max_tokens: Number(preset.apiConfig.max_tokens || 60000),
    contextLimitTokens: normalizeContextLimitTokens(cfg.contextLimitTokens) ?? '',
    maxConcurrency: normalizePresetMaxConcurrency(cfg.maxConcurrency) ?? '',
    temperature: Number(preset.apiConfig.temperature ?? 1),
    bodyParams: preset.apiConfig.bodyParams || '',
    excludeBodyParams: preset.apiConfig.excludeBodyParams || '',
    requestHeaders: preset.apiConfig.requestHeaders || '',
    nonPrefillSupport: preset.nonPrefillSupport === true,
    jsonFormatOutput: preset.jsonFormatOutput === true,
    streamingEnabled: typeof cfg.streamingEnabled === 'boolean'
      ? cfg.streamingEnabled
      : typeof preset.streamingEnabled === 'boolean'
        ? preset.streamingEnabled
        : undefined,
    reasoningEffort: typeof cfg.reasoningEffort === 'string' && cfg.reasoningEffort
      ? cfg.reasoningEffort
      : typeof preset.reasoningEffort === 'string' && preset.reasoningEffort
        ? preset.reasoningEffort
        : undefined,
    publicServiceMode: preset.publicServiceMode === true,
    customApiFormat: preset.apiConfig.customApiFormat || 'openai_compat',
    promptPostProcessing: normalizePromptPostProcessing(cfg.promptPostProcessing),
    preserveMultipleSystem: cfg.preserveMultipleSystem !== false,
    sendChannel: normalizeApiSendChannel(cfg.sendChannel),
    extraPrompts: normalizeUiExtraPromptsConfig(cfg.extraPrompts ?? preset.extraPrompts),
    uniqueSessionHeaderEnabled,
    uniqueSessionHeaderName: savedUniqueHeaderName || (uniqueSessionHeaderEnabled ? DEFAULT_UNIQUE_SESSION_HEADER_NAME_ACU : ''),
  };
}

export function apiPresetFromDraft(draft: ApiPresetDraft): AcuV2ApiPreset {
  const contextLimitTokens = normalizeContextLimitTokens(draft.contextLimitTokens);
  const maxConcurrency = normalizePresetMaxConcurrency(draft.maxConcurrency);
  const uniqueSessionHeaderEnabled = draft.uniqueSessionHeaderEnabled === true;
  const normalizedUniqueHeaderName = normalizeUniqueSessionHeaderName(draft.uniqueSessionHeaderName);
  const reasoningEffort = typeof draft.reasoningEffort === 'string'
    && (VALID_REASONING_EFFORTS as readonly string[]).includes(draft.reasoningEffort)
    ? (draft.reasoningEffort as (typeof VALID_REASONING_EFFORTS)[number])
    : undefined;
  const customApiFormat = (VALID_API_FORMATS as readonly string[]).includes(draft.customApiFormat)
    ? (draft.customApiFormat as (typeof VALID_API_FORMATS)[number])
    : 'openai_compat';

  const apiConfig: Record<string, unknown> = {
    url: draft.url.trim(),
    apiKey: draft.apiKey,
    model: draft.model.trim(),
    max_tokens: Math.max(1, Math.floor(Number(draft.max_tokens) || 60000)),
    ...(contextLimitTokens !== undefined ? { contextLimitTokens } : {}),
    ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
    temperature: Number.isFinite(Number(draft.temperature))
      ? Math.min(2, Math.max(0, Number(draft.temperature)))
      : 1,
    bodyParams: draft.bodyParams || '',
    excludeBodyParams: draft.excludeBodyParams || '',
    requestHeaders: draft.requestHeaders || '',
    ...(draft.streamingEnabled === true || draft.streamingEnabled === false
      ? { streamingEnabled: draft.streamingEnabled }
      : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    customApiFormat,
    promptPostProcessing: normalizePromptPostProcessing(draft.promptPostProcessing),
    preserveMultipleSystem: draft.preserveMultipleSystem !== false,
    sendChannel: normalizeApiSendChannel(draft.sendChannel),
    extraPrompts: normalizeUiExtraPromptsConfig(draft.extraPrompts),
    ...(uniqueSessionHeaderEnabled ? { uniqueSessionHeaderEnabled: true } : {}),
    ...(normalizedUniqueHeaderName && normalizedUniqueHeaderName !== DEFAULT_UNIQUE_SESSION_HEADER_NAME_ACU
      ? { uniqueSessionHeaderName: normalizedUniqueHeaderName }
      : {}),
  };

  return {
    name: draft.name.trim(),
    apiMode: draft.apiMode,
    apiConfig: apiConfig as unknown as AcuV2ApiPreset['apiConfig'],
    nonPrefillSupport: draft.nonPrefillSupport === true,
    jsonFormatOutput: draft.jsonFormatOutput === true,
    publicServiceMode: draft.publicServiceMode === true,
  };
}
