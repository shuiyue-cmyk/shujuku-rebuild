import { callAIWithResolvedPreset_ACU, type AiUsageMetadata_ACU } from '../ai/api-call';
import type { ContinuationResolvedApiPreset_ACU } from './api-preset';
import { ContinuationValidationError_ACU, type ContinuationAgentApiPresetRole_ACU, type ContinuationInternalAiRequestIdentity_ACU } from './model';
import {
  beginContinuationInternalAiMainApiInvocation_ACU,
  beginContinuationInternalAiRequest_ACU,
  endContinuationInternalAiMainApiInvocation_ACU,
  settleContinuationInternalAiRequest_ACU,
} from './internal-ai-events';

export type { AiUsageMetadata_ACU };

export interface ContinuationInternalAiCallOptions_ACU {
  promptCacheEnabled?: boolean;
  cacheScope?: string;
  onUsage?: (usage: AiUsageMetadata_ACU) => void;
  minOutputTokens?: number;
  needsJsonFormat?: boolean;
}

export const CONTINUATION_ROLE_OUTPUT_TOKEN_FLOORS_ACU: Readonly<Record<ContinuationAgentApiPresetRole_ACU, number>> = {
  main: 4096,
  outline: 8192,
  arcArchitect: 8192,
  maintainer: 8192,
  mainlinePlanner: 4096,
  beatPlanner: 4096,
  reviewer: 4096,
  finalReviewer: 4096,
  webResearcher: 8192,
  instructionComposer: 4096,
  requirementsMaintainer: 4096,
};

function fnv1aHex_ACU(input: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

const PROMPT_CACHE_KEY_NAMESPACE_ACU = 'acu-cont-v2';
const PROMPT_CACHE_KEY_MAX_LENGTH_ACU = 64;

function buildPromptCacheKey_ACU(
  identity: ContinuationInternalAiRequestIdentity_ACU,
  scope: string,
  preset: ContinuationResolvedApiPreset_ACU,
): string {
  const chatHash = fnv1aHex_ACU(identity.chatIdentity);
  const scopeHash = fnv1aHex_ACU(scope);
  const routeHash = fnv1aHex_ACU(JSON.stringify([
    preset.apiMode,
    preset.apiConfig.model,
    preset.apiConfig.url,
  ]));
  const key = `${PROMPT_CACHE_KEY_NAMESPACE_ACU}-${chatHash}-${scopeHash}-${routeHash}`;
  if (key.length > PROMPT_CACHE_KEY_MAX_LENGTH_ACU || !/^[A-Za-z0-9_-]+$/.test(key)) {
    throw new Error('内部 AI 缓存路由键不符合长度或字符约束。');
  }
  return key;
}

function buildContinuationSessionNamespace_ACU(
  identity: ContinuationInternalAiRequestIdentity_ACU,
  scope: string,
): string {
  const safeScope = String(scope || 'cont').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'cont';
  return `cont-${safeScope}-${fnv1aHex_ACU(identity.chatIdentity)}`;
}

export function formatAgentUsageLabel_ACU(usage: AiUsageMetadata_ACU): string {
  const compact = (value: number | undefined): string => (
    value === undefined ? '未报告' : value < 1000 ? String(value) : `${(value / 1000).toFixed(1)}k`
  );
  const parts = [
    `输入 ${compact(usage.promptTokens)}`,
    `输出 ${compact(usage.completionTokens)}`,
  ];
  if (usage.cachedTokens !== undefined) parts.splice(1, 0, `缓存读取 ${compact(usage.cachedTokens)}`);
  if (usage.cacheWriteTokens !== undefined) parts.push(`缓存写入 ${compact(usage.cacheWriteTokens)}`);
  return parts.join(' · ');
}

export async function callContinuationInternalAi_ACU(
  messages: Array<{ role: string; content: string }>,
  preset: ContinuationResolvedApiPreset_ACU,
  identity: ContinuationInternalAiRequestIdentity_ACU,
  signal?: AbortSignal | null,
  options?: ContinuationInternalAiCallOptions_ACU,
): Promise<string | null> {
  beginContinuationInternalAiRequest_ACU(identity);
  const cacheEnabled = options?.promptCacheEnabled === true;
  const extras = {
    ...(cacheEnabled ? { promptCacheKey: buildPromptCacheKey_ACU(identity, options?.cacheScope || identity.source, preset) } : {}),
    ...(options?.minOutputTokens ? { minOutputTokens: options.minOutputTokens } : {}),
    ...(options?.needsJsonFormat === true ? { needsJsonFormat: true } : {}),
    sessionNamespace: buildContinuationSessionNamespace_ACU(identity, options?.cacheScope || identity.source),
  };
  try {
    return await callAIWithResolvedPreset_ACU(
      messages,
      preset,
      signal,
      {
        beforeMainApiCall: () => beginContinuationInternalAiMainApiInvocation_ACU(identity.requestId),
        afterMainApiCall: () => endContinuationInternalAiMainApiInvocation_ACU(identity.requestId),
        ...(options?.onUsage ? { onUsage: options.onUsage } : {}),
      },
      Object.keys(extras).length ? extras : undefined,
    );
  } finally {
    settleContinuationInternalAiRequest_ACU(identity.requestId);
  }
}

export interface ContinuationInternalAiRetryOptions_ACU {
  transportRetries: number;
  retryDelaySeconds: number;
  wait?: (ms: number) => Promise<void>;
  isCurrent?: () => boolean;
  transportBudget?: { remaining: number };
}

function defaultWait_ACU(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function isRetryableContinuationTransportError_ACU(error: unknown): boolean {
  if (error instanceof ContinuationValidationError_ACU) return false;
  if ((error as { name?: unknown } | null | undefined)?.name === 'AbortError') return false;
  const status = Number((error as { status?: unknown } | null | undefined)?.status);
  if (Number.isFinite(status) && status > 0) return status === 408 || status === 429 || (status >= 500 && status <= 599);
  return true;
}

export async function callContinuationInternalAiWithRetry_ACU<T>(
  invoke: () => Promise<T>,
  options: ContinuationInternalAiRetryOptions_ACU,
): Promise<T> {
  const wait = options.wait ?? defaultWait_ACU;
  const retries = Math.max(0, Math.floor(options.transportRetries));
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (options.transportBudget) {
      if (options.transportBudget.remaining <= 0) {
        throw lastError ?? new Error('内部 AI 调用预算已耗尽');
      }
      options.transportBudget.remaining -= 1;
    }
    try {
      return await invoke();
    } catch (error) {
      lastError = error;
      if (attempt >= retries || !isRetryableContinuationTransportError_ACU(error)) throw error;
      await wait(Math.max(0, options.retryDelaySeconds) * 1000);
      if (options.isCurrent && !options.isCurrent()) throw error;
    }
  }
  throw lastError;
}
