/**
 * Table update orchestration: plan groups from per-sheet update configs, run
 * AI fill batches with bounded concurrency and per-group retries, then commit
 * one atomic V2 frame delta (optionally as a full checkpoint).
 *
 * All host/persistence/AI concerns enter through injected ports; the
 * orchestrator itself only touches core types, the frame codec and fill tools.
 */
import {
  DEFAULT_AUTO_UPDATE_FREQUENCY,
  DEFAULT_AUTO_UPDATE_THRESHOLD,
  DEFAULT_AUTO_UPDATE_TOKEN_THRESHOLD,
} from '../../core/constants';
import type { AiCompletionRequest, AiCompletionResponse, AiToolDefinition, ChatCompletionMessage } from '../../core/types/ai';
import type { ChatMessage } from '../../core/types/host';
import {
  getTableSheets,
  type TableCheckpointReason,
  type TableDatabase,
  type TableMutationSource,
  type TableSheet,
  type TableStorageFrameV2,
} from '../../core/types/table';
import { getAbortReason, isAbortError, throwIfAborted } from '../../core/utils/abort';
import { runWithConcurrency } from '../../core/utils/concurrency';
import { deepClone } from '../../core/utils/json';
import { countAiFloors, isAiFloorMessage } from '../../data/storage/chat-history';
import { encodeFrameV2Delta } from '../../data/storage/frame-codec';
import { buildSheetMapping } from '../../data/sqlite/schema-mapper';
import type { SqliteExecutorLike } from '../../data/sqlite/sync-bridge';
import {
  SQL_ERROR_FEEDBACK_MARKER,
  applyTableFillTurn,
  buildTableFillToolDefinitions,
  createTableFillToolExecutor,
  diffChangedSheetKeys,
} from './fill-tools';

// ─── Settings & shared types ───────────────────────────────────────────────

export interface TableFillScheduleSettings {
  autoUpdateEnabled: boolean;
  autoUpdateThreshold: number;
  autoUpdateFrequency: number;
  autoUpdateTokenThreshold: number;
  updateBatchSize: number;
  skipUpdateFloors: number;
  maxConcurrentGroups: number;
  manualUpdateBatchSize: number;
  manualUpdateContextDepth: number;
  tableMaxRetries: number;
  tableFillMinResponseLength: number;
}

export const DEFAULT_TABLE_FILL_SCHEDULE_SETTINGS: TableFillScheduleSettings = {
  autoUpdateEnabled: true,
  autoUpdateThreshold: DEFAULT_AUTO_UPDATE_THRESHOLD,
  autoUpdateFrequency: DEFAULT_AUTO_UPDATE_FREQUENCY,
  autoUpdateTokenThreshold: DEFAULT_AUTO_UPDATE_TOKEN_THRESHOLD,
  updateBatchSize: 3,
  skipUpdateFloors: 0,
  maxConcurrentGroups: 1,
  manualUpdateBatchSize: 3,
  manualUpdateContextDepth: 3,
  tableMaxRetries: 3,
  tableFillMinResponseLength: 0,
};

export function resolveTableFillScheduleSettings(
  defaults?: Partial<TableFillScheduleSettings>,
  override?: Partial<TableFillScheduleSettings>,
): TableFillScheduleSettings {
  const merged = { ...DEFAULT_TABLE_FILL_SCHEDULE_SETTINGS, ...(defaults ?? {}), ...(override ?? {}) };
  merged.autoUpdateThreshold = Math.max(0, Math.trunc(Number(merged.autoUpdateThreshold) || 0));
  merged.autoUpdateFrequency = Math.max(0, Math.trunc(Number(merged.autoUpdateFrequency) || 0));
  merged.autoUpdateTokenThreshold = Math.max(0, Math.trunc(Number(merged.autoUpdateTokenThreshold) || 0));
  merged.updateBatchSize = Math.max(1, Math.trunc(Number(merged.updateBatchSize) || 1));
  merged.skipUpdateFloors = Math.max(0, Math.trunc(Number(merged.skipUpdateFloors) || 0));
  merged.maxConcurrentGroups = Math.max(1, Math.trunc(Number(merged.maxConcurrentGroups) || 1));
  merged.manualUpdateBatchSize = Math.max(1, Math.trunc(Number(merged.manualUpdateBatchSize) || 1));
  merged.manualUpdateContextDepth = Math.max(1, Math.trunc(Number(merged.manualUpdateContextDepth) || 1));
  merged.tableMaxRetries = Math.max(1, Math.trunc(Number(merged.tableMaxRetries) || 1));
  merged.tableFillMinResponseLength = Math.max(0, Math.trunc(Number(merged.tableFillMinResponseLength) || 0));
  return merged;
}

export type TableUpdateRunMode = 'auto' | 'manual' | 'batch' | 'incremental' | 'resume';

// ─── Ports & progress ──────────────────────────────────────────────────────

export type AiCompletePort = (request: AiCompletionRequest) => Promise<AiCompletionResponse>;
export type LoadCurrentDbPort = () => Promise<TableDatabase | null | undefined> | TableDatabase | null | undefined;

