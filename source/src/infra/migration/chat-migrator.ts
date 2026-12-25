/**
 * infra/migration/chat-migrator.ts — Strictly read-only importer for legacy
 * `TavernDB_ACU_*` chat data across all three historical storage eras:
 *   - Era 3: `storageFrame` v2 (+ `spv79` / `compat` transition checkpoints)
 *   - Era 2: `TavernDB_ACU_IsolatedData[key]` V1 (`independentData` + `incrementalData`)
 *   - Era 1: Legacy flat fields (`TavernDB_ACU_Data`, `SummaryData`, `IndependentData`)
 *
 * Zero global mutable state, zero mutations on input `chat` arrays (safe on deeply frozen inputs).
 */

import type { ChatMessageRecord, Clock, ISqliteEngine, Logger, SqlCellValue } from '../../core/contracts';
import { NOOP_LOGGER, SYSTEM_CLOCK } from '../../core/contracts';
import {
  createEmptySheet,
  deepCloneSheet,
  deepCloneTableCatalog,
  isSheetKey,
  type GlobalInjectionConfig,
  type PlacementConfig,
  type SheetExportConfig,
  type SheetSourceData,
  type SheetUpdateConfig,
  type TableCatalog,
  type TableCellValue,
  type TableMate,
  type TableRow,
  type TableSheet,
} from '../../core/table-model';
import { normalizeSqlStructure, splitSqlStatements } from '../../core/sql-normalizer';
import { UDB_V3_FORMAT_VERSION, type UdbV3ChatMeta, type UdbV3ChatSheetGuide, type UdbV3SheetGuideEntry } from '../persistence/types';
import { extractCatalogFromSqlite, hydrateCatalogToSqlite } from '../sqlite/schema-hydrator';
import { SqliteEngine } from '../sqlite/sqlite-engine';
import {
  LEGACY_CHAT_SCOPED_CONFIG_FIELD,
  LEGACY_CHAT_SHEET_GUIDE_FIELD,
  LEGACY_CHAT_TABLE_HEADER_GUIDE_FIELD,
  LEGACY_MSG_DATA_FIELD,
  LEGACY_MSG_IDENTITY_FIELD,
  LEGACY_MSG_INDEPENDENT_DATA_FIELD,
  LEGACY_MSG_ISOLATED_DATA_FIELD,
  LEGACY_MSG_SUMMARY_DATA_FIELD,
  normalizeLegacyIsolationCode,
  type LegacyChatImportResult,
  type LegacyHeaderGuideItem,
  type LegacyImportEra,
  type LegacyImportedSlot,
  type LegacyIncrementalSheetUpdateV1,
  type LegacySheetCheckpointV2,
  type LegacySqlBindValue,
  type LegacyTransitionCheckpoint,
  type LegacyTransitionCutoff,
  type LegacyVectorEmbeddingIdentity,
  type LegacyVectorMirrorInfo,
  type LegacyVectorPackRef,
} from './legacy-types';

export interface LegacyChatImporterOptions {
  readonly createSqliteEngine?: () => ISqliteEngine;
  readonly logger?: Logger;
  readonly clock?: Clock;
}

const DEFAULT_PLACEMENT: PlacementConfig = {
  position: 'at_depth_as_system',
  depth: 2,
  order: 10000,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(obj: Readonly<Record<string, unknown>>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function safeJsonParseObject(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (isRecord(raw)) return raw;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function deepCloneJson<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      // Fallback below.
    }
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

function toCellValue(value: unknown): TableCellValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value);
}

function toTableRow(raw: unknown): TableRow {
  if (!Array.isArray(raw)) return [];
  return raw.map(toCellValue);
}

function toSqlBindParams(raw: unknown): SqlCellValue[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.map((item: unknown): SqlCellValue => {
    if (item === null || item === undefined) return null;
    if (typeof item === 'string') return item;
    if (typeof item === 'number') return Number.isFinite(item) ? item : null;
    if (typeof item === 'boolean') return item ? 1 : 0;
    return String(item);
  });
}

function normalizePlacement(raw: unknown): PlacementConfig {
  if (!isRecord(raw)) {
    return { ...DEFAULT_PLACEMENT };
  }
  return {
    position: typeof raw['position'] === 'string' && raw['position'].trim()
      ? raw['position']
      : DEFAULT_PLACEMENT.position,
    depth: Number.isFinite(Number(raw['depth'])) ? Number(raw['depth']) : DEFAULT_PLACEMENT.depth,
    order: Number.isFinite(Number(raw['order'])) ? Number(raw['order']) : DEFAULT_PLACEMENT.order,
  };
}

function normalizeGlobalInjectionConfig(raw: unknown): GlobalInjectionConfig {
  if (!isRecord(raw)) {
    return {
      readableEntryPlacement: { ...DEFAULT_PLACEMENT },
      wrapperPlacement: { ...DEFAULT_PLACEMENT },
    };
  }
  return {
    readableEntryPlacement: normalizePlacement(raw['readableEntryPlacement']),
    wrapperPlacement: normalizePlacement(raw['wrapperPlacement']),
  };
}

function normalizeMate(raw: unknown): TableMate {
  const obj = isRecord(raw) ? raw : {};
  const verNum = Number(obj['version']);
  const sentinelNum = Number(obj['updateConfigUiSentinel']);
  return {
    type: typeof obj['type'] === 'string' && obj['type'].trim() ? obj['type'] : 'chatSheets',
    version: Number.isFinite(verNum) && verNum >= 1 ? Math.trunc(verNum) : 2,
    updateConfigUiSentinel: Number.isFinite(sentinelNum) ? Math.trunc(sentinelNum) : -1,
    globalInjectionConfig: normalizeGlobalInjectionConfig(obj['globalInjectionConfig']),
  };
}

function normalizeSourceData(raw: unknown): SheetSourceData {
  const obj = isRecord(raw) ? raw : {};
  const source: SheetSourceData = {
    note: typeof obj['note'] === 'string' ? obj['note'] : '',
    initNode: typeof obj['initNode'] === 'string' ? obj['initNode'] : '',
    deleteNode: typeof obj['deleteNode'] === 'string' ? obj['deleteNode'] : '',
    updateNode: typeof obj['updateNode'] === 'string' ? obj['updateNode'] : '',
    insertNode: typeof obj['insertNode'] === 'string' ? obj['insertNode'] : '',
  };
  if (typeof obj['ddl'] === 'string' && obj['ddl'].trim()) {
    source.ddl = obj['ddl'];
  }
  if (Array.isArray(obj['hiddenPhysicalColumns'])) {
    source.hiddenPhysicalColumns = obj['hiddenPhysicalColumns'].filter((c): c is string => typeof c === 'string');
  }
  if (Array.isArray(obj['tableAliases'])) {
    source.tableAliases = obj['tableAliases'].filter((c): c is string => typeof c === 'string');
  }
  if (isRecord(obj['columnAliases'])) {
    const aliases: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(obj['columnAliases'])) {
      if (Array.isArray(v)) {
        aliases[k] = v.filter((c): c is string => typeof c === 'string');
      }
    }
    source.columnAliases = aliases;
  }
  return source;
}

function normalizeUpdateConfig(raw: unknown): SheetUpdateConfig {
  const obj = isRecord(raw) ? raw : {};
  const numOr = (val: unknown, fallback: number): number => {
    const n = Number(val);
    return Number.isFinite(n) ? n : fallback;
  };
  const cfg: SheetUpdateConfig = {
    uiSentinel: numOr(obj['uiSentinel'], -1),
    contextDepth: numOr(obj['contextDepth'], -1),
    updateFrequency: numOr(obj['updateFrequency'], -1),
    batchSize: numOr(obj['batchSize'], -1),
    skipFloors: numOr(obj['skipFloors'], -1),
  };
  if (typeof obj['sendRowsSqlTemplate'] === 'string') {
    cfg.sendRowsSqlTemplate = obj['sendRowsSqlTemplate'];
  }
  return cfg;
}

function normalizeExportConfig(raw: unknown, fallbackName: string): SheetExportConfig {
  const obj = isRecord(raw) ? raw : {};
  const extraModes: Record<string, string> = {};
  if (isRecord(obj['extraIndexColumnModes'])) {
    for (const [k, v] of Object.entries(obj['extraIndexColumnModes'])) {
      if (typeof v === 'string') extraModes[k] = v;
    }
  }
  const cfg: SheetExportConfig = {
    enabled: Boolean(obj['enabled']),
    splitByRow: Boolean(obj['splitByRow']),
    entryName: typeof obj['entryName'] === 'string' && obj['entryName'].trim() ? obj['entryName'] : fallbackName,
    entryType: typeof obj['entryType'] === 'string' && obj['entryType'].trim() ? obj['entryType'] : 'constant',
    keywords: typeof obj['keywords'] === 'string' ? obj['keywords'] : '',
    preventRecursion: obj['preventRecursion'] === undefined ? true : Boolean(obj['preventRecursion']),
    injectionTemplate: typeof obj['injectionTemplate'] === 'string' ? obj['injectionTemplate'] : '',
    extraIndexEnabled: Boolean(obj['extraIndexEnabled']),
    extraIndexEntryName: typeof obj['extraIndexEntryName'] === 'string' ? obj['extraIndexEntryName'] : '',
    extraIndexColumns: Array.isArray(obj['extraIndexColumns'])
      ? obj['extraIndexColumns'].filter((c): c is string => typeof c === 'string')
      : [],
    extraIndexColumnModes: extraModes,
    extraIndexInjectionTemplate: typeof obj['extraIndexInjectionTemplate'] === 'string' ? obj['extraIndexInjectionTemplate'] : '',
    entryPlacement: normalizePlacement(obj['entryPlacement']),
    extraIndexPlacement: normalizePlacement(obj['extraIndexPlacement']),
    fixedEntryPlacement: normalizePlacement(obj['fixedEntryPlacement']),
    fixedIndexPlacement: normalizePlacement(obj['fixedIndexPlacement']),
  };
  if (typeof obj['sqlInjectionTemplate'] === 'string') {
    cfg.sqlInjectionTemplate = obj['sqlInjectionTemplate'];
  }
  if (typeof obj['injectIntoWorldbook'] === 'boolean') {
    cfg.injectIntoWorldbook = obj['injectIntoWorldbook'];
  }
  return cfg;
}

