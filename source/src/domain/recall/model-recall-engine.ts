/**
 * domain/recall/model-recall-engine.ts — Batched decision-model chronicle recall.
 *
 * For `openrouter`, `siliconflow`, `aihubmix`, and `custom` decision endpoints,
 * delegates directly to `DecisionApiClient` (raw POST, never `/chat/completions`),
 * averages 1–5 weighted probability scores across `judgeRuns`, stops early on fatal
 * HTTP statuses (401/402/403/404), always pins the latest 5 rows (independent of
 * `localFixedCount`), short-circuits when `poolRows.length <= maxRecallCount`, and
 * degrades gracefully to the latest 5 rows when API key is missing or all batches fail.
 *
 * When provider is `default_preset`, falls back to chat-model voting via `IAiGateway`.
 *
 * Zero global mutable state, zero `any`, zero legacy imports.
 */

import { mapWithBoundedConcurrency } from '../../core/concurrency';
import type { AiChatMessage, IAiGateway } from '../contracts';
import type {
  ChronicleRecallRow,
  RecallHit,
} from '../m4-contracts';
import {
  buildDecisionRecallState,
  DECISION_RECALL_EMPTY_SCORES_ERROR,
  DECISION_RECALL_RATE_LIMITED_RETRY_DELAY_MS,
  DECISION_RECALL_RETRY_DELAY_MS,
  DECISION_RECALL_TIMEOUT_MS,
  DecisionApiClient,
  decisionRecallLevelLabel,
  resolveDecisionRecallTotalTimeoutMs,
} from './decision-api-client';
import { cleanFloorTextForRecall, type CleanFloorTextForRecallOptions } from './local-recall-engine';
import {
  DECISION_RECALL_PROVIDER_LABELS,
  DEFAULT_MODEL_FIXED_COUNT,
  resolveRecallDecisionEndpoint,
  type ExtendedChronicleRecallSettings,
} from './recall-settings';

// ─── Public Types ───────────────────────────────────────────────────────────

export type RecallCandidateSource = 'all' | 'crossfire_index' | 'local' | 'none';

export interface RecallProgressEvent {
  readonly phase: 'start' | 'batch_done' | 'batch_failed' | 'worldbook_loaded' | 'done';
  readonly batchIndex?: number;
  readonly runIndex?: number;
  readonly totalBatches?: number;
  readonly completedBatches?: number;
  readonly successfulBatches?: number;
  readonly message?: string;
}

export type RecallProgressCallback = (event: RecallProgressEvent) => void;
export type RecallSleepFn = (ms: number, signal?: AbortSignal) => Promise<void>;

export interface ModelChronicleRecallOptions {
  readonly userInput: string;
  readonly recentMessages?: readonly string[];
  readonly worldbookText?: string;
  /** Lazy worldbook loader — invoked only when scoring is actually about to happen. */
  readonly worldbookTextLoader?: () => Promise<string | undefined>;
  readonly candidateRowKeys?: ReadonlySet<string>;
  readonly candidateSource?: 'crossfire_index' | 'all';
  readonly rows: readonly ChronicleRecallRow[];
  readonly settings: ExtendedChronicleRecallSettings;
  readonly aiGateway?: IAiGateway;
  readonly decisionClient?: DecisionApiClient;
  readonly fetchFn?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly onProgress?: RecallProgressCallback;
  /** Whole-run deadline override (default 90s × judgeRuns). */
  readonly totalTimeoutMs?: number;
  /** Active plot/time-recall preset `contextExcludeRules`; wins over the settings copy. Merged with built-in noise rules. */
  readonly contextExcludeRules?: unknown;
  readonly contextExcludeTags?: string;
  readonly sleep?: RecallSleepFn;
  readonly retryDelayMs?: (attempt: number, rateLimited: boolean) => number;
}

export interface ModelChronicleRecallResult {
  readonly hits: RecallHit[];
  readonly error?: string;
  readonly candidateCount?: number;
  readonly candidateSource?: RecallCandidateSource;
  readonly scored?: readonly RecallHit[];
  readonly unscored?: readonly RecallHit[];
  readonly fixed?: readonly RecallHit[];
  readonly batchCount?: number;
  readonly failedBatchCount?: number;
  readonly failedRunCount?: number;
  readonly worldbookChars?: number;
  readonly missingKey?: boolean;
  readonly missingField?: string;
  /** Raw endpoint validation error when the configured URL is present but invalid. */
  readonly endpointError?: string;
  readonly providerLabel?: string;
  readonly errors?: readonly string[];
  readonly unscoredCount?: number;
  /** True when the whole-run deadline stopped unfinished batches. */
  readonly timedOut?: boolean;
}

interface RecallResultStats {
  readonly candidateCount: number;
  readonly candidateSource: RecallCandidateSource;
  readonly batchCount: number;
  readonly worldbookChars: number;
  readonly providerLabel: string;
}

function emitRecallProgress(
  callback: RecallProgressCallback | undefined,
  event: RecallProgressEvent,
): void {
  if (!callback) return;
  try {
    callback(event);
  } catch {
    // Progress observers must never break recall.
  }
}

function defaultRecallSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError(signal));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(createAbortError(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function resolveRetryDelayMs(
  options: ModelChronicleRecallOptions,
  attempt: number,
  rateLimited: boolean,
): number {
  if (options.retryDelayMs) return Math.max(0, options.retryDelayMs(attempt, rateLimited));
  const base = rateLimited ? DECISION_RECALL_RATE_LIMITED_RETRY_DELAY_MS : DECISION_RECALL_RETRY_DELAY_MS;
  return base * (attempt + 1);
}

async function sleepBeforeRetry(
  options: ModelChronicleRecallOptions,
  attempt: number,
  rateLimited: boolean,
  signal?: AbortSignal,
): Promise<void> {
  const sleep = options.sleep ?? defaultRecallSleep;
  await sleep(resolveRetryDelayMs(options, attempt, rateLimited), signal);
}

/** Whole-run deadline: explicit override, else 90s × judgeRuns (legacy `d681465c`). */
function resolveTotalTimeoutMsForRun(options: ModelChronicleRecallOptions, judgeRuns: number): number {
  return options.totalTimeoutMs !== undefined && Number.isFinite(options.totalTimeoutMs) && options.totalTimeoutMs > 0
    ? Math.floor(options.totalTimeoutMs)
    : resolveDecisionRecallTotalTimeoutMs(judgeRuns);
}

/**
 * Races `promise` against `signal` so a worker that ignores its AbortSignal
 * (a hanging gateway/loader) can never stall the whole run past the deadline.
 */
function raceWithAbortSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(createAbortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value: T) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/** Per-call preset exclude rules win over the settings copy; both merge with built-ins downstream. */
function resolveCleanOptions(options: ModelChronicleRecallOptions): CleanFloorTextForRecallOptions | undefined {
  const excludeRules = options.contextExcludeRules ?? options.settings.contextExcludeRules;
  const excludeTags = options.contextExcludeTags ?? options.settings.contextExcludeTags;
  if (excludeRules === undefined && excludeTags === undefined) return undefined;
  return { excludeRules, excludeTags };
}

async function loadWorldbookText(
  options: ModelChronicleRecallOptions,
): Promise<string> {
  if (options.signal?.aborted) throw createAbortError(options.signal);
  let text = String(options.worldbookText ?? '').trim();
  if (!text && options.worldbookTextLoader) {
    try {
      const loaded = await options.worldbookTextLoader();
      text = String(loaded ?? '').trim();
    } catch (error) {
      if (options.signal?.aborted) {
        throw createAbortError(options.signal);
      }
      if (isAbortError(error, options.signal)) {
        throw error instanceof Error ? error : new Error('Aborted');
      }
      // Worldbook failure degrades to scoring without attached entries.
      text = '';
    }
  }
  if (text) {
    emitRecallProgress(options.onProgress, {
      phase: 'worldbook_loaded',
      message: `worldbookChars=${text.length}`,
    });
  }
  return text;
}

function providerLabelForSettings(settings: ExtendedChronicleRecallSettings): string {
  const effective = settings.providerRaw ?? settings.provider;
  return DECISION_RECALL_PROVIDER_LABELS[effective] ?? '自定义';
}

// ─── Internal Helpers ───────────────────────────────────────────────────────

const RECALL_TAG_BLOCK_PATTERN = /<recall\b[^>]*>([\s\S]*?)<\/recall>/gi;
const CODE_FENCE_PATTERN = /```(?:json)?\s*([\s\S]*?)```/gi;

function createAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  const error = new Error(
    typeof reason === 'string' && reason.length > 0 ? reason : 'Operation aborted',
  );
  error.name = 'AbortError';
  return error;
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error instanceof Error && error.name === 'AbortError') return true;
  return false;
}

function normalizeCode(value: string): string {
  return value.normalize('NFKC').toLowerCase().trim();
}

function deduplicateAndOrderRows(rows: readonly ChronicleRecallRow[]): ChronicleRecallRow[] {
  const byCode = new Map<string, ChronicleRecallRow>();
  for (const row of rows) {
    const code = normalizeCode(row.indexCode);
    if (!code) continue;
    const existing = byCode.get(code);
    if (!existing || existing.rowIndex < row.rowIndex) {
      byCode.set(code, row);
    }
  }
  return Array.from(byCode.values()).sort((a, b) => a.rowIndex - b.rowIndex);
}

function chunkRows(
  rows: readonly ChronicleRecallRow[],
  batchSize: number,
): ChronicleRecallRow[][] {
  const size = Math.max(1, Math.floor(batchSize));
  const chunks: ChronicleRecallRow[][] = [];
  for (let i = 0; i < rows.length; i += size) {
    chunks.push(rows.slice(i, i + size));
  }
  return chunks;
}

function formatRowForPrompt(
  row: ChronicleRecallRow,
  scoringContent: ExtendedChronicleRecallSettings['scoringContent'],
): string {
  const lines = [`编码：${row.indexCode}`];
  if (row.timeSpan) lines.push(`时间：${row.timeSpan}`);
  if (row.location) lines.push(`地点：${row.location}`);
  if (row.recallTags) lines.push(`召回标签：${row.recallTags}`);
  if (row.summary) lines.push(`概要：${row.summary}`);
  if (scoringContent !== 'summary') {
    if (row.chronicle) lines.push(`纪要正文：${row.chronicle}`);
    if (row.dialogue) lines.push(`关键对话：${row.dialogue}`);
  }
  return lines.join('\n');
}

