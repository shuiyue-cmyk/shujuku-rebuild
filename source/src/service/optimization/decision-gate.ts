/**
 * service/optimization/decision-gate.ts — 正文替换「替换前判定」（统一决策模型 API 预设）
 *
 * 决策模型给预设选项返回概率。判为「好」时交给替换模型润色，判为「不好」时保留原文。
 * 连接配置统一引用隔离档案内的决策模型 API 预设（decisionPresetId），支持免密钥的自定义服务。
 * 判定请求直连决策接口，禁止重定向和携带宿主凭据。
 * 判定失败一律返回 error，由调用方照常替换；用户取消或连接中途作废返回 cancelled。
 */
import { settings_ACU } from '../runtime/state-manager';
import { stripMvuUpdateBlocks_ACU } from '../../shared/text-optimization';
import {
  DECISION_API_URL_ACU,
  DECISION_MODELS_URL_ACU,
  DEFAULT_DECISION_THRESHOLD_ACU,
  SILICONFLOW_DECISION_API_URL_ACU,
} from '../../shared/decision-gate-defaults';
import {
  acquireDecisionRequestScope_ACU,
  buildDecisionAuthHeaders_ACU,
  resolveDecisionPresetForFeature_ACU,
  sanitizeDecisionError_ACU,
  type ResolvedDecisionPreset_ACU,
} from '../settings/decision-api-preset-service';

export {
  DECISION_API_URL_ACU,
  DECISION_MODELS_URL_ACU,
  DEFAULT_DECISION_MODEL_ACU,
  DEFAULT_SILICONFLOW_DECISION_MODEL_ACU,
  SILICONFLOW_DECISION_API_URL_ACU,
} from '../../shared/decision-gate-defaults';

export const DECISION_GOOD_LABEL_ACU = '好';
export const DECISION_BAD_LABEL_ACU = '不好';
export const DECISION_TIMEOUT_MS_ACU = 20000;
const DECISION_QUESTION_KEY_ACU = 'quality';

export type DecisionProvider_ACU = 'openrouter' | 'siliconflow';

export const DECISION_PROVIDER_LABELS_ACU: Record<DecisionProvider_ACU, string> = {
  openrouter: 'OpenRouter',
  siliconflow: '硅基流动（中国）',
};

/** 硅基流动的模型列表接口不区分决策模型，按文档内置。Kev-4B 实测单次 10 秒以上，排在最后。 */
export const SILICONFLOW_DECISION_MODELS_ACU: readonly DecisionModelOption_ACU[] = [
  { id: 'SemIf', name: 'SemIf', free: false },
  { id: 'diffusiongemma', name: 'diffusiongemma', free: false },
  { id: 'Kev-4B', name: 'Kev-4B（较慢）', free: false },
];

export interface DecisionGateSettings_ACU {
  enabled: boolean;
  /** 引用的决策模型 API 预设稳定标识。 */
  decisionPresetId: string;
  /** 「好」的概率达到多少（百分比）才替换。 */
  threshold: number;
}

export type DecisionVerdict_ACU =
  | { kind: 'decided'; replace: boolean; choice: string; goodProbability: number; model: string }
  | { kind: 'error'; message: string };

export type DecisionGateOutcome_ACU = DecisionVerdict_ACU | { kind: 'disabled' } | { kind: 'cancelled' };

export interface DecisionModelOption_ACU {
  id: string;
  name: string;
  free: boolean;
}

export interface DecisionFetchDeps_ACU {
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** 外部取消（正文优化的「取消」按钮）。 */
  signal?: AbortSignal;
  /** 覆盖解析到的连接（仅供测试）。 */
  resolvedPreset?: ResolvedDecisionPreset_ACU;
}

export function normalizeDecisionGateSettings_ACU(raw: unknown): DecisionGateSettings_ACU {
  const source: Record<string, any> = raw && typeof raw === 'object' ? raw as Record<string, any> : {};
  // 清空输入框得到 '' / null：Number 会把它们当成 0，门槛 0% 等于判定形同虚设，回到默认值
  const rawThreshold = source.threshold;
  const threshold = rawThreshold === null || rawThreshold === undefined || String(rawThreshold).trim() === ''
    ? NaN
    : Number(rawThreshold);
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  return {
    enabled: source.enabled === true,
    decisionPresetId: text(source.decisionPresetId),
    threshold: Number.isFinite(threshold) ? Math.min(100, Math.max(0, Math.round(threshold))) : DEFAULT_DECISION_THRESHOLD_ACU,
  };
}

