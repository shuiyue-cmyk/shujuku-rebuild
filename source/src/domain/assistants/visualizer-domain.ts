/**
 * domain/assistants/visualizer-domain.ts — Stateful visualizer CRUD facade
 * over `ITableDomain` with monotonic revision tracking and row_id guards.
 *
 * Zero global mutable state, zero side-effect imports, zero legacy imports.
 */

import { NOOP_LOGGER, type Logger } from '../../core/contracts';
import {
  canonicalizeDisplayName,
  mapSqlColumnIdentifiers,
  resolvePhysicalTableName,
} from '../../core/sheet-identity';
import { generateFallbackDDL } from '../../core/sql-ddl';
import {
  getSortedSheets,
  isSheetKey,
  type TableCatalog,
  type TableCellValue,
  type TableRow,
  type TableSheet,
} from '../../core/table-model';
import { cloneSheetPreservingExtras } from '../table/sheet-extras';
import type { ITableDomain } from '../contracts';
import type { IVisualizerDomain, VisualizerSheetMutationResult } from '../m5-contracts';

export interface VisualizerDomainServiceOptions {
  readonly tableDomain: ITableDomain;
  readonly logger?: Logger;
}

function getSheetClone(catalog: TableCatalog, sheetKey: string): TableSheet | null {
  if (!isSheetKey(sheetKey)) return null;
  const entry = catalog[sheetKey];
  if (entry && typeof entry === 'object' && 'content' in entry) {
    return cloneSheetPreservingExtras(entry as TableSheet);
  }
  return null;
}

function findRowIndexById(sheet: TableSheet, rowId: string): number {
  const target = String(rowId);
  for (let i = 1; i < sheet.content.length; i += 1) {
    const row = sheet.content[i]!;
    if (String(row[0] ?? '') === target) {
      return i;
    }
  }
  return -1;
}

function hasDuplicateRowId(sheet: TableSheet, candidateId: string, ignoreRowIndex = -1): boolean {
  for (let i = 1; i < sheet.content.length; i += 1) {
    if (i === ignoreRowIndex) continue;
    const existing = String(sheet.content[i]![0] ?? '');
    if (existing === candidateId) {
      return true;
    }
  }
  return false;
}

function allocateNextRowId(sheet: TableSheet): string {
  const used = new Set<string>();
  let maxNumeric = 0;
  for (let i = 1; i < sheet.content.length; i += 1) {
    const raw = String(sheet.content[i]![0] ?? '').trim();
    if (!raw) continue;
    used.add(raw);
    if (/^\d+$/.test(raw)) {
      const parsed = Number.parseInt(raw, 10);
      if (Number.isSafeInteger(parsed) && parsed > maxNumeric) {
        maxNumeric = parsed;
      }
    }
  }
  let candidate = maxNumeric + 1;
  while (used.has(String(candidate))) {
    candidate += 1;
  }
  return String(candidate);
}

function tryUpdateFallbackDdl(sheetKey: string, sheet: TableSheet): void {
  const headers = sheet.content[0];
  if (!headers || headers.length === 0) return;
  try {
    const physicalName = resolvePhysicalTableName(sheet.name, sheetKey);
    sheet.sourceData.ddl = generateFallbackDDL(physicalName, headers, sheet.name);
  } catch {
    // Keep existing DDL untouched if header set is not fallback-DDL compatible.
  }
}

export class VisualizerDomainService implements IVisualizerDomain {
  private readonly tableDomain: ITableDomain;
  private readonly logger: Logger;
  private readonly unsubscribeTableUpdated: () => void;
  private sourceRevision = 0;
  private disposed = false;

  constructor(options: VisualizerDomainServiceOptions) {
    this.tableDomain = options.tableDomain;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.unsubscribeTableUpdated = this.tableDomain.onTableUpdated(() => {
      if (!this.disposed) {
        this.bumpRevision();
      }
    });
  }

  getSourceRevision(): number {
    return this.sourceRevision;
  }

  bumpRevision(): number {
    this.sourceRevision += 1;
    return this.sourceRevision;
  }

  getCatalog(): TableCatalog | null {
    return this.tableDomain.getCatalog();
  }

