/**
 * Sheet identity across template versions.
 *
 * A sheet is identified by uid, canonical display name / declared aliases, and
 * column structure similarity. Merging carries historical data into the current
 * template structure without silently dropping unmatched sheets or columns.
 */
import { MAX_SHEET_SLUG_LENGTH, ROW_ID_COLUMN } from '../../core/constants';
import {
  getTableSheets,
  isTableSheet,
  type SheetIdentity,
  type TableDatabase,
  type TableMate,
  type TableRow,
  type TableSheet,
} from '../../core/types/table';
import { deepClone } from '../../core/utils/json';
import { derivePhysicalTableName, toAsciiSlug } from '../../data/sqlite/schema-mapper';

export interface SheetIdentityCandidate {
  sheetKey: string;
  sheet: TableSheet;
}

export interface SheetIdentityMatch {
  sheetKey: string;
  sheet: TableSheet;
  score: number;
  reason: 'sheet_key' | 'uid' | 'canonical_name' | 'alias' | 'columns';
  columnSimilarity: number;
}

export interface MatchSheetIdentityOptions {
  /** Known source sheetKey (when matching a persisted sheet against a template). */
  sheetKey?: string;
  minColumnSimilarity?: number;
}

export interface ExistingSheetIdentity {
  canonicalName: string;
  sheetKey: string;
}

export interface StableSheetKeyAllocationOptions {
  existing?: readonly ExistingSheetIdentity[];
}

export interface SheetKeyAllocationResult {
  keys: Array<string | null>;
  diagnostics: Array<{
    code: 'empty_name' | 'duplicate_canonical_name' | 'duplicate_sheet_key';
    index: number;
    originalName: string;
    canonicalName: string;
    candidateKey: string | null;
    conflictsWithIndex?: number;
  }>;
}

export interface TemplateSheetMatch {
  templateSheetKey: string;
  dataSheetKey: string;
  score: number;
  reason: SheetIdentityMatch['reason'];
  columnSimilarity: number;
}

export interface TemplateMergeResult {
  database: TableDatabase;
  matches: TemplateSheetMatch[];
  unmatchedTemplateKeys: string[];
  unmatchedDataKeys: string[];
  warnings: string[];
}

export interface MergeDatabaseWithTemplateOptions {
  minColumnSimilarity?: number;
  /** Keep data sheets that have no template counterpart (default true). */
  preserveUnmatchedData?: boolean;
}

const DEFAULT_MIN_COLUMN_SIMILARITY = 0.5;

/** Comparison-only normalization; never written back to the display name. */
export function canonicalizeDisplayName(value: unknown): string {
  return String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US');
}

export function buildStableSheetKeyCandidate(displayName: unknown): string | null {
  const slug = toAsciiSlug(displayName, MAX_SHEET_SLUG_LENGTH);
  return slug ? `sheet_${slug}` : null;
}

function stableHash(value: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const char of value) {
    hash ^= BigInt(char.codePointAt(0)!);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0').slice(0, 10);
}

function truncateForHash(slug: string): string {
  return slug.slice(0, Math.max(1, MAX_SHEET_SLUG_LENGTH - 11)).replace(/_+$/g, '') || 'sheet';
}