function normalizeSheet(sheetKey: string, raw: unknown, fallbackOrderNo = 0): TableSheet | null {
  if (!isRecord(raw)) return null;
  const uid = typeof raw['uid'] === 'string' && raw['uid'].trim() ? raw['uid'] : sheetKey;
  const name = typeof raw['name'] === 'string' && raw['name'].trim() ? raw['name'] : sheetKey;
  const rawOrder = Number(raw['orderNo']);
  const orderNo = Number.isFinite(rawOrder) ? rawOrder : fallbackOrderNo;

  const rawContent = raw['content'];
  const content: TableRow[] = Array.isArray(rawContent) && rawContent.length > 0
    ? rawContent.map(toTableRow)
    : [['row_id']];
  if (content[0] && content[0].length === 0) {
    content[0] = ['row_id'];
  }

  const sheet: TableSheet = {
    uid,
    name,
    sourceData: normalizeSourceData(raw['sourceData']),
    content,
    updateConfig: normalizeUpdateConfig(raw['updateConfig']),
    exportConfig: normalizeExportConfig(raw['exportConfig'], name),
    orderNo,
  };

  const rawSeedRows = Array.isArray(raw['seedRows'])
    ? raw['seedRows']
    : Array.isArray(raw['_seedRows'])
      ? raw['_seedRows']
      : null;
  if (rawSeedRows) {
    sheet.seedRows = rawSeedRows.map(toTableRow);
  }

  return sheet;
}

function normalizeCatalog(raw: unknown): TableCatalog | null {
  if (!isRecord(raw)) return null;
  const catalog: TableCatalog = {
    mate: normalizeMate(raw['mate']),
  };
  let sheetIdx = 0;
  for (const key of Object.keys(raw)) {
    if (!isSheetKey(key)) continue;
    const sheet = normalizeSheet(key, raw[key], sheetIdx);
    if (sheet) {
      catalog[key] = sheet;
      sheetIdx += 1;
    }
  }
  return catalog;
}

function ensureCatalogOrderNo(catalog: TableCatalog): TableCatalog {
  const keys = Object.keys(catalog).filter(isSheetKey);
  keys.forEach((key, idx) => {
    const entry = catalog[key];
    if (entry && typeof entry === 'object' && 'content' in entry) {
      const sheet = entry as TableSheet;
      if (!Number.isFinite(sheet.orderNo)) {
        sheet.orderNo = idx;
      }
    }
  });
  return catalog;
}

function getSheetFromCatalog(catalog: TableCatalog, sheetKey: string): TableSheet | null {
  const entry = catalog[sheetKey];
  if (entry && typeof entry === 'object' && 'content' in entry) {
    return entry as TableSheet;
  }
  return null;
}

function parseIsolatedContainer(msg: ChatMessageRecord | undefined): Record<string, unknown> | null {
  if (!msg) return null;
  return safeJsonParseObject(msg[LEGACY_MSG_ISOLATED_DATA_FIELD]);
}

function readTagDataForKey(msg: ChatMessageRecord | undefined, isolationKey: string): Record<string, unknown> | null {
  const container = parseIsolatedContainer(msg);
  if (!container || !hasOwn(container, isolationKey)) return null;
  const slot = container[isolationKey];
  return isRecord(slot) ? slot : null;
}

function isV2StorageFrame(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  if (value['version'] !== 2) return false;
  const logEntries = value['logEntries'];
  return Array.isArray(logEntries) || isRecord(logEntries);
}

function compareCutoffs(a: LegacyTransitionCutoff, b: LegacyTransitionCutoff): number {
  if (a.messageIndex !== b.messageIndex) return a.messageIndex - b.messageIndex;
  if (a.seq !== b.seq) return a.seq - b.seq;
  return a.operationIndex - b.operationIndex;
}

function isValidTransitionCheckpoint(raw: unknown): raw is LegacyTransitionCheckpoint {
  if (!isRecord(raw)) return false;
  const kind = raw['kind'];
  if (kind !== 'spv79_duplicate_row_id_transition' && kind !== 'compat_replay_transition') {
    return false;
  }
  if (raw['version'] !== 1) return false;
  if (!isRecord(raw['data'])) return false;
  const cutoff = raw['cutoff'];
  if (!isRecord(cutoff)) return false;
  if (
    !Number.isInteger(cutoff['messageIndex']) || Number(cutoff['messageIndex']) < 0 ||
    !Number.isInteger(cutoff['seq']) || Number(cutoff['seq']) < 0 ||
    !Number.isInteger(cutoff['operationIndex']) || Number(cutoff['operationIndex']) < -1
  ) {
    return false;
  }
  return true;
}

function isOperationAfterCutoff(
  messageIndex: number,
  seq: number,
  operationIndex: number,
  cutoff: LegacyTransitionCutoff | null,
): boolean {
  if (!cutoff) return true;
  return compareCutoffs({ messageIndex, seq, operationIndex }, cutoff) > 0;
}

function isEntryAfterCutoff(
  messageIndex: number,
  seq: number,
  cutoff: LegacyTransitionCutoff | null,
): boolean {
  if (!cutoff) return true;
  if (messageIndex !== cutoff.messageIndex) return messageIndex > cutoff.messageIndex;
  return seq >= cutoff.seq;
}

function extractPackRefs(raw: unknown): LegacyVectorPackRef[] {
  if (!Array.isArray(raw)) return [];
  const refs: LegacyVectorPackRef[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const packHash = typeof item['packHash'] === 'string'
      ? item['packHash']
      : typeof item['checksum'] === 'string'
        ? item['checksum']
        : '';
    const path = typeof item['path'] === 'string' ? item['path'] : '';
    const chunkCount = Number.isFinite(Number(item['chunkCount'])) ? Number(item['chunkCount']) : 0;
    const byteLength = Number.isFinite(Number(item['byteLength']))
      ? Number(item['byteLength'])
      : Number.isFinite(Number(item['byteSize']))
        ? Number(item['byteSize'])
        : 0;
    if (packHash || path) {
      refs.push({ packHash, path, chunkCount, byteLength });
    }
  }
  return refs;
}

function extractEmbeddingIdentity(raw: unknown): LegacyVectorEmbeddingIdentity | undefined {
  if (!isRecord(raw)) return undefined;
  const out: {
    endpointFingerprint?: string;
    model?: string;
    dimension?: number;
    sourceTextVersion?: number;
  } = {};
  if (typeof raw['endpointFingerprint'] === 'string') out.endpointFingerprint = raw['endpointFingerprint'];
  if (typeof raw['model'] === 'string') out.model = raw['model'];
  if (Number.isFinite(Number(raw['dimension']))) out.dimension = Number(raw['dimension']);
  if (Number.isFinite(Number(raw['sourceTextVersion']))) out.sourceTextVersion = Number(raw['sourceTextVersion']);
  return Object.keys(out).length > 0 ? out : undefined;
}

function extractVectorMirrorFromFrame(
  frame: Record<string, unknown>,
  messageIndex: number,
  previous: LegacyVectorMirrorInfo | null,
): LegacyVectorMirrorInfo | null {
  const mirrorFrame = frame['summaryVectorIndexFrame'];
  if (!isRecord(mirrorFrame)) return previous;

  const sourceTableKey = typeof mirrorFrame['sourceTableKey'] === 'string' ? mirrorFrame['sourceTableKey'] : '';
  const checkpoint = isRecord(mirrorFrame['checkpoint']) ? mirrorFrame['checkpoint'] : null;
  const logEntries = Array.isArray(mirrorFrame['logEntries']) ? mirrorFrame['logEntries'] : [];

  const packRefsMap = new Map<string, LegacyVectorPackRef>();
  const addPackRefs = (refs: readonly LegacyVectorPackRef[]): void => {
    for (const ref of refs) {
      const key = ref.packHash || ref.path;
      if (key && !packRefsMap.has(key)) {
        packRefsMap.set(key, ref);
      }
    }
  };

  if (checkpoint) {
    addPackRefs(extractPackRefs(checkpoint['packRefs']));
    for (const entry of logEntries) {
      if (isRecord(entry)) {
        addPackRefs(extractPackRefs(entry['packRefs']));
      }
    }
    const manifestRef = isRecord(checkpoint['manifestRef']) ? checkpoint['manifestRef'] : null;
    const result: LegacyVectorMirrorInfo = {
      kind: 'v2_frame_mirror',
      sourceTableKey: sourceTableKey || (typeof checkpoint['sourceTableKey'] === 'string' ? checkpoint['sourceTableKey'] : ''),
      sourceMessageIndex: messageIndex,
      packRefs: Array.from(packRefsMap.values()),
      logEntryCount: logEntries.length,
    };
    const mutable = result as {
      vectorRevision?: string;
      manifestHash?: string;
      manifestPath?: string;
      manifestByteLength?: number;
      rowCount?: number;
      embedding?: LegacyVectorEmbeddingIdentity;
    };
    if (typeof checkpoint['vectorRevision'] === 'string') mutable.vectorRevision = checkpoint['vectorRevision'];
    if (manifestRef && typeof manifestRef['manifestHash'] === 'string') mutable.manifestHash = manifestRef['manifestHash'];
    if (manifestRef && typeof manifestRef['path'] === 'string') mutable.manifestPath = manifestRef['path'];
    if (manifestRef && Number.isFinite(Number(manifestRef['byteLength']))) {
      mutable.manifestByteLength = Number(manifestRef['byteLength']);
    }
    if (Number.isFinite(Number(checkpoint['rowCount']))) mutable.rowCount = Number(checkpoint['rowCount']);
    const embedding = extractEmbeddingIdentity(checkpoint['embedding']);
    if (embedding) mutable.embedding = embedding;
    return result;
  }

  // Delta-only mirror frame: merge packRefs onto previous mirror info when compatible.
  if (previous && previous.kind === 'v2_frame_mirror') {
    addPackRefs(previous.packRefs);
    for (const entry of logEntries) {
      if (isRecord(entry)) {
        addPackRefs(extractPackRefs(entry['packRefs']));
      }
    }
    return {
      ...previous,
      sourceMessageIndex: messageIndex,
      sourceTableKey: sourceTableKey || previous.sourceTableKey,
      logEntryCount: (previous.logEntryCount ?? 0) + logEntries.length,
      packRefs: Array.from(packRefsMap.values()),
    };
  }

  for (const entry of logEntries) {
    if (isRecord(entry)) {
      addPackRefs(extractPackRefs(entry['packRefs']));
    }
  }
  return {
    kind: 'v2_frame_mirror',
    sourceTableKey,
    sourceMessageIndex: messageIndex,
    logEntryCount: logEntries.length,
    packRefs: Array.from(packRefsMap.values()),
  };
}

