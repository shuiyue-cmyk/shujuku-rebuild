/**
 * domain/recall/decision-api-client.ts — Shared HTTP client and pure protocol
 * helpers for OpenRouter (`/api/alpha/decisions`), SiliconFlow (`/v1/systemone`),
 * AiHubMix (`/v1/systemone`), and custom Decision/SystemOne endpoints.
 *
 * Always POSTs directly to the raw Decision URL (never appends `/chat/completions`),
 * uses `credentials: 'omit'` and `redirect: 'error'`, enforces hard deadlines via
 * `AbortController`, and flags fatal HTTP statuses (401/402/403/404) for early stop.
 *
 * Zero global mutable state, zero `any`, zero `String.prototype.replaceAll`.
 */

import { assertSafeHttpEndpoint } from '../ai/protocol-adapter';
import type { ChronicleRecallRow } from '../m4-contracts';

// ─── Constants ──────────────────────────────────────────────────────────────

export const OPENROUTER_DECISION_URL = 'https://openrouter.ai/api/alpha/decisions';
export const OPENROUTER_DECISION_MODELS_URL = 'https://openrouter.ai/api/v1/models?output_modalities=decisions';
export const SILICONFLOW_DECISION_URL = 'https://api.siliconflow.cn/v1/systemone';
export const AIHUBMIX_DECISION_URL = 'https://aihubmix.com/v1/systemone';

export const DEFAULT_OPENROUTER_DECISION_MODEL = '~typesafe/jev-latest';
export const DEFAULT_SILICONFLOW_DECISION_MODEL = 'SemIf';
export const DEFAULT_AIHUBMIX_DECISION_MODEL = 'jev-latest';

export const DEFAULT_DECISION_TIMEOUT_MS = 60_000;
/** Single decision-recall request deadline (a 20-question batch is far slower than the 1-question gate). */
export const DECISION_RECALL_TIMEOUT_MS = 60_000;
/** Whole-run deadline, scaled by judgeRuns (see `resolveDecisionRecallTotalTimeoutMs`). */
export const DECISION_RECALL_TOTAL_TIMEOUT_MS = 90_000;
export const DECISION_RECALL_RETRY_DELAY_MS = 1_500;
export const DECISION_RECALL_RATE_LIMITED_RETRY_DELAY_MS = 4_000;
/** Legacy empty-scores message: HTTP 200 with no usable `answers` at all is a retryable failure. */
export const DECISION_RECALL_EMPTY_SCORES_ERROR = '决策模型没有给出任何打分';

export const DECISION_GOOD_LABEL = '好';
export const DECISION_BAD_LABEL = '不好';
export const DECISION_QUALITY_QUESTION_KEY = 'quality';

export const FATAL_DECISION_HTTP_STATUSES: ReadonlySet<number> = new Set([401, 402, 403, 404]);

/** HTTP statuses that never succeed on retry (bad request / auth / payload / unprocessable). */
export const NON_RETRYABLE_DECISION_HTTP_STATUSES: ReadonlySet<number> = new Set([400, 401, 402, 403, 404, 413, 422]);

/** Whole-run deadline: 90s per judge run, at least one run. */
export function resolveDecisionRecallTotalTimeoutMs(judgeRuns: number): number {
  const runs = Number.isFinite(judgeRuns) ? Math.floor(judgeRuns) : 1;
  return DECISION_RECALL_TOTAL_TIMEOUT_MS * Math.max(1, runs);
}

/** Strips CR/LF/NUL from a user-typed API key so it can never break out of the Authorization header. */
export function sanitizeDecisionApiKey(raw: unknown): string {
  return String(raw ?? '').replace(/[\r\n\0]/g, '').trim();
}

/**
 * Validates a decision endpoint URL with the shared SSRF guard and rejects
 * URLs embedding credentials (`user:pass@host`). Returns '' when usable,
 * otherwise a user-facing error message. An empty URL is reported by callers
 * as 「未配置接口地址」, so '' URL returns '接口地址不能为空。' here too.
 */
export function validateDecisionEndpointUrl(rawUrl: string): string {
  const url = String(rawUrl ?? '').trim();
  if (!url) return '未配置决策接口地址';
  try {
    assertSafeHttpEndpoint(url);
  } catch (error) {
    return error instanceof Error ? error.message : '接口地址无法使用。';
  }
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) return '请把密钥填写在 Key 栏，不要写进接口地址。';
  } catch {
    // Relative (same-origin proxy) URLs have no authority to embed credentials in.
  }
  return '';
}

