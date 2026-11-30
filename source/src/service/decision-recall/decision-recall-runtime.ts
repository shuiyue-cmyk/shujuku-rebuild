import { settings_ACU } from '../runtime/state-manager';
import { readErrorMessage_ACU, runWithDeadline_ACU } from '../optimization/decision-gate';
import { abortableDelay } from '../../shared/abortable-delay';
import { runWithAbortSignal_ACU } from '../../shared/abort-signal';
import { logDebug_ACU, logWarn_ACU } from '../../shared/utils';
import { maskSensitiveText_ACU } from '../../shared/log-buffer';
import {
  DECISION_RECALL_CODES_PLACEHOLDER_ACU,
  DECISION_RECALL_INPUT_PLACEHOLDER_ACU,
  DECISION_RECALL_TIMEOUT_MS_ACU,
  DECISION_RECALL_TOTAL_TIMEOUT_MS_ACU,
} from '../../shared/decision-recall-defaults';
import {
  normalizeDecisionRecallSettings_ACU,
  resolveDecisionRecallEndpoint_ACU,
  type DecisionRecallSettings_ACU,
} from './decision-recall-settings';
import {
  buildDecisionRecallBatchBody_ACU,
  buildDecisionRecallState_ACU,
  interpretDecisionRecallBatchResponse_ACU,
  type DecisionRecallRow_ACU,
  type DecisionRecallScore_ACU,
} from './decision-recall-scoring';
import {
  chunkDecisionRecallRows_ACU,
  pickDecisionRecallRows_ACU,
  planDecisionRecall_ACU,
} from './decision-recall-selection';
import { collectDecisionRecallAiFloors_ACU } from './decision-recall-context';
import {
  DEFAULT_DECISION_RECALL_SOURCES_ACU,
  collectIndexedCodes_ACU,
  type DecisionRecallSources_ACU,
} from './decision-recall-sources';

export interface DecisionRecallRunDeps_ACU {
  sources?: DecisionRecallSources_ACU;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  timeoutMs?: number;
  totalTimeoutMs?: number;
}

export interface DecisionRecallRunOptions_ACU {
  userInput: string;
  settings?: DecisionRecallSettings_ACU;
  signal?: AbortSignal | null;
}

export interface DecisionRecallScoredEntry_ACU extends DecisionRecallScore_ACU {
  row: DecisionRecallRow_ACU;
}

export type DecisionRecallRunResult_ACU =
  | { status: 'aborted' }
  | { status: 'skipped'; reason: 'no_rows' | 'table_unavailable'; message: string }
  | {
    status: 'ok';
    selected: DecisionRecallRow_ACU[];
    fixed: DecisionRecallRow_ACU[];
    scored: DecisionRecallScoredEntry_ACU[];
    candidateCount: number;
    candidateSource: 'crossfire_index' | 'all_rows';
    batchCount: number;
    failedBatchCount: number;
    judgeRuns: number;
    failedRunCount: number;
    unscoredCount: number;
    worldbookChars: number;
    missingKey: boolean;
    missingField?: string;
    providerLabel: string;
    errors: string[];
  };

type GroupOutcome_ACU =
  | { kind: 'scored'; scores: Map<string, DecisionRecallScore_ACU> }
  | { kind: 'failed'; error: string }
  | { kind: 'aborted' };

export function resolveDecisionRecallTotalTimeoutMs_ACU(judgeRuns: number): number {
  return DECISION_RECALL_TOTAL_TIMEOUT_MS_ACU * Math.max(1, Math.floor(judgeRuns) || 1);
}

function retryDelayMs_ACU(attempt: number, rateLimited: boolean): number {
  return (rateLimited ? 4000 : 1500) * (attempt + 1);
}

const NON_RETRYABLE_STATUSES_ACU = new Set([400, 401, 402, 403, 404, 413, 422]);
const FATAL_STATUSES_ACU = new Set([401, 402, 403, 404]);
const TOTAL_TIMEOUT_ERROR_ACU = '决策召回总时长超过时限，未打完分的组已跳过';

interface GroupRequestOutcome_ACU {
  scores?: Map<string, DecisionRecallScore_ACU>;
  error?: string;
  rateLimited?: boolean;
  retryable?: boolean;
  fatal?: boolean;
}

