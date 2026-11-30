import { allocateStableRowId_ACU, createStableRowIdReservation_ACU } from './stable-row-id-allocator';

export interface CanonicalRowIssue_ACU {
  sheetKey: string;
  rowIndex: number;
  reason: 'empty_row_id' | 'invalid_row' | 'duplicate_row_id';
}

export interface CanonicalRowNormalizationResult_ACU {
  changedSheetKeys: string[];
  removedRows: CanonicalRowIssue_ACU[];
  errors: CanonicalRowIssue_ACU[];
}

export interface LegacyRowIdentityRepair_ACU {
  sheetKey: string;
  rowIndex: number;
  code: 'assigned_row_id' | 'header_identity_alias' | 'header_identity_inserted' | 'row_identity_cell_inserted' | 'row_tail_padded';
}

export interface LegacyOrphanColumnRepairResult_ACU {
  changedSheetKeys: string[];
  warnings: string[];
}

export interface LegacyRowIdentityResult_ACU {
  repairs: LegacyRowIdentityRepair_ACU[];
  conservation: {
    rowCountBefore: number;
    rowCountAfter: number;
    businessCellCountBefore: number;
    businessCellCountAfter: number;
  };
}

const LEGACY_ROW_ID_HEADER_ALIASES_ACU = new Set(['id', 'rowid', 'row-id', 'row_id', '行号']);

function isLegacyRowIdHeaderAlias_ACU(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return LEGACY_ROW_ID_HEADER_ALIASES_ACU.has(value.trim().toLowerCase());
}

function isIdentityPlaceholderHeaderCell_ACU(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string' && value.trim() === '') return true;
  return isLegacyRowIdHeaderAlias_ACU(value);
}

function looksLikeRowIdValue_ACU(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  return /^\d+$/.test(String(value).trim());
}

export function isEmptyCanonicalRowId_ACU(value: unknown): boolean {
  return value === null || value === undefined || (typeof value === 'string' && value.trim() === '');
}

export function formatCanonicalRowIssues_ACU(issues: CanonicalRowIssue_ACU[]): string {
  return issues
    .map(issue => `${issue.sheetKey} 第 ${issue.rowIndex} 行：${issue.reason}`)
    .join('；');
}

export function repairLegacyAutoMergedRowTails_ACU(data: Record<string, any> | null | undefined): string[] {
  const changedSheetKeys: string[] = [];
  if (!data || typeof data !== 'object') return changedSheetKeys;

  Object.entries(data).forEach(([sheetKey, sheet]) => {
    if (!sheetKey.startsWith('sheet_') || !sheet || typeof sheet !== 'object') return;
    const content = (sheet as any).content;
    const header = Array.isArray(content) ? content[0] : null;
    if (!Array.isArray(header)) return;

    let changed = false;
    content.slice(1).forEach((row: unknown) => {
      if (!Array.isArray(row) || row.length !== header.length + 1 || row[row.length - 1] !== 'auto_merged') return;
      row.pop();
      changed = true;
    });
    if (changed) changedSheetKeys.push(sheetKey);
  });
  return changedSheetKeys;
}

export function repairLegacyOrphanIdentityColumn_ACU(data: Record<string, any> | null | undefined): LegacyOrphanColumnRepairResult_ACU {
  const result: LegacyOrphanColumnRepairResult_ACU = { changedSheetKeys: [], warnings: [] };
  if (!data || typeof data !== 'object') return result;

  Object.entries(data).forEach(([sheetKey, sheet]) => {
    if (!sheetKey.startsWith('sheet_') || !sheet || typeof sheet !== 'object') return;
    const content = (sheet as any).content;
    if (!Array.isArray(content) || content.length === 0 || !Array.isArray(content[0])) return;
    const header = content[0] as unknown[];
    if (header.length < 2 || header[0] !== 'row_id') return;
    const orphanCell = header[1];
    const orphanCellIsPlaceholder = orphanCell === null || orphanCell === undefined
      || (typeof orphanCell === 'string' && orphanCell.trim() === '');
    if (!orphanCellIsPlaceholder) return;

    const collectRows = (rows: unknown): unknown[][] =>
      (Array.isArray(rows) ? rows : []).filter((row): row is unknown[] => Array.isArray(row));
    const dataRows = collectRows(content.slice(1));
    const seedRows = collectRows((sheet as any).seedRows);
    const allRows = [...dataRows, ...seedRows];

    const isEmptyCell = (value: unknown): boolean => value === null || value === undefined
      || (typeof value === 'string' && value.trim() === '');
    const fullWidthRows = allRows.filter(row => row.length === header.length);
    const ambiguousRow = fullWidthRows.find(row => !isEmptyCell(row[1]) && !isEmptyCell(row[row.length - 1]));
    if (ambiguousRow) {
      result.warnings.push(
        `[孤儿列复位] 表「${String((sheet as any).name || sheetKey)}」(${sheetKey}) 命中孤儿身份列指纹，`
        + `但存在第 1 列与尾格均非空的行，无法无损判定，已放弃复位（数据保持原样）。`,
      );
      return;
    }

    fullWidthRows.forEach(row => {
      if (!isEmptyCell(row[1])) {
        row.pop();
      } else {
        row.splice(1, 1);
      }
    });
    header.splice(1, 1);
    result.changedSheetKeys.push(sheetKey);
  });
  return result;
}