function buildBatchMessages(
  userInput: string,
  recentMessages: readonly string[],
  worldbookText: string,
  batchRows: readonly ChronicleRecallRow[],
  settings: ExtendedChronicleRecallSettings,
): AiChatMessage[] {
  const systemPrompt = [
    '你是一个剧情纪要相关性筛选器。',
    '根据前文与用户最新输入，从给定的候选纪要中选出对接下来剧情发展有影响或需要延续的条目编码。',
    '只输出 <recall>编码1, 编码2</recall>；如果没有相关条目，输出 <recall></recall>。不要编造不存在的编码。',
  ].join('\n');

  const parts: string[] = [];
  if (worldbookText.trim()) {
    parts.push(`【世界书参考】\n${worldbookText.trim()}`);
  }
  const floors = recentMessages.map(msg => msg.trim()).filter(Boolean);
  if (floors.length > 0) {
    parts.push(`【最近前文】\n${floors.join('\n\n')}`);
  }
  parts.push(`【用户最新输入】\n${userInput.trim()}`);
  if (settings.customDirective.trim()) {
    parts.push(`【补充指令】\n${settings.customDirective.trim()}`);
  }
  parts.push(
    `【候选纪要（共 ${batchRows.length} 条）】\n${batchRows.map(row => formatRowForPrompt(row, settings.scoringContent)).join('\n---\n')}`,
  );

  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: parts.join('\n\n') },
  ];
}

function tryExtractCodesFromJson(
  candidateText: string,
  knownCodes: ReadonlyMap<string, string>,
): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidateText);
  } catch {
    return null;
  }

  let items: unknown[] | null = null;
  if (Array.isArray(parsed)) {
    items = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj['codes'])) {
      items = obj['codes'];
    } else if (Array.isArray(obj['recall'])) {
      items = obj['recall'];
    }
  }

  if (!items) return null;

  const matched = new Set<string>();
  for (const item of items) {
    let rawCode: string | null = null;
    if (typeof item === 'string') {
      rawCode = item;
    } else if (item && typeof item === 'object') {
      const entry = item as Record<string, unknown>;
      if (typeof entry['code'] === 'string') rawCode = entry['code'];
      else if (typeof entry['indexCode'] === 'string') rawCode = entry['indexCode'];
    }
    if (!rawCode) continue;
    const canonical = knownCodes.get(normalizeCode(rawCode));
    if (canonical) matched.add(canonical);
  }

  return Array.from(matched);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Extracts canonical index codes matching `knownRows` from a chat-model response.
 * Supports `<recall>...</recall>` blocks, JSON arrays, and explicit code mentions.
 */
export function parseRecalledIndexCodes(
  responseText: string,
  knownRows: readonly ChronicleRecallRow[],
): string[] {
  const knownCodes = new Map<string, string>();
  for (const row of knownRows) {
    const norm = normalizeCode(row.indexCode);
    if (norm) knownCodes.set(norm, row.indexCode);
  }
  if (knownCodes.size === 0 || !responseText.trim()) {
    return [];
  }

  const matched = new Set<string>();

  let foundTagBlock = false;
  RECALL_TAG_BLOCK_PATTERN.lastIndex = 0;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = RECALL_TAG_BLOCK_PATTERN.exec(responseText)) !== null) {
    foundTagBlock = true;
    const body = (tagMatch[1] ?? '').trim();
    if (!body) continue;

    const jsonCodes = tryExtractCodesFromJson(body, knownCodes);
    if (jsonCodes !== null) {
      for (const code of jsonCodes) matched.add(code);
      continue;
    }

    for (const token of body.split(/[,，、;\s]+/)) {
      const canonical = knownCodes.get(normalizeCode(token));
      if (canonical) matched.add(canonical);
    }
  }
  if (foundTagBlock) {
    return Array.from(matched);
  }

  const trimmed = responseText.trim();
  const directJson = tryExtractCodesFromJson(trimmed, knownCodes);
  if (directJson !== null) {
    return directJson;
  }

  CODE_FENCE_PATTERN.lastIndex = 0;
  let fenceMatch: RegExpExecArray | null;
  while ((fenceMatch = CODE_FENCE_PATTERN.exec(responseText)) !== null) {
    const fenced = (fenceMatch[1] ?? '').trim();
    const fenceJson = tryExtractCodesFromJson(fenced, knownCodes);
    if (fenceJson !== null) {
      return fenceJson;
    }
  }

  const arrayStart = trimmed.indexOf('[');
  const arrayEnd = trimmed.lastIndexOf(']');
  if (arrayStart >= 0 && arrayEnd > arrayStart) {
    const sliceJson = tryExtractCodesFromJson(trimmed.slice(arrayStart, arrayEnd + 1), knownCodes);
    if (sliceJson !== null) {
      return sliceJson;
    }
  }

  for (const [normCode, canonical] of knownCodes.entries()) {
    const pattern = new RegExp(`(^|[^a-z0-9_])${escapeRegExp(normCode)}([^a-z0-9_]|$)`, 'i');
    if (pattern.test(trimmed.normalize('NFKC'))) {
      matched.add(canonical);
    }
  }

  return Array.from(matched);
}

// ─── Public API ─────────────────────────────────────────────────────────────

interface BatchTask {
  readonly batchIndex: number;
  readonly batchRows: readonly ChronicleRecallRow[];
  readonly runIndex: number;
}

interface DecisionBatchTaskResult {
  readonly ok: boolean;
  readonly fatal: boolean;
  readonly scores: Map<string, number>;
  readonly error?: string;
}

interface GatewayBatchTaskResult {
  readonly batchIndex: number;
  readonly ok: boolean;
  readonly selectedCodes: readonly string[];
  readonly error?: string;
}

/**
 * Executes batched decision-model chronicle recall.
 * Always pins the latest `DEFAULT_MODEL_FIXED_COUNT` (5) rows — never reuses `localFixedCount`.
 */
