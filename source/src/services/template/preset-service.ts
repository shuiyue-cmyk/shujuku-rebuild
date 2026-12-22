/**
 * Global template preset library: built-in presets, user presets persisted in
 * `shujuku_v120_templatePresets_v1`, and strict import/export normalization.
 *
 * Persisted sheet/mate field names mirror the legacy ChatSheets wire format.
 */

import { CHAT_SHEET_GUIDE_VERSION, TEMPLATE_PRESETS_KEY } from '../../core/constants';
import {
  DEFAULT_MATE_CONFIG,
  DEFAULT_TEMPLATE_PRESET,
  createDefaultTemplate,
  listBuiltinTemplatePresets,
  type BuiltinTemplatePreset,
} from '../../core/defaults/templates'; // BuiltinTemplatePreset used in public interfaces
import type {
  TemplatePresetLibraryEntry,
  TemplatePresetRecord,
} from '../../core/types/assistant';
import type { StorageBackend } from '../../core/types/storage';
import {
  getTableSheets,
  type GlobalInjectionConfig,
  type PlacementConfig,
  type SheetExportConfig,
  type SheetSourceData,
  type SheetUpdateConfig,
  type TableCellValue,
  type TableDatabase,
  type TableRow,
  type TableSheet,
} from '../../core/types/table';
import { deepClone, isPlainObject, safeJsonParse, stableStringify } from '../../core/utils/json';
import { sha256Hex } from '../../core/utils/sha256';
import { getConfigStorage } from '../../data/storage/tavern-storage';

// ── Public contracts ────────────────────────────────────────────────────────

/** Legacy UI sentinel that selects the default preset. Normalized to `''`. */
export const DEFAULT_PRESET_SELECTION_SENTINEL = '__ACU_DEFAULT_TEMPLATE_PRESET__';

export const TEMPLATE_EXPORT_FORMAT = 'unbirthdb-template';
export const TEMPLATE_EXPORT_VERSION = 1;

export interface TemplatePresetStore {
  version: 1;
  presets: Record<string, unknown>;
}

export interface TemplateSnapshot {
  templateStr: string;
  templateObj: TableDatabase;
}

export interface TemplateValidationDiagnostic {
  code: string;
  sheetKey?: string;
  sheetName?: string;
  columnIndex?: number;
  message: string;
}

export class TemplatePresetValidationError extends Error {
  readonly diagnostics: TemplateValidationDiagnostic[];

  constructor(diagnostics: TemplateValidationDiagnostic[]) {
    super(`模板校验失败：${diagnostics.map((item) => item.message).join('；')}`);
    this.name = 'TemplatePresetValidationError';
    this.diagnostics = diagnostics;
  }
}

export interface TemplatePresetResolvedRecord extends TemplatePresetRecord {
  builtin: boolean;
  presetId?: BuiltinTemplatePreset;
}

export interface TemplatePresetSummary {
  name: string;
  builtin: boolean;
  presetId?: BuiltinTemplatePreset;
  updatedAt?: number;
  sheetCount: number;
}

export interface TemplatePresetRenameResult {
  ok: boolean;
  code?:
    | 'invalid_name'
    | 'same_name'
    | 'source_not_found'
    | 'target_exists'
    | 'builtin_preset'
    | 'storage_error';
  error?: string;
}

export interface TemplatePresetExportEnvelope {
  format: typeof TEMPLATE_EXPORT_FORMAT;
  version: typeof TEMPLATE_EXPORT_VERSION;
  name?: string;
  exportedAt?: number;
  template: TableDatabase;
}

export interface TemplatePresetParseResult {
  template: TableDatabase;
  templateStr: string;
  name?: string;
  warnings: string[];
}

export interface TemplatePresetImportResult extends TemplatePresetParseResult {
  name: string;
  saved: boolean;
  error?: string;
}

export interface TemplateNormalizeResult {
  template: TableDatabase;
  warnings: string[];
}

export interface TemplatePresetServiceOptions {
  storage?: StorageBackend;
  now?: () => number;
}

