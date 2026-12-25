/**
 * useDataManagement — Data management page backed strictly by vnext
 * `ITableDomain`, `ISettingsDomain`, and `UnifiedChatPersistence`.
 */
import { computed, reactive, ref } from 'vue';
import { isAiFloor } from '../../core/ai-floor';
import { getSortedSheets, type TableCatalog } from '../../core/table-model';
import {
  exportCombinedSettingsBundle,
  importCombinedSettingsBundle,
} from '../../domain/settings/template-preset-manager';
import { repairCatalogIntegrity } from '../../domain/table/summary-timeline';
import type { DeleteFloorRangeResult, PurgeChatDataResult } from '../../domain/table/table-domain';
import { maskSensitiveLogText } from '../../ui-bridge/log-buffer';
import { getUiBridge, getUiLogger } from '../../ui-bridge/runtime-context';
import { useToastStore } from '../stores/toast-store';
import { useRouterStore } from '../stores/router-store';
import {
  CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU,
  captureChatActionScope_ACU,
  isChatActionScopeCurrent_ACU,
  type ChatActionScope_ACU,
} from './chat-action-scope';
import { downloadJsonToHost_ACU } from '../bootstrap/host-download';

interface FloorRangeTableDomain {
  deleteDataInFloorRange(
    startFloor: number,
    endFloor: number,
    targetSheetKeys?: readonly string[],
  ): Promise<DeleteFloorRangeResult>;
  purgeChatData(): Promise<PurgeChatDataResult>;
}

function hasFloorRangeOperations(table: unknown): table is FloorRangeTableDomain {
  return (
    table !== null
    && typeof table === 'object'
    && 'deleteDataInFloorRange' in table
    && typeof (table as Record<string, unknown>)['deleteDataInFloorRange'] === 'function'
    && 'purgeChatData' in table
    && typeof (table as Record<string, unknown>)['purgeChatData'] === 'function'
  );
}

export type DataMgmtMessageKind = 'info' | 'success' | 'warning' | 'error';

export interface DataMgmtMessage {
  kind: DataMgmtMessageKind;
  text: string;
  at: number;
}

export type ResetDefaultsCleanupKey =
  | 'restore-template-prompts'
  | 'clear-template-snapshots'
  | 'clear-plot-snapshots'
  | 'clear-table-locks'
  | 'clear-table-order';

export interface ResetDefaultsCleanupOptions {
  restoreTemplateAndPrompts?: boolean;
  clearTemplateSnapshots?: boolean;
  clearPlotSnapshots?: boolean;
  clearTableLocks?: boolean;
  clearTableOrder?: boolean;
}

export type MixedStorageCommitAction_ACU = 'keep_v2' | 'commit_merge_candidate';

export interface MixedStorageDecisionSummary_ACU {
  decisionId: string;
  needed: boolean;
  kind: string;
  diagnosticCodes: string[];
  anchorStatus?: string;
  replayStatus?: string;
  staticSheetKeyCount: number;
  allowedActions: MixedStorageCommitAction_ACU[];
}

export interface V2RecoverySummary_ACU {
  needed: boolean;
  planId?: string;
  status: string;
  message: string;
}

export interface V2IsolationDiagnostic_ACU {
  isolationKey: string;
  status: string;
  summary: string;
  message: string;
  isCurrentIsolation: boolean;
  sheetCount: number;
}

export interface TableCheckpointSourceMeta_ACU {
  storageMode: 'native' | 'sqlite';
  [key: string]: unknown;
}

export interface TableCheckpointFileV1_ACU {
  format: 'udb_v3_checkpoint' | 'tavern_db_checkpoint';
  version: number;
  exportedAt: string;
  isolationKey: string;
  source: TableCheckpointSourceMeta_ACU;
  catalog: TableCatalog;
}

export interface TableCheckpointRestoreOptions_ACU {
  replaceLocks?: boolean;
  restoredUpToAiFloor?: number;
}

const DEFAULT_RESET_DEFAULTS_OPTIONS: Required<ResetDefaultsCleanupOptions> = {
  restoreTemplateAndPrompts: true,
  clearTemplateSnapshots: true,
  clearPlotSnapshots: true,
  clearTableLocks: true,
  clearTableOrder: true,
};