export async function runModelChronicleRecall(
  options: ModelChronicleRecallOptions,
): Promise<ModelChronicleRecallResult> {
  if (options.signal?.aborted) {
    throw createAbortError(options.signal);
  }

  const providerLabel = providerLabelForSettings(options.settings);
  const ordered = deduplicateAndOrderRows(options.rows);
  if (ordered.length === 0) {
    return {
      hits: [],
      candidateCount: 0,
      candidateSource: 'none',
      scored: [],
      unscored: [],
      fixed: [],
      batchCount: 0,
      failedBatchCount: 0,
      failedRunCount: 0,
      worldbookChars: 0,
      missingKey: false,
      providerLabel,
      errors: [],
      unscoredCount: 0,
    };
  }

  const maxRecallCount = Math.max(0, Math.floor(options.settings.maxRecallCount));
  // Model recall always pins the latest 5 chronicle rows (independent of localFixedCount).
  const splitIndex = Math.max(0, ordered.length - DEFAULT_MODEL_FIXED_COUNT);
  const fixedRows = ordered.slice(splitIndex);
  let poolRows = ordered.slice(0, splitIndex);

  // Model-scoring candidates are the prepared rows (legacy
  // `buildPreparedRows_ACU`): rows with an empty summary never enter scoring.
  poolRows = poolRows.filter(row => row.summary.trim().length > 0);

  // Crossfire / vector candidate-pool narrowing (legacy
  // `planDecisionRecall_ACU`): once narrowing is active the pool is exactly
  // the rows the index kept (fixed rows already excluded above). An empty
  // narrowed pool — e.g. the index only kept fixed rows — means NO scoring
  // runs at all; it must never fall back to scoring every chronicle row.
  let narrowedByCandidatePool = false;
  const crossfireNarrowingActive = options.candidateRowKeys !== undefined
    && (options.candidateRowKeys.size > 0 || options.candidateSource === 'crossfire_index');
  if (crossfireNarrowingActive && options.candidateRowKeys) {
    const keys = options.candidateRowKeys;
    poolRows = poolRows.filter(row => keys.has(row.rowId) || keys.has(row.indexCode));
    narrowedByCandidatePool = true;
  }
  const candidateSource: RecallCandidateSource = options.candidateSource
    ?? (narrowedByCandidatePool ? 'crossfire_index' : 'all');
  const baseStats: RecallResultStats = {
    candidateCount: poolRows.length,
    candidateSource,
    batchCount: 0,
    worldbookChars: 0,
    providerLabel,
  };

  const fixedHits: RecallHit[] = fixedRows.map(row => ({
    row,
    score: 0,
    pinned: true,
    reasons: ['近期固定'],
  }));

  emitRecallProgress(options.onProgress, {
    phase: 'start',
    message: `candidates=${poolRows.length} source=${candidateSource}`,
  });

  if (poolRows.length === 0 || maxRecallCount === 0) {
    return {
      hits: fixedHits,
      ...baseStats,
      scored: [],
      unscored: [],
      fixed: fixedHits,
      failedBatchCount: 0,
      failedRunCount: 0,
      missingKey: false,
      errors: [],
      unscoredCount: 0,
    };
  }

  // Short-circuit: if candidate pool fits within maxRecallCount, skip scoring
  // requests. These rows are UNSCORED (score 0), never a fake perfect score.
  if (poolRows.length <= maxRecallCount) {
    const allPoolHits: RecallHit[] = poolRows.map(row => ({
      row,
      score: 0,
      pinned: false,
      reasons: ['未打分'],
    }));
    const combined = [...allPoolHits, ...fixedHits].sort(
      (a, b) => a.row.rowIndex - b.row.rowIndex,
    );
    return {
      hits: combined,
      ...baseStats,
      scored: [],
      unscored: allPoolHits,
      fixed: fixedHits,
      failedBatchCount: 0,
      failedRunCount: 0,
      missingKey: false,
      errors: [],
      unscoredCount: 0,
    };
  }

  const cleanOptions = resolveCleanOptions(options);
  const cleanedFloors = (options.recentMessages ?? [])
    .map(msg => cleanFloorTextForRecall(msg, cleanOptions))
    .filter(Boolean);

  const resolvedEndpoint = resolveRecallDecisionEndpoint(options.settings);
  if (resolvedEndpoint !== null) {
    return runDecisionEndpointRecall(
      options,
      resolvedEndpoint,
      fixedHits,
      poolRows,
      cleanedFloors,
      maxRecallCount,
      baseStats,
    );
  }

  // Fallback for explicit `default_preset` chat-model recall mode
  if (!options.aiGateway) {
    return {
      hits: fixedHits,
      error: 'AI 网关不可用，已降级保留最新固定纪要。',
      ...baseStats,
      scored: [],
      unscored: [],
      fixed: fixedHits,
      failedBatchCount: 0,
      failedRunCount: 0,
      missingKey: false,
      errors: ['AI 网关不可用，已降级保留最新固定纪要。'],
      unscoredCount: poolRows.length,
    };
  }

  return runGatewayPresetRecall(
    options,
    options.aiGateway,
    fixedHits,
    poolRows,
    cleanedFloors,
    maxRecallCount,
    baseStats,
  );
}

