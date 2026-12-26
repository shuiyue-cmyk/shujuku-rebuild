/** 纪要召回两种引擎共用设置、预设匹配和只读测试（vnext 适配）。 */
import { defineStore } from 'pinia';
import {
  AIHUBMIX_DECISION_API_URL,
  DECISION_RECALL_BATCH_SIZE,
  DECISION_RECALL_CONCURRENCY,
  DECISION_RECALL_CONTEXT_AI_FLOORS,
  DECISION_RECALL_FIXED_RECENT_COUNT,
  DECISION_RECALL_MAX_BATCH_SIZE,
  DECISION_RECALL_MAX_CONCURRENCY,
  DECISION_RECALL_MAX_CONTEXT_AI_FLOORS,
  DECISION_RECALL_MAX_COUNT,
  DECISION_RECALL_MAX_JUDGE_RUNS,
  DECISION_RECALL_MAX_RETRIES_LIMIT,
  DECISION_RECALL_PROVIDER_LABELS,
  DEFAULT_AIHUBMIX_DECISION_MODEL,
  DEFAULT_DECISION_MODEL,
  DEFAULT_DECISION_RECALL_COUNT,
  DEFAULT_DECISION_RECALL_JUDGE_RUNS,
  DEFAULT_DECISION_RECALL_MAX_RETRIES,
  DEFAULT_SILICONFLOW_DECISION_MODEL,
  assertSafeHttpEndpoint,
  getCurrentDecisionRecallWorldbookConfig,
  getUiBridge,
  getUiLogger,
  readSectionFromSettings,
  writeSectionToSettings,
} from '../../ui-bridge';
import { isAiFloor } from '../../core/ai-floor';
import { decisionRecallLevelLabel } from '../../domain/recall/decision-api-client';
import { canPlotTaskUseRecall } from '../../domain/recall/recall-plot-bridge';
import { cleanFloorTextForRecall, readChronicleRowsFromCatalog } from '../../domain/recall/local-recall-engine';
import { DEFAULT_RECALL_DIRECTIVE, type ExtendedChronicleRecallSettings } from '../../domain/recall/recall-settings';
import type { ExtendedRecallRunResult, RunRecallOptions } from '../../domain/recall/recall-domain';
import { normalizePlotTask } from '../../domain/plot/plot-presets';
import { useToastStore } from './toast-store';

export type DecisionRecallEngine = 'local' | 'model';
export type DecisionRecallMode = 'standalone' | 'plot_task';
export type DecisionRecallProvider = 'custom' | 'siliconflow' | 'openrouter' | 'aihubmix';

export interface DecisionModelOption {
  id: string;
  name: string;
  free?: boolean;
  label?: string;
  description?: string;
}

export type DecisionRecallScoringContent = 'summary' | 'full';

export interface DecisionRecallSettings {
  enabled: boolean;
  engine: DecisionRecallEngine;
  mode: DecisionRecallMode;
  replacePlotRecallTasks: boolean;
  localFixedCount: number;
  recallCount: number;
  maxRecallCount: number;
  contextAiFloors: number;
  scoringContent: DecisionRecallScoringContent;
  provider: DecisionRecallProvider;
  customUrl: string;
  customApiUrl: string;
  customApiKey: string;
  customModel: string;
  siliconflowApiKey: string;
  siliconflowModel: string;
  openrouterApiKey: string;
  openrouterModel: string;
  aihubmixApiKey: string;
  aihubmixModel: string;
  batchSize: number;
  concurrency: number;
  judgeRuns: number;
  maxRetries: number;
  directive: string;
  customDirective: string;
  includeWorldbook?: boolean;
  [key: string]: unknown;
}

export interface DecisionRecallPlotTaskStatus_ACU {
  plotEnabled: boolean;
  matchedTaskNames: string[];
}