function normalizeRows_ACU(
  rows: unknown[],
  sheetKey: string,
  startIndex: number,
  result: CanonicalRowNormalizationResult_ACU,
): { rows: unknown[]; changed: boolean } {
  const usedRowIds = new Set<string>();
  const nextRows: unknown[] = [];
  let changed = false;
  rows.forEach((row, offset) => {
    const rowIndex = startIndex + offset;
    if (!Array.isArray(row)) {
      result.errors.push({ sheetKey, rowIndex, reason: 'invalid_row' });
      changed = true;
      return;
    }
    if (isEmptyCanonicalRowId_ACU(row[0])) {
      result.removedRows.push({ sheetKey, rowIndex, reason: 'empty_row_id' });
      changed = true;
      return;
    }
    const rowId = String(row[0]).trim();
    if (usedRowIds.has(rowId)) {
      result.errors.push({ sheetKey, rowIndex, reason: 'duplicate_row_id' });
    } else {
      usedRowIds.add(rowId);
    }
    if (row[0] !== rowId) {
      row[0] = rowId;
      changed = true;
    }
    nextRows.push(row);
  });
  return { rows: nextRows, changed };
}

export function normalizeCanonicalTableRows_ACU(data: Record<string, any> | null | undefined): CanonicalRowNormalizationResult_ACU {
  const result: CanonicalRowNormalizationResult_ACU = { changedSheetKeys: [], removedRows: [], errors: [] };
  if (!data || typeof data !== 'object') return result;

  Object.entries(data).forEach(([sheetKey, sheet]) => {
    if (!sheetKey.startsWith('sheet_') || !sheet || typeof sheet !== 'object') return;
    const content = (sheet as any).content;
    if (!Array.isArray(content) || content.length === 0 || !Array.isArray(content[0])) return;
    let changed = false;
    if (content[0][0] === null) {
      content[0][0] = 'row_id';
      changed = true;
    }
    const normalizedContent = normalizeRows_ACU(content.slice(1), sheetKey, 1, result);
    if (normalizedContent.changed) changed = true;
    content.splice(1, content.length - 1, ...normalizedContent.rows);

    if (Array.isArray((sheet as any).seedRows)) {
      const normalizedSeedRows = normalizeRows_ACU((sheet as any).seedRows, sheetKey, 0, result);
      if (normalizedSeedRows.changed) changed = true;
      (sheet as any).seedRows = normalizedSeedRows.rows;
    }
    if (changed) result.changedSheetKeys.push(sheetKey);
  });
  return result;
}

