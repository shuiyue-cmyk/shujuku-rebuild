/**
 * useDataManagement — Data management page backed strictly by vnext
 * `ITableDomain`, `ISettingsDomain`, and `UnifiedChatPersistence`.
 */
import { computed, reactive, ref } from 'vue';
import { isAiFloor } from '../../core/ai-floor';
import { getSortedSheets, type TableCatalog } from '../../core/table-model';
import { isReservedIsolationCode, normalizeIsolationCode } from '../../domain/settings/defaults';
import {
  exportCombinedSettingsBundle,
  importCombinedSettingsBundle,
  parseLegacyCombinedSettingsBundle,
} from '../../domain/settings/template-preset-manager';
import { repairCatalogIntegrity } from '../../domain/table/summary-timeline';
import type { DeleteFloorRangeResult, PurgeChatDataResult } from '../../domain/table/table-domain';
import { getLockScopeKey } from '../../domain/table/table-lock-manager';
import {
  UDB_V3_CHAT_META_FIELD,
  UDB_V3_LEGACY_TOMBSTONE_FIELD,
  UDB_V3_MESSAGE_FIELD,
  decodeCatalogCompact,
  type UdbV3ChatSheetGuide,
  type UdbV3SlotFrame,
} from '../../infra/persistence';
import { UdbChatMetaStore } from '../../infra/persistence/chat-meta-store';
import { maskSensitiveLogText } from '../../ui-bridge/log-buffer';
import { getUiBridge, getUiLogger } from '../../ui-bridge/runtime-context';
import {
  buildTableCheckpoint,
  parseTableCheckpointFile,
  restoreTableCheckpointFile,
  signTableCheckpointFile,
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
  integrity?: {
    algorithm: 'fnv1a';
    payloadHash: string;
  };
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

/**
 * Legacy per-message table fields (master
 * `MESSAGE_TABLE_FIELDS_ACU` in chat-message-data-repo.ts). A full purge
 * must clear these on every message, not just the current isolation
 * slot's v3 frames, or pre-v3 data resurrects on reload (P0-15).
 */
const LEGACY_MESSAGE_TABLE_FIELDS_ACU: readonly string[] = [
  'TavernDB_ACU_IsolatedData',
  'TavernDB_ACU_IndependentData',
  'TavernDB_ACU_Data',
  'TavernDB_ACU_SummaryData',
  'TavernDB_ACU_Identity',
  'TavernDB_ACU_ModifiedKeys',
  'TavernDB_ACU_UpdateGroupKeys',
  'TavernDB_ACU_LocalMessageAnchor',
];

/** Legacy scope/guide containers mirrored on chat[0] and in chatMetadata. */
const LEGACY_SCOPE_CONTAINER_FIELDS_ACU: readonly string[] = [
  'TavernDB_ACU_ScopedConfig',
  'TavernDB_ACU_InternalSheetGuide',
  'TavernDB_ACU_TableHeaderGuide',
];

/** Every chat-message field a hard purge clears (v3 + legacy + meta). */
const PURGE_MESSAGE_FIELDS_ACU: readonly string[] = [
  UDB_V3_MESSAGE_FIELD,
  UDB_V3_CHAT_META_FIELD,
  UDB_V3_LEGACY_TOMBSTONE_FIELD,
  ...LEGACY_MESSAGE_TABLE_FIELDS_ACU,
  ...LEGACY_SCOPE_CONTAINER_FIELDS_ACU,
];

interface ChatFieldSnapshotEntry {
  field: string;
  existed: boolean;
  value: unknown;
}

interface ChatMessageFieldSnapshot {
  message: Record<string, unknown>;
  fields: ChatFieldSnapshotEntry[];
}

function cloneUnknownJson(value: unknown): unknown {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value)) as unknown;
  } catch {
    return value;
  }
}

function snapshotChatMessageFields(
  chat: readonly Record<string, unknown>[],
  fields: readonly string[],
): ChatMessageFieldSnapshot[] {
  return chat.map(message => ({
    message,
    fields: fields.map(field => ({
      field,
      existed: Object.prototype.hasOwnProperty.call(message, field),
      value: cloneUnknownJson(message[field]),
    })),
  }));
}

function restoreChatMessageFields(snapshots: readonly ChatMessageFieldSnapshot[]): void {
  for (const snapshot of snapshots) {
    for (const entry of snapshot.fields) {
      if (entry.existed) snapshot.message[entry.field] = cloneUnknownJson(entry.value);
      else delete snapshot.message[entry.field];
    }
  }
}

function snapshotChatMetadataContainers(
  metadata: Record<string, unknown> | null,
): Array<{ field: string; existed: boolean; value: unknown }> {
  if (!metadata) return [];
  const fields: string[] = [];
  for (const field of LEGACY_SCOPE_CONTAINER_FIELDS_ACU) {
    fields.push(field, `${field}__chatId`);
  }
  return fields.map(field => ({
    field,
    existed: Object.prototype.hasOwnProperty.call(metadata, field),
    value: cloneUnknownJson(metadata[field]),
  }));
}

function restoreChatMetadataContainers(
  metadata: Record<string, unknown> | null,
  snapshot: readonly { field: string; existed: boolean; value: unknown }[],
): void {
  if (!metadata) return;
  for (const entry of snapshot) {
    if (entry.existed) metadata[entry.field] = cloneUnknownJson(entry.value);
    else delete metadata[entry.field];
  }
}

function clearKnownFieldsOnMessage(
  message: Record<string, unknown>,
  fields: readonly string[],
): boolean {
  let had = false;
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(message, field)) {
      had = true;
      delete message[field];
    }
  }
  return had;
}

/**
 * Removes the given sheet keys from a parsed legacy container value.
 * Returns the pruned value (possibly the same reference when nothing
 * matched) and whether anything changed.
 */
