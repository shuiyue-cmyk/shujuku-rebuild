/**
 * UI compatibility bridge for worldbook flows.
 *
 * Thin adapter from the restored presentation-v2/v3 worldbook callers to the
 * vNext worldbook services and host worldbook gateways. No Vue/Pinia deps.
 */

import {
  ISOLATED_DATA_KEY,
  LEGACY_DATA_KEY,
  LEGACY_INDEPENDENT_DATA_KEY,
  LEGACY_MODIFIED_KEYS_KEY,
  LEGACY_SUMMARY_DATA_KEY,
  LEGACY_UPDATE_GROUP_KEYS_KEY,
  OUTLINE_TABLE_NAME,
  SUMMARY_TABLE_NAME,
} from '../../core/constants';
import { getSillyTavernContext } from '../../core/host/bridge';
import { getTavernHelper } from '../../core/host/compat';
import type { ChatMessage, WorldbookEntry } from '../../core/types/host';
import type {
  PlacementConfig,
  SheetExportConfig,
  TableDatabase,
} from '../../core/types/table';
import { deepClone, safeJsonParse } from '../../core/utils/json';
import { logDebug, logError, logWarn } from '../../core/utils/logger';
import { derivePhysicalTableName } from '../../data/sqlite/schema-mapper';
import { extractMutationTableNames } from '../../data/sqlite/sql-normalizer';
import { getCharacterExtraWorldbooks } from '../../data/gateways/character-gateway';
import {
  getActiveWorldbookNames,
  getPrimaryWorldbookName,
  getWorldbookEntries,
  listWorldbookNames,
  resolveWorldbookNameFromList,
  upsertWorldbookEntries,
} from '../../data/gateways/worldbook-gateway';
import {
  getChatArray,
  getChatSheetGuideContainer,
  saveChatImmediate,
  setChatSheetGuideContainer,
} from '../../data/storage/chat-history';
import { readIsolationContainer } from '../../data/storage/frame-codec';
import { buildWorldbookEntryLabel } from '../assistant/agent-worldbook';
import {
  cleanupEntriesAfterDataDeletion,
  deleteAllGeneratedEntries as deleteAllGeneratedEntriesCore,
  isDatabaseGeneratedEntry,
  type CleanupScope,
} from '../worldbook/cleaner';
import { IMPORTANT_PERSONS_TABLE_NAME } from '../worldbook/formatter';
import {
  DEFAULT_ENTRY_PLACEMENT,
  DEFAULT_EXTRA_INDEX_PLACEMENT,
  DEFAULT_GLOBAL_INJECTION_CONFIG,
  ensureExportConfigDefaults,
  ensureGlobalInjectionConfig,
  getFixedPlacementDefaultsForTable,
  normalizeLorebookPosition,
  normalizePlacementConfig,
  parseExternalTableExportMarker,
  resolveIsolationPrefix,
  type ExternalTableExportMarker,
} from '../worldbook/injection-engine';
import {
  createGatewayWorldbookStore,
  resolveInjectionTarget,
  syncWorldbook,
  type SyncWorldbookResult,
} from '../worldbook/pipeline';
import {
  _set_currentJsonTableData_ACU,
  currentJsonTableData_ACU,
  getCurrentChatKey_ACU,
  getCurrentIsolationKey_ACU,
  getCurrentTableDisplayData_ACU,
  getCurrentWorldbookConfig_ACU,
  mergeAllIndependentTables_ACU,
  saveSettings_ACU,
  settings_ACU,
} from './runtime-settings-bridge';

// ─── Shared helpers ─────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function currentIsolationPrefix(): string {
  const settings = settings_ACU;
  const code = typeof settings.dataIsolationCode === 'string' ? settings.dataIsolationCode : '';
  return resolveIsolationPrefix({
    isolationCode: code,
    isolationEnabled: settings.dataIsolationEnabled === true,
  });
}

function currentCleanupScope(knownCustomEntryNames?: readonly string[]): CleanupScope {
  const settings = settings_ACU;
  return {
    isolationPrefix: currentIsolationPrefix(),
    isolationEnabled: settings.dataIsolationEnabled === true,
    isImport: false,
    ...(knownCustomEntryNames ? { knownCustomEntryNames } : {}),
  };
}

async function resolveTargetBook(targetOverride?: string | null): Promise<string | null> {
  const override = typeof targetOverride === 'string' ? targetOverride.trim() : '';
  if (override) return override;
  const config = getCurrentWorldbookConfig_ACU() as Record<string, any>;
  const injectionTarget = typeof config?.injectionTarget === 'string' && config.injectionTarget.trim()
    ? config.injectionTarget.trim()
    : 'character';
  try {
    return await resolveInjectionTarget(createGatewayWorldbookStore(), { injectionTarget });
  } catch (error) {
    logWarn('[WorldbookBridge] 解析注入目标世界书失败:', error);
    return null;
  }
}

async function syncWorldbookForDatabase(
  database: Record<string, any>,
  options: { isImport?: boolean; targetBook?: string | null } = {},
): Promise<SyncWorldbookResult> {
  const settings = settings_ACU;
  const config = getCurrentWorldbookConfig_ACU() as Record<string, any>;
  const targetBook = typeof options.targetBook === 'string' && options.targetBook.trim()
    ? options.targetBook.trim()
    : undefined;
  const injectionTarget = typeof config?.injectionTarget === 'string' && config.injectionTarget.trim()
    ? config.injectionTarget.trim()
    : 'character';
  const chatKey = getCurrentChatKey_ACU();
  const isolationKey = getCurrentIsolationKey_ACU();

  const result = await syncWorldbook({
    database: database as TableDatabase,
    isolationCode: typeof settings.dataIsolationCode === 'string' ? settings.dataIsolationCode : '',
    isolationEnabled: settings.dataIsolationEnabled === true,
    injectionTarget,
    ...(targetBook ? { targetBook } : {}),
    isImport: options.isImport === true,
    zeroTkOccupyMode: config?.zeroTkOccupyMode === true,
    outlineEntryEnabled: config?.outlineEntryEnabled === true,
    summaryVectorIndexModeEnabled: config?.summaryVectorIndexModeEnabled === true,
    knownCustomEntryNames: Array.isArray(settings.knownCustomEntryNames) ? settings.knownCustomEntryNames : [],
    chatIdentifier: chatKey,
    isCurrent: () => getCurrentChatKey_ACU() === chatKey && getCurrentIsolationKey_ACU() === isolationKey,
  });

  if (result.status === 'failed') {
    throw new Error(result.error || '更新世界书条目失败。');
  }
  if (result.status === 'updated' || result.status === 'unchanged') {
    const nextKnown = Array.isArray(result.knownCustomEntryNames) ? result.knownCustomEntryNames : [];
    const previousKnown = Array.isArray(settings.knownCustomEntryNames) ? settings.knownCustomEntryNames : [];
    const changed = nextKnown.length !== previousKnown.length
      || nextKnown.some((name, index) => name !== previousKnown[index]);
    if (changed) {
      settings.knownCustomEntryNames = nextKnown;
      saveSettings_ACU();
    }
  }
  return result;
}

