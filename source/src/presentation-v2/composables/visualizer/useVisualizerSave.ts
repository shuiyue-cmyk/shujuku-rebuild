import { resolvePhysicalTableName } from '../../../core/sheet-identity';
import { generateFallbackDDL } from '../../../core/sql-ddl';
import { createEmptySheet, type PlacementConfig, type TableCatalog, type TableSheet } from '../../../core/table-model';
import { replaceVisualizerTemporaryRowIds } from '../../../domain/assistants/visualizer-domain';
import { LEGACY_GLOBAL_READABLE_ENTRY_PLACEMENT, LEGACY_GLOBAL_WRAPPER_PLACEMENT } from '../../../domain/worldbook/injection-engine';
import { getLockScopeKey, normalizeLockBucket } from '../../../domain/table/table-lock-manager';
import { getUiBridge, getUiLogger } from '../../../ui-bridge/runtime-context';
import { useToastStore } from '../../stores/toast-store';
import { useVisualizerStore, type VisualizerLockDraft } from '../../stores/visualizer-store';
import { ensureTemplateRecoveryReady_ACU } from '../useTemplateRecoveryGuard';
import { migrateTableApiPresetOverridesForRenames_ACU } from './table-api-preset-rename';

export interface VisualizerSaveInteractions {
  requestGlobalPresetName?: (defaultName: string) => string | null | Promise<string | null>;
  confirmOverwriteGlobalPreset?: (presetName: string) => boolean | Promise<boolean>;
  confirmDestructiveSchemaChange?: (summary: VisualizerDestructiveSchemaChangeSummary) => boolean | Promise<boolean>;
  requestSchemaMigrationChoice?: (summary: VisualizerSchemaMigrationChoiceSummary) => string | null | Promise<string | null>;
}

export interface VisualizerSchemaMigrationChoiceSummary {
  sheetKey: string;
  message: string;
  choices: Array<{ id: string; label: string }>;
  rebaseChoiceId: string;
}

export interface VisualizerDestructiveSchemaChangeSummary {
  sheets: Array<{
    sheetKey: string;
    tableName: string;
    droppedColumns: Array<{ physicalName: string; displayHeader: string; index: number }>;
    affectedRowCount: number;
  }>;
}

export { replaceVisualizerTemporaryRowIds };

function cloneData<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function finitePlacementNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : Number.NaN;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  }
  return Number.NaN;
}

function normalizeMatePlacementPosition(value: unknown, fallback: string): string {
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw === 'at_depth_as_system' || raw === 'system' || raw === 'at_depth') return 'at_depth_as_system';
  if (raw === 'before_character_definition' || raw === 'before_char' || raw === 'before_character' || raw === '0') {
    return 'before_character_definition';
  }
  if (raw === 'after_character_definition' || raw === 'after_char' || raw === 'after_character' || raw === '1') {
    return 'after_character_definition';
  }
  return fallback;
}

function normalizeMatePlacement(raw: unknown, fallback: PlacementConfig): PlacementConfig {
  const record = isRecord(raw) ? raw : {};
  const depth = finitePlacementNumber(record['depth']);
  const order = finitePlacementNumber(record['order']);
  return {
    position: normalizeMatePlacementPosition(record['position'], fallback.position),
    depth: Number.isFinite(depth) ? Math.trunc(depth) : fallback.depth,
    order: Number.isFinite(order) ? Math.trunc(order) : fallback.order,
  };
}

/**
 * Normalized `mate` record for persistence (AI-26). Baseline
 * (`d681465c` `ensureGlobalInjectionConfigDefaults_ACU` /
 * `getGlobalInjectionConfigFromData_ACU`) filled missing global-injection
 * placements with the legacy defaults (readable 99981 / wrapper 99980,
 * `before_character_definition`) and kept the structural type/version
 * fields; any other mate fields the draft carries are preserved verbatim.
 */
function normalizeMateFromData(data: UnknownRecord): UnknownRecord {
  const rawMate = isRecord(data['mate']) ? data['mate'] : {};
  const rawGlobal = isRecord(rawMate['globalInjectionConfig']) ? rawMate['globalInjectionConfig'] : {};
  return {
    ...cloneData(rawMate),
    type: typeof rawMate['type'] === 'string' && String(rawMate['type']).trim()
      ? String(rawMate['type'])
      : 'chatSheets',
    version: typeof rawMate['version'] === 'number' && Number.isFinite(rawMate['version'])
      ? rawMate['version']
      : 1,
    globalInjectionConfig: {
      readableEntryPlacement: normalizeMatePlacement(
        rawGlobal['readableEntryPlacement'],
        LEGACY_GLOBAL_READABLE_ENTRY_PLACEMENT,
      ),
      wrapperPlacement: normalizeMatePlacement(
        rawGlobal['wrapperPlacement'],
        LEGACY_GLOBAL_WRAPPER_PLACEMENT,
      ),
    },
  };
}

function currentVisualizerContextKey(): string {
  const bridge = getUiBridge();
  const chatId = String(bridge?.runtime.services.host.getChatId() ?? '');
  const iso = String(bridge?.runtime.services.settings.getActiveIsolationCode() ?? '');
  return `${chatId}::${iso}`;
}

function visualizerDraftBelongsToCurrentChat(visualizer: ReturnType<typeof useVisualizerStore>): boolean {
  return !visualizer.draftContextKey
    || (!visualizer.draftContextInvalid && visualizer.draftContextKey === currentVisualizerContextKey());
}

