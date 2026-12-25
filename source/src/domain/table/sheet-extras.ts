/**
 * domain/table/sheet-extras.ts — Sheet cloning that preserves untyped legacy
 * extra fields (`groupId`, `sendLatestRows`, …) which `core/table-model`'s
 * `deepCloneSheet` intentionally drops because they are not part of the
 * canonical typed interfaces.
 *
 * Pure functions only. Zero global mutable state.
 */

import {
  deepCloneSheet,
  getSortedSheets,
  isSheetKey,
  type TableCatalog,
  type TableSheet,
} from '../../core/table-model';
import { deepCloneValue } from '../../infra/persistence/codec';

function copyRecordExtras(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
): void {
  for (const key of Object.keys(source)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (!(key in target)) {
      target[key] = deepCloneValue(source[key]);
    }
  }
}

/**
 * Deep-clones a sheet via `deepCloneSheet`, then restores any extra fields
 * present on the sheet / `sourceData` / `updateConfig` / `exportConfig`
 * (e.g. `updateConfig.groupId`, `updateConfig.sendLatestRows`,
 * `updateConfig.sendRowsSqlTemplate` when untyped, `exportConfig.groupId`).
 */
export function cloneSheetPreservingExtras(sheet: TableSheet): TableSheet {
  const cloned = deepCloneSheet(sheet);
  const sourceRecord = sheet as unknown as Record<string, unknown>;
  copyRecordExtras(cloned as unknown as Record<string, unknown>, sourceRecord);

  const sourceData = sheet.sourceData as unknown as Record<string, unknown>;
  copyRecordExtras(cloned.sourceData as unknown as Record<string, unknown>, sourceData);

  const updateConfig = sheet.updateConfig as unknown as Record<string, unknown>;
  copyRecordExtras(cloned.updateConfig as unknown as Record<string, unknown>, updateConfig);

  const exportConfig = sheet.exportConfig as unknown as Record<string, unknown>;
  copyRecordExtras(cloned.exportConfig as unknown as Record<string, unknown>, exportConfig);

  return cloned;
}

/**
 * Deep-clones a whole catalog preserving sheet extras and the full `mate`
 * record (instead of only the canonical mate fields).
 */
export function cloneCatalogPreservingExtras(catalog: TableCatalog): TableCatalog {
  const cloned: TableCatalog = {
    mate: deepCloneValue(catalog.mate),
  };
  copyRecordExtras(cloned as unknown as Record<string, unknown>, catalog as unknown as Record<string, unknown>);

  for (const { sheetKey, sheet } of getSortedSheets(catalog)) {
    cloned[sheetKey] = cloneSheetPreservingExtras(sheet);
  }

  // Preserve any non-sheet auxiliary keys defensively.
  for (const key of Object.keys(catalog)) {
    if (key === 'mate' || isSheetKey(key)) continue;
    if (!(key in cloned)) {
      cloned[key] = deepCloneValue(catalog[key]) as TableSheet | TableCatalog['mate'];
    }
  }

  return cloned;
}

/** Reads an untyped numeric extra field (e.g. `groupId`, `sendLatestRows`) from a config record. */
export function readNumericConfigExtra(record: unknown, key: string): number | undefined {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return undefined;
  const raw = (record as Record<string, unknown>)[key];
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/** Reads the effective `groupId` extra from a sheet's update/export config. */
export function readSheetGroupIdExtra(sheet: TableSheet): string | undefined {
  const fromUpdate = readNumericConfigExtra(sheet.updateConfig, 'groupId');
  if (fromUpdate !== undefined && fromUpdate >= 0) {
    return String(Math.trunc(fromUpdate));
  }
  const updateRecord = sheet.updateConfig as unknown as Record<string, unknown>;
  const rawUpdate = updateRecord['groupId'];
  if (typeof rawUpdate === 'string' && rawUpdate.trim().length > 0 && rawUpdate.trim() !== '-1') {
    return rawUpdate.trim();
  }
  const fromExport = readNumericConfigExtra(sheet.exportConfig, 'groupId');
  if (fromExport !== undefined && fromExport >= 0) {
    return String(Math.trunc(fromExport));
  }
  const exportRecord = sheet.exportConfig as unknown as Record<string, unknown>;
  const rawExport = exportRecord['groupId'];
  if (typeof rawExport === 'string' && rawExport.trim().length > 0 && rawExport.trim() !== '-1') {
    return rawExport.trim();
  }
  return undefined;
}