function pruneSheetKeysFromLegacyValue(
  value: unknown,
  targetSet: ReadonlySet<string>,
  depth: number,
): { value: unknown; changed: boolean } {
  if (depth > 6 || value === null || typeof value !== 'object') {
    return { value, changed: false };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map(item => {
      const pruned = pruneSheetKeysFromLegacyValue(item, targetSet, depth + 1);
      if (pruned.changed) changed = true;
      return pruned.value;
    });
    return changed ? { value: next, changed } : { value, changed: false };
  }
  if (!isRecordValue(value)) return { value, changed: false };
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (targetSet.has(key)) {
      changed = true;
      continue;
    }
    const pruned = pruneSheetKeysFromLegacyValue(entry, targetSet, depth + 1);
    if (pruned.changed) changed = true;
    next[key] = pruned.value;
  }
  return changed ? { value: next, changed } : { value, changed: false };
}

/**
 * Clears legacy table fields for the given sheet selection (or all
 * sheets when `targetSet` is null) from one message. Returns true when
 * the message actually carried (and lost) legacy table data.
 */
function clearLegacyTableDataOnMessage(
  message: Record<string, unknown>,
  targetSet: ReadonlySet<string> | null,
): boolean {
  let touched = false;
  for (const field of LEGACY_MESSAGE_TABLE_FIELDS_ACU) {
    if (field === 'TavernDB_ACU_Identity' && targetSet) continue;
    if (!Object.prototype.hasOwnProperty.call(message, field)) continue;
    if (!targetSet) {
      delete message[field];
      touched = true;
      continue;
    }
    const raw = message[field];
    if (typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw) as unknown;
        const pruned = pruneSheetKeysFromLegacyValue(parsed, targetSet, 0);
        if (pruned.changed) {
          message[field] = JSON.stringify(pruned.value);
          touched = true;
        }
      } catch {
        // Unparseable legacy payload: leave it rather than deleting
        // other sheets' data blindly.
      }
      continue;
    }
    const pruned = pruneSheetKeysFromLegacyValue(raw, targetSet, 0);
    if (pruned.changed) {
      message[field] = pruned.value;
      touched = true;
    }
  }
  return touched;
}

function readChatSlotFrame(message: unknown, isolationKey: string): UdbV3SlotFrame | null {
  if (!isRecordValue(message)) return null;
  const envelope = message[UDB_V3_MESSAGE_FIELD];
  if (!isRecordValue(envelope)) return null;
  const raw = envelope[isolationKey.trim()];
  if (!isRecordValue(raw)) return null;
  if (raw['kind'] === 'snap' || raw['kind'] === 'delta') {
    return raw as unknown as UdbV3SlotFrame;
  }
  return null;
}

/** All isolation keys that carry v3 frames or meta in this chat. */
function collectChatIsolationKeys(chat: readonly Record<string, unknown>[]): string[] {
  const keys = new Set<string>();
  for (const message of chat) {
    const envelope = message[UDB_V3_MESSAGE_FIELD];
    if (isRecordValue(envelope)) {
      for (const key of Object.keys(envelope)) keys.add(key);
    }
  }
  const first = chat[0];
  if (first) {
    const meta = first[UDB_V3_CHAT_META_FIELD];
    if (isRecordValue(meta)) {
      const tags = meta['isolationTags'];
      if (Array.isArray(tags)) {
        for (const tag of tags) {
          if (typeof tag === 'string') keys.add(tag);
        }
      }
      for (const field of ['scopedConfigs', 'sheetGuides'] as const) {
        const record = meta[field];
        if (isRecordValue(record)) {
          for (const key of Object.keys(record)) keys.add(key);
        }
      }
    }
  }
  return [...keys];
}

function chatMessageHasLegacyTableData(message: Record<string, unknown>): boolean {
  return LEGACY_MESSAGE_TABLE_FIELDS_ACU.some(
    field => Object.prototype.hasOwnProperty.call(message, field),
  );
}