function buildOrderedData(
  tempData: Record<string, any> | null,
  sheetOrder: string[],
): Record<string, any> {
  const source = tempData || { mate: { type: 'chatSheets', version: 1 } };
  const orderedData: Record<string, any> = {};
  Object.keys(source).forEach(key => {
    if (!key.startsWith('sheet_')) orderedData[key] = cloneData(source[key]);
  });
  sheetOrder.forEach((key, index) => {
    if (source[key]) {
      const sheet = cloneData(source[key]);
      sheet.orderNo = index;
      orderedData[key] = sheet;
    }
  });
  // AI-26: `mate` (incl. globalInjectionConfig placements) is part of the
  // persisted payload on every save route, never dropped by the per-sheet
  // upsert loop that only walks `sheet_*` keys.
  orderedData['mate'] = normalizeMateFromData(source as UnknownRecord);
  return orderedData;
}

async function saveLockDrafts(
  drafts: Record<string, VisualizerLockDraft>,
  orderedData?: Record<string, unknown>,
  deletedSheetKeys: readonly string[] = [],
): Promise<boolean> {
  const bridge = getUiBridge();
  if (!bridge) return false;
  const settings = bridge.runtime.services.settings;
  const activeCode = settings.getActiveIsolationCode();
  const scopeKey = getLockScopeKey(bridge.runtime.services.host.getChatId(), activeCode);
  const catalog = bridge.runtime.services.table.getCatalog();
  const deleted = new Set(deletedSheetKeys);
  const result = await settings.withWrite(draft => {
    const profile = draft.profiles[activeCode];
    if (!profile) return;
    // Canonical two-level special locks (`[scopeKey][sheetKey]`) plus the
    // legacy flat mirror (`[sheetKey]`) the domain resolver merges
    // flat-first with the scoped layer winning. Writing both layers keeps
    // every reader (domain resolver, public API, this editor) in agreement
    // and isolates the flag per chat+isolation scope.
    const specialLocks: Record<string, boolean | Record<string, boolean>> = {
      ...(profile.specialIndexLocks as Record<string, boolean | Record<string, boolean>>),
    };
    const existingScoped = specialLocks[scopeKey];
    const scopedSpecialLocks: Record<string, boolean> =
      existingScoped && typeof existingScoped === 'object' && !Array.isArray(existingScoped)
        ? { ...(existingScoped as Record<string, boolean>) }
        : {};
    const scopeLocks = { ...(profile.tableUpdateLocks[scopeKey] ?? {}) };
    for (const [sheetKey, lockDraft] of Object.entries(drafts || {})) {
      if (!sheetKey || deleted.has(sheetKey)) continue;
      const flag = lockDraft.specialIndexLocked !== false;
      scopedSpecialLocks[sheetKey] = flag;
      specialLocks[sheetKey] = flag;
      const sheetCandidate = orderedData?.[sheetKey] ?? catalog?.[sheetKey];
      const sheet =
        sheetCandidate &&
        typeof sheetCandidate === 'object' &&
        'content' in sheetCandidate &&
        Array.isArray((sheetCandidate as TableSheet).content)
          ? (sheetCandidate as TableSheet)
          : undefined;
      if (sheet) {
        scopeLocks[sheetKey] = normalizeLockBucket(
          {
            rows: lockDraft.rows,
            cols: lockDraft.cols,
            cells: lockDraft.cells,
          },
          sheet,
        );
      }
    }
    // Deleted sheets must not leave lock buckets behind: recreating a sheet
    // with the same key would otherwise resurrect the old locks.
    for (const sheetKey of deleted) {
      delete scopeLocks[sheetKey];
      delete scopedSpecialLocks[sheetKey];
      delete specialLocks[sheetKey];
    }
    profile.specialIndexLocks = specialLocks;
    profile.specialIndexLocks[scopeKey] = scopedSpecialLocks;
    profile.tableUpdateLocks[scopeKey] = scopeLocks;
  });
  return result.ok;
}

/** Reads the chat-level template override for the current chat (presence = overridden). */
function readCurrentChatTemplateOverride(): { overridden: boolean; presetName: string } {
  const bridge = getUiBridge();
  if (!bridge) return { overridden: false, presetName: '' };
  const chatId = bridge.runtime.services.host.getChatId() ?? '';
  if (!chatId) return { overridden: false, presetName: '' };
  const raw = bridge.runtime.services.settings.getActiveProfile().sections.chatTemplateOverrides;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { overridden: false, presetName: '' };
  }
  const map = raw as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(map, chatId)) {
    return { overridden: false, presetName: '' };
  }
  return { overridden: true, presetName: String(map[chatId] ?? '').trim() };
}

/**
 * Registers (or keeps) the chat-level template override after saving the
 * template to the current chat. The override value is the preset the chat
 * snapshot was taken from: the existing override name when already
 * overridden, otherwise the active global preset ('' for the built-in
 * default). Returns false when the settings write fails so callers never
 * toast success for a save that was not registered.
 */
async function registerChatTemplateOverrideAfterSave(templateSnapshotJson?: string): Promise<boolean> {
  const bridge = getUiBridge();
  if (!bridge) return false;
  const settings = bridge.runtime.services.settings;
  const activeCode = settings.getActiveIsolationCode();
  const chatId = bridge.runtime.services.host.getChatId() ?? '';
  if (!chatId) return false;
  const existing = readCurrentChatTemplateOverride();
  const presetName = existing.overridden
    ? existing.presetName
    : settings.getActiveProfile().activeTemplatePresetName.trim();
  const result = await settings.withWrite(draft => {
    const profile = draft.profiles[activeCode];
    if (!profile) return;
    const current = profile.sections.chatTemplateOverrides;
    const map = current && typeof current === 'object' && !Array.isArray(current)
      ? { ...(current as Record<string, unknown>) }
      : {};
    map[chatId] = presetName;
    profile.sections.chatTemplateOverrides = map;
    // TB-12: persist the actual template structure snapshot for this chat
    // alongside the preset-name override, so the chat's saved structure
    // (headers/DDL/mate) is recoverable as data, not just as a name that
    // may point at a preset whose contents have since changed.
    if (templateSnapshotJson) {
      const currentSnapshots = profile.sections.chatTemplateSnapshots;
      const snapshots = currentSnapshots && typeof currentSnapshots === 'object' && !Array.isArray(currentSnapshots)
        ? { ...(currentSnapshots as Record<string, unknown>) }
        : {};
      snapshots[chatId] = templateSnapshotJson;
      profile.sections.chatTemplateSnapshots = snapshots;
    }
  });
  return result.ok;
}

