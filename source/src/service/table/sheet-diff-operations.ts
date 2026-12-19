import type { Sheet_ACU, TableDataObject_ACU } from '../../shared/models/table-data';
import { collectSheetIdentityCanonicals_ACU } from '../../shared/sheet-identity-merge';
import type { TableRowUpsertPatchV2_ACU, TableSheetReplaceOperationV2_ACU } from './storage-frame-v2-types';

// 每条行操作都要独立校验目标表。大量改写保持整表操作，限制重放成本。
const MAX_ROW_PATCHES_ACU = 8;

export function compactFillSheetReplace_ACU(
  state: TableDataObject_ACU,
  operation: TableSheetReplaceOperationV2_ACU,
): TableRowUpsertPatchV2_ACU[] | null {
  const { sheetKey, sheet } = operation;
  const before = state[sheetKey] as Sheet_ACU | undefined;
  if (!before || !sheet || !sheetKey.startsWith('sheet_')) return null;
  const { content: rows, ...metadata } = sheet;
  const { content: previous, ...oldMetadata } = before;
  if (!Array.isArray(previous) || !Array.isArray(rows) || previous.length !== rows.length
    || !Array.isArray(rows[0]) || rows[0][0] !== 'row_id'
    || JSON.stringify(previous[0]) !== JSON.stringify(rows[0])
    || JSON.stringify(metadata) !== JSON.stringify(oldMetadata)) return null;

  // 整表操作还可接管同名旧表，行操作没有这个语义。
  const names = new Set(collectSheetIdentityCanonicals_ACU(sheet));
  if (Object.keys(state).some(key => key !== sheetKey && key.startsWith('sheet_')
    && collectSheetIdentityCanonicals_ACU(state[key] as Sheet_ACU).some(name => names.has(name)))) return null;

  const seen = new Set<string>();
  const patches: TableRowUpsertPatchV2_ACU[] = [];
  for (let index = 1; index < rows.length; index++) {
    const cells = rows[index];
    const old = previous[index];
    if (!Array.isArray(cells) || cells.length !== rows[0].length) return null;
    const id = cells[0];
    if (typeof id !== 'string' || !id || id.trim() !== id || seen.has(id)) return null;
    seen.add(id);
    if (!Array.isArray(old) || old.length !== cells.length || old[0] !== id) return null;
    let changed = false;
    for (let col = 1; col < cells.length; col++) {
      if (cells[col] !== null && typeof cells[col] !== 'string') return null;
      if (cells[col] !== old[col]) changed = true;
    }
    if (!changed) continue;
    if (patches.length >= MAX_ROW_PATCHES_ACU) return null;
    patches.push({ kind: 'row_upsert', sheetKey, rowId: id, cells: [...cells] });
  }
  if (!patches.length || JSON.stringify(patches).length >= JSON.stringify([operation]).length) return null;
  return patches;
}