// ─── Placement / export config ──────────────────────────────────────────────

// Callers read/write these configs dynamically (including `|| {}` fallbacks).
export type ExportConfigCompat_ACU = Record<string, any>;
export type GlobalInjectionConfigCompat_ACU = Record<string, any>;

export const DEFAULT_ENTRY_PLACEMENT_ACU: PlacementConfig = DEFAULT_ENTRY_PLACEMENT;
export const DEFAULT_EXTRA_INDEX_PLACEMENT_ACU: PlacementConfig = DEFAULT_EXTRA_INDEX_PLACEMENT;

export function normalizeLorebookPosition_ACU(
  position: unknown,
  fallback: string = 'at_depth_as_system',
): ReturnType<typeof normalizeLorebookPosition> {
  return normalizeLorebookPosition(position, fallback);
}

export function normalizePlacementConfig_ACU(
  rawPlacement: unknown,
  fallbackPlacement?: Partial<PlacementConfig> | null,
): PlacementConfig {
  return normalizePlacementConfig(
    rawPlacement as Partial<PlacementConfig> | null | undefined,
    (fallbackPlacement ?? null) as PlacementConfig | null,
  );
}

export function isSummaryTableName_ACU(name: string): boolean {
  return String(name || '').trim() === SUMMARY_TABLE_NAME;
}

export function isOutlineTableName_ACU(name: string): boolean {
  return String(name || '').trim() === OUTLINE_TABLE_NAME;
}

export function isImportantPersonsTableName_ACU(name: string): boolean {
  return String(name || '').trim() === IMPORTANT_PERSONS_TABLE_NAME;
}

export function getFixedPlacementDefaultsForTable_ACU(tableName: string): {
  entry: PlacementConfig;
  index: PlacementConfig;
} {
  return getFixedPlacementDefaultsForTable(tableName);
}

export function buildDefaultExportConfig_ACU(tableName = ''): ExportConfigCompat_ACU {
  return ensureExportConfigDefaults(null, tableName) as ExportConfigCompat_ACU;
}

export function ensureExportConfigDefaults_ACU(
  exportConfig: unknown,
  tableName = '',
): ExportConfigCompat_ACU {
  return ensureExportConfigDefaults(
    exportConfig as Partial<SheetExportConfig> | null | undefined,
    tableName,
  ) as ExportConfigCompat_ACU;
}

export function buildDefaultGlobalInjectionConfig_ACU(): GlobalInjectionConfigCompat_ACU {
  return ensureGlobalInjectionConfig(DEFAULT_GLOBAL_INJECTION_CONFIG) as GlobalInjectionConfigCompat_ACU;
}

export function ensureGlobalInjectionConfigDefaults_ACU(rawConfig: unknown): GlobalInjectionConfigCompat_ACU {
  return ensureGlobalInjectionConfig(rawConfig) as GlobalInjectionConfigCompat_ACU;
}

export function getGlobalInjectionConfigFromData_ACU(
  dataObj: any,
  { ensureWriteBack = false }: { ensureWriteBack?: boolean } = {},
): GlobalInjectionConfigCompat_ACU {
  const defaults = buildDefaultGlobalInjectionConfig_ACU();
  const config = ensureGlobalInjectionConfig(dataObj?.mate?.globalInjectionConfig);
  if (ensureWriteBack && dataObj && typeof dataObj === 'object') {
    if (!dataObj.mate || typeof dataObj.mate !== 'object') {
      dataObj.mate = { type: 'chatSheets', version: 1 };
    }
    dataObj.mate.globalInjectionConfig = config;
    if (!dataObj.mate.type) dataObj.mate.type = 'chatSheets';
    if (!Number.isFinite(dataObj.mate.version)) dataObj.mate.version = 1;
  }
  return {
    readableEntryPlacement: normalizePlacementConfig(config.readableEntryPlacement, defaults.readableEntryPlacement),
    wrapperPlacement: normalizePlacementConfig(config.wrapperPlacement, defaults.wrapperPlacement),
  } as GlobalInjectionConfigCompat_ACU;
}

// ─── Entry classification / display ─────────────────────────────────────────

export type ExternalCustomTableExportMarker_ACU = ExternalTableExportMarker;

export function parseExternalCustomTableExportMarker_ACU(
  comment: unknown,
): ExternalCustomTableExportMarker_ACU | null {
  return parseExternalTableExportMarker(comment);
}

export function isDatabaseGeneratedLorebookEntry_ACU(entry: Record<string, any>): boolean {
  return isDatabaseGeneratedEntry(entry as { comment?: unknown; name?: unknown } | null | undefined);
}

export function buildWorldbookEntryDisplayLabel_ACU(comment: unknown, uid: unknown): string {
  return buildWorldbookEntryLabel(comment, uid);
}

// ─── Character / lorebook discovery ─────────────────────────────────────────

export interface CurrentSingleCharacter_ACU {
  name: string;
  avatar: string;
}

export function getCurrentSingleCharacter_ACU(): CurrentSingleCharacter_ACU | null {
  const ctx = getSillyTavernContext() as Record<string, any> | undefined;
  if (!ctx) return null;
  if (ctx.groupId !== undefined && ctx.groupId !== null && ctx.groupId !== '') return null;
  const rawId = ctx.characterId !== undefined && ctx.characterId !== null && ctx.characterId !== ''
    ? ctx.characterId
    : ctx.this_chid;
  if (rawId === undefined || rawId === null || rawId === '') return null;
  const index = Number(rawId);
  if (!Number.isFinite(index)) return null;
  const character = Array.isArray(ctx.characters) ? ctx.characters[index] : null;
  const name = typeof character?.name === 'string' ? character.name.trim() : '';
  const avatar = typeof character?.avatar === 'string' ? character.avatar : '';
  return name && avatar ? { name, avatar } : null;
}