const SHEET_KEY_PATTERN = /^sheet_[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*$/;
const SHEET_LIKE_KEY_PATTERN = /^sheet_/i;
const UPDATE_CONFIG_UI_ZERO_FIELDS = ['contextDepth', 'updateFrequency', 'batchSize', 'skipFloors'] as const;

// ── Shared normalization helpers ────────────────────────────────────────────

export function normalizePresetSelectionName(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed === DEFAULT_PRESET_SELECTION_SENTINEL ? '' : trimmed;
}

export function canonicalizeTemplateName(value: unknown): string {
  return String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function buildDefaultPlacementConfig(overrides: Partial<PlacementConfig> = {}): PlacementConfig {
  return {
    position: typeof overrides.position === 'string' ? overrides.position : 'at_depth_as_system',
    depth: Number.isFinite(overrides.depth) ? Math.trunc(Number(overrides.depth)) : 2,
    order: Number.isFinite(overrides.order) ? Math.trunc(Number(overrides.order)) : 10000,
  };
}

export function buildDefaultExportConfig(sheetName: string): SheetExportConfig {
  const name = String(sheetName ?? '').trim() || '表格';
  return {
    enabled: false,
    splitByRow: false,
    entryName: name,
    entryType: 'constant',
    keywords: '',
    preventRecursion: true,
    injectionTemplate: '',
    extraIndexEnabled: false,
    extraIndexEntryName: `${name}-索引`,
    extraIndexColumns: [],
    extraIndexColumnModes: {},
    extraIndexInjectionTemplate: '',
    entryPlacement: buildDefaultPlacementConfig({ depth: 2, order: 10000 }),
    extraIndexPlacement: buildDefaultPlacementConfig({ depth: 2, order: 10010 }),
    fixedEntryPlacement: buildDefaultPlacementConfig({ depth: 2, order: 99990 }),
    fixedIndexPlacement: buildDefaultPlacementConfig({ depth: 2, order: 99991 }),
  };
}

export function buildDefaultUpdateConfig(overrides: Partial<SheetUpdateConfig> = {}): SheetUpdateConfig {
  const normalized: SheetUpdateConfig = {
    uiSentinel: -1,
    contextDepth: Number.isFinite(overrides.contextDepth) ? Number(overrides.contextDepth) : -1,
    updateFrequency: Number.isFinite(overrides.updateFrequency) ? Number(overrides.updateFrequency) : -1,
    batchSize: Number.isFinite(overrides.batchSize) ? Number(overrides.batchSize) : -1,
    skipFloors: Number.isFinite(overrides.skipFloors) ? Number(overrides.skipFloors) : -1,
  };
  if (typeof overrides.sendRowsSqlTemplate === 'string') {
    normalized.sendRowsSqlTemplate = overrides.sendRowsSqlTemplate;
  }
  if (Number.isFinite(overrides.sendLatestRows)) {
    normalized.sendLatestRows = Number(overrides.sendLatestRows);
  }
  return normalized;
}

function mergePlacementConfig(raw: unknown, fallback: PlacementConfig): PlacementConfig {
  if (!isPlainObject(raw)) return { ...fallback };
  return {
    position: typeof raw.position === 'string' && raw.position.trim() ? raw.position : fallback.position,
    depth: Number.isFinite(raw.depth) ? Math.trunc(Number(raw.depth)) : fallback.depth,
    order: Number.isFinite(raw.order) ? Math.trunc(Number(raw.order)) : fallback.order,
  };
}

function mergeGlobalInjectionConfig(raw: unknown): GlobalInjectionConfig {
  const record = isPlainObject(raw) ? raw : {};
  const defaults = DEFAULT_MATE_CONFIG.globalInjectionConfig;
  return {
    readableEntryPlacement: mergePlacementConfig(record.readableEntryPlacement, defaults.readableEntryPlacement),
    wrapperPlacement: mergePlacementConfig(record.wrapperPlacement, defaults.wrapperPlacement),
  };
}

function mergeStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.filter((item): item is string => typeof item === 'string');
}

function mergeSourceData(raw: unknown): SheetSourceData {
  const record = isPlainObject(raw) ? raw : {};
  const sourceData: SheetSourceData = {
    note: typeof record.note === 'string' ? record.note : '',
    initNode: typeof record.initNode === 'string' ? record.initNode : '',
    deleteNode: typeof record.deleteNode === 'string' ? record.deleteNode : '',
    updateNode: typeof record.updateNode === 'string' ? record.updateNode : '',
    insertNode: typeof record.insertNode === 'string' ? record.insertNode : '',
  };
  if (typeof record.ddl === 'string' && record.ddl.trim()) sourceData.ddl = record.ddl;
  const hidden = mergeStringArray(record.hiddenPhysicalColumns);
  if (hidden) sourceData.hiddenPhysicalColumns = hidden;
  const aliases = mergeStringArray(record.tableAliases);
  if (aliases) sourceData.tableAliases = aliases;
  if (isPlainObject(record.columnAliases)) {
    const columnAliases: Record<string, string[]> = {};
    for (const [key, value] of Object.entries(record.columnAliases)) {
      const list = mergeStringArray(value);
      if (list) columnAliases[key] = list;
    }
    if (Object.keys(columnAliases).length > 0) sourceData.columnAliases = columnAliases;
  }
  return sourceData;
}

function mergeExportConfig(raw: unknown, sheetName: string): SheetExportConfig {
  const defaults = buildDefaultExportConfig(sheetName);
  if (!isPlainObject(raw)) return defaults;
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : defaults.enabled,
    splitByRow: typeof raw.splitByRow === 'boolean' ? raw.splitByRow : defaults.splitByRow,
    entryName: typeof raw.entryName === 'string' ? raw.entryName : defaults.entryName,
    entryType: typeof raw.entryType === 'string' ? raw.entryType : defaults.entryType,
    keywords: typeof raw.keywords === 'string' ? raw.keywords : defaults.keywords,
    preventRecursion: typeof raw.preventRecursion === 'boolean' ? raw.preventRecursion : defaults.preventRecursion,
    injectionTemplate: typeof raw.injectionTemplate === 'string' ? raw.injectionTemplate : defaults.injectionTemplate,
    extraIndexEnabled: typeof raw.extraIndexEnabled === 'boolean' ? raw.extraIndexEnabled : defaults.extraIndexEnabled,
    extraIndexEntryName: typeof raw.extraIndexEntryName === 'string' ? raw.extraIndexEntryName : defaults.extraIndexEntryName,
    extraIndexColumns: mergeStringArray(raw.extraIndexColumns) ?? defaults.extraIndexColumns,
    extraIndexColumnModes: isPlainObject(raw.extraIndexColumnModes)
      ? Object.fromEntries(
          Object.entries(raw.extraIndexColumnModes).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
        )
      : defaults.extraIndexColumnModes,
    extraIndexInjectionTemplate: typeof raw.extraIndexInjectionTemplate === 'string'
      ? raw.extraIndexInjectionTemplate
      : defaults.extraIndexInjectionTemplate,
    entryPlacement: mergePlacementConfig(raw.entryPlacement, defaults.entryPlacement),
    extraIndexPlacement: mergePlacementConfig(raw.extraIndexPlacement, defaults.extraIndexPlacement),
    fixedEntryPlacement: mergePlacementConfig(raw.fixedEntryPlacement, defaults.fixedEntryPlacement),
    fixedIndexPlacement: mergePlacementConfig(raw.fixedIndexPlacement, defaults.fixedIndexPlacement),
    ...(typeof raw.sqlInjectionTemplate === 'string' ? { sqlInjectionTemplate: raw.sqlInjectionTemplate } : {}),
    ...(typeof raw.injectIntoWorldbook === 'boolean' ? { injectIntoWorldbook: raw.injectIntoWorldbook } : {}),
  };
}