export interface DecisionRecallRunResultLike {
  status: string;
  candidateSource?: string;
  candidateCount?: number;
  selected?: Array<{ row: { rowKey?: string; rowId?: string; indexCode: string; summary: string; chronicleText?: string; keyDialogue?: string; recallTags?: string } }>;
  fixed?: Array<{ rowKey?: string; rowId?: string }>;
  scored?: Array<{ row: { rowKey?: string; rowId?: string; indexCode: string; summary: string }; score: number; reasons?: readonly string[]; pinned?: boolean }>;
  unscored?: Array<{ row: { rowKey?: string; rowId?: string; indexCode: string; summary: string } }>;
  batchCount?: number;
  judgeRuns?: number;
  failedRunCount?: number;
  failedBatchCount?: number;
  worldbookChars?: number;
  missingKey?: boolean;
  missingField?: string;
  endpointError?: string;
  warning?: string;
  errors?: readonly string[];
  error?: string;
}

const SECTION_RECALL = 'decisionRecallSettings';
const SECTION_PLOT = 'plotSettings';

const SILICONFLOW_MODELS: readonly DecisionModelOption[] = [
  { id: 'SemIf', name: 'SemIf', free: false },
  { id: 'diffusiongemma', name: 'diffusiongemma', free: false },
  { id: 'Kev-4B', name: 'Kev-4B（较慢）', free: false },
];

const AIHUBMIX_MODELS: readonly DecisionModelOption[] = [
  { id: 'jev-latest', name: 'Jev（最新版）', free: false },
  { id: 'jev-1.14', name: 'Jev 1.14', free: false },
  { id: 'jev-1.13', name: 'Jev 1.13', free: false },
  { id: 'mammoth-1-free', name: 'Mammoth 1（27B）', free: true },
  { id: 'elephant-1-free', name: 'Elephant 1（9B）', free: true },
  { id: 'decision-model-preview', name: 'Decision Model Preview（Qwen）', free: true },
];

function createDefaultSettings(): DecisionRecallSettings {
  return {
    enabled: false,
    engine: 'model',
    mode: 'standalone',
    replacePlotRecallTasks: false,
    localFixedCount: DECISION_RECALL_FIXED_RECENT_COUNT,
    recallCount: DEFAULT_DECISION_RECALL_COUNT,
    maxRecallCount: DEFAULT_DECISION_RECALL_COUNT,
    contextAiFloors: DECISION_RECALL_CONTEXT_AI_FLOORS,
    scoringContent: 'full',
    provider: 'custom',
    customUrl: '',
    customApiUrl: '',
    customApiKey: '',
    customModel: '',
    siliconflowApiKey: '',
    siliconflowModel: DEFAULT_SILICONFLOW_DECISION_MODEL,
    openrouterApiKey: '',
    openrouterModel: DEFAULT_DECISION_MODEL,
    aihubmixApiKey: '',
    aihubmixModel: DEFAULT_AIHUBMIX_DECISION_MODEL,
    batchSize: DECISION_RECALL_BATCH_SIZE,
    concurrency: DECISION_RECALL_CONCURRENCY,
    judgeRuns: DEFAULT_DECISION_RECALL_JUDGE_RUNS,
    maxRetries: DEFAULT_DECISION_RECALL_MAX_RETRIES,
    directive: DEFAULT_RECALL_DIRECTIVE,
    customDirective: DEFAULT_RECALL_DIRECTIVE,
    includeWorldbook: false,
  };
}