/** 从统一决策预设库解析当前替换前判定连接。 */
export function resolveDecisionEndpoint_ACU(settings: DecisionGateSettings_ACU): ResolvedDecisionPreset_ACU {
  return resolveDecisionPresetForFeature_ACU('decisionGate', settings.decisionPresetId);
}

/** 当前所选决策预设是否完整可用（含免密合法自定义接口）。 */
export function hasActiveDecisionKey_ACU(raw: unknown): boolean {
  return resolveDecisionEndpoint_ACU(normalizeDecisionGateSettings_ACU(raw)).status === 'ok';
}

export function buildDecisionRequestBody_ACU(model: string, text: string) {
  return {
    model,
    state: text,
    questions: {
      [DECISION_QUESTION_KEY_ACU]: {
        type: 'choice' as const,
        instructions: '这篇文章写得好不好？',
        criteria: {
          [DECISION_GOOD_LABEL_ACU]: '这篇文章写得好',
          [DECISION_BAD_LABEL_ACU]: '这篇文章写得不好',
        },
      },
    },
  };
}

/** 概率可能是 { 选项: p } 或 [{ choice, probability }]；读不到返回 null。 */
export function readOptionProbability_ACU(probabilities: unknown, label: string): number | null {
  if (Array.isArray(probabilities)) {
    const entry = probabilities.find((item: any) => (item?.choice ?? item?.label ?? item?.option) === label);
    const value = Number(entry?.probability ?? entry?.p);
    return entry && Number.isFinite(value) ? value : null;
  }
  if (probabilities && typeof probabilities === 'object') {
    const value = Number((probabilities as Record<string, unknown>)[label]);
    return Number.isFinite(value) ? value : null;
  }
  return null;
}

export function interpretDecisionResponse_ACU(payload: any, threshold: number): DecisionVerdict_ACU {
  const answer = payload?.answers?.[DECISION_QUESTION_KEY_ACU];
  const choice = String(answer?.choice ?? '');
  if (choice !== DECISION_GOOD_LABEL_ACU && choice !== DECISION_BAD_LABEL_ACU) {
    return { kind: 'error', message: '决策模型没有给出「好 / 不好」的判断' };
  }
  const goodProbability = readOptionProbability_ACU(answer.probabilities, DECISION_GOOD_LABEL_ACU)
    ?? (choice === DECISION_GOOD_LABEL_ACU ? 1 : 0);
  return {
    kind: 'decided',
    // 0.57 * 100 = 56.999…：容差比较，恰好达到门槛也算
    replace: goodProbability * 100 >= threshold - 1e-9,
    choice,
    goodProbability,
    model: String(payload?.model ?? ''),
  };
}

/**
 * 在超时与外部取消约束下跑完整个请求（含读取响应体）；超时与取消各自给出可读原因，供调用方区分。
 */
export async function runWithDeadline_ACU<T>(
  deps: DecisionFetchDeps_ACU,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<{ value?: T; failure?: string; error?: unknown; ok: boolean }> {
  const controller = new AbortController();
  let reason = '';
  const abortWith = (text: string) => {
    if (!reason) reason = text;
    controller.abort();
  };
  const aborted = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener('abort', () => reject(new Error(reason)), { once: true });
  });
  const timer = setTimeout(() => abortWith('超时未响应'), deps.timeoutMs ?? DECISION_TIMEOUT_MS_ACU);
  const onExternalAbort = () => abortWith('已取消');
  if (deps.signal?.aborted) onExternalAbort();
  deps.signal?.addEventListener('abort', onExternalAbort, { once: true });
  try {
    return { ok: true, value: await Promise.race([work(controller.signal), aborted]) };
  } catch (error) {
    return { ok: false, failure: reason, error };
  } finally {
    clearTimeout(timer);
    deps.signal?.removeEventListener('abort', onExternalAbort);
  }
}

export async function readErrorMessage_ACU(response: Response): Promise<string> {
  try {
    const body: any = await response.json();
    return String(body?.error?.message ?? body?.message ?? '').trim();
  } catch {
    return '';
  }
}