export async function listWorldbookNamesLive_ACU(): Promise<string[]> {
  const names = await listWorldbookNames();
  return (Array.isArray(names) ? names : []).map((name) => String(name));
}

export async function loadWorldbookFile_ACU(name: string): Promise<Record<string, any> | null> {
  const ctx = getSillyTavernContext();
  const loadWorldInfo = ctx && typeof (ctx as Record<string, any>).loadWorldInfo === 'function'
    ? (ctx as Record<string, any>).loadWorldInfo
    : null;
  if (!loadWorldInfo) throw new Error('宿主不支持读取整本世界书。');
  const data = await loadWorldInfo.call(ctx, name);
  return data && typeof data === 'object' ? (data as Record<string, any>) : null;
}

export async function replaceWorldbookContentsIfUnchanged_ACU(
  name: string,
  replacements: readonly { uid: string; original: string; replacement: string }[],
): Promise<void> {
  if (!Array.isArray(replacements) || replacements.length === 0) return;
  const helper = getTavernHelper() as Record<string, any> | undefined;
  if (helper && typeof helper.replaceWorldbookContentsIfUnchanged === 'function') {
    await helper.replaceWorldbookContentsIfUnchanged(name, replacements);
    return;
  }
  // Native fallback: verify every original body before patching only matched uids.
  const entries = await getWorldbookEntries(name);
  const byUid = new Map(entries.map((entry) => [String(entry.uid), entry]));
  const patches: Array<{ uid: number; content: string }> = [];
  for (const change of replacements) {
    const entry = byUid.get(String(change.uid));
    if (!entry || entry.content !== change.original) {
      throw new Error('所选条目原文已变更，无法安全替换。');
    }
    patches.push({ uid: entry.uid, content: change.replacement });
  }
  await upsertWorldbookEntries(name, patches as unknown as WorldbookEntry[]);
}

export async function getWorldbookNames_ACU(): Promise<string[]> {
  const names = await listWorldbookNames();
  return (Array.isArray(names) ? names : [])
    .map((name) => String(typeof name === 'object' && name !== null ? (name as any).name || '' : name ?? '').trim())
    .filter(Boolean);
}

export async function getCurrentCharPrimaryLorebook_ACU(): Promise<string | null> {
  try {
    const primary = await getPrimaryWorldbookName();
    return typeof primary === 'string' && primary.trim() ? primary : null;
  } catch (error) {
    logWarn('[WorldbookBridge] 读取角色主世界书失败:', error);
    return null;
  }
}

export async function getCharLorebooks_ACU(
  options: { type?: 'all' | 'primary' | 'additional' } = { type: 'all' },
): Promise<{ primary: string | null | ''; additional: string[] }> {
  const helper = getTavernHelper() as Record<string, any> | undefined;
  if (helper && typeof helper.getCharLorebooks === 'function') {
    try {
      const result = await helper.getCharLorebooks.call(helper, options);
      if (result && typeof result === 'object') {
        return {
          primary: typeof result.primary === 'string' ? result.primary : '',
          additional: Array.isArray(result.additional)
            ? result.additional.map((item: unknown) => String(item ?? '')).filter(Boolean)
            : [],
        };
      }
    } catch (error) {
      logWarn('[WorldbookBridge] getCharLorebooks 调用失败，回退宿主角色绑定:', error);
    }
  }
  const type = options?.type ?? 'all';
  let primary: string | null = null;
  let additional: string[] = [];
  try {
    primary = await getCurrentCharPrimaryLorebook_ACU();
  } catch {
    primary = null;
  }
  try {
    additional = getCharacterExtraWorldbooks();
  } catch {
    additional = [];
  }
  if (type === 'primary') additional = [];
  if (type === 'additional') primary = null;
  return { primary: primary ?? '', additional };
}

export interface CharacterWorldbookBinding_ACU {
  primary: string | null;
  additional: string[];
  orderedNames: string[];
  apiSource: 'getCharWorldbookNames' | 'getCharLorebooks' | 'native';
}

function normalizeCharacterBinding(
  raw: unknown,
  apiSource: CharacterWorldbookBinding_ACU['apiSource'],
): CharacterWorldbookBinding_ACU | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.primary !== null && record.primary !== undefined && typeof record.primary !== 'string') return null;
  if (record.additional !== undefined && !Array.isArray(record.additional)) return null;
  const primary = typeof record.primary === 'string' && record.primary.trim() ? record.primary.trim() : null;
  const additional = Array.isArray(record.additional)
    ? [...new Set(record.additional.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean))]
    : [];
  const orderedNames = [...new Set([...(primary ? [primary] : []), ...additional])];
  return { primary, additional, orderedNames, apiSource };
}

export async function getCurrentCharacterWorldbookBinding_ACU(): Promise<CharacterWorldbookBinding_ACU> {
  const helper = getTavernHelper() as Record<string, any> | undefined;
  if (helper && typeof helper.getCharWorldbookNames === 'function') {
    try {
      const binding = normalizeCharacterBinding(
        await helper.getCharWorldbookNames.call(helper, 'current'),
        'getCharWorldbookNames',
      );
      if (binding) return binding;
    } catch (error) {
      logWarn('[WorldbookBridge] getCharWorldbookNames 调用失败:', error);
    }
  }
  if (helper && typeof helper.getCharLorebooks === 'function') {
    try {
      const binding = normalizeCharacterBinding(
        await helper.getCharLorebooks.call(helper, { type: 'all' }),
        'getCharLorebooks',
      );
      if (binding) return binding;
    } catch (error) {
      logWarn('[WorldbookBridge] getCharLorebooks 角色绑定读取失败:', error);
    }
  }
  const primary = await getCurrentCharPrimaryLorebook_ACU();
  const additional = (() => {
    try {
      return getCharacterExtraWorldbooks();
    } catch {
      return [];
    }
  })();
  return (
    normalizeCharacterBinding({ primary, additional }, 'native')
    ?? { primary: null, additional: [], orderedNames: [], apiSource: 'native' }
  );
}

export async function getActiveWorldbookNamesForFill_ACU(): Promise<string[]> {
  try {
    const names = await getActiveWorldbookNames();
    return Array.isArray(names) ? names.map(String) : [];
  } catch (error) {
    logWarn('[WorldbookBridge] 读取可接收世界书列表失败:', error);
    return [];
  }
}