function extractLegacyVectorFallbackFromTag(
  tagData: Record<string, unknown>,
  messageIndex: number,
  previous: LegacyVectorMirrorInfo | null,
): LegacyVectorMirrorInfo | null {
  if (previous && previous.kind === 'v2_frame_mirror') {
    return previous;
  }
  const manifest = tagData['summaryVectorIndexManifest'];
  if (isRecord(manifest)) {
    const sourceTableKey = typeof manifest['sourceTableKey'] === 'string'
      ? manifest['sourceTableKey']
      : typeof manifest['tableKey'] === 'string'
        ? manifest['tableKey']
        : '';
    return {
      kind: 'legacy_manifest',
      sourceTableKey,
      sourceMessageIndex: messageIndex,
      packRefs: extractPackRefs(manifest['packRefs'] ?? (isRecord(manifest['contentAddressed']) ? manifest['contentAddressed']['packRefs'] : undefined)),
      rawLegacyPayload: deepCloneJson(manifest),
    };
  }
  const state = tagData['summaryVectorIndexState'];
  if (isRecord(state)) {
    const sourceTableKey = typeof state['sourceTableKey'] === 'string'
      ? state['sourceTableKey']
      : typeof state['tableKey'] === 'string'
        ? state['tableKey']
        : '';
    return {
      kind: 'legacy_state',
      sourceTableKey,
      sourceMessageIndex: messageIndex,
      packRefs: extractPackRefs(state['packRefs']),
      rawLegacyPayload: deepCloneJson(state),
    };
  }
  return previous;
}

function applyRowUpsert(sheet: TableSheet, rowId: string, cells: readonly TableCellValue[]): void {
  const rowCopy = cells.slice();
  if (rowCopy.length === 0) {
    rowCopy.push(rowId);
  }
  for (let i = 1; i < sheet.content.length; i += 1) {
    const existing = sheet.content[i];
    if (existing && String(existing[0] ?? '') === rowId) {
      sheet.content[i] = rowCopy;
      return;
    }
  }
  sheet.content.push(rowCopy);
}

function applyRowDelete(sheet: TableSheet, rowId: string): void {
  const next: TableRow[] = [];
  if (sheet.content[0]) {
    next.push(sheet.content[0]);
  }
  for (let i = 1; i < sheet.content.length; i += 1) {
    const existing = sheet.content[i];
    if (!existing) continue;
    if (String(existing[0] ?? '') !== rowId) {
      next.push(existing);
    }
  }
  sheet.content = next;
}

function applyMetaUpdate(
  sheet: TableSheet,
  meta: Readonly<Record<string, unknown>>,
  warnings: string[],
  sheetKey: string,
): void {
  if (typeof meta['name'] === 'string' && meta['name'].trim()) {
    sheet.name = meta['name'];
  }
  if (Number.isFinite(Number(meta['orderNo']))) {
    sheet.orderNo = Number(meta['orderNo']);
  }
  if (isRecord(meta['updateConfig'])) {
    sheet.updateConfig = normalizeUpdateConfig({ ...sheet.updateConfig, ...meta['updateConfig'] });
  }
  if (isRecord(meta['exportConfig'])) {
    sheet.exportConfig = normalizeExportConfig({ ...sheet.exportConfig, ...meta['exportConfig'] }, sheet.name);
  }
  if (isRecord(meta['sourceData'])) {
    const patch = { ...meta['sourceData'] };
    if (hasOwn(patch, 'ddl')) {
      warnings.push(`Legacy meta_update for "${sheetKey}" carried sourceData.ddl; applying defensively.`);
    }
    sheet.sourceData = normalizeSourceData({ ...sheet.sourceData, ...patch });
  }
}

function evaluateDefaultLiteral(raw: unknown): TableCellValue {
  if (!isRecord(raw)) return null;
  const kind = raw['kind'];
  if (kind === 'null') return null;
  if (kind === 'integer' || kind === 'real') {
    const num = Number(raw['value']);
    return Number.isFinite(num) ? num : null;
  }
  if (kind === 'string' || kind === 'blob') {
    return typeof raw['value'] === 'string' ? raw['value'] : String(raw['value'] ?? '');
  }
  if (kind === 'boolean') {
    return raw['value'] ? 1 : 0;
  }
  return null;
}

function applySchemaMigrationOp(
  catalog: TableCatalog,
  op: Readonly<Record<string, unknown>>,
  warnings: string[],
): void {
  const sheetKey = typeof op['sheetKey'] === 'string' ? op['sheetKey'] : '';
  const sheet = sheetKey ? getSheetFromCatalog(catalog, sheetKey) : null;
  if (!sheet) {
    warnings.push(`Skipping sheet_schema_migrate for missing sheet "${sheetKey}".`);
    return;
  }

  const targetSchema = isRecord(op['targetSchema']) ? op['targetSchema'] : null;
  if (!targetSchema) {
    warnings.push(`Skipping sheet_schema_migrate for "${sheetKey}": missing targetSchema.`);
    return;
  }

  const beforeSchema = isRecord(op['beforeSchema']) ? op['beforeSchema'] : null;
  const targetHeaders = Array.isArray(targetSchema['headers']) ? targetSchema['headers'].map(toCellValue) : null;
  const targetDdl = typeof targetSchema['ddl'] === 'string' && targetSchema['ddl'].trim() ? targetSchema['ddl'] : undefined;

  const beforeColumns = beforeSchema && Array.isArray(beforeSchema['columns'])
    ? beforeSchema['columns'].filter(isRecord)
    : [];
  const targetColumns = Array.isArray(targetSchema['columns'])
    ? targetSchema['columns'].filter(isRecord)
    : [];

  const beforeIndexByPhysical = new Map<string, number>();
  beforeColumns.forEach((col, fallbackIdx) => {
    const pName = typeof col['physicalName'] === 'string' ? col['physicalName'] : '';
    const idx = Number.isInteger(col['index']) ? Number(col['index']) : fallbackIdx;
    if (pName) beforeIndexByPhysical.set(pName, idx);
  });

  const contractVersion = Number(op['contractVersion'] ?? 1);
  const oldRows = sheet.content.slice(1);
  const nextWidth = targetHeaders ? targetHeaders.length : targetColumns.length;

  if (contractVersion === 2 && targetColumns.length > 0) {
    const mappingToFrom = new Map<string, string>();
    if (Array.isArray(op['physicalColumnMappings'])) {
      for (const m of op['physicalColumnMappings']) {
        if (!isRecord(m)) continue;
        const fromName = typeof m['fromPhysicalName'] === 'string' ? m['fromPhysicalName'] : '';
        const toName = typeof m['toPhysicalName'] === 'string' ? m['toPhysicalName'] : '';
        if (fromName && toName) mappingToFrom.set(toName, fromName);
      }
    }

    const fills = isRecord(op['fills']) ? op['fills'] : {};
    const conversionsByTo = new Map<string, string>();
    if (Array.isArray(op['conversions'])) {
      for (const conv of op['conversions']) {
        if (!isRecord(conv)) continue;
        const toName = typeof conv['toPhysicalName'] === 'string' ? conv['toPhysicalName'] : '';
        const policy = isRecord(conv['policy']) && typeof conv['policy']['kind'] === 'string'
          ? conv['policy']['kind']
          : 'identity';
        if (toName) conversionsByTo.set(toName, policy);
      }
    }

    const migratedRows: TableRow[] = oldRows.map(oldRow => {
      const nextRow: TableRow = new Array<TableCellValue>(nextWidth).fill(null);
      targetColumns.forEach((col, fallbackIdx) => {
        const toPhysical = typeof col['physicalName'] === 'string' ? col['physicalName'] : '';
        const targetIdx = Number.isInteger(col['index']) ? Number(col['index']) : fallbackIdx;
        const fromPhysical = mappingToFrom.get(toPhysical) ?? toPhysical;
        const sourceIdx = beforeIndexByPhysical.get(fromPhysical);
        let value: TableCellValue = sourceIdx !== undefined ? (oldRow[sourceIdx] ?? null) : null;

        if (sourceIdx === undefined && toPhysical && hasOwn(fills, toPhysical)) {
          const fill = fills[toPhysical];
          if (isRecord(fill)) {
            value = evaluateDefaultLiteral(fill['literal']);
          }
        }

        const policy = conversionsByTo.get(toPhysical);
        if (policy === 'stringify' && value !== null) {
          value = String(value);
        } else if (policy === 'integer_strict' && value !== null) {
          const n = Number(value);
          value = Number.isInteger(n) ? n : value;
        } else if (policy === 'real_strict' && value !== null) {
          const n = Number(value);
          value = Number.isFinite(n) ? n : value;
        }

        if (targetIdx >= 0 && targetIdx < nextRow.length) {
          nextRow[targetIdx] = value;
        }
      });
      return nextRow;
    });

    sheet.content = [
      targetHeaders ?? (sheet.content[0] ? sheet.content[0].slice() : ['row_id']),
      ...migratedRows,
    ];
  } else if (Array.isArray(op['columnChanges']) && op['columnChanges'].length > 0) {
    // Contract v1: apply add / drop / rename_display changes sequentially
    const headerRow = (sheet.content[0] ? sheet.content[0].slice() : ['row_id']);
    const dataRows = oldRows.map(r => r.slice());
    for (const change of op['columnChanges']) {
      if (!isRecord(change)) continue;
      const kind = change['kind'];
      const idx = Number.isInteger(change['index']) ? Number(change['index']) : -1;
      if (kind === 'rename_display') {
        const toHeader = typeof change['toHeader'] === 'string' ? change['toHeader'] : null;
        if (toHeader !== null) {
          const targetIdx = idx >= 0 ? idx : headerRow.findIndex(h => h === change['fromHeader']);
          if (targetIdx >= 0 && targetIdx < headerRow.length) {
            headerRow[targetIdx] = toHeader;
          }
        }
      } else if (kind === 'add') {
        const newHeader = typeof change['header'] === 'string' ? change['header'] : '';
        const insertAt = idx >= 0 ? Math.min(idx, headerRow.length) : headerRow.length;
        headerRow.splice(insertAt, 0, newHeader);
        for (const row of dataRows) {
          row.splice(insertAt, 0, null);
        }
      } else if (kind === 'drop') {
        if (idx >= 0 && idx < headerRow.length) {
          headerRow.splice(idx, 1);
          for (const row of dataRows) {
            if (idx < row.length) row.splice(idx, 1);
          }
        }
      }
    }
    sheet.content = [
      targetHeaders ?? headerRow,
      ...dataRows,
    ];
  } else if (targetHeaders) {
    sheet.content = [targetHeaders, ...oldRows];
  }

  if (targetDdl !== undefined) {
    sheet.sourceData.ddl = targetDdl;
  }
}

