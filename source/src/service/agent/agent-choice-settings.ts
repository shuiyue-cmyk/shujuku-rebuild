/**
 * service/agent/agent-choice-settings.ts — 世界书 Agent「决策模型」设置规整、接口解析与错误脱敏。
 *
 * 连接信息统一引用隔离档案内的决策模型 API 预设（decisionPresetId）；
 * 本模块只管理业务参数与预设解析，不保存密钥。
 */
import {
  AGENT_CHOICE_DEFAULT_BATCH_SIZE_ACU,
  AGENT_CHOICE_DEFAULT_CONCURRENCY_ACU,
  AGENT_CHOICE_DEFAULT_MAX_REQUESTS_PER_RUN_ACU,
  AGENT_CHOICE_DEFAULT_MAX_RETRIES_ACU,
  AGENT_CHOICE_DEFAULT_REQUEST_TIMEOUT_MS_ACU,
  AGENT_CHOICE_DEFAULT_TASK_CANDIDATE_LIMIT_ACU,
  AGENT_CHOICE_DEFAULT_THRESHOLD_ACU,
  AGENT_CHOICE_DEFAULT_TOTAL_TIMEOUT_MS_ACU,
  AGENT_CHOICE_LIMITS_ACU,
  type AgentChoiceProvider_ACU,
  type AgentChoiceSettings_ACU,
} from '../../shared/agent-choice-defaults';
import { settings_ACU } from '../runtime/state-manager';
import { saveSettings_ACU } from '../settings/settings-service';
import {
  DECISION_PRESET_PROVIDER_LABELS_ACU,
  invalidateDecisionFeatureRequests_ACU,
  resolveDecisionPresetForFeature_ACU,
  sanitizeDecisionError_ACU,
  type DecisionPresetResolutionStatus_ACU,
} from '../settings/decision-api-preset-service';

export { DECISION_PRESET_PROVIDER_LABELS_ACU as AGENT_CHOICE_PROVIDER_LABELS_ACU };