// ─── Entry reading / writing ────────────────────────────────────────────────

export async function getLorebookEntries_ACU(bookName: string): Promise<WorldbookEntry[]> {
  try {
    return await getWorldbookEntries(String(bookName ?? ''));
  } catch (error) {
    if (isRecord(error) && error.code === 'api_unavailable') {
      logWarn('[WorldbookBridge] 世界书读取接口不可用，返回空条目。', { bookName });
      return [];
    }
    throw error;
  }
}

export async function getLorebookEntriesByNames_ACU(
  bookNames: string[] = [],
  options: { failedBooks?: Set<string> } = {},
): Promise<Record<string, any[]>> {
  const uniqueNames = [...new Set(
    (Array.isArray(bookNames) ? bookNames : [])
      .map((name) => String(name || '').trim())
      .filter(Boolean),
  )];
  const entriesMap: Record<string, any[]> = {};
  if (uniqueNames.length === 0) return entriesMap;

  let readTargets = uniqueNames.map((requestedName) => ({ requestedName, hostName: requestedName }));
  try {
    const available = await listWorldbookNames();
    if (available.length > 0) {
      readTargets = readTargets.flatMap((target) => {
        const resolved = resolveWorldbookNameFromList(target.requestedName, available);
        if (resolved) return [{ ...target, hostName: resolved }];
        entriesMap[target.requestedName] = [];
        options.failedBooks?.add(target.requestedName);
        return [];
      });
    }
  } catch {
    // Fall through to direct reads when the live list cannot be read.
  }

  await Promise.all(readTargets.map(async (target) => {
    try {
      const entries = await getWorldbookEntries(target.hostName);
      entriesMap[target.requestedName] = entries.map((entry) => ({ ...entry, book: target.hostName }));
    } catch (error) {
      logWarn('[WorldbookBridge] 获取世界书条目失败，忽略该书并继续。', {
        bookName: target.requestedName,
        errorCategory: isRecord(error) ? error.code : undefined,
      });
      options.failedBooks?.add(target.requestedName);
      entriesMap[target.requestedName] = [];
    }
  }));
  return entriesMap;
}

function normalizeEntryPatch(entry: Record<string, any>): Record<string, any> {
  const patch: Record<string, any> = { ...entry };
  if ('type' in patch && (patch.type === '' || patch.type === 'keyword')) patch.type = 'selective';
  if (Array.isArray(patch.key) && !('keys' in patch)) patch.keys = patch.key;
  return patch;
}

export async function setLorebookEntries_ACU(bookName: string, entries: any[]): Promise<void> {
  if (!Array.isArray(entries) || entries.length === 0) return;
  const patches = entries
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry) => normalizeEntryPatch(entry as Record<string, any>));
  if (patches.length === 0) return;
  try {
    await upsertWorldbookEntries(String(bookName), patches as unknown as WorldbookEntry[]);
  } catch (error) {
    if (isRecord(error) && error.code === 'api_unavailable') {
      logWarn('[WorldbookBridge] 世界书写入接口不可用，跳过条目更新。', { bookName });
      return;
    }
    throw error;
  }
}

// ─── Cleanup ────────────────────────────────────────────────────────────────

export async function deleteAllGeneratedEntries_ACU(targetLorebook: string | null = null): Promise<void> {
  const bookName = await resolveTargetBook(targetLorebook);
  if (!bookName) return;
  const settings = settings_ACU;
  const scope = currentCleanupScope(
    Array.isArray(settings.knownCustomEntryNames) ? settings.knownCustomEntryNames : [],
  );
  const result = await deleteAllGeneratedEntriesCore(bookName, { scope });
  if (result.status === 'failed') {
    const error = new Error(result.reason || '清理世界书生成条目失败。');
    logError('[WorldbookBridge] Failed to delete generated lorebook entries:', error);
    throw error;
  }
  if (result.removed > 0 && Array.isArray(settings.knownCustomEntryNames)) {
    const isolationPrefix = currentIsolationPrefix();
    settings.knownCustomEntryNames = settings.dataIsolationEnabled === true
      ? settings.knownCustomEntryNames.filter((name) => !name.startsWith(isolationPrefix))
      : settings.knownCustomEntryNames.filter((name) => name.startsWith('ACU-['));
    saveSettings_ACU();
  }
}

export async function cleanupWorldbookEntriesAfterDataDeletion_ACU(): Promise<number> {
  try {
    const bookName = await resolveTargetBook(null);
    if (!bookName) return 0;
    const result = await cleanupEntriesAfterDataDeletion(bookName, { scope: currentCleanupScope() });
    if (result.status === 'failed') {
      logWarn('[WorldbookBridge] 清理世界书结构条目失败:', result.reason);
    }
    return result.removed || 0;
  } catch (error) {
    logError('[WorldbookBridge] Failed to delete Wrapper/PersonsHeader/Memory entries:', error);
    return 0;
  }
}

// ─── Worldbook sync / data refresh ──────────────────────────────────────────

export async function loadAllChatMessages_ACU(): Promise<void> {
  // vNext chat gateways read the live host chat array on demand; nothing to cache.
  const messages = getChatArray();
  logDebug(`[WorldbookBridge] ACU chat messages available: ${messages.length}`);
}

export async function updateReadableLorebookEntry_ACU(
  _createIfNeeded = false,
  isImport = false,
  targetLorebookOverride: string | null = null,
  dataOverride: Record<string, any> | null = null,
): Promise<void> {
  let mergedData: Record<string, any> | null = null;
  if (dataOverride && typeof dataOverride === 'object') {
    mergedData = deepClone(dataOverride);
    _set_currentJsonTableData_ACU(mergedData);
  } else if (isImport) {
    mergedData = currentJsonTableData_ACU;
  } else {
    const startChatKey = getCurrentChatKey_ACU();
    await loadAllChatMessages_ACU();
    try {
      mergedData = (await mergeAllIndependentTables_ACU()) as Record<string, any> | null;
    } catch (error) {
      logWarn('[WorldbookBridge] 合并表格数据失败，回退当前内存数据:', error);
      mergedData = null;
    }
    if (getCurrentChatKey_ACU() !== startChatKey) return;
    if (!mergedData) mergedData = currentJsonTableData_ACU;
    if (mergedData) _set_currentJsonTableData_ACU(mergedData);
  }
  if (!mergedData || typeof mergedData !== 'object') {
    logWarn('[WorldbookBridge] Update readable lorebook aborted: no data available.');
    return;
  }
  await syncWorldbookForDatabase(mergedData, {
    isImport,
    targetBook: targetLorebookOverride,
  });
}

