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
  DecisionApiClient,
  decisionRecallLevelLabel,
} from './decision-api-client';
import { cleanFloorTextForRecall } from './local-recall-engine';
import {
  DEFAULT_MODEL_FIXED_COUNT,
  resolveRecallDecisionEndpoint,
  type ExtendedChronicleRecallSettings,
} from './recall-settings';

// ─── Public Types ───────────────────────────────────────────────────────────

export interface ModelChronicleRecallOptions {
  readonly userInput: string;
  readonly recentMessages?: readonly string[];
  readonly worldbookText?: string;
  readonly candidateRowKeys?: ReadonlySet<string>;
  readonly rows: readonly ChronicleRecallRow[];
  readonly settings: ExtendedChronicleRecallSettings;
  readonly aiGateway?: IAiGateway;
  readonly decisionClient?: DecisionApiClient;
  readonly fetchFn?: typeof fetch;
  readonly signal?: AbortSignal;
}

export interface ModelChronicleRecallResult {
  readonly hits: RecallHit[];
  readonly error?: string;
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

  const ordered = deduplicateAndOrderRows(options.rows);
  if (ordered.length === 0) {
    return { hits: [] };
  }

  const maxRecallCount = Math.max(0, Math.floor(options.settings.maxRecallCount));
  // Model recall always pins the latest 5 chronicle rows (independent of localFixedCount).
  const splitIndex = Math.max(0, ordered.length - DEFAULT_MODEL_FIXED_COUNT);
  const fixedRows = ordered.slice(splitIndex);
  let poolRows = ordered.slice(0, splitIndex);

  // Optional crossfire / vector candidate pool narrowing
  if (options.candidateRowKeys && options.candidateRowKeys.size > 0) {
    const narrowed = poolRows.filter(
      row => options.candidateRowKeys!.has(row.rowId) || options.candidateRowKeys!.has(row.indexCode),
    );
    if (narrowed.length > 0) {
      poolRows = narrowed;
    }
  }

  const fixedHits: RecallHit[] = fixedRows.map(row => ({
    row,
    score: 0,
    pinned: true,
    reasons: ['最新固定'],
  }));

  if (poolRows.length === 0 || maxRecallCount === 0) {
    return { hits: fixedHits };
  }

  // Short-circuit: if candidate pool fits within maxRecallCount, skip scoring requests.
  if (poolRows.length <= maxRecallCount) {
    const allPoolHits: RecallHit[] = poolRows.map(row => ({
      row,
      score: 5,
      pinned: false,
      reasons: ['候选未超上限，直接保留'],
    }));
    const combined = [...allPoolHits, ...fixedHits].sort(
      (a, b) => a.row.rowIndex - b.row.rowIndex,
    );
    return { hits: combined };
  }

  const cleanedFloors = (options.recentMessages ?? [])
    .map(msg => cleanFloorTextForRecall(msg))
    .filter(Boolean);
  const worldbookText = String(options.worldbookText ?? '').trim();

  const resolvedEndpoint = resolveRecallDecisionEndpoint(options.settings);
  if (resolvedEndpoint !== null) {
    return runDecisionEndpointRecall(
      options,
      resolvedEndpoint,
      fixedHits,
      poolRows,
      cleanedFloors,
      worldbookText,
      maxRecallCount,
    );
  }

  // Fallback for explicit `default_preset` chat-model recall mode
  if (!options.aiGateway) {
    return {
      hits: fixedHits,
      error: 'AI 网关不可用，已降级保留最新固定纪要。',
    };
  }

  return runGatewayPresetRecall(
    options,
    options.aiGateway,
    fixedHits,
    poolRows,
    cleanedFloors,
    worldbookText,
    maxRecallCount,
  );
}