export async function runDecisionRecall_ACU(
  options: DecisionRecallRunOptions_ACU,
  deps: DecisionRecallRunDeps_ACU = {},
): Promise<DecisionRecallRunResult_ACU> {
  const sources = deps.sources ?? DEFAULT_DECISION_RECALL_SOURCES_ACU;
  const settings = options.settings ?? normalizeDecisionRecallSettings_ACU(settings_ACU?.decisionRecallSettings);
  const signal = options.signal ?? undefined;
  const sleep = deps.sleep ?? ((ms: number, s?: AbortSignal) => abortableDelay(ms, s));
  const isAborted = () => signal?.aborted === true;

  const loaded = await sources.loadRows();
  if (isAborted()) return { status: 'aborted' };
  if (loaded.error) return { status: 'skipped', reason: 'table_unavailable', message: loaded.error };
  if (loaded.rows.length === 0) return { status: 'skipped', reason: 'no_rows', message: '纪要表还没有纪要。' };

  const indexContent = await sources.loadCrossfireIndexContent();
  if (isAborted()) return { status: 'aborted' };
  const candidateCodes = collectIndexedCodes_ACU(indexContent, loaded.rows);
  const plan = planDecisionRecall_ACU(loaded.rows, { candidateCodes, recallCount: settings.recallCount });
  const endpoint = resolveDecisionRecallEndpoint_ACU(settings);
  const base = {
    fixed: plan.fixed,
    candidateCount: plan.pool.length,
    candidateSource: candidateCodes ? 'crossfire_index' as const : 'all_rows' as const,
    providerLabel: endpoint.label,
    judgeRuns: settings.judgeRuns,
    failedRunCount: 0,
    worldbookChars: 0,
  };

  if (!plan.needsScoring) {
    return {
      status: 'ok', ...base, selected: pickDecisionRecallRows_ACU(plan.fixed, plan.pool.map(row => ({ row, score: 0 })), plan.pool.length),
      scored: [], batchCount: 0, failedBatchCount: 0, unscoredCount: 0, missingKey: false, errors: [],
    };
  }
  if (endpoint.missing) {
    return {
      status: 'ok', ...base, selected: [...plan.fixed], scored: [], batchCount: 0, failedBatchCount: 0,
      unscoredCount: plan.pool.length, missingKey: true, missingField: endpoint.missing, errors: [],
    };
  }

  const aiFloors = collectDecisionRecallAiFloors_ACU(sources.loadChat(), settings.contextAiFloors);
  let worldbookContent: string;
  try {
    const scanText = [...aiFloors, options.userInput].join('\n');
    // 宿主的世界书读取可能一直等待。终止只结束本轮的等待，迟到结果由本轮丢弃。
    worldbookContent = await runWithAbortSignal_ACU(signal, () => sources.loadWorldbookContent(scanText));
  } catch (error) {
    if (isAborted()) return { status: 'aborted' };
    throw error;
  }
  if (isAborted()) return { status: 'aborted' };
  const worldbook = String(worldbookContent || '').trim();
  const state = buildDecisionRecallState_ACU({ aiFloors, userInput: options.userInput, worldbook });
  const groups = chunkDecisionRecallRows_ACU(plan.pool, settings.batchSize);
  const fetchImpl = deps.fetch ?? globalThis.fetch;

  const runController = new AbortController();
  const stopRun = () => runController.abort();
  if (signal?.aborted) stopRun();
  signal?.addEventListener('abort', stopRun, { once: true });
  let stopError = '';
  const stopWith = (error: string) => {
    if (!stopError) stopError = error;
    stopRun();
  };
  const totalTimeoutMs = deps.totalTimeoutMs ?? resolveDecisionRecallTotalTimeoutMs_ACU(settings.judgeRuns);
  const totalTimer = setTimeout(
    () => stopWith(`${TOTAL_TIMEOUT_ERROR_ACU}（${Math.round(totalTimeoutMs / 1000)} 秒）`),
    totalTimeoutMs,
  );

  const requestGroup = async (rows: DecisionRecallRow_ACU[]): Promise<GroupRequestOutcome_ACU> => {
    const outcome = await runWithDeadline_ACU<GroupRequestOutcome_ACU>(
      { timeoutMs: deps.timeoutMs ?? DECISION_RECALL_TIMEOUT_MS_ACU, signal: runController.signal },
      async requestSignal => {
        const response = await fetchImpl(endpoint.url, {
          method: 'POST',
          headers: endpoint.apiKey
            ? { Authorization: `Bearer ${endpoint.apiKey}`, 'Content-Type': 'application/json' }
            : { 'Content-Type': 'application/json' },
          body: JSON.stringify(buildDecisionRecallBatchBody_ACU(endpoint.model, state, rows, settings.scoringContent)),
          signal: requestSignal,
        });
        if (!response.ok) {
          const reason = await readErrorMessage_ACU(response);
          return {
            error: `HTTP ${response.status}${reason ? `：${reason}` : ''}`,
            rateLimited: response.status === 429,
            retryable: !NON_RETRYABLE_STATUSES_ACU.has(response.status),
            fatal: FATAL_STATUSES_ACU.has(response.status),
          };
        }
        return { scores: interpretDecisionRecallBatchResponse_ACU(await response.json(), rows), retryable: true };
      },
    );
    if (outcome.ok) return outcome.value!;
    if (outcome.failure) return { error: `决策模型${outcome.failure}`, retryable: false };
    return { error: `请求失败：${(outcome.error as any)?.message || outcome.error}`, retryable: true };
  };

  const scoreGroup = async (rows: DecisionRecallRow_ACU[]): Promise<GroupOutcome_ACU> => {
    let lastError = '';
    for (let attempt = 0; attempt <= settings.maxRetries; attempt++) {
      if (isAborted()) return { kind: 'aborted' };
      if (stopError) return { kind: 'failed', error: stopError };
      const outcome = await requestGroup(rows);
      if (isAborted()) return { kind: 'aborted' };
      if (outcome.scores && outcome.scores.size > 0) return { kind: 'scored', scores: outcome.scores };
      if (stopError) return { kind: 'failed', error: stopError };
      lastError = outcome.error || '决策模型没有给出任何打分';
      if (outcome.fatal) {
        stopWith(lastError);
        break;
      }
      if (outcome.retryable === false) break;
      if (attempt < settings.maxRetries) await sleep(retryDelayMs_ACU(attempt, outcome.rateLimited === true), runController.signal);
    }
    return { kind: 'failed', error: lastError };
  };

  const runs = settings.judgeRuns;
  const units = groups.flatMap((_rows, groupIndex) => Array.from({ length: runs }, () => groupIndex));
  const outcomes: GroupOutcome_ACU[] = new Array(units.length);
  let nextUnit = 0;
  const worker = async () => {
    while (nextUnit < units.length && !isAborted()) {
      const index = nextUnit++;
      outcomes[index] = await scoreGroup(groups[units[index]]);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(settings.concurrency, units.length) }, worker));
  } finally {
    clearTimeout(totalTimer);
    signal?.removeEventListener('abort', stopRun);
  }
  if (isAborted() || outcomes.some(outcome => outcome?.kind === 'aborted')) return { status: 'aborted' };

  const scored: DecisionRecallScoredEntry_ACU[] = [];
  const errors: string[] = [];
  let failedBatchCount = 0;
  let failedRunCount = 0;
  let unscoredCount = 0;
  groups.forEach((rows, groupIndex) => {
    const scoredRuns: Array<Map<string, DecisionRecallScore_ACU>> = [];
    for (const outcome of outcomes.slice(groupIndex * runs, (groupIndex + 1) * runs)) {
      if (outcome?.kind === 'scored') {
        scoredRuns.push(outcome.scores);
      } else {
        failedRunCount += 1;
        if (outcome?.kind === 'failed') errors.push(outcome.error);
      }
    }
    if (scoredRuns.length === 0) {
      failedBatchCount += 1;
      unscoredCount += rows.length;
      return;
    }
    for (const row of rows) {
      const answered = scoredRuns.map(scores => scores.get(row.rowKey)).filter((score): score is DecisionRecallScore_ACU => !!score);
      if (answered.length === 0) {
        unscoredCount += 1;
        continue;
      }
      if (answered.length === 1) {
        scored.push({ row, ...answered[0] });
        continue;
      }
      const score = answered.reduce((sum, entry) => sum + entry.score, 0) / answered.length;
      scored.push({ row, score });
    }
  });
  scored.sort((left, right) => (right.score - left.score) || (right.row.rowOrder - left.row.rowOrder));
  if (failedBatchCount > 0) {
    logWarn_ACU(`[决策召回] ${failedBatchCount}/${groups.length} 组打分失败，已跳过：${[...new Set(errors)].join('；')}`);
  } else if (failedRunCount > 0) {
    logWarn_ACU(`[决策召回] ${failedRunCount}/${units.length} 次判定失败，已按成功的几次取平均：${[...new Set(errors)].join('；')}`);
  }

  return {
    status: 'ok', ...base, selected: pickDecisionRecallRows_ACU(plan.fixed, scored, settings.recallCount),
    scored, batchCount: groups.length, failedBatchCount, failedRunCount, unscoredCount, missingKey: false, errors,
    worldbookChars: worldbook.length,
  };
}