  private fail(error: string): VisualizerSheetMutationResult {
    return {
      ok: false,
      revision: this.sourceRevision,
      error,
    };
  }

  private loadMutableSheet(sheetKey: string): { sheet?: TableSheet; error?: string } {
    const catalog = this.tableDomain.getCatalog();
    if (!catalog) {
      return { error: 'Table catalog is not loaded.' };
    }
    const sheet = getSheetClone(catalog, sheetKey);
    if (!sheet) {
      return { error: `Sheet "${sheetKey}" does not exist.` };
    }
    return { sheet };
  }

  private async persistSheet(sheetKey: string, sheet: TableSheet): Promise<VisualizerSheetMutationResult> {
    const revisionBefore = this.sourceRevision;
    try {
      await this.tableDomain.upsertSheet(sheetKey, sheet);
      const nextRevision = this.sourceRevision === revisionBefore
        ? this.bumpRevision()
        : this.sourceRevision;
      return {
        ok: true,
        revision: nextRevision,
        sheet: cloneSheetPreservingExtras(sheet),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn('[VisualizerDomain] persistSheet failed:', sheetKey, message);
      return this.fail(message);
    }
  }

  async updateCell(
    sheetKey: string,
    rowId: string,
    colIndex: number,
    value: TableCellValue,
  ): Promise<VisualizerSheetMutationResult> {
    const loaded = this.loadMutableSheet(sheetKey);
    if (!loaded.sheet) return this.fail(loaded.error!);
    const sheet = loaded.sheet;

    const headerRow = sheet.content[0];
    if (!headerRow || headerRow.length === 0) {
      return this.fail(`Sheet "${sheetKey}" has no header row.`);
    }
    if (!Number.isInteger(colIndex) || colIndex < 0 || colIndex >= headerRow.length) {
      return this.fail(`Column index ${colIndex} is out of bounds (0..${headerRow.length - 1}).`);
    }

    const rowIndex = findRowIndexById(sheet, rowId);
    if (rowIndex < 0) {
      return this.fail(`Row "${rowId}" not found in sheet "${sheetKey}".`);
    }

    if (colIndex === 0) {
      const newId = value === null ? '' : String(value).trim();
      if (!newId) {
        return this.fail('row_id (column 0) cannot be empty.');
      }
      if (hasDuplicateRowId(sheet, newId, rowIndex)) {
        return this.fail(`Duplicate row_id "${newId}" already exists in sheet "${sheetKey}".`);
      }
      sheet.content[rowIndex]![0] = newId;
    } else {
      const row = sheet.content[rowIndex]!;
      while (row.length < headerRow.length) {
        row.push('');
      }
      row[colIndex] = value;
    }

    return this.persistSheet(sheetKey, sheet);
  }

  async addRow(
    sheetKey: string,
    values?: readonly TableCellValue[],
  ): Promise<VisualizerSheetMutationResult> {
    const loaded = this.loadMutableSheet(sheetKey);
    if (!loaded.sheet) return this.fail(loaded.error!);
    const sheet = loaded.sheet;

    const headerRow = sheet.content[0];
    if (!headerRow || headerRow.length === 0) {
      return this.fail(`Sheet "${sheetKey}" has no header row.`);
    }

    const providedRow = values ? values.slice() : [];
    const providedId = providedRow[0] === null || providedRow[0] === undefined
      ? ''
      : String(providedRow[0]).trim();

    let rowId: string;
    if (providedId) {
      if (hasDuplicateRowId(sheet, providedId)) {
        return this.fail(`Duplicate row_id "${providedId}" already exists in sheet "${sheetKey}".`);
      }
      rowId = providedId;
    } else {
      rowId = allocateNextRowId(sheet);
    }

    const newRow: TableRow = new Array<TableCellValue>(headerRow.length).fill('');
    newRow[0] = rowId;
    for (let c = 1; c < headerRow.length; c += 1) {
      if (c < providedRow.length) {
        newRow[c] = providedRow[c]!;
      }
    }

    sheet.content.push(newRow);
    return this.persistSheet(sheetKey, sheet);
  }

  async deleteRow(sheetKey: string, rowId: string): Promise<VisualizerSheetMutationResult> {
    const loaded = this.loadMutableSheet(sheetKey);
    if (!loaded.sheet) return this.fail(loaded.error!);
    const sheet = loaded.sheet;

    const rowIndex = findRowIndexById(sheet, rowId);
    if (rowIndex < 0) {
      return this.fail(`Row "${rowId}" not found in sheet "${sheetKey}".`);
    }

    sheet.content.splice(rowIndex, 1);
    return this.persistSheet(sheetKey, sheet);
  }

  async addColumn(
    sheetKey: string,
    columnName: string,
    defaultValue: TableCellValue = '',
  ): Promise<VisualizerSheetMutationResult> {
    const loaded = this.loadMutableSheet(sheetKey);
    if (!loaded.sheet) return this.fail(loaded.error!);
    const sheet = loaded.sheet;

    const trimmedName = columnName.trim();
    if (!trimmedName) {
      return this.fail('Column name must not be empty.');
    }
    if (canonicalizeDisplayName(trimmedName) === 'row_id') {
      return this.fail('Cannot add reserved column "row_id".');
    }

    if (sheet.content.length === 0) {
      sheet.content.push(['row_id']);
    }
    const headerRow = sheet.content[0]!;
    const targetCanonical = canonicalizeDisplayName(trimmedName);
    for (let i = 0; i < headerRow.length; i += 1) {
      if (canonicalizeDisplayName(headerRow[i]) === targetCanonical) {
        return this.fail(`Duplicate column "${trimmedName}" already exists in sheet "${sheetKey}".`);
      }
    }

    headerRow.push(trimmedName);
    for (let r = 1; r < sheet.content.length; r += 1) {
      const row = sheet.content[r]!;
      while (row.length < headerRow.length - 1) {
        row.push('');
      }
      row.push(defaultValue);
    }

    tryUpdateFallbackDdl(sheetKey, sheet);
    return this.persistSheet(sheetKey, sheet);
  }

  async renameColumn(
    sheetKey: string,
    colIndex: number,
    newName: string,
  ): Promise<VisualizerSheetMutationResult> {
    const loaded = this.loadMutableSheet(sheetKey);
    if (!loaded.sheet) return this.fail(loaded.error!);
    const sheet = loaded.sheet;

    const headerRow = sheet.content[0];
    if (!headerRow || headerRow.length === 0) {
      return this.fail(`Sheet "${sheetKey}" has no header row.`);
    }
    if (!Number.isInteger(colIndex) || colIndex < 0 || colIndex >= headerRow.length) {
      return this.fail(`Column index ${colIndex} is out of bounds (0..${headerRow.length - 1}).`);
    }
    if (colIndex === 0) {
      return this.fail('Renaming primary key column "row_id" (column 0) is forbidden.');
    }

    const trimmedName = newName.trim();
    if (!trimmedName) {
      return this.fail('New column name must not be empty.');
    }
    const targetCanonical = canonicalizeDisplayName(trimmedName);
    if (targetCanonical === 'row_id') {
      return this.fail('Cannot rename a column to reserved "row_id".');
    }
    for (let i = 0; i < headerRow.length; i += 1) {
      if (i === colIndex) continue;
      if (canonicalizeDisplayName(headerRow[i]) === targetCanonical) {
        return this.fail(`Duplicate column "${trimmedName}" already exists in sheet "${sheetKey}".`);
      }
    }

    headerRow[colIndex] = trimmedName;
    const mapped = mapSqlColumnIdentifiers(headerRow);
    const badDiag = mapped.diagnostics.find(
      d => d.code === 'duplicate_canonical_column_name' || d.code === 'misplaced_row_id' || d.code === 'empty_column_name',
    );
    if (badDiag) {
      return this.fail(`Invalid column rename: ${badDiag.code} at column ${badDiag.index}.`);
    }

    tryUpdateFallbackDdl(sheetKey, sheet);
    return this.persistSheet(sheetKey, sheet);
  }

  async dropColumn(sheetKey: string, colIndex: number): Promise<VisualizerSheetMutationResult> {
    const loaded = this.loadMutableSheet(sheetKey);
    if (!loaded.sheet) return this.fail(loaded.error!);
    const sheet = loaded.sheet;

    const headerRow = sheet.content[0];
    if (!headerRow || headerRow.length === 0) {
      return this.fail(`Sheet "${sheetKey}" has no header row.`);
    }
    if (!Number.isInteger(colIndex) || colIndex < 0 || colIndex >= headerRow.length) {
      return this.fail(`Column index ${colIndex} is out of bounds (0..${headerRow.length - 1}).`);
    }
    if (colIndex === 0) {
      return this.fail('Dropping primary key column "row_id" (column 0) is forbidden.');
    }

    for (let r = 0; r < sheet.content.length; r += 1) {
      const row = sheet.content[r]!;
      if (colIndex < row.length) {
        row.splice(colIndex, 1);
      }
    }

    tryUpdateFallbackDdl(sheetKey, sheet);
    return this.persistSheet(sheetKey, sheet);
  }

  async reorderSheets(orderedSheetKeys: readonly string[]): Promise<VisualizerSheetMutationResult> {
    const catalog = this.tableDomain.getCatalog();
    if (!catalog) {
      return this.fail('Table catalog is not loaded.');
    }

    const existingEntries = getSortedSheets(catalog);
    const existingByKey = new Map<string, TableSheet>();
    for (const entry of existingEntries) {
      existingByKey.set(entry.sheetKey, cloneSheetPreservingExtras(entry.sheet));
    }

    const seen = new Set<string>();
    const finalOrder: string[] = [];
    for (const key of orderedSheetKeys) {
      if (!existingByKey.has(key)) {
        return this.fail(`Unknown sheetKey "${key}" in reorderSheets.`);
      }
      if (seen.has(key)) {
        return this.fail(`Duplicate sheetKey "${key}" in reorderSheets.`);
      }
      seen.add(key);
      finalOrder.push(key);
    }
    for (const entry of existingEntries) {
      if (!seen.has(entry.sheetKey)) {
        finalOrder.push(entry.sheetKey);
      }
    }

    const revisionBefore = this.sourceRevision;
    const originalOrderNo = new Map<string, number>();
    for (const entry of existingEntries) {
      originalOrderNo.set(entry.sheetKey, entry.sheet.orderNo);
    }
    const appliedKeys: string[] = [];
    let firstSheet: TableSheet | undefined;
    try {
      for (let i = 0; i < finalOrder.length; i += 1) {
        const key = finalOrder[i]!;
        const sheet = existingByKey.get(key)!;
        const needsUpdate = sheet.orderNo !== i;
        sheet.orderNo = i;
        if (i === 0) {
          firstSheet = sheet;
        }
        if (needsUpdate) {
          await this.tableDomain.upsertSheet(key, sheet);
          appliedKeys.push(key);
        }
      }
      const nextRevision = this.sourceRevision === revisionBefore
        ? this.bumpRevision()
        : this.sourceRevision;
      return {
        ok: true,
        revision: nextRevision,
        sheet: firstSheet ? cloneSheetPreservingExtras(firstSheet) : undefined,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn('[VisualizerDomain] reorderSheets failed; restoring original order:', message);
      // Roll back orderNo for every sheet already written, best-effort.
      for (let i = appliedKeys.length - 1; i >= 0; i -= 1) {
        const key = appliedKeys[i]!;
        const original = existingByKey.get(key);
        const originalNo = originalOrderNo.get(key);
        if (original && originalNo !== undefined) {
          try {
            original.orderNo = originalNo;
            await this.tableDomain.upsertSheet(key, original);
          } catch (rollbackErr) {
            this.logger.warn(`[VisualizerDomain] reorderSheets rollback failed for ${key}:`, rollbackErr);
          }
        }
      }
      return this.fail(message);
    }
  }

  exportSheetJson(sheetKey: string): string | null {
    const catalog = this.tableDomain.getCatalog();
    if (!catalog) return null;
    const sheet = getSheetClone(catalog, sheetKey);
    if (!sheet) return null;
    return JSON.stringify(
      {
        sheetKey,
        revision: this.sourceRevision,
        sheet,
      },
      null,
      2,
    );
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeTableUpdated();
  }
}
