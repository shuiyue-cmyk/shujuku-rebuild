/**
 * domain/table/summary-timeline.ts — Chronicle/summary index code sequencing
 * and catalog structural integrity repair.
 *
 * Pure functions only. Zero global mutable state, zero legacy imports.
 */

import {
  getSortedSheets,
  type GlobalInjectionConfig,
  type PlacementConfig,
  type TableCatalog,
  type TableCellValue,
  type TableMate,
  type TableRow,
  type TableSheet,
} from '../../core/table-model';
import { cloneCatalogPreservingExtras } from './sheet-extras';

/**
 * Master (`d681465c` `isSummaryOrOutlineTable_ACU`) summary-sheet scope:
 * only these exact display names receive special-index renumbering. The
 * previous broad substring match (any name containing 纪要/大纲/总结/…)
 * renumbered custom sheets master never touched.
 */
export const SUMMARY_SHEET_EXACT_NAMES: ReadonlySet<string> = new Set([
  '纪要表',
  '总结表',
  '总体大纲',
]);

const EXACT_INDEX_HEADER_NAMES: ReadonlySet<string> = new Set([
  'code_index',
  'index_code',
  '编码索引',
  '纪要编码',
  '事件编码',
  '索引编码',
  '编码',
  '索引',
]);

const PARTIAL_INDEX_HEADER_PATTERN = /code_index|index_code|编码|索引/i;

const DEFAULT_PLACEMENT: PlacementConfig = {
  position: 'at_depth_as_system',
  depth: 2,
  order: 10000,
};

function createDefaultGlobalInjectionConfig(): GlobalInjectionConfig {
  return {
    readableEntryPlacement: { ...DEFAULT_PLACEMENT },
    wrapperPlacement: { ...DEFAULT_PLACEMENT },
  };
}

function createDefaultMate(): TableMate {
  return {
    type: 'chatSheets',
    version: 1,
    updateConfigUiSentinel: -1,
    globalInjectionConfig: createDefaultGlobalInjectionConfig(),
  };
}

function normalizeHeaderText(cell: TableCellValue | undefined): string {
  if (cell === null || cell === undefined) return '';
  return String(cell).trim();
}

function isBlankCell(cell: TableCellValue | undefined): boolean {
  if (cell === null || cell === undefined) return true;
  if (typeof cell === 'number') return !Number.isFinite(cell);
  return cell.trim().length === 0;
}

/**
 * Returns the 1-based content column index for a sheet's summary/chronicle
 * index code column, or `-1` when the sheet has no data columns.
 *
 * Detection mirrors master `getSummaryIndexColumnIndex_ACU`: prefer a
 * "编码/索引" header, and when none exists fall back to the LAST data
 * column (instead of giving up). Callers must gate on
 * {@link isSummaryOrChronicleSheet} — the fallback alone does not make a
 * sheet a summary sheet.
 */
export function getSummaryIndexColumnIndex(sheet: TableSheet): number {
  const headers = sheet.content[0];
  if (!Array.isArray(headers) || headers.length <= 1) {
    return -1;
  }

  // Pass 1: exact canonical header match (skip column 0, which is row_id).
  for (let i = 1; i < headers.length; i += 1) {
    const text = normalizeHeaderText(headers[i]).toLowerCase();
    if (text && EXACT_INDEX_HEADER_NAMES.has(text)) {
      return i;
    }
  }

  // Pass 2: substring match for index/code headers (master: /编码|索引/).
  for (let i = 1; i < headers.length; i += 1) {
    const text = normalizeHeaderText(headers[i]);
    if (text && PARTIAL_INDEX_HEADER_PATTERN.test(text)) {
      return i;
    }
  }

  // Pass 3 (master fallback): the last column is the index column.
  return headers.length - 1;
}

/**
 * Master-scope summary/chronicle recognition: ONLY the exact names
 * `纪要表` / `总结表` / `总体大纲` qualify (see `SUMMARY_SHEET_EXACT_NAMES`).
 */