export interface RefreshMergedDataResult_ACU {
  mergedData: Record<string, any> | null;
  integrityFixed: boolean;
  removedNullRowCount: number;
  canonicalIssues: Array<{ sheetKey: string; rowIndex: number; reason: string }>;
  degraded: boolean;
  worldbookRefreshFailed: boolean;
  nullRowCleanupPersisted: string;
  stale?: boolean;
}

export async function refreshMergedDataAndNotify_ACU(
  options: { canonicalData?: Record<string, any> | null } = {},
): Promise<RefreshMergedDataResult_ACU> {
  const startChatKey = getCurrentChatKey_ACU();
  const startIsolationKey = getCurrentIsolationKey_ACU();
  const chatChanged = (): boolean =>
    getCurrentChatKey_ACU() !== startChatKey || getCurrentIsolationKey_ACU() !== startIsolationKey;
  const staleResult = (): RefreshMergedDataResult_ACU => ({
    mergedData: null,
    integrityFixed: false,
    removedNullRowCount: 0,
    canonicalIssues: [],
    degraded: true,
    worldbookRefreshFailed: false,
    nullRowCleanupPersisted: 'skipped_no_changes',
    stale: true,
  });

  await loadAllChatMessages_ACU();
  if (chatChanged()) return staleResult();

  let degraded = false;
  let mergedData: Record<string, any> | null = null;
  if (options.canonicalData && typeof options.canonicalData === 'object') {
    mergedData = deepClone(options.canonicalData);
    _set_currentJsonTableData_ACU(mergedData);
  } else {
    mergedData = (await mergeAllIndependentTables_ACU({
      yieldBudgetMs: 12,
    })) as Record<string, any> | null;
    if (chatChanged()) return staleResult();
    if (mergedData) {
      _set_currentJsonTableData_ACU(mergedData);
    }
  }

  if (!mergedData) {
    _set_currentJsonTableData_ACU(null);
    const fallback = getCurrentTableDisplayData_ACU();
    if (fallback && typeof fallback === 'object' && Object.keys(fallback).some((key) => key.startsWith('sheet_'))) {
      mergedData = fallback as Record<string, any>;
    } else {
      mergedData = { mate: { type: 'chatSheets', version: 1 } };
    }
    _set_currentJsonTableData_ACU(mergedData);
  }

  let worldbookRefreshFailed = false;
  try {
    await updateReadableLorebookEntry_ACU(true, false, null, mergedData);
  } catch (error) {
    if (chatChanged()) return staleResult();
    degraded = true;
    worldbookRefreshFailed = true;
    logWarn('[WorldbookBridge] 表格数据已加载到内存，但世界书刷新失败；保留可读和可导出数据。', error);
  }
  if (chatChanged()) return staleResult();

  return {
    mergedData,
    integrityFixed: false,
    removedNullRowCount: 0,
    canonicalIssues: [],
    degraded,
    worldbookRefreshFailed,
    nullRowCleanupPersisted: 'skipped_no_changes',
  };
}

// ─── Hard purge of deleted sheet keys from chat history ─────────────────────

function deleteSheetKeysFromRecord(record: unknown, sheetKeys: Set<string>): boolean {
  if (!isRecord(record)) return false;
  let changed = false;
  for (const key of sheetKeys) {
    if (hasOwn(record, key)) {
      delete record[key];
      changed = true;
    }
  }
  return changed;
}

function hasSheetKeyRecord(record: unknown): boolean {
  return isRecord(record) && Object.keys(record).some((key) => key.startsWith('sheet_'));
}

function filterSheetKeyArray(value: unknown, sheetKeys: Set<string>): { value: unknown[]; changed: boolean } {
  if (!Array.isArray(value)) return { value: [], changed: false };
  const next = value.filter((item) => !sheetKeys.has(String(item)));
  return { value: next, changed: next.length !== value.length };
}

function purgeMutationEvent(eventLike: unknown, sheetKeys: Set<string>): boolean {
  if (!isRecord(eventLike)) return false;
  let changed = false;
  for (const field of ['filledSheetKeys', 'changedSheetKeys', 'groupKeys']) {
    if (!Array.isArray(eventLike[field])) continue;
    const result = filterSheetKeyArray(eventLike[field], sheetKeys);
    if (result.changed) {
      eventLike[field] = result.value;
      changed = true;
    }
  }
  return changed;
}

function purgeManualRefillProgress(progress: unknown, sheetKeys: Set<string>): boolean {
  if (!isRecord(progress)) return false;
  let changed = false;
  if (Array.isArray(progress.selectedSheetKeys)) {
    const selected = filterSheetKeyArray(progress.selectedSheetKeys, sheetKeys);
    if (selected.changed) {
      progress.selectedSheetKeys = selected.value;
      changed = true;
    }
  }
  if (deleteSheetKeysFromRecord(progress.completedSheetMessageIndexByKey, sheetKeys)) changed = true;
  if (Array.isArray(progress.selectedSheetKeys) && progress.selectedSheetKeys.length === 0) {
    progress.status = 'complete';
    if (typeof progress.lastError === 'string') delete progress.lastError;
    changed = true;
  }
  return changed;
}