function normalizeLogEntries(raw: unknown): { entries: Record<string, unknown>[]; wasSingleton: boolean } {
  if (Array.isArray(raw)) {
    return { entries: raw.filter(isRecord), wasSingleton: false };
  }
  if (isRecord(raw)) {
    return { entries: [raw], wasSingleton: true };
  }
  return { entries: [], wasSingleton: false };
}

function hasAnySheet(catalog: TableCatalog | null): boolean {
  if (!catalog) return false;
  return Object.keys(catalog).some(isSheetKey);
}

function normalizeGuideSheetEntry(sheetKey: string, raw: unknown, fallbackOrderNo: number): UdbV3SheetGuideEntry | null {
  const sheet = normalizeSheet(sheetKey, raw, fallbackOrderNo);
  if (!sheet) return null;
  const headers = sheet.content[0] ? sheet.content[0].slice() : ['row_id'];
  return {
    sheetKey,
    uid: sheet.uid,
    name: sheet.name,
    orderNo: sheet.orderNo,
    headers,
    sourceData: sheet.sourceData,
    updateConfig: sheet.updateConfig,
    exportConfig: sheet.exportConfig,
    ...(sheet.seedRows !== undefined ? { seedRows: sheet.seedRows.map(r => r.slice()) } : {}),
    ...(sheet.sourceData.ddl !== undefined ? { ddl: sheet.sourceData.ddl } : {}),
  };
}

function extractSeedRowsMap(catalog: TableCatalog): Map<string, TableRow[]> {
  const map = new Map<string, TableRow[]>();
  for (const key of Object.keys(catalog)) {
    if (!isSheetKey(key)) continue;
    const sheet = getSheetFromCatalog(catalog, key);
    if (sheet && sheet.seedRows !== undefined) {
      map.set(key, sheet.seedRows.map(r => r.slice()));
    }
  }
  return map;
}

function restoreSeedRowsMap(catalog: TableCatalog, seedRowsMap: ReadonlyMap<string, TableRow[]>): void {
  for (const [key, seedRows] of seedRowsMap) {
    const sheet = getSheetFromCatalog(catalog, key);
    if (sheet && sheet.seedRows === undefined) {
      sheet.seedRows = seedRows.map(r => r.slice());
    }
  }
}

function applyIncrementalSheetUpdate(
  sheet: TableSheet,
  update: LegacyIncrementalSheetUpdateV1,
  sheetKey: string,
  warnings: string[],
): void {
  if (update.metaChanged && isRecord(update.metaChanged)) {
    applyMetaUpdate(sheet, update.metaChanged, warnings, sheetKey);
  }
  if (!Array.isArray(update.rowDeltas)) return;
  for (const rd of update.rowDeltas) {
    if (!isRecord(rd)) continue;
    const rowId = String(rd['row_id'] ?? '');
    if (rd['op'] === 'delete') {
      applyRowDelete(sheet, rowId);
    } else if (rd['op'] === 'upsert') {
      const cells = Array.isArray(rd['cells']) ? rd['cells'].map(toCellValue) : [rowId];
      applyRowUpsert(sheet, rowId, cells);
    }
  }
}

function extractPerSheetCheckpoints(frame: Record<string, unknown>): LegacySheetCheckpointV2[] {
  const raw = frame['perSheetCheckpoints'];
  if (!isRecord(raw)) return [];
  const results: LegacySheetCheckpointV2[] = [];
  for (const [fallbackKey, value] of Object.entries(raw)) {
    if (!isRecord(value) || value['kind'] !== 'sheet_full' || !isRecord(value['data'])) continue;
    const sheetKey = typeof value['sheetKey'] === 'string' && isSheetKey(value['sheetKey'])
      ? value['sheetKey']
      : fallbackKey;
    if (!isSheetKey(sheetKey)) continue;
    const cp: {
      kind: 'sheet_full';
      sheetKey: string;
      data: Readonly<Record<string, unknown>>;
      createdAt?: number;
      reason?: string;
      timeline?: {
        kind: 'sheet_introduction' | 'sheet_rebase' | 'sheet_reveal' | 'sheet_hide';
        activateAtMessageIndex: number;
        afterSeq: number;
      };
    } = {
      kind: 'sheet_full',
      sheetKey,
      data: value['data'],
    };
    if (Number.isFinite(Number(value['createdAt']))) cp.createdAt = Number(value['createdAt']);
    if (typeof value['reason'] === 'string') cp.reason = value['reason'];
    if (isRecord(value['timeline'])) {
      const tKind = value['timeline']['kind'];
      if (
        tKind === 'sheet_introduction' ||
        tKind === 'sheet_rebase' ||
        tKind === 'sheet_reveal' ||
        tKind === 'sheet_hide'
      ) {
        const activateAt = Number(value['timeline']['activateAtMessageIndex']);
        const afterSeq = Number(value['timeline']['afterSeq']);
        if (Number.isInteger(activateAt) && Number.isInteger(afterSeq)) {
          cp.timeline = {
            kind: tKind,
            activateAtMessageIndex: activateAt,
            afterSeq,
          };
        }
      }
    }
    results.push(cp);
  }
  return results;
}

function applyPerSheetCheckpoint(catalog: TableCatalog, cp: LegacySheetCheckpointV2, warnings: string[]): void {
  if (cp.timeline?.kind === 'sheet_hide') {
    delete catalog[cp.sheetKey];
    return;
  }
  const sheet = normalizeSheet(cp.sheetKey, cp.data, Object.keys(catalog).filter(isSheetKey).length);
  if (!sheet) {
    warnings.push(`Failed to normalize perSheetCheckpoint for "${cp.sheetKey}".`);
    return;
  }
  catalog[cp.sheetKey] = sheet;
}

function getChatMetadataOwnerField(field: string): string {
  return `${field}__chatId`;
}

function shouldUseChatMetadataField(
  chatMetadata: Record<string, unknown> | null | undefined,
  field: string,
  activeChatId: string | null | undefined,
): Record<string, unknown> | null {
  if (!chatMetadata || !isRecord(chatMetadata)) return null;
  const container = safeJsonParseObject(chatMetadata[field]);
  if (!container) return null;
  const normalizedActiveId = typeof activeChatId === 'string' ? activeChatId.trim() : '';
  if (!normalizedActiveId) return container;
  const ownerRaw = chatMetadata[getChatMetadataOwnerField(field)];
  const owner = typeof ownerRaw === 'string' ? ownerRaw.trim() : String(ownerRaw ?? '').trim();
  if (owner && owner !== normalizedActiveId) {
    return null;
  }
  return container;
}