async function runDecisionEndpointRecall(
  options: ModelChronicleRecallOptions,
  endpoint: NonNullable<ReturnType<typeof resolveRecallDecisionEndpoint>>,
  fixedHits: readonly RecallHit[],
  poolRows: readonly ChronicleRecallRow[],
  cleanedFloors: readonly string[],
  worldbookText: string,
  maxRecallCount: number,
): Promise<ModelChronicleRecallResult> {
  if (!endpoint.url) {
    return {
      hits: [...fixedHits],
      error: '未配置决策召回接口地址，已降级保留最新固定纪要。',
    };
  }
  if (!endpoint.apiKey) {
    return {
      hits: [...fixedHits],
      error: '未填写决策召回 API Key，已降级保留最新固定纪要。',
    };
  }
  if (!endpoint.model) {
    return {
      hits: [...fixedHits],
      error: '未配置决策召回模型名称，已降级保留最新固定纪要。',
    };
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

  const fatalController = new AbortController();
  const onExternalAbort = (): void => {
    if (!fatalController.signal.aborted) {
      fatalController.abort(options.signal?.reason);
    }
  };
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });

  let fatalError: string | undefined;
  let taskResults: DecisionBatchTaskResult[];
  try {
    taskResults = await mapWithBoundedConcurrency<BatchTask, DecisionBatchTaskResult>(
      tasks,
      concurrency,
      async (task, _index, taskSignal) => {
        let lastErrorMessage = '决策召回请求失败。';
        for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
          if (options.signal?.aborted) {
            throw createAbortError(options.signal);
          }
          if (fatalController.signal.aborted) {
            return {
              ok: false,
              fatal: true,
              scores: new Map<string, number>(),
              ...(fatalError !== undefined ? { error: fatalError } : {}),
            };
          }

          const res = await client.scoreRecallBatch(
            {
              url: endpoint.url,
              apiKey: endpoint.apiKey,
              model: endpoint.model,
              signal: taskSignal,
            },
            state,
            task.batchRows,
            scoringContent,
          );

          if (res.aborted) {
            if (options.signal?.aborted) {
              throw createAbortError(options.signal);
            }
            return {
              ok: false,
              fatal: true,
              scores: new Map<string, number>(),
              ...(fatalError !== undefined ? { error: fatalError } : {}),
            };
          }

          if (res.ok) {
            return {
              ok: true,
              fatal: false,
              scores: res.scores,
            };
          }

          lastErrorMessage = res.error ?? lastErrorMessage;
          if (res.fatal) {
            if (fatalError === undefined) {
              fatalError = lastErrorMessage;
            }
            fatalController.abort(new Error(lastErrorMessage));
            return {
              ok: false,
              fatal: true,
              scores: new Map<string, number>(),
              error: lastErrorMessage,
            };
          }
        }

        return {
          ok: false,
          fatal: false,
          scores: new Map<string, number>(),
          error: lastErrorMessage,
        };
      },
      fatalController.signal,
    );
  } catch (error) {
    if (options.signal?.aborted) {
      throw createAbortError(options.signal);
    }
    if (fatalError !== undefined) {
      return { hits: [...fixedHits], error: fatalError };
    }
    throw error;
  } finally {
    options.signal?.removeEventListener('abort', onExternalAbort);
  }

  const scoreSumByRowId = new Map<string, number>();
  const scoreCountByRowId = new Map<string, number>();
  let totalSuccess = 0;
  let firstError: string | undefined = fatalError;

  for (const res of taskResults) {
    if (!res.ok) {
      if (firstError === undefined && res.error) {
        firstError = res.error;
      }
      continue;
    }
    totalSuccess += 1;
    for (const [rowId, score] of res.scores.entries()) {
      scoreSumByRowId.set(rowId, (scoreSumByRowId.get(rowId) ?? 0) + score);
      scoreCountByRowId.set(rowId, (scoreCountByRowId.get(rowId) ?? 0) + 1);
    }
  }

  if (totalSuccess === 0) {
    return {
      hits: [...fixedHits],
      error: firstError ?? '决策召回全部批次失败，已降级保留最新固定纪要。',
    };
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

  return firstError !== undefined
    ? { hits: combined, error: firstError }
    : { hits: combined };
}

async function runGatewayPresetRecall(
  options: ModelChronicleRecallOptions,
  aiGateway: IAiGateway,
  fixedHits: readonly RecallHit[],
  poolRows: readonly ChronicleRecallRow[],
  cleanedFloors: readonly string[],
  worldbookText: string,
  maxRecallCount: number,
): Promise<ModelChronicleRecallResult> {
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

  const taskResults = await mapWithBoundedConcurrency<BatchTask, GatewayBatchTaskResult>(
    tasks,
    concurrency,
    async (task, _index, taskSignal) => {
      const messages = buildBatchMessages(
        options.userInput,
        cleanedFloors,
        worldbookText,
        task.batchRows,
        options.settings,
      );

      let lastErrorMessage = '模型召回请求失败。';
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        if (taskSignal?.aborted) {
          throw createAbortError(taskSignal);
        }
        try {
          const response = await aiGateway.complete({
            namespace: 'decision-recall',
            role: 'recall',
            presetId: options.settings.presetId,
            messages,
            signal: taskSignal,
            maxRetries: 0,
          });
          if (taskSignal?.aborted) {
            throw createAbortError(taskSignal);
          }
          const selectedCodes = parseRecalledIndexCodes(response.content, task.batchRows);
          return {
            batchIndex: task.batchIndex,
            ok: true,
            selectedCodes,
          };
        } catch (error) {
          if (isAbortError(error, taskSignal)) {
            throw error instanceof Error ? error : createAbortError(taskSignal!);
          }
          lastErrorMessage = error instanceof Error ? error.message : String(error);
        }
      }

      return {
        batchIndex: task.batchIndex,
        ok: false,
        selectedCodes: [],
        error: lastErrorMessage,
      };
    },
    options.signal,
  );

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
  let firstError: string | undefined;

  for (const res of taskResults) {
    if (!res.ok) {
      if (firstError === undefined && res.error) {
        firstError = res.error;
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

  if (totalSuccess === 0) {
    return {
      hits: [...fixedHits],
      error: firstError ?? '模型召回全部批次失败。',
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

  return firstError !== undefined
    ? { hits: combined, error: firstError }
    : { hits: combined };
}
