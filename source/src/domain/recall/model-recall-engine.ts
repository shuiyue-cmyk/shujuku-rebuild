/**
 * domain/recall/model-recall-engine.ts — Batched decision-model chronicle recall.
 *
 * Splits candidate rows into batches, executes them with bounded concurrency,
 * supports multi-run voting (`judgeRuns > 1`) and per-batch retries (`maxRetries`),
 * parses index codes from `<recall>...</recall>` blocks, JSON arrays, or explicit
 * matching codes, pins the latest `localFixedCount` rows, and returns hits ordered
 * chronologically.
 *
 * Zero global mutable state, zero legacy imports.
 */

import { mapWithBoundedConcurrency } from '../../core/concurrency';
import type { AiChatMessage, IAiGateway } from '../contracts';
import type {
  ChronicleRecallRow,
  RecallHit,
} from '../m4-contracts';
import {
  buildRecallPresetOverride,
  type ExtendedChronicleRecallSettings,
} from './recall-settings';

// ─── Public Types ───────────────────────────────────────────────────────────

export interface ModelChronicleRecallOptions {
  readonly userInput: string;
  readonly recentMessages?: readonly string[];
  readonly rows: readonly ChronicleRecallRow[];
  readonly settings: ExtendedChronicleRecallSettings;
  readonly aiGateway: IAiGateway;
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
  batchRows: readonly ChronicleRecallRow[],
  settings: ExtendedChronicleRecallSettings,
): AiChatMessage[] {
  const systemPrompt = [
    '你是一个剧情纪要相关性筛选器。',
    '根据前文与用户最新输入，从给定的候选纪要中选出对接下来剧情发展有影响或需要延续的条目编码。',
    '只输出 <recall>编码1, 编码2</recall>；如果没有相关条目，输出 <recall></recall>。不要编造不存在的编码。',
  ].join('\n');

  const parts: string[] = [];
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
 * Extracts canonical index codes matching `batchRows` from a model response.
 * Supports:
 * 1. `<recall>CODE1, CODE2</recall>` XML tag blocks
 * 2. JSON arrays (bare, fenced, or embedded)
 * 3. Explicit index code mentions matching known rows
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

  // Strategy 1: <recall>...</recall> blocks
  let foundTagBlock = false;
  RECALL_TAG_BLOCK_PATTERN.lastIndex = 0;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = RECALL_TAG_BLOCK_PATTERN.exec(responseText)) !== null) {
    foundTagBlock = true;
    const body = (tagMatch[1] ?? '').trim();
    if (!body) continue;

    // Nested JSON inside <recall>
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

  // Strategy 2: JSON array in markdown code fence, whole text, or bracket slice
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

  // Strategy 3: explicit index code tokens appearing in plain text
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

interface BatchTaskResult {
  readonly batchIndex: number;
  readonly ok: boolean;
  readonly selectedCodes: readonly string[];
  readonly error?: string;
}

/**
 * Executes batched decision-model chronicle recall with bounded concurrency,
 * multi-run voting, and per-batch retries.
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

  const fixedCount = Math.max(0, Math.floor(options.settings.localFixedCount));
  const maxRecallCount = Math.max(0, Math.floor(options.settings.maxRecallCount));
  const splitIndex = Math.max(0, ordered.length - fixedCount);
  const fixedRows = ordered.slice(splitIndex);
  const poolRows = ordered.slice(0, splitIndex);

  const fixedHits: RecallHit[] = fixedRows.map(row => ({
    row,
    score: 0,
    pinned: true,
    reasons: ['最新固定'],
  }));

  if (poolRows.length === 0 || maxRecallCount === 0) {
    return { hits: fixedHits };
  }

  const batches = chunkRows(poolRows, options.settings.batchSize);
  const judgeRuns = Math.max(1, Math.floor(options.settings.judgeRuns));
  const concurrency = Math.max(1, Math.floor(options.settings.concurrency));
  const maxRetries = Math.max(0, Math.floor(options.settings.maxRetries));
  const recentMessages = options.recentMessages ?? [];

  const tasks: BatchTask[] = [];
  for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
    const batchRows = batches[batchIndex];
    if (!batchRows || batchRows.length === 0) continue;
    for (let runIndex = 0; runIndex < judgeRuns; runIndex += 1) {
      tasks.push({ batchIndex, batchRows, runIndex });
    }
  }

  const taskResults = await mapWithBoundedConcurrency<BatchTask, BatchTaskResult>(
    tasks,
    concurrency,
    async (task, _index, taskSignal) => {
      const messages = buildBatchMessages(
        options.userInput,
        recentMessages,
        task.batchRows,
        options.settings,
      );

      const presetOverride = buildRecallPresetOverride(options.settings);
      let lastErrorMessage = '模型召回请求失败。';
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        if (taskSignal?.aborted) {
          throw createAbortError(taskSignal);
        }
        try {
          const response = await options.aiGateway.complete({
            namespace: 'decision-recall',
            role: 'recall',
            presetId: options.settings.presetId,
            ...(presetOverride ? { presetOverride } : {}),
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

  // Tally successful runs per batch and votes per canonical row code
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
      hits: fixedHits,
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
