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
import { getLockScopeKey } from '../../domain/table/table-lock-manager';
import type { UdbV3ChatSheetGuide } from '../../infra/persistence/types';
import { maskSensitiveLogText } from '../../ui-bridge/log-buffer';
import { getUiBridge, getUiLogger } from '../../ui-bridge/runtime-context';
import {
  buildTableCheckpoint,
  parseTableCheckpointFile,
  restoreTableCheckpointFile,
  type TableCheckpointFile,
} from '../../ui-bridge/v3-extra-facades';
import { findBlockingTemplateRecoveryWarning_ACU } from './useTemplateRecoveryGuard';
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

export interface TableCheckpointTemplateSnapshot_ACU {
  presetName: string;
  chatOverridePresetName: string | null;
  templateJson: string;
  /** Catalog-shaped template (legacy `templateSnapshot.data` / our v3 exports). */
  data?: TableCatalog;
}

export interface TableCheckpointGuideSnapshot_ACU {
  guide: UdbV3ChatSheetGuide | null;
  /** Legacy catalog-shaped guide (`guideSnapshot.data`) when present. */
  data?: TableCatalog;
}

export interface TableCheckpointLocks_ACU {
  tableUpdateLocks: Record<string, unknown>;
  specialIndexLocks: Record<string, boolean>;
}

/**
 * Complete checkpoint file: table catalog PLUS template snapshot, sheet
 * guide, per-scope locks and metadata. (The old export contained only the
 * catalog, so restores silently lost the chat template scope and guide.)
 */
export interface TableCheckpointFileV1_ACU {
  format: 'udb_v3_checkpoint' | 'tavern_db_checkpoint';
  version: number;
  exportedAt: string;
  isolationKey: string;
  chatId?: string;
  source: TableCheckpointSourceMeta_ACU;
  catalog: TableCatalog;
  templateSnapshot?: TableCheckpointTemplateSnapshot_ACU;
  guideSnapshot?: TableCheckpointGuideSnapshot_ACU;
  locks?: TableCheckpointLocks_ACU;
  metadata?: {
    chatId: string;
    isolationKey: string;
    sheetKeys: string[];
    [key: string]: unknown;
  };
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

function cloneJsonValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parseTemplateCatalogJsonLocal(rawJson: string): TableCatalog | null {
  if (!rawJson || !rawJson.trim()) return null;
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (!isRecordValue(parsed)) return null;
    if (!Object.keys(parsed).some(key => key.startsWith('sheet_'))) return null;
    if (!parsed['mate'] || typeof parsed['mate'] !== 'object') {
      return {
        mate: {
          type: 'chatSheets',
          version: 1,
          updateConfigUiSentinel: -1,
          globalInjectionConfig: {
            readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
            wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
          },
        },
        ...parsed,
      } as TableCatalog;
    }
    return parsed as TableCatalog;
  } catch {
    return null;
  }
}

function catalogFromUnknownRecord(value: unknown): TableCatalog | undefined {
  if (!isRecordValue(value)) return undefined;
  if (!Object.keys(value).some(key => key.startsWith('sheet_'))) return undefined;
  return value as unknown as TableCatalog;
}

/** Converts a catalog-shaped guide/template into a v3 meta sheet guide. */
function buildMetaGuideFromCatalog(
  catalog: TableCatalog,
  options: { stripDataRows?: boolean } = {},
): UdbV3ChatSheetGuide {
  const sheets = getSortedSheets(catalog).map(({ sheetKey, sheet }) => {
    const content: unknown[] = Array.isArray(sheet.content) ? sheet.content : [];
    const headers = (Array.isArray(content[0]) ? (content[0] as unknown[]) : ['row_id']).slice();
    const seedRows = options.stripDataRows
      ? undefined
      : (content.slice(1) as Array<Array<string | number | null>>).map(row => (Array.isArray(row) ? [...row] : []));
    return {
      sheetKey,
      uid: String((sheet as { uid?: unknown }).uid || sheetKey),
      name: String(sheet.name || sheetKey),
      orderNo: sheet.orderNo,
      headers: headers as Array<string | number | null>,
      ...(seedRows && seedRows.length > 0 ? { seedRows } : {}),
      ddl: sheet.sourceData?.ddl,
      sourceData: sheet.sourceData ? cloneJsonValue(sheet.sourceData) : undefined,
      updateConfig: sheet.updateConfig ? cloneJsonValue(sheet.updateConfig) : undefined,
      exportConfig: sheet.exportConfig ? cloneJsonValue(sheet.exportConfig) : undefined,
    };
  });
  return {
    version: 1,
    updatedAt: Date.now(),
    mate: catalog.mate ? cloneJsonValue(catalog.mate) : undefined,
    sheets,
  };
}