let fallbackRecallSettings: DecisionRecallSettings = createDefaultSettings();
let patchSeq = 0;

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  if (val === '' || val === null || val === undefined) return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function normalizeSettings(raw: unknown): DecisionRecallSettings {
  const defaults = createDefaultSettings();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaults;
  const src = raw as Record<string, unknown>;
  const providerRaw = String(src['provider'] ?? '');
  const provider: DecisionRecallProvider =
    providerRaw === 'siliconflow' || providerRaw === 'openrouter' || providerRaw === 'aihubmix' || providerRaw === 'custom'
      ? providerRaw
      : 'custom';
  const mode: DecisionRecallMode = src['mode'] === 'plot_task' || src['mode'] === 'plot_replace' ? 'plot_task' : 'standalone';
  const recallCount = clampInt(src['recallCount'] ?? src['maxRecallCount'], defaults.recallCount, 1, DECISION_RECALL_MAX_COUNT);
  const customUrl = String(src['customUrl'] ?? src['customApiUrl'] ?? '').trim();
  const directive = typeof src['directive'] === 'string' && src['directive'].trim()
    ? src['directive']
    : (typeof src['customDirective'] === 'string' && src['customDirective'].trim()
      ? src['customDirective']
      : defaults.directive);
  return {
    ...defaults,
    ...src,
    enabled: src['enabled'] === true,
    engine: src['engine'] === 'local' ? 'local' : 'model',
    mode,
    replacePlotRecallTasks: src['replacePlotRecallTasks'] === true,
    localFixedCount: clampInt(src['localFixedCount'], defaults.localFixedCount, 0, DECISION_RECALL_FIXED_RECENT_COUNT),
    recallCount,
    maxRecallCount: recallCount,
    contextAiFloors: clampInt(src['contextAiFloors'], defaults.contextAiFloors, 0, DECISION_RECALL_MAX_CONTEXT_AI_FLOORS),
    scoringContent: src['scoringContent'] === 'summary' ? 'summary' : 'full',
    provider,
    customUrl,
    customApiUrl: customUrl,
    customApiKey: String(src['customApiKey'] ?? '').trim(),
    customModel: String(src['customModel'] ?? '').trim(),
    siliconflowApiKey: String(src['siliconflowApiKey'] ?? '').trim(),
    siliconflowModel: String(src['siliconflowModel'] ?? '').trim() || defaults.siliconflowModel,
    openrouterApiKey: String(src['openrouterApiKey'] ?? '').trim(),
    openrouterModel: String(src['openrouterModel'] ?? '').trim() || defaults.openrouterModel,
    aihubmixApiKey: String(src['aihubmixApiKey'] ?? '').trim(),
    aihubmixModel: String(src['aihubmixModel'] ?? '').trim() || defaults.aihubmixModel,
    batchSize: clampInt(src['batchSize'], defaults.batchSize, 1, DECISION_RECALL_MAX_BATCH_SIZE),
    concurrency: clampInt(src['concurrency'], defaults.concurrency, 1, DECISION_RECALL_MAX_CONCURRENCY),
    judgeRuns: clampInt(src['judgeRuns'], defaults.judgeRuns, 1, DECISION_RECALL_MAX_JUDGE_RUNS),
    maxRetries: clampInt(src['maxRetries'], defaults.maxRetries, 0, DECISION_RECALL_MAX_RETRIES_LIMIT),
    directive,
    customDirective: directive,
  };
}

function resolveEndpoint(settings: DecisionRecallSettings): {
  url: string;
  apiKey: string;
  model: string;
  label: string;
  missing: string;
  endpointError: string;
} {
  const label = DECISION_RECALL_PROVIDER_LABELS[settings.provider] || '自定义';
  if (settings.provider === 'siliconflow') {
    const apiKey = settings.siliconflowApiKey.trim();
    const model = settings.siliconflowModel.trim() || DEFAULT_SILICONFLOW_DECISION_MODEL;
    return {
      url: 'https://api.siliconflow.cn/v1/systemone',
      apiKey,
      model,
      label,
      missing: apiKey ? '' : 'Key',
      endpointError: '',
    };
  }
  if (settings.provider === 'openrouter') {
    const apiKey = settings.openrouterApiKey.trim();
    const model = settings.openrouterModel.trim() || DEFAULT_DECISION_MODEL;
    return {
      url: 'https://openrouter.ai/api/alpha/decisions',
      apiKey,
      model,
      label,
      missing: apiKey ? '' : 'Key',
      endpointError: '',
    };
  }
  if (settings.provider === 'aihubmix') {
    const apiKey = settings.aihubmixApiKey.trim();
    const model = settings.aihubmixModel.trim() || DEFAULT_AIHUBMIX_DECISION_MODEL;
    return {
      url: AIHUBMIX_DECISION_API_URL,
      apiKey,
      model,
      label,
      missing: apiKey ? '' : 'Key',
      endpointError: '',
    };
  }
  const url = settings.customUrl.trim();
  const apiKey = settings.customApiKey.trim();
  const model = settings.customModel.trim();
  let endpointError = '';
  if (url) {
    try {
      assertSafeHttpEndpoint(url);
    } catch (err) {
      endpointError = err instanceof Error ? err.message : '接口地址不合法';
    }
  }
  // Legacy endpoint gate: an invalid URL counts as a missing 接口地址,
  // and a missing model is reported before any 「漏答」 style blame.
  const missing = !url || endpointError ? '接口地址' : (!model ? '模型名' : '');
  return { url, apiKey, model, label, missing, endpointError };
}