function normalizeCellValue(value: unknown): TableCellValue {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? value : String(value);
}

function normalizeDataRows(
  rows: unknown[],
  assignRowIds: boolean,
  diagnostics?: TemplateValidationDiagnostic[],
  context?: { sheetKey: string; sheetName: string },
): TableRow[] {
  const normalized: TableRow[] = [];
  const usedRowIds = new Set<string>();
  for (const row of rows) {
    if (!Array.isArray(row)) {
      if (diagnostics && context) {
        diagnostics.push({
          code: 'invalid_row',
          sheetKey: context.sheetKey,
          sheetName: context.sheetName,
          message: `表「${context.sheetName || context.sheetKey}」存在非数组数据行。`,
        });
      }
      continue;
    }
    normalized.push(row.map(normalizeCellValue));
  }
  const existingIds = normalized
    .map((row) => (row[0] === null ? '' : String(row[0]).trim()))
    .filter(Boolean);
  let nextId = 1;
  const allocateId = (): string => {
    while (usedRowIds.has(String(nextId)) || existingIds.includes(String(nextId))) nextId += 1;
    const id = String(nextId);
    nextId += 1;
    return id;
  };
  normalized.forEach((row) => {
    const rawId = row[0] === null || row[0] === undefined ? '' : String(row[0]).trim();
    if (rawId && !usedRowIds.has(rawId)) {
      row[0] = rawId;
      usedRowIds.add(rawId);
      return;
    }
    if (!assignRowIds) {
      row[0] = rawId || null;
      if (rawId) usedRowIds.add(rawId);
      return;
    }
    const id = allocateId();
    row[0] = id;
    usedRowIds.add(id);
  });
  return normalized;
}

interface InternalNormalizeResult {
  template: TableDatabase | null;
  diagnostics: TemplateValidationDiagnostic[];
  warnings: string[];
}

function parseTemplateInput(input: unknown): { value: unknown; error?: TemplateValidationDiagnostic } {
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) {
      return { value: null, error: { code: 'invalid_json', message: '模板 JSON 内容为空。' } };
    }
    const parsed = safeJsonParse<unknown>(trimmed);
    if (parsed === null) {
      return { value: null, error: { code: 'invalid_json', message: '模板 JSON 解析失败。' } };
    }
    return { value: parsed };
  }
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    return { value: deepClone(input) };
  }
  return { value: null, error: { code: 'invalid_template', message: '模板数据必须是 JSON 对象或 JSON 字符串。' } };
}