/** Reconstructs a legacy catalog-shaped guide from a v3 meta guide. */
function buildCatalogGuideDataFromMetaGuide(guide: UdbV3ChatSheetGuide | null): TableCatalog | undefined {
  if (!guide || !Array.isArray(guide.sheets) || guide.sheets.length === 0) return undefined;
  const out: Record<string, unknown> = {
    mate: guide.mate ?? { type: 'chatSheets', version: 1 },
  };
  for (const entry of guide.sheets) {
    const headers = Array.isArray(entry.headers) && entry.headers.length > 0 ? [...entry.headers] : ['row_id'];
    const seedRows = Array.isArray(entry.seedRows)
      ? entry.seedRows.map((row: readonly (string | number | null)[]): Array<string | number | null> => [...row])
      : [];
    out[entry.sheetKey] = {
      uid: entry.uid || entry.sheetKey,
      name: entry.name || entry.sheetKey,
      orderNo: entry.orderNo ?? 0,
      content: [headers, ...seedRows],
      sourceData: {
        note: '',
        initNode: '',
        deleteNode: '',
        updateNode: '',
        insertNode: '',
        ...(entry.sourceData ? cloneJsonValue(entry.sourceData) : {}),
      },
      updateConfig: {
        uiSentinel: -1,
        contextDepth: -1,
        updateFrequency: -1,
        batchSize: -1,
        skipFloors: -1,
        ...(entry.updateConfig ? cloneJsonValue(entry.updateConfig) : {}),
      },
      exportConfig: entry.exportConfig ? cloneJsonValue(entry.exportConfig) : {},
    };
  }
  return out as TableCatalog;
}

function blankCatalogFromTemplate(template: TableCatalog): TableCatalog {
  const cloned = cloneJsonValue(template);
  for (const { sheet } of getSortedSheets(cloned)) {
    if (Array.isArray(sheet.content) && sheet.content.length > 1) {
      sheet.content = [sheet.content[0] as Array<string | number | null>];
    }
  }
  return cloned;
}