function mergeObjectSlots(
  target: Record<string, unknown>,
  fallback: Readonly<Record<string, unknown>>,
): void {
  for (const [key, value] of Object.entries(fallback)) {
    if (!hasOwn(target, key)) {
      target[key] = deepCloneJson(value);
    }
  }
}

function mergeLegacyScopedConfigContainers(
  metadataContainer: Record<string, unknown> | null,
  legacyContainer: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!metadataContainer && !legacyContainer) return null;
  if (!metadataContainer) return deepCloneJson(legacyContainer);
  if (!legacyContainer) return deepCloneJson(metadataContainer);

  const merged = deepCloneJson(metadataContainer);
  for (const [key, value] of Object.entries(legacyContainer)) {
    if (key === 'version') continue;
    const targetValue = merged[key];
    if (isRecord(value) && isRecord(targetValue)) {
      mergeObjectSlots(targetValue, value);
    } else if (!hasOwn(merged, key)) {
      merged[key] = deepCloneJson(value);
    }
  }
  return merged;
}

function mergeLegacyGuideContainers(
  metadataContainer: Record<string, unknown> | null,
  legacyContainer: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!metadataContainer && !legacyContainer) return null;
  if (!metadataContainer) return deepCloneJson(legacyContainer);
  if (!legacyContainer) return deepCloneJson(metadataContainer);

  const merged = deepCloneJson(metadataContainer);
  const legacyTags = legacyContainer['tags'];
  if (isRecord(legacyTags)) {
    if (!isRecord(merged['tags'])) {
      merged['tags'] = {};
    }
    mergeObjectSlots(merged['tags'] as Record<string, unknown>, legacyTags);
  }
  return merged;
}

/**
 * Strictly read-only importer for all legacy `TavernDB_ACU_*` chat formats.
 */
export class LegacyChatImporter {
  private readonly createSqliteEngine: () => ISqliteEngine;
  private readonly logger: Logger;
  private readonly clock: Clock;

  constructor(options: LegacyChatImporterOptions = {}) {
    this.createSqliteEngine = options.createSqliteEngine ?? (() => new SqliteEngine({ logger: options.logger ?? NOOP_LOGGER }));
    this.logger = options.logger ?? NOOP_LOGGER;
    this.clock = options.clock ?? SYSTEM_CLOCK;
  }

  hasLegacyChatData(
    chat: readonly ChatMessageRecord[],
    chatMetadata?: Record<string, unknown> | null,
    activeChatId?: string | null,
  ): boolean {
    if (
      shouldUseChatMetadataField(chatMetadata, LEGACY_CHAT_SCOPED_CONFIG_FIELD, activeChatId) ||
      shouldUseChatMetadataField(chatMetadata, LEGACY_CHAT_SHEET_GUIDE_FIELD, activeChatId) ||
      shouldUseChatMetadataField(chatMetadata, LEGACY_CHAT_TABLE_HEADER_GUIDE_FIELD, activeChatId)
    ) {
      return true;
    }
    if (!Array.isArray(chat) || chat.length === 0) return false;
    const first = chat[0];
    if (first && isRecord(first)) {
      if (
        safeJsonParseObject(first[LEGACY_CHAT_SCOPED_CONFIG_FIELD]) ||
        safeJsonParseObject(first[LEGACY_CHAT_SHEET_GUIDE_FIELD]) ||
        safeJsonParseObject(first[LEGACY_CHAT_TABLE_HEADER_GUIDE_FIELD])
      ) {
        return true;
      }
    }
    for (const msg of chat) {
      if (!msg || !isRecord(msg)) continue;
      if (parseIsolatedContainer(msg)) return true;
      if (isRecord(msg[LEGACY_MSG_INDEPENDENT_DATA_FIELD])) return true;
      if (isRecord(msg[LEGACY_MSG_DATA_FIELD])) return true;
      if (isRecord(msg[LEGACY_MSG_SUMMARY_DATA_FIELD])) return true;
    }
    return false;
  }

  listLegacyIsolationKeys(chat: readonly ChatMessageRecord[]): string[] {
    if (!Array.isArray(chat) || chat.length === 0) return [];
    const seen = new Set<string>();
    const result: string[] = [];
    const add = (key: unknown): void => {
      const normalized = normalizeLegacyIsolationCode(key);
      if (!seen.has(normalized)) {
        seen.add(normalized);
        result.push(normalized);
      }
    };

    for (const msg of chat) {
      if (!msg || !isRecord(msg)) continue;

      const isolated = parseIsolatedContainer(msg);
      if (isolated) {
        for (const key of Object.keys(isolated)) {
          if (isRecord(isolated[key])) {
            add(key);
          }
        }
      }

      const hasFlatData =
        isRecord(msg[LEGACY_MSG_INDEPENDENT_DATA_FIELD]) ||
        isRecord(msg[LEGACY_MSG_DATA_FIELD]) ||
        isRecord(msg[LEGACY_MSG_SUMMARY_DATA_FIELD]);
      if (hasFlatData) {
        add(msg[LEGACY_MSG_IDENTITY_FIELD]);
      }
    }

    result.sort((a, b) => a.localeCompare(b));
    return result;
  }

  extractLegacyChatMeta(
    chat: readonly ChatMessageRecord[],
    chatMetadata?: Record<string, unknown> | null,
    activeChatId?: string | null,
  ): UdbV3ChatMeta | null {
    const first = Array.isArray(chat) && chat.length > 0 && isRecord(chat[0]) ? chat[0] : null;

    const metaScoped = shouldUseChatMetadataField(chatMetadata, LEGACY_CHAT_SCOPED_CONFIG_FIELD, activeChatId);
    const metaGuide = shouldUseChatMetadataField(chatMetadata, LEGACY_CHAT_SHEET_GUIDE_FIELD, activeChatId);
    const metaHeaderGuide = shouldUseChatMetadataField(chatMetadata, LEGACY_CHAT_TABLE_HEADER_GUIDE_FIELD, activeChatId);

    const legacyScoped = first ? safeJsonParseObject(first[LEGACY_CHAT_SCOPED_CONFIG_FIELD]) : null;
    const legacyGuide = first ? safeJsonParseObject(first[LEGACY_CHAT_SHEET_GUIDE_FIELD]) : null;
    const legacyHeaderGuide = first ? safeJsonParseObject(first[LEGACY_CHAT_TABLE_HEADER_GUIDE_FIELD]) : null;

    // Metadata is authoritative; chat[0] only fills missing legacy keys/tag slots.
    const rawScoped = mergeLegacyScopedConfigContainers(metaScoped, legacyScoped);
    const rawGuide = mergeLegacyGuideContainers(metaGuide, legacyGuide);
    const rawHeaderGuide = mergeLegacyGuideContainers(metaHeaderGuide, legacyHeaderGuide);

    if (!rawScoped && !rawGuide && !rawHeaderGuide) {
      return null;
    }

    const now = this.clock.now();
    const isolationTags = new Set<string>(this.listLegacyIsolationKeys(chat));
    const scopedConfigs: Record<string, Record<string, unknown>> = {};
    const sheetGuides: Record<string, UdbV3ChatSheetGuide> = {};

    // 1. Decode ScopedConfig (`chat[0].TavernDB_ACU_ScopedConfig`)
    if (rawScoped) {
      for (const [sectionKey, sectionVal] of Object.entries(rawScoped)) {
        if (sectionKey === 'version') continue;
        if (isRecord(sectionVal)) {
          // Legacy layout may be `{ [section]: { [tag]: payload } }` or `{ [tag]: payload }`
          const looksLikeTagMap = sectionKey === 'template' || sectionKey === 'plot' || sectionKey === 'range' || sectionKey === 'tags';
          if (looksLikeTagMap) {
            for (const [tagKey, payload] of Object.entries(sectionVal)) {
              const normalizedTag = normalizeLegacyIsolationCode(tagKey);
              isolationTags.add(normalizedTag);
              const target = scopedConfigs[normalizedTag] ?? {};
              target[sectionKey] = deepCloneJson(payload);
              scopedConfigs[normalizedTag] = target;
            }
          } else {
            const target = scopedConfigs[''] ?? {};
            target[sectionKey] = deepCloneJson(sectionVal);
            scopedConfigs[''] = target;
          }
        } else {
          const target = scopedConfigs[''] ?? {};
          target[sectionKey] = deepCloneJson(sectionVal);
          scopedConfigs[''] = target;
        }
      }
    }

    // 2. Decode InternalSheetGuide (`chat[0].TavernDB_ACU_InternalSheetGuide`, v1/v2 with seedRows)
    if (rawGuide && isRecord(rawGuide['tags'])) {
      const guideVersion = Number.isFinite(Number(rawGuide['version'])) ? Number(rawGuide['version']) : 2;
      for (const [tagKey, rawSlot] of Object.entries(rawGuide['tags'])) {
        if (!isRecord(rawSlot) || !isRecord(rawSlot['data'])) continue;
        const normalizedTag = normalizeLegacyIsolationCode(tagKey);
        isolationTags.add(normalizedTag);

        const dataObj = rawSlot['data'];
        const sheets: UdbV3SheetGuideEntry[] = [];
        let idx = 0;
        for (const key of Object.keys(dataObj)) {
          if (!isSheetKey(key)) continue;
          const entry = normalizeGuideSheetEntry(key, dataObj[key], idx);
          if (entry) {
            sheets.push(entry);
            idx += 1;
          }
        }
        sheets.sort((a, b) => (a.orderNo ?? 0) - (b.orderNo ?? 0) || a.sheetKey.localeCompare(b.sheetKey));

        const updatedAt = Number.isFinite(Number(rawSlot['updatedAt'])) ? Number(rawSlot['updatedAt']) : now;
        const guide: UdbV3ChatSheetGuide = {
          version: guideVersion,
          updatedAt,
          mate: normalizeMate(dataObj['mate']),
          sheets,
        };
        sheetGuides[normalizedTag] = guide;
      }
    }

    // 3. Fallback: decode TableHeaderGuide (`chat[0].TavernDB_ACU_TableHeaderGuide`) for tags lacking InternalSheetGuide
    if (rawHeaderGuide && isRecord(rawHeaderGuide['tags'])) {
      for (const [tagKey, rawSlot] of Object.entries(rawHeaderGuide['tags'])) {
        if (!isRecord(rawSlot)) continue;
        const normalizedTag = normalizeLegacyIsolationCode(tagKey);
        isolationTags.add(normalizedTag);
        if (hasOwn(sheetGuides, normalizedTag)) continue;

        const rawHeaders = Array.isArray(rawSlot['headers']) ? rawSlot['headers'] : [];
        const sheets: UdbV3SheetGuideEntry[] = [];
        rawHeaders.forEach((rawItem: unknown, idx: number) => {
          if (!isRecord(rawItem)) return;
          const item = rawItem as LegacyHeaderGuideItem;
          const uid = typeof item.uid === 'string' && isSheetKey(item.uid) ? item.uid : '';
          if (!uid) return;
          const name = typeof item.name === 'string' && item.name.trim() ? item.name : uid;
          const headers = Array.isArray(item.headers) && item.headers.length > 0
            ? item.headers.map(toCellValue)
            : ['row_id'];
          const entry: UdbV3SheetGuideEntry = {
            sheetKey: uid,
            uid,
            name,
            orderNo: Number.isFinite(Number(item.orderNo)) ? Number(item.orderNo) : idx,
            headers,
            ...(Array.isArray(item.seedRows) ? { seedRows: item.seedRows.map(toTableRow) } : {}),
            ...(typeof item.ddl === 'string' && item.ddl.trim() ? { ddl: item.ddl } : {}),
          };
          sheets.push(entry);
        });

        if (sheets.length > 0) {
          sheetGuides[normalizedTag] = {
            version: 1,
            updatedAt: Number.isFinite(Number(rawSlot['updatedAt'])) ? Number(rawSlot['updatedAt']) : now,
            mate: normalizeMate(undefined),
            sheets,
          };
        }
      }
    }

    const sortedTags = Array.from(isolationTags).sort((a, b) => a.localeCompare(b));
    return {
      v: UDB_V3_FORMAT_VERSION,
      updatedAt: now,
      isolationTags: sortedTags,
      scopedConfigs,
      sheetGuides,
      migratedFromLegacyAt: now,
    };
  }