export interface SaveDbToFloorPayload {
  targetMessageIndex: number;
  aiFloor: number;
  previousDb: TableDatabase | null;
  nextDb: TableDatabase;
  delta: TableStorageFrameV2;
  checkpoint: boolean;
  checkpointReason: TableCheckpointReason;
  filledSheetKeys: string[];
  changedSheetKeys: string[];
  groupKeys: string[];
  source: TableMutationSource;
  mode: TableUpdateRunMode;
  requestId: string;
  batchId?: string;
  baseRevision?: string | null;
}

export type SaveDbToFloorPort = (payload: SaveDbToFloorPayload) => Promise<void> | void;

export interface SyncWorldbookInfo {
  targetMessageIndex: number;
  aiFloor: number;
  changedSheetKeys: string[];
  filledSheetKeys: string[];
}

export type SyncWorldbookPort = (info: SyncWorldbookInfo) => Promise<void> | void;

export type TableUpdateProgressKind =
  | 'run_start'
  | 'plan_ready'
  | 'group_start'
  | 'group_attempt'
  | 'group_retry'
  | 'group_success'
  | 'group_failed'
  | 'group_skipped'
  | 'batch_done'
  | 'commit_start'
  | 'commit_done'
  | 'run_complete'
  | 'run_aborted';

export interface TableUpdateProgressEvent {
  kind: TableUpdateProgressKind;
  runId: string;
  mode: TableUpdateRunMode;
  timestamp: number;
  message?: string;
  groupKey?: string;
  sheetKeys?: string[];
  attempt?: number;
  maxAttempts?: number;
  totalGroups?: number;
  completedGroups?: number;
  failedGroups?: number;
  batchIndex?: number;
  totalBatches?: number;
  error?: string;
  changedSheetKeys?: string[];
}

export type TableProgressListener = (event: TableUpdateProgressEvent) => void;

export interface TableUpdateOrchestratorOptions {
  aiComplete: AiCompletePort;
  loadCurrentDb: LoadCurrentDbPort;
  saveDbToFloor: SaveDbToFloorPort;
  onProgress?: TableProgressListener;
  syncWorldbook?: SyncWorldbookPort;
  /** Shared SQLite executor (sync `applySqlMutations` is safe across concurrent groups). */
  sqlEngine?: SqliteExecutorLike;
  /** Optional per-group engine factory when isolation is preferred over sharing. */
  sqlEngineFactory?: () => SqliteExecutorLike;
  /** SQLite mode enables `execute_sql` (default true). */
  sqlite?: boolean;
  defaults?: Partial<TableFillScheduleSettings>;
  maxRowPatchesPerSheet?: number;
  now?: () => number;
  generateRunId?: () => string;
}

// ─── Plan & groups ─────────────────────────────────────────────────────────

export interface TableFillResumeState {
  version: 1;
  originalMode: TableUpdateRunMode;
  targetMessageIndex: number;
  chatEpoch?: number;
  planSignature: string;
  completedGroupKeys: string[];
  updatedAt: number;
}

export interface TableUpdatePlan {
  mode: TableUpdateRunMode;
  /** Target chat message index this update writes to. */
  targetMessageIndex: number;
  chat?: readonly ChatMessage[];
  /** Explicit AI-floor message indices; derived from `chat` when omitted. */
  aiMessageIndices?: readonly number[];
  /** Total AI floors when neither `chat` nor `aiMessageIndices` is supplied. */
  totalAiFloors?: number;
  /** Already-filled AI floor count per sheet key (auto/incremental/resume). */
  lastFilledAiFloorBySheet?: Record<string, number>;
  /** Explicit sheet selection; defaults to every sheet ordered by `orderNo`. */
  sheetKeys?: readonly string[];
  manualContextDepth?: number;
  /** 1-based inclusive AI floor range for manual/batch modes. */
  range?: { startFloor?: number; endFloor?: number };
  /** Explicit 1-based AI floor ordinals for batch mode. */
  floors?: readonly number[];
  settings?: Partial<TableFillScheduleSettings>;
  maxRetries?: number;
  presetName?: string;
  apiPresetOverridesByName?: Record<string, string>;
  forceCheckpoint?: boolean;
  checkpointReason?: TableCheckpointReason;
  source?: TableMutationSource;
  requestId?: string;
  batchId?: string;
  seq?: number;
  baseRevision?: string | null;
  fullCheckpointMessageIndex?: number;
  chatEpoch?: number;
  resumeState?: TableFillResumeState;
  extraContext?: string;
}

export interface TableFillGroup {
  key: string;
  groupId: number;
  sheetKeys: string[];
  sheetNames: string[];
  indices: number[];
  contextIndices: number[];
  contextDepth: number;
  batchSize: number;
  updateFrequency: number;
  skipFloors: number;
  requiresBoundaryStaging: boolean;
  apiPreset: string;
  scheduleSignature: string;
}

export interface TableUpdatePlanResult {
  groups: TableFillGroup[];
  skippedSheetKeys: string[];
  skipReasons: Record<string, string>;
  aiMessageIndices: number[];
  totalAiFloors: number;
  originalMode: TableUpdateRunMode;
  planSignature: string;
}