function readInteger_ACU(value: unknown, fallback: number, min: number, max: number): number {
  if (value === null || value === undefined || String(value).trim() === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function readNumber_ACU(value: unknown, fallback: number, min: number, max: number): number {
  if (value === null || value === undefined || String(value).trim() === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

export function normalizeAgentChoiceSettings_ACU(raw: unknown): AgentChoiceSettings_ACU {
  const source: Record<string, any> = raw && typeof raw === 'object' ? raw as Record<string, any> : {};
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  return {
    decisionPresetId: text(source.decisionPresetId),
    batchSize: readInteger_ACU(source.batchSize, AGENT_CHOICE_DEFAULT_BATCH_SIZE_ACU, AGENT_CHOICE_LIMITS_ACU.batchSize.min, AGENT_CHOICE_LIMITS_ACU.batchSize.max),
    concurrency: readInteger_ACU(source.concurrency, AGENT_CHOICE_DEFAULT_CONCURRENCY_ACU, AGENT_CHOICE_LIMITS_ACU.concurrency.min, AGENT_CHOICE_LIMITS_ACU.concurrency.max),
    threshold: readNumber_ACU(source.threshold, AGENT_CHOICE_DEFAULT_THRESHOLD_ACU, AGENT_CHOICE_LIMITS_ACU.threshold.min, AGENT_CHOICE_LIMITS_ACU.threshold.max),
    taskCandidateLimit: readInteger_ACU(source.taskCandidateLimit, AGENT_CHOICE_DEFAULT_TASK_CANDIDATE_LIMIT_ACU, AGENT_CHOICE_LIMITS_ACU.taskCandidateLimit.min, AGENT_CHOICE_LIMITS_ACU.taskCandidateLimit.max),
    maxRetries: readInteger_ACU(source.maxRetries, AGENT_CHOICE_DEFAULT_MAX_RETRIES_ACU, AGENT_CHOICE_LIMITS_ACU.maxRetries.min, AGENT_CHOICE_LIMITS_ACU.maxRetries.max),
    requestTimeoutMs: readInteger_ACU(source.requestTimeoutMs, AGENT_CHOICE_DEFAULT_REQUEST_TIMEOUT_MS_ACU, AGENT_CHOICE_LIMITS_ACU.requestTimeoutMs.min, AGENT_CHOICE_LIMITS_ACU.requestTimeoutMs.max),
    totalTimeoutMs: readInteger_ACU(source.totalTimeoutMs, AGENT_CHOICE_DEFAULT_TOTAL_TIMEOUT_MS_ACU, AGENT_CHOICE_LIMITS_ACU.totalTimeoutMs.min, AGENT_CHOICE_LIMITS_ACU.totalTimeoutMs.max),
    maxRequestsPerRun: readInteger_ACU(source.maxRequestsPerRun, AGENT_CHOICE_DEFAULT_MAX_REQUESTS_PER_RUN_ACU, AGENT_CHOICE_LIMITS_ACU.maxRequestsPerRun.min, AGENT_CHOICE_LIMITS_ACU.maxRequestsPerRun.max),
  };
}

export interface AgentChoiceEndpoint_ACU {
  status: DecisionPresetResolutionStatus_ACU;
  presetId: string;
  presetName: string;
  provider: AgentChoiceProvider_ACU;
  label: string;
  url: string;
  apiKey: string;
  model: string;
  version: number;
  /** 缺少的必要项（决策模型预设 / 接口地址 / 模型名 / Key）；为空表示就绪。 */
  missing: string;
  endpointError?: string;
  message: string;
  isLegacyFallback?: boolean;
}

export function resolveAgentChoiceEndpoint_ACU(settings: AgentChoiceSettings_ACU): AgentChoiceEndpoint_ACU {
  const resolved = resolveDecisionPresetForFeature_ACU('agentChoice', settings.decisionPresetId);
  return {
    status: resolved.status,
    presetId: resolved.presetId,
    presetName: resolved.presetName,
    provider: resolved.provider,
    label: resolved.label,
    url: resolved.url,
    apiKey: resolved.apiKey,
    model: resolved.model,
    version: resolved.version,
    missing: resolved.missing,
    ...(resolved.endpointError ? { endpointError: resolved.endpointError } : {}),
    message: resolved.message,
    ...(resolved.isLegacyFallback ? { isLegacyFallback: true } : {}),
  };
}

export function readAgentChoiceSettings_ACU(): AgentChoiceSettings_ACU {
  return normalizeAgentChoiceSettings_ACU(settings_ACU?.agentChoiceSettings);
}

export function saveAgentChoiceSettings_ACU(
  patch: Partial<AgentChoiceSettings_ACU>,
): { saved: boolean; settings: AgentChoiceSettings_ACU; error?: string } {
  const previous = settings_ACU.agentChoiceSettings;
  const previousNormalized = readAgentChoiceSettings_ACU();
  const hadPrevious = Object.prototype.hasOwnProperty.call(settings_ACU, 'agentChoiceSettings');
  const next = normalizeAgentChoiceSettings_ACU({ ...previousNormalized, ...patch });
  settings_ACU.agentChoiceSettings = next;
  try {
    const result = saveSettings_ACU();
    if (!result || result.saved !== false) {
      if (previousNormalized.decisionPresetId !== next.decisionPresetId) {
        invalidateDecisionFeatureRequests_ACU('agentChoice');
      }
      return { saved: true, settings: next };
    }
    if (hadPrevious) settings_ACU.agentChoiceSettings = previous;
    else delete settings_ACU.agentChoiceSettings;
    return {
      saved: false,
      settings: normalizeAgentChoiceSettings_ACU(previous),
      error: result.error || result.warning || '未知错误',
    };
  } catch (error: any) {
    if (hadPrevious) settings_ACU.agentChoiceSettings = previous;
    else delete settings_ACU.agentChoiceSettings;
    return {
      saved: false,
      settings: normalizeAgentChoiceSettings_ACU(previous),
      error: String(error?.message || '未知错误'),
    };
  }
}

export function sanitizeAgentChoiceError_ACU(error: unknown, apiKey = ''): string {
  return sanitizeDecisionError_ACU(error, apiKey);
}