function normalizeSqlIdentifier(value: unknown): string {
  return typeof value === 'string'
    ? value.trim().replace(/^[`'"\[]|[`'"\]]$/g, '').toLowerCase()
    : '';
}

function collectSqlNamesFromSheet(sheetKey: string, sheet: unknown, targetNames: Set<string>): void {
  const keyName = normalizeSqlIdentifier(sheetKey);
  if (keyName) targetNames.add(keyName);
  if (!isRecord(sheet)) return;
  for (const value of [sheet.uid, sheet.name]) {
    const name = normalizeSqlIdentifier(value);
    if (name) targetNames.add(name);
  }
  if (isRecord(sheet.sourceData) && typeof sheet.sourceData.ddl === 'string') {
    const match = sheet.sourceData.ddl.match(
      /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:`([^`]+)`|'([^']+)'|"([^"]+)"|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_]*))/i,
    );
    const ddlName = normalizeSqlIdentifier(match?.slice(1).find(Boolean));
    if (ddlName) targetNames.add(ddlName);
  }
  if (typeof sheet.name === 'string' && sheet.name.trim()) {
    try {
      const physical = normalizeSqlIdentifier(derivePhysicalTableName({ name: sheet.name } as any, sheetKey));
      if (physical) targetNames.add(physical);
    } catch {
      // Physical name derivation is best-effort.
    }
  }
}

function collectSqlNamesFromRecord(record: unknown, sheetKeys: Set<string>, targetNames: Set<string>): void {
  if (!isRecord(record)) return;
  for (const sheetKey of sheetKeys) {
    if (hasOwn(record, sheetKey)) collectSqlNamesFromSheet(sheetKey, record[sheetKey], targetNames);
  }
}

function purgeSqlBatchStatements(operation: Record<string, any>, targetNames: Set<string>): { operation: any | null; changed: boolean } {
  if (!Array.isArray(operation.statements) || targetNames.size === 0) {
    return { operation, changed: false };
  }
  const keepIndices: number[] = [];
  operation.statements.forEach((statement: unknown, index: number) => {
    let tables: string[] = [];
    try {
      tables = extractMutationTableNames([String(statement ?? '')]).map(normalizeSqlIdentifier);
    } catch {
      tables = [];
    }
    if (!tables.some((tableName) => targetNames.has(tableName))) keepIndices.push(index);
  });
  if (keepIndices.length === operation.statements.length) return { operation, changed: false };
  if (keepIndices.length === 0) return { operation: null, changed: true };
  const next: Record<string, any> = {
    ...operation,
    statements: keepIndices.map((index) => operation.statements[index]),
  };
  if (Array.isArray(operation.params)) {
    next.params = keepIndices.map((index) => operation.params[index]);
  }
  return { operation: next, changed: true };
}

function purgeOperation(
  operation: unknown,
  sheetKeys: Set<string>,
  targetSqlNames: Set<string>,
): { operation: any | null; changed: boolean } {
  if (!isRecord(operation)) return { operation, changed: false };
  const kind = String(operation.kind || '');
  if (
    (kind === 'sheet_replace'
      || kind === 'sheet_schema_migrate'
      || kind === 'row_upsert'
      || kind === 'row_delete'
      || kind === 'meta_update')
    && sheetKeys.has(String(operation.sheetKey || ''))
  ) {
    return { operation: null, changed: true };
  }
  if (kind === 'sql_sheet_batch') {
    if (sheetKeys.has(String(operation.sheetKey || ''))) return { operation: null, changed: true };
    const tableName = normalizeSqlIdentifier(operation.tableName);
    if (tableName && targetSqlNames.has(tableName)) return { operation: null, changed: true };
    return purgeSqlBatchStatements(operation, targetSqlNames);
  }
  if (kind === 'sql_batch') {
    return purgeSqlBatchStatements(operation, targetSqlNames);
  }
  // `data_replace` carries a whole-database snapshot; like legacy, never fabricate partial history.
  return { operation, changed: false };
}

function hasMeaningfulRefillPayload(entry: Record<string, any>): boolean {
  const hasItems = (value: unknown): boolean => Array.isArray(value) && value.length > 0;
  return hasItems(entry.operations)
    || hasItems(entry.patches)
    || hasItems(entry.filledSheetKeys)
    || hasItems(entry.changedSheetKeys)
    || hasItems(entry.groupKeys)
    || hasItems(entry.event?.filledSheetKeys)
    || hasItems(entry.event?.changedSheetKeys)
    || hasItems(entry.event?.groupKeys)
    || (Array.isArray(entry.writeSet) && entry.writeSet.some((unit: any) => isRecord(unit) && unit.kind !== 'all'))
    || hasItems(entry.manualRefillProgress?.selectedSheetKeys)
    || (isRecord(entry.manualRefillProgress?.completedSheetMessageIndexByKey)
      && Object.keys(entry.manualRefillProgress.completedSheetMessageIndexByKey).length > 0);
}

function purgeTransitionDataReplacePayloads(frame: unknown, sheetKeys: Set<string>): boolean {
  if (!isRecord(frame) || !Array.isArray(frame.logEntries)) return false;
  let changed = false;
  for (const entry of frame.logEntries) {
    if (!isRecord(entry)) continue;
    for (const field of ['operations', 'patches']) {
      const artifacts = entry[field];
      if (!Array.isArray(artifacts)) continue;
      for (const artifact of artifacts) {
        if (!isRecord(artifact) || artifact.kind !== 'data_replace') continue;
        if (deleteSheetKeysFromRecord(artifact.data, sheetKeys)) changed = true;
      }
    }
  }
  return changed;
}

function isEmptyStorageFrameShell(frame: unknown): boolean {
  if (!isRecord(frame) || frame.version !== 2) return false;
  if (!Array.isArray(frame.logEntries) || frame.logEntries.length !== 0) return false;
  return Object.entries(frame).every(([key, value]) => {
    if (key === 'version' || key === 'logEntries') return true;
    if (key === 'headRevision') return value === undefined || value === null || value === '';
    if (key === 'perSheetCheckpoints') {
      return value === undefined || value === null || (isRecord(value) && Object.keys(value).length === 0);
    }
    if (key === 'checkpoint' || key === 'manualRefillProgress' || key === 'summaryVectorIndexFrame' || key === 'event') {
      return value === undefined || value === null;
    }
    return false;
  });
}

function purgeSheetKeysFromStorageFrame(frame: any, sheetKeys: Set<string>): boolean {
  if (!isRecord(frame)) return false;
  let changed = false;
  const targetSqlNames = new Set<string>();
  for (const key of sheetKeys) {
    const normalized = normalizeSqlIdentifier(key);
    if (normalized) targetSqlNames.add(normalized);
  }
  collectSqlNamesFromRecord(frame.checkpoint?.data, sheetKeys, targetSqlNames);
  if (isRecord(frame.perSheetCheckpoints)) {
    for (const sheetKey of sheetKeys) {
      const checkpoint = frame.perSheetCheckpoints[sheetKey];
      if (isRecord(checkpoint)) collectSqlNamesFromSheet(sheetKey, checkpoint.data, targetSqlNames);
    }
  }
  if (Array.isArray(frame.logEntries)) {
    for (const entry of frame.logEntries) {
      if (!isRecord(entry) || !Array.isArray(entry.operations)) continue;
      for (const operation of entry.operations) {
        if (!isRecord(operation)) continue;
        if (operation.kind === 'sheet_replace' && sheetKeys.has(String(operation.sheetKey || ''))) {
          collectSqlNamesFromSheet(String(operation.sheetKey), operation.sheet, targetSqlNames);
        } else if (operation.kind === 'data_replace') {
          collectSqlNamesFromRecord(operation.data, sheetKeys, targetSqlNames);
        }
      }
    }
  }

  const mirror = frame.summaryVectorIndexFrame;
  if (isRecord(mirror) && typeof mirror.sourceTableKey === 'string' && sheetKeys.has(mirror.sourceTableKey)) {
    delete frame.summaryVectorIndexFrame;
    changed = true;
  }

  const previousHeadRevision = frame.headRevision;
  const checkpoint = frame.checkpoint;
  if (isRecord(checkpoint) && checkpoint.reason !== 'import') {
    let checkpointChanged = false;
    let checkpointDataChanged = false;
    if (isRecord(checkpoint.data)) {
      checkpointDataChanged = deleteSheetKeysFromRecord(checkpoint.data, sheetKeys);
      if (checkpointDataChanged) checkpointChanged = true;
    }
    if (deleteSheetKeysFromRecord(checkpoint.scheduleSummary, sheetKeys)) checkpointChanged = true;
    if (purgeMutationEvent(checkpoint.event, sheetKeys)) checkpointChanged = true;
    if (purgeManualRefillProgress(checkpoint.manualRefillProgress, sheetKeys)) checkpointChanged = true;
    if (
      checkpointDataChanged
      && !hasSheetKeyRecord(checkpoint.data)
      && checkpoint.manualRefillProgress === undefined
    ) {
      delete frame.checkpoint;
      checkpointChanged = true;
      const currentMirror = frame.summaryVectorIndexFrame;
      if (isRecord(currentMirror) && currentMirror.checkpoint !== undefined) {
        delete currentMirror.checkpoint;
        changed = true;
      }
    }
    if (checkpointChanged) changed = true;
  }

  if (purgeMutationEvent(frame.event, sheetKeys)) changed = true;
  if (purgeManualRefillProgress(frame.manualRefillProgress, sheetKeys)) changed = true;

  if (isRecord(frame.perSheetCheckpoints)) {
    for (const sheetKey of sheetKeys) {
      if (!hasOwn(frame.perSheetCheckpoints, sheetKey)) continue;
      delete frame.perSheetCheckpoints[sheetKey];
      changed = true;
    }
  }

  if (Array.isArray(frame.logEntries)) {
    const previousEntryRevisions = new Set(
      frame.logEntries
        .map((entry: any) => entry?.commitRevision)
        .filter((revision: unknown): revision is string => typeof revision === 'string'),
    );
    const nextEntries: any[] = [];
    for (const entry of frame.logEntries) {
      if (!isRecord(entry)) {
        nextEntries.push(entry);
        continue;
      }
      let entryChanged = false;
      if (purgeMutationEvent(entry, sheetKeys)) entryChanged = true;
      if (purgeMutationEvent(entry.event, sheetKeys)) entryChanged = true;
      if (Array.isArray(entry.operations)) {
        let operationsChanged = false;
        const nextOperations: any[] = [];
        for (const operation of entry.operations) {
          const result = purgeOperation(operation, sheetKeys, targetSqlNames);
          if (result.changed) operationsChanged = true;
          if (result.operation) nextOperations.push(result.operation);
        }
        if (operationsChanged) {
          entry.operations = nextOperations;
          entryChanged = true;
        }
      }
      if (Array.isArray(entry.patches)) {
        let patchesChanged = false;
        const nextPatches: any[] = [];
        for (const patch of entry.patches) {
          const result = purgeOperation(patch, sheetKeys, targetSqlNames);
          if (result.changed) patchesChanged = true;
          if (result.operation) nextPatches.push(result.operation);
        }
        if (patchesChanged) {
          entry.patches = nextPatches;
          entryChanged = true;
        }
      }
      if (Array.isArray(entry.writeSet)) {
        const nextWriteSet = entry.writeSet.filter((unit: any) => !(
          isRecord(unit) && unit.kind !== 'all' && sheetKeys.has(String(unit.sheetKey || ''))
        ));
        if (nextWriteSet.length !== entry.writeSet.length) {
          entry.writeSet = nextWriteSet;
          entryChanged = true;
        }
      }
      if (purgeManualRefillProgress(entry.manualRefillProgress, sheetKeys)) entryChanged = true;
      if (entryChanged) changed = true;
      if (!entryChanged || hasMeaningfulRefillPayload(entry)) nextEntries.push(entry);
    }
    if (nextEntries.length !== frame.logEntries.length) changed = true;
    frame.logEntries = nextEntries;
    if (changed) {
      const latestRevision = [...nextEntries].reverse()
        .find((entry) => isRecord(entry) && typeof entry.commitRevision === 'string')
        ?.commitRevision;
      frame.headRevision = latestRevision
        || (typeof previousHeadRevision === 'string' && !previousEntryRevisions.has(previousHeadRevision)
          ? previousHeadRevision
          : null);
    }
    if (frame.logEntries.length === 0 && frame.headRevision !== undefined && frame.headRevision !== null) {
      frame.headRevision = null;
      changed = true;
    }
  }

  const currentMirror = frame.summaryVectorIndexFrame;
  if (isRecord(currentMirror)) {
    if (Array.isArray(currentMirror.logEntries)) {
      const tableEntryIds = new Set<string>(
        (Array.isArray(frame.logEntries) ? frame.logEntries : [])
          .map((entry: any) => entry?.entryId)
          .filter((entryId: unknown): entryId is string => typeof entryId === 'string' && entryId.length > 0),
      );
      const nextDeltas = currentMirror.logEntries.filter((delta: any) => (
        typeof delta?.sourceTableEntry?.entryId === 'string' && tableEntryIds.has(delta.sourceTableEntry.entryId)
      ));
      if (nextDeltas.length !== currentMirror.logEntries.length) {
        currentMirror.logEntries = nextDeltas;
        changed = true;
      }
    }
    const hasDeltas = Array.isArray(currentMirror.logEntries) && currentMirror.logEntries.length > 0;
    if (!hasDeltas && currentMirror.checkpoint === undefined) {
      delete frame.summaryVectorIndexFrame;
      changed = true;
    }
  }
  return changed;
}

function isSlotEmptyAfterPurge(slot: Record<string, any>): boolean {
  return Object.entries(slot).every(([key, value]) => {
    if (key === 'independentData') return !isRecord(value) || Object.keys(value).length === 0;
    if (key === 'modifiedKeys' || key === 'updateGroupKeys') return !Array.isArray(value) || value.length === 0;
    if (key === '_acu_storage_version' || key === '_acu_storage_mode' || key === '_acu_base_state') return true;
    if (key === 'storageFrame' || key === 'frameV2') return value === undefined || value === null;
    return value === undefined || value === null;
  });
}

export async function purgeSheetKeysFromChatHistoryHard_ACU(
  sheetKeysToPurge: string[],
): Promise<{ changed: boolean; changedCount: number }> {
  const keys = Array.isArray(sheetKeysToPurge)
    ? [...new Set(sheetKeysToPurge.filter((key) => typeof key === 'string' && key.startsWith('sheet_')))]
    : [];
  if (keys.length === 0) return { changed: false, changedCount: 0 };
  const chat = getChatArray();
  if (!Array.isArray(chat) || chat.length === 0) return { changed: false, changedCount: 0 };
  const keySet = new Set(keys);
  let changedAny = false;
  let changedCount = 0;

  // Chat first-layer sheet guide container (per-isolation tag payloads).
  try {
    const container = getChatSheetGuideContainer(chat);
    if (isRecord(container) && isRecord(container.tags)) {
      const nextContainer = deepClone(container) as Record<string, any>;
      let guideChanged = false;
      for (const tagKey of Object.keys(nextContainer.tags)) {
        const slot = nextContainer.tags[tagKey];
        if (!isRecord(slot)) continue;
        const rawData = typeof slot.data === 'string' ? safeJsonParse<unknown>(slot.data, null) : slot.data;
        if (!isRecord(rawData)) continue;
        let slotChanged = false;
        for (const key of keys) {
          if (hasOwn(rawData, key)) {
            delete rawData[key];
            slotChanged = true;
          }
        }
        if (slotChanged) {
          slot.data = rawData;
          guideChanged = true;
        }
      }
      if (guideChanged) {
        setChatSheetGuideContainer(chat, nextContainer);
        changedAny = true;
      }
    }
  } catch (error) {
    logWarn('[WorldbookBridge] 清理聊天指导表残留失败:', error);
  }

  for (const msg of chat) {
    if (!msg || (msg as any).is_user) continue;
    let msgChanged = false;
    const record = msg as Record<string, any>;

    const container = readIsolationContainer(msg as ChatMessage);
    if (container) {
      const nextContainer: Record<string, any> = {};
      let containerChanged = false;
      for (const [slotKey, rawSlot] of Object.entries(container)) {
        if (!isRecord(rawSlot)) {
          nextContainer[slotKey] = rawSlot;
          continue;
        }
        const slot = deepClone(rawSlot) as Record<string, any>;
        let slotChanged = false;

        if (isRecord(slot.independentData)) {
          for (const key of keys) {
            if (hasOwn(slot.independentData, key)) {
              delete slot.independentData[key];
              slotChanged = true;
            }
          }
        }
        if (Array.isArray(slot.modifiedKeys)) {
          const result = filterSheetKeyArray(slot.modifiedKeys, keySet);
          if (result.changed) {
            slot.modifiedKeys = result.value;
            slotChanged = true;
          }
        }
        if (Array.isArray(slot.updateGroupKeys)) {
          const result = filterSheetKeyArray(slot.updateGroupKeys, keySet);
          if (result.changed) {
            slot.updateGroupKeys = result.value;
            slotChanged = true;
          }
        }
        for (const checkpointKey of ['spv79TransitionCheckpoint', 'compatTransitionCheckpoint']) {
          const checkpoint = slot[checkpointKey];
          if (!isRecord(checkpoint)) continue;
          let checkpointChanged = false;
          if (deleteSheetKeysFromRecord(checkpoint.data, keySet)) checkpointChanged = true;
          if (deleteSheetKeysFromRecord(checkpoint.scheduleSummary, keySet)) checkpointChanged = true;
          for (const frameKey of ['storageFrame', 'frameV2']) {
            if (purgeTransitionDataReplacePayloads(slot[frameKey], keySet)) checkpointChanged = true;
          }
          if (checkpointChanged && !hasSheetKeyRecord(checkpoint.data)) {
            delete slot[checkpointKey];
          }
          if (checkpointChanged) slotChanged = true;
        }
        for (const frameKey of ['storageFrame', 'frameV2']) {
          const frame = slot[frameKey];
          if (!isRecord(frame)) continue;
          if (purgeSheetKeysFromStorageFrame(frame, keySet)) {
            slotChanged = true;
            if (isEmptyStorageFrameShell(frame)) {
              delete slot[frameKey];
              if (slot._acu_storage_version === 2) delete slot._acu_storage_version;
            }
          }
        }
        if (slotChanged) {
          containerChanged = true;
          if (isSlotEmptyAfterPurge(slot)) continue;
        }
        nextContainer[slotKey] = slot;
      }
      if (containerChanged) {
        if (Object.keys(nextContainer).length === 0) delete record[ISOLATED_DATA_KEY];
        else record[ISOLATED_DATA_KEY] = nextContainer;
        msgChanged = true;
      }
    }

    for (const field of [LEGACY_INDEPENDENT_DATA_KEY, LEGACY_DATA_KEY, LEGACY_SUMMARY_DATA_KEY]) {
      const data = record[field];
      if (!isRecord(data)) continue;
      let dataChanged = false;
      for (const key of keys) {
        if (hasOwn(data, key)) {
          delete data[key];
          dataChanged = true;
        }
      }
      if (!dataChanged) continue;
      msgChanged = true;
      if (!hasSheetKeyRecord(data)) {
        const hasNonSheet = Object.keys(data).some((key) => !key.startsWith('sheet_'));
        if (!hasNonSheet) delete record[field];
      }
    }
    for (const field of [LEGACY_MODIFIED_KEYS_KEY, LEGACY_UPDATE_GROUP_KEYS_KEY]) {
      if (!Array.isArray(record[field])) continue;
      const result = filterSheetKeyArray(record[field], keySet);
      if (result.changed) {
        record[field] = result.value;
        msgChanged = true;
      }
    }

    if (msgChanged) {
      changedAny = true;
      changedCount += 1;
    }
  }

  if (changedAny) {
    await saveChatImmediate();
    try {
      await loadAllChatMessages_ACU();
    } catch {
      // Reloading the chat cache is best-effort.
    }
  }
  return { changed: changedAny, changedCount };
}