export function isSummaryOrChronicleSheet(sheet: TableSheet): boolean {
  return SUMMARY_SHEET_EXACT_NAMES.has((sheet.name ?? '').trim());
}

/** Alias naming the master `isSummaryOrOutlineTable_ACU` scope. */
export const isSpecialIndexSummarySheet = isSummaryOrChronicleSheet;

/**
 * Formats a sequential summary index code (e.g. `1` -> `AM0001`).
 */
export function formatSummaryIndexCode(sequenceNumber: number, prefix = 'AM'): string {
  const safeSeq = Number.isFinite(sequenceNumber) ? Math.max(1, Math.floor(sequenceNumber)) : 1;
  const cleanPrefix = (prefix.trim().replace(/[^A-Za-z]/g, '').toUpperCase()) || 'AM';
  return `${cleanPrefix}${String(safeSeq).padStart(4, '0')}`;
}

export interface ApplySummaryIndexOptions {
  /**
   * Master special-index-lock semantics (`isSpecialIndexLockEnabled_ACU`,
   * default `true`): when ENABLED, the whole index column is renumbered
   * sequentially; when disabled, codes are left completely intact.
   * `enabled`/`renumber` are accepted aliases; omitted means enabled
   * (master default-locked), matching the settings default.
   */
  readonly locked?: boolean;
  readonly enabled?: boolean;
  readonly renumber?: boolean;
  readonly prefix?: string;
}

export interface ApplySummaryIndexResult {
  readonly sheet: TableSheet;
  readonly reassignedCount: number;
}

/**
 * Applies master special-index sequencing to one summary/chronicle sheet
 * (P0-09): when the special index lock is ENABLED (`locked`/`enabled`/
 * `renumber` true, the master default), EVERY data row's index code is
 * rewritten sequentially by position — `AM0001`, `AM0002`, … — so missing,
 * garbled, and duplicate codes are all repaired. When DISABLED, the sheet
 * is returned untouched (existing codes, valid or not, stay as-is),
 * matching `applySpecialIndexSequenceToSummaryTables_ACU`'s early return.
 */
export function applySummaryIndexSequence(
  sheet: TableSheet,
  options: ApplySummaryIndexOptions = {},
): ApplySummaryIndexResult {
  const enabled = options.enabled ?? options.renumber ?? options.locked ?? true;
  if (enabled !== true) {
    return { sheet, reassignedCount: 0 };
  }

  const indexCol = getSummaryIndexColumnIndex(sheet);
  if (indexCol < 1 || sheet.content.length <= 1) {
    return { sheet, reassignedCount: 0 };
  }

  // Master `formatSummaryIndexCode_ACU` is always AM-prefixed; only an
  // explicit caller prefix overrides it.
  const prefix = options.prefix
    ? options.prefix.trim().replace(/[^A-Za-z]/g, '').toUpperCase() || 'AM'
    : 'AM';

  const nextRows: TableRow[] = sheet.content.map(row => row.slice());
  let reassignedCount = 0;

  for (let r = 1; r < nextRows.length; r += 1) {
    const row = nextRows[r]!;
    while (row.length <= indexCol) {
      row.push(null);
    }
    const target = formatSummaryIndexCode(r, prefix);
    const raw = row[indexCol];
    const current = raw === null || raw === undefined ? '' : String(raw).trim();
    if (current !== target) {
      row[indexCol] = target;
      reassignedCount += 1;
    }
  }

  if (reassignedCount === 0) {
    return { sheet, reassignedCount: 0 };
  }

  return {
    sheet: {
      ...sheet,
      content: nextRows,
    },
    reassignedCount,
  };
}

export interface CatalogRepairResult {
  readonly catalog: TableCatalog;
  readonly repairs: string[];
}

function isValidPlacement(value: unknown): value is PlacementConfig {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.position === 'string' &&
    typeof candidate.depth === 'number' &&
    Number.isFinite(candidate.depth) &&
    typeof candidate.order === 'number' &&
    Number.isFinite(candidate.order)
  );
}