export interface DecisionRecallLevelSpec {
  readonly label: string;
  readonly score: number;
  readonly description: string;
}

/** Five-level relevance scale (1–5), ordered from irrelevant to strongly relevant. */
export const DECISION_RECALL_LEVELS: readonly DecisionRecallLevelSpec[] = [
  { label: '无关', score: 1, description: '这件事与接下来的剧情没有关系' },
  { label: '弱相关', score: 2, description: '只有人物、地点或物品等表面重合，对接下来的剧情几乎没有影响' },
  { label: '一般相关', score: 3, description: '与当前剧情有一定联系，可以作为背景参考' },
  { label: '较相关', score: 4, description: '会明显影响接下来的剧情，例如牵涉的人物关系、未了结的事件、承诺或线索' },
  { label: '强相关', score: 5, description: '接下来的剧情直接延续、回应或依赖这件事' },
];

const LEVEL_SCORE_BY_LABEL = new Map<string, number>(
  DECISION_RECALL_LEVELS.map(level => [level.label, level.score]),
);

const RECALL_CRITERIA: Record<string, string> = {};
for (const level of DECISION_RECALL_LEVELS) {
  RECALL_CRITERIA[level.label] = level.description;
}

// ─── Types ──────────────────────────────────────────────────────────────────

export type DecisionApiProvider = 'openrouter' | 'siliconflow' | 'aihubmix' | 'custom';

export interface DecisionRequestConfig {
  readonly url: string;
  readonly apiKey: string;
  readonly model: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Built-in decision provider, when known. Empty keys are only allowed for `custom` endpoints. */
  readonly provider?: DecisionApiProvider;
  /** Explicitly allow a keyless request (local/no-auth custom endpoints); no Authorization header is sent. */
  readonly allowEmptyApiKey?: boolean;
}

export interface DecisionJsonResponse {
  readonly ok: boolean;
  readonly status?: number;
  readonly fatal: boolean;
  readonly aborted: boolean;
  readonly payload?: unknown;
  readonly error?: string;
  /** True when the per-request deadline fired (never retryable). */
  readonly timedOut?: boolean;
  /** False for timeouts, aborts, and NON_RETRYABLE_DECISION_HTTP_STATUSES. */
  readonly retryable?: boolean;
  readonly rateLimited?: boolean;
}

export interface DecisionRecallBatchResult {
  readonly ok: boolean;
  readonly fatal: boolean;
  readonly aborted: boolean;
  readonly scores: Map<string, number>;
  readonly error?: string;
  readonly status?: number;
  readonly retryable?: boolean;
  readonly rateLimited?: boolean;
  readonly timedOut?: boolean;
}

export type ContentQualityDecisionResult =
  | {
    readonly kind: 'decided';
    readonly replace: boolean;
    readonly choice: string;
    readonly goodProbability: number;
    readonly model: string;
  }
  | {
    readonly kind: 'error';
    readonly fatal: boolean;
    readonly aborted: boolean;
    readonly message: string;
  };

export interface DecisionModelOption {
  readonly id: string;
  readonly name: string;
  readonly free: boolean;
}

export interface DecisionApiClientOptions {
  readonly fetchFn?: typeof fetch;
  readonly defaultTimeoutMs?: number;
}

// ─── Pure Helpers ───────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Masks bearer secrets or echoed API keys from diagnostic error text. */
export function maskDecisionSecret(text: string, apiKey?: string): string {
  let masked = String(text ?? '');
  const trimmedKey = apiKey?.trim() ?? '';
  if (trimmedKey.length >= 6) {
    masked = masked.split(trimmedKey).join('***');
  }
  masked = masked.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-***');
  return masked;
}

/** Maps a continuous 1–5 score to the nearest discrete Chinese level label (ties go lower). */
export function decisionRecallLevelLabel(score: number): string {
  let best = DECISION_RECALL_LEVELS[0]!;
  for (let i = 1; i < DECISION_RECALL_LEVELS.length; i += 1) {
    const candidate = DECISION_RECALL_LEVELS[i]!;
    if (Math.abs(candidate.score - score) < Math.abs(best.score - score)) {
      best = candidate;
    }
  }
  return best.label;
}

/**
 * Reads an option probability from either `{ label: p }` or `[{ choice|label|option, probability|p }]`.
 * Returns `null` when absent or non-finite.
 */