function readSettingsFromRuntime(): DecisionRecallSettings {
  if (!getUiBridge()) return normalizeSettings(fallbackRecallSettings);
  const raw = readSectionFromSettings<unknown>(SECTION_RECALL, undefined);
  return normalizeSettings(raw);
}

function readPlotTaskStatus(): DecisionRecallPlotTaskStatus_ACU {
  const bridge = getUiBridge();
  if (bridge) {
    const plotEnabledGlobal = bridge.runtime.services.settings.getSnapshot().globalMeta.plotEnabledGlobal;
    const plotSection = readSectionFromSettings<Record<string, unknown> | undefined>(SECTION_PLOT, undefined);
    const plotEnabled = typeof plotEnabledGlobal === 'boolean'
      ? plotEnabledGlobal
      : (plotSection?.['enabled'] !== false);
    const activePreset = bridge.runtime.services.plot.getActivePreset();
    const matchedTaskNames: string[] = [];
    for (const task of activePreset.tasks) {
      if (task.enabled !== false && canPlotTaskUseRecall({ ...task })) {
        matchedTaskNames.push(task.name || task.id);
      }
    }
    return {
      plotEnabled,
      matchedTaskNames,
    };
  }
  const plot = readSectionFromSettings<Record<string, unknown> | undefined>(SECTION_PLOT, undefined);
  const rawTasks = Array.isArray(plot?.['plotTasks']) ? plot['plotTasks'] : [];
  const matchedTaskNames: string[] = [];
  for (let i = 0; i < rawTasks.length; i += 1) {
    const task = normalizePlotTask(rawTasks[i], i);
    if (task && task.enabled !== false && canPlotTaskUseRecall({ ...task })) {
      matchedTaskNames.push(task.name || task.id);
    }
  }
  return {
    plotEnabled: plot?.['enabled'] === true,
    matchedTaskNames,
  };
}

function sanitizeErrorText(error: unknown, apiKey: string): string {
  const raw = error instanceof Error ? error.message : String(error ?? '未知错误');
  if (!apiKey || apiKey.length < 4) return raw;
  return raw.split(apiKey).join('***');
}

function decisionLevelLabel(score: number): string {
  return decisionRecallLevelLabel(score);
}