  async importChatSlot(
    chat: readonly ChatMessageRecord[],
    isolationKey: string,
    upToMessageIndex?: number,
  ): Promise<LegacyImportedSlot> {
    const normalizedKey = normalizeLegacyIsolationCode(isolationKey);
    const warnings: string[] = [];

    if (!Array.isArray(chat) || chat.length === 0) {
      return {
        isolationKey: normalizedKey,
        era: 'empty',
        catalog: null,
        sourceMessageIndices: [],
        vectorMirror: null,
        warnings,
      };
    }

    const upperBound = upToMessageIndex === undefined
      ? chat.length - 1
      : Math.min(chat.length - 1, Math.floor(upToMessageIndex));

    if (upperBound < 0) {
      return {
        isolationKey: normalizedKey,
        era: 'empty',
        catalog: null,
        sourceMessageIndices: [],
        vectorMirror: null,
        warnings,
      };
    }

    // Detect highest historical era present for this slot up to upperBound
    let hasV2 = false;
    let hasIsolatedV1 = false;
    let hasLegacyFlat = false;

    for (let i = 0; i <= upperBound; i += 1) {
      const msg = chat[i];
      if (!msg || !isRecord(msg)) continue;

      const tagData = readTagDataForKey(msg, normalizedKey);
      if (tagData) {
        if (
          isV2StorageFrame(tagData['storageFrame']) ||
          isValidTransitionCheckpoint(tagData['compatTransitionCheckpoint']) ||
          isValidTransitionCheckpoint(tagData['spv79TransitionCheckpoint'])
        ) {
          hasV2 = true;
        }
        if (isRecord(tagData['independentData']) || isRecord(tagData['incrementalData'])) {
          hasIsolatedV1 = true;
        }
      }

      const msgIdentity = normalizeLegacyIsolationCode(msg[LEGACY_MSG_IDENTITY_FIELD]);
      if (msgIdentity === normalizedKey) {
        if (
          isRecord(msg[LEGACY_MSG_INDEPENDENT_DATA_FIELD]) ||
          isRecord(msg[LEGACY_MSG_DATA_FIELD]) ||
          isRecord(msg[LEGACY_MSG_SUMMARY_DATA_FIELD])
        ) {
          hasLegacyFlat = true;
        }
      }
    }

    if (hasV2) {
      const v2Result = await this.importEra3V2Frames(chat, normalizedKey, upperBound, warnings);
      if (v2Result.catalog !== null || v2Result.vectorMirror !== null) {
        return v2Result;
      }
      // Fall through if V2 frames had no reconstructable base yet but V1/flat data exists
    }

    if (hasIsolatedV1) {
      return this.importEra2IsolatedV1(chat, normalizedKey, upperBound, warnings);
    }

    if (hasLegacyFlat) {
      return this.importEra1Flat(chat, normalizedKey, upperBound, warnings);
    }

    return {
      isolationKey: normalizedKey,
      era: 'empty',
      catalog: null,
      sourceMessageIndices: [],
      vectorMirror: null,
      warnings,
    };
  }

  async importEntireChat(
    chat: readonly ChatMessageRecord[],
    upToMessageIndex?: number,
  ): Promise<LegacyChatImportResult> {
    const warnings: string[] = [];
    const hasLegacyData = this.hasLegacyChatData(chat);
    const meta = this.extractLegacyChatMeta(chat);

    const keySet = new Set<string>(this.listLegacyIsolationKeys(chat));
    if (meta) {
      for (const tag of meta.isolationTags) {
        keySet.add(tag);
      }
    }
    const isolationKeys = Array.from(keySet).sort((a, b) => a.localeCompare(b));

    const slots: Record<string, LegacyImportedSlot> = {};
    for (const key of isolationKeys) {
      const slot = await this.importChatSlot(chat, key, upToMessageIndex);
      slots[key] = slot;
      for (const w of slot.warnings) {
        warnings.push(`[slot:${key || 'default'}] ${w}`);
      }
    }

    return {
      hasLegacyData,
      meta,
      isolationKeys,
      slots,
      warnings,
    };
  }

  // ─── Era 3: `storageFrame` v2 + Transition Checkpoints ────────────────────

