/** 本地检索与决策模型共用纪要注入和中止逻辑。本地分支必须在读取交火、世界书及模型配置前返回。 */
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
  acquireDecisionRequestScope_ACU,
  buildDecisionAuthHeaders_ACU,
} from '../settings/decision-api-preset-service';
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
import { rankLocalMemories_ACU } from './local-recall';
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
  /** 不传时读当前设置。 */
  settings?: DecisionRecallSettings_ACU;
  signal?: AbortSignal | null;
}

export interface DecisionRecallScoredEntry_ACU extends DecisionRecallScore_ACU {
  reasons?: string[];
  row: DecisionRecallRow_ACU;
}

export type DecisionRecallRunResult_ACU =
  | { status: 'aborted' }
  | { status: 'skipped'; reason: 'no_rows' | 'table_unavailable'; message: string }
  | {
    status: 'ok';
    /** 最终带上的纪要（固定 + 选出），按表号顺序。 */
    selected: DecisionRecallRow_ACU[];
    fixed: DecisionRecallRow_ACU[];
    /** 打上分的纪要，按分数从高到低。 */
    scored: DecisionRecallScoredEntry_ACU[];
    /** 参与挑选的纪要条数（不含固定条数）。 */
    candidateCount: number;
    candidateSource: 'crossfire_index' | 'all_rows' | 'local';
    batchCount: number;
    /** 打分全部失败的组数（每组判定的几次都失败）。 */
    failedBatchCount: number;
    /** 每组判定几次取平均。 */
    judgeRuns: number;
    /** 失败的判定次数（含失败组里的）；部分失败的组按成功的几次取平均。 */
    failedRunCount: number;
    /** 没打上分的纪要条数（失败组 + 漏答）。 */
    unscoredCount: number;
    /** 打分时附带的世界书正文字数；没打分（不读世界书）或没有条目可带时是 0。 */
    worldbookChars: number;
    /** 接口没填好（缺地址、模型名或 Key），没有打分。 */
    missingKey: boolean;
    /** 缺的是哪一项，配合 missingKey 给提示。 */
    missingField?: string;
    providerLabel: string;
    errors: string[];
  };

type GroupOutcome_ACU =
  | { kind: 'scored'; scores: Map<string, DecisionRecallScore_ACU> }
  | { kind: 'failed'; error: string }
  | { kind: 'aborted' };

/** 整次召回的总时限：判定几次就放宽几倍。 */
export function resolveDecisionRecallTotalTimeoutMs_ACU(judgeRuns: number): number {
  return DECISION_RECALL_TOTAL_TIMEOUT_MS_ACU * Math.max(1, Math.floor(judgeRuns) || 1);
}

function retryDelayMs_ACU(attempt: number, rateLimited: boolean): number {
  return (rateLimited ? 4000 : 1500) * (attempt + 1);
}

/** 重试也不会好的请求错误：这一组不再重试。 */
const NON_RETRYABLE_STATUSES_ACU = new Set([400, 401, 402, 403, 404, 413, 422]);
/** Key 无效、没余额、没权限或模型不存在：每一组都会一样失败，其余各组直接按失败处理。 */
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
  const settings = options.settings ?? normalizeDecisionRecallSettings_ACU(settings_ACU?.decisionRecallSettings);
  const signal = options.signal ?? undefined;
  const controller = new AbortController();
  const stopRun = () => controller.abort();
  if (signal?.aborted) return { status: 'aborted' };
  signal?.addEventListener('abort', stopRun, { once: true });
  let stopError = '';
  const stopWith = (error: string) => {
    if (!stopError) stopError = error;
    stopRun();
  };
  const totalTimeoutMs = deps.totalTimeoutMs ?? resolveDecisionRecallTotalTimeoutMs_ACU(settings.judgeRuns);
  const timer = setTimeout(() => stopWith(`${TOTAL_TIMEOUT_ERROR_ACU}（${Math.round(totalTimeoutMs / 1000)} 秒）`), totalTimeoutMs);
  try {
    return await collectAndScoreDecisionRecall_ACU(options, deps, settings, controller.signal, stopWith, () => stopError);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stopRun);
  }
}

export function sanitizeDecisionRecallError_ACU(error: unknown, apiKey = ''): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  return maskSensitiveText_ACU(apiKey ? raw.split(apiKey).join('***') : raw).slice(0, 800);
}

