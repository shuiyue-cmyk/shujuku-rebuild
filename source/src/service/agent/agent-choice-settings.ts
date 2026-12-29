/**
 * service/agent/agent-choice-settings.ts — 世界书 Agent「决策模型」设置规整、接口解析与错误脱敏。
 *
 * 独立于纪要召回与正文替换判定；密钥仅保存在用户级 settings_ACU.agentChoiceSettings 中，
 * 不进入世界书、接管快照、提示词或诊断日志。
 */
import { assertSafeHttpEndpoint_ACU } from '../../shared/utils';
import { maskSensitiveText_ACU } from '../../shared/log-buffer';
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
import { DEFAULT_DECISION_MODEL_ACU, DEFAULT_SILICONFLOW_DECISION_MODEL_ACU } from '../../shared/decision-gate-defaults';
import {
  AIHUBMIX_DECISION_API_URL_ACU,
  DECISION_RECALL_PROVIDER_LABELS_ACU,
  DEFAULT_AIHUBMIX_DECISION_MODEL_ACU,
} from '../../shared/decision-recall-defaults';
import {
  DECISION_API_URL_ACU,
  SILICONFLOW_DECISION_API_URL_ACU,
} from '../optimization/decision-gate';
import { settings_ACU } from '../runtime/state-manager';
import { saveSettings_ACU } from '../settings/settings-service';

export { DECISION_RECALL_PROVIDER_LABELS_ACU as AGENT_CHOICE_PROVIDER_LABELS_ACU };

const PROVIDERS_ACU = Object.keys(DECISION_RECALL_PROVIDER_LABELS_ACU) as AgentChoiceProvider_ACU[];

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
    provider: PROVIDERS_ACU.includes(source.provider) ? source.provider : 'custom',
    customUrl: text(source.customUrl),
    customApiKey: text(source.customApiKey),
    customModel: text(source.customModel),
    openrouterApiKey: text(source.openrouterApiKey),
    openrouterModel: text(source.openrouterModel) || DEFAULT_DECISION_MODEL_ACU,
    siliconflowApiKey: text(source.siliconflowApiKey),
    siliconflowModel: text(source.siliconflowModel) || DEFAULT_SILICONFLOW_DECISION_MODEL_ACU,
    aihubmixApiKey: text(source.aihubmixApiKey),
    aihubmixModel: text(source.aihubmixModel) || DEFAULT_AIHUBMIX_DECISION_MODEL_ACU,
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
  provider: AgentChoiceProvider_ACU;
  label: string;
  url: string;
  apiKey: string;
  model: string;
  /** 缺少的必要项（接口地址 / 模型名 / Key）；为空表示就绪。 */
  missing: string;
  endpointError?: string;
}

/** 自定义接口允许空 Key（本地无鉴权服务），但禁止 URL 内嵌账号密码与非安全协议。 */
export function resolveAgentChoiceEndpoint_ACU(settings: AgentChoiceSettings_ACU): AgentChoiceEndpoint_ACU {
  const provider = settings.provider;
  const label = DECISION_RECALL_PROVIDER_LABELS_ACU[provider];
  const preset = (url: string, apiKey: string, model: string): AgentChoiceEndpoint_ACU => ({
    provider,
    label,
    url,
    apiKey,
    model,
    missing: !model ? '模型名' : (apiKey ? '' : 'Key'),
  });
  if (provider === 'custom') {
    const url = settings.customUrl.trim();
    let endpointError: string | undefined;
    if (url) {
      try {
        if (!/^https?:\/\//i.test(url)) throw new Error('请输入完整的 HTTP 或 HTTPS 接口地址。');
        assertSafeHttpEndpoint_ACU(url);
        const { username, password } = new URL(url);
        if (username || password) throw new Error('请把密钥填写在 Key 栏。');
      } catch (error) {
        endpointError = error instanceof Error ? error.message : '接口地址无法使用。';
      }
    }
    const missing = !url || endpointError ? '接口地址' : (!settings.customModel ? '模型名' : '');
    return {
      provider,
      label,
      url,
      apiKey: settings.customApiKey,
      model: settings.customModel,
      missing,
      ...(endpointError ? { endpointError } : {}),
    };
  }
  if (provider === 'openrouter') return preset(DECISION_API_URL_ACU, settings.openrouterApiKey, settings.openrouterModel);
  if (provider === 'aihubmix') return preset(AIHUBMIX_DECISION_API_URL_ACU, settings.aihubmixApiKey, settings.aihubmixModel);
  return preset(SILICONFLOW_DECISION_API_URL_ACU, settings.siliconflowApiKey, settings.siliconflowModel);
}

export function readAgentChoiceSettings_ACU(): AgentChoiceSettings_ACU {
  return normalizeAgentChoiceSettings_ACU(settings_ACU?.agentChoiceSettings);
}

export function saveAgentChoiceSettings_ACU(
  patch: Partial<AgentChoiceSettings_ACU>,
): { saved: boolean; settings: AgentChoiceSettings_ACU; error?: string } {
  const previous = settings_ACU.agentChoiceSettings;
  const hadPrevious = Object.prototype.hasOwnProperty.call(settings_ACU, 'agentChoiceSettings');
  const next = normalizeAgentChoiceSettings_ACU({ ...readAgentChoiceSettings_ACU(), ...patch });
  settings_ACU.agentChoiceSettings = next;
  try {
    const result = saveSettings_ACU();
    if (!result || result.saved !== false) return { saved: true, settings: next };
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
  const raw = error instanceof Error ? error.message : String(error ?? '');
  return maskSensitiveText_ACU(apiKey ? raw.split(apiKey).join('***') : raw).slice(0, 400);
}