function repairMate(catalog: TableCatalog, repairs: string[]): void {
  const defaultMate = createDefaultMate();
  const rawMate = catalog.mate as unknown;
  if (!rawMate || typeof rawMate !== 'object') {
    catalog.mate = defaultMate;
    repairs.push('Initialized missing catalog.mate metadata.');
    return;
  }

  const mate = catalog.mate;
  if (typeof mate.type !== 'string' || mate.type.trim().length === 0) {
    mate.type = defaultMate.type;
    repairs.push('Repaired empty catalog.mate.type.');
  }
  if (typeof mate.version !== 'number' || !Number.isFinite(mate.version)) {
    mate.version = defaultMate.version;
    repairs.push('Repaired invalid catalog.mate.version.');
  }
  if (typeof mate.updateConfigUiSentinel !== 'number' || !Number.isFinite(mate.updateConfigUiSentinel)) {
    mate.updateConfigUiSentinel = defaultMate.updateConfigUiSentinel;
    repairs.push('Repaired invalid catalog.mate.updateConfigUiSentinel.');
  }
  const rawInjection = mate.globalInjectionConfig as unknown;
  if (!rawInjection || typeof rawInjection !== 'object') {
    mate.globalInjectionConfig = createDefaultGlobalInjectionConfig();
    repairs.push('Repaired missing catalog.mate.globalInjectionConfig.');
    return;
  }
  if (!isValidPlacement(mate.globalInjectionConfig.readableEntryPlacement)) {
    mate.globalInjectionConfig.readableEntryPlacement = { ...DEFAULT_PLACEMENT };
    repairs.push('Repaired catalog.mate.globalInjectionConfig.readableEntryPlacement.');
  }
  if (!isValidPlacement(mate.globalInjectionConfig.wrapperPlacement)) {
    mate.globalInjectionConfig.wrapperPlacement = { ...DEFAULT_PLACEMENT };
    repairs.push('Repaired catalog.mate.globalInjectionConfig.wrapperPlacement.');
  }
}

function parsePositiveInt(raw: TableCellValue | undefined): number | null {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) {
    return raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      if (parsed > 0) return parsed;
    }
  }
  return null;
}

/**
 * Repairs catalog integrity non-destructively:
 * - ensures valid `mate` metadata
 * - ensures valid sequential `orderNo` per sheet
 * - normalizes header and data row widths
 * - repairs missing or duplicate `row_id` values at column 0
 */