export function formatDecisionRecallTestOutput_ACU(result: DecisionRecallRunResultLike): string {
  if (result.status !== 'ok') {
    if (result.status === 'empty' || result.status === 'skipped') {
      return result.error
        ? `没有可用的纪要，本次召回已跳过，消息会原样发送。\n${result.error}`
        : '没有匹配的纪要，本次召回已跳过，消息会原样发送。';
    }
    if (result.status === 'disabled') return '纪要召回未启用。';
    if (result.status === 'aborted') return '测试已取消。';
    return result.error || `测试失败（${result.status}）`;
  }
  const selected = result.selected ?? [];
  const fixed = result.fixed ?? [];
  const scored = result.scored ?? [];
  const keyOf = (r: { rowKey?: string; rowId?: string }) => r.rowKey ?? r.rowId ?? '';
  const noteLines: string[] = [];
  // Endpoint problems are checked BEFORE the generic warning so a missing/
  // invalid endpoint can never surface as 「决策模型漏答了 N 条纪要」.
  const endpointProblem = Boolean(result.endpointError || result.missingField);
  if (result.endpointError) {
    noteLines.push(`决策召回接口地址无效：${result.endpointError}，本次只带上最新固定条数。`);
  } else if (result.missingField) {
    noteLines.push(`决策召回还没填 ${result.missingField}，本次只带上最新固定条数。`);
  } else if (result.warning) noteLines.push(result.warning);
  else if (result.missingKey) noteLines.push('决策召回还没填所选服务商的 Key，本次只带上最新固定条数。');
  if (result.error && result.error !== result.warning && !(endpointProblem && result.error.includes('漏答'))) noteLines.push(result.error);
  for (const detail of result.errors ?? []) {
    if (detail && detail !== result.warning && detail !== result.error && !(endpointProblem && detail.includes('漏答'))) noteLines.push(detail);
  }

  if (result.candidateSource === 'local') {
    const hits = new Map(scored.map(hit => [keyOf(hit.row), hit]));
    const fixedKeys = new Set(fixed.map(row => keyOf(row)));
    const lines = [`本地检索 ${result.candidateCount ?? selected.length} 条，选中 ${Math.max(0, selected.length - fixed.length)} 条，另保留最近 ${fixed.length} 条。`];
    lines.push(...noteLines);
    if (!selected.length) lines.push('没有相关纪要，本轮保留原始输入。');
    for (const item of selected) {
      const row = item.row;
      const hit = hits.get(keyOf(row));
      const isPinned = fixedKeys.has(keyOf(row)) || hit?.pinned === true || (hit?.reasons ?? []).includes('最新固定');
      const label = isPinned ? '近期固定' : hit ? `${hit.score.toFixed(2)} 分 · ${hit.reasons?.join('、') ?? ''}` : '近期固定';
      lines.push(`${row.indexCode}［${label}］${row.summary || (row.chronicleText ?? '').slice(0, 100) || row.keyDialogue || row.recallTags || ''}`);
    }
    return lines.join('\n');
  }

  const lines: string[] = [];
  const source = result.candidateSource === 'crossfire_index' ? '交火筛过的纪要索引' : '全部纪要';
  const judgeRuns = result.judgeRuns ?? 1;
  const runs = judgeRuns > 1 ? `，每组判定 ${judgeRuns} 次取平均（失败 ${result.failedRunCount ?? 0} 次）` : '';
  lines.push(`候选 ${result.candidateCount ?? selected.length} 条（来自${source}），分 ${result.batchCount ?? 0} 组打分${runs}，失败 ${result.failedBatchCount ?? 0} 组。`);
  if ((result.batchCount ?? 0) > 0) {
    lines.push((result.worldbookChars ?? 0) > 0
      ? `打分时附带世界书 ${result.worldbookChars} 字。`
      : '打分时没有附带世界书条目（所选来源没有书，或没有条目命中）。');
  }
  lines.push(...noteLines);
  const scoreByKey = new Map(scored.map(entry => [keyOf(entry.row), entry]));
  const fixedKeys = new Set(fixed.map(row => keyOf(row)));
  const unscoredKeys = new Set((result.unscored ?? []).map(entry => keyOf(entry.row)));
  lines.push('', `带上 ${selected.length} 条（按表号顺序）：`);
  for (const item of selected) {
    const row = item.row;
    const entry = scoreByKey.get(keyOf(row));
    const tag = fixedKeys.has(keyOf(row))
      ? '固定'
      : unscoredKeys.has(keyOf(row)) || !entry
        ? '未打分'
        : `${entry.score.toFixed(2)} 分 · ${decisionLevelLabel(entry.score)}`;
    lines.push(`· ${row.indexCode}［${tag}］${row.summary}`);
  }
  const selectedKeys = new Set(selected.map(item => keyOf(item.row)));
  const runnersUp = scored.filter(entry => !selectedKeys.has(keyOf(entry.row))).slice(0, 10);
  if (runnersUp.length > 0) {
    lines.push('', '落选里分数最高的几条：');
    for (const entry of runnersUp) {
      lines.push(`· ${entry.row.indexCode}［${entry.score.toFixed(2)} 分 · ${decisionLevelLabel(entry.score)}］${entry.row.summary}`);
    }
  }
  return lines.join('\n');
}