async function collectAndScoreDecisionRecall_ACU(
  options: DecisionRecallRunOptions_ACU,
  deps: DecisionRecallRunDeps_ACU,
  settings: DecisionRecallSettings_ACU,
  runSignal: AbortSignal,
  stopWith: (error: string) => void,
  getStopError: () => string,
): Promise<DecisionRecallRunResult_ACU> {
  const sources = deps.sources ?? DEFAULT_DECISION_RECALL_SOURCES_ACU;
  const sleep = deps.sleep ?? abortableDelay;
  const isAborted = () => options.signal?.aborted === true;
  const stoppedBeforeScoring = (): DecisionRecallRunResult_ACU => isAborted()
    ? { status: 'aborted' }
    : { status: 'skipped', reason: 'table_unavailable', message: getStopError() };

  let loaded;
  try {
    loaded = await runWithAbortSignal_ACU(runSignal, () => settings.engine === 'local' && sources.loadLocalRows
      ? sources.loadLocalRows(runSignal) : sources.loadRows());
  } catch (error) {
    if (isAborted()) return { status: 'aborted' };
    return { status: 'skipped', reason: 'table_unavailable', message: getStopError() || sanitizeDecisionRecallError_ACU(error) };
  }
  if (runSignal.aborted) return stoppedBeforeScoring();
  if (loaded.error) return { status: 'skipped', reason: 'table_unavailable', message: loaded.error };
  if (loaded.rows.length === 0) return { status: 'skipped', reason: 'no_rows', message: '纪要表还没有纪要。' };

  if (settings.engine === 'local') {
    try {
      const context = settings.contextAiFloors ? collectDecisionRecallAiFloors_ACU(sources.loadChat(), settings.contextAiFloors) : [];
      const result = await rankLocalMemories_ACU(loaded.rows, options.userInput, context, loaded.entities ?? [], {
        fixedCount: settings.localFixedCount, limit: settings.recallCount, signal: runSignal,
      });
      if (runSignal.aborted) return stoppedBeforeScoring();
      return {
        status: 'ok', ...result, candidateSource: 'local', providerLabel: '本地算法',
        batchCount: 0, failedBatchCount: 0, judgeRuns: 0, failedRunCount: 0,
        unscoredCount: 0, worldbookChars: 0, missingKey: false, errors: [],
      };
    } catch (error) {
      if (runSignal.aborted) return stoppedBeforeScoring();
      throw error;
    }
  }

  let indexContent = '';
  try {
    indexContent = await runWithAbortSignal_ACU(runSignal, () => sources.loadCrossfireIndexContent());
  } catch {
    if (!runSignal.aborted) logWarn_ACU('[决策召回] 读取交火索引失败，使用全部纪要作为候选。');
  }
  if (runSignal.aborted) return stoppedBeforeScoring();
  const candidateCodes = collectIndexedCodes_ACU(indexContent, loaded.rows);
  const plan = planDecisionRecall_ACU(loaded.rows, { candidateCodes, recallCount: settings.recallCount });
  const baseBase = {
    fixed: plan.fixed,
    candidateCount: plan.pool.length,
    candidateSource: candidateCodes ? 'crossfire_index' as const : 'all_rows' as const,
    judgeRuns: settings.judgeRuns,
    failedRunCount: 0,
    worldbookChars: 0,
  };

  if (!plan.needsScoring) {
    return {
      status: 'ok', ...baseBase, providerLabel: '', selected: pickDecisionRecallRows_ACU(plan.fixed, plan.pool.map(row => ({ row, score: 0 })), plan.pool.length),
      scored: [], batchCount: 0, failedBatchCount: 0, unscoredCount: 0, missingKey: false, errors: [],
    };
  }
  const endpoint = resolveDecisionRecallEndpoint_ACU(settings);
  const base = {
    ...baseBase,
    providerLabel: endpoint.presetName || endpoint.label || '决策模型预设',
  };
  if (endpoint.status !== 'ok') {
    return {
      status: 'ok', ...base, selected: [...plan.fixed], scored: [], batchCount: 0, failedBatchCount: 0,
      unscoredCount: plan.pool.length, missingKey: true, missingField: endpoint.missing,
      errors: endpoint.message ? [endpoint.message] : (endpoint.endpointError ? [endpoint.endpointError] : []),
    };
  }

  const requestScope = acquireDecisionRequestScope_ACU('decisionRecall', endpoint.presetId, runSignal);
  try {
  // 确定要打分才读世界书；绿灯条目的关键词按发给决策模型的前文与本轮输入触发
  const aiFloors = collectDecisionRecallAiFloors_ACU(sources.loadChat(), settings.contextAiFloors);
  let worldbookContent = '';
  try {
    const scanText = [...aiFloors, options.userInput].join('\n');
    // 宿主的世界书读取可能一直等待。终止只结束本轮的等待，迟到结果由本轮丢弃。
    worldbookContent = await runWithAbortSignal_ACU(requestScope.signal, () => sources.loadWorldbookContent(scanText, requestScope.signal));
  } catch (error) {
    if (isAborted() || !requestScope.isCurrent()) return { status: 'aborted' };
    if (!requestScope.signal.aborted) logWarn_ACU('[决策召回] 读取附加世界书失败，本次继续召回。');
  }
  if (requestScope.signal.aborted || !requestScope.isCurrent()) return isAborted() || !requestScope.isCurrent() ? { status: 'aborted' } : stoppedBeforeScoring();
  const worldbook = String(worldbookContent || '').trim();
  const state = buildDecisionRecallState_ACU({ aiFloors, userInput: options.userInput, worldbook });
  const groups = chunkDecisionRecallRows_ACU(plan.pool, settings.batchSize);
  const fetchImpl = deps.fetch ?? globalThis.fetch;

  const apiKey = endpoint.apiKey.replace(/[\r\n\0]+/g, '').trim();
  const cleanError = (error: unknown) => sanitizeDecisionRecallError_ACU(error, apiKey);
  const groupBodies: string[] = [];
  const requestGroup = async (groupIndex: number): Promise<GroupRequestOutcome_ACU> => {
    const rows = groups[groupIndex];
    const body = groupBodies[groupIndex] ??= JSON.stringify(buildDecisionRecallBatchBody_ACU(endpoint.model, state, rows, settings.scoringContent));
    const outcome = await runWithDeadline_ACU<GroupRequestOutcome_ACU>(
      { timeoutMs: deps.timeoutMs ?? DECISION_RECALL_TIMEOUT_MS_ACU, signal: requestScope.signal },
      async requestSignal => {
        const response = await fetchImpl(endpoint.url, {
          method: 'POST',
          redirect: 'error',
          credentials: 'omit',
          headers: buildDecisionAuthHeaders_ACU(apiKey),
          body,
          signal: requestSignal,
        });
        if (!response.ok) {
          const reason = cleanError(await readErrorMessage_ACU(response));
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
    // 超时再试一次又是一整段超时，不重试；被总时限或其它组的鉴权错误停下时由调用方按 stopError 处理
    if (outcome.failure) return { error: `决策模型${outcome.failure}`, retryable: false };
    return { error: `请求失败：${cleanError(outcome.error)}`, retryable: true };
  };

  const scoreGroup = async (groupIndex: number): Promise<GroupOutcome_ACU> => {
    let lastError = '';
    for (let attempt = 0; attempt <= settings.maxRetries; attempt++) {
      if (isAborted() || !requestScope.isCurrent()) return { kind: 'aborted' };
      if (requestScope.signal.aborted) return { kind: 'failed', error: getStopError() };
      const outcome = await requestGroup(groupIndex);
      if (isAborted() || !requestScope.isCurrent()) return { kind: 'aborted' };
      if (outcome.scores && outcome.scores.size > 0) return { kind: 'scored', scores: outcome.scores };
      if (requestScope.signal.aborted) return { kind: 'failed', error: getStopError() };
      lastError = outcome.error || '决策模型没有给出任何打分';
      if (outcome.fatal) {
        stopWith(lastError);
        break;
      }
      if (outcome.retryable === false) break;
      if (attempt < settings.maxRetries) await sleep(retryDelayMs_ACU(attempt, outcome.rateLimited === true), requestScope.signal);
    }
    return { kind: 'failed', error: lastError };
  };

  // 每组判定几次就排几个请求，并发数作用在全部请求上
  const runs = settings.judgeRuns;
  const units = groups.flatMap((_rows, groupIndex) => Array.from({ length: runs }, () => groupIndex));
  const outcomes: GroupOutcome_ACU[] = new Array(units.length);
  let nextUnit = 0;
  const worker = async () => {
    while (nextUnit < units.length && !isAborted() && requestScope.isCurrent()) {
      const index = nextUnit++;
      outcomes[index] = await scoreGroup(units[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(settings.concurrency, units.length) }, worker));
  if (isAborted() || !requestScope.isCurrent() || outcomes.some(outcome => outcome?.kind === 'aborted')) return { status: 'aborted' };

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
    // 每条纪要按答了它的那几次取平均；一次都没答的不参与挑选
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
  } finally {
    requestScope.release();
  }
}

/** 打分有失败或没填 Key 时的提示；全部正常时返回空串。单独召回与替换剧情推进任务共用。 */
export function describeDecisionRecallWarning_ACU(result: DecisionRecallRunResult_ACU): string {
  if (result.status !== 'ok') return '';
  if (result.missingKey) {
    if (Array.isArray(result.errors) && result.errors.length > 0) {
      return `决策召回暂不可用（${result.errors[0]}），本次只带上最新 ${result.fixed.length} 条纪要。`;
    }
    return `决策召回还没填 ${result.providerLabel} ${result.missingField || 'Key'}，本次只带上最新 ${result.fixed.length} 条纪要。`;
  }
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

/** 打分失败的原因（去重、脱敏），给测试召回等需要排查 Key 与模型问题的地方看；没有失败时返回空串。 */
export function describeDecisionRecallErrors_ACU(result: DecisionRecallRunResult_ACU): string {
  if (result.status !== 'ok' || result.errors.length === 0) return '';
  return [...new Set(result.errors)].map(error => maskSensitiveText_ACU(error)).join('；');
}

/** 运行日志里的一行摘要：候选来源、分组、失败与选中的编码（带分数）。 */
export function describeDecisionRecallResult_ACU(result: DecisionRecallRunResult_ACU): string {
  if (result.status === 'aborted') return '[决策召回] 已中止。';
  if (result.status === 'skipped') return `[决策召回] 跳过：${result.message}`;
  const scoreByKey = new Map(result.scored.map(entry => [entry.row.rowKey, entry.score]));
  const picked = result.selected
    .map(row => (scoreByKey.has(row.rowKey) ? `${row.indexCode}(${scoreByKey.get(row.rowKey)!.toFixed(2)})` : row.indexCode))
    .join(', ');
  if (result.candidateSource === 'local') return `[本地召回] 候选 ${result.candidateCount} 条，选中 ${result.selected.length} 条：${picked}`;
  const source = result.candidateSource === 'crossfire_index' ? '交火纪要索引' : '全部纪要';
  return `[决策召回] 候选 ${result.candidateCount} 条（${source}），附带世界书 ${result.worldbookChars} 字，分 ${result.batchCount} 组，失败 ${result.failedBatchCount} 组，`
    + `未打上分 ${result.unscoredCount} 条${result.missingKey ? `（未填 ${result.missingField || 'Key'}）` : ''}；带上 ${result.selected.length} 条：${picked}`;
}

export function logDecisionRecallResult_ACU(result: DecisionRecallRunResult_ACU): void {
  logDebug_ACU(describeDecisionRecallResult_ACU(result));
}

/** 召回编码块：与模型回复同形的 recall 标签，一行一个编码（替换剧情推进任务时沿用任务自己的标签写法）。 */
export function buildDecisionRecallTagBlock_ACU(codes: readonly string[], tagName = 'recall'): string {
  return `<${tagName}>\n${codes.join('\n')}\n</${tagName}>`;
}

/**
 * 单独召回时写进本轮输入的内容：先替换召回编码块占位符，再替换用户输入占位符（输入里碰巧有占位符字样也不会被二次替换）。
 * 指令里没有编码块占位符时追加在末尾；没有用户输入占位符时把输入放在最前面，免得原话丢失。
 */
export function buildDecisionRecallFinalMessage_ACU(directive: string, userInput: string, codes: readonly string[]): string {
  if (codes.length === 0) return userInput;
  const block = buildDecisionRecallTagBlock_ACU(codes);
  let text = String(directive || '');
  text = text.includes(DECISION_RECALL_CODES_PLACEHOLDER_ACU)
    ? text.split(DECISION_RECALL_CODES_PLACEHOLDER_ACU).join(block)
    : `${text.trimEnd()}\n${block}`;
  if (!text.includes(DECISION_RECALL_INPUT_PLACEHOLDER_ACU)) return `${userInput}\n\n${text}`;
  return text.split(DECISION_RECALL_INPUT_PLACEHOLDER_ACU).join(userInput);
}