function normalizeResetDefaultsOptions(
  options: ResetDefaultsCleanupOptions = {},
): Required<ResetDefaultsCleanupOptions> {
  return { ...DEFAULT_RESET_DEFAULTS_OPTIONS, ...options };
}

function hasSelectedResetDefaultsOption(options: Required<ResetDefaultsCleanupOptions>): boolean {
  return Object.values(options).some(Boolean);
}

function normalizeFloorValue(value: unknown): number | null {
  if (value === '' || value === null || value === undefined) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.floor(n);
}

function normalizeRetainRecentLayers(value: unknown): number {
  if (value === '' || value === null || value === undefined) return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

async function readFileText(file: File): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error ?? new Error('文件读取失败'));
    reader.readAsText(file, 'UTF-8');
  });
}

function formatCheckpointExportTimestamp(date: Date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
  ].join('') + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function getAiMessageCount(): number {
  const bridge = getUiBridge();
  if (!bridge) return 0;
  try {
    return bridge.runtime.services.host
      .getChat()
      .filter(msg => isAiFloor(msg)).length;
  } catch {
    return 0;
  }
}

function resolveMessageIndexForAiFloor(aiFloor: number): number | undefined {
  const bridge = getUiBridge();
  if (!bridge) return undefined;
  const chat = bridge.runtime.services.host.getChat();
  const targetFloor = Math.floor(aiFloor);
  if (!Number.isFinite(targetFloor) || targetFloor <= 0) return undefined;
  let seen = 0;
  let lastAiIdx = -1;
  for (let i = 0; i < chat.length; i += 1) {
    if (isAiFloor(chat[i])) {
      seen += 1;
      lastAiIdx = i;
      if (seen === targetFloor) {
        return i;
      }
    }
  }
  return lastAiIdx >= 0 ? lastAiIdx : undefined;
}