function ensureSheetDdl(sheet: any, sheetKey: string): TableSheet {
  const next = cloneData(sheet) as TableSheet;
  if (!next.sourceData || typeof next.sourceData !== 'object') {
    next.sourceData = { note: '', initNode: '', deleteNode: '', updateNode: '', insertNode: '' };
  }
  if (!next.sourceData.ddl || !next.sourceData.ddl.trim()) {
    const headers = next.content?.[0] ?? ['row_id'];
    const physicalName = resolvePhysicalTableName(next.name || sheetKey, sheetKey);
    try {
      next.sourceData.ddl = generateFallbackDDL(physicalName, headers, next.name || sheetKey);
    } catch {
      // Leave ddl omitted if headers cannot produce a valid DDL.
    }
  }
  return next;
}

function hasNonEmptyCell(value: unknown): boolean {
  return value !== null && value !== undefined && String(value).trim().length > 0;
}

function getHeaderList(sheet: unknown): string[] {
  if (!sheet || typeof sheet !== 'object') return [];
  const content = (sheet as { content?: unknown }).content;
  if (!Array.isArray(content) || !Array.isArray(content[0])) return [];
  return content[0].map(cell => String(cell ?? '').trim());
}

function collectDestructiveSchemaChanges(
  baseData: Record<string, any> | null,
  nextData: Record<string, any>,
): VisualizerDestructiveSchemaChangeSummary {
  const sheets: VisualizerDestructiveSchemaChangeSummary['sheets'] = [];
  if (!baseData) return { sheets };

  for (const [sheetKey, baseSheet] of Object.entries(baseData)) {
    if (!sheetKey.startsWith('sheet_') || !baseSheet || typeof baseSheet !== 'object') continue;
    const nextSheet = nextData[sheetKey];
    if (!nextSheet || typeof nextSheet !== 'object') continue;
    const baseContent = Array.isArray(baseSheet.content) ? baseSheet.content : [];
    const baseHeaders = getHeaderList(baseSheet);
    const nextHeaders = getHeaderList(nextSheet);
    const nextHeaderSet = new Set(nextHeaders.map(h => h.toLowerCase()));
    const droppedColumns: Array<{ physicalName: string; displayHeader: string; index: number }> = [];
    let maxAffectedRows = 0;

    for (let colIdx = 1; colIdx < baseHeaders.length; colIdx += 1) {
      const header = baseHeaders[colIdx] ?? '';
      if (!header || nextHeaderSet.has(header.toLowerCase())) continue;
      let affected = 0;
      for (let rowIdx = 1; rowIdx < baseContent.length; rowIdx += 1) {
        const row = baseContent[rowIdx];
        if (Array.isArray(row) && hasNonEmptyCell(row[colIdx])) {
          affected += 1;
        }
      }
      if (affected > 0) {
        droppedColumns.push({
          physicalName: header,
          displayHeader: header,
          index: colIdx,
        });
        if (affected > maxAffectedRows) maxAffectedRows = affected;
      }
    }

    if (droppedColumns.length > 0) {
      sheets.push({
        sheetKey,
        tableName: String(baseSheet.name || sheetKey),
        droppedColumns,
        affectedRowCount: maxAffectedRows,
      });
    }
  }
  return { sheets };
}

function collectSchemaMigrationAmbiguities(
  baseData: Record<string, any> | null,
  nextData: Record<string, any>,
): VisualizerSchemaMigrationChoiceSummary[] {
  const summaries: VisualizerSchemaMigrationChoiceSummary[] = [];
  if (!baseData) return summaries;

  for (const [sheetKey, baseSheet] of Object.entries(baseData)) {
    if (!sheetKey.startsWith('sheet_') || !baseSheet || typeof baseSheet !== 'object') continue;
    const nextSheet = nextData[sheetKey];
    if (!nextSheet || typeof nextSheet !== 'object') continue;
    const baseHeaders = getHeaderList(baseSheet).slice(1);
    const nextHeaders = getHeaderList(nextSheet).slice(1);
    if (baseHeaders.length === 0 || nextHeaders.length === 0) continue;
    const baseSet = new Set(baseHeaders.map(h => h.toLowerCase()));
    const nextSet = new Set(nextHeaders.map(h => h.toLowerCase()));
    const removed = baseHeaders.filter(h => h && !nextSet.has(h.toLowerCase()));
    const added = nextHeaders.filter(h => h && !baseSet.has(h.toLowerCase()));
    if (removed.length > 0 && added.length > 0) {
      summaries.push({
        sheetKey,
        message: `表「${String(baseSheet.name || sheetKey)}」同时移除了列（${removed.join('、')}）并新增了列（${added.join('、')}），请选择迁移方式。`,
        choices: [
          { id: 'remap_by_position', label: '按位置重映射保留历史数据' },
          { id: 'drop_and_add', label: '删除旧列并添加新空列' },
        ],
        // Distinct from every choice id above: "rebuild by current sheet
        // structure" (candidate authoritative, legacy rebase semantics).
        rebaseChoiceId: `rebuild:${sheetKey}`,
      });
    }
  }
  return summaries;
}