async function runDecisionRequestInternal_ACU(
  text: string,
  settings: DecisionGateSettings_ACU,
  deps: DecisionFetchDeps_ACU,
  allowCancelledOutcome: boolean,
): Promise<DecisionGateOutcome_ACU> {
  const endpoint = deps.resolvedPreset ?? resolveDecisionEndpoint_ACU(settings);
  if (endpoint.status !== 'ok') {
    return { kind: 'error', message: endpoint.message || `未配置${endpoint.label || '决策模型'}连接` };
  }
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const scope = acquireDecisionRequestScope_ACU('decisionGate', endpoint.presetId, deps.signal);
  try {
    const outcome = await runWithDeadline_ACU<DecisionVerdict_ACU>(
      { ...deps, signal: scope.signal },
      async signal => {
        const response = await fetchImpl(endpoint.url, {
          method: 'POST',
          redirect: 'error',
          credentials: 'omit',
          headers: buildDecisionAuthHeaders_ACU(endpoint.apiKey),
          body: JSON.stringify(buildDecisionRequestBody_ACU(endpoint.model, text)),
          signal,
        });
        if (!response.ok) {
          const reason = sanitizeDecisionError_ACU(await readErrorMessage_ACU(response), endpoint.apiKey);
          return { kind: 'error', message: `HTTP ${response.status}${reason ? `：${reason}` : ''}` };
        }
        return interpretDecisionResponse_ACU(await response.json(), settings.threshold);
      },
    );
    if (!scope.isCurrent()) {
      return allowCancelledOutcome
        ? { kind: 'cancelled' }
        : { kind: 'error', message: '决策模型已取消' };
    }
    if (outcome.ok) return outcome.value!;
    if (outcome.failure) {
      if (allowCancelledOutcome && outcome.failure === '已取消') return { kind: 'cancelled' };
      return { kind: 'error', message: `决策模型${outcome.failure}` };
    }
    return { kind: 'error', message: sanitizeDecisionError_ACU(`请求失败：${(outcome.error as any)?.message || outcome.error}`, endpoint.apiKey) };
  } finally {
    scope.release();
  }
}

export async function requestContentDecision_ACU(
  text: string,
  settings: DecisionGateSettings_ACU,
  deps: DecisionFetchDeps_ACU = {},
): Promise<DecisionVerdict_ACU> {
  const outcome = await runDecisionRequestInternal_ACU(text, settings, deps, false);
  if (outcome.kind === 'decided' || outcome.kind === 'error') return outcome;
  return { kind: 'error', message: '决策模型已取消' };
}

/**
 * 自动替换入口：读设置，去掉 MVU 变量块后送去判定。
 * 开关关闭或预设未就绪时不发请求、视同未开启（页面上会提示原因）。
 */
export async function judgeContentForAutoReplace_ACU(
  text: string,
  deps: DecisionFetchDeps_ACU = {},
): Promise<DecisionGateOutcome_ACU> {
  const settings = normalizeDecisionGateSettings_ACU(settings_ACU?.contentOptimizationSettings?.decisionGate);
  const endpoint = deps.resolvedPreset ?? resolveDecisionEndpoint_ACU(settings);
  if (!settings.enabled || endpoint.status !== 'ok') return { kind: 'disabled' };
  return runDecisionRequestInternal_ACU(stripMvuUpdateBlocks_ACU(text), settings, { ...deps, resolvedPreset: endpoint }, true);
}

/** 价格字段都明确为 0 才算免费；缺失、空值或任何一项非 0（如按次收费）都不算。 */
function isFreePricing_ACU(pricing: unknown): boolean {
  if (!pricing || typeof pricing !== 'object') return false;
  const record = pricing as Record<string, unknown>;
  const isZero = (value: unknown) => value !== null && value !== undefined && String(value).trim() !== '' && Number(value) === 0;
  return isZero(record.prompt) && Object.values(record).every(value => value === null || value === undefined || isZero(value));
}

/** OpenRouter 上当前可用的决策模型（公开列表，不需要 key）。失败或超时抛错，由调用方提示。 */
export async function fetchDecisionModels_ACU(deps: DecisionFetchDeps_ACU = {}): Promise<DecisionModelOption_ACU[]> {
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const outcome = await runWithDeadline_ACU<any>(deps, async signal => {
    const response = await fetchImpl(DECISION_MODELS_URL_ACU, { method: 'GET', signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  });
  if (!outcome.ok) throw new Error(outcome.failure || (outcome.error as any)?.message || String(outcome.error));
  const body: any = outcome.value;
  const models = Array.isArray(body?.data) ? body.data : [];
  return models
    .filter((model: any) => typeof model?.id === 'string'
      && Array.isArray(model?.architecture?.output_modalities)
      && model.architecture.output_modalities.includes('decisions'))
    .map((model: any) => ({
      id: model.id,
      name: typeof model.name === 'string' && model.name ? model.name : model.id,
      free: isFreePricing_ACU(model?.pricing),
    }));
}