  private async importEra3V2Frames(
    chat: readonly ChatMessageRecord[],
    isolationKey: string,
    upperBound: number,
    warnings: string[],
  ): Promise<LegacyImportedSlot> {
    interface FrameEntry {
      readonly messageIndex: number;
      readonly frame: Record<string, unknown>;
    }

    const frameEntries: FrameEntry[] = [];
    let bestTransition: { messageIndex: number; checkpoint: LegacyTransitionCheckpoint } | null = null;
    let vectorMirror: LegacyVectorMirrorInfo | null = null;
    const sourceIndices = new Set<number>();

    const considerTransition = (messageIndex: number, candidate: unknown): void => {
      if (!isValidTransitionCheckpoint(candidate)) return;
      if (!bestTransition) {
        bestTransition = { messageIndex, checkpoint: candidate };
        return;
      }
      const diff = compareCutoffs(candidate.cutoff, bestTransition.checkpoint.cutoff);
      if (diff > 0) {
        bestTransition = { messageIndex, checkpoint: candidate };
      } else if (diff === 0) {
        if (candidate.createdAt > bestTransition.checkpoint.createdAt) {
          bestTransition = { messageIndex, checkpoint: candidate };
        } else if (
          candidate.createdAt === bestTransition.checkpoint.createdAt &&
          candidate.kind === 'compat_replay_transition' &&
          bestTransition.checkpoint.kind !== 'compat_replay_transition'
        ) {
          bestTransition = { messageIndex, checkpoint: candidate };
        }
      }
    };

    for (let i = 0; i <= upperBound; i += 1) {
      const msg = chat[i];
      if (!msg || !isRecord(msg)) continue;
      const tagData = readTagDataForKey(msg, isolationKey);
      if (!tagData) continue;

      considerTransition(i, tagData['spv79TransitionCheckpoint']);
      considerTransition(i, tagData['compatTransitionCheckpoint']);

      const rawFrame = tagData['storageFrame'];
      if (isV2StorageFrame(rawFrame)) {
        frameEntries.push({ messageIndex: i, frame: rawFrame });
      }
      vectorMirror = extractLegacyVectorFallbackFromTag(tagData, i, vectorMirror);
    }

    // Determine starting base: latest transition checkpoint OR latest full checkpoint
    let catalog: TableCatalog | null = null;
    let startMessageIndex = -1;
    let transitionCutoff: LegacyTransitionCutoff | null = null;

    if (bestTransition !== null) {
      const transitionRef = bestTransition as { messageIndex: number; checkpoint: LegacyTransitionCheckpoint };
      catalog = normalizeCatalog(transitionRef.checkpoint.data);
      if (catalog) {
        transitionCutoff = transitionRef.checkpoint.cutoff;
        startMessageIndex = transitionRef.checkpoint.cutoff.messageIndex;
        sourceIndices.add(transitionRef.messageIndex);
      } else {
        warnings.push(`Transition checkpoint at message ${transitionRef.messageIndex} could not be normalized; falling back to full checkpoint scan.`);
      }
    }

    if (!catalog) {
      let latestFullIdx = -1;
      let latestFullFrame: FrameEntry | null = null;
      for (let idx = 0; idx < frameEntries.length; idx += 1) {
        const ref = frameEntries[idx]!;
        const cp = ref.frame['checkpoint'];
        if (isRecord(cp) && cp['kind'] === 'full' && isRecord(cp['data'])) {
          latestFullIdx = idx;
          latestFullFrame = ref;
        }
      }
      if (latestFullFrame && latestFullIdx >= 0) {
        const cp = latestFullFrame.frame['checkpoint'] as Record<string, unknown>;
        catalog = normalizeCatalog(cp['data']);
        startMessageIndex = latestFullFrame.messageIndex;
        sourceIndices.add(latestFullFrame.messageIndex);
      } else if (frameEntries.length > 0) {
        warnings.push(`Found ${frameEntries.length} V2 frame(s) without a full checkpoint or transition checkpoint.`);
      }
    }

    // Even if transition checkpoint exists, scan for a strictly newer full checkpoint beyond cutoff
    if (transitionCutoff) {
      let minFullMessageIndex = transitionCutoff.messageIndex;
      for (const ref of frameEntries) {
        if (ref.messageIndex <= minFullMessageIndex) continue;
        const cp = ref.frame['checkpoint'];
        if (isRecord(cp) && cp['kind'] === 'full' && isRecord(cp['data'])) {
          const candidate = normalizeCatalog(cp['data']);
          if (candidate) {
            catalog = candidate;
            transitionCutoff = null;
            minFullMessageIndex = ref.messageIndex;
            startMessageIndex = ref.messageIndex;
            sourceIndices.add(ref.messageIndex);
          }
        }
      }
    }

    let sqliteEngine: ISqliteEngine | null = null;
    try {
      const executeSqlStatements = async (
        targetCatalog: TableCatalog,
        statements: readonly string[],
        paramsList: readonly (readonly LegacySqlBindValue[])[] | undefined,
        contextLabel: string,
      ): Promise<TableCatalog> => {
        if (statements.length === 0) return targetCatalog;

        const seedRowsMap = extractSeedRowsMap(targetCatalog);
        if (!sqliteEngine) {
          sqliteEngine = this.createSqliteEngine();
          await sqliteEngine.init();
        }
        const engine = sqliteEngine;

        try {
          hydrateCatalogToSqlite(engine, targetCatalog, {
            legacyReplayMode: true,
            clearExisting: true,
            logger: this.logger,
          });
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          warnings.push(`${contextLabel}: legacyReplayMode hydration failed (${msg}); retrying without PK downgrade.`);
          hydrateCatalogToSqlite(engine, targetCatalog, {
            legacyReplayMode: false,
            clearExisting: true,
            logger: this.logger,
          });
        }

        engine.transaction(() => {
          for (let sIdx = 0; sIdx < statements.length; sIdx += 1) {
            const rawSql = statements[sIdx];
            if (typeof rawSql !== 'string' || !rawSql.trim()) continue;
            const normalizedSql = normalizeSqlStructure(rawSql);
            const rawParams = paramsList && sIdx < paramsList.length ? paramsList[sIdx] : undefined;
            const boundParams = toSqlBindParams(rawParams);

            if (boundParams && boundParams.length > 0) {
              engine.run(normalizedSql, boundParams);
            } else {
              const split = splitSqlStatements(normalizedSql);
              for (const stmt of split) {
                engine.run(stmt);
              }
            }
          }
        });

        const nextCatalog = extractCatalogFromSqlite(engine);
        restoreSeedRowsMap(nextCatalog, seedRowsMap);
        return nextCatalog;
      };

      const applyOperation = async (
        current: TableCatalog,
        op: Record<string, unknown>,
        messageIndex: number,
        seq: number,
        opIndex: number,
      ): Promise<TableCatalog> => {
        const kind = op['kind'];
        switch (kind) {
          case 'row_upsert': {
            const sheetKey = typeof op['sheetKey'] === 'string' ? op['sheetKey'] : '';
            const rowId = String(op['rowId'] ?? '');
            const sheet = sheetKey ? getSheetFromCatalog(current, sheetKey) : null;
            if (!sheet) {
              warnings.push(`msg ${messageIndex} seq ${seq} op ${opIndex}: row_upsert skipped (missing sheet "${sheetKey}").`);
              return current;
            }
            const cells = Array.isArray(op['cells']) ? op['cells'].map(toCellValue) : [rowId];
            applyRowUpsert(sheet, rowId, cells);
            return current;
          }
          case 'row_delete': {
            const sheetKey = typeof op['sheetKey'] === 'string' ? op['sheetKey'] : '';
            const rowId = String(op['rowId'] ?? '');
            const sheet = sheetKey ? getSheetFromCatalog(current, sheetKey) : null;
            if (!sheet) {
              warnings.push(`msg ${messageIndex} seq ${seq} op ${opIndex}: row_delete skipped (missing sheet "${sheetKey}").`);
              return current;
            }
            applyRowDelete(sheet, rowId);
            return current;
          }
          case 'meta_update': {
            const sheetKey = typeof op['sheetKey'] === 'string' ? op['sheetKey'] : '';
            const sheet = sheetKey ? getSheetFromCatalog(current, sheetKey) : null;
            if (!sheet) {
              warnings.push(`msg ${messageIndex} seq ${seq} op ${opIndex}: meta_update skipped (missing sheet "${sheetKey}").`);
              return current;
            }
            if (isRecord(op['meta'])) {
              applyMetaUpdate(sheet, op['meta'], warnings, sheetKey);
            }
            return current;
          }
          case 'sheet_replace': {
            const sheetKey = typeof op['sheetKey'] === 'string' ? op['sheetKey'] : '';
            const sheet = isSheetKey(sheetKey) ? normalizeSheet(sheetKey, op['sheet']) : null;
            if (!sheet) {
              warnings.push(`msg ${messageIndex} seq ${seq} op ${opIndex}: sheet_replace skipped (invalid sheet "${sheetKey}").`);
              return current;
            }
            current[sheetKey] = sheet;
            return current;
          }
          case 'data_replace': {
            const replaced = normalizeCatalog(op['data']);
            if (!replaced) {
              warnings.push(`msg ${messageIndex} seq ${seq} op ${opIndex}: data_replace skipped (invalid catalog).`);
              return current;
            }
            return replaced;
          }
          case 'sheet_schema_migrate': {
            applySchemaMigrationOp(current, op, warnings);
            return current;
          }
          case 'sql_batch':
          case 'sql_sheet_batch': {
            const rawStatements = Array.isArray(op['statements'])
              ? op['statements'].filter((s): s is string => typeof s === 'string')
              : [];
            const rawParams = Array.isArray(op['params'])
              ? (op['params'] as readonly (readonly LegacySqlBindValue[])[])
              : undefined;
            try {
              return await executeSqlStatements(
                current,
                rawStatements,
                rawParams,
                `msg ${messageIndex} seq ${seq} op ${opIndex} (${String(kind)})`,
              );
            } catch (err: unknown) {
              const errMsg = err instanceof Error ? err.message : String(err);
              warnings.push(`msg ${messageIndex} seq ${seq} op ${opIndex}: SQL replay failed (${errMsg}).`);
              return current;
            }
          }
          default: {
            warnings.push(`msg ${messageIndex} seq ${seq} op ${opIndex}: unsupported operation kind "${String(kind)}" skipped.`);
            return current;
          }
        }
      };

      // Walk frames forward to collect vectorMirror + replay operations from startMessageIndex
      for (const ref of frameEntries) {
        vectorMirror = extractVectorMirrorFromFrame(ref.frame, ref.messageIndex, vectorMirror);
        if (!catalog) continue;
        if (ref.messageIndex < startMessageIndex) continue;

        const perSheetCheckpoints = extractPerSheetCheckpoints(ref.frame);
        const untimedPerSheet: LegacySheetCheckpointV2[] = [];
        const timedPerSheet: LegacySheetCheckpointV2[] = [];
        for (const cp of perSheetCheckpoints) {
          if (cp.timeline) {
            if (cp.timeline.activateAtMessageIndex <= upperBound) {
              timedPerSheet.push(cp);
            }
          } else {
            untimedPerSheet.push(cp);
          }
        }
        timedPerSheet.sort((a, b) => (a.timeline?.afterSeq ?? 0) - (b.timeline?.afterSeq ?? 0));

        // Apply untimed per-sheet checkpoints before this frame's log entries
        // (skip if already strictly absorbed by a transition checkpoint)
        for (const cp of untimedPerSheet) {
          if (transitionCutoff && ref.messageIndex <= transitionCutoff.messageIndex) continue;
          applyPerSheetCheckpoint(catalog, cp, warnings);
          sourceIndices.add(ref.messageIndex);
        }

        const { entries, wasSingleton } = normalizeLogEntries(ref.frame['logEntries']);
        if (wasSingleton) {
          warnings.push(`msg ${ref.messageIndex}: normalized legacy singleton logEntries object.`);
        }

        // Check ordering and sort by seq defensively if out of order
        const orderedEntries = entries.slice();
        let outOfOrder = false;
        for (let eIdx = 1; eIdx < orderedEntries.length; eIdx += 1) {
          const prevSeq = Number(orderedEntries[eIdx - 1]?.['seq'] ?? 0);
          const currSeq = Number(orderedEntries[eIdx]?.['seq'] ?? 0);
          if (currSeq < prevSeq) {
            outOfOrder = true;
            break;
          }
        }
        if (outOfOrder) {
          warnings.push(`msg ${ref.messageIndex}: sorted out-of-order logEntries by seq.`);
          orderedEntries.sort((a, b) => Number(a['seq'] ?? 0) - Number(b['seq'] ?? 0));
        }

        let timedCursor = 0;
        const activeCutoff = transitionCutoff;
        const flushTimedBefore = (nextSeq: number): void => {
          while (timedCursor < timedPerSheet.length) {
            const cp = timedPerSheet[timedCursor]!;
            const afterSeq = cp.timeline?.afterSeq ?? 0;
            if (afterSeq >= nextSeq) break;
            if (!activeCutoff || ref.messageIndex > activeCutoff.messageIndex || afterSeq > activeCutoff.seq) {
              applyPerSheetCheckpoint(catalog!, cp, warnings);
              sourceIndices.add(ref.messageIndex);
            }
            timedCursor += 1;
          }
        };

        for (const entry of orderedEntries) {
          const seq = Number.isInteger(entry['seq']) ? Number(entry['seq']) : 0;
          flushTimedBefore(seq);

          if (!isEntryAfterCutoff(ref.messageIndex, seq, transitionCutoff)) {
            continue;
          }

          const rawOps = Array.isArray(entry['operations']) ? entry['operations'] : [];
          const rawPatches = rawOps.length === 0 && Array.isArray(entry['patches']) ? entry['patches'] : [];
          const opsToRun = rawOps.length > 0 ? rawOps : rawPatches;

          let entryApplied = false;
          for (let opIdx = 0; opIdx < opsToRun.length; opIdx += 1) {
            if (!isOperationAfterCutoff(ref.messageIndex, seq, opIdx, transitionCutoff)) {
              continue;
            }
            const rawOp = opsToRun[opIdx];
            if (!isRecord(rawOp)) continue;
            catalog = await applyOperation(catalog, rawOp, ref.messageIndex, seq, opIdx);
            entryApplied = true;
          }
          if (entryApplied) {
            sourceIndices.add(ref.messageIndex);
          }
        }

        // Flush remaining timed per-sheet checkpoints whose afterSeq >= all log entry seqs
        flushTimedBefore(Number.POSITIVE_INFINITY);
      }
    } finally {
      if (sqliteEngine) {
        (sqliteEngine as ISqliteEngine).dispose();
      }
    }

    const finalCatalog = catalog ? ensureCatalogOrderNo(deepCloneTableCatalog(catalog)) : null;
    const sortedIndices = Array.from(sourceIndices).sort((a, b) => a - b);

    return {
      isolationKey,
      era: finalCatalog ? 'v2_frame' : 'empty',
      catalog: finalCatalog,
      sourceMessageIndices: sortedIndices,
      vectorMirror,
      warnings,
    };
  }