async function runDecisionEndpointRecall(
  options: ModelChronicleRecallOptions,
  endpoint: NonNullable<ReturnType<typeof resolveRecallDecisionEndpoint>>,
  fixedHits: readonly RecallHit[],
  poolRows: readonly ChronicleRecallRow[],
  cleanedFloors: readonly string[],
  maxRecallCount: number,
  baseStats: RecallResultStats,
): Promise<ModelChronicleRecallResult> {
  const degraded = (
    error: string,
    extra: Partial<ModelChronicleRecallResult> = {},
  ): ModelChronicleRecallResult => ({
    hits: [...fixedHits],
    error,
    ...baseStats,
    providerLabel: endpoint.providerLabel,
    scored: [],
    unscored: [],
    fixed: fixedHits,
    failedBatchCount: 0,
    failedRunCount: 0,
    missingKey: false,
    errors: [error],
    unscoredCount: poolRows.length,
    ...extra,
  });

  // Missing/invalid endpoint configuration is reported BEFORE any scoring
  // (legacy `endpoint.missing` gate), never as 「漏答了 N 条」: every such
  // degradation carries missingKey + missingField (and endpointError when
  // the URL is present but invalid) so the warning layer can say exactly
  // what is missing.
  if (endpoint.endpointError) {
    return degraded(`接口地址无效：${endpoint.endpointError}，已降级保留最新固定纪要。`, {
      missingKey: true,
      missingField: '接口地址',
      endpointError: endpoint.endpointError,
      errors: [endpoint.endpointError],
    });
  }
  if (!endpoint.url) {
    return degraded('还没填接口地址，已降级保留最新固定纪要。', {
      missingKey: true,
      missingField: '接口地址',
    });
  }
  if (endpoint.provider !== 'custom' && !endpoint.apiKey) {
    return degraded('未填写决策召回 API Key，已降级保留最新固定纪要。', {
      missingKey: true,
      missingField: 'Key',
    });
  }
  if (!endpoint.model) {
    return degraded('还没填模型名，已降级保留最新固定纪要。', {
      missingKey: true,
      missingField: '模型名',
    });
  }

  const batches = chunkRows(poolRows, options.settings.batchSize);
  const judgeRuns = Math.max(1, Math.floor(options.settings.judgeRuns));
  const concurrency = Math.max(1, Math.floor(options.settings.concurrency));
  const maxRetries = Math.max(0, Math.floor(options.settings.maxRetries));

  const tasks: BatchTask[] = [];
  for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
    const batchRows = batches[batchIndex];
    if (!batchRows || batchRows.length === 0) continue;
    for (let runIndex = 0; runIndex < judgeRuns; runIndex += 1) {
      tasks.push({ batchIndex, batchRows, runIndex });
    }
  }

  // One stop controller for: user abort, fatal HTTP status, total deadline.
  // The concurrency map is deliberately NOT given this signal — fatal/total
  // stops must preserve already-scored batches instead of discarding them.
  // The controller + total-deadline timer are armed BEFORE the worldbook
  // load (legacy runSignal covers sources.loadWorldbookContent), so a
  // slow/hung host worldbook read is bounded by totalTimeoutMs instead of
  // blocking the whole recall forever.
  const runController = new AbortController();
  let stopError: string | undefined;
  const stopWith = (message: string): void => {
    if (stopError === undefined) stopError = message;
    if (!runController.signal.aborted) runController.abort(new Error(message));
  };
  const onExternalAbort = (): void => {
    if (!runController.signal.aborted) {
      runController.abort(options.signal?.reason);
    }
  };
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });

  const totalTimeoutMs = resolveTotalTimeoutMsForRun(options, judgeRuns);
  let timedOut = false;
  const totalTimer = setTimeout(() => {
    timedOut = true;
    stopWith(`决策召回总时长超过时限，未打完分的组已跳过（${Math.round(totalTimeoutMs / 1000)} 秒）`);
  }, totalTimeoutMs);

  // Worldbook entries are loaded ONLY now that scoring will really happen;
  // a load failure (or the deadline firing mid-load) degrades to scoring
  // without them — every task below then finishes as a timed-out failure,
  // so the run still degrades to the fixed rows instead of hanging.
  let worldbookText = '';
  try {
    worldbookText = await raceWithAbortSignal(loadWorldbookText(options), runController.signal);
  } catch (error) {
    if (options.signal?.aborted) {
      clearTimeout(totalTimer);
      options.signal?.removeEventListener('abort', onExternalAbort);
      throw createAbortError(options.signal);
    }
    void error;
    worldbookText = '';
  }

  const client = options.decisionClient ?? new DecisionApiClient({
    ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
  });
  const scoringContent = options.settings.scoringContent === 'summary' ? 'summary' : 'full';
  const state = buildDecisionRecallState({
    aiFloors: cleanedFloors,
    userInput: options.userInput,
    ...(worldbookText ? { worldbook: worldbookText } : {}),
  });

  const stats: RecallResultStats = {
    ...baseStats,
    providerLabel: endpoint.providerLabel,
    batchCount: batches.length,
    worldbookChars: worldbookText.length,
  };
  let completedTasks = 0;
  let fatalError: string | undefined;
  let taskResults: DecisionBatchTaskResult[];
  try {
    taskResults = await mapWithBoundedConcurrency<BatchTask, DecisionBatchTaskResult>(
      tasks,
      concurrency,
      async (task) => {
        const finishFailure = (error: string, fatal: boolean): DecisionBatchTaskResult => {
          completedTasks += 1;
          emitRecallProgress(options.onProgress, {
            phase: 'batch_failed',
            batchIndex: task.batchIndex,
            runIndex: task.runIndex,
            totalBatches: batches.length,
            completedBatches: completedTasks,
            message: error,
          });
          return { ok: false, fatal, scores: new Map<string, number>(), error };
        };

        let lastErrorMessage = '决策召回请求失败。';
        for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
          if (options.signal?.aborted) {
            throw createAbortError(options.signal);
          }
          if (runController.signal.aborted) {
            return finishFailure(stopError ?? fatalError ?? '决策召回已停止。', true);
          }

          const res = await client.scoreRecallBatch(
            {
              url: endpoint.url,
              apiKey: endpoint.apiKey,
              model: endpoint.model,
              provider: endpoint.provider,
              allowEmptyApiKey: endpoint.provider === 'custom',
              timeoutMs: DECISION_RECALL_TIMEOUT_MS,
              signal: runController.signal,
            },
            state,
            task.batchRows,
            scoringContent,
          );

          if (res.aborted) {
            if (options.signal?.aborted) {
              throw createAbortError(options.signal);
            }
            return finishFailure(stopError ?? fatalError ?? '决策召回已停止。', true);
          }

          if (res.ok && res.scores.size === 0) {
            // HTTP 200 with completely empty/missing answers is a retryable
            // empty response (legacy `scoreGroup` only accepts size > 0) —
            // defended here too so any DecisionApiClient-shaped result retries.
            lastErrorMessage = DECISION_RECALL_EMPTY_SCORES_ERROR;
            if (attempt >= maxRetries) {
              return finishFailure(lastErrorMessage, false);
            }
            try {
              await sleepBeforeRetry(options, attempt, false, runController.signal);
            } catch {
              if (options.signal?.aborted) throw createAbortError(options.signal);
              return finishFailure(stopError ?? lastErrorMessage, true);
            }
            if (options.signal?.aborted) throw createAbortError(options.signal);
            if (runController.signal.aborted) {
              return finishFailure(stopError ?? lastErrorMessage, true);
            }
            continue;
          }

          if (res.ok) {
            completedTasks += 1;
            emitRecallProgress(options.onProgress, {
              phase: 'batch_done',
              batchIndex: task.batchIndex,
              runIndex: task.runIndex,
              totalBatches: batches.length,
              completedBatches: completedTasks,
            });
            return {
              ok: true,
              fatal: false,
              scores: res.scores,
            };
          }

          lastErrorMessage = res.error ?? lastErrorMessage;
          if (res.fatal) {
            if (fatalError === undefined) fatalError = lastErrorMessage;
            stopWith(lastErrorMessage);
            return finishFailure(lastErrorMessage, true);
          }

          // Timeouts and non-retryable statuses (400/413/422…) fail this batch
          // immediately; 429/5xx/network errors retry with abortable backoff.
          const retryable = res.retryable !== false && res.timedOut !== true;
          if (!retryable || attempt >= maxRetries) {
            return finishFailure(lastErrorMessage, false);
          }
          try {
            await sleepBeforeRetry(options, attempt, res.rateLimited === true, runController.signal);
          } catch {
            if (options.signal?.aborted) throw createAbortError(options.signal);
            return finishFailure(stopError ?? lastErrorMessage, true);
          }
          if (options.signal?.aborted) throw createAbortError(options.signal);
          if (runController.signal.aborted) {
            return finishFailure(stopError ?? lastErrorMessage, true);
          }
        }

        return finishFailure(lastErrorMessage, false);
      },
    );
  } catch (error) {
    if (options.signal?.aborted) {
      throw createAbortError(options.signal);
    }
    if (stopError !== undefined) {
      // A worker threw outside the handled paths (e.g. aborted backoff):
      // keep the stop reason and degrade to fixed rows with full stats.
      return degraded(stopError, {
        ...stats,
        failedBatchCount: batches.length,
        failedRunCount: tasks.length,
        unscoredCount: poolRows.length,
        ...(timedOut ? { timedOut: true } : {}),
      });
    }
    throw error;
  } finally {
    clearTimeout(totalTimer);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }

  const scoreSumByRowId = new Map<string, number>();
  const scoreCountByRowId = new Map<string, number>();
  let totalSuccess = 0;
  let firstError: string | undefined = fatalError;
  let failedRunCount = 0;
  const successfulBatches = new Set<number>();
  const errors: string[] = [];
  const seenErrors = new Set<string>();
  const recordError = (message: string): void => {
    if (!seenErrors.has(message)) {
      seenErrors.add(message);
      errors.push(message);
    }
  };
  if (fatalError !== undefined) recordError(fatalError);
  if (stopError !== undefined) recordError(stopError);

  taskResults.forEach((res, index) => {
    const task = tasks[index];
    if (!res.ok) {
      failedRunCount += 1;
      if (firstError === undefined && res.error) firstError = res.error;
      if (res.error) recordError(res.error);
      return;
    }
    totalSuccess += 1;
    if (task) successfulBatches.add(task.batchIndex);
    for (const [rowId, score] of res.scores.entries()) {
      scoreSumByRowId.set(rowId, (scoreSumByRowId.get(rowId) ?? 0) + score);
      scoreCountByRowId.set(rowId, (scoreCountByRowId.get(rowId) ?? 0) + 1);
    }
  });
  const failedBatchCount = Math.max(0, batches.length - successfulBatches.size);

  if (totalSuccess === 0) {
    return degraded(firstError ?? '决策召回全部批次失败，已降级保留最新固定纪要。', {
      ...stats,
      failedBatchCount,
      failedRunCount,
      errors,
      ...(timedOut ? { timedOut: true } : {}),
    });
  }

  const scoredHits: RecallHit[] = [];
  for (const row of poolRows) {
    const count = scoreCountByRowId.get(row.rowId) ?? 0;
    if (count === 0) continue;
    const avgScore = (scoreSumByRowId.get(row.rowId) ?? 0) / count;
    const label = decisionRecallLevelLabel(avgScore);
    scoredHits.push({
      row,
      score: avgScore,
      pinned: false,
      reasons: [`${avgScore.toFixed(2)} 分 · ${label}`],
    });
  }

  scoredHits.sort(
    (a, b) => b.score - a.score || b.row.rowIndex - a.row.rowIndex,
  );

  const selectedNonPinned = scoredHits.slice(0, maxRecallCount);
  const combined = [...fixedHits, ...selectedNonPinned].sort(
    (a, b) => a.row.rowIndex - b.row.rowIndex,
  );

  const unscoredCount = poolRows.filter(row => !scoreCountByRowId.has(row.rowId)).length;
  emitRecallProgress(options.onProgress, {
    phase: 'done',
    totalBatches: batches.length,
    successfulBatches: successfulBatches.size,
  });
  return {
    hits: combined,
    ...(firstError !== undefined ? { error: firstError } : {}),
    ...stats,
    scored: scoredHits,
    unscored: [],
    fixed: fixedHits,
    failedBatchCount,
    failedRunCount,
    missingKey: false,
    errors,
    unscoredCount,
    ...(timedOut ? { timedOut: true } : {}),
  };
}