export function readOptionProbability(probabilities: unknown, label: string): number | null {
  if (Array.isArray(probabilities)) {
    for (const item of probabilities) {
      if (!isRecord(item)) continue;
      const optionName = item['choice'] ?? item['label'] ?? item['option'];
      if (optionName !== label) continue;
      const rawValue = item['probability'] ?? item['p'];
      const numeric = Number(rawValue);
      return Number.isFinite(numeric) ? numeric : null;
    }
    return null;
  }
  if (isRecord(probabilities)) {
    const numeric = Number(probabilities[label]);
    return Number.isFinite(numeric) ? numeric : null;
  }
  return null;
}

export function isFatalDecisionStatus(status: number): boolean {
  return FATAL_DECISION_HTTP_STATUSES.has(status);
}

/** Resolves default endpoint URL for a built-in decision provider. */
export function getDefaultDecisionUrl(provider: DecisionApiProvider): string {
  if (provider === 'openrouter') return OPENROUTER_DECISION_URL;
  if (provider === 'siliconflow') return SILICONFLOW_DECISION_URL;
  if (provider === 'aihubmix') return AIHUBMIX_DECISION_URL;
  return '';
}

/** Builds the shared `state` context sent once per decision-recall batch request. */
export function buildDecisionRecallState(context: {
  readonly aiFloors: readonly string[];
  readonly userInput: string;
  readonly worldbook?: string;
}): string {
  const parts: string[] = [];
  const worldbook = String(context.worldbook ?? '').trim();
  if (worldbook) {
    parts.push(`【世界书（设定与背景，供判断相关性参考）】\n${worldbook}`);
  }
  const floors = context.aiFloors.map(text => String(text ?? '').trim()).filter(Boolean);
  if (floors.length > 0) {
    parts.push(`【前文（最近的 AI 回复，按时间先后）】\n${floors.join('\n\n')}`);
  }
  parts.push(`【用户最新输入】\n${String(context.userInput ?? '').trim()}`);
  return parts.join('\n\n');
}

function buildQuestionKey(index: number): string {
  return `r${index + 1}`;
}

function buildRowDescription(
  row: ChronicleRecallRow,
  scoringContent: 'full' | 'summary',
): string {
  const lines = [`编码：${row.indexCode}`];
  if (row.timeSpan) lines.push(`时间：${row.timeSpan}`);
  if (row.location) lines.push(`地点：${row.location}`);
  if (row.summary) lines.push(`概要：${row.summary}`);
  if (scoringContent === 'full' && row.chronicle) {
    lines.push(`纪要正文：${row.chronicle}`);
  }
  return lines.join('\n');
}

export interface DecisionRecallBatchRequestBody {
  readonly model: string;
  readonly state: string;
  readonly questions: Record<string, {
    readonly type: 'choice';
    readonly instructions: string;
    readonly criteria: Record<string, string>;
  }>;
}

/** Builds the Decision/SystemOne request body for a batch of chronicle rows. */
export function buildDecisionRecallBatchBody(
  model: string,
  state: string,
  rows: readonly ChronicleRecallRow[],
  scoringContent: 'full' | 'summary' = 'full',
): DecisionRecallBatchRequestBody {
  const questions: Record<string, {
    readonly type: 'choice';
    readonly instructions: string;
    readonly criteria: Record<string, string>;
  }> = {};

  rows.forEach((row, index) => {
    questions[buildQuestionKey(index)] = {
      type: 'choice',
      instructions: [
        '下面是一条已经发生过的事件纪要。结合前文和用户最新输入，判断这件事与接下来剧情发展的相关程度。',
        buildRowDescription(row, scoringContent),
      ].join('\n'),
      criteria: { ...RECALL_CRITERIA },
    };
  });

  return { model, state, questions };
}

function readRowScore(answer: unknown): number | null {
  if (!isRecord(answer)) return null;
  let weighted = 0;
  let total = 0;
  for (const level of DECISION_RECALL_LEVELS) {
    const probability = readOptionProbability(answer['probabilities'], level.label);
    if (probability === null || probability <= 0) continue;
    weighted += probability * level.score;
    total += probability;
  }
  if (total > 0) {
    const score = weighted / total;
    if (Number.isFinite(score)) return score;
  }
  const choice = String(answer['choice'] ?? '').trim();
  const chosen = LEVEL_SCORE_BY_LABEL.get(choice);
  return chosen === undefined ? null : chosen;
}