function normalizeTemplateInternal(input: unknown): InternalNormalizeResult {
  const diagnostics: TemplateValidationDiagnostic[] = [];
  const warnings: string[] = [];
  const parsed = parseTemplateInput(input);
  if (parsed.error) return { template: null, diagnostics: [parsed.error], warnings };
  const raw = parsed.value;
  if (!isPlainObject(raw)) {
    return {
      template: null,
      diagnostics: [{ code: 'invalid_template', message: '模板数据必须是 JSON 对象。' }],
      warnings,
    };
  }

  // Mate validation: legacy templates may carry type 'acu'; normalize to 'chatSheets'.
  const rawMate = isPlainObject(raw.mate) ? raw.mate : null;
  const rawMateType = typeof rawMate?.type === 'string' ? rawMate.type : '';
  if (!rawMate || (rawMateType !== 'chatSheets' && rawMateType !== 'acu')) {
    diagnostics.push({
      code: 'invalid_mate',
      message: '模板必须包含 "mate" 对象且 "type" 为 "chatSheets"。',
    });
  } else if (rawMateType === 'acu') {
    warnings.push('已将旧版 mate.type "acu" 规范化为 "chatSheets"。');
  }

  const topKeys = Object.keys(raw);
  const sheetKeys = topKeys.filter((key) => key.startsWith('sheet_'));
  for (const key of topKeys) {
    if (key === 'mate' || key.startsWith('sheet_')) continue;
    const value = raw[key];
    const looksLikeSheet = isPlainObject(value)
      && ['uid', 'name', 'content', 'sourceData'].filter((field) => Object.prototype.hasOwnProperty.call(value, field)).length >= 2;
    if (SHEET_LIKE_KEY_PATTERN.test(key) || looksLikeSheet) {
      diagnostics.push({
        code: 'invalid_sheet_key',
        sheetKey: key,
        sheetName: typeof value === 'object' && value ? String((value as Record<string, unknown>).name ?? key) : key,
        message: `表 key「${key}」不合法。`,
      });
    }
  }
  if (sheetKeys.length === 0) {
    diagnostics.push({ code: 'missing_sheets', message: '模板中未找到任何表格数据 (缺少 "sheet_..." 键)。' });
  }

  const canonicalNameOwners = new Map<string, string>();
  const canonicalKeyOwners = new Map<string, string>();

  interface NormalizedSheetResult {
    key: string;
    sheet: TableSheet;
    hasOrderNo: boolean;
  }
  const normalizedSheets: NormalizedSheetResult[] = [];

  for (const key of sheetKeys) {
    const rawSheet = raw[key];
    if (!SHEET_KEY_PATTERN.test(key)) {
      diagnostics.push({
        code: 'invalid_sheet_key',
        sheetKey: key,
        sheetName: isPlainObject(rawSheet) ? String(rawSheet.name ?? '') : '',
        message: `表 key「${key}」不合法。`,
      });
    }
    const canonicalKey = key.toLowerCase();
    const keyOwner = canonicalKeyOwners.get(canonicalKey);
    if (keyOwner) {
      diagnostics.push({
        code: 'duplicate_sheet_key',
        sheetKey: key,
        sheetName: isPlainObject(rawSheet) ? String(rawSheet.name ?? '') : '',
        message: `表 key「${key}」与「${keyOwner}」冲突。`,
      });
    } else {
      canonicalKeyOwners.set(canonicalKey, key);
    }
    if (!isPlainObject(rawSheet)) {
      diagnostics.push({ code: 'invalid_sheet', sheetKey: key, message: `表「${key}」必须是对象。` });
      continue;
    }
    const sheetName = typeof rawSheet.name === 'string' ? rawSheet.name.trim() : '';
    if (!sheetName) {
      diagnostics.push({
        code: 'empty_sheet_name',
        sheetKey: key,
        sheetName: '',
        message: `表「${key}」缺少表名。`,
      });
    } else {
      const canonicalName = canonicalizeTemplateName(sheetName);
      const nameOwner = canonicalNameOwners.get(canonicalName);
      if (nameOwner) {
        diagnostics.push({
          code: 'duplicate_sheet_name',
          sheetKey: key,
          sheetName,
          message: `表名「${sheetName}」与表 key「${nameOwner}」规范化后重复。`,
        });
      } else {
        canonicalNameOwners.set(canonicalName, key);
      }
    }
    if (typeof rawSheet.uid !== 'string' || !rawSheet.uid.trim()) {
      diagnostics.push({
        code: 'missing_sheet_uid',
        sheetKey: key,
        sheetName,
        message: `表「${sheetName || key}」缺少 uid。`,
      });
    } else if (rawSheet.uid !== key) {
      diagnostics.push({
        code: 'sheet_uid_mismatch',
        sheetKey: key,
        sheetName,
        message: `表「${sheetName || key}」的 uid「${rawSheet.uid}」必须与 key「${key}」一致。`,
      });
    }
    if (!isPlainObject(rawSheet.sourceData)) {
      diagnostics.push({
        code: 'invalid_source_data',
        sheetKey: key,
        sheetName,
        message: `表「${sheetName || key}」缺少 sourceData 对象。`,
      });
    }

    const content = rawSheet.content;
    if (!Array.isArray(content) || content.length === 0) {
      diagnostics.push({
        code: 'missing_header_row',
        sheetKey: key,
        sheetName,
        message: `表「${sheetName || key}」缺少表头行。`,
      });
    } else if (!Array.isArray(content[0])) {
      diagnostics.push({
        code: 'invalid_header_row',
        sheetKey: key,
        sheetName,
        message: `表「${sheetName || key}」的表头必须是数组。`,
      });
    } else {
      const headers = content[0] as unknown[];
      const canonicalHeaders: string[] = [];
      const seenCanonical = new Map<string, number>();
      const rowIdIndexes: number[] = [];
      headers.forEach((cell, index) => {
        const text = cell === null || cell === undefined ? '' : String(cell).normalize('NFKC').trim();
        const canonical = canonicalizeTemplateName(text);
        canonicalHeaders.push(canonical);
        if (canonical === 'row_id') rowIdIndexes.push(index);
        if (!canonical) {
          if (index > 0) {
            diagnostics.push({
              code: 'empty_header_cell',
              sheetKey: key,
              sheetName,
              columnIndex: index,
              message: `表「${sheetName || key}」第 ${index + 1} 列列名为空。`,
            });
          }
          return;
        }
        if (canonical === 'row_id') return;
        const ownerIndex = seenCanonical.get(canonical);
        if (ownerIndex !== undefined) {
          diagnostics.push({
            code: 'duplicate_column_name',
            sheetKey: key,
            sheetName,
            columnIndex: index,
            message: `表「${sheetName || key}」第 ${index + 1} 列与第 ${ownerIndex + 1} 列规范化后重名。`,
          });
        } else {
          seenCanonical.set(canonical, index);
        }
      });
      if (rowIdIndexes.length === 0) {
        diagnostics.push({
          code: 'missing_row_id',
          sheetKey: key,
          sheetName,
          message: `表「${sheetName || key}」首列必须是 row_id。`,
        });
      } else {
        for (const index of rowIdIndexes) {
          if (index === 0) continue;
          diagnostics.push({
            code: 'misplaced_row_id',
            sheetKey: key,
            sheetName,
            columnIndex: index,
            message: `表「${sheetName || key}」的 row_id 只能位于首列（当前第 ${index + 1} 列）。`,
          });
        }
      }
      for (let rowIndex = 1; rowIndex < content.length; rowIndex += 1) {
        if (!Array.isArray(content[rowIndex])) {
          diagnostics.push({
            code: 'invalid_row',
            sheetKey: key,
            sheetName,
            message: `表「${sheetName || key}」第 ${rowIndex + 1} 行不是数组。`,
          });
        }
      }
    }
    // Continue collecting diagnostics for structural defects before building.
    if (!Array.isArray(content) || content.length === 0 || !Array.isArray(content[0])) continue;

    const rawUpdateConfig = isPlainObject(rawSheet.updateConfig) ? rawSheet.updateConfig : {};
    const updateConfig: SheetUpdateConfig = {
      ...buildDefaultUpdateConfig(),
    };
    const rawUiSentinel = Number(rawUpdateConfig.uiSentinel);
    if (Number.isFinite(rawUiSentinel) && rawUiSentinel !== -1) {
      warnings.push(`表「${sheetName || key}」的 updateConfig 旧哨兵值已规范化为 -1。`);
    }
    for (const field of UPDATE_CONFIG_UI_ZERO_FIELDS) {
      const rawValue = rawUpdateConfig[field];
      if (Number.isFinite(rawValue)) {
        const numeric = Number(rawValue);
        updateConfig[field] = numeric === 0 ? -1 : numeric;
        if (numeric === 0) {
          warnings.push(`表「${sheetName || key}」的 updateConfig.${field} 旧值 0 已规范化为 -1。`);
        }
      }
    }
    if (typeof rawUpdateConfig.sendRowsSqlTemplate === 'string') {
      updateConfig.sendRowsSqlTemplate = rawUpdateConfig.sendRowsSqlTemplate;
    }
    if (Number.isFinite(rawUpdateConfig.sendLatestRows)) {
      updateConfig.sendLatestRows = Number(rawUpdateConfig.sendLatestRows);
    }

    const rawSeedRows = Array.isArray(rawSheet.seedRows)
      ? rawSheet.seedRows
      : Array.isArray(rawSheet._seedRows)
        ? rawSheet._seedRows
        : null;
    if (Array.isArray(rawSheet._seedRows) && !Array.isArray(rawSheet.seedRows)) {
      warnings.push(`表「${sheetName || key}」的历史字段 _seedRows 已规范化为 seedRows。`);
    }

    const headerRow = (content[0] as unknown[]).map((cell) => normalizeCellValue(cell));
    const dataRows = normalizeDataRows(content.slice(1), true, diagnostics, { sheetKey: key, sheetName });
    const sheetOut: Record<string, unknown> = { ...rawSheet };
    delete sheetOut._seedRows;
    sheetOut.uid = key;
    sheetOut.name = sheetName || key;
    sheetOut.sourceData = mergeSourceData(rawSheet.sourceData);
    sheetOut.content = [headerRow, ...dataRows];
    sheetOut.updateConfig = updateConfig;
    sheetOut.exportConfig = mergeExportConfig(rawSheet.exportConfig, sheetName || key);
    const hasOrderNo = Number.isFinite(rawSheet.orderNo);
    sheetOut.orderNo = hasOrderNo ? Number(rawSheet.orderNo) : 0;
    if (rawSeedRows) {
      sheetOut.seedRows = normalizeDataRows(rawSeedRows, true, diagnostics, { sheetKey: key, sheetName });
    } else {
      delete sheetOut.seedRows;
    }

    normalizedSheets.push({ key, sheet: sheetOut as unknown as TableSheet, hasOrderNo });
  }

  if (diagnostics.length > 0) {
    return { template: null, diagnostics, warnings };
  }

  // Assign stable order numbers to sheets that omitted or invalidated orderNo.
  const usedOrders = new Set<number>(
    normalizedSheets.filter((entry) => entry.hasOrderNo).map((entry) => Math.trunc(entry.sheet.orderNo)),
  );
  let candidateOrder = 0;
  let missingOrderCount = 0;
  for (const entry of normalizedSheets) {
    if (entry.hasOrderNo) {
      entry.sheet.orderNo = Math.trunc(entry.sheet.orderNo);
      continue;
    }
    while (usedOrders.has(candidateOrder)) candidateOrder += 1;
    entry.sheet.orderNo = candidateOrder;
    usedOrders.add(candidateOrder);
    candidateOrder += 1;
    missingOrderCount += 1;
  }
  if (missingOrderCount > 0) {
    warnings.push(`已为 ${missingOrderCount} 张缺少编号的表格补齐顺序号。`);
  }

  const mateRecord = raw.mate as Record<string, unknown>;
  const mate = {
    ...deepClone(mateRecord),
    type: 'chatSheets',
    version: Number.isFinite(mateRecord.version) && Number(mateRecord.version) >= 1
      ? Math.trunc(Number(mateRecord.version))
      : 1,
    updateConfigUiSentinel: -1,
    globalInjectionConfig: mergeGlobalInjectionConfig(mateRecord.globalInjectionConfig),
  };

  const templateObj: Record<string, unknown> = { mate };
  for (const entry of normalizedSheets) {
    templateObj[entry.key] = entry.sheet;
  }
  return {
    template: templateObj as unknown as TableDatabase,
    diagnostics: [],
    warnings,
  };
}