function resolveAiMessageIndices(plan: TableUpdatePlan): number[] {
  if (Array.isArray(plan.aiMessageIndices)) {
    const unique = new Set<number>();
    for (const value of plan.aiMessageIndices) {
      if (Number.isInteger(value) && value >= 0) unique.add(value);
    }
    return [...unique].sort((left, right) => left - right);
  }
  if (Array.isArray(plan.chat)) {
    const indices: number[] = [];
    plan.chat.forEach((message, index) => {
      if (isAiFloorMessage(message)) indices.push(index);
    });
    return indices;
  }
  const explicitCount = Number(plan.totalAiFloors);
  const fallbackCount = Number.isFinite(explicitCount) ? Math.max(0, Math.trunc(explicitCount)) : Math.max(0, Math.trunc(Number(plan.targetMessageIndex) || 0));
  return Array.from({ length: fallbackCount }, (_, index) => index + 1);
}

function resolveOriginalMode(plan: TableUpdatePlan): TableUpdateRunMode {
  if (plan.mode !== 'resume') return plan.mode;
  const stored = plan.resumeState?.originalMode;
  return stored && stored !== 'resume' ? stored : 'auto';
}

/** Splits sheets into update groups honoring per-sheet config, grouping and boundary staging. */
export function planTableUpdateGroups(
  database: TableDatabase,
  plan: TableUpdatePlan,
  settings: TableFillScheduleSettings,
): TableUpdatePlanResult {
  const aiMessageIndices = resolveAiMessageIndices(plan);
  const originalMode = resolveOriginalMode(plan);
  const entries = getTableSheets(database);
  const selectedKeys = Array.isArray(plan.sheetKeys) && plan.sheetKeys.length > 0
    ? new Set(plan.sheetKeys)
    : null;
  const candidateEntries = selectedKeys
    ? entries.filter(entry => selectedKeys.has(entry.sheetKey))
    : entries;

  const groups: TableFillGroup[] = [];
  const groupByKey = new Map<string, TableFillGroup>();
  const skippedSheetKeys: string[] = [];
  const skipReasons: Record<string, string> = {};

  for (const { sheetKey, sheet } of candidateEntries) {
    const config = sheet.updateConfig ?? ({} as TableSheet['updateConfig']);
    const rawDepth = Number.isFinite(config.contextDepth) ? Number(config.contextDepth) : -1;
    const rawFrequency = Number.isFinite(config.updateFrequency) ? Number(config.updateFrequency) : -1;
    const rawSkip = Number.isFinite(config.skipFloors) ? Number(config.skipFloors) : -1;
    const rawBatch = Number.isFinite(config.batchSize) ? Number(config.batchSize) : -1;
    const groupId = Number.isFinite(Number(config.groupId)) ? Math.trunc(Number(config.groupId)) : -1;

    const frequency = rawFrequency === -1 ? settings.autoUpdateFrequency : rawFrequency;
    const skipFloors = Math.max(0, rawSkip === -1 ? settings.skipUpdateFloors : rawSkip);
    const defaultBatch = originalMode === 'manual' ? settings.manualUpdateBatchSize : settings.updateBatchSize;
    const resolvedBatch = rawBatch === -1 ? defaultBatch : (rawBatch > 0 ? rawBatch : defaultBatch);
    const batchSize = Math.max(1, Math.trunc(Number.isFinite(resolvedBatch) && resolvedBatch > 0 ? resolvedBatch : 1));

    const effectiveIndices = skipFloors > 0
      ? aiMessageIndices.slice(0, Math.max(0, aiMessageIndices.length - skipFloors))
      : aiMessageIndices.slice();
    const totalEffective = effectiveIndices.length;
    const rawLastFilled = Number(plan.lastFilledAiFloorBySheet?.[sheetKey] ?? 0);
    const lastFilled = Number.isFinite(rawLastFilled) ? Math.max(0, Math.trunc(rawLastFilled)) : 0;
    const unrecorded = Math.max(0, totalEffective - lastFilled);

    let contextDepth: number;
    let indices: number[] = [];
    let skipReason: string | null = null;

    if (originalMode === 'manual') {
      contextDepth = rawDepth > 0 ? rawDepth : Math.max(1, plan.manualContextDepth ?? settings.manualUpdateContextDepth);
      const total = aiMessageIndices.length;
      const rawEnd = plan.range?.endFloor;
      const endFloor = Number.isFinite(rawEnd) ? Math.min(total, Math.max(0, Math.trunc(Number(rawEnd)))) : total;
      const rawStart = plan.range?.startFloor;
      const startFloor = Number.isFinite(rawStart) ? Math.max(1, Math.trunc(Number(rawStart))) : Math.max(1, endFloor - contextDepth + 1);
      indices = aiMessageIndices.slice(startFloor - 1, endFloor);
      if (indices.length === 0) skipReason = 'empty_range';
    } else if (originalMode === 'batch') {
      contextDepth = rawDepth > 0 ? rawDepth : Math.max(1, plan.manualContextDepth ?? settings.manualUpdateContextDepth);
      const total = aiMessageIndices.length;
      if (Array.isArray(plan.floors) && plan.floors.length > 0) {
        const floorSet = new Set<number>();
        for (const floor of plan.floors) if (Number.isInteger(floor) && floor > 0) floorSet.add(Math.trunc(floor));
        indices = aiMessageIndices.filter((_, ordinal) => floorSet.has(ordinal + 1));
      } else if (plan.range) {
        const rawEnd = plan.range.endFloor;
        const endFloor = Number.isFinite(rawEnd) ? Math.min(total, Math.max(0, Math.trunc(Number(rawEnd)))) : total;
        const rawStart = plan.range.startFloor;
        const startFloor = Number.isFinite(rawStart) ? Math.max(1, Math.trunc(Number(rawStart))) : 1;
        indices = aiMessageIndices.slice(startFloor - 1, endFloor);
      } else {
        indices = unrecorded > 0 ? effectiveIndices.slice(lastFilled) : [];
      }
      if (indices.length === 0) skipReason = 'no_gap';
    } else {
      // auto / incremental (resume resolves to its original mode).
      contextDepth = (rawDepth === -1 || rawDepth === 0) ? settings.autoUpdateThreshold : Math.max(0, rawDepth);
      if (frequency <= 0) {
        skipReason = 'opt_out';
      } else if (originalMode === 'auto' && contextDepth <= 0) {
        skipReason = 'disabled_threshold';
      } else if (originalMode === 'auto' && unrecorded < frequency) {
        skipReason = 'below_frequency';
      } else if (unrecorded <= 0) {
        skipReason = 'no_gap';
      } else {
        indices = effectiveIndices.slice(lastFilled);
        if (indices.length === 0) skipReason = 'no_gap';
      }
    }

    if (skipReason) {
      skippedSheetKeys.push(sheetKey);
      skipReasons[sheetKey] = skipReason;
      continue;
    }

    const fullCheckpointIndex = Number(plan.fullCheckpointMessageIndex);
    const requiresBoundaryStaging = Number.isFinite(fullCheckpointIndex)
      && fullCheckpointIndex >= 0
      && indices[0] < fullCheckpointIndex;
    const sheetPresetOverride = plan.apiPresetOverridesByName?.[sheet.name];
    const trimmedOverride = typeof sheetPresetOverride === 'string' ? sheetPresetOverride.trim() : '';
    const apiPreset = trimmedOverride || String(plan.presetName ?? '').trim();
    const scheduleSignature = [groupId, contextDepth, frequency, skipFloors, rawBatch].join('|');
    const groupKey = `${scheduleSignature}|${indices.join(',')}|${batchSize}|${requiresBoundaryStaging ? 'staging' : 'normal'}|preset:${apiPreset}`;

    let contextPool = effectiveIndices;
    if (originalMode === 'manual' || originalMode === 'batch') {
      const lastTarget = indices[indices.length - 1];
      const endOrdinal = aiMessageIndices.indexOf(lastTarget) + 1;
      contextPool = aiMessageIndices.slice(0, endOrdinal > 0 ? endOrdinal : aiMessageIndices.length);
    }
    const tail = contextPool.slice(-Math.max(1, contextDepth));
    const contextIndices = [...new Set([...tail, ...indices])].sort((left, right) => left - right);

    const existing = groupByKey.get(groupKey);
    if (existing) {
      existing.sheetKeys.push(sheetKey);
      existing.sheetNames.push(sheet.name || sheetKey);
      existing.contextIndices = [...new Set([...existing.contextIndices, ...contextIndices])].sort((left, right) => left - right);
      continue;
    }
    const group: TableFillGroup = {
      key: groupKey,
      groupId,
      sheetKeys: [sheetKey],
      sheetNames: [sheet.name || sheetKey],
      indices: [...indices],
      contextIndices,
      contextDepth,
      batchSize,
      updateFrequency: frequency,
      skipFloors,
      requiresBoundaryStaging,
      apiPreset,
      scheduleSignature,
    };
    groupByKey.set(groupKey, group);
    groups.push(group);
  }

  const planSignature = [
    originalMode,
    String(plan.targetMessageIndex),
    ...groups.map(group => `${group.key}#${group.sheetKeys.join(',')}`),
  ].join('||');

  return {
    groups,
    skippedSheetKeys,
    skipReasons,
    aiMessageIndices,
    totalAiFloors: aiMessageIndices.length,
    originalMode,
    planSignature,
  };
}