export function describeDecisionRecallWarning_ACU(result: DecisionRecallRunResult_ACU): string {
  if (result.status !== 'ok') return '';
  if (result.missingKey) return `决策召回还没填 ${result.providerLabel} ${result.missingField || 'Key'}，本次只带上最新 ${result.fixed.length} 条纪要。`;
  if (result.batchCount > 0 && result.failedBatchCount >= result.batchCount) {
    return `决策召回全部 ${result.batchCount} 组打分都失败了，本次只带上最新 ${result.fixed.length} 条纪要。`;
  }
  if (result.failedBatchCount > 0) {
    return `决策召回有 ${result.failedBatchCount}/${result.batchCount} 组打分失败，已跳过这些组，从其余纪要里选取。`;
  }
  if (result.failedRunCount > 0) {
    return `决策召回有 ${result.failedRunCount}/${result.batchCount * result.judgeRuns} 次判定失败，已按成功的几次取平均。`;
  }
  const skipped = result.unscoredCount;
  if (skipped > 0) return `决策模型漏答了 ${skipped} 条纪要，这些纪要本次没参与挑选。`;
  return '';
}

export function describeDecisionRecallErrors_ACU(result: DecisionRecallRunResult_ACU): string {
  if (result.status !== 'ok' || result.errors.length === 0) return '';
  return [...new Set(result.errors)].map(error => maskSensitiveText_ACU(error)).join('；');
}