/**
 * Rebuilds one sheet's data rows by mapping BASE rows onto the new headers
 * BY POSITION, then overlays draft cell edits (same row_id + same index,
 * non-empty draft value differing from the base value). This is the
 * "按位置重映射保留历史数据" choice: historical values survive a
 * rename/shift that the candidate draft lost, while cells the user actually
 * retyped in the draft are kept. Draft-only rows are appended as-is;
 * rows deleted in the draft stay deleted.
 */
function remapSheetRowsByPosition(baseSheet: Record<string, any>, nextSheet: Record<string, any>): void {
  const baseContent: unknown[] = Array.isArray(baseSheet.content) ? baseSheet.content : [];
  const nextContent: unknown[] = Array.isArray(nextSheet.content) ? nextSheet.content : [];
  const nextHeaders: unknown[] = Array.isArray(nextContent[0]) ? (nextContent[0] as unknown[]) : [];
  if (nextHeaders.length === 0) return;
  const draftByRowId = new Map<string, unknown[]>();
  for (const row of nextContent.slice(1)) {
    if (Array.isArray(row)) draftByRowId.set(String(row[0] ?? ''), row);
  }
  const baseRowIds = new Set<string>();
  const rebuilt: unknown[][] = [nextHeaders.slice() as unknown[]];
  for (const row of baseContent.slice(1)) {
    if (!Array.isArray(row)) continue;
    const rowId = String(row[0] ?? '');
    baseRowIds.add(rowId);
    const draftRow = draftByRowId.get(rowId);
    const mapped: unknown[] = row.slice(0, nextHeaders.length);
    while (mapped.length < nextHeaders.length) mapped.push(null);
    if (draftRow) {
      for (let idx = 1; idx < nextHeaders.length; idx += 1) {
        const draftValue = draftRow[idx];
        if (hasNonEmptyCell(draftValue) && String(draftValue ?? '') !== String(row[idx] ?? '')) {
          mapped[idx] = draftValue;
        }
      }
    }
    rebuilt.push(mapped);
  }
  for (const row of nextContent.slice(1)) {
    if (!Array.isArray(row)) continue;
    if (baseRowIds.has(String(row[0] ?? ''))) continue;
    const copy = (row as unknown[]).slice(0, nextHeaders.length);
    while (copy.length < nextHeaders.length) copy.push(null);
    rebuilt.push(copy);
  }
  nextSheet.content = rebuilt;
}

async function syncWorldbookAfterVisualizerSave(): Promise<void> {
  const bridge = getUiBridge();
  if (!bridge) return;
  const host = bridge.runtime.services.host;
  if (!host.isWorldbookAvailable()) return;
  const catalog = bridge.runtime.services.table.getCatalog();
  if (!catalog) return;
  try {
    const settings = bridge.runtime.services.settings;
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
      const isolationKey = settings.getActiveIsolationCode();
      await bridge.runtime.services.worldbook.syncCatalogToWorldbook(
        catalog,
        resolvedBook,
        { isolationKey },
      );
    }
  } catch (syncErr) {
    getUiLogger().warn('[UDB-V3 Visualizer] worldbook sync failed:', syncErr);
  }
}

interface TemplateCatalogApplier {
  applyTemplateCatalog(
    templateCatalog: TableCatalog,
    options?: { preserveExistingRows?: boolean },
  ): Promise<{ ok: boolean }>;
}

function asTemplateCatalogApplier(table: unknown): TemplateCatalogApplier | null {
  if (!table || typeof table !== 'object') return null;
  const candidate = (table as UnknownRecord)['applyTemplateCatalog'];
  return typeof candidate === 'function' ? (table as unknown as TemplateCatalogApplier) : null;
}

/**
 * Persists the normalized `mate` (AI-26) into the live catalog. The table
 * domain has no mate-only setter and per-sheet `upsertSheet` preserves the
 * previous catalog's mate, so the only catalog-level write that carries
 * mate is `applyTemplateCatalog` (the same mechanism template-preset
 * application uses): re-apply the just-saved catalog with the new mate and
 * existing rows preserved. Stub table domains without that method get a
 * best-effort direct mate assignment on their catalog object.
 */