function ensureUniqueCheckpointPresetName(baseName: string, existingNames: readonly string[]): string {
  const used = new Set(existingNames);
  if (!used.has(baseName)) return baseName;
  let i = 2;
  while (used.has(`${baseName} (恢复${i})`)) i += 1;
  return `${baseName} (恢复${i})`;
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
      const nestedRetain = (key: string): unknown => {
        const nested = sections[key];
        return isRecordValue(nested) ? nested['retainRecentLayers'] : undefined;
      };
      const retainSource =
        record.retainRecentLayers !== undefined
          ? record.retainRecentLayers
          : (sections.retainRecentLayers
            ?? nestedRetain('storageSettings')
            ?? nestedRetain('dataSettings')
            ?? nestedRetain('tableSettings')
            ?? 100);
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
      // Complete export: catalog + resolved template + sheet guide +
      // per-scope locks + metadata. (Catalog-only exports silently lost
      // the chat template scope and guide on restore.)
      const built = buildTableCheckpoint();
      if (!built) {
        toast.warning('当前聊天没有可导出的表格数据。');
        return;
      }
      const settings = bridge.runtime.services.settings;
      const profile = settings.getActiveProfile();
      const isolationKey = settings.getActiveIsolationCode();
      const chatId = String(bridge.runtime.services.host.getChatId() ?? '');
      const scopeKey = getLockScopeKey(chatId, isolationKey);
      const scopedSpecial = profile.specialIndexLocks[scopeKey];
      const specialIndexLocks: Record<string, boolean> = {};
      if (scopedSpecial && typeof scopedSpecial === 'object' && !Array.isArray(scopedSpecial)) {
        for (const [sheetKey, value] of Object.entries(scopedSpecial as Record<string, unknown>)) {
          if (typeof value === 'boolean') specialIndexLocks[sheetKey] = value;
        }
      }
      for (const { sheetKey } of getSortedSheets(built.catalog)) {
        const flat = profile.specialIndexLocks[sheetKey];
        if (typeof flat === 'boolean' && !(sheetKey in specialIndexLocks)) {
          specialIndexLocks[sheetKey] = flat;
        }
      }
      const catalogKeySet = new Set(getSortedSheets(built.catalog).map(entry => entry.sheetKey));
      const coversCatalog = (candidate: TableCatalog | undefined): boolean =>
        !!candidate && [...catalogKeySet].every(key => key in candidate);
      const parsedTemplateData = parseTemplateCatalogJsonLocal(built.templateSnapshot.templateJson) ?? undefined;
      // Only embed catalog-shaped template/guide data when it covers the
      // exported sheets; parsers (ours and legacy tools) reject a template
      // snapshot that does not describe the exported tables.
      const templateData = coversCatalog(parsedTemplateData) ? parsedTemplateData : undefined;
      const guideData = buildCatalogGuideDataFromMetaGuide(built.guideSnapshot.guide)
        ?? (templateData ? blankCatalogFromTemplate(templateData) : undefined);
      const checkpoint: TableCheckpointFileV1_ACU = {
        format: 'udb_v3_checkpoint',
        version: 1,
        exportedAt: built.exportedAt,
        isolationKey,
        chatId,
        source: { storageMode: 'sqlite' },
        catalog: built.catalog,
        templateSnapshot: {
          presetName: built.templateSnapshot.presetName,
          chatOverridePresetName: built.templateSnapshot.chatOverridePresetName,
          templateJson: built.templateSnapshot.templateJson,
          ...(templateData ? { data: templateData } : {}),
        },
        guideSnapshot: {
          guide: built.guideSnapshot.guide,
          ...(guideData ? { data: guideData } : {}),
        },
        locks: {
          tableUpdateLocks: cloneJsonValue(profile.tableUpdateLocks[scopeKey] ?? {}) as Record<string, unknown>,
          specialIndexLocks,
        },
        metadata: {
          chatId,
          isolationKey,
          sheetKeys: getSortedSheets(built.catalog).map(entry => entry.sheetKey),
        },
      };
      const chatName = String(chatId || 'current_chat').replace(/[\\/:*?"<>|]+/g, '_');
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

  function readSessionWarnings(): string[] {
    const bridge = getUiBridge();
    if (!bridge) return [];
    try {
      return [...(bridge.runtime.services.table.getSessionState().warnings ?? [])];
    } catch {
      return [];
    }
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
      const warnings = readSessionWarnings();
      const blocking = findBlockingTemplateRecoveryWarning_ACU(warnings);
      const corruptCount = warnings.filter(warning => /corrupt/i.test(warning)).length;
      let status = 'ok';
      let diagMessage = `udb_v3 隔离域正常（${sheetCount} 张表）。`;
      if (blocking || corruptCount > 0) {
        status = blocking ? 'needs_recovery' : 'corrupt_frames';
        diagMessage = `udb_v3 隔离域检测到 ${warnings.length} 条恢复警告（损坏帧 ${corruptCount} 条）：${maskSensitiveLogText(warnings.join('；'))} 请在下方生成恢复计划并提交 Checkpoint 收敛重建（如有需要先导出 Checkpoint 备份）。`;
      }
      v2IsolationDiagnostics.value = [{
        isolationKey,
        status,
        summary: diagMessage,
        message: diagMessage,
        isCurrentIsolation: true,
        sheetCount,
      }];
      if (status === 'ok') {
        toast.info('已完成 udb_v3 隔离域只读诊断。');
      } else {
        toast.warning(diagMessage, { muteable: false, durationMs: 6000 });
      }
    } finally {
      busyAction.value = '';
    }
  }

  async function prepareV2Recovery(): Promise<void> {
    busyAction.value = 'prepare-v2-recovery';
    try {
      const warnings = readSessionWarnings();
      if (warnings.length === 0) {
        v2RecoverySummary.value = {
          needed: false,
          status: 'clean',
          message: '当前处于 udb_v3 存储格式，未检测到需要收敛的遗留 V2 冲突。',
        };
        toast.info(v2RecoverySummary.value.message);
        return;
      }
      const corruptCount = warnings.filter(warning => /corrupt/i.test(warning)).length;
      v2RecoverySummary.value = {
        needed: true,
        status: 'v3_corrupt_frames',
        message: `检测到 ${warnings.length} 条 udb_v3 帧恢复警告（损坏帧 ${corruptCount} 条）。提交后将以当前有效目录重建为单一快照帧并清理损坏帧；建议先导出 Checkpoint 备份。`,
      };
      toast.warning(v2RecoverySummary.value.message, { muteable: false, durationMs: 6000 });
    } finally {
      busyAction.value = '';
    }
  }

  function exportV2RecoveryBackups(): void {
    const built = buildTableCheckpoint();
    if (!built) {
      toast.warning('当前隔离标识没有可导出的恢复备份。');
      return;
    }
    downloadJsonToHost_ACU(
      `TavernDB_recovery_backups_${formatCheckpointExportTimestamp()}.json`,
      { version: 1, isolationKey: built.isolationKey, checkpoint: built },
    );
    toast.success('已导出当前有效目录的 Checkpoint 备份。');
  }

  async function commitV2Recovery(_confirmOrphanDataReplace: boolean): Promise<void> {
    if (v2RecoverySummary.value?.status !== 'v3_corrupt_frames' && readSessionWarnings().length === 0) {
      v2RecoverySummary.value = null;
      toast.info('当前无需执行遗留 V2 恢复。');
      return;
    }
    busyAction.value = 'commit-v2-recovery';
    try {
      const built = buildTableCheckpoint();
      if (!built) {
        throw new Error('当前聊天没有可用于收敛重建的表格数据。');
      }
      // Convergence: purge every floor frame for this slot and rewrite the
      // currently-valid catalog as one fresh snapshot at the latest AI
      // floor, preserving template override, guide and locks. Corrupt
      // frames no longer participate in replay afterwards.
      await restoreTableCheckpointFile(built);
      const remaining = readSessionWarnings();
      v2RecoverySummary.value = null;
      refresh();
      if (remaining.length > 0) {
        toast.warning(
          `Checkpoint 收敛重建已完成，但仍检测到 ${remaining.length} 条恢复警告，请重新诊断。`,
          { muteable: false, durationMs: 6000 },
        );
      } else {
        toast.success('已完成 Checkpoint 收敛重建，当前会话警告已清除。', { muteable: false });
      }
    } catch (error) {
      logger.error('[UDB-V3] commitV2Recovery failed', error);
      toast.error(`恢复收敛失败：${maskSensitiveLogText(error instanceof Error ? error.message : '未知错误')}`);
    } finally {
      busyAction.value = '';
    }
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
      // Shared normalization handles v3 full checkpoints, legacy
      // `acu-table-checkpoint` files (tableSnapshot/templateSnapshot/
      // guideSnapshot.data) and bare catalogs. It throws descriptive
      // errors for anything else and rejects dangerous keys.
      const normalized: TableCheckpointFile = parseTableCheckpointFile(record);
      const rawTemplate = isRecordValue(record['templateSnapshot']) ? record['templateSnapshot'] : undefined;
      const rawGuide = isRecordValue(record['guideSnapshot']) ? record['guideSnapshot'] : undefined;
      const isLegacyFormat = record['format'] === 'acu-table-checkpoint';
      const legacyPresetName = typeof rawTemplate?.['presetName'] === 'string'
        ? rawTemplate['presetName'].trim()
        : '';
      // Legacy files store the CHAT scope preset in templateSnapshot.
      // presetName; v3 files store the global preset there plus a separate
      // chatOverridePresetName. Normalize legacy into the override slot.
      const chatOverridePresetName = normalized.templateSnapshot.chatOverridePresetName
        ?? (isLegacyFormat && legacyPresetName ? legacyPresetName : null);
      const templateData = catalogFromUnknownRecord(rawTemplate?.['data'])
        ?? (normalized.templateSnapshot.templateJson
          ? parseTemplateCatalogJsonLocal(normalized.templateSnapshot.templateJson) ?? undefined
          : undefined);
      const guideData = catalogFromUnknownRecord(rawGuide?.['data']);
      const rawLocks = isRecordValue(record['locks']) ? record['locks'] : undefined;
      const locksTable = isRecordValue(rawLocks?.['tableUpdateLocks']) ? rawLocks['tableUpdateLocks'] : undefined;
      const locksSpecialRaw = isRecordValue(rawLocks?.['specialIndexLocks']) ? rawLocks['specialIndexLocks'] : undefined;
      const specialIndexLocks: Record<string, boolean> = {};
      if (locksSpecialRaw) {
        for (const [sheetKey, value] of Object.entries(locksSpecialRaw)) {
          if (typeof value === 'boolean') specialIndexLocks[sheetKey] = value;
        }
      }
      const rawMetadata = isRecordValue(record['metadata']) ? record['metadata'] : undefined;
      const sheetKeys = getSortedSheets(normalized.catalog).map(entry => entry.sheetKey);
      return {
        format: 'udb_v3_checkpoint',
        version: 1,
        exportedAt: normalized.exportedAt,
        isolationKey: normalized.isolationKey,
        chatId: normalized.chatId,
        source: { storageMode: 'sqlite' },
        catalog: normalized.catalog,
        templateSnapshot: {
          presetName: normalized.templateSnapshot.presetName,
          chatOverridePresetName,
          templateJson: normalized.templateSnapshot.templateJson,
          ...(templateData ? { data: templateData } : {}),
        },
        guideSnapshot: {
          guide: normalized.guideSnapshot.guide,
          ...(guideData ? { data: guideData } : {}),
        },
        ...(locksTable || Object.keys(specialIndexLocks).length > 0
          ? {
              locks: {
                tableUpdateLocks: (locksTable ?? {}) as Record<string, unknown>,
                specialIndexLocks,
              },
            }
          : {}),
        metadata: {
          chatId: typeof rawMetadata?.['chatId'] === 'string' ? rawMetadata['chatId'] : normalized.chatId,
          isolationKey: typeof rawMetadata?.['isolationKey'] === 'string'
            ? rawMetadata['isolationKey']
            : normalized.isolationKey,
          sheetKeys,
        },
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
      const settings = bridge.runtime.services.settings;
      const host = bridge.runtime.services.host;
      const activeCode = settings.getActiveIsolationCode();
      const chatId = String(host.getChatId() ?? '');
      const scopeKey = getLockScopeKey(chatId, activeCode);
      const repaired = repairCatalogIntegrity(checkpoint.catalog);
      const catalogKeys = new Set(getSortedSheets(repaired.catalog).map(entry => entry.sheetKey));

      // Clamp the "covered up to floor" declaration to floors that actually
      // exist, and write the CLAMPED value back so stored state and the
      // write position agree.
      const aiCount = getAiMessageCount();
      const requestedFloor = options.restoredUpToAiFloor !== undefined
        ? Math.floor(options.restoredUpToAiFloor)
        : undefined;
      const effectiveFloor = requestedFloor !== undefined && requestedFloor > 0
        ? (aiCount > 0 ? Math.min(requestedFloor, aiCount) : requestedFloor)
        : undefined;
      const floorClamped = effectiveFloor !== undefined
        && requestedFloor !== undefined
        && effectiveFloor !== requestedFloor;
      const targetMessageIndex = effectiveFloor !== undefined
        ? resolveMessageIndexForAiFloor(effectiveFloor)
        : undefined;

      // Snapshot pre-restore settings state so the post-steps below can be
      // rolled back if they fail (the facade itself rolls back the catalog).
      const profileBefore = settings.getActiveProfile();
      const overridesBefore = isRecordValue(profileBefore.sections.chatTemplateOverrides)
        ? { ...(profileBefore.sections.chatTemplateOverrides as Record<string, unknown>) }
        : {};
      const hadOverrideBefore = Object.prototype.hasOwnProperty.call(overridesBefore, chatId);
      const previousOverrideValue = overridesBefore[chatId];
      const previousScopedLocks = cloneJsonValue(profileBefore.tableUpdateLocks[scopeKey] ?? {}) as Record<string, unknown>;
      const previousScopedSpecialRaw = profileBefore.specialIndexLocks[scopeKey];
      const previousScopedSpecial: Record<string, boolean> = {};
      if (previousScopedSpecialRaw && typeof previousScopedSpecialRaw === 'object' && !Array.isArray(previousScopedSpecialRaw)) {
        for (const [sheetKey, value] of Object.entries(previousScopedSpecialRaw as Record<string, unknown>)) {
          if (typeof value === 'boolean') previousScopedSpecial[sheetKey] = value;
        }
      }
      const previousFlatSpecial: Record<string, boolean> = {};
      for (const sheetKey of catalogKeys) {
        const flat = profileBefore.specialIndexLocks[sheetKey];
        if (typeof flat === 'boolean') previousFlatSpecial[sheetKey] = flat;
      }

      // Resolve the template that this restore switches the chat to. When
      // the checkpoint carries a template catalog that is not already the
      // active global template, register it in the preset library (under a
      // fresh unique name — never overwriting an existing global preset)
      // and make it the chat override. This happens BEFORE the purge, so a
      // failure here aborts with the current chat untouched.
      const templateCatalog = checkpoint.templateSnapshot?.data
        ?? (checkpoint.templateSnapshot?.templateJson
          ? parseTemplateCatalogJsonLocal(checkpoint.templateSnapshot.templateJson) ?? undefined
          : undefined);
      let intendedOverride: string | null = checkpoint.templateSnapshot?.chatOverridePresetName ?? null;
      if (templateCatalog) {
        const snapshot = settings.getSnapshot();
        const libraryHas = (name: string): boolean => !!snapshot.templatePresets[name]?.templateJson;
        const activeGlobalCatalog = parseTemplateCatalogJsonLocal(settings.getActiveTemplateJson());
        const sameAsGlobal = (() => {
          if (!activeGlobalCatalog) return false;
          const a = getSortedSheets(templateCatalog).map(e => e.sheetKey).sort();
          const b = getSortedSheets(activeGlobalCatalog).map(e => e.sheetKey).sort();
          if (a.length !== b.length || a.some((key, i) => key !== b[i])) return false;
          return a.every(key => {
            const tHead = (templateCatalog[key] as { content?: unknown[] })?.content?.[0];
            const gHead = (activeGlobalCatalog[key] as { content?: unknown[] })?.content?.[0];
            return JSON.stringify(Array.isArray(tHead) ? tHead.map(c => String(c ?? '').toLowerCase()) : [])
              === JSON.stringify(Array.isArray(gHead) ? gHead.map(c => String(c ?? '').toLowerCase()) : []);
          });
        })();
        // An override name that exists in this profile's library is kept
        // as-is (same-profile roundtrip). A new preset is only minted when
        // the name is unknown here (cross-profile legacy restore) or when
        // the checkpoint template is a custom one with no override name.
        const overrideUsable = intendedOverride !== null && libraryHas(intendedOverride);
        if (!overrideUsable || (intendedOverride === null && !sameAsGlobal)) {
          const baseName = intendedOverride || checkpoint.templateSnapshot?.presetName?.trim() || '恢复的模板';
          const uniqueName = ensureUniqueCheckpointPresetName(
            baseName,
            settings.listTemplatePresets().map(preset => preset.name),
          );
          const upsert = await settings.upsertTemplatePreset({
            name: uniqueName,
            templateJson: JSON.stringify(templateCatalog),
            updatedAt: Date.now(),
          });
          if (!upsert.ok) {
            throw new Error(upsert.error || '恢复目标模板注册到预设库失败，已取消恢复。');
          }
          intendedOverride = uniqueName;
        }
      }

      // Guide for the facade restore: explicit v3 guide first, then the
      // legacy catalog-shaped guide converted to v3 meta form, then a
      // blank guide built from the checkpoint template (or catalog).
      const guideForRestore: UdbV3ChatSheetGuide | null = checkpoint.guideSnapshot?.guide
        ?? (checkpoint.guideSnapshot?.data
          ? buildMetaGuideFromCatalog(checkpoint.guideSnapshot.data)
          : null)
        ?? (templateCatalog ? buildMetaGuideFromCatalog(templateCatalog) : null)
        ?? buildMetaGuideFromCatalog(repaired.catalog, { stripDataRows: true });

      if (rejectStaleActionScope(scope)) return;

      const effectiveCheckpoint: TableCheckpointFile = {
        format: 'udb_v3_checkpoint',
        version: 1,
        exportedAt: checkpoint.exportedAt,
        isolationKey: checkpoint.isolationKey,
        chatId,
        source: { storageMode: 'sqlite' },
        catalog: repaired.catalog,
        templateSnapshot: {
          presetName: checkpoint.templateSnapshot?.presetName ?? '',
          chatOverridePresetName: intendedOverride,
          templateJson: checkpoint.templateSnapshot?.templateJson ?? '',
        },
        guideSnapshot: { guide: guideForRestore },
      };
      const facadeResult = await restoreTableCheckpointFile(effectiveCheckpoint, {
        ...(targetMessageIndex !== undefined ? { messageIndex: targetMessageIndex } : {}),
        ...(effectiveFloor !== undefined ? { restoredUpToAiFloor: effectiveFloor } : {}),
      });

      if (rejectStaleActionScope(scope)) return;

      // Post-steps the facade does not own: truthful chat override (clear
      // it when the checkpoint followed the global template — the facade
      // preserves the previous override as a fallback), checkpoint locks
      // for this scope, and the clamped restored floor. One checked write.
      const writeResult = await settings.withWrite(draft => {
        const profile = draft.profiles[activeCode];
        if (!profile) return;
        if (chatId) {
          const current = profile.sections.chatTemplateOverrides;
          const map = isRecordValue(current) ? { ...current } : {};
          if (intendedOverride !== null) map[chatId] = intendedOverride;
          else delete map[chatId];
          profile.sections.chatTemplateOverrides = map;
        }
        if (checkpoint.locks) {
          const nextLocks: Record<string, unknown> = {};
          for (const [sheetKey, bucket] of Object.entries(checkpoint.locks.tableUpdateLocks || {})) {
            if (catalogKeys.has(sheetKey)) nextLocks[sheetKey] = cloneJsonValue(bucket);
          }
          profile.tableUpdateLocks[scopeKey] = nextLocks as typeof profile.tableUpdateLocks[string];
          const scopedSpecial: Record<string, boolean> = {};
          for (const [sheetKey, flag] of Object.entries(checkpoint.locks.specialIndexLocks || {})) {
            if (catalogKeys.has(sheetKey) && typeof flag === 'boolean') scopedSpecial[sheetKey] = flag;
          }
          profile.specialIndexLocks[scopeKey] = scopedSpecial;
          for (const sheetKey of catalogKeys) {
            if (sheetKey in scopedSpecial) profile.specialIndexLocks[sheetKey] = scopedSpecial[sheetKey] as boolean;
            else delete profile.specialIndexLocks[sheetKey];
          }
        }
        if (effectiveFloor !== undefined) {
          const current = profile.sections.dataManagement;
          const obj = isRecordValue(current) ? { ...current } : {};
          obj.restoredUpToAiFloor = effectiveFloor;
          profile.sections.dataManagement = obj;
        }
      });
      if (!writeResult.ok) {
        // Best-effort rollback of the post-step settings to pre-restore state.
        await settings.withWrite(draft => {
          const profile = draft.profiles[activeCode];
          if (!profile || !chatId) return;
          const map = { ...overridesBefore };
          if (hadOverrideBefore) map[chatId] = previousOverrideValue;
          else delete map[chatId];
          profile.sections.chatTemplateOverrides = map;
          profile.tableUpdateLocks[scopeKey] = cloneJsonValue(previousScopedLocks) as typeof profile.tableUpdateLocks[string];
          profile.specialIndexLocks[scopeKey] = { ...previousScopedSpecial };
          for (const sheetKey of catalogKeys) {
            if (sheetKey in previousFlatSpecial) profile.specialIndexLocks[sheetKey] = previousFlatSpecial[sheetKey] as boolean;
            else delete profile.specialIndexLocks[sheetKey];
          }
        }).catch((): void => undefined);
        throw new Error(writeResult.error || '恢复后的模板作用域/锁设置保存失败。');
      }

      // Sync restored catalog back to target worldbook.
      const restoredCatalog = bridge.runtime.services.table.getCatalog() ?? repaired.catalog;
      if (host.isWorldbookAvailable()) {
        try {
          const sections = settings.getActiveProfile().sections;
          const wbRecord = isRecordValue(sections['worldbookConfig']) ? sections['worldbookConfig'] : undefined;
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

      refresh();
      const floorNote = floorClamped
        ? `（声明覆盖楼层已按实际 ${aiCount} 个 AI 楼层夹紧为 ${effectiveFloor}）`
        : '';
      toast.success(`Checkpoint 已恢复到当前聊天（${facadeResult.restoredSheets} 张表）。${floorNote}`, { muteable: false });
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
      const scopeKey = getLockScopeKey(chatId, activeCode);
      const catalogSheetKeys = (() => {
        const catalog = bridge.runtime.services.table.getCatalog();
        return catalog ? new Set(getSortedSheets(catalog).map(entry => entry.sheetKey)) : new Set<string>();
      })();

      // Pre-write snapshot for rollback if applying the default template
      // fails after settings were already changed.
      const profileBefore = settings.getActiveProfile();
      const previousActiveTemplate = profileBefore.activeTemplatePresetName;
      const hadCharCardPrompt = Object.prototype.hasOwnProperty.call(profileBefore.sections, 'charCardPrompt');
      const previousCharCardPrompt = profileBefore.sections.charCardPrompt;
      const previousScopedLocks = cloneJsonValue(profileBefore.tableUpdateLocks[scopeKey] ?? {}) as Record<string, unknown>;
      const previousScopedSpecialRaw = profileBefore.specialIndexLocks[scopeKey];
      const previousScopedSpecial: Record<string, boolean> = {};
      if (previousScopedSpecialRaw && typeof previousScopedSpecialRaw === 'object' && !Array.isArray(previousScopedSpecialRaw)) {
        for (const [sheetKey, value] of Object.entries(previousScopedSpecialRaw as Record<string, unknown>)) {
          if (typeof value === 'boolean') previousScopedSpecial[sheetKey] = value;
        }
      }
      const previousFlatSpecial: Record<string, boolean> = {};
      for (const sheetKey of catalogSheetKeys) {
        const flat = profileBefore.specialIndexLocks[sheetKey];
        if (typeof flat === 'boolean') previousFlatSpecial[sheetKey] = flat;
      }
      const previousOverrides = isRecordValue(profileBefore.sections.chatTemplateOverrides)
        ? { ...(profileBefore.sections.chatTemplateOverrides as Record<string, unknown>) }
        : null;

      const rollbackSettings = async (): Promise<void> => {
        await settings.withWrite(draft => {
          const profile = draft.profiles[activeCode];
          if (!profile) return;
          profile.activeTemplatePresetName = previousActiveTemplate;
          if (hadCharCardPrompt) profile.sections.charCardPrompt = cloneJsonValue(previousCharCardPrompt);
          else delete profile.sections.charCardPrompt;
          profile.tableUpdateLocks[scopeKey] = cloneJsonValue(previousScopedLocks) as typeof profile.tableUpdateLocks[string];
          profile.specialIndexLocks[scopeKey] = { ...previousScopedSpecial };
          for (const sheetKey of catalogSheetKeys) {
            if (sheetKey in previousFlatSpecial) profile.specialIndexLocks[sheetKey] = previousFlatSpecial[sheetKey] as boolean;
            else delete profile.specialIndexLocks[sheetKey];
          }
          if (previousOverrides && chatId) {
            profile.sections.chatTemplateOverrides = { ...previousOverrides };
          }
        }).catch((): void => undefined);
      };

      const result = await settings.withWrite(draft => {
        const profile = draft.profiles[activeCode];
        if (!profile) return;
        if (cleanup.clearTableLocks) {
          // Only THIS chat+isolation scope: other chats' locks in the same
          // profile must survive a per-chat reset.
          delete profile.tableUpdateLocks[scopeKey];
          delete profile.specialIndexLocks[scopeKey];
          for (const sheetKey of catalogSheetKeys) {
            delete profile.specialIndexLocks[sheetKey];
          }
        }
        if ((cleanup.clearTemplateSnapshots || cleanup.restoreTemplateAndPrompts) && chatId) {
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

      // Actually APPLY the (now default) template to the current chat so
      // the runtime catalog + guide reflect it, instead of only flipping
      // settings fields. Skipped silently when the chat has no message /
      // SQL yet (nothing to commit into); a failed apply rolls settings back.
      if (cleanup.restoreTemplateAndPrompts || cleanup.clearTemplateSnapshots) {
        if (rejectStaleActionScope(scope)) return;
        const tableDomain = bridge.runtime.services.table as unknown as {
          isSqlReadReady?: () => boolean;
          applyTemplateCatalog?: (
            templateCatalog: TableCatalog,
            options?: { preserveExistingRows?: boolean },
          ) => Promise<{ ok: boolean }>;
        };
        const defaultCatalog = parseTemplateCatalogJsonLocal(settings.getActiveTemplateJson());
        if (
          defaultCatalog
          && typeof tableDomain.applyTemplateCatalog === 'function'
          && typeof tableDomain.isSqlReadReady === 'function'
          && tableDomain.isSqlReadReady()
          && bridge.runtime.services.host.getChatLength() > 0
        ) {
          let applyError = '';
          try {
            const applied = await tableDomain.applyTemplateCatalog(defaultCatalog, { preserveExistingRows: true });
            if (!applied.ok) applyError = '默认模板应用到当前聊天失败。';
          } catch (error) {
            applyError = error instanceof Error ? error.message : '默认模板应用失败。';
          }
          if (applyError) {
            await rollbackSettings();
            throw new Error(`${applyError}已回滚恢复默认设置更改。`);
          }
        }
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
      const rangeWrite = await settings.withWrite(draft => {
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
      // Never run the irreversible delete when persisting the range failed:
      // the next open would silently fall back to a different range.
      if (!rangeWrite.ok) {
        throw new Error(rangeWrite.error || '删除范围保存失败，已取消删除操作。');
      }
      if (rejectStaleActionScope(frozen.scope)) return;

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

  async function setRetainRecentLayers(value: number | string): Promise<boolean> {
    const normalized = normalizeRetainRecentLayers(value);
    const previous = retainRecentLayers.value;
    retainRecentLayers.value = normalized;
    const bridge = getUiBridge();
    if (!bridge) {
      retainRecentLayers.value = previous;
      return false;
    }
    const settings = bridge.runtime.services.settings;
    const activeCode = settings.getActiveIsolationCode();
    // Write every container any reader consults: the canonical top-level
    // `sections.retainRecentLayers`, `sections.dataManagement.*`, and the
    // legacy nested containers the host-event prune path still reads.
    const writeResult = await settings.withWrite(draft => {
      const profile = draft.profiles[activeCode];
      if (!profile) return;
      const mergeInto = (key: string): void => {
        const current = profile.sections[key];
        const obj = isRecordValue(current) ? { ...current } : {};
        obj.retainRecentLayers = normalized;
        profile.sections[key] = obj;
      };
      mergeInto('dataManagement');
      mergeInto('storageSettings');
      mergeInto('dataSettings');
      mergeInto('tableSettings');
      profile.sections.retainRecentLayers = normalized;
    });
    if (!writeResult.ok) {
      retainRecentLayers.value = previous;
      toast.error(`保留数据层数保存失败：${writeResult.error || '设置写入失败。'}`);
      return false;
    }
    message.value = null;
    return true;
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