// ─── Prompt building ───────────────────────────────────────────────────────

function countAiFloorsBefore(chat: readonly ChatMessage[], index: number): number {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    if (isAiFloorMessage(chat[cursor])) return cursor;
  }
  return -1;
}

/** Collects the chat text belonging to the given AI-floor message indices. */
export function collectContextText(chat: readonly ChatMessage[] | undefined, indices: readonly number[]): string {
  if (!Array.isArray(chat) || chat.length === 0 || indices.length === 0) return '';
  const unique = [...new Set(indices)].filter(index => Number.isInteger(index) && index >= 0 && index < chat.length).sort((left, right) => left - right);
  const lines: string[] = [];
  for (const index of unique) {
    const start = countAiFloorsBefore(chat, index) + 1;
    for (let cursor = start; cursor <= index; cursor += 1) {
      const message = chat[cursor];
      if (!message || typeof message !== 'object') continue;
      if (message.is_system || message.role === 'tool') continue;
      const text = String(message.mes ?? '').trim();
      if (!text) continue;
      lines.push(`${message.is_user ? '用户' : 'AI'}：${text}`);
    }
  }
  return lines.join('\n');
}

export interface BuildTableFillPromptInput {
  group: TableFillGroup;
  batchIndices: readonly number[];
  database: TableDatabase;
  chat?: readonly ChatMessage[];
  mode: TableUpdateRunMode;
  sqlite: boolean;
  extraContext?: string;
  feedback?: string;
  targetMessageIndex: number;
}

