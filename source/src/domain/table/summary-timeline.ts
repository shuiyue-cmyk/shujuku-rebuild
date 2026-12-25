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

const SUMMARY_NAME_PATTERN = /纪要|大纲|总结|编年史|summary|chronicle|outline/i;

const EXACT_INDEX_HEADER_NAMES: ReadonlySet<string> = new Set([
  'code_index',
  'index_code',
  '编码索引',
  '纪要编码',
  '事件编码',
  '索引编码',
  '编码',
]);

const PARTIAL_INDEX_HEADER_PATTERN = /code_index|index_code|编码/i;

const INDEX_CODE_PATTERN = /^([A-Za-z]+)(\d+)$/;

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
 * index code column, or `-1` if no such column exists.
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

  // Pass 2: substring match for index/code headers.
  for (let i = 1; i < headers.length; i += 1) {
    const text = normalizeHeaderText(headers[i]);
    if (text && PARTIAL_INDEX_HEADER_PATTERN.test(text)) {
      return i;
    }
  }

  return -1;
}

/**
 * Recognizes chronicle, summary, or outline tables by sheet display name
 * or by the presence of a summary index code column.
 */
export function isSummaryOrChronicleSheet(sheet: TableSheet): boolean {
  if (SUMMARY_NAME_PATTERN.test(sheet.name ?? '')) {
    return true;
  }
  return getSummaryIndexColumnIndex(sheet) >= 1;
}

/**
 * Formats a sequential summary index code (e.g. `1` -> `AM0001`).
 */
export function formatSummaryIndexCode(sequenceNumber: number, prefix = 'AM'): string {
  const safeSeq = Number.isFinite(sequenceNumber) ? Math.max(1, Math.floor(sequenceNumber)) : 1;
  const cleanPrefix = (prefix.trim().replace(/[^A-Za-z]/g, '').toUpperCase()) || 'AM';
  return `${cleanPrefix}${String(safeSeq).padStart(4, '0')}`;
}

export interface ApplySummaryIndexOptions {
  readonly locked?: boolean;
  readonly prefix?: string;
}

export interface ApplySummaryIndexResult {
  readonly sheet: TableSheet;
  readonly reassignedCount: number;
}

/**
 * Assigns missing sequential index codes to a summary/chronicle sheet without
 * rewriting locked or existing valid codes.
 */
export function applySummaryIndexSequence(
  sheet: TableSheet,
  options: ApplySummaryIndexOptions = {},
): ApplySummaryIndexResult {
  const indexCol = getSummaryIndexColumnIndex(sheet);
  if (indexCol < 1 || sheet.content.length <= 1) {
    return { sheet, reassignedCount: 0 };
  }

  const locked = options.locked === true;
  let detectedPrefix = options.prefix
    ? options.prefix.trim().replace(/[^A-Za-z]/g, '').toUpperCase()
    : '';
  let maxSeq = 0;
  const seenValidCodes = new Set<string>();

  for (let r = 1; r < sheet.content.length; r += 1) {
    const row = sheet.content[r];
    if (!Array.isArray(row)) continue;
    const raw = row[indexCol];
    if (isBlankCell(raw)) continue;
    const text = String(raw).trim();
    const match = INDEX_CODE_PATTERN.exec(text);
    if (match) {
      const codePrefix = match[1]!.toUpperCase();
      const seqNum = Number.parseInt(match[2]!, 10);
      if (!detectedPrefix) {
        detectedPrefix = codePrefix;
      }
      if (Number.isFinite(seqNum) && seqNum > maxSeq) {
        maxSeq = seqNum;
      }
      seenValidCodes.add(text.toUpperCase());
    }
  }

  const prefix = detectedPrefix || 'AM';
  const nextRows: TableRow[] = sheet.content.map(row => row.slice());
  const assignedCodes = new Set<string>();
  let nextSeq = maxSeq + 1;
  let reassignedCount = 0;

  const allocateNextCode = (): string => {
    let candidate = formatSummaryIndexCode(nextSeq, prefix);
    nextSeq += 1;
    while (seenValidCodes.has(candidate.toUpperCase()) || assignedCodes.has(candidate.toUpperCase())) {
      candidate = formatSummaryIndexCode(nextSeq, prefix);
      nextSeq += 1;
    }
    assignedCodes.add(candidate.toUpperCase());
    return candidate;
  };

  for (let r = 1; r < nextRows.length; r += 1) {
    const row = nextRows[r]!;
    while (row.length <= indexCol) {
      row.push(null);
    }

    const raw = row[indexCol];
    if (isBlankCell(raw)) {
      row[indexCol] = allocateNextCode();
      reassignedCount += 1;
      continue;
    }

    const text = String(raw).trim();
    const upper = text.toUpperCase();
    const isValidFormat = INDEX_CODE_PATTERN.test(text);

    if (locked) {
      // Under special index lock, preserve every existing non-empty code verbatim.
      assignedCodes.add(upper);
      continue;
    }

    if (isValidFormat && !assignedCodes.has(upper)) {
      assignedCodes.add(upper);
      continue;
    }

    // Non-locked invalid or duplicate code: assign a fresh sequential code.
    row[indexCol] = allocateNextCode();
    reassignedCount += 1;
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