/** Returns structural diagnostics without normalizing/throwing. */
export function validateTemplateObject(input: unknown): TemplateValidationDiagnostic[] {
  return normalizeTemplateInternal(input).diagnostics;
}

/** Normalizes legacy fields and returns warnings; throws on structural defects. */
export function normalizeTemplateWithWarnings(input: unknown): TemplateNormalizeResult {
  const result = normalizeTemplateInternal(input);
  if (!result.template || result.diagnostics.length > 0) {
    throw new TemplatePresetValidationError(
      result.diagnostics.length > 0
        ? result.diagnostics
        : [{ code: 'invalid_template', message: '模板结构无效。' }],
    );
  }
  return { template: result.template, warnings: result.warnings };
}

/** Normalizes a template or throws `TemplatePresetValidationError`. */
export function normalizeTemplateForSave(input: unknown): TableDatabase {
  return normalizeTemplateWithWarnings(input).template;
}

/** Parses a template source into a normalized snapshot, or null when invalid. */
export function createTemplateSnapshot(input: unknown): TemplateSnapshot | null {
  if (input === null || input === undefined) return null;
  try {
    const template = normalizeTemplateForSave(input);
    const templateStr = JSON.stringify(template);
    return { templateStr, templateObj: JSON.parse(templateStr) as TableDatabase };
  } catch {
    return null;
  }
}