export function buildTableFillPromptMessages(input: BuildTableFillPromptInput): ChatCompletionMessage[] {
  const { group, database, sqlite } = input;
  const toolNames = ['read_table', 'insert_row', 'update_row', 'delete_row', ...(sqlite ? ['execute_sql'] : []), 'finish_table_update'];
  const system = [
    '你是【填表AI】，负责依据【正文数据】和表格规则更新指定表格。',
    `本轮需要更新的表格：${group.sheetNames.join('、') || group.sheetKeys.join('、')}。`,
    `可用工具：${toolNames.join('、')}。需要修改表格时必须通过工具调用提交；没有修改时直接调用 finish_table_update(confirmed=true)。`,
    'row_id 稳定约束：insert_row 不要提供 row_id，系统按当前最大数字 row_id + 1 分配；update_row / delete_row 必须给出已有 row_id；不得尝试修改 row_id。',
    sqlite
      ? 'SQLite 模式约束：execute_sql 只接受 INSERT / UPDATE / DELETE；INSERT 必须列出业务列且不得包含 row_id；UPDATE / DELETE 必须带 WHERE；禁止 DDL / PRAGMA / 事务语句。'
      : 'JSON 模式约束：不能执行 SQL，只能使用 read_table / insert_row / update_row / delete_row。',
    '非工具输出兜底：可在 <tableEdit></tableEdit> 内写 SQL 或 insertRow/updateRow/deleteRow 指令，亦可输出 JSON 命令块。',
  ].join('\n');

  const sheetBlocks: string[] = [];
  for (const sheetKey of group.sheetKeys) {
    const sheet = database[sheetKey];
    if (!sheet || typeof sheet !== 'object') continue;
    const table = sheet as TableSheet;
    let ddl = '';
    try {
      ddl = buildSheetMapping(table, { sheetKey }).ddl;
    } catch {
      ddl = '';
    }
    const lines = [
      `表名：${table.name}（sheetKey: ${sheetKey}）`,
      table.sourceData?.note ? `说明：${table.sourceData.note}` : '',
      ddl ? `DDL:\n${ddl}` : '',
      `当前数据（JSON 行数组，首行为表头）：\n${JSON.stringify(Array.isArray(table.content) ? table.content : [])}`,
    ].filter(Boolean);
    sheetBlocks.push(lines.join('\n'));
  }

  const contextText = collectContextText(input.chat, group.contextIndices.length > 0 ? group.contextIndices : input.batchIndices);
  const userParts = [
    `<当前表格数据>\n${sheetBlocks.join('\n\n')}\n</当前表格数据>`,
    `<正文数据>\n${contextText || input.extraContext || '（无）'}\n</正文数据>`,
  ];
  if (contextText && input.extraContext) userParts.push(`<补充说明>\n${input.extraContext}\n</补充说明>`);
  userParts.push(`本批目标消息索引：${input.batchIndices.join(', ')}；目标消息：${input.targetMessageIndex}；模式：${input.mode}。`);

  const messages: ChatCompletionMessage[] = [
    { role: 'system', content: system },
    { role: 'user', content: userParts.join('\n\n') },
  ];
  if (input.feedback) {
    messages.push({
      role: 'user',
      content: `${SQL_ERROR_FEEDBACK_MARKER}\n上一次填表失败：${input.feedback}\n请修正后重新输出本批修改。`,
    });
  }
  return messages;
}

// ─── Orchestrator ──────────────────────────────────────────────────────────

export interface TableUpdateRunResult {
  success: boolean;
  mode: TableUpdateRunMode;
  originalMode: TableUpdateRunMode;
  runId: string;
  targetMessageIndex: number;
  totalGroups: number;
  completedGroups: number;
  failedGroups: number;
  skippedGroupKeys: string[];
  skippedSheetKeys: string[];
  skipReasons: Record<string, string>;
  updatedSheetKeys: string[];
  filledSheetKeys: string[];
  changedSheetKeys: string[];
  errors: string[];
  warnings: string[];
  committed: boolean;
  checkpointWritten: boolean;
  checkpointReason?: TableCheckpointReason;
  delta?: TableStorageFrameV2;
  resumeState: TableFillResumeState;
}

interface GroupRunSuccess {
  ok: true;
  database: TableDatabase;
  changedSheetKeys: string[];
  filledSheetKeys: string[];
}

interface GroupRunFailure {
  ok: false;
  error: string;
}

type GroupRunOutcome = GroupRunSuccess | GroupRunFailure;

function defaultSourceForMode(mode: TableUpdateRunMode): TableMutationSource {
  if (mode === 'manual') return 'manual_fill';
  if (mode === 'batch') return 'group_fill';
  return 'auto_fill';
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  const text = String(error ?? '').trim();
  return text || '未知错误';
}

export class TableUpdateOrchestrator {
  private readonly ports: TableUpdateOrchestratorOptions;

  constructor(ports: TableUpdateOrchestratorOptions) {
    this.ports = ports;
  }

  private get now(): () => number {
    return this.ports.now ?? (() => Date.now());
  }