/** Allocates stable `sheet_*` keys while preserving supplied persisted identities. */
export function allocateStableSheetKeys(
  displayNames: readonly unknown[],
  options: StableSheetKeyAllocationOptions = {},
): SheetKeyAllocationResult {
  const canonicalNames = displayNames.map(canonicalizeDisplayName);
  const slugs = displayNames.map(name => toAsciiSlug(name, MAX_SHEET_SLUG_LENGTH));
  const diagnostics: SheetKeyAllocationResult['diagnostics'] = [];
  const firstCanonicalIndex = new Map<string, number>();
  const slugGroups = new Map<string, number[]>();
  const existingByCanonicalName = new Map<string, string>();
  const reservedKeys = new Set<string>();
  for (const existing of options.existing ?? []) {
    const canonicalName = canonicalizeDisplayName(existing.canonicalName);
    const sheetKey = String(existing.sheetKey || '');
    if (canonicalName && sheetKey) existingByCanonicalName.set(canonicalName, sheetKey);
    if (sheetKey) reservedKeys.add(sheetKey.toLowerCase());
  }

  canonicalNames.forEach((canonicalName, index) => {
    const originalName = String(displayNames[index] ?? '');
    if (!canonicalName || !slugs[index]) {
      diagnostics.push({ code: 'empty_name', index, originalName, canonicalName, candidateKey: null });
      return;
    }
    const firstIndex = firstCanonicalIndex.get(canonicalName);
    if (firstIndex === undefined) firstCanonicalIndex.set(canonicalName, index);
    else {
      diagnostics.push({
        code: 'duplicate_canonical_name',
        index,
        originalName,
        canonicalName,
        candidateKey: null,
        conflictsWithIndex: firstIndex,
      });
    }
    const group = slugGroups.get(slugs[index]) || [];
    group.push(index);
    slugGroups.set(slugs[index], group);
  });

  const keys: Array<string | null> = slugs.map((slug, index) => {
    if (!slug || !canonicalNames[index]) return null;
    const existingKey = existingByCanonicalName.get(canonicalNames[index]);
    if (existingKey) return existingKey;
    const group = slugGroups.get(slug) || [];
    const bareKey = `sheet_${slug}`;
    if (group.length === 1 && !reservedKeys.has(bareKey.toLowerCase())) return bareKey;
    return `sheet_${truncateForHash(slug)}_${stableHash(canonicalNames[index])}`;
  });

  const firstKeyIndex = new Map<string, number>();
  keys.forEach((key, index) => {
    if (!key) return;
    const firstIndex = firstKeyIndex.get(key);
    if (firstIndex === undefined) firstKeyIndex.set(key, index);
    else {
      diagnostics.push({
        code: 'duplicate_sheet_key',
        index,
        originalName: String(displayNames[index] ?? ''),
        canonicalName: canonicalNames[index],
        candidateKey: key,
        conflictsWithIndex: firstIndex,
      });
    }
  });
  return { keys, diagnostics };
}

function readTableAliases(sheet: TableSheet): string[] {
  const raw = (sheet?.sourceData as unknown as Record<string, unknown> | undefined)?.tableAliases;
  if (!Array.isArray(raw)) return [];
  return raw.map(value => String(value ?? '').trim()).filter(Boolean);
}

/** Canonical identity set: display name plus explicit `tableAliases`. */
export function collectSheetIdentityCanonicals(sheet: TableSheet): string[] {
  const identities = new Set<string>();
  const name = canonicalizeDisplayName(sheet?.name);
  if (name) identities.add(name);
  for (const alias of readTableAliases(sheet)) {
    const canonical = canonicalizeDisplayName(alias);
    if (canonical) identities.add(canonical);
  }
  return [...identities];
}

export function getSheetHeaders(sheet: Pick<TableSheet, 'content'>): string[] {
  const header = Array.isArray(sheet?.content?.[0]) ? sheet.content[0] : [];
  return header.map(cell => String(cell ?? '').trim()).filter(Boolean);
}

export function getSheetIdentity(sheet: TableSheet, sheetKey: string): SheetIdentity {
  return {
    sheetKey,
    uid: String(sheet.uid || sheetKey),
    name: String(sheet.name ?? ''),
    canonicalName: canonicalizeDisplayName(sheet.name),
    physicalTableName: derivePhysicalTableName(sheet, sheetKey),
  };
}