export function cloneTemplateDatabase(template: TableDatabase): TableDatabase {
  return deepClone(template);
}

export function computeTemplateFingerprint(template: TableDatabase): string {
  const sheets = getTableSheets(template);
  const snapshot = {
    globalInjectionConfig: template.mate?.globalInjectionConfig ?? null,
    sheets: sheets.map(({ sheetKey, sheet }) => {
      // Runtime grouping hints are never persisted or fingerprinted.
      const updateConfig: Record<string, unknown> = {
        ...(sheet.updateConfig as unknown as Record<string, unknown> ?? {}),
      };
      delete updateConfig.groupId;
      return {
        sheetKey,
        uid: sheet.uid ?? '',
        name: sheet.name ?? '',
        orderNo: sheet.orderNo ?? null,
        content: Array.isArray(sheet.content) ? sheet.content : [],
        seedRows: Array.isArray(sheet.seedRows) ? sheet.seedRows : [],
        sourceData: sheet.sourceData ?? {},
        updateConfig,
        exportConfig: sheet.exportConfig ?? {},
      };
    }),
  };
  return `acu-struct:${sha256Hex(stableStringify(snapshot))}`;
}

/** Builds the legacy-compatible header-only chat sheet guide data from a template. */
export function buildGuideDataFromTemplate(input: unknown): Record<string, unknown> | null {
  const snapshot = createTemplateSnapshot(input);
  if (!snapshot) return null;
  const out: Record<string, unknown> = {
    mate: {
      type: 'chatSheets',
      version: CHAT_SHEET_GUIDE_VERSION,
      globalInjectionConfig: deepClone(snapshot.templateObj.mate.globalInjectionConfig),
    },
  };
  for (const { sheetKey, sheet } of getTableSheets(snapshot.templateObj)) {
    const headerRow = Array.isArray(sheet.content[0]) ? [...sheet.content[0]] : ['row_id'];
    const guideSheet: Record<string, unknown> = {
      uid: sheet.uid || sheetKey,
      name: sheet.name || sheetKey,
      sourceData: deepClone(sheet.sourceData),
      content: [headerRow],
      updateConfig: deepClone(sheet.updateConfig),
      exportConfig: deepClone(sheet.exportConfig),
      orderNo: sheet.orderNo,
    };
    const seedRows = Array.isArray(sheet.seedRows) && sheet.seedRows.length > 0
      ? deepClone(sheet.seedRows)
      : sheet.content.length > 1
        ? deepClone(sheet.content.slice(1))
        : [];
    if (seedRows.length > 0) guideSheet.seedRows = seedRows;
    out[sheetKey] = guideSheet;
  }
  return out;
}

// ── Preset library service ──────────────────────────────────────────────────

function buildEmptyPresetStore(): TemplatePresetStore {
  return { version: 1, presets: {} };
}

function builtinTemplateRecord(info: ReturnType<typeof listBuiltinTemplatePresets>[number]): TemplatePresetResolvedRecord {
  const template = createDefaultTemplate(info.id);
  return {
    name: info.name,
    templateStr: JSON.stringify(template),
    updatedAt: 0,
    builtin: true,
    presetId: info.id,
  };
}

function resolveBuiltinDescriptor(value: string): ReturnType<typeof listBuiltinTemplatePresets>[number] | null {
  const needle = value.trim();
  if (!needle) return null;
  const lower = needle.toLowerCase();
  return listBuiltinTemplatePresets().find(
    (info) => info.id === needle || info.id === lower || info.name === needle,
  ) ?? null;
}

export class TemplatePresetService {
  private readonly options: TemplatePresetServiceOptions;

  constructor(options: TemplatePresetServiceOptions = {}) {
    this.options = options;
  }

