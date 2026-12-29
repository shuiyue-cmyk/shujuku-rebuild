/**
 * shared/agent-choice-defaults.ts — 世界书 Agent「决策模型」引擎的默认参数与常量（纯数据，无循环依赖）。
 *
 * 与纪要召回（decisionRecallSettings）及正文替换判定（decisionGate）完全独立，
 * 各服务商的地址、密钥与模型各自保存。
 */
import { DEFAULT_DECISION_MODEL_ACU, DEFAULT_SILICONFLOW_DECISION_MODEL_ACU } from './decision-gate-defaults';
import {
  DEFAULT_AIHUBMIX_DECISION_MODEL_ACU,
  type DecisionRecallProvider_ACU,
} from './decision-recall-defaults';

export type AgentChoiceProvider_ACU = DecisionRecallProvider_ACU;

export const AGENT_CHOICE_DEFAULT_BATCH_SIZE_ACU = 20;
export const AGENT_CHOICE_DEFAULT_CONCURRENCY_ACU = 3;
export const AGENT_CHOICE_DEFAULT_THRESHOLD_ACU = 3.5;
export const AGENT_CHOICE_DEFAULT_TASK_CANDIDATE_LIMIT_ACU = 20;
export const AGENT_CHOICE_DEFAULT_MAX_RETRIES_ACU = 1;
export const AGENT_CHOICE_DEFAULT_REQUEST_TIMEOUT_MS_ACU = 15000;
export const AGENT_CHOICE_DEFAULT_TOTAL_TIMEOUT_MS_ACU = 30000;
export const AGENT_CHOICE_DEFAULT_MAX_REQUESTS_PER_RUN_ACU = 16;

export const AGENT_CHOICE_LIMITS_ACU = {
  batchSize: { min: 1, max: 50 },
  concurrency: { min: 1, max: 10 },
  threshold: { min: 1, max: 5 },
  taskCandidateLimit: { min: 1, max: 100 },
  maxRetries: { min: 0, max: 3 },
  requestTimeoutMs: { min: 1000, max: 120000 },
  totalTimeoutMs: { min: 1000, max: 180000 },
  maxRequestsPerRun: { min: 1, max: 100 },
} as const;

export interface AgentChoiceSettings_ACU {
  provider: AgentChoiceProvider_ACU;
  customUrl: string;
  customApiKey: string;
  customModel: string;
  openrouterApiKey: string;
  openrouterModel: string;
  siliconflowApiKey: string;
  siliconflowModel: string;
  aihubmixApiKey: string;
  aihubmixModel: string;
  batchSize: number;
  concurrency: number;
  threshold: number;
  taskCandidateLimit: number;
  maxRetries: number;
  requestTimeoutMs: number;
  totalTimeoutMs: number;
  maxRequestsPerRun: number;
}

export function buildDefaultAgentChoiceSettings_ACU(): AgentChoiceSettings_ACU {
  return {
    provider: 'custom',
    customUrl: '',
    customApiKey: '',
    customModel: '',
    openrouterApiKey: '',
    openrouterModel: DEFAULT_DECISION_MODEL_ACU,
    siliconflowApiKey: '',
    siliconflowModel: DEFAULT_SILICONFLOW_DECISION_MODEL_ACU,
    aihubmixApiKey: '',
    aihubmixModel: DEFAULT_AIHUBMIX_DECISION_MODEL_ACU,
    batchSize: AGENT_CHOICE_DEFAULT_BATCH_SIZE_ACU,
    concurrency: AGENT_CHOICE_DEFAULT_CONCURRENCY_ACU,
    threshold: AGENT_CHOICE_DEFAULT_THRESHOLD_ACU,
    taskCandidateLimit: AGENT_CHOICE_DEFAULT_TASK_CANDIDATE_LIMIT_ACU,
    maxRetries: AGENT_CHOICE_DEFAULT_MAX_RETRIES_ACU,
    requestTimeoutMs: AGENT_CHOICE_DEFAULT_REQUEST_TIMEOUT_MS_ACU,
    totalTimeoutMs: AGENT_CHOICE_DEFAULT_TOTAL_TIMEOUT_MS_ACU,
    maxRequestsPerRun: AGENT_CHOICE_DEFAULT_MAX_REQUESTS_PER_RUN_ACU,
  };
}