export function useDataManagement() {
  const toast = useToastStore();
  const logger = getUiLogger();
  const message = ref<DataMgmtMessage | null>(null);
  const busyAction = ref('');
  const mixedStorageDecision = ref<MixedStorageDecisionSummary_ACU | null>(null);
  const v2RecoverySummary = ref<V2RecoverySummary_ACU | null>(null);
  const v2IsolationDiagnostics = ref<V2IsolationDiagnostic_ACU[]>([]);
  const deleteRange = reactive({
    startFloor: 1 as number | string,
    endFloor: '' as number | string,
  });
  const retainRecentLayers = ref(100);
  const aiMessageCount = ref(0);

  const rangeLabel = computed(() => {
    const start = normalizeFloorValue(deleteRange.startFloor);
    const end = normalizeFloorValue(deleteRange.endFloor);
    if (start && end) return `第 ${start} 到 ${end} 个 AI 楼层`;
    if (start) return `从第 ${start} 个 AI 楼层开始`;
    if (end) return `到第 ${end} 个 AI 楼层结束`;
    return '全部 AI 楼层';
  });

  const deleteSheetKeys = ref<string[]>([]);
  const deletableSheetOptions = ref<Array<{ sheetKey: string; name: string }>>([]);
  const hasDeleteSheetSelection = computed(() => deleteSheetKeys.value.length > 0);
  const selectedDeleteSheetNames = computed(() =>
    deleteSheetKeys.value.map(
      sheetKey => deletableSheetOptions.value.find(option => option.sheetKey === sheetKey)?.name || sheetKey,
    ),
  );

  function collectDeletableSheetOptions(): Array<{ sheetKey: string; name: string }> {
    const bridge = getUiBridge();
    const catalog = bridge?.runtime.services.table.getCatalog();
    if (!catalog) return [];
    return getSortedSheets(catalog).map(({ sheetKey, sheet }) => ({
      sheetKey,
      name: sheet.name || sheetKey,
    }));
  }

  function toggleDeleteSheetKey(sheetKey: string, selected: boolean): void {
    const next = new Set(deleteSheetKeys.value);
    if (selected) next.add(sheetKey);
    else next.delete(sheetKey);
    deleteSheetKeys.value = [...next];
  }

  function clearDeleteSheetSelection(): void {
    deleteSheetKeys.value = [];
  }

  function refresh(): void {
    const bridge = getUiBridge();
    if (bridge) {
      const sections = bridge.runtime.services.settings.getActiveProfile().sections;
      const dataCfg = sections.dataManagement;
      const record =
        dataCfg && typeof dataCfg === 'object' && !Array.isArray(dataCfg)
          ? (dataCfg as Record<string, unknown>)
          : {};
      const startSource = record.deleteStartFloor !== undefined ? record.deleteStartFloor : sections.deleteStartFloor;
      const endSource = record.deleteEndFloor !== undefined ? record.deleteEndFloor : sections.deleteEndFloor;
      const retainSource =
        record.retainRecentLayers !== undefined
          ? record.retainRecentLayers
          : (sections.retainRecentLayers ?? 100);
      deleteRange.startFloor = normalizeFloorValue(startSource) ?? 1;
      deleteRange.endFloor = normalizeFloorValue(endSource) ?? '';
      retainRecentLayers.value = normalizeRetainRecentLayers(retainSource);
    }
    aiMessageCount.value = getAiMessageCount();
    mixedStorageDecision.value = null;
    deletableSheetOptions.value = collectDeletableSheetOptions();
    const available = new Set(deletableSheetOptions.value.map(option => option.sheetKey));
    deleteSheetKeys.value = deleteSheetKeys.value.filter(sheetKey => available.has(sheetKey));
  }

  function getCheckpointTargetStorageMode(): 'native' | 'sqlite' {
    return 'sqlite';
  }

  function exportTableCheckpoint(): void {
    const bridge = getUiBridge();
    if (!bridge) {
      toast.error('导出 Checkpoint 失败：运行时未绑定。');
      return;
    }
    try {
      const catalog = bridge.runtime.services.table.getCatalog();
      if (!catalog) {
        toast.warning('当前聊天没有可导出的表格数据。');
        return;
      }
      const isolationKey = bridge.runtime.services.settings.getActiveIsolationCode();
      const chatName = String(bridge.runtime.services.host.getChatId() || 'current_chat').replace(/[\\/:*?"<>|]+/g, '_');
      const checkpoint: TableCheckpointFileV1_ACU = {
        format: 'udb_v3_checkpoint',
        version: 1,
        exportedAt: new Date().toISOString(),
        isolationKey,
        source: { storageMode: 'sqlite' },
        catalog,
      };
      downloadJsonToHost_ACU(`TavernDB_checkpoint_${chatName}_${formatCheckpointExportTimestamp()}.json`, checkpoint);
      message.value = null;
      toast.success('当前聊天 Checkpoint 已导出。');
    } catch (e: unknown) {
      logger.error('[UDB-V3] exportTableCheckpoint failed', e);
      toast.error(`导出 Checkpoint 失败：${maskSensitiveLogText(e instanceof Error ? e.message : '未知错误')}`);
    }
  }

  function exportCombinedSettings(includeApiKeys = false): void {
    const bridge = getUiBridge();
    if (!bridge) {
      toast.error('导出配置失败：运行时未绑定。');
      return;
    }
    const bundle = exportCombinedSettingsBundle(bridge.runtime.services.settings.getSnapshot(), {
      includeApiKeys,
    });
    downloadJsonToHost_ACU(`udb_settings_${formatCheckpointExportTimestamp()}.json`, bundle);
    toast.success(includeApiKeys ? '已导出合并配置（含 API Key）。' : '已导出合并配置（API Key 已脱敏）。');
  }

  async function importCombinedSettings(file: File): Promise<void> {
    const bridge = getUiBridge();
    if (!bridge) {
      toast.error('导入配置失败：运行时未绑定。');
      return;
    }
    busyAction.value = 'import-combined-settings';
    try {
      const parsed = JSON.parse(await readFileText(file)) as unknown;
      let summary = { importedPresets: 0, importedTemplates: 0, warnings: [] as string[] };
      const writeResult = await bridge.runtime.services.settings.withWrite(draft => {
        summary = importCombinedSettingsBundle(draft, parsed);
      });
      if (!writeResult.ok) {
        throw new Error(writeResult.error || '配置写入失败。');
      }
      useRouterStore().syncFeatureGatesFromSettings();
      refresh();
      toast.success(
        `已导入 ${summary.importedPresets} 个 API 预设与 ${summary.importedTemplates} 个模板预设。`,
        { muteable: false },
      );
    } catch (error) {
      toast.error(`导入合并配置失败：${maskSensitiveLogText(error instanceof Error ? error.message : '未知错误')}`);
    } finally {
      busyAction.value = '';
    }
  }

  function exportMixedStorageSnapshots(): void {
    toast.info('当前处于 udb_v3 存储格式，不存在混合存储冲突。');
  }

  async function commitMixedStorageDecision(_action: MixedStorageCommitAction_ACU): Promise<void> {
    mixedStorageDecision.value = null;
    toast.info('当前处于 udb_v3 存储格式，无需执行混合存储决议。');
  }

  async function scanV2IsolationDiagnostics(): Promise<void> {
    busyAction.value = 'scan-v2-isolation-diagnostics';
    try {
      const bridge = getUiBridge();
      if (!bridge) {
        v2IsolationDiagnostics.value = [];
        return;
      }
      const isolationKey = bridge.runtime.services.settings.getActiveIsolationCode();
      const catalog = bridge.runtime.services.table.getCatalog();
      const sheetCount = catalog ? getSortedSheets(catalog).length : 0;
      const diagMessage = `udb_v3 隔离域正常（${sheetCount} 张表）。`;
      v2IsolationDiagnostics.value = [{
        isolationKey,
        status: 'ok',
        summary: diagMessage,
        message: diagMessage,
        isCurrentIsolation: true,
        sheetCount,
      }];
      toast.info('已完成 udb_v3 隔离域只读诊断。');
    } finally {
      busyAction.value = '';
    }
  }

  async function prepareV2Recovery(): Promise<void> {
    busyAction.value = 'prepare-v2-recovery';
    try {
      v2RecoverySummary.value = {
        needed: false,
        status: 'clean',
        message: '当前处于 udb_v3 存储格式，未检测到需要收敛的遗留 V2 冲突。',
      };
      toast.info(v2RecoverySummary.value.message);
    } finally {
      busyAction.value = '';
    }
  }

  function exportV2RecoveryBackups(): void {
    toast.warning('当前隔离标识没有可导出的遗留 V2 恢复原始 frame 备份。');
  }

  async function commitV2Recovery(_confirmOrphanDataReplace: boolean): Promise<void> {
    v2RecoverySummary.value = null;
    toast.info('当前无需执行遗留 V2 恢复。');
  }

  async function repairCatalog(): Promise<void> {
    const bridge = getUiBridge();
    if (!bridge) {
      toast.error('修复失败：运行时未绑定。');
      return;
    }
    busyAction.value = 'repair-catalog';
    try {
      const catalog = bridge.runtime.services.table.getCatalog();
      if (!catalog) {
        toast.warning('当前聊天没有可修复的表格数据。');
        return;
      }
      const result = repairCatalogIntegrity(catalog);
      if (result.repairs.length === 0) {
        toast.success('表格结构完整性检查通过，无需修复。');
        return;
      }
      for (const { sheetKey, sheet } of getSortedSheets(result.catalog)) {
        await bridge.runtime.services.table.upsertSheet(sheetKey, sheet);
      }
      toast.success(`已完成 ${result.repairs.length} 项表格结构修复。`);
    } catch (error) {
      toast.error(`修复失败：${maskSensitiveLogText(error instanceof Error ? error.message : '未知错误')}`);
    } finally {
      busyAction.value = '';
    }
  }

  async function parseTableCheckpoint(file: File): Promise<TableCheckpointFileV1_ACU | null> {
    busyAction.value = 'parse-checkpoint';
    try {
      const parsed = JSON.parse(await readFileText(file)) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Checkpoint 文件必须是 JSON 对象。');
      }
      const record = parsed as Record<string, unknown>;
      const catalog = (record.catalog ?? record.data ?? record) as TableCatalog;
      if (!catalog || typeof catalog !== 'object' || !Object.keys(catalog).some(key => key.startsWith('sheet_'))) {
        throw new Error('Checkpoint 中未找到有效的表格数据（sheet_*）。');
      }
      const rawSource = record.source && typeof record.source === 'object' && !Array.isArray(record.source)
        ? (record.source as Record<string, unknown>)
        : undefined;
      const sourceStorageMode: 'native' | 'sqlite' =
        rawSource?.['storageMode'] === 'native' ? 'native' : 'sqlite';
      return {
        format: record.format === 'udb_v3_checkpoint' ? 'udb_v3_checkpoint' : 'tavern_db_checkpoint',
        version: typeof record.version === 'number' ? record.version : 1,
        exportedAt: typeof record.exportedAt === 'string' ? record.exportedAt : new Date().toISOString(),
        isolationKey: typeof record.isolationKey === 'string' ? record.isolationKey : '',
        source: {
          ...(rawSource ?? {}),
          storageMode: sourceStorageMode,
        },
        catalog,
      };
    } catch (e: unknown) {
      logger.error('[UDB-V3] parseTableCheckpoint failed', e);
      toast.error(`Checkpoint 文件无效：${maskSensitiveLogText(e instanceof Error ? e.message : '未知错误')}`);
      return null;
    } finally {
      busyAction.value = '';
    }
  }

  function captureActionScope(): ChatActionScope_ACU {
    return captureChatActionScope_ACU();
  }

  function rejectStaleActionScope(scope: ChatActionScope_ACU | null | undefined): boolean {
    if (isChatActionScopeCurrent_ACU(scope)) return false;
    message.value = null;
    toast.warning(CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU, { muteable: false, durationMs: 6000 });
    return true;
  }

  async function restoreTableCheckpoint(
    checkpoint: TableCheckpointFileV1_ACU,
    options: TableCheckpointRestoreOptions_ACU = {},
    scope?: ChatActionScope_ACU,
  ): Promise<void> {
    if (rejectStaleActionScope(scope)) return;
    const bridge = getUiBridge();
    if (!bridge) {
      toast.error('恢复失败：运行时未绑定。');
      return;
    }
    busyAction.value = 'restore-checkpoint';
    try {
      const tableDomain = bridge.runtime.services.table;
      const repaired = repairCatalogIntegrity(checkpoint.catalog);
      const checkpointSheets = getSortedSheets(repaired.catalog);
      const targetMessageIndex =
        options.restoredUpToAiFloor !== undefined
          ? resolveMessageIndexForAiFloor(options.restoredUpToAiFloor)
          : undefined;

      // Clear existing tables in the current isolation scope before importing checkpoint sheets.
      if (hasFloorRangeOperations(tableDomain)) {
        await tableDomain.purgeChatData();
      } else {
        const existingCatalog = tableDomain.getCatalog();
        if (existingCatalog) {
          for (const { sheetKey } of getSortedSheets(existingCatalog)) {
            await tableDomain.dropSheet(sheetKey, targetMessageIndex);
          }
        }
      }

      for (const { sheetKey, sheet } of checkpointSheets) {
        await tableDomain.upsertSheet(sheetKey, sheet, targetMessageIndex);
      }

      // Sync restored catalog back to target worldbook.
      const host = bridge.runtime.services.host;
      const settings = bridge.runtime.services.settings;
      const activeCode = settings.getActiveIsolationCode();
      const restoredCatalog = tableDomain.getCatalog() ?? repaired.catalog;
      if (host.isWorldbookAvailable()) {
        try {
          const sections = settings.getActiveProfile().sections;
          const wbCfg = sections['worldbookConfig'];
          const wbRecord = wbCfg && typeof wbCfg === 'object' && !Array.isArray(wbCfg)
            ? (wbCfg as Record<string, unknown>)
            : undefined;
          const rawTarget = typeof wbRecord?.['injectionTarget'] === 'string' && wbRecord['injectionTarget'].trim()
            ? wbRecord['injectionTarget'].trim()
            : 'character';
          const resolvedBook = rawTarget === 'character'
            ? (await host.getCharacterWorldbookBinding()).primary
            : rawTarget;
          if (resolvedBook) {
            await bridge.runtime.services.worldbook.syncCatalogToWorldbook(
              restoredCatalog,
              resolvedBook,
              { isolationKey: activeCode },
            );
          }
        } catch (syncErr) {
          logger.warn('[UDB-V3] worldbook sync after restoreTableCheckpoint failed', syncErr);
        }
      }

      if (options.restoredUpToAiFloor !== undefined) {
        await settings.withWrite(draft => {
          const profile = draft.profiles[activeCode];
          if (!profile) return;
          const current = profile.sections.dataManagement;
          const obj = current && typeof current === 'object' && !Array.isArray(current)
            ? { ...(current as Record<string, unknown>) }
            : {};
          obj.restoredUpToAiFloor = Math.floor(options.restoredUpToAiFloor!);
          profile.sections.dataManagement = obj;
        });
      }

      refresh();
      toast.success('Checkpoint 已恢复到当前聊天。', { muteable: false });
    } catch (e: unknown) {
      logger.error('[UDB-V3] restoreTableCheckpoint failed', e);
      toast.error(`恢复 Checkpoint 失败：${maskSensitiveLogText(e instanceof Error ? e.message : '未知错误')}`, { muteable: false });
    } finally {
      busyAction.value = '';
    }
  }

  async function resetAllDefaults(
    options: ResetDefaultsCleanupOptions = {},
    scope?: ChatActionScope_ACU,
  ): Promise<void> {
    const cleanup = normalizeResetDefaultsOptions(options);
    if (!hasSelectedResetDefaultsOption(cleanup)) {
      toast.warning('未选择需要恢复或清理的项目。');
      return;
    }
    if (rejectStaleActionScope(scope)) return;
    const bridge = getUiBridge();
    if (!bridge) {
      toast.error('恢复默认失败：运行时未绑定。');
      return;
    }
    busyAction.value = 'reset-defaults';
    try {
      const settings = bridge.runtime.services.settings;
      const activeCode = settings.getActiveIsolationCode();
      const chatId = bridge.runtime.services.host.getChatId() ?? '';
      const result = await settings.withWrite(draft => {
        const profile = draft.profiles[activeCode];
        if (!profile) return;
        if (cleanup.clearTableLocks) {
          profile.tableUpdateLocks = {};
          profile.specialIndexLocks = {};
        }
        if (cleanup.clearTemplateSnapshots && chatId) {
          const raw = profile.sections.chatTemplateOverrides;
          if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            const next = { ...(raw as Record<string, unknown>) };
            delete next[chatId];
            profile.sections.chatTemplateOverrides = next;
          }
        }
        if (cleanup.clearPlotSnapshots && chatId) {
          for (const key of ['chatPlotPresetOverrides', 'plotPresetBindingsByChat', 'plotPresetBindings'] as const) {
            const raw = profile.sections[key];
            if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
              const next = { ...(raw as Record<string, unknown>) };
              delete next[chatId];
              profile.sections[key] = next;
            }
          }
        }
        if (cleanup.clearTableOrder) {
          delete profile.sections.tableOrder;
          delete profile.sections.sheetOrder;
          delete profile.sections.tableOrderCache;
        }
        if (cleanup.restoreTemplateAndPrompts) {
          profile.activeTemplatePresetName = '';
          delete profile.sections.charCardPrompt;
        }
      });
      if (!result.ok) {
        throw new Error(result.error || '恢复默认 settings 保存失败。');
      }
      useRouterStore().syncFeatureGatesFromSettings();
      refresh();
      toast.success('已按所选项目恢复默认配置。');
    } catch (e: unknown) {
      logger.error('[UDB-V3] resetAllDefaults failed', e);
      toast.error(`恢复默认失败：${maskSensitiveLogText(e instanceof Error ? e.message : '未知错误')}`);
    } finally {
      busyAction.value = '';
    }
  }

  function resolveDeletionPath(mode: 'current' | 'all'): 'purge' | 'range' {
    if (mode !== 'all' || hasDeleteSheetSelection.value) return 'range';
    const start = normalizeFloorValue(deleteRange.startFloor);
    const end = normalizeFloorValue(deleteRange.endFloor);
    const total = getAiMessageCount();
    if ((!start || start <= 1) && (!end || end >= total)) {
      return 'purge';
    }
    return 'range';
  }

  async function deleteLocalData(
    mode: 'current' | 'all',
    frozen: { expectedPath?: 'purge' | 'range'; scope?: ChatActionScope_ACU } = {},
  ): Promise<void> {
    if (rejectStaleActionScope(frozen.scope)) return;
    const bridge = getUiBridge();
    if (!bridge) {
      toast.error('删除失败：运行时未绑定。');
      return;
    }
    const expectedPath = frozen.expectedPath ?? resolveDeletionPath(mode);
    const sheetKeys = hasDeleteSheetSelection.value ? [...deleteSheetKeys.value] : null;
    busyAction.value = expectedPath === 'purge'
      ? 'purge-all-local'
      : (mode === 'current' ? 'delete-current-local' : 'delete-all-local');
    try {
      const start = normalizeFloorValue(deleteRange.startFloor);
      const end = normalizeFloorValue(deleteRange.endFloor);
      const settings = bridge.runtime.services.settings;
      const activeCode = settings.getActiveIsolationCode();
      await settings.withWrite(draft => {
        const profile = draft.profiles[activeCode];
        if (!profile) return;
        const current = profile.sections.dataManagement;
        const obj = current && typeof current === 'object' && !Array.isArray(current)
          ? { ...(current as Record<string, unknown>) }
          : {};
        obj.deleteStartFloor = start;
        obj.deleteEndFloor = end;
        profile.sections.dataManagement = obj;
      });

      const tableDomain = bridge.runtime.services.table;
      if (!hasFloorRangeOperations(tableDomain)) {
        throw new Error('当前表格服务不支持按楼层范围删除或清空操作。');
      }

      if (expectedPath === 'purge') {
        const purgeRes = await tableDomain.purgeChatData();
        refresh();
        if (purgeRes.clearedFrames > 0 || purgeRes.clearedMeta) {
          toast.success(`已清空当前聊天的本地数据（${purgeRes.clearedFrames} 帧）。`, { muteable: false });
        } else {
          toast.info('当前聊天没有需要清空的本地数据。', { muteable: false });
        }
      } else {
        const totalFloors = Math.max(1, getAiMessageCount());
        const effectiveStart = start ?? 1;
        const effectiveEnd = end ?? totalFloors;
        const deleteRes = await tableDomain.deleteDataInFloorRange(
          effectiveStart,
          effectiveEnd,
          sheetKeys ?? undefined,
        );
        refresh();
        const affected = deleteRes.removedFrames + deleteRes.modifiedFrames;
        if (affected > 0) {
          toast.success(
            `已按范围删除第 ${effectiveStart}~${effectiveEnd} 楼数据（移除 ${deleteRes.removedFrames} 帧，更新 ${deleteRes.modifiedFrames} 帧）。`,
            { muteable: false },
          );
        } else {
          toast.info('没有发现符合当前楼层范围的数据。', { muteable: false });
        }
      }
    } catch (e: unknown) {
      logger.error('[UDB-V3] deleteLocalData failed', e);
      toast.error('删除本地数据失败，详情见运行日志。');
    } finally {
      busyAction.value = '';
    }
  }

  function setRetainRecentLayers(value: number | string): void {
    const normalized = normalizeRetainRecentLayers(value);
    retainRecentLayers.value = normalized;
    const bridge = getUiBridge();
    if (!bridge) return;
    const settings = bridge.runtime.services.settings;
    const activeCode = settings.getActiveIsolationCode();
    void settings.withWrite(draft => {
      const profile = draft.profiles[activeCode];
      if (!profile) return;
      const current = profile.sections.dataManagement;
      const obj = current && typeof current === 'object' && !Array.isArray(current)
        ? { ...(current as Record<string, unknown>) }
        : {};
      obj.retainRecentLayers = normalized;
      profile.sections.dataManagement = obj;
      profile.sections.retainRecentLayers = normalized;
    });
    message.value = null;
  }

  return {
    captureActionScope,
    message,
    busyAction,
    mixedStorageDecision,
    v2RecoverySummary,
    v2IsolationDiagnostics,
    deleteRange,
    deleteSheetKeys,
    deletableSheetOptions,
    hasDeleteSheetSelection,
    selectedDeleteSheetNames,
    toggleDeleteSheetKey,
    clearDeleteSheetSelection,
    retainRecentLayers,
    rangeLabel,
    aiMessageCount,
    refresh,
    getCheckpointTargetStorageMode,
    exportTableCheckpoint,
    exportCombinedSettings,
    importCombinedSettings,
    exportMixedStorageSnapshots,
    commitMixedStorageDecision,
    scanV2IsolationDiagnostics,
    prepareV2Recovery,
    exportV2RecoveryBackups,
    commitV2Recovery,
    repairCatalog,
    parseTableCheckpoint,
    restoreTableCheckpoint,
    resetAllDefaults,
    deleteLocalData,
    resolveDeletionPath,
    setRetainRecentLayers,
  };
}