export function restoreLegacyRowIdentity_ACU(data: Record<string, any> | null | undefined): LegacyRowIdentityResult_ACU {
  const result: LegacyRowIdentityResult_ACU = {
    repairs: [],
    conservation: { rowCountBefore: 0, rowCountAfter: 0, businessCellCountBefore: 0, businessCellCountAfter: 0 },
  };
  if (!data || typeof data !== 'object') return result;

  Object.entries(data).forEach(([sheetKey, sheet]) => {
    if (!sheetKey.startsWith('sheet_') || !sheet || typeof sheet !== 'object') return;
    const content = (sheet as any).content;
    if (!Array.isArray(content) || content.length === 0 || !Array.isArray(content[0])) return;

    const header = content[0] as unknown[];
    const dataRows = content.slice(1).filter((row: unknown): row is unknown[] => Array.isArray(row));
    const seedRows = Array.isArray((sheet as any).seedRows)
      ? ((sheet as any).seedRows as unknown[]).filter((row: unknown): row is unknown[] => Array.isArray(row))
      : [];

    const headerIsAmbiguousId = typeof header[0] === 'string' && header[0].trim().toLowerCase() === 'id';
    const idColumnLooksLikeIdentity = !headerIsAmbiguousId
      || [...dataRows, ...seedRows].every(row => isEmptyCanonicalRowId_ACU(row[0]) || looksLikeRowIdValue_ACU(row[0]));
    const hasIdentityColumn = header.length > 0 && isIdentityPlaceholderHeaderCell_ACU(header[0]) && idColumnLooksLikeIdentity;

    const rowIsMissingIdentityCell = (row: unknown[]): boolean =>
      hasIdentityColumn
      && row.length === header.length - 1
      && !isEmptyCanonicalRowId_ACU(row[0])
      && !looksLikeRowIdValue_ACU(row[0]);
    const rowIsMissingTailCell = (row: unknown[]): boolean =>
      hasIdentityColumn
      && row.length === header.length - 1
      && !rowIsMissingIdentityCell(row);

    result.conservation.rowCountBefore += dataRows.length + seedRows.length;
    [...dataRows, ...seedRows].forEach(row => {
      const offset = (!hasIdentityColumn || rowIsMissingIdentityCell(row)) ? 0 : 1;
      result.conservation.businessCellCountBefore += countBusinessCells_ACU(row, offset);
    });

    if (!hasIdentityColumn) {
      header.unshift('row_id');
      content.slice(1).forEach((row: unknown) => {
        if (Array.isArray(row)) row.unshift(null);
      });
      if (Array.isArray((sheet as any).seedRows)) {
        ((sheet as any).seedRows as unknown[]).forEach(row => {
          if (Array.isArray(row)) row.unshift(null);
        });
      }
      result.repairs.push({ sheetKey, rowIndex: 0, code: 'header_identity_inserted' });
    } else {
      if (header[0] !== 'row_id') {
        header[0] = 'row_id';
        result.repairs.push({ sheetKey, rowIndex: 0, code: 'header_identity_alias' });
      }
      const repairRowWidth = (row: unknown[], rowIndex: number): void => {
        if (rowIsMissingIdentityCell(row)) {
          row.unshift(null);
          result.repairs.push({ sheetKey, rowIndex, code: 'row_identity_cell_inserted' });
        } else if (rowIsMissingTailCell(row)) {
          row.push(null);
          result.repairs.push({ sheetKey, rowIndex, code: 'row_tail_padded' });
        }
      };
      content.slice(1).forEach((row: unknown, offset: number) => {
        if (Array.isArray(row)) repairRowWidth(row, offset + 1);
      });
      if (Array.isArray((sheet as any).seedRows)) {
        ((sheet as any).seedRows as unknown[]).forEach((row, offset) => {
          if (Array.isArray(row)) repairRowWidth(row, offset);
        });
      }
    }

    const liveRows = content.slice(1).filter((row: unknown): row is unknown[] => Array.isArray(row));
    const liveSeedRows = Array.isArray((sheet as any).seedRows)
      ? ((sheet as any).seedRows as unknown[]).filter((row: unknown): row is unknown[] => Array.isArray(row))
      : [];
    const reserved = createStableRowIdReservation_ACU([...liveRows, ...liveSeedRows]);

    assignMissingRowIds_ACU(liveRows, sheetKey, 1, reserved, result);
    assignMissingRowIds_ACU(liveSeedRows, sheetKey, 0, reserved, result);

    [...liveRows, ...liveSeedRows].forEach(row => {
      result.conservation.businessCellCountAfter += countBusinessCells_ACU(row, 1);
    });
    result.conservation.rowCountAfter += liveRows.length + liveSeedRows.length;
  });

  return result;
}

function countBusinessCells_ACU(row: unknown[], skipLeadingColumns: number): number {
  let count = 0;
  for (let index = skipLeadingColumns; index < row.length; index += 1) {
    const cell = row[index];
    if (cell === null || cell === undefined || (typeof cell === 'string' && cell.trim() === '')) continue;
    count += 1;
  }
  return count;
}

function assignMissingRowIds_ACU(
  rows: unknown[][],
  sheetKey: string,
  startIndex: number,
  reserved: Set<string>,
  result: LegacyRowIdentityResult_ACU,
): void {
  rows.forEach((row, offset) => {
    if (!isEmptyCanonicalRowId_ACU(row[0])) return;
    row[0] = allocateStableRowId_ACU(reserved);
    result.repairs.push({ sheetKey, rowIndex: startIndex + offset, code: 'assigned_row_id' });
  });
}