  private getStorage(): StorageBackend | null {
    return this.options.storage ?? getConfigStorage();
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private loadStore(): TemplatePresetStore {
    const store = this.getStorage();
    const raw = store?.getItem?.(TEMPLATE_PRESETS_KEY);
    const parsed = raw ? safeJsonParse<unknown>(raw, null) : null;
    const base = buildEmptyPresetStore();
    if (!isPlainObject(parsed)) return base;
    const presets = isPlainObject(parsed.presets) ? parsed.presets : {};
    return {
      ...base,
      ...parsed,
      version: 1,
      presets,
    };
  }

  private saveStore(store: TemplatePresetStore): boolean {
    try {
      const backend = this.getStorage();
      if (!backend?.setItem) return false;
      return backend.setItem(TEMPLATE_PRESETS_KEY, JSON.stringify(store)) !== false;
    } catch {
      return false;
    }
  }

  /** Raw library snapshot including corrupt entries in `names` (legacy visibility rule). */
  readSnapshot(): { names: string[]; byName: Map<string, TemplatePresetLibraryEntry> } {
    const store = this.loadStore();
    const presets = isPlainObject(store.presets) ? store.presets : {};
    const byName = new Map<string, TemplatePresetLibraryEntry>();
    for (const name of Object.keys(presets)) {
      const entry = presets[name];
      if (isPlainObject(entry)) byName.set(name, entry as unknown as TemplatePresetLibraryEntry);
    }
    const names = Object.keys(presets).sort((left, right) => String(left).localeCompare(String(right)));
    return { names, byName };
  }

  /** All preset names: built-ins first, then user presets sorted. */
  listNames(): string[] {
    const builtins = listBuiltinTemplatePresets().map((info) => info.name);
    return [...builtins, ...this.readSnapshot().names];
  }

  list(): TemplatePresetSummary[] {
    const summaries: TemplatePresetSummary[] = listBuiltinTemplatePresets().map((info) => {
      const template = createDefaultTemplate(info.id);
      return {
        name: info.name,
        builtin: true,
        presetId: info.id,
        updatedAt: 0,
        sheetCount: getTableSheets(template).length,
      };
    });
    const snapshot = this.readSnapshot();
    for (const name of snapshot.names) {
      const entry = snapshot.byName.get(name);
      let sheetCount = 0;
      if (entry && typeof entry.templateStr === 'string') {
        const parsed = safeJsonParse<unknown>(entry.templateStr, null);
        if (isPlainObject(parsed)) {
          sheetCount = Object.keys(parsed).filter((key) => key.startsWith('sheet_')).length;
        }
      }
      summaries.push({
        name,
        builtin: false,
        updatedAt: entry && Number.isFinite(entry.updatedAt) ? entry.updatedAt : undefined,
        sheetCount,
      });
    }
    return summaries;
  }

  isBuiltinPreset(name: string): boolean {
    return resolveBuiltinDescriptor(name) !== null;
  }

  /** Resolves a user preset or built-in preset record; returns null when absent. */
  get(name: string): TemplatePresetResolvedRecord | null {
    const needle = String(name ?? '').trim();
    if (!needle) return null;
    const store = this.loadStore();
    const presets = isPlainObject(store.presets) ? store.presets : {};
    const rawEntry = presets[needle];
    if (isPlainObject(rawEntry) && typeof rawEntry.templateStr === 'string') {
      return {
        name: needle,
        templateStr: rawEntry.templateStr,
        updatedAt: Number.isFinite(rawEntry.updatedAt) ? Number(rawEntry.updatedAt) : undefined,
        builtin: false,
      };
    }
    const builtinInfo = resolveBuiltinDescriptor(needle);
    if (builtinInfo) return builtinTemplateRecord(builtinInfo);
    return null;
  }

  /** Resolves a preset name (or the default template when empty) to a normalized database. */
  resolvePresetTemplate(name: string | null | undefined, options: { fallbackToDefault?: boolean } = {}): TableDatabase | null {
    const normalizedName = normalizePresetSelectionName(name);
    if (!normalizedName) {
      return options.fallbackToDefault === false ? null : createDefaultTemplate(DEFAULT_TEMPLATE_PRESET);
    }
    const record = this.get(normalizedName);
    if (!record) return null;
    const snapshot = createTemplateSnapshot(record.templateStr);
    return snapshot ? snapshot.templateObj : null;
  }

  getDefaultTemplate(): TableDatabase {
    return createDefaultTemplate(DEFAULT_TEMPLATE_PRESET);
  }

  save(nameRaw: string, templateSource: TableDatabase | string): boolean {
    const name = String(nameRaw ?? '').trim();
    if (!name || this.isBuiltinPreset(name)) return false;
    let templateStr: string;
    try {
      templateStr = JSON.stringify(normalizeTemplateForSave(templateSource));
    } catch {
      return false;
    }
    const store = this.loadStore();
    const presets = isPlainObject(store.presets) ? store.presets : {};
    presets[name] = { templateStr, updatedAt: this.now() };
    return this.saveStore({ ...store, version: 1, presets });
  }

  rename(nameRaw: string, newNameRaw: string): TemplatePresetRenameResult {
    const name = String(nameRaw ?? '').trim();
    const newName = String(newNameRaw ?? '').trim();
    if (!name || !newName) {
      return { ok: false, code: 'invalid_name', error: '模板预设名称不能为空。' };
    }
    if (this.isBuiltinPreset(name)) {
      return { ok: false, code: 'builtin_preset', error: '内置模板预设不能重命名。' };
    }
    if (name === newName) {
      return { ok: false, code: 'same_name', error: '新名称不能与旧名称相同。' };
    }
    const store = this.loadStore();
    const presets = isPlainObject(store.presets) ? store.presets : {};
    const source = presets[name];
    if (!isPlainObject(source)) {
      return { ok: false, code: 'source_not_found', error: '找不到源模板预设。' };
    }
    if (Object.prototype.hasOwnProperty.call(presets, newName) || this.isBuiltinPreset(newName)) {
      return { ok: false, code: 'target_exists', error: '目标模板预设名称已存在。' };
    }
    const updated = { ...source, updatedAt: this.now() };
    const nextPresets: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(presets)) {
      if (key === name) nextPresets[newName] = updated;
      else nextPresets[key] = value;
    }
    if (!this.saveStore({ ...store, version: 1, presets: nextPresets })) {
      return { ok: false, code: 'storage_error', error: '保存模板预设库失败。' };
    }
    return { ok: true };
  }