interface DecisionRecallState {
  settings: DecisionRecallSettings;
  plotTaskStatus: DecisionRecallPlotTaskStatus_ACU;
  openrouterModels: DecisionModelOption[];
  modelsLoading: boolean;
  testInput: string;
  testOutput: string;
  testBusy: boolean;
  testController: AbortController | null;
}

export const useDecisionRecallStore = defineStore('acu-v2-decision-recall', {
  state: (): DecisionRecallState => ({
    settings: readSettingsFromRuntime(),
    plotTaskStatus: readPlotTaskStatus(),
    openrouterModels: [],
    modelsLoading: false,
    testInput: '',
    testOutput: '',
    testBusy: false,
    testController: null,
  }),
  getters: {
    engineLabel: state => state.settings.engine === 'local' ? '本地召回' : '决策召回',
    endpoint: state => resolveEndpoint(state.settings),
    standaloneActive: state => state.settings.enabled && state.settings.mode === 'standalone',
    taskModeActive: state => state.settings.enabled && state.settings.mode === 'plot_task',
    replacingPlotTasks: state => state.settings.enabled && state.settings.mode === 'plot_task' && state.settings.replacePlotRecallTasks,
    replaceStatus(state): { kind: 'success' | 'info' | 'warning'; text: string } {
      const status = state.plotTaskStatus;
      if (!status.plotEnabled) return { kind: 'warning', text: '剧情推进当前关着：在仪表盘打开剧情推进后才会替换。' };
      const engine = state.settings.engine === 'local' ? '本地召回' : '决策召回';
      if (!state.settings.replacePlotRecallTasks) {
        return { kind: 'info', text: `「由${engine}执行 recall 任务」没开，剧情推进仍使用原模型。` };
      }
      if (status.matchedTaskNames.length) return { kind: 'success', text: `当前预设里由${engine}执行的任务：${status.matchedTaskNames.join('、')}。` };
      return { kind: 'info', text: '当前预设里没有「标签摘取」只有 recall 的任务，或任务还需输出其他写入标签。剧情推进仍使用原模型。' };
    },
    activeModels(state): readonly DecisionModelOption[] {
      if (state.settings.provider === 'siliconflow') return SILICONFLOW_MODELS;
      if (state.settings.provider === 'aihubmix') return AIHUBMIX_MODELS;
      if (state.settings.provider === 'custom') return [];
      return state.openrouterModels;
    },
  },
  actions: {
    refreshFromSettings(): void {
      this.settings = readSettingsFromRuntime();
      this.plotTaskStatus = readPlotTaskStatus();
    },
    async patch(patch: Partial<Record<keyof DecisionRecallSettings, unknown>>): Promise<boolean> {
      const previous = this.settings;
      const previousFallback = fallbackRecallSettings;
      const next = normalizeSettings({ ...this.settings, ...patch });
      const seq = ++patchSeq;
      fallbackRecallSettings = { ...next };
      this.settings = { ...next };
      let ok = true;
      if (getUiBridge()) {
        ok = await writeSectionToSettings<DecisionRecallSettings>(SECTION_RECALL, () => ({ ...next }), createDefaultSettings());
      }
      if (!ok) {
        if (seq === patchSeq) {
          fallbackRecallSettings = previousFallback;
          this.settings = { ...previous };
        }
        useToastStore().warning('纪要召回设置保存失败，已恢复为上次保存的值。', { muteable: false });
        this.plotTaskStatus = readPlotTaskStatus();
        return false;
      }
      this.plotTaskStatus = readPlotTaskStatus();
      return true;
    },
    async loadModels(): Promise<void> {
      if (this.settings.engine === 'local' || this.settings.provider !== 'openrouter' || this.modelsLoading) return;
      this.modelsLoading = true;
      const controller = new AbortController();
      let timedOut = false;
      const timer = globalThis.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 15_000);
      try {
        const url = 'https://openrouter.ai/api/v1/models?output_modalities=decisions';
        assertSafeHttpEndpoint(url);
        const response = await fetch(url, { method: 'GET', credentials: 'omit', redirect: 'error', signal: controller.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const json = (await response.json()) as {
          data?: Array<{
            id?: string;
            name?: string;
            architecture?: { output_modalities?: string[] };
            pricing?: Record<string, string | number | null | undefined>;
          }>;
        };
        this.openrouterModels = Array.isArray(json.data)
          ? json.data
            .filter(item => typeof item?.id === 'string' && item.id.trim().length > 0)
            .filter(item => {
              // Strict legacy filter (`decision-gate.ts`): only models whose
              // output_modalities explicitly contains 'decisions' qualify.
              const modalities = item.architecture?.output_modalities;
              return Array.isArray(modalities) && modalities.includes('decisions');
            })
            .map(item => {
              const id = item.id!.trim();
              const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id;
              // Free only when every pricing field is explicitly zero
              // (legacy `isFreePricing_ACU`) — missing/partial pricing is paid.
              const pricing = item.pricing;
              const isZeroPrice = (value: string | number | null | undefined): boolean =>
                value !== null && value !== undefined && String(value).trim() !== '' && Number(value) === 0;
              const free = pricing !== undefined
                && isZeroPrice(pricing['prompt'])
                && Object.values(pricing).every(value => value === null || value === undefined || isZeroPrice(value));
              return { id, name, label: name, free };
            })
          : [];
      } catch (error) {
        getUiLogger().error('[ACU-V2] load decision recall models failed', error);
        const detail = timedOut ? '请求超时（15 秒）' : (error instanceof Error ? error.message : '未知错误');
        useToastStore().warning(`读取决策模型列表失败（${detail}），可稍后重试；当前所选模型不受影响。`);
      } finally {
        globalThis.clearTimeout(timer);
        this.modelsLoading = false;
      }
    },
    setTestInput(value: string): void {
      this.testInput = String(value ?? '');
    },
    cancelTest(output = '测试已停止。'): void {
      this.testController?.abort();
      this.testController = null;
      this.testBusy = false;
      this.testOutput = output;
    },
    async runTest(): Promise<void> {
      if (this.testBusy) return;
      const userInput = this.testInput.trim();
      if (!userInput) {
        this.testOutput = '请先填一句模拟的用户输入。';
        return;
      }
      const bridge = getUiBridge();
      if (!bridge) {
        this.testOutput = '当前运行时未绑定（ui-bridge 未初始化），无法执行纪要召回测试。';
        return;
      }
      const controller = new AbortController();
      this.testController = controller;
      const apiKey = this.settings.engine === 'local' ? '' : this.endpoint.apiKey;
      this.testBusy = true;
      this.testOutput = '正在打分…';
      try {
        const settingsOverride: Partial<ExtendedChronicleRecallSettings> = {
          enabled: true,
          engine: this.settings.engine,
          mode: this.settings.mode === 'plot_task' ? 'plot_replace' : 'standalone',
          replacePlotRecallTasks: this.settings.replacePlotRecallTasks,
          localFixedCount: this.settings.localFixedCount,
          maxRecallCount: this.settings.maxRecallCount,
          contextAiFloors: this.settings.contextAiFloors,
          provider: this.settings.provider,
          providerRaw: this.settings.provider,
          decisionRecallWorldbookConfig: getCurrentDecisionRecallWorldbookConfig(),
          endpoint: this.endpoint.url,
          apiKey: this.endpoint.apiKey,
          model: this.endpoint.model,
          scoringContent: this.settings.scoringContent,
          customUrl: this.settings.customUrl,
          customApiUrl: this.settings.customApiUrl,
          customApiKey: this.settings.customApiKey,
          customModel: this.settings.customModel,
          siliconflowApiKey: this.settings.siliconflowApiKey,
          siliconflowModel: this.settings.siliconflowModel,
          openrouterApiKey: this.settings.openrouterApiKey,
          openrouterModel: this.settings.openrouterModel,
          aihubmixApiKey: this.settings.aihubmixApiKey,
          aihubmixModel: this.settings.aihubmixModel,
          batchSize: this.settings.batchSize,
          concurrency: this.settings.concurrency,
          judgeRuns: this.settings.judgeRuns,
          maxRetries: this.settings.maxRetries,
          customDirective: this.settings.customDirective,
        };
        const catalog = bridge.runtime.services.table.getCatalog();
        const candidateRows = readChronicleRowsFromCatalog(catalog).rows;
        const recentFloorLimit = Math.max(0, Math.floor(this.settings.contextAiFloors));
        const recentMessages: string[] = [];
        if (recentFloorLimit > 0) {
          const chat = bridge.runtime.services.host.getChat();
          const cleanedAiFloors: string[] = [];
          for (let i = chat.length - 1; i >= 0 && cleanedAiFloors.length < recentFloorLimit; i -= 1) {
            const msg = chat[i];
            if (!isAiFloor(msg)) continue;
            const cleaned = cleanFloorTextForRecall(String(msg?.mes ?? ''));
            if (cleaned) {
              cleanedAiFloors.push(cleaned);
            }
          }
          cleanedAiFloors.reverse();
          recentMessages.push(...cleanedAiFloors);
        }
        const recallService = bridge.runtime.services.recall as unknown as {
          runRecall(options: RunRecallOptions): Promise<ExtendedRecallRunResult>;
        };
        const result = await recallService.runRecall({
          userInput,
          recentMessages,
          settingsOverride,
          signal: controller.signal,
          dryRun: true,
          onProgress: progressEvent => {
            if (this.testController !== controller) return;
            if (progressEvent.phase === 'batch_done') {
              this.testOutput = `正在打分…已完成 ${progressEvent.completedBatches ?? '?'} / ${progressEvent.totalBatches ?? '?'} 组`;
            } else if (progressEvent.phase === 'batch_failed') {
              this.testOutput = '正在打分…有一组失败，已跳过，继续其他组';
            } else if (progressEvent.phase === 'worldbook_loaded') {
              this.testOutput = '已附带世界书，正在打分…';
            }
          },
        });
        if (this.testController === controller) {
          const mapHitRow = (hit: ExtendedRecallRunResult['selected'][number]) => ({
            rowId: hit.row.rowId,
            indexCode: hit.row.indexCode,
            summary: hit.row.summary,
          });
          this.testOutput = formatDecisionRecallTestOutput_ACU({
            status: result.status,
            candidateSource: result.candidateSource ?? (result.engine === 'local' ? 'local' : 'all'),
            candidateCount: result.candidateCount ?? candidateRows.length,
            selected: result.selected.map(hit => ({
              row: {
                rowId: hit.row.rowId,
                indexCode: hit.row.indexCode,
                summary: hit.row.summary,
                chronicleText: hit.row.chronicle,
                keyDialogue: hit.row.dialogue,
                recallTags: hit.row.recallTags,
              },
            })),
            fixed: (result.fixed ?? result.selected.filter(hit => hit.pinned)).map(hit => ({ rowId: hit.row.rowId })),
            scored: (result.scored ?? result.selected).map(hit => ({
              row: mapHitRow(hit),
              score: hit.score,
              reasons: hit.reasons,
              pinned: hit.pinned,
            })),
            unscored: (result.unscored ?? []).map(hit => ({ row: mapHitRow(hit) })),
            batchCount: result.batchCount,
            judgeRuns: this.settings.judgeRuns,
            failedRunCount: result.failedRunCount,
            failedBatchCount: result.failedBatchCount,
            worldbookChars: result.worldbookChars,
            missingKey: result.missingKey,
            missingField: result.missingField,
            endpointError: result.endpointError,
            warning: result.warning,
            errors: result.errors,
            error: result.error,
          });
        }
      } catch (error) {
        if (this.testController === controller) {
          if (controller.signal.aborted) {
            this.testOutput = '测试已停止。';
          } else {
            const message = sanitizeErrorText(error, apiKey);
            getUiLogger().error('[ACU-V2] decision recall test failed', message);
            this.testOutput = `测试失败：${message}`;
          }
        }
      } finally {
        if (this.testController === controller) this.testController = null;
        if (!this.testController) this.testBusy = false;
      }
    },
  },
});