export function repairCatalogIntegrity(catalog: TableCatalog): CatalogRepairResult {
  const repaired = cloneCatalogPreservingExtras(catalog);
  const repairs: string[] = [];

  repairMate(repaired, repairs);

  const sortedEntries = getSortedSheets(repaired);
  let fallbackOrderNo = 0;
  const usedOrderNos = new Set<number>();

  for (const { sheetKey, sheet } of sortedEntries) {
    // Repair orderNo, including duplicates: orderNo must be unique per sheet
    // for stable display ordering.
    if (typeof sheet.orderNo !== 'number' || !Number.isFinite(sheet.orderNo) || sheet.orderNo < 0) {
      sheet.orderNo = fallbackOrderNo;
      repairs.push(`${sheetKey}: assigned valid orderNo=${fallbackOrderNo}.`);
    } else if (usedOrderNos.has(Math.floor(sheet.orderNo))) {
      sheet.orderNo = fallbackOrderNo;
      repairs.push(`${sheetKey}: reassigned duplicate orderNo to ${fallbackOrderNo}.`);
    }
    usedOrderNos.add(Math.floor(sheet.orderNo));
    fallbackOrderNo = Math.max(fallbackOrderNo, Math.floor(sheet.orderNo)) + 1;

    // Repair missing/empty header row
    if (!Array.isArray(sheet.content) || sheet.content.length === 0) {
      sheet.content = [['row_id']];
      repairs.push(`${sheetKey}: initialized missing header row.`);
      continue;
    }

    const rawHeader = sheet.content[0];
    if (!Array.isArray(rawHeader) || rawHeader.length === 0) {
      sheet.content[0] = ['row_id'];
      repairs.push(`${sheetKey}: replaced empty header row with ['row_id'].`);
    }

    const headerRow = sheet.content[0]!;
    for (let c = 0; c < headerRow.length; c += 1) {
      if (headerRow[c] === undefined) {
        headerRow[c] = null;
      }
    }

    // Rows wider than the header carry real cell data: extend the header
    // with synthesized names instead of silently discarding trailing cells.
    let maxRowWidth = headerRow.length;
    for (let r = 1; r < sheet.content.length; r += 1) {
      const candidate = sheet.content[r];
      if (Array.isArray(candidate) && candidate.length > maxRowWidth) {
        maxRowWidth = candidate.length;
      }
    }
    let extendedHeaderCount = 0;
    if (maxRowWidth > headerRow.length) {
      const existingHeaderTexts = new Set(
        headerRow.map(cell => (cell === null || cell === undefined ? '' : String(cell).trim())),
      );
      for (let c = headerRow.length; c < maxRowWidth; c += 1) {
        let name = `溢出列${c - headerRow.length + 1}`;
        let suffix = 1;
        while (existingHeaderTexts.has(name)) {
          suffix += 1;
          name = `溢出列${c - headerRow.length + 1}_${suffix}`;
        }
        existingHeaderTexts.add(name);
        headerRow.push(name);
        extendedHeaderCount += 1;
      }
    }
    const headerWidth = Math.max(1, headerRow.length);

    // Track existing valid row_ids to allocate non-colliding integer IDs.
    let maxIntId = 0;
    const rawRowIds = new Set<string>();
    for (let r = 1; r < sheet.content.length; r += 1) {
      const row = sheet.content[r];
      if (!Array.isArray(row)) continue;
      const cell = row[0];
      const intId = parsePositiveInt(cell);
      if (intId !== null && intId > maxIntId) {
        maxIntId = intId;
      }
      if (!isBlankCell(cell)) {
        rawRowIds.add(String(cell).trim());
      }
    }

    const allocateRowId = (usedIds: Set<string>): number => {
      let candidate = maxIntId + 1;
      while (usedIds.has(String(candidate)) || rawRowIds.has(String(candidate))) {
        candidate += 1;
      }
      maxIntId = candidate;
      usedIds.add(String(candidate));
      rawRowIds.add(String(candidate));
      return candidate;
    };

    const usedIds = new Set<string>();
    let paddedCount = 0;
    let repairedIdCount = 0;

    for (let r = 1; r < sheet.content.length; r += 1) {
      let row = sheet.content[r];
      if (!Array.isArray(row)) {
        row = new Array<TableCellValue>(headerWidth).fill(null);
        sheet.content[r] = row;
        paddedCount += 1;
      }

      if (row.length < headerWidth) {
        while (row.length < headerWidth) {
          row.push(null);
        }
        paddedCount += 1;
      }
      // Rows can no longer exceed headerWidth: the header was extended above
      // to cover the widest row, so no cell data is discarded here.

      for (let c = 0; c < headerWidth; c += 1) {
        if (row[c] === undefined) {
          row[c] = null;
        }
      }

      const rawId = row[0];
      if (isBlankCell(rawId)) {
        row[0] = allocateRowId(usedIds);
        repairedIdCount += 1;
      } else {
        const normalizedId = String(rawId).trim();
        if (usedIds.has(normalizedId)) {
          row[0] = allocateRowId(usedIds);
          repairedIdCount += 1;
        } else {
          usedIds.add(normalizedId);
        }
      }
    }

    if (paddedCount > 0) {
      repairs.push(`${sheetKey}: padded ${paddedCount} short row(s) to width ${headerWidth}.`);
    }
    if (extendedHeaderCount > 0) {
      repairs.push(
        `${sheetKey}: extended header by ${extendedHeaderCount} column(s) to preserve overflowing row cells (width ${headerWidth}).`,
      );
    }
    if (repairedIdCount > 0) {
      repairs.push(`${sheetKey}: repaired ${repairedIdCount} missing/duplicate row_id(s).`);
    }
  }

  return { catalog: repaired, repairs };
}