async function persistMateIntoCatalog(orderedData: Record<string, any>): Promise<void> {
  const bridge = getUiBridge();
  if (!bridge) throw new Error('运行时未绑定，无法保存全局注入配置。');
  const table = bridge.runtime.services.table;
  const mate = normalizeMateFromData(orderedData as UnknownRecord);
  orderedData['mate'] = cloneData(mate);
  const applier = asTemplateCatalogApplier(table);
  // `applyTemplateCatalog` commits a frame and needs a chat message to
  // attach to (same gate other callers use); on an empty chat the save's
  // own upserts are the write surface, so fall through to the direct
  // assignment below instead of failing the whole save.
  const hostRecord = bridge.runtime.services.host as unknown as UnknownRecord;
  const getChatLength = hostRecord['getChatLength'];
  const chatLength = typeof getChatLength === 'function'
    ? Number((getChatLength as () => unknown).call(hostRecord))
    : Number.NaN;
  const canApplyTemplateCatalog = !!applier && (!Number.isFinite(chatLength) || chatLength > 0);
  if (applier && canApplyTemplateCatalog) {
    const current = table.getCatalog() as unknown as UnknownRecord | null;
    const candidate: UnknownRecord = current ? cloneData(current) : cloneData(orderedData as UnknownRecord);
    // Catalogs yielded by partial/stub table domains may carry sheets
    // without full sourceData/updateConfig/exportConfig records, which
    // the domain's sheet cloning cannot read. Fill missing sub-records
    // from the canonical empty-sheet defaults underneath existing data.
    for (const key of Object.keys(candidate)) {
      if (!key.startsWith('sheet_')) continue;
      const sheet = candidate[key];
      if (!isRecord(sheet)) continue;
      const headers = Array.isArray(sheet['content']) && Array.isArray(sheet['content'][0])
        ? (sheet['content'][0] as Array<string | number | null>)
        : ['row_id'];
      const defaults = createEmptySheet({
        uid: typeof sheet['uid'] === 'string' && sheet['uid'] ? sheet['uid'] : key,
        name: typeof sheet['name'] === 'string' && sheet['name'] ? sheet['name'] : key,
        headers,
        orderNo: typeof sheet['orderNo'] === 'number' ? sheet['orderNo'] : 0,
        ddl: isRecord(sheet['sourceData']) && typeof sheet['sourceData']['ddl'] === 'string'
          ? String(sheet['sourceData']['ddl'])
          : undefined,
      });
      candidate[key] = {
        ...defaults,
        ...sheet,
        content: Array.isArray(sheet['content']) && sheet['content'].length > 0 ? sheet['content'] : defaults.content,
        sourceData: { ...defaults.sourceData, ...(isRecord(sheet['sourceData']) ? sheet['sourceData'] : {}) },
        updateConfig: { ...defaults.updateConfig, ...(isRecord(sheet['updateConfig']) ? sheet['updateConfig'] : {}) },
        exportConfig: { ...defaults.exportConfig, ...(isRecord(sheet['exportConfig']) ? sheet['exportConfig'] : {}) },
      };
    }
    candidate['mate'] = cloneData(mate);
    const result = await applier.applyTemplateCatalog(candidate as unknown as TableCatalog, {
      preserveExistingRows: true,
    });
    if (result && typeof result === 'object' && 'ok' in result && result.ok === false) {
      throw new Error('全局注入配置持久化失败。');
    }
    return;
  }
  const current = table.getCatalog() as unknown as UnknownRecord | null;
  if (!current) throw new Error('当前聊天目录未载入，无法保存全局注入配置。');
  current['mate'] = cloneData(mate);
}

const SUMMARY_OR_OUTLINE_NAME_PATTERN = /纪要|总结|大纲|chronicle|summary|outline/i;

function isSummaryOrOutlineSheetName(name: unknown): boolean {
  const trimmed = String(name ?? '').trim();
  return trimmed === '纪要表' || trimmed === '总结表' || trimmed === '总体大纲'
    || SUMMARY_OR_OUTLINE_NAME_PATTERN.test(trimmed);
}

function sheetNameFromData(data: Record<string, any> | null, sheetKey: string): string {
  const sheet = data?.[sheetKey] as Record<string, unknown> | undefined;
  return String(sheet?.['name'] ?? '');
}

function collectChangedSummarySheetKeys(
  baseData: Record<string, any> | null,
  orderedData: Record<string, any>,
): string[] {
  const changed: string[] = [];
  for (const key of Object.keys(orderedData)) {
    if (!key.startsWith('sheet_')) continue;
    const isSummary = isSummaryOrOutlineSheetName(sheetNameFromData(orderedData, key))
      || isSummaryOrOutlineSheetName(sheetNameFromData(baseData, key));
    if (!isSummary) continue;
    const baseSheet = baseData?.[key];
    if (!baseSheet || JSON.stringify(baseSheet) !== JSON.stringify(orderedData[key])) {
      changed.push(key);
    }
  }
  return changed;
}

function isVectorIndexEnabled(bridge: ReturnType<typeof getUiBridge>): boolean {
  if (!bridge) return false;
  try {
    const vector = bridge.runtime.services.vector as unknown as UnknownRecord;
    const getConfig = vector['getConfig'];
    if (typeof getConfig === 'function') {
      const config = (getConfig as () => unknown).call(vector);
      if (isRecord(config) && config['enabled'] === true) return true;
    }
  } catch {
    // Fall through to the settings flag below.
  }
  try {
    const settings = bridge.runtime.services.settings as unknown as UnknownRecord;
    const getSnapshot = settings['getSnapshot'];
    if (typeof getSnapshot === 'function') {
      const snapshot = (getSnapshot as () => unknown).call(settings);
      const globalMeta = isRecord(snapshot) && isRecord(snapshot['globalMeta']) ? snapshot['globalMeta'] : {};
      if (globalMeta['summaryVectorIndexModeGlobal'] === true) return true;
    }
  } catch {
    // Disabled by default when neither source can be read.
  }
  return false;
}

/**
 * AI-27 / PW-30 (baseline `enqueueSummaryVectorIndexFlush_ACU` +
 * delete-cleanup on template save): after a successful save, refresh the
 * chronicle vector index when a summary/outline sheet changed and vector
 * indexing is enabled; when the last summary sheet was deleted, delete
 * the chat's vector index scope instead. Vector failures never fail the
 * save that already persisted — they are logged.
 */