  delete(nameRaw: string): boolean {
    const name = String(nameRaw ?? '').trim();
    if (!name || this.isBuiltinPreset(name)) return false;
    const store = this.loadStore();
    const presets = isPlainObject(store.presets) ? store.presets : {};
    if (!Object.prototype.hasOwnProperty.call(presets, name)) return false;
    const nextPresets = { ...presets };
    delete nextPresets[name];
    return this.saveStore({ ...store, version: 1, presets: nextPresets });
  }

  ensureUniqueName(baseNameRaw: string): string {
    const baseName = String(baseNameRaw ?? '').trim();
    if (!baseName) return '';
    const names = new Set(this.listNames());
    if (!names.has(baseName)) return baseName;
    for (let index = 2; index <= 99; index += 1) {
      const candidate = `${baseName} (${index})`;
      if (!names.has(candidate)) return candidate;
    }
    return `${baseName} (${this.now()})`;
  }

  describePresetName(name: string | null | undefined): string {
    const normalized = normalizePresetSelectionName(name);
    return normalized || '默认预设';
  }

  /** Validates and normalizes imported JSON without touching the preset library. */
  parseImportedTemplate(raw: string | unknown): TemplatePresetParseResult {
    const parsedInput = typeof raw === 'string' ? safeJsonParse<unknown>(raw) : deepClone(raw);
    if (parsedInput === null || parsedInput === undefined) {
      throw new TemplatePresetValidationError([
        { code: 'invalid_json', message: '导入内容不是有效的 JSON。' },
      ]);
    }
    let templateSource: unknown = parsedInput;
    let derivedName: string | undefined;
    if (isPlainObject(parsedInput) && !parsedInput.mate) {
      if (parsedInput.format === TEMPLATE_EXPORT_FORMAT || 'template' in parsedInput || 'templateStr' in parsedInput) {
        const envelope = parsedInput;
        if (typeof envelope.name === 'string' && envelope.name.trim()) derivedName = envelope.name.trim();
        if (envelope.template !== undefined) {
          templateSource = envelope.template;
        } else if (typeof envelope.templateStr === 'string') {
          const inner = safeJsonParse<unknown>(envelope.templateStr, null);
          if (inner === null) {
            throw new TemplatePresetValidationError([
              { code: 'invalid_json', message: '导入封装的 templateStr 不是有效的 JSON。' },
            ]);
          }
          templateSource = inner;
        }
      }
    }
    const { template, warnings } = normalizeTemplateWithWarnings(templateSource);
    return {
      template,
      templateStr: JSON.stringify(template),
      name: derivedName,
      warnings,
    };
  }

  /**
   * Imports a template JSON payload and (by default) persists it into the
   * user preset library under a unique name.
   */
  importJson(
    raw: string | unknown,
    options: { name?: string; persist?: boolean; overwrite?: boolean } = {},
  ): TemplatePresetImportResult {
    const parsed = this.parseImportedTemplate(raw);
    const desiredName = String(options.name ?? parsed.name ?? '导入模板').trim() || '导入模板';
    if (options.persist === false) {
      return { ...parsed, name: desiredName, saved: false };
    }
    const builtinCollision = this.isBuiltinPreset(desiredName);
    if (builtinCollision && options.overwrite) {
      return { ...parsed, name: desiredName, saved: false, error: 'builtin_preset' };
    }
    const finalName = options.overwrite && !builtinCollision
      ? desiredName
      : this.ensureUniqueName(desiredName);
    const saved = this.save(finalName, parsed.template);
    return { ...parsed, name: finalName, saved };
  }

  exportPresetJson(
    nameRaw: string,
    options: { pretty?: boolean; envelope?: boolean } = {},
  ): string | null {
    const record = this.get(String(nameRaw ?? '').trim());
    if (!record) return null;
    const snapshot = createTemplateSnapshot(record.templateStr);
    if (!snapshot) return null;
    return this.serializeTemplate(snapshot.templateObj, {
      pretty: options.pretty,
      envelope: options.envelope,
      name: record.name,
    });
  }

  exportTemplateJson(
    templateSource: TableDatabase | string,
    options: { pretty?: boolean; envelope?: boolean; name?: string } = {},
  ): string {
    return this.serializeTemplate(normalizeTemplateForSave(templateSource), options);
  }

  private serializeTemplate(
    template: TableDatabase,
    options: { pretty?: boolean; envelope?: boolean; name?: string },
  ): string {
    if (!options.envelope) {
      return options.pretty ? JSON.stringify(template, null, 2) : JSON.stringify(template);
    }
    const envelope: TemplatePresetExportEnvelope = {
      format: TEMPLATE_EXPORT_FORMAT,
      version: TEMPLATE_EXPORT_VERSION,
      ...(options.name ? { name: options.name } : {}),
      exportedAt: this.now(),
      template,
    };
    return options.pretty ? JSON.stringify(envelope, null, 2) : JSON.stringify(envelope);
  }
}