/**
 * Interprets a Decision/SystemOne batch response into a `Map<rowId, score>` (1–5 weighted average).
 * Missing or unrecognized answers are omitted.
 */
export function interpretDecisionRecallBatchResponse(
  payload: unknown,
  rows: readonly ChronicleRecallRow[],
): Map<string, number> {
  const scores = new Map<string, number>();
  if (!isRecord(payload)) return scores;
  const answers = payload['answers'];
  if (!isRecord(answers)) return scores;

  rows.forEach((row, index) => {
    const score = readRowScore(answers[buildQuestionKey(index)]);
    if (score !== null) {
      scores.set(row.rowId, score);
    }
  });

  return scores;
}

export interface ContentQualityDecisionRequestBody {
  readonly model: string;
  readonly state: string;
  readonly questions: {
    readonly quality: {
      readonly type: 'choice';
      readonly instructions: string;
      readonly criteria: Readonly<Record<string, string>>;
    };
  };
}

/**
 * Builds the Decision/SystemOne request body for content-quality gating.
 * Must stay byte-compatible with the legacy protocol (`state` +
 * `instructions`/`criteria`), exactly like the recall batch body — the
 * endpoints reject the `input`/`choices` variant.
 */
export function buildContentQualityDecisionBody(
  model: string,
  text: string,
): ContentQualityDecisionRequestBody {
  return {
    model,
    state: text,
    questions: {
      [DECISION_QUALITY_QUESTION_KEY]: {
        type: 'choice',
        instructions: '这篇文章写得好不好？',
        criteria: {
          [DECISION_GOOD_LABEL]: '这篇文章写得好',
          [DECISION_BAD_LABEL]: '这篇文章写得不好',
        },
      },
    },
  };
}

/**
 * Interprets a content-quality decision response using `probabilities['好'] >= threshold / 100`.
 * Falls back to binary `choice` when probabilities are omitted.
 */
export function interpretContentQualityDecisionResponse(
  payload: unknown,
  thresholdPercent: number,
): ContentQualityDecisionResult {
  if (!isRecord(payload) || !isRecord(payload['answers'])) {
    return {
      kind: 'error',
      fatal: false,
      aborted: false,
      message: '决策模型没有给出「好 / 不好」的判断',
    };
  }

  const answer = payload['answers'][DECISION_QUALITY_QUESTION_KEY];
  if (!isRecord(answer)) {
    return {
      kind: 'error',
      fatal: false,
      aborted: false,
      message: '决策模型没有给出「好 / 不好」的判断',
    };
  }

  const choice = String(answer['choice'] ?? '').trim();
  const prob = readOptionProbability(answer['probabilities'], DECISION_GOOD_LABEL);
  if (prob === null && choice !== DECISION_GOOD_LABEL && choice !== DECISION_BAD_LABEL) {
    return {
      kind: 'error',
      fatal: false,
      aborted: false,
      message: '决策模型没有给出「好 / 不好」的判断',
    };
  }

  const goodProbability = prob ?? (choice === DECISION_GOOD_LABEL ? 1 : 0);
  const clampedThreshold = Number.isFinite(thresholdPercent)
    ? Math.min(100, Math.max(0, thresholdPercent))
    : 50;

  return {
    kind: 'decided',
    replace: goodProbability * 100 >= clampedThreshold - 1e-9,
    choice: choice || (goodProbability * 100 >= clampedThreshold - 1e-9 ? DECISION_GOOD_LABEL : DECISION_BAD_LABEL),
    goodProbability,
    model: typeof payload['model'] === 'string' ? payload['model'] : '',
  };
}

/** Normalizes a raw decision endpoint URL cleanly without appending `/chat/completions`. */
export function normalizeRawDecisionUrl(rawUrl: string): string {
  return String(rawUrl ?? '').trim();
}

async function readDecisionErrorMessage(response: Response): Promise<string> {
  try {
    const parsed: unknown = await response.json();
    if (isRecord(parsed)) {
      const errorField = parsed['error'];
      if (isRecord(errorField) && typeof errorField['message'] === 'string') {
        return errorField['message'].trim();
      }
      if (typeof parsed['message'] === 'string') {
        return parsed['message'].trim();
      }
    }
    return '';
  } catch {
    return '';
  }
}

function isAbortLikeError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return error instanceof Error && error.name === 'AbortError';
}