async function syncVectorIndexAfterVisualizerSave(options: {
  orderedData: Record<string, any>;
  baseData: Record<string, any> | null;
  deletedSheetKeys: readonly string[];
}): Promise<void> {
  const bridge = getUiBridge();
  if (!bridge) return;
  const vector = bridge.runtime.services.vector as unknown as UnknownRecord | undefined;
  if (!vector || typeof vector['syncChronicleIndex'] !== 'function') return;
  if (!isVectorIndexEnabled(bridge)) return;
  const chatId = String(bridge.runtime.services.host.getChatId() ?? '');
  if (!chatId) return;
  const isolationKey = String(bridge.runtime.services.settings.getActiveIsolationCode() ?? '');
  const deletedSummaryKeys = options.deletedSheetKeys.filter(key =>
    isSummaryOrOutlineSheetName(sheetNameFromData(options.baseData, key)));
  const hasRemainingSummarySheet = Object.keys(options.orderedData).some(key =>
    key.startsWith('sheet_') && isSummaryOrOutlineSheetName(sheetNameFromData(options.orderedData, key)));
  const changedSummaryKeys = collectChangedSummarySheetKeys(options.baseData, options.orderedData);
  if (deletedSummaryKeys.length === 0 && changedSummaryKeys.length === 0) return;
  try {
    if (deletedSummaryKeys.length > 0 && !hasRemainingSummarySheet) {
      const deleteScopeIndex = vector['deleteScopeIndex'];
      if (typeof deleteScopeIndex === 'function') {
        await (deleteScopeIndex as (chat: string, iso: string) => Promise<unknown>).call(vector, chatId, isolationKey);
        return;
      }
      const deleteEverywhere = vector['deleteChatIndexEverywhere'];
      if (typeof deleteEverywhere === 'function') {
        await (deleteEverywhere as (chat: string, isos: readonly string[]) => Promise<unknown>).call(
          vector,
          chatId,
          [isolationKey],
        );
        return;
      }
    }
    const catalog = bridge.runtime.services.table.getCatalog() ?? (options.orderedData as TableCatalog);
    await (vector['syncChronicleIndex'] as (syncOptions: {
      chatId: string;
      isolationKey: string;
      catalog: TableCatalog;
    }) => Promise<unknown>).call(vector, { chatId, isolationKey, catalog });
  } catch (error) {
    getUiLogger().warn('[UDB-V3 Visualizer] vector index sync after save failed:', error);
  }
}