/** Jaccard similarity over normalized non-row_id header labels. */
export function computeColumnSimilarity(left: Pick<TableSheet, 'content'>, right: Pick<TableSheet, 'content'>): number {
  const leftColumns = new Set(
    getSheetHeaders(left)
      .map(canonicalizeDisplayName)
      .filter(name => name && name !== ROW_ID_COLUMN),
  );
  const rightColumns = new Set(
    getSheetHeaders(right)
      .map(canonicalizeDisplayName)
      .filter(name => name && name !== ROW_ID_COLUMN),
  );
  if (leftColumns.size === 0 || rightColumns.size === 0) return 0;
  let intersection = 0;
  for (const column of leftColumns) {
    if (rightColumns.has(column)) intersection += 1;
  }
  const union = leftColumns.size + rightColumns.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function listSheetCandidates(
  source: TableDatabase | Record<string, unknown> | readonly SheetIdentityCandidate[] | null | undefined,
): SheetIdentityCandidate[] {
  if (!source) return [];
  if (Array.isArray(source)) {
    return (source as readonly SheetIdentityCandidate[])
      .filter(item => item && typeof item.sheetKey === 'string' && isTableSheet(item.sheet))
      .map(item => ({ sheetKey: item.sheetKey, sheet: item.sheet }));
  }
  return getTableSheets(source as TableDatabase).map(entry => ({ sheetKey: entry.sheetKey, sheet: entry.sheet }));
}

/**
 * Finds the best matching sheet candidate by sheetKey, uid, canonical name /
 * alias, then column similarity.
 */
export function matchSheetIdentity(
  sheet: TableSheet,
  candidates: TableDatabase | Record<string, unknown> | readonly SheetIdentityCandidate[],
  options: MatchSheetIdentityOptions = {},
): SheetIdentityMatch | null {
  if (!isTableSheet(sheet)) return null;
  const list = listSheetCandidates(candidates);
  if (list.length === 0) return null;

  const sourceKey = options.sheetKey ? String(options.sheetKey) : null;
  const sourceUid = typeof sheet.uid === 'string' ? sheet.uid.trim() : '';
  const sourceIdentities = new Set(collectSheetIdentityCanonicals(sheet));
  const sourceCanonicalName = canonicalizeDisplayName(sheet.name);
  const minSimilarity = options.minColumnSimilarity ?? DEFAULT_MIN_COLUMN_SIMILARITY;

  let best: SheetIdentityMatch | null = null;
  for (const candidate of list) {
    const similarity = computeColumnSimilarity(sheet, candidate.sheet);
    const candidateIdentities = collectSheetIdentityCanonicals(candidate.sheet);
    let score = 0;
    let reason: SheetIdentityMatch['reason'] | null = null;

    if (sourceKey && candidate.sheetKey === sourceKey) {
      score = 100;
      reason = 'sheet_key';
    } else if (sourceUid && candidate.sheet.uid && candidate.sheet.uid === sourceUid) {
      score = 90;
      reason = 'uid';
    } else if (sourceCanonicalName && candidateIdentities.includes(sourceCanonicalName)) {
      score = 80;
      reason = 'canonical_name';
    } else if (candidateIdentities.some(identity => sourceIdentities.has(identity))) {
      score = 75;
      reason = 'alias';
    } else if (similarity >= minSimilarity) {
      score = 40 + similarity * 20;
      reason = 'columns';
    }

    if (!reason) continue;
    const match: SheetIdentityMatch = {
      sheetKey: candidate.sheetKey,
      sheet: candidate.sheet,
      score,
      reason,
      columnSimilarity: similarity,
    };
    if (!best || match.score > best.score || (match.score === best.score && match.sheetKey < best.sheetKey)) {
      best = match;
    }
  }
  return best;
}

function headersEqual(left: TableRow, right: TableRow): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (String(left[index] ?? '').trim() !== String(right[index] ?? '').trim()) return false;
  }
  return true;
}

function mapRowToTemplateColumns(
  templateHeader: TableRow,
  dataHeader: TableRow,
  row: TableRow,
  droppedColumns: Set<string>,
): TableRow {
  if (headersEqual(templateHeader, dataHeader)) return [...row];
  const dataIndexByName = new Map<string, number>();
  for (let index = 1; index < dataHeader.length; index += 1) {
    const name = String(dataHeader[index] ?? '').trim();
    if (name && !dataIndexByName.has(name)) dataIndexByName.set(name, index);
  }
  const templateNames = new Set<string>();
  const mapped: TableRow = new Array(templateHeader.length).fill(null);
  mapped[0] = row[0] ?? null;
  for (let index = 1; index < templateHeader.length; index += 1) {
    const name = String(templateHeader[index] ?? '').trim();
    templateNames.add(name);
    const sourceIndex = name ? dataIndexByName.get(name) : undefined;
    if (sourceIndex !== undefined && sourceIndex < row.length) mapped[index] = row[sourceIndex] ?? null;
  }
  for (const [name, sourceIndex] of dataIndexByName) {
    if (!templateNames.has(name) && sourceIndex < row.length && String(row[sourceIndex] ?? '').trim() !== '') {
      droppedColumns.add(name);
    }
  }
  return mapped;
}