async function runGatewayPresetRecall(
  options: ModelChronicleRecallOptions,
  aiGateway: IAiGateway,
  fixedHits: readonly RecallHit[],
  poolRows: readonly ChronicleRecallRow[],
  cleanedFloors: readonly string[],
  maxRecallCount: number,
  baseStats: RecallResultStats,
): Promise<ModelChronicleRecallResult> {
  const judgeRuns = Math.max(1, Math.floor(options.settings.judgeRuns));
  const concurrency = Math.max(1, Math.floor(options.settings.concurrency));
  const maxRetries = Math.max(0, Math.floor(options.settings.maxRetries));

  // One stop controller for: user abort + the whole-run deadline (default
  // 90s × judgeRuns, legacy `d681465c`). The concurrency map is deliberately
  // NOT given this signal — a deadline stop must preserve already-voted
  // batches instead of discarding them — and each gateway attempt is raced
  // against it so a gateway that ignores its AbortSignal can never hang the
  // recall indefinitely.
  const runController = new AbortController();
  let stopError: string | undefined;
  let timedOut = false;
  const stopWith = (message: string): void => {
    if (stopError === undefined) stopError = message;
    if (!runController.signal.aborted) runController.abort(new Error(message));
  };
  const onExternalAbort = (): void => {
    if (!runController.signal.aborted) {
      runController.abort(options.signal?.reason);
    }
  };
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });

  const totalTimeoutMs = resolveTotalTimeoutMsForRun(options, judgeRuns);
  const totalTimer = setTimeout(() => {
    timedOut = true;
    stopWith(`决策召回总时长超过时限，未打完分的组已跳过（${Math.round(totalTimeoutMs / 1000)} 秒）`);
  }, totalTimeoutMs);

  try {
    let worldbookText = '';
    try {
      worldbookText = await raceWithAbortSignal(loadWorldbookText(options), runController.signal);
    } catch (error) {
      if (options.signal?.aborted) throw createAbortError(options.signal);
      // Deadline fired during worldbook load: continue without it — every
      // task below finishes immediately as a timed-out failure, so the run
      // still degrades to the fixed rows instead of hanging.
      worldbookText = '';
      void error;
    }

    const batches = chunkRows(poolRows, options.settings.batchSize);
    const stats: RecallResultStats = {
      ...baseStats,
      batchCount: batches.length,
      worldbookChars: worldbookText.length,
    };

    const tasks: BatchTask[] = [];
    for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
      const batchRows = batches[batchIndex];
      if (!batchRows || batchRows.length === 0) continue;
      for (let runIndex = 0; runIndex < judgeRuns; runIndex += 1) {
        tasks.push({ batchIndex, batchRows, runIndex });
      }
    }

    let completedTasks = 0;
    let taskResults: GatewayBatchTaskResult[];
    try {
      taskResults = await mapWithBoundedConcurrency<BatchTask, GatewayBatchTaskResult>(
        tasks,
        concurrency,
        async (task) => {
          const finishFailure = (error: string): GatewayBatchTaskResult => {
            completedTasks += 1;
            emitRecallProgress(options.onProgress, {
              phase: 'batch_failed',
              batchIndex: task.batchIndex,
              runIndex: task.runIndex,
              totalBatches: batches.length,
              completedBatches: completedTasks,
              message: error,
            });
            return {
              batchIndex: task.batchIndex,
              ok: false,
              selectedCodes: [],
              error,
            };
          };

          const messages = buildBatchMessages(
            options.userInput,
            cleanedFloors,
            worldbookText,
            task.batchRows,
            options.settings,
          );

          let lastErrorMessage = '模型召回请求失败。';
          for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
            if (options.signal?.aborted) {
              throw createAbortError(options.signal);
            }
            if (runController.signal.aborted) {
              return finishFailure(stopError ?? '模型召回已停止。');
            }
            try {
              const response = await raceWithAbortSignal(
                aiGateway.complete({
                  namespace: 'decision-recall',
                  role: 'recall',
                  presetId: options.settings.presetId,
                  messages,
                  signal: runController.signal,
                  maxRetries: 0,
                }),
                runController.signal,
              );
              if (options.signal?.aborted) {
                throw createAbortError(options.signal);
              }
              if (runController.signal.aborted) {
                return finishFailure(stopError ?? '模型召回已停止。');
              }
              const selectedCodes = parseRecalledIndexCodes(response.content, task.batchRows);
              completedTasks += 1;
              emitRecallProgress(options.onProgress, {
                phase: 'batch_done',
                batchIndex: task.batchIndex,
                runIndex: task.runIndex,
                totalBatches: batches.length,
                completedBatches: completedTasks,
              });
              return {
                batchIndex: task.batchIndex,
                ok: true,
                selectedCodes,
              };
            } catch (error) {
              if (options.signal?.aborted) {
                throw createAbortError(options.signal);
              }
              if (runController.signal.aborted) {
                return finishFailure(stopError ?? '模型召回已停止。');
              }
              lastErrorMessage = error instanceof Error ? error.message : String(error);
              if (attempt < maxRetries) {
                try {
                  await sleepBeforeRetry(options, attempt, false, runController.signal);
                } catch {
                  if (options.signal?.aborted) {
                    throw createAbortError(options.signal);
                  }
                  if (runController.signal.aborted) {
                    return finishFailure(stopError ?? lastErrorMessage);
                  }
                  // An injected sleep rejecting for other reasons must not
                  // lose the retry — fall through to the next attempt.
                }
                if (options.signal?.aborted) {
                  throw createAbortError(options.signal);
                }
                if (runController.signal.aborted) {
                  return finishFailure(stopError ?? lastErrorMessage);
                }
              }
            }
          }

          return finishFailure(lastErrorMessage);
        },
      );
    } catch (error) {
      if (options.signal?.aborted) {
        throw createAbortError(options.signal);
      }
      throw error;
    }

    const successfulRunsByBatch = new Map<number, number>();
    const batchIndexByCode = new Map<string, number>();
    const rowByCode = new Map<string, ChronicleRecallRow>();
    for (let b = 0; b < batches.length; b += 1) {
      const batch = batches[b];
      if (!batch) continue;
      for (const row of batch) {
        batchIndexByCode.set(row.indexCode, b);
        rowByCode.set(row.indexCode, row);
      }
    }

    const votesByCode = new Map<string, number>();
    let totalSuccess = 0;
    let failedRunCount = 0;
    let firstError: string | undefined;
    const errors: string[] = [];
    const seenErrors = new Set<string>();

    for (const res of taskResults) {
      if (!res.ok) {
        failedRunCount += 1;
        if (firstError === undefined && res.error) {
          firstError = res.error;
        }
        if (res.error && !seenErrors.has(res.error)) {
          seenErrors.add(res.error);
          errors.push(res.error);
        }
        continue;
      }
      totalSuccess += 1;
      successfulRunsByBatch.set(
        res.batchIndex,
        (successfulRunsByBatch.get(res.batchIndex) ?? 0) + 1,
      );
      for (const code of res.selectedCodes) {
        votesByCode.set(code, (votesByCode.get(code) ?? 0) + 1);
      }
    }
    if (stopError !== undefined && !seenErrors.has(stopError)) {
      seenErrors.add(stopError);
      errors.push(stopError);
    }
    if (firstError === undefined && stopError !== undefined) {
      firstError = stopError;
    }
    const failedBatchCount = Math.max(0, batches.length - successfulRunsByBatch.size);

    if (totalSuccess === 0) {
      return {
        hits: [...fixedHits],
        error: firstError ?? '模型召回全部批次失败。',
        ...stats,
        scored: [],
        unscored: [],
        fixed: fixedHits,
        failedBatchCount,
        failedRunCount,
        missingKey: false,
        errors,
        unscoredCount: poolRows.length,
        ...(timedOut ? { timedOut: true } : {}),
      };
    }

    const votedHits: Array<{ readonly hit: RecallHit; readonly votes: number }> = [];
    for (const [code, votes] of votesByCode.entries()) {
      const row = rowByCode.get(code);
      const batchIdx = batchIndexByCode.get(code);
      if (!row || batchIdx === undefined) continue;
      const totalBatchRuns = successfulRunsByBatch.get(batchIdx) ?? 1;
      const score = votes / totalBatchRuns;
      const reason = judgeRuns > 1
        ? `模型投票 ${votes}/${totalBatchRuns}`
        : '模型召回';

      votedHits.push({
        votes,
        hit: {
          row,
          score,
          pinned: false,
          reasons: [reason],
        },
      });
    }

    votedHits.sort(
      (a, b) =>
        b.hit.score - a.hit.score
        || b.votes - a.votes
        || b.hit.row.rowIndex - a.hit.row.rowIndex,
    );

    const selectedNonPinned = votedHits.slice(0, maxRecallCount).map(entry => entry.hit);
    const combined = [...fixedHits, ...selectedNonPinned].sort(
      (a, b) => a.row.rowIndex - b.row.rowIndex,
    );
    const scoredHits = votedHits.map(entry => entry.hit);
    // Gateway voting answers for every row in a successful batch (absence of a
    // vote means 「无关」, not a missing answer) — only rows in batches with no
    // successful run at all (failed / timed out) count as unscored.
    const unscoredCount = poolRows.filter(row => {
      const batchIdx = batchIndexByCode.get(row.indexCode);
      return batchIdx === undefined || !successfulRunsByBatch.has(batchIdx);
    }).length;
    emitRecallProgress(options.onProgress, {
      phase: 'done',
      totalBatches: batches.length,
      successfulBatches: successfulRunsByBatch.size,
    });

    return {
      hits: combined,
      ...(firstError !== undefined ? { error: firstError } : {}),
      ...stats,
      scored: scoredHits,
      unscored: [],
      fixed: fixedHits,
      failedBatchCount,
      failedRunCount,
      missingKey: false,
      errors,
      unscoredCount,
      ...(timedOut ? { timedOut: true } : {}),
    };
  } finally {
    clearTimeout(totalTimer);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}