export function useVisualizerSave(interactions: VisualizerSaveInteractions = {}) {
  const visualizer = useVisualizerStore();
  const toastStore = useToastStore();
  const logger = getUiLogger();

  async function runSaving(task: () => Promise<boolean>): Promise<boolean> {
    if (visualizer.isSaving) return false;
    visualizer.setSaving(true);
    try {
      return await task();
    } catch (error) {
      const message = error instanceof Error ? error.message : '保存失败，请查看控制台日志。';
      logger.warn('[UDB-V3 Visualizer] save failed:', error);
      toastStore.error(message, { muteable: false });
      return false;
    } finally {
      visualizer.setSaving(false);
    }
  }

  async function rollbackPersistedCatalog(
    previousCatalog: UnknownRecord,
    orderedData: Record<string, any>,
    deletedSheetKeys: readonly string[],
  ): Promise<void> {
    const bridge = getUiBridge();
    if (!bridge) return;
    const table = bridge.runtime.services.table;
    const restoreSheet = async (key: string): Promise<void> => {
      const previousSheet = previousCatalog[key];
      if (previousSheet && typeof previousSheet === 'object') {
        await table.upsertSheet(key, ensureSheetDdl(cloneData(previousSheet), key));
      } else {
        try {
          await table.dropSheet(key);
        } catch {
          // Best-effort: the sheet may already be gone.
        }
      }
    };
    for (const key of Object.keys(orderedData)) {
      if (!key.startsWith('sheet_')) continue;
      try {
        await restoreSheet(key);
      } catch (rollbackError) {
        logger.warn(`[UDB-V3 Visualizer] rollback failed for sheet ${key}:`, rollbackError);
      }
    }
    for (const key of deletedSheetKeys) {
      try {
        await restoreSheet(key);
      } catch (rollbackError) {
        logger.warn(`[UDB-V3 Visualizer] rollback failed for deleted sheet ${key}:`, rollbackError);
      }
    }
    try {
      const previousMate = previousCatalog['mate'];
      await persistMateIntoCatalog({
        mate: previousMate ? cloneData(previousMate) : { type: 'chatSheets', version: 1 },
      } as Record<string, any>);
    } catch (rollbackError) {
      logger.warn('[UDB-V3 Visualizer] rollback of mate failed:', rollbackError);
    }
  }

  async function persistAllSheets(orderedData: Record<string, any>, deletedSheetKeys: string[]): Promise<boolean> {
    const bridge = getUiBridge();
    if (!bridge) {
      toastStore.error('运行时未绑定，无法保存。', { muteable: false });
      return false;
    }
    const table = bridge.runtime.services.table;
    // TB-12: snapshot the previous catalog before touching anything, so a
    // mid-save failure (one sheet of many failing) rolls every sheet —
    // and mate — back instead of leaving a half-deleted/half-updated set.
    let previousCatalog: UnknownRecord | null = null;
    try {
      const current = table.getCatalog() as unknown as UnknownRecord | null;
      previousCatalog = current ? cloneData(current) : null;
    } catch {
      previousCatalog = null;
    }
    try {
      for (const deletedKey of deletedSheetKeys) {
        await table.dropSheet(deletedKey);
      }
      for (const [key, sheet] of Object.entries(orderedData)) {
        if (!key.startsWith('sheet_') || !sheet || typeof sheet !== 'object') continue;
        await table.upsertSheet(key, ensureSheetDdl(sheet, key));
      }
      // AI-26: mate/globalInjectionConfig rides along on EVERY save route
      // (data, template-to-chat); it is not a sheet_* key, so the loop
      // above would silently drop it without this step.
      await persistMateIntoCatalog(orderedData);
      return true;
    } catch (error) {
      if (previousCatalog) {
        try {
          await rollbackPersistedCatalog(previousCatalog, orderedData, deletedSheetKeys);
        } catch (rollbackError) {
          logger.warn('[UDB-V3 Visualizer] save rollback failed:', rollbackError);
        }
      }
      throw error;
    }
  }

  async function confirmSchemaChangesIfNeeded(orderedData: Record<string, any>): Promise<boolean> {
    const bridge = getUiBridge();
    const baseData = (visualizer.templateBaseData as Record<string, any> | null)
      ?? (bridge?.runtime.services.table.getCatalog() as Record<string, any> | null);

    const destructiveSummary = collectDestructiveSchemaChanges(baseData, orderedData);
    if (destructiveSummary.sheets.length > 0 && interactions.confirmDestructiveSchemaChange) {
      const confirmed = await interactions.confirmDestructiveSchemaChange(destructiveSummary);
      if (!confirmed) return false;
    }

    const ambiguities = collectSchemaMigrationAmbiguities(baseData, orderedData);
    if (ambiguities.length > 0 && interactions.requestSchemaMigrationChoice) {
      for (const ambiguity of ambiguities) {
        const choice = await interactions.requestSchemaMigrationChoice(ambiguity);
        if (choice === null) return false;
        if (choice === 'remap_by_position') {
          const baseSheet = baseData?.[ambiguity.sheetKey] as Record<string, any> | undefined;
          const nextSheet = orderedData[ambiguity.sheetKey] as Record<string, any> | undefined;
          if (baseSheet && nextSheet) {
            remapSheetRowsByPosition(baseSheet, nextSheet);
          }
        } else if (choice === 'drop_and_add' || choice === ambiguity.rebaseChoiceId) {
          // Candidate rows already reflect the editor's splice on
          // delete/add (drop_and_add) or are authoritative as-is
          // (rebuild/rebase): keep them, the choice is still honoured
          // explicitly instead of being silently dropped.
          continue;
        } else if (!ambiguity.choices.some(entry => entry.id === choice)) {
          toastStore.error(`未知的列迁移选择：${choice}，已取消保存。`, { muteable: false });
          return false;
        }
      }
    }
    return true;
  }

  async function saveDataToCurrentMessage(): Promise<boolean> {
    return runSaving(async () => {
      if (!visualizerDraftBelongsToCurrentChat(visualizer)) {
        toastStore.error('聊天已切换，旧的可视化草稿已失效；请重新载入当前聊天后再保存。', { muteable: false });
        return false;
      }
      const deletedSheetKeys = [...new Set(
        (visualizer.deletedSheetKeys || []).filter(key => typeof key === 'string' && key.startsWith('sheet_')),
      )];
      if (deletedSheetKeys.length > 0) {
        toastStore.error('删除整张表需要连同模板一起提交；请使用「保存模板到当前聊天」完成删表。', { muteable: false });
        return false;
      }
      // AI-25: canonicalize temporary row_ids in the draft (and write them
      // back into the store) BEFORE anything is persisted.
      visualizer.replaceTemporaryRowIds();
      const orderedData = buildOrderedData(visualizer.tempData, visualizer.sheetOrder);
      replaceVisualizerTemporaryRowIds(orderedData as UnknownRecord);
      if (!(await confirmSchemaChangesIfNeeded(orderedData))) {
        return false;
      }
      const ok = await persistAllSheets(orderedData, []);
      if (!ok) return false;
      if (visualizer.tempData && orderedData['mate']) {
        visualizer.tempData['mate'] = cloneData(orderedData['mate']);
      }
      if (visualizer.lockDirty) {
        const locksOk = await saveLockDrafts(visualizer.tableLockDrafts, orderedData);
        if (!locksOk) {
          throw new Error('数据已保存，但表格锁设置保存失败；请重试保存以补存锁定设置。');
        }
      }
      await syncWorldbookAfterVisualizerSave();
      await syncVectorIndexAfterVisualizerSave({
        orderedData,
        baseData: visualizer.templateBaseData as Record<string, any> | null,
        deletedSheetKeys: [],
      });
      visualizer.markSaved('data');
      toastStore.success('数据增量已保存到当前消息。', { muteable: false });
      return true;
    });
  }

  async function saveTemplateToCurrentChat(): Promise<boolean> {
    return runSaving(async () => {
      if (!visualizerDraftBelongsToCurrentChat(visualizer)) {
        toastStore.error('聊天已切换，旧的可视化草稿已失效；请重新载入当前聊天后再保存。', { muteable: false });
        return false;
      }
      const recoveryGuard = await ensureTemplateRecoveryReady_ACU('save-template');
      if (!recoveryGuard.success) return false;
      const deletedSheetKeys = [...new Set(
        (visualizer.deletedSheetKeys || []).filter(key => typeof key === 'string' && key.startsWith('sheet_')),
      )];
      // AI-25: canonicalize temporary row_ids BEFORE persisting (both routes).
      visualizer.replaceTemporaryRowIds();
      const orderedData = buildOrderedData(visualizer.tempData, visualizer.sheetOrder);
      replaceVisualizerTemporaryRowIds(orderedData as UnknownRecord);
      if (!(await confirmSchemaChangesIfNeeded(orderedData))) {
        return false;
      }
      const ok = await persistAllSheets(orderedData, deletedSheetKeys);
      if (!ok) return false;
      if (visualizer.tempData && orderedData['mate']) {
        visualizer.tempData['mate'] = cloneData(orderedData['mate']);
      }
      // Saving the template to the current chat makes it a CHAT snapshot:
      // register the chat-level override so the UI (badge, preset lists,
      // follow-global prompts) reflects that this chat no longer simply
      // follows the global preset. TB-12: also persist the actual
      // template structure snapshot (not just the preset name string).
      const templateSnapshotJson = JSON.stringify(cloneData(orderedData));
      const overrideOk = await registerChatTemplateOverrideAfterSave(templateSnapshotJson);
      if (!overrideOk) {
        throw new Error('模板已写入当前聊天，但聊天模板覆盖登记失败；请重试保存。');
      }
      if (visualizer.lockDirty || visualizer.pendingLockChanges.length > 0) {
        const locksOk = await saveLockDrafts(visualizer.tableLockDrafts, orderedData, deletedSheetKeys);
        if (!locksOk) {
          throw new Error('模板已保存，但表格锁设置保存失败；请重试保存以补存锁定设置。');
        }
      } else if (deletedSheetKeys.length > 0) {
        const locksOk = await saveLockDrafts(visualizer.tableLockDrafts, orderedData, deletedSheetKeys);
        if (!locksOk) {
          throw new Error('模板已保存，但已删除表格的旧锁清理失败；请重试保存。');
        }
      }
      for (const deletedKey of deletedSheetKeys) {
        delete visualizer.tableLockDrafts[deletedKey];
      }
      if (deletedSheetKeys.length > 0) {
        visualizer.pendingLockChanges = visualizer.pendingLockChanges.filter(
          change => !change || typeof change !== 'object' || !deletedSheetKeys.includes(String((change as { sheetKey?: unknown }).sheetKey || '')),
        );
      }
      migrateTableApiPresetOverridesForRenames_ACU(visualizer.templateBaseData, visualizer.tempData);
      await syncWorldbookAfterVisualizerSave();
      await syncVectorIndexAfterVisualizerSave({
        orderedData,
        baseData: visualizer.templateBaseData as Record<string, any> | null,
        deletedSheetKeys,
      });
      visualizer.markSaved('template-chat');
      toastStore.success(
        deletedSheetKeys.length > 0
          ? `模板/结构已保存到当前聊天，已删除 ${deletedSheetKeys.length} 张表。`
          : '模板/结构已保存到当前聊天。',
        { muteable: false },
      );
      return true;
    });
  }

  async function saveTemplateToGlobal(): Promise<boolean> {
    return runSaving(async () => {
      if (!visualizerDraftBelongsToCurrentChat(visualizer)) {
        toastStore.error('聊天已切换，旧的可视化草稿已失效；请重新载入当前聊天后再保存。', { muteable: false });
        return false;
      }
      const recoveryGuard = await ensureTemplateRecoveryReady_ACU('save-template');
      if (!recoveryGuard.success) return false;
      const bridge = getUiBridge();
      if (!bridge) {
        toastStore.error('运行时未绑定，无法保存到全局预设。', { muteable: false });
        return false;
      }
      const settings = bridge.runtime.services.settings;
      // AI-25/AI-26: canonicalize temp row_ids and normalize mate before
      // the preset payload is built, on this route too.
      visualizer.replaceTemporaryRowIds();
      const orderedData = buildOrderedData(visualizer.tempData, visualizer.sheetOrder);
      replaceVisualizerTemporaryRowIds(orderedData as UnknownRecord);
      if (!(await confirmSchemaChangesIfNeeded(orderedData))) {
        return false;
      }
      const templateObj: Record<string, any> = {};
      for (const [key, value] of Object.entries(orderedData)) {
        if (!key.startsWith('sheet_')) {
          templateObj[key] = cloneData(value);
          continue;
        }
        const sheet = cloneData(value);
        if (Array.isArray(sheet.content) && sheet.content.length > 1) {
          sheet.content = [sheet.content[0]];
        }
        templateObj[key] = sheet;
      }
      // AI-26: the preset payload always carries the normalized mate
      // (incl. globalInjectionConfig), even if the draft's mate was partial.
      templateObj['mate'] = normalizeMateFromData(orderedData as UnknownRecord);

      // Target resolution: the draft being edited belongs to the EFFECTIVE
      // template of this chat. Under a chat override that is the override
      // preset (its name), NOT the global active preset — writing to the
      // global name would silently overwrite an unrelated library preset.
      // Only a following-global chat targets the active global preset, and
      // only then does saving also move `activeTemplatePresetName`.
      const override = readCurrentChatTemplateOverride();
      const chatOverridden = override.overridden;
      const activeName = settings.getActiveProfile().activeTemplatePresetName.trim();
      let targetName = chatOverridden ? override.presetName : activeName;
      if (!targetName) {
        const prompted = interactions.requestGlobalPresetName
          ? await interactions.requestGlobalPresetName('新模板预设')
          : null;
        if (!prompted) return false;
        targetName = prompted.trim();
      } else {
        const confirmed = interactions.confirmOverwriteGlobalPreset
          ? await interactions.confirmOverwriteGlobalPreset(targetName)
          : false;
        if (!confirmed) return false;
      }
      if (!targetName) return false;

      const templateJson = JSON.stringify(templateObj);
      const result = await settings.upsertTemplatePreset({
        name: targetName,
        templateJson,
        updatedAt: Date.now(),
      });
      if (!result.ok) {
        throw new Error(result.error || '无法写入全局预设库。');
      }
      if (!chatOverridden) {
        const activeCode = settings.getActiveIsolationCode();
        const writeResult = await settings.withWrite(draft => {
          const profile = draft.profiles[activeCode];
          if (profile) profile.activeTemplatePresetName = targetName;
        });
        if (!writeResult.ok) {
          throw new Error(writeResult.error || '全局默认模板指向更新失败。');
        }
      }
      if (visualizer.lockDirty || visualizer.pendingLockChanges.length > 0) {
        const locksOk = await saveLockDrafts(visualizer.tableLockDrafts, orderedData);
        if (!locksOk) {
          throw new Error('全局预设已保存，但表格锁设置保存失败；请重试保存以补存锁定设置。');
        }
      }
      await syncWorldbookAfterVisualizerSave();
      visualizer.recordGlobalTemplateSaved();
      toastStore.success(`模板/结构已保存到全局预设：${targetName}。`, { muteable: false });
      return true;
    });
  }

  return {
    saveDataToCurrentMessage,
    saveTemplateToCurrentChat,
    saveTemplateToGlobal,
    saveToChat: saveDataToCurrentMessage,
    saveToGlobal: saveTemplateToGlobal,
  };
}