function legacyIsolationKeysOnMessage(message: Record<string, unknown>): string[] {
  const keys: string[] = [];
  const identity = message['TavernDB_ACU_Identity'];
  if (typeof identity === 'string') keys.push(identity);
  const isolated = message['TavernDB_ACU_IsolatedData'];
  let parsed: unknown = isolated;
  if (typeof isolated === 'string') {
    try {
      parsed = JSON.parse(isolated) as unknown;
    } catch {
      parsed = null;
    }
  }
  if (isRecordValue(parsed)) keys.push(...Object.keys(parsed));
  return keys;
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
      const signedBase = signTableCheckpointFile({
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
      });
      const checkpoint: TableCheckpointFileV1_ACU = {
        ...signedBase,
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
    // Pre-import snapshot for rollback when the template application
    // step fails after settings were written (master
    // `importCombinedSettingsWithRollback_ACU` semantics).
    const settingsBefore = cloneJsonValue(bridge.runtime.services.settings.getSnapshot());
    const templateJsonBefore = bridge.runtime.services.settings.getActiveTemplateJson();
    const rollbackImportedSettings = async (): Promise<void> => {
      await bridge.runtime.services.settings.withWrite(draft => {
        draft.globalMeta = cloneJsonValue(settingsBefore.globalMeta) as typeof draft.globalMeta;
        draft.profiles = cloneJsonValue(settingsBefore.profiles) as unknown as typeof draft.profiles;
        draft.customTemplates = cloneJsonValue(settingsBefore.customTemplates) as typeof draft.customTemplates;
        draft.templatePresets = cloneJsonValue(settingsBefore.templatePresets) as typeof draft.templatePresets;
      }).catch((): void => undefined);
    };
    try {
      const parsed = JSON.parse(await readFileText(file)) as unknown;
      // Legacy d681465c bundles are validated before any mutation; an
      // invalid one must surface as an error, never as
      // "已导入 0 个 API 预设与 0 个模板预设" success (PR-25).
      const legacyParse = parseLegacyCombinedSettingsBundle(parsed);
      if (legacyParse.detected && legacyParse.error) {
        throw new Error(legacyParse.error);
      }
      const isLegacyBundle = legacyParse.detected && !!legacyParse.plan;
      let summary = { importedPresets: 0, importedTemplates: 0, warnings: [] as string[] };
      const writeResult = await bridge.runtime.services.settings.withWrite(draft => {
        summary = importCombinedSettingsBundle(draft, parsed);
        if (isLegacyBundle) {
          // The legacy plan writes the imported template into the active
          // profile's `customTemplates[code]` slot, but
          // `resolveActiveTemplateJson` consults a non-empty
          // `activeTemplatePresetName` first — clearing it is what makes
          // the imported template actually take effect (master applied
          // the template to the global scope, replacing the old one).
          const activeCode = normalizeIsolationCode(draft.globalMeta.activeIsolationCode);
          const targetCode = isReservedIsolationCode(activeCode) ? '' : activeCode;
          const target = draft.profiles[targetCode];
          if (target) {
            target.activeTemplatePresetName = '';
            // Drop only THIS chat's template override so the imported
            // global template (just applied below) is the one in effect
            // for the current chat; other chats keep their overrides.
            const currentChatId = String(bridge.runtime.services.host.getChatId() ?? '');
            const overrides = target.sections['chatTemplateOverrides'];
            if (currentChatId && isRecordValue(overrides)) {
              const nextOverrides = { ...overrides };
              delete nextOverrides[currentChatId];
              target.sections['chatTemplateOverrides'] = nextOverrides;
            }
          }
        }
      });
      if (!writeResult.ok) {
        throw new Error(writeResult.error || '配置写入失败。');
      }

      const settings = bridge.runtime.services.settings;
      const templateJsonAfter = settings.getActiveTemplateJson();
      const templateChanged = templateJsonAfter !== templateJsonBefore;
      const warnings = [...summary.warnings];
      let applyWarning = '';
      if (templateChanged) {
        // Apply the (new) global template to the current chat when the
        // runtime can take it; on failure roll the settings import back
        // instead of leaving a half-applied import behind.
        const tableDomain = bridge.runtime.services.table as unknown as {
          isSqlReadReady?: () => boolean;
          applyTemplateCatalog?: (
            templateCatalog: TableCatalog,
            options?: { preserveExistingRows?: boolean },
          ) => Promise<{ ok: boolean }>;
        };
        const appliedCatalog = parseTemplateCatalogJsonLocal(templateJsonAfter);
        const canApply = !!appliedCatalog
          && typeof tableDomain.applyTemplateCatalog === 'function'
          && typeof tableDomain.isSqlReadReady === 'function'
          && tableDomain.isSqlReadReady()
          && bridge.runtime.services.host.getChatLength() > 0;
        if (canApply && appliedCatalog) {
          let applyError = '';
          try {
            const applied = await tableDomain.applyTemplateCatalog(appliedCatalog, { preserveExistingRows: true });
            if (!applied.ok) applyError = '导入的模板应用到当前聊天失败。';
          } catch (error) {
            applyError = error instanceof Error ? error.message : '导入的模板应用失败。';
          }
          if (applyError) {
            await rollbackImportedSettings();
            throw new Error(`${applyError}已回滚本次合并配置导入。`);
          }
        } else {
          applyWarning = '全局模板已更新，但当前聊天未就绪（无聊天记录或 SQL 未就绪），未应用到当前聊天；下次加载聊天时会生效。';
        }
      }

      useRouterStore().syncFeatureGatesFromSettings();
      refresh();
      const detail = `已导入 ${summary.importedPresets} 个 API 预设与 ${summary.importedTemplates} 个模板预设。`;
      const issueText = [...warnings, ...(applyWarning ? [applyWarning] : [])].join('；');
      if (summary.importedPresets === 0 && summary.importedTemplates === 0 && issueText) {
        toast.error(`${detail}但未导入任何内容：${maskSensitiveLogText(issueText)}`, { muteable: false });
      } else if (issueText) {
        toast.warning(`${detail}警告：${maskSensitiveLogText(issueText)}`, { muteable: false, durationMs: 6000 });
      } else {
        toast.success(detail, { muteable: false });
      }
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

  interface IsolationFrameInfo {
    frameCount: number;
    latestSnapSheetCount: number;
    hasLegacy: boolean;
  }

  /**
   * Real per-isolation evidence gathered from the chat itself: v3 frame
   * counts and latest-snapshot sheet counts per isolation key, plus
   * whether legacy `TavernDB_ACU_*` data is still present for the key.
   * (Master scanned every V2 isolation domain in the chat; the v3
   * equivalent must not collapse to one synthetic current-slot entry.)
   */
  function collectIsolationFrameInfo(): Map<string, IsolationFrameInfo> {
    const info = new Map<string, IsolationFrameInfo>();
    const ensure = (key: string): IsolationFrameInfo => {
      const existing = info.get(key);
      if (existing) return existing;
      const created: IsolationFrameInfo = { frameCount: 0, latestSnapSheetCount: 0, hasLegacy: false };
      info.set(key, created);
      return created;
    };
    const bridge = getUiBridge();
    if (!bridge) return info;
    let chat: readonly Record<string, unknown>[] = [];
    try {
      chat = bridge.runtime.services.host.getChat() as readonly Record<string, unknown>[];
    } catch {
      return info;
    }
    for (const key of collectChatIsolationKeys(chat)) ensure(key);
    for (const message of chat) {
      const envelope = message[UDB_V3_MESSAGE_FIELD];
      if (isRecordValue(envelope)) {
        for (const [key, raw] of Object.entries(envelope)) {
          const entry = ensure(key);
          entry.frameCount += 1;
          if (isRecordValue(raw) && raw['kind'] === 'snap') {
            try {
              entry.latestSnapSheetCount = getSortedSheets(
                decodeCatalogCompact((raw as unknown as Extract<UdbV3SlotFrame, { kind: 'snap' }>).catalog),
              ).length;
            } catch {
              // Corrupt snapshot: keep the last countable sheet count.
            }
          }
        }
      }
      if (chatMessageHasLegacyTableData(message)) {
        for (const key of legacyIsolationKeysOnMessage(message)) ensure(key).hasLegacy = true;
        // Flat legacy fields without an identity tag belong to the
        // default ('') slot.
        if (legacyIsolationKeysOnMessage(message).length === 0) ensure('').hasLegacy = true;
      }
    }
    return info;
  }

  function computeV2IsolationDiagnostics(): V2IsolationDiagnostic_ACU[] {
    const bridge = getUiBridge();
    if (!bridge) return [];
    const isolationKey = bridge.runtime.services.settings.getActiveIsolationCode();
    const catalog = bridge.runtime.services.table.getCatalog();
    const currentSheetCount = catalog ? getSortedSheets(catalog).length : 0;
    const warnings = readSessionWarnings();
    const blocking = findBlockingTemplateRecoveryWarning_ACU(warnings);
    const corruptCount = warnings.filter(warning => /corrupt/i.test(warning)).length;
    const frameInfo = collectIsolationFrameInfo();
    if (!frameInfo.has(isolationKey)) {
      frameInfo.set(isolationKey, { frameCount: 0, latestSnapSheetCount: currentSheetCount, hasLegacy: false });
    }
    const diagnostics: V2IsolationDiagnostic_ACU[] = [];
    for (const [key, entry] of frameInfo.entries()) {
      const isCurrent = key === isolationKey;
      const sheetCount = isCurrent ? currentSheetCount : entry.latestSnapSheetCount;
      let status = 'ok';
      let diagMessage = '';
      if (isCurrent && (blocking || corruptCount > 0)) {
        status = blocking ? 'needs_recovery' : 'corrupt_frames';
        diagMessage = `udb_v3 隔离域检测到 ${warnings.length} 条恢复警告（损坏帧 ${corruptCount} 条）：${maskSensitiveLogText(warnings.join('；'))} 请在下方生成恢复计划并提交 Checkpoint 收敛重建（如有需要先导出 Checkpoint 备份）。`;
      } else if (entry.hasLegacy && entry.frameCount > 0) {
        status = 'mixed_legacy_v3';
        diagMessage = `隔离域「${key || '默认'}」同时存在 legacy 数据与 ${entry.frameCount} 个 udb_v3 帧（最新快照 ${sheetCount} 张表），可提交收敛重建为单一 v3 快照。`;
      } else if (entry.hasLegacy) {
        status = 'legacy_only';
        diagMessage = `隔离域「${key || '默认'}」仅有 legacy 数据、尚未产生 udb_v3 帧；提交恢复会以当前有效目录收敛为 v3 快照。`;
      } else {
        diagMessage = `udb_v3 隔离域正常（${sheetCount} 张表${entry.frameCount > 0 ? `，${entry.frameCount} 个帧` : ''}）。`;
      }
      diagnostics.push({
        isolationKey: key,
        status,
        summary: diagMessage,
        message: diagMessage,
        isCurrentIsolation: isCurrent,
        sheetCount,
      });
    }
    diagnostics.sort((a, b) => {
      if (a.isCurrentIsolation !== b.isCurrentIsolation) return a.isCurrentIsolation ? -1 : 1;
      return a.isolationKey.localeCompare(b.isolationKey);
    });
    return diagnostics;
  }

  async function scanV2IsolationDiagnostics(): Promise<void> {
    busyAction.value = 'scan-v2-isolation-diagnostics';
    try {
      const bridge = getUiBridge();
      if (!bridge) {
        v2IsolationDiagnostics.value = [];
        return;
      }
      v2IsolationDiagnostics.value = computeV2IsolationDiagnostics();
      const needsAttention = v2IsolationDiagnostics.value.filter(
        diagnostic => diagnostic.isCurrentIsolation && diagnostic.status !== 'ok',
      );
      if (needsAttention.length === 0) {
        toast.info('已完成 udb_v3 隔离域只读诊断。');
      } else {
        const first = needsAttention[0];
        if (first) {
          toast.warning(first.message, { muteable: false, durationMs: 6000 });
        }
      }
    } finally {
      busyAction.value = '';
    }
  }

  async function prepareV2Recovery(): Promise<void> {
    busyAction.value = 'prepare-v2-recovery';
    try {
      const warnings = readSessionWarnings();
      const diagnostics = computeV2IsolationDiagnostics();
      const current = diagnostics.find(diagnostic => diagnostic.isCurrentIsolation);
      const corruptCount = warnings.filter(warning => /corrupt/i.test(warning)).length;
      if (warnings.length === 0 && (!current || current.status === 'ok')) {
        v2RecoverySummary.value = {
          needed: false,
          status: 'clean',
          message: '当前处于 udb_v3 存储格式，未检测到需要收敛的遗留 V2 冲突。',
        };
        toast.info(v2RecoverySummary.value.message);
        return;
      }
      if (warnings.length > 0) {
        v2RecoverySummary.value = {
          needed: true,
          status: 'v3_corrupt_frames',
          message: `检测到 ${warnings.length} 条 udb_v3 帧恢复警告（损坏帧 ${corruptCount} 条）。提交前将先导出原始 frame 备份，提交后以当前有效目录重建为单一快照帧并清理损坏帧。`,
        };
      } else {
        v2RecoverySummary.value = {
          needed: true,
          status: 'legacy_convergence_needed',
          message: `${current?.message ?? '当前隔离域存在需要收敛的遗留数据。'}提交前将先导出原始 frame 备份，提交后以当前有效目录收敛重建为单一 v3 快照。`,
        };
      }
      toast.warning(v2RecoverySummary.value.message, { muteable: false, durationMs: 6000 });
    } finally {
      busyAction.value = '';
    }
  }

  /**
   * Raw (pre-rebuild) backup payload: every v3 frame of the active
   * isolation slot with its message index, the chat-meta anchor, and
   * any legacy table fields still on messages. This is what the
   * recovery confirmation dialog promises ("原始 frame 会保留为隔离
   * 备份") — a checkpoint built from the live catalog is NOT a raw
   * frame backup (PR-26).
   */
  function collectRawV2RecoveryBackup(isolationKey: string): {
    frames: Array<{ messageIndex: number; frame: unknown }>;
    legacyFields: Array<{ messageIndex: number; fields: Record<string, unknown> }>;
    chatMeta: unknown;
    frameCount: number;
  } {
    const bridge = getUiBridge();
    const chat = bridge
      ? (bridge.runtime.services.host.getChat() as readonly Record<string, unknown>[])
      : [];
    const frames: Array<{ messageIndex: number; frame: unknown }> = [];
    const legacyFields: Array<{ messageIndex: number; fields: Record<string, unknown> }> = [];
    chat.forEach((message, messageIndex) => {
      const frame = readChatSlotFrame(message, isolationKey);
      if (frame) frames.push({ messageIndex, frame: cloneUnknownJson(frame) });
      const fields: Record<string, unknown> = {};
      for (const field of PURGE_MESSAGE_FIELDS_ACU) {
        if (field === UDB_V3_MESSAGE_FIELD) continue;
        if (Object.prototype.hasOwnProperty.call(message, field)) {
          fields[field] = cloneUnknownJson(message[field]);
        }
      }
      if (Object.keys(fields).length > 0) legacyFields.push({ messageIndex, fields });
    });
    const first = chat[0];
    const chatMeta = first ? cloneUnknownJson(first[UDB_V3_CHAT_META_FIELD]) : null;
    return { frames, legacyFields, chatMeta, frameCount: frames.length };
  }

  function exportV2RecoveryBackups(): void {
    const bridge = getUiBridge();
    const isolationKey = bridge?.runtime.services.settings.getActiveIsolationCode() ?? '';
    const raw = collectRawV2RecoveryBackup(isolationKey);
    const built = buildTableCheckpoint();
    if (raw.frames.length === 0 && raw.legacyFields.length === 0 && !built) {
      toast.warning('当前隔离标识没有可导出的 V2 恢复原始 frame 备份。');
      return;
    }
    downloadJsonToHost_ACU(
      `TavernDB_recovery_backups_${formatCheckpointExportTimestamp()}.json`,
      {
        version: 1,
        isolationKey,
        rawFrames: raw.frames,
        legacyFields: raw.legacyFields,
        chatMeta: raw.chatMeta,
        ...(built ? { checkpoint: built } : {}),
      },
    );
    toast.success(
      raw.frames.length > 0
        ? `已导出 ${raw.frames.length} 个原始 frame 备份。`
        : '已导出当前有效目录的 Checkpoint 备份。',
    );
  }

  async function commitV2Recovery(_confirmOrphanDataReplace: boolean): Promise<void> {
    const summary = v2RecoverySummary.value;
    if (!summary?.needed && readSessionWarnings().length === 0) {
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
      // Export the raw pre-rebuild backup BEFORE the destructive
      // rebuild, matching the confirmation dialog's promise that the
      // original frames are retained as an isolated backup. If the
      // backup cannot be exported, abort instead of destroying the
      // only copy of the frames.
      const isolationKey = built.isolationKey;
      const raw = collectRawV2RecoveryBackup(isolationKey);
      const backupFileName = `TavernDB_recovery_backups_${formatCheckpointExportTimestamp()}.json`;
      try {
        downloadJsonToHost_ACU(backupFileName, {
          version: 1,
          isolationKey,
          rawFrames: raw.frames,
          legacyFields: raw.legacyFields,
          chatMeta: raw.chatMeta,
          checkpoint: built,
        });
      } catch (backupError) {
        throw new Error(
          `原始 frame 备份导出失败，已取消恢复以免丢失原始数据：${backupError instanceof Error ? backupError.message : '未知错误'}`,
        );
      }
      // Convergence: purge every floor frame for this slot and rewrite the
      // currently-valid catalog as one fresh snapshot at the latest AI
      // floor, preserving template override, guide and locks. Corrupt
      // frames no longer participate in replay afterwards.
      await restoreTableCheckpointFile(built);
      const remaining = readSessionWarnings();
      v2RecoverySummary.value = null;
      refresh();
      const backupNote = raw.frames.length > 0
        ? `原始 frame 已导出备份（${raw.frames.length} 帧，${backupFileName}）。`
        : '恢复前备份已导出。';
      if (remaining.length > 0) {
        toast.warning(
          `Checkpoint 收敛重建已完成，但仍检测到 ${remaining.length} 条恢复警告，请重新诊断。${backupNote}`,
          { muteable: false, durationMs: 6000 },
        );
      } else {
        toast.success(`已完成 Checkpoint 收敛重建，当前会话警告已清除。${backupNote}`, { muteable: false });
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
        const needsMintPreset = intendedOverride !== null ? !libraryHas(intendedOverride) : !sameAsGlobal;
        if (needsMintPreset) {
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
      // PR-24: the per-isolation custom template slot is what
      // `resolveActiveTemplateJson` falls back to after the preset name
      // is cleared, so a reset that leaves it in place silently keeps
      // the old custom template. Snapshot it for rollback and clear it
      // together with the preset name below.
      const snapshotBefore = settings.getSnapshot();
      const hadCustomTemplate = Object.prototype.hasOwnProperty.call(
        snapshotBefore.customTemplates,
        activeCode,
      );
      const previousCustomTemplate = snapshotBefore.customTemplates[activeCode];
      // Chat template archives live in the chat-meta scoped configs;
      // snapshot them so a failed apply can restore them cleanly.
      const chatForMeta = bridge.runtime.services.host.getChat();
      const metaStore = new UdbChatMetaStore();
      const metaBefore = metaStore.readChatMeta(chatForMeta);
      const scopedConfigsBefore = metaBefore
        ? (cloneJsonValue(metaBefore.scopedConfigs) as Record<string, Record<string, unknown>>)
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
          if (hadCustomTemplate && previousCustomTemplate !== undefined) {
            draft.customTemplates[activeCode] = previousCustomTemplate;
          } else {
            delete draft.customTemplates[activeCode];
          }
        }).catch((): void => undefined);
        if (scopedConfigsBefore) {
          try {
            const currentMeta = metaStore.readChatMeta(chatForMeta);
            if (currentMeta) {
              metaStore.writeChatMeta(chatForMeta, {
                ...currentMeta,
                scopedConfigs: cloneJsonValue(scopedConfigsBefore),
                updatedAt: Date.now(),
              });
            }
          } catch {
            // Best-effort meta rollback; settings rollback above is the
            // primary guarantee and the failure is logged by the caller.
          }
        }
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
          // Clear the per-isolation custom template slot too, so the
          // built-in default template is what actually resolves now
          // (PR-24; master applied the default snapshot to the scope).
          delete draft.customTemplates[activeCode];
        }
      });
      if (!result.ok) {
        throw new Error(result.error || '恢复默认 settings 保存失败。');
      }

      // Clear this chat's template archives from the chat meta (master
      // `clearCurrentChatTemplateSnapshots_ACU` cleared archives along
      // with the override). Done before applying the template, whose
      // save persists the cleaned meta; rollback restores the snapshot.
      if (cleanup.restoreTemplateAndPrompts || cleanup.clearTemplateSnapshots) {
        if (metaBefore) {
          const nextScoped: Record<string, Record<string, unknown>> = {};
          for (const [slot, config] of Object.entries(metaBefore.scopedConfigs)) {
            const nextConfig: Record<string, unknown> = { ...(config as Record<string, unknown>) };
            delete nextConfig['templateArchives'];
            delete nextConfig['chatTemplateArchives'];
            delete nextConfig['templateArchiveEntries'];
            nextScoped[slot] = nextConfig;
          }
          metaStore.writeChatMeta(chatForMeta, {
            ...metaBefore,
            scopedConfigs: nextScoped,
            updatedAt: Date.now(),
          });
        }
      }

      // Actually APPLY the (now default) template to the current chat so
      // the runtime catalog + guide reflect it, instead of only flipping
      // settings fields. Never report success when the application had
      // to be skipped (SQL unready / no chat / no template): roll the
      // settings + archives changes back and surface the failure
      // (PR-24).
      if (cleanup.restoreTemplateAndPrompts || cleanup.clearTemplateSnapshots) {
        if (rejectStaleActionScope(scope)) {
          await rollbackSettings();
          return;
        }
        const tableDomain = bridge.runtime.services.table as unknown as {
          isSqlReadReady?: () => boolean;
          applyTemplateCatalog?: (
            templateCatalog: TableCatalog,
            options?: { preserveExistingRows?: boolean },
          ) => Promise<{ ok: boolean }>;
        };
        const defaultCatalog = parseTemplateCatalogJsonLocal(settings.getActiveTemplateJson());
        const skipReason = !defaultCatalog
          ? '无法解析要恢复的默认模板'
          : typeof tableDomain.applyTemplateCatalog !== 'function'
            ? '当前表格服务不支持模板应用'
            : typeof tableDomain.isSqlReadReady !== 'function' || !tableDomain.isSqlReadReady()
              ? 'SQL 运行时未就绪'
              : bridge.runtime.services.host.getChatLength() <= 0
                ? '当前聊天没有消息'
                : '';
        if (skipReason || !defaultCatalog) {
          await rollbackSettings();
          throw new Error(`默认模板未能应用到当前聊天（${skipReason || '未知原因'}），已回滚恢复默认设置更改。`);
        }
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

  async function resolveWorldbookTargetBook(): Promise<string | null> {
    const bridge = getUiBridge();
    if (!bridge) return null;
    const host = bridge.runtime.services.host;
    if (!host.isWorldbookAvailable()) return null;
    try {
      const sections = bridge.runtime.services.settings.getActiveProfile().sections;
      const wbRecord = isRecordValue(sections['worldbookConfig']) ? sections['worldbookConfig'] : undefined;
      const rawTarget = typeof wbRecord?.['injectionTarget'] === 'string' && wbRecord['injectionTarget'].trim()
        ? wbRecord['injectionTarget'].trim()
        : 'character';
      if (rawTarget === 'character') {
        const binding = await host.getCharacterWorldbookBinding();
        return binding.primary ?? null;
      }
      return rawTarget;
    } catch {
      return null;
    }
  }

  const DB_GENERATED_WORLDBOOK_COMMENTS_ACU: readonly string[] = [
    'TavernDB-ACU-WrapperStart',
    'TavernDB-ACU-WrapperEnd',
    'TavernDB-ACU-PersonsHeader',
    'TavernDB-ACU-MemoryStart',
    'TavernDB-ACU-MemoryEnd',
  ];

  function isDatabaseGeneratedWorldbookComment(comment: unknown): boolean {
    const text = String(comment ?? '');
    return DB_GENERATED_WORLDBOOK_COMMENTS_ACU.some(target =>
      text === target || new RegExp(`^ACU-\\[[^\\]]+\\]-${target}$`).test(text),
    );
  }

  /**
   * Deletes database-generated wrapper/header worldbook entries from
   * the injection-target book (master
   * `cleanupDatabaseGeneratedWorldbookEntries_ACU`). Failures are
   * collected as warnings, never thrown — the chat purge itself has
   * already been saved at this point.
   */
  async function cleanupDatabaseGeneratedWorldbookEntries(): Promise<string[]> {
    const warnings: string[] = [];
    const bridge = getUiBridge();
    if (!bridge) return warnings;
    const host = bridge.runtime.services.host;
    if (!host.isWorldbookAvailable()) return warnings;
    try {
      const book = await resolveWorldbookTargetBook();
      if (!book) return warnings;
      const entries = await host.getWorldbookEntries(book);
      const uids = entries
        .filter(entry => isDatabaseGeneratedWorldbookComment(entry.comment))
        .map(entry => entry.uid);
      if (uids.length > 0) {
        await host.deleteWorldbookEntries(book, uids);
      }
    } catch (error) {
      warnings.push(`数据库派生世界书条目清理失败：${error instanceof Error ? error.message : '未知错误'}`);
    }
    return warnings;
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

      const host = bridge.runtime.services.host;
      const chat = host.getChat() as unknown as Array<Record<string, unknown>>;
      const chatId = String(host.getChatId() ?? '');

      if (expectedPath === 'purge') {
        // ── P0-15 hard purge (master `purgeCurrentChatDatabaseState_ACU`
        // parity): clear ALL isolation keys' v3 frames (the domain purge
        // only clears the active slot), legacy `TavernDB_ACU_*` fields
        // and chatMetadata containers on every message, the chat
        // template override + archives (via the meta field), then
        // verify the strict save before claiming success — rolling the
        // chat fields back when the save fails.
        const messageSnapshot = snapshotChatMessageFields(chat, PURGE_MESSAGE_FIELDS_ACU);
        const metadataRecord = (() => {
          try {
            return host.getChatMetadata?.() ?? null;
          } catch {
            return null;
          }
        })();
        const metadataSnapshot = snapshotChatMetadataContainers(metadataRecord);
        const isolationKeysBefore = new Set<string>([
          ...collectChatIsolationKeys(chat),
          activeCode,
        ]);
        const overridesBefore = isRecordValue(settings.getActiveProfile().sections.chatTemplateOverrides)
          ? { ...(settings.getActiveProfile().sections.chatTemplateOverrides as Record<string, unknown>) }
          : {};
        const hadOverrideBefore = !!chatId && Object.prototype.hasOwnProperty.call(overridesBefore, chatId);
        const rollbackPurge = async (): Promise<void> => {
          restoreChatMessageFields(messageSnapshot);
          restoreChatMetadataContainers(metadataRecord, metadataSnapshot);
          if (chatId && hadOverrideBefore) {
            await settings.withWrite(draft => {
              const profile = draft.profiles[activeCode];
              if (!profile) return;
              const map = { ...overridesBefore };
              profile.sections.chatTemplateOverrides = map;
            }).catch((): void => undefined);
          }
          await host.saveChat({ immediate: true }).catch((): boolean => false);
        };

        const purgeRes = await tableDomain.purgeChatData();
        if (!purgeRes.ok) {
          await rollbackPurge();
          toast.error('硬清空失败，已回滚并严格保存恢复状态。', { muteable: false });
          return;
        }

        let extraClearedFrames = 0;
        let extraTouchedMessages = 0;
        for (const message of chat) {
          let touched = false;
          const envelope = message[UDB_V3_MESSAGE_FIELD];
          if (isRecordValue(envelope) && Object.keys(envelope).length > 0) {
            extraClearedFrames += Object.keys(envelope).length;
            delete message[UDB_V3_MESSAGE_FIELD];
            touched = true;
          }
          if (clearLegacyTableDataOnMessage(message, null)) touched = true;
          if (clearKnownFieldsOnMessage(message, LEGACY_SCOPE_CONTAINER_FIELDS_ACU)) touched = true;
          if (Object.prototype.hasOwnProperty.call(message, UDB_V3_CHAT_META_FIELD)) {
            delete message[UDB_V3_CHAT_META_FIELD];
            touched = true;
          }
          if (touched) extraTouchedMessages += 1;
        }
        let clearedMetadataContainers = 0;
        if (metadataRecord) {
          for (const field of LEGACY_SCOPE_CONTAINER_FIELDS_ACU) {
            for (const key of [field, `${field}__chatId`]) {
              if (Object.prototype.hasOwnProperty.call(metadataRecord, key)) {
                delete metadataRecord[key];
                clearedMetadataContainers += 1;
              }
            }
          }
        }
        if (chatId) {
          const overrideWrite = await settings.withWrite(draft => {
            const profile = draft.profiles[activeCode];
            if (!profile) return;
            const current = profile.sections.chatTemplateOverrides;
            if (isRecordValue(current)) {
              const next = { ...current };
              delete next[chatId];
              profile.sections.chatTemplateOverrides = next;
            }
          });
          if (!overrideWrite.ok) {
            await rollbackPurge();
            toast.error(
              `硬清空失败：聊天模板覆盖保存失败（${overrideWrite.error || '设置写入失败'}），已回滚。`,
              { muteable: false },
            );
            return;
          }
        }

        // Strict save verification: never show a success toast when the
        // host save failed (master fail-closed purge semantics).
        const persisted = await host.saveChat({ immediate: true });
        if (!persisted) {
          await rollbackPurge();
          toast.error('硬清空严格保存失败，已回滚并严格保存恢复状态。', { muteable: false });
          return;
        }
        const cleanupWarnings: string[] = [];
        // Derived resources: chat vector indexes for every isolation
        // key that had frames, then database-generated worldbook
        // entries. Failures degrade to warnings (data is saved).
        if (chatId && typeof bridge.runtime.services.vector.deleteScopeIndex === 'function') {
          for (const key of isolationKeysBefore) {
            try {
              const cleared = await bridge.runtime.services.vector.deleteScopeIndex(chatId, key);
              if (cleared === false) {
                cleanupWarnings.push(`向量索引清理失败（${key || '默认隔离'}）`);
              }
            } catch (vectorError) {
              cleanupWarnings.push(
                `向量索引清理失败（${key || '默认隔离'}）：${vectorError instanceof Error ? vectorError.message : '未知错误'}`,
              );
            }
          }
        }
        cleanupWarnings.push(...await cleanupDatabaseGeneratedWorldbookEntries());

        // Fall back cleanly to a header-only template structure so the
        // purged chat is immediately usable (master rebuilds the
        // global template's pristine empty structure after purge).
        let fallbackApplied = false;
        try {
          const tableCtl = tableDomain as unknown as {
            isSqlReadReady?: () => boolean;
            applyTemplateCatalog?: (
              templateCatalog: TableCatalog,
              options?: { preserveExistingRows?: boolean },
            ) => Promise<{ ok: boolean }>;
          };
          const defaultCatalog = parseTemplateCatalogJsonLocal(settings.getActiveTemplateJson());
          if (
            defaultCatalog
            && typeof tableCtl.applyTemplateCatalog === 'function'
            && typeof tableCtl.isSqlReadReady === 'function'
            && tableCtl.isSqlReadReady()
            && host.getChatLength() > 0
          ) {
            const applied = await tableCtl.applyTemplateCatalog(
              blankCatalogFromTemplate(defaultCatalog),
              { preserveExistingRows: false },
            );
            if (applied.ok) {
              fallbackApplied = true;
            } else {
              cleanupWarnings.push('硬清空已完成，但回落全局模板空结构失败。');
            }
          }
        } catch (fallbackError) {
          cleanupWarnings.push(
            `硬清空已完成，但回落全局模板空结构失败：${maskSensitiveLogText(fallbackError instanceof Error ? fallbackError.message : '未知错误')}`,
          );
        }
        if (fallbackApplied) {
          try {
            const book = await resolveWorldbookTargetBook();
            const catalogNow = tableDomain.getCatalog();
            if (book && catalogNow) {
              await bridge.runtime.services.worldbook.syncCatalogToWorldbook(catalogNow, book, {
                isolationKey: activeCode,
              });
            }
          } catch (syncError) {
            logger.warn('[UDB-V3] worldbook sync after purge fallback failed', syncError);
          }
        }

        refresh();
        const totalCleared = purgeRes.clearedFrames + extraClearedFrames;
        if (totalCleared > 0 || purgeRes.clearedMeta || extraTouchedMessages > 0 || clearedMetadataContainers > 0) {
          if (cleanupWarnings.length > 0) {
            toast.warning(
              `已清空当前聊天的本地数据（${totalCleared} 帧）。警告：${maskSensitiveLogText(cleanupWarnings[0] ?? '')}`,
              { muteable: false, durationMs: 6000 },
            );
          } else {
            toast.success(`已清空当前聊天的本地数据（${totalCleared} 帧）。`, { muteable: false });
          }
        } else {
          toast.info('当前聊天没有需要清空的本地数据。', { muteable: false });
        }
      } else {
        const totalFloors = Math.max(1, getAiMessageCount());
        const effectiveStart = start ?? 1;
        const effectiveEnd = end ?? totalFloors;
        // Snapshot v3 envelopes + legacy fields so a failed strict save
        // can roll back both the domain range delete and the legacy
        // clearing below (never claim success on a failed save).
        const rollbackSnapshot = snapshotChatMessageFields(chat, [
          UDB_V3_MESSAGE_FIELD,
          ...LEGACY_MESSAGE_TABLE_FIELDS_ACU,
        ]);
        const deleteRes = await tableDomain.deleteDataInFloorRange(
          effectiveStart,
          effectiveEnd,
          sheetKeys ?? undefined,
        );

        // Pure-legacy chats (no v3 write yet) have no frames for the
        // domain delete to remove; clear their legacy fields in range
        // directly instead of silently reporting "没有数据" (P0-15).
        const targetSet = sheetKeys ? new Set(sheetKeys) : null;
        let legacyClearedMessages = 0;
        let aiFloor = 0;
        const targetIndices = new Set<number>();
        chat.forEach((message, index) => {
          if (isAiFloor(message)) {
            aiFloor += 1;
            if (aiFloor >= effectiveStart && aiFloor <= effectiveEnd) targetIndices.add(index);
          }
        });
        for (const [index, message] of chat.entries()) {
          if (!targetIndices.has(index)) continue;
          const identity = message['TavernDB_ACU_Identity'];
          const ownsLegacy = mode === 'all'
            || identity === undefined
            || identity === ''
            || identity === activeCode;
          if (!ownsLegacy) {
            if (Object.prototype.hasOwnProperty.call(message, 'TavernDB_ACU_LocalMessageAnchor')) {
              delete message['TavernDB_ACU_LocalMessageAnchor'];
              legacyClearedMessages += 1;
            }
            continue;
          }
          if (clearLegacyTableDataOnMessage(message, targetSet)) {
            legacyClearedMessages += 1;
          }
        }

        const rangeAffectedFrames = deleteRes.removedFrames + deleteRes.modifiedFrames;
        const persisted = rangeAffectedFrames > 0 || legacyClearedMessages > 0
          ? await host.saveChat({ immediate: true })
          : true;
        if (!persisted) {
          restoreChatMessageFields(rollbackSnapshot);
          await host.saveChat({ immediate: true }).catch((): boolean => false);
          toast.error('按范围删除保存失败，已回滚删除并严格保存恢复状态。', { muteable: false });
          return;
        }

        refresh();
        const affected = deleteRes.removedFrames + deleteRes.modifiedFrames;
        if (affected > 0 || legacyClearedMessages > 0) {
          const legacyNote = legacyClearedMessages > 0
            ? `，清理 ${legacyClearedMessages} 条消息的旧格式数据`
            : '';
          toast.success(
            `已按范围删除第 ${effectiveStart}~${effectiveEnd} 楼数据（移除 ${deleteRes.removedFrames} 帧，更新 ${deleteRes.modifiedFrames} 帧${legacyNote}）。`,
            { muteable: false },
          );
          // Best-effort worldbook resync so derived entries reflect the
          // deletion; failures are logged, not flipped into errors.
          try {
            const book = await resolveWorldbookTargetBook();
            const catalogNow = tableDomain.getCatalog();
            if (book && catalogNow) {
              await bridge.runtime.services.worldbook.syncCatalogToWorldbook(catalogNow, book, {
                isolationKey: activeCode,
              });
            }
          } catch (syncError) {
            logger.warn('[UDB-V3] worldbook sync after range delete failed', syncError);
          }
          refresh();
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