function isFreePricing(pricing: unknown): boolean {
  if (!isRecord(pricing)) return false;
  const isZero = (value: unknown): boolean =>
    value !== null && value !== undefined && String(value).trim() !== '' && Number(value) === 0;
  return isZero(pricing['prompt']) && Object.values(pricing).every(
    value => value === null || value === undefined || isZero(value),
  );
}

// ─── Client Class ───────────────────────────────────────────────────────────

/**
 * Shared client for direct browser/runtime POST calls against Decision / SystemOne
 * endpoints (`openrouter`, `siliconflow`, `aihubmix`, or `custom`).
 */
export class DecisionApiClient {
  private readonly fetchFn: typeof fetch | undefined;
  private readonly defaultTimeoutMs: number;

  constructor(options: DecisionApiClientOptions = {}) {
    this.fetchFn = options.fetchFn;
    this.defaultTimeoutMs =
      typeof options.defaultTimeoutMs === 'number' && Number.isFinite(options.defaultTimeoutMs) && options.defaultTimeoutMs > 0
        ? Math.floor(options.defaultTimeoutMs)
        : DEFAULT_DECISION_TIMEOUT_MS;
  }

  async postDecisionJson(
    config: DecisionRequestConfig,
    body: unknown,
  ): Promise<DecisionJsonResponse> {
    const url = normalizeRawDecisionUrl(config.url);
    if (!url) {
      return { ok: false, fatal: true, aborted: false, retryable: false, error: '未配置决策接口地址' };
    }
    const urlError = validateDecisionEndpointUrl(url);
    if (urlError) {
      return { ok: false, fatal: true, aborted: false, retryable: false, error: urlError };
    }
    const apiKey = sanitizeDecisionApiKey(config.apiKey);
    // Built-in providers always require their own key. Only an explicitly
    // keyless custom endpoint may omit Authorization (local/no-auth relays).
    const keylessAllowed = config.allowEmptyApiKey === true || config.provider === 'custom';
    if (!apiKey && !keylessAllowed) {
      return { ok: false, fatal: true, aborted: false, retryable: false, error: '未填写决策接口 API Key' };
    }
    if (config.signal?.aborted) {
      return { ok: false, fatal: false, aborted: true, error: '已取消' };
    }

    const fetchImpl = this.fetchFn ?? (typeof fetch === 'function' ? fetch : undefined);
    if (!fetchImpl) {
      return { ok: false, fatal: true, aborted: false, error: '当前环境不支持 fetch 请求' };
    }

    const timeoutMs =
      typeof config.timeoutMs === 'number' && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
        ? Math.floor(config.timeoutMs)
        : this.defaultTimeoutMs;

    const controller = new AbortController();
    const abortState: { reason: 'timeout' | 'external' | '' } = { reason: '' };

    const abortWith = (reason: 'timeout' | 'external'): void => {
      if (!abortState.reason) abortState.reason = reason;
      if (!controller.signal.aborted) {
        controller.abort();
      }
    };

    const abortedPromise = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener(
        'abort',
        () => reject(new Error(abortState.reason === 'timeout' ? '超时未响应' : '已取消')),
        { once: true },
      );
    });

    const onExternalAbort = (): void => abortWith('external');
    config.signal?.addEventListener('abort', onExternalAbort, { once: true });
    const timer = setTimeout(() => abortWith('timeout'), timeoutMs);

    try {
      const work = async (): Promise<DecisionJsonResponse> => {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
        const response = await fetchImpl(url, {
          method: 'POST',
          credentials: 'omit',
          redirect: 'error',
          headers,
          body: JSON.stringify(body),
          signal: controller.signal,
        });

        if (!response.ok) {
          const reason = await readDecisionErrorMessage(response);
          const message = maskDecisionSecret(
            `HTTP ${response.status}${reason ? `：${reason}` : ''}`,
            apiKey,
          );
          return {
            ok: false,
            status: response.status,
            fatal: isFatalDecisionStatus(response.status),
            aborted: false,
            retryable: !NON_RETRYABLE_DECISION_HTTP_STATUSES.has(response.status),
            rateLimited: response.status === 429,
            error: message,
          };
        }

        const payload: unknown = await response.json();
        return {
          ok: true,
          status: response.status,
          fatal: false,
          aborted: false,
          payload,
        };
      };

      return await Promise.race([work(), abortedPromise]);
    } catch (error) {
      if (abortState.reason === 'external' || config.signal?.aborted) {
        return { ok: false, fatal: false, aborted: true, error: '已取消' };
      }
      if (abortState.reason === 'timeout') {
        return {
          ok: false,
          fatal: false,
          aborted: false,
          timedOut: true,
          retryable: false,
          error: `决策模型超时未响应（${timeoutMs}ms）`,
        };
      }
      if (isAbortLikeError(error, controller.signal)) {
        return { ok: false, fatal: false, aborted: true, retryable: false, error: '已取消' };
      }
      const rawMsg = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        fatal: false,
        aborted: false,
        retryable: true,
        error: maskDecisionSecret(`请求失败：${rawMsg}`, apiKey),
      };
    } finally {
      clearTimeout(timer);
      config.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  /** Scores one batch of chronicle rows on the 1–5 relevance scale. */
  async scoreRecallBatch(
    config: DecisionRequestConfig,
    state: string,
    rows: readonly ChronicleRecallRow[],
    scoringContent: 'full' | 'summary' = 'full',
  ): Promise<DecisionRecallBatchResult> {
    if (rows.length === 0) {
      return { ok: true, fatal: false, aborted: false, scores: new Map<string, number>() };
    }
    const body = buildDecisionRecallBatchBody(config.model.trim(), state, rows, scoringContent);
    const res = await this.postDecisionJson(config, body);
    if (!res.ok) {
      return {
        ok: false,
        fatal: res.fatal,
        aborted: res.aborted,
        scores: new Map<string, number>(),
        ...(res.error !== undefined ? { error: res.error } : {}),
        ...(res.status !== undefined ? { status: res.status } : {}),
        ...(res.retryable !== undefined ? { retryable: res.retryable } : {}),
        ...(res.rateLimited !== undefined ? { rateLimited: res.rateLimited } : {}),
        ...(res.timedOut !== undefined ? { timedOut: res.timedOut } : {}),
      };
    }
    const scores = interpretDecisionRecallBatchResponse(res.payload, rows);
    if (scores.size === 0) {
      // HTTP 200 but completely empty/missing answers: legacy treats this as a
      // retryable empty response (`scoreGroup` only accepts size > 0), never a
      // successful batch with zero scores.
      return {
        ok: false,
        fatal: false,
        aborted: false,
        scores,
        error: DECISION_RECALL_EMPTY_SCORES_ERROR,
        ...(res.status !== undefined ? { status: res.status } : {}),
        retryable: true,
      };
    }
    return {
      ok: true,
      fatal: false,
      aborted: false,
      scores,
    };
  }

  /** Evaluates whether content is written well (`probabilities['好'] >= threshold / 100`). */
  async judgeContentQuality(
    config: DecisionRequestConfig,
    text: string,
    thresholdPercent: number,
  ): Promise<ContentQualityDecisionResult> {
    const body = buildContentQualityDecisionBody(config.model.trim(), text);
    const res = await this.postDecisionJson(config, body);
    if (!res.ok) {
      return {
        kind: 'error',
        fatal: res.fatal,
        aborted: res.aborted,
        message: res.error ?? '决策模型请求失败',
      };
    }
    return interpretContentQualityDecisionResponse(res.payload, thresholdPercent);
  }

  /** Fetches public OpenRouter decision models list (no key required). */
  async fetchOpenRouterDecisionModels(options?: {
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }): Promise<DecisionModelOption[]> {
    const fetchImpl = this.fetchFn ?? (typeof fetch === 'function' ? fetch : undefined);
    if (!fetchImpl) {
      throw new Error('当前环境不支持 fetch 请求');
    }

    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs;
    const controller = new AbortController();
    const onExternalAbort = (): void => controller.abort();
    options?.signal?.addEventListener('abort', onExternalAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetchImpl(OPENROUTER_DECISION_MODELS_URL, {
        method: 'GET',
        credentials: 'omit',
        redirect: 'error',
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const body: unknown = await response.json();
      if (!isRecord(body) || !Array.isArray(body['data'])) {
        return [];
      }
      const optionsOut: DecisionModelOption[] = [];
      for (const item of body['data']) {
        if (!isRecord(item) || typeof item['id'] !== 'string') continue;
        const arch = item['architecture'];
        const modalities = isRecord(arch) ? arch['output_modalities'] : undefined;
        if (!Array.isArray(modalities) || !modalities.includes('decisions')) continue;
        optionsOut.push({
          id: item['id'],
          name: typeof item['name'] === 'string' && item['name'] ? item['name'] : item['id'],
          free: isFreePricing(item['pricing']),
        });
      }
      return optionsOut;
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener('abort', onExternalAbort);
    }
  }
}