  // ─── Era 2: `TavernDB_ACU_IsolatedData[key]` V1 + `incrementalData` ────────

  private importEra2IsolatedV1(
    chat: readonly ChatMessageRecord[],
    isolationKey: string,
    upperBound: number,
    warnings: string[],
  ): LegacyImportedSlot {
    const sheets = new Map<string, TableSheet>();
    const sourceIndices: number[] = [];
    let mate: TableMate | null = null;
    let vectorMirror: LegacyVectorMirrorInfo | null = null;

    for (let i = 0; i <= upperBound; i += 1) {
      const msg = chat[i];
      if (!msg || !isRecord(msg)) continue;
      const tagData = readTagDataForKey(msg, isolationKey);
      if (!tagData) continue;

      vectorMirror = extractLegacyVectorFallbackFromTag(tagData, i, vectorMirror);
      let floorContributed = false;

      // 1. Apply independentData snapshot sheets
      const indData = tagData['independentData'];
      if (isRecord(indData)) {
        if (!mate && isRecord(indData['mate'])) {
          mate = normalizeMate(indData['mate']);
        }
        const modifiedKeys = Array.isArray(tagData['modifiedKeys'])
          ? new Set(tagData['modifiedKeys'].filter((k): k is string => typeof k === 'string'))
          : null;
        const updateGroupKeys = Array.isArray(tagData['updateGroupKeys'])
          ? new Set(tagData['updateGroupKeys'].filter((k): k is string => typeof k === 'string'))
          : null;

        for (const key of Object.keys(indData)) {
          if (!isSheetKey(key)) continue;
          const isExplicitlyModified =
            (modifiedKeys && modifiedKeys.has(key)) ||
            (updateGroupKeys && updateGroupKeys.has(key));
          const shouldApply =
            !sheets.has(key) ||
            isExplicitlyModified ||
            (!modifiedKeys || modifiedKeys.size === 0) && (!updateGroupKeys || updateGroupKeys.size === 0);

          if (!shouldApply) continue;
          const normalized = normalizeSheet(key, indData[key], sheets.size);
          if (normalized) {
            sheets.set(key, normalized);
            floorContributed = true;
          }
        }
      }

      // 2. Apply incrementalData row/meta deltas
      const incData = tagData['incrementalData'];
      if (isRecord(incData)) {
        for (const key of Object.keys(incData)) {
          if (!isSheetKey(key)) continue;
          const rawUpdate = incData[key];
          if (!isRecord(rawUpdate)) continue;
          let targetSheet = sheets.get(key);
          if (!targetSheet) {
            targetSheet = createEmptySheet({
              uid: typeof rawUpdate['sheetUid'] === 'string' && rawUpdate['sheetUid'].trim() ? rawUpdate['sheetUid'] : key,
              name: key,
              orderNo: sheets.size,
            });
            sheets.set(key, targetSheet);
            warnings.push(`msg ${i}: incrementalData for "${key}" had no prior base snapshot; initialized empty sheet.`);
          } else {
            targetSheet = deepCloneSheet(targetSheet);
            sheets.set(key, targetSheet);
          }
          applyIncrementalSheetUpdate(targetSheet, rawUpdate as LegacyIncrementalSheetUpdateV1, key, warnings);
          floorContributed = true;
        }
      }

      if (floorContributed) {
        sourceIndices.push(i);
      }
    }

    if (sheets.size === 0) {
      return {
        isolationKey,
        era: 'empty',
        catalog: null,
        sourceMessageIndices: [],
        vectorMirror,
        warnings,
      };
    }

    const catalog: TableCatalog = { mate: mate ?? normalizeMate(undefined) };
    let idx = 0;
    for (const [key, sheet] of sheets) {
      if (!Number.isFinite(sheet.orderNo)) sheet.orderNo = idx;
      catalog[key] = sheet;
      idx += 1;
    }

    return {
      isolationKey,
      era: 'isolated_v1',
      catalog: ensureCatalogOrderNo(catalog),
      sourceMessageIndices: sourceIndices,
      vectorMirror,
      warnings,
    };
  }

  // ─── Era 1: Legacy Flat Message Fields ────────────────────────────────────

  private importEra1Flat(
    chat: readonly ChatMessageRecord[],
    isolationKey: string,
    upperBound: number,
    warnings: string[],
  ): LegacyImportedSlot {
    const sheets = new Map<string, TableSheet>();
    const sourceIndices: number[] = [];
    let mate: TableMate | null = null;

    const applyContainer = (container: unknown): boolean => {
      if (!isRecord(container)) return false;
      if (!mate && isRecord(container['mate'])) {
        mate = normalizeMate(container['mate']);
      }
      let contributed = false;
      for (const key of Object.keys(container)) {
        if (!isSheetKey(key)) continue;
        const normalized = normalizeSheet(key, container[key], sheets.size);
        if (normalized) {
          sheets.set(key, normalized);
          contributed = true;
        }
      }
      return contributed;
    };

    for (let i = 0; i <= upperBound; i += 1) {
      const msg = chat[i];
      if (!msg || !isRecord(msg)) continue;
      const msgIdentity = normalizeLegacyIsolationCode(msg[LEGACY_MSG_IDENTITY_FIELD]);
      if (msgIdentity !== isolationKey) continue;

      let contributed = false;
      if (applyContainer(msg[LEGACY_MSG_DATA_FIELD])) contributed = true;
      if (applyContainer(msg[LEGACY_MSG_SUMMARY_DATA_FIELD])) contributed = true;
      if (applyContainer(msg[LEGACY_MSG_INDEPENDENT_DATA_FIELD])) contributed = true;

      if (contributed) {
        sourceIndices.push(i);
      }
    }

    if (sheets.size === 0) {
      return {
        isolationKey,
        era: 'empty',
        catalog: null,
        sourceMessageIndices: [],
        vectorMirror: null,
        warnings,
      };
    }

    const catalog: TableCatalog = { mate: mate ?? normalizeMate(undefined) };
    let idx = 0;
    for (const [key, sheet] of sheets) {
      if (!Number.isFinite(sheet.orderNo)) sheet.orderNo = idx;
      catalog[key] = sheet;
      idx += 1;
    }

    return {
      isolationKey,
      era: 'legacy_flat',
      catalog: ensureCatalogOrderNo(catalog),
      sourceMessageIndices: sourceIndices,
      vectorMirror: null,
      warnings,
    };
  }
}

export { hasAnySheet };