function mergeMatchedSheet(
  templateSheet: TableSheet,
  dataSheet: TableSheet,
  warnings: string[],
  sheetKey: string,
): TableSheet {
  const merged = deepClone(templateSheet) as TableSheet;
  const templateHeader = Array.isArray(templateSheet.content?.[0]) ? templateSheet.content[0] : [];
  const dataContent = Array.isArray(dataSheet.content) ? dataSheet.content : [];
  const dataHeader = Array.isArray(dataContent[0]) ? dataContent[0] : [];
  const dataRows = dataContent.slice(1).filter((row): row is TableRow => Array.isArray(row));

  if (templateHeader.length === 0) {
    merged.content = dataContent.length > 0 ? deepClone(dataContent) : [[ROW_ID_COLUMN]];
    return merged;
  }

  const droppedColumns = new Set<string>();
  const mappedRows = dataRows.map(row => mapRowToTemplateColumns(templateHeader, dataHeader, row, droppedColumns));
  merged.content = [deepClone(templateHeader), ...mappedRows];
  if (droppedColumns.size > 0) {
    warnings.push(
      `表「${templateSheet.name || sheetKey}」(${sheetKey}) 合并时丢弃了模板中不存在的列：${[...droppedColumns].join('、')}。`,
    );
  }
  return merged;
}

function cloneMate(mate: TableMate | undefined, fallback: TableMate | undefined): TableMate {
  const source = mate ?? fallback;
  if (source && typeof source === 'object') return deepClone(source) as TableMate;
  return {
    type: 'chatSheets',
    version: 1,
    updateConfigUiSentinel: -1,
    globalInjectionConfig: {
      readableEntryPlacement: { position: '', depth: 0, order: 0 },
      wrapperPlacement: { position: '', depth: 0, order: 0 },
    },
  };
}

/**
 * Merges historical database sheets into the current template structure.
 *
 * Template metadata and order win for matched sheets; historical rows are
 * mapped by header name. Unmatched data sheets are preserved by default.
 */
export function mergeDatabaseWithTemplate(
  database: TableDatabase | null | undefined,
  templateDatabase: TableDatabase | null | undefined,
  options: MergeDatabaseWithTemplateOptions = {},
): TemplateMergeResult {
  const dataDb = (database && typeof database === 'object' ? database : {}) as TableDatabase;
  const templateDb = (templateDatabase && typeof templateDatabase === 'object'
    ? templateDatabase
    : {}) as TableDatabase;
  const result: TableDatabase = { mate: cloneMate(templateDb.mate, dataDb.mate) };
  const matches: TemplateSheetMatch[] = [];
  const unmatchedTemplateKeys: string[] = [];
  const unmatchedDataKeys: string[] = [];
  const warnings: string[] = [];

  const dataCandidates = listSheetCandidates(dataDb);
  const matchedDataKeys = new Set<string>();
  const templateEntries = listSheetCandidates(templateDb);

  for (const templateEntry of templateEntries) {
    const available = dataCandidates.filter(candidate => !matchedDataKeys.has(candidate.sheetKey));
    const match = matchSheetIdentity(templateEntry.sheet, available, {
      sheetKey: templateEntry.sheetKey,
      minColumnSimilarity: options.minColumnSimilarity,
    });
    if (!match) {
      unmatchedTemplateKeys.push(templateEntry.sheetKey);
      result[templateEntry.sheetKey] = deepClone(templateEntry.sheet);
      continue;
    }
    matchedDataKeys.add(match.sheetKey);
    result[templateEntry.sheetKey] = mergeMatchedSheet(
      templateEntry.sheet,
      match.sheet,
      warnings,
      templateEntry.sheetKey,
    );
    matches.push({
      templateSheetKey: templateEntry.sheetKey,
      dataSheetKey: match.sheetKey,
      score: match.score,
      reason: match.reason,
      columnSimilarity: match.columnSimilarity,
    });
  }

  if (options.preserveUnmatchedData !== false) {
    for (const candidate of dataCandidates) {
      if (matchedDataKeys.has(candidate.sheetKey)) continue;
      unmatchedDataKeys.push(candidate.sheetKey);
      if (!(candidate.sheetKey in result)) {
        result[candidate.sheetKey] = deepClone(candidate.sheet);
      }
    }
  }

  return { database: result, matches, unmatchedTemplateKeys, unmatchedDataKeys, warnings };
}