  private resolveRunId(plan: TableUpdatePlan): string {
    if (plan.requestId) return plan.requestId;
    if (this.ports.generateRunId) return this.ports.generateRunId();
    return `table-fill-${this.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }

  private resolveEngine(): SqliteExecutorLike | undefined {
    if (this.ports.sqlEngineFactory) return this.ports.sqlEngineFactory();
    return this.ports.sqlEngine;
  }

  async run(plan: TableUpdatePlan, signal?: AbortSignal): Promise<TableUpdateRunResult> {
    const settings = resolveTableFillScheduleSettings(this.ports.defaults, plan.settings);
    const sqlite = this.ports.sqlite !== false;
    const runId = this.resolveRunId(plan);
    const emit = (event: Omit<TableUpdateProgressEvent, 'runId' | 'mode' | 'timestamp'>): void => {
      if (!this.ports.onProgress) return;
      try {
        this.ports.onProgress({ ...event, runId, mode: plan.mode, timestamp: this.now() });
      } catch {
        // Progress listeners are observational and must not break a fill run.
      }
    };

    const originalMode = resolveOriginalMode(plan);
    let resumeState: TableFillResumeState = {
      version: 1,
      originalMode,
      targetMessageIndex: plan.targetMessageIndex,
      ...(plan.chatEpoch !== undefined ? { chatEpoch: plan.chatEpoch } : {}),
      planSignature: '',
      completedGroupKeys: [],
      updatedAt: this.now(),
    };

    try {
      throwIfAborted(signal);
      emit({ kind: 'run_start', message: `开始 ${plan.mode} 填表任务。` });

      const loadedDb = await this.ports.loadCurrentDb();
      if (!loadedDb || typeof loadedDb !== 'object') {
        const error = '未找到当前表格数据，无法执行更新。';
        emit({ kind: 'run_complete', message: error, error });
        return {
          success: false,
          mode: plan.mode,
          originalMode,
          runId,
          targetMessageIndex: plan.targetMessageIndex,
          totalGroups: 0,
          completedGroups: 0,
          failedGroups: 0,
          skippedGroupKeys: [],
          skippedSheetKeys: [],
          skipReasons: {},
          updatedSheetKeys: [],
          filledSheetKeys: [],
          changedSheetKeys: [],
          errors: [error],
          warnings: [],
          committed: false,
          checkpointWritten: false,
          resumeState,
        };
      }
      throwIfAborted(signal);

      const baseDb = deepClone(loadedDb);
      const mergedDb = deepClone(loadedDb);
      const planned = planTableUpdateGroups(baseDb, plan, settings);
      const { groups, skippedSheetKeys, skipReasons, originalMode: resolvedOriginalMode } = planned;
      const planSignature = planned.planSignature;
      resumeState = { ...resumeState, originalMode: resolvedOriginalMode, planSignature };

      const warnings: string[] = [];
      let resumedGroupKeys: string[] = [];
      if (plan.resumeState) {
        const state = plan.resumeState;
        const epochOk = plan.chatEpoch === undefined || state.chatEpoch === undefined || plan.chatEpoch === state.chatEpoch;
        if (state.planSignature === planSignature && epochOk) {
          const plannedKeys = new Set(groups.map(group => group.key));
          const storedKeys = Array.isArray(state.completedGroupKeys) ? state.completedGroupKeys : [];
          resumedGroupKeys = storedKeys.filter(key => typeof key === 'string' && plannedKeys.has(key));
        } else {
          warnings.push('续跑进度与当前计划不匹配，已重新开始填表。');
        }
      }
      const completedGroupKeys = new Set<string>();
      emit({
        kind: 'plan_ready',
        totalGroups: groups.length,
        completedGroups: 0,
        failedGroups: 0,
        message: `已规划 ${groups.length} 个更新分组。`,
      });

      if (groups.length === 0) {
        resumeState = { ...resumeState, updatedAt: this.now() };
        emit({ kind: 'run_complete', totalGroups: 0, completedGroups: 0, failedGroups: 0, changedSheetKeys: [] });
        return {
          success: true,
          mode: plan.mode,
          originalMode: resolvedOriginalMode,
          runId,
          targetMessageIndex: plan.targetMessageIndex,
          totalGroups: 0,
          completedGroups: 0,
          failedGroups: 0,
          skippedGroupKeys: [],
          skippedSheetKeys,
          skipReasons,
          updatedSheetKeys: [],
          filledSheetKeys: [],
          changedSheetKeys: [],
          errors: [],
          warnings,
          committed: false,
          checkpointWritten: false,
          resumeState,
        };
      }

      const filledSheetKeys = new Set<string>();
      const changedSheetKeys = new Set<string>();
      const errors: string[] = [];
      const executedGroupKeys: string[] = [];
      let completedGroups = 0;
      let failedGroups = 0;

      const resumeSet = new Set(resumedGroupKeys);
      for (const group of groups) {
        if (!resumeSet.has(group.key)) continue;
        completedGroupKeys.add(group.key);
        completedGroups += 1;
        emit({ kind: 'group_skipped', groupKey: group.key, sheetKeys: [...group.sheetKeys], message: '已跳过续跑完成的分组。' });
      }

      const maxAttempts = Math.max(1, Math.trunc(Number(plan.maxRetries ?? settings.tableMaxRetries) || 1));
      const tools: AiToolDefinition[] = buildTableFillToolDefinitions({ sqlite, includeLegacyTools: false });

      const executeGroup = async (group: TableFillGroup): Promise<GroupRunOutcome> => {
        let lastError = '';
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          throwIfAborted(signal);
          emit({
            kind: 'group_attempt',
            groupKey: group.key,
            sheetKeys: [...group.sheetKeys],
            attempt,
            maxAttempts,
          });
          const engine = this.resolveEngine();
          const executor = createTableFillToolExecutor(baseDb, {
            mode: sqlite ? 'sqlite' : 'json',
            engine,
            allowedSheetKeys: group.sheetKeys,
          });
          const feedback = attempt > 1 && lastError ? lastError : undefined;
          try {
            const totalBatches = Math.max(1, Math.ceil(group.indices.length / group.batchSize));
            for (let batchIndex = 0; batchIndex < totalBatches; batchIndex += 1) {
              throwIfAborted(signal);
              const batchIndices = group.indices.slice(batchIndex * group.batchSize, (batchIndex + 1) * group.batchSize);
              if (batchIndices.length === 0) continue;
              const messages = buildTableFillPromptMessages({
                group,
                batchIndices,
                database: executor.getDatabase(),
                chat: plan.chat,
                mode: plan.mode,
                sqlite,
                extraContext: plan.extraContext,
                feedback,
                targetMessageIndex: plan.targetMessageIndex,
              });
              const request: AiCompletionRequest = {
                messages,
                tools,
                toolChoice: 'auto',
                stream: false,
                namespace: 'table-fill',
                subScope: `${group.key}#${batchIndex}`,
                source: `table-fill:${plan.mode}`,
                ...(group.apiPreset || plan.presetName ? { presetName: group.apiPreset || plan.presetName } : {}),
                ...(signal ? { signal } : {}),
              };
              const response = await this.ports.aiComplete(request);
              throwIfAborted(signal);
              const text = typeof response?.text === 'string' ? response.text : '';
              const toolCalls = Array.isArray(response?.toolCalls) ? response.toolCalls : [];
              if (toolCalls.length === 0) {
                if (!text.trim()) throw new Error('AI 响应为空，且未调用任何填表工具。');
                const minLength = settings.tableFillMinResponseLength || 0;
                if (minLength > 0 && text.length < minLength) {
                  throw new Error(`AI回复过短 (${text.length} 字符)，低于阈值 (${minLength} 字符)`);
                }
              }
              const turnResult = applyTableFillTurn(executor, { content: text, toolCalls });
              if (!turnResult.ok) throw new Error(turnResult.error || '表格修改应用失败。');
              emit({
                kind: 'batch_done',
                groupKey: group.key,
                sheetKeys: [...group.sheetKeys],
                batchIndex: batchIndex + 1,
                totalBatches,
                attempt,
                changedSheetKeys: executor.getChangedSheetKeys(),
              });
            }
            const finalDb = executor.getDatabase();
            const groupChanged = diffChangedSheetKeys(baseDb, finalDb);
            const groupFilled = executor.getFilledSheetKeys();
            return {
              ok: true,
              database: finalDb,
              changedSheetKeys: groupChanged,
              filledSheetKeys: groupFilled,
            };
          } catch (error) {
            if (isAbortError(error) || signal?.aborted) {
              throw isAbortError(error) ? error : getAbortReason(signal!);
            }
            lastError = errorMessage(error);
            if (attempt < maxAttempts) {
              emit({
                kind: 'group_retry',
                groupKey: group.key,
                sheetKeys: [...group.sheetKeys],
                attempt,
                maxAttempts,
                error: lastError,
                message: `第 ${attempt} 次尝试失败，准备重试。`,
              });
              continue;
            }
          }
        }
        return { ok: false, error: lastError || '分组更新失败。' };
      };

      const runGroups = async (list: TableFillGroup[]): Promise<void> => {
        if (list.length === 0) return;
        await runWithConcurrency(list, settings.maxConcurrentGroups, async (group) => {
          throwIfAborted(signal);
          emit({ kind: 'group_start', groupKey: group.key, sheetKeys: [...group.sheetKeys] });
          const outcome = await executeGroup(group);
          throwIfAborted(signal);
          if (!outcome.ok) {
            const failure = outcome as GroupRunFailure;
            failedGroups += 1;
            errors.push(`group ${group.key}: ${failure.error}`);
            emit({ kind: 'group_failed', groupKey: group.key, sheetKeys: [...group.sheetKeys], error: failure.error });
            return;
          }
          const success = outcome as GroupRunSuccess;
          for (const sheetKey of group.sheetKeys) {
            const updated = success.database[sheetKey];
            if (updated !== undefined) mergedDb[sheetKey] = updated;
          }
          for (const sheetKey of success.changedSheetKeys) changedSheetKeys.add(sheetKey);
          for (const sheetKey of success.filledSheetKeys) filledSheetKeys.add(sheetKey);
          completedGroups += 1;
          completedGroupKeys.add(group.key);
          executedGroupKeys.push(group.key);
          resumeState = {
            ...resumeState,
            completedGroupKeys: [...completedGroupKeys].sort(),
            updatedAt: this.now(),
          };
          emit({
            kind: 'group_success',
            groupKey: group.key,
            sheetKeys: [...group.sheetKeys],
            changedSheetKeys: [...outcome.changedSheetKeys],
            completedGroups,
            totalGroups: groups.length,
            failedGroups,
          });
        }, signal);
      };

      const normalGroups = groups.filter(group => !group.requiresBoundaryStaging && !resumeSet.has(group.key));
      const stagingGroups = groups.filter(group => group.requiresBoundaryStaging && !resumeSet.has(group.key));
      await runGroups(normalGroups);
      await runGroups(stagingGroups);

      throwIfAborted(signal);

      const totalChangedSheetKeys = diffChangedSheetKeys(baseDb, mergedDb);
      const forceCheckpoint = plan.forceCheckpoint === true;
      const shouldCommit = totalChangedSheetKeys.length > 0 || forceCheckpoint;
      let committed = false;
      let checkpointWritten = false;
      let checkpointReason: TableCheckpointReason | undefined;
      let delta: TableStorageFrameV2 | undefined;

      if (shouldCommit) {
        const source = plan.source ?? defaultSourceForMode(resolvedOriginalMode);
        const aiFloor = Array.isArray(plan.chat) && Number.isInteger(plan.targetMessageIndex)
          ? countAiFloors(plan.chat, plan.targetMessageIndex)
          : (Number.isFinite(Number(plan.totalAiFloors)) ? Math.max(0, Math.trunc(Number(plan.totalAiFloors))) : planned.totalAiFloors);
        checkpointReason = plan.checkpointReason ?? (resolvedOriginalMode === 'manual' ? 'manual' : 'periodic');
        delta = encodeFrameV2Delta(baseDb, mergedDb, {
          createdAt: this.now(),
          seq: plan.seq ?? 1,
          source,
          targetMessageIndex: plan.targetMessageIndex,
          aiFloor,
          filledSheetKeys: [...filledSheetKeys].sort(),
          changedSheetKeys: totalChangedSheetKeys,
          groupKeys: executedGroupKeys.slice(),
          requestId: runId,
          batchId: plan.batchId,
          baseRevision: plan.baseRevision,
          checkpointReason,
          forceCheckpoint,
          maxRowPatchesPerSheet: this.ports.maxRowPatchesPerSheet,
        });
        if (delta.checkpoint || delta.logEntries.length > 0) {
          emit({ kind: 'commit_start', changedSheetKeys: totalChangedSheetKeys });
          await this.ports.saveDbToFloor({
            targetMessageIndex: plan.targetMessageIndex,
            aiFloor,
            previousDb: baseDb,
            nextDb: mergedDb,
            delta,
            checkpoint: Boolean(delta.checkpoint),
            checkpointReason,
            filledSheetKeys: [...filledSheetKeys].sort(),
            changedSheetKeys: totalChangedSheetKeys,
            groupKeys: executedGroupKeys.slice(),
            source,
            mode: plan.mode,
            requestId: runId,
            batchId: plan.batchId,
            baseRevision: plan.baseRevision,
          });
          committed = true;
          checkpointWritten = Boolean(delta.checkpoint);
          emit({ kind: 'commit_done', changedSheetKeys: totalChangedSheetKeys });
          if (this.ports.syncWorldbook) {
            try {
              await this.ports.syncWorldbook({
                targetMessageIndex: plan.targetMessageIndex,
                aiFloor,
                changedSheetKeys: totalChangedSheetKeys,
                filledSheetKeys: [...filledSheetKeys].sort(),
              });
            } catch (error) {
              warnings.push(`世界书同步失败：${errorMessage(error)}`);
            }
          }
        }
      }

      const success = failedGroups === 0;
      resumeState = {
        ...resumeState,
        completedGroupKeys: [...completedGroupKeys].sort(),
        updatedAt: this.now(),
      };
      emit({
        kind: 'run_complete',
        totalGroups: groups.length,
        completedGroups,
        failedGroups,
        changedSheetKeys: totalChangedSheetKeys,
        message: success ? '填表任务完成。' : `填表任务完成，但 ${failedGroups} 个分组失败。`,
      });
      return {
        success,
        mode: plan.mode,
        originalMode: resolvedOriginalMode,
        runId,
        targetMessageIndex: plan.targetMessageIndex,
        totalGroups: groups.length,
        completedGroups,
        failedGroups,
        skippedGroupKeys: resumedGroupKeys,
        skippedSheetKeys,
        skipReasons,
        updatedSheetKeys: completedGroupKeys.size > 0
          ? [...new Set(groups.filter(group => completedGroupKeys.has(group.key)).flatMap(group => group.sheetKeys))]
          : [],
        filledSheetKeys: [...filledSheetKeys].sort(),
        changedSheetKeys: totalChangedSheetKeys,
        errors,
        warnings,
        committed,
        checkpointWritten,
        ...(checkpointReason && checkpointWritten ? { checkpointReason } : {}),
        ...(delta ? { delta } : {}),
        resumeState,
      };
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) {
        emit({ kind: 'run_aborted', message: '填表任务已中止，未提交任何修改。' });
        throw isAbortError(error) ? error : (signal ? getAbortReason(signal) : error);
      }
      throw error;
    }
  }
}