export function describeDecisionRecallResult_ACU(result: DecisionRecallRunResult_ACU): string {
  if (result.status === 'aborted') return '[决策召回] 已中止。';
  if (result.status === 'skipped') return `[决策召回] 跳过：${result.message}`;
  const scoreByKey = new Map(result.scored.map(entry => [entry.row.rowKey, entry.score]));
  const picked = result.selected
    .map(row => (scoreByKey.has(row.rowKey) ? `${row.indexCode}(${scoreByKey.get(row.rowKey)!.toFixed(2)})` : row.indexCode))
    .join(', ');
  const source = result.candidateSource === 'crossfire_index' ? '交火纪要索引' : '全部纪要';
  return `[决策召回] 候选 ${result.candidateCount} 条（${source}），附带世界书 ${result.worldbookChars} 字，分 ${result.batchCount} 组，失败 ${result.failedBatchCount} 组，`
    + `未打上分 ${result.unscoredCount} 条${result.missingKey ? `（未填 ${result.missingField || 'Key'}）` : ''}；带上 ${result.selected.length} 条：${picked}`;
}

export function logDecisionRecallResult_ACU(result: DecisionRecallRunResult_ACU): void {
  logDebug_ACU(describeDecisionRecallResult_ACU(result));
}

export function buildDecisionRecallTagBlock_ACU(codes: readonly string[], tagName = 'recall'): string {
  return `<${tagName}>\n${codes.join('\n')}\n</${tagName}>`;
}

export function buildDecisionRecallFinalMessage_ACU(directive: string, userInput: string, codes: readonly string[]): string {
  const block = buildDecisionRecallTagBlock_ACU(codes);
  let text = String(directive || '');
  text = text.includes(DECISION_RECALL_CODES_PLACEHOLDER_ACU)
    ? text.split(DECISION_RECALL_CODES_PLACEHOLDER_ACU).join(block)
    : `${text.trimEnd()}\n${block}`;
  if (!text.includes(DECISION_RECALL_INPUT_PLACEHOLDER_ACU)) return `${userInput}\n\n${text}`;
  return text.split(DECISION_RECALL_INPUT_PLACEHOLDER_ACU).join(userInput);
}
