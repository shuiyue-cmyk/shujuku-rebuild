import type { Sheet_ACU, TableDataObject_ACU } from './models/table-data';
import { buildStableSheetKeyCandidate_ACU, canonicalizeDisplayName_ACU } from './sheet-identity';

export interface SheetIdentityRemap_ACU {
  fromKey: string;
  toKey: string;
  canonicalName: string;
  overriddenRows: number;
  appendedRows: number;
  conflictingRowIds: string[];
  droppedColumns: string[];
  supersededRows?: number;
}

function normalizeHeaderCell_ACU(value: unknown): string {
  return String(value ?? '').trim();
}

function hasBusinessCellValue_ACU(row: unknown[]): boolean {
  for (let index = 1; index < row.length; index += 1) {
    if (normalizeHeaderCell_ACU(row[index]) !== '') return true;
  }
  return false;
}

function rowsEqual_ACU(left: unknown[], right: unknown[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (normalizeHeaderCell_ACU(left[index]) !== normalizeHeaderCell_ACU(right[index])) return false;
  }
  return true;
}

function mapLoserRowToWinnerColumns_ACU(
  winnerHeader: string[],
  loserHeader: string[],
  row: string[],
  droppedColumns: Set<string>,
): string[] {
  if (rowsEqual_ACU(winnerHeader, loserHeader)) return [...row];
  const loserIndexByName = new Map<string, number>();
  for (let index = 1; index < loserHeader.length; index += 1) {
    const name = normalizeHeaderCell_ACU(loserHeader[index]);
    if (name && !loserIndexByName.has(name)) loserIndexByName.set(name, index);
  }
  const winnerNames = new Set<string>();
  const mapped: string[] = new Array(winnerHeader.length).fill('');
  mapped[0] = row[0] ?? '';
  for (let index = 1; index < winnerHeader.length; index += 1) {
    const name = normalizeHeaderCell_ACU(winnerHeader[index]);
    winnerNames.add(name);
    const loserIndex = name ? loserIndexByName.get(name) : undefined;
    if (loserIndex !== undefined && loserIndex < row.length) mapped[index] = row[loserIndex];
  }
  for (const [name, loserIndex] of loserIndexByName) {
    if (!winnerNames.has(name) && loserIndex < row.length && normalizeHeaderCell_ACU(row[loserIndex]) !== '') {
      droppedColumns.add(name);
    }
  }
  return mapped;
}

export interface SheetIdentityMergeResult_ACU {
  changed: boolean;
  remaps: SheetIdentityRemap_ACU[];
}

function isSheetLike_ACU(value: unknown): value is Sheet_ACU {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function readExplicitTableAliases_ACU(sheet: Sheet_ACU): string[] {
  const raw = (sheet.sourceData as unknown as Record<string, unknown> | undefined)?.tableAliases;
  if (!Array.isArray(raw)) return [];
  return raw.map(value => String(value ?? '').trim()).filter(Boolean);
}

export function collectSheetIdentityCanonicals_ACU(sheet: Sheet_ACU): string[] {
  const identities = new Set<string>();
  const name = canonicalizeDisplayName_ACU(sheet.name);
  if (name) identities.add(name);
  for (const alias of readExplicitTableAliases_ACU(sheet)) {
    const canonical = canonicalizeDisplayName_ACU(alias);
    if (canonical) identities.add(canonical);
  }
  return [...identities];
}

function groupSheetKeysByIdentity_ACU(sheets: ReadonlyMap<string, Sheet_ACU>): string[][] {
  const parent = new Map<string, string>();
  const find = (key: string): string => {
    let root = key;
    while (parent.get(root) !== root) root = parent.get(root)!;
    let cursor = key;
    while (parent.get(cursor) !== root) {
      const next = parent.get(cursor)!;
      parent.set(cursor, root);
      cursor = next;
    }
    return root;
  };
  const union = (left: string, right: string): void => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot === rightRoot) return;
    if (leftRoot < rightRoot) parent.set(rightRoot, leftRoot);
    else parent.set(leftRoot, rightRoot);
  };

  const ownerByIdentity = new Map<string, string>();
  for (const sheetKey of [...sheets.keys()].sort()) {
    parent.set(sheetKey, sheetKey);
    for (const identity of collectSheetIdentityCanonicals_ACU(sheets.get(sheetKey)!)) {
      const owner = ownerByIdentity.get(identity);
      if (owner === undefined) ownerByIdentity.set(identity, sheetKey);
      else union(owner, sheetKey);
    }
  }

  const groups = new Map<string, string[]>();
  for (const sheetKey of sheets.keys()) {
    const root = find(sheetKey);
    const group = groups.get(root) || [];
    group.push(sheetKey);
    groups.set(root, group);
  }
  return [...groups.values()]
    .filter(group => group.length >= 2)
    .map(group => [...group].sort())
    .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0));
}

function pickWinnerKey_ACU(
  keys: readonly string[],
  sheets: ReadonlyMap<string, Sheet_ACU>,
  preferredKeys: ReadonlySet<string>,
): string {
  const sorted = [...keys].sort();
  const preferred = sorted.find(key => preferredKeys.has(key));
  if (preferred) return preferred;
  const stableCandidate = sorted.find(key => buildStableSheetKeyCandidate_ACU(sheets.get(key)?.name) === key);
  if (stableCandidate) return stableCandidate;
  return sorted[0];
}

function accumulateMergedTableAliases_ACU(winner: Sheet_ACU, loser: Sheet_ACU): void {
  const winnerName = canonicalizeDisplayName_ACU(winner.name);
  const seen = new Set<string>();
  const merged: string[] = [];
  const push = (alias: unknown): void => {
    const trimmed = String(alias ?? '').trim();
    const canonical = canonicalizeDisplayName_ACU(trimmed);
    if (!canonical || canonical === winnerName || seen.has(canonical)) return;
    seen.add(canonical);
    merged.push(trimmed);
  };
  readExplicitTableAliases_ACU(winner).forEach(push);
  push(loser.name);
  readExplicitTableAliases_ACU(loser).forEach(push);

  const existing = readExplicitTableAliases_ACU(winner);
  const unchanged = existing.length === merged.length && existing.every((alias, index) => alias === merged[index]);
  if (unchanged) return;
  if (!winner.sourceData || typeof winner.sourceData !== 'object') {
    winner.sourceData = {} as Sheet_ACU['sourceData'];
  }
  if (merged.length > 0) {
    (winner.sourceData as unknown as Record<string, unknown>).tableAliases = merged;
  } else {
    delete (winner.sourceData as unknown as Record<string, unknown>).tableAliases;
  }
}

export function mergeLegacySheetIdentities_ACU(
  state: TableDataObject_ACU,
  preferredKeysArg?: readonly string[] | null,
): SheetIdentityMergeResult_ACU {
  const remaps: SheetIdentityRemap_ACU[] = [];
  const preferredKeys = new Set(preferredKeysArg || []);
  const sheets = new Map<string, Sheet_ACU>();

  for (const sheetKey of Object.keys(state)) {
    if (!sheetKey.startsWith('sheet_')) continue;
    const sheet = (state as Record<string, unknown>)[sheetKey];
    if (!isSheetLike_ACU(sheet)) continue;
    if (collectSheetIdentityCanonicals_ACU(sheet as Sheet_ACU).length === 0) continue;
    sheets.set(sheetKey, sheet as Sheet_ACU);
  }

  for (const keys of groupSheetKeysByIdentity_ACU(sheets)) {
    const winnerKey = pickWinnerKey_ACU(keys, sheets, preferredKeys);
    const winner = sheets.get(winnerKey)!;
    const canonicalName = canonicalizeDisplayName_ACU(winner.name);
    for (const loserKey of keys) {
      if (loserKey === winnerKey) continue;
      const loser = sheets.get(loserKey)!;
      let overriddenRows = 0;
      let appendedRows = 0;
      const conflictingRowIds: string[] = [];
      const droppedColumns = new Set<string>();

      const winnerHasContent = Array.isArray(winner.content) && winner.content.length > 0;
      const loserHasContent = Array.isArray(loser.content) && loser.content.length > 0;
      if (!winnerHasContent && loserHasContent) {
        winner.content = loser.content;
        appendedRows = loser.content.length > 0 ? loser.content.length - 1 : 0;
      } else if (winnerHasContent && loserHasContent) {
        const winnerHeader: string[] = Array.isArray(winner.content[0]) ? winner.content[0] : [];
        const loserHeader: string[] = Array.isArray(loser.content[0]) ? loser.content[0] : [];
        const winnerRowIndexById = new Map<string, number>();
        for (let index = 1; index < winner.content.length; index += 1) {
          const row = winner.content[index];
          if (!Array.isArray(row)) continue;
          const id = String(row[0] ?? '').trim();
          if (id && !winnerRowIndexById.has(id)) winnerRowIndexById.set(id, index);
        }
        for (let index = 1; index < loser.content.length; index += 1) {
          const row = loser.content[index];
          if (!Array.isArray(row)) continue;
          const rowId = String(row[0] ?? '').trim();
          const mapped = mapLoserRowToWinnerColumns_ACU(winnerHeader, loserHeader, row, droppedColumns);
          const winnerIndex = rowId ? winnerRowIndexById.get(rowId) : undefined;
          if (winnerIndex !== undefined) {
            const winnerRow = winner.content[winnerIndex];
            overriddenRows += 1;
            if (rowsEqual_ACU(winnerRow, mapped)) continue;
            if (!hasBusinessCellValue_ACU(winnerRow) && hasBusinessCellValue_ACU(mapped)) {
              winner.content[winnerIndex] = mapped;
              continue;
            }
            if (hasBusinessCellValue_ACU(mapped)) conflictingRowIds.push(rowId);
            continue;
          }
          winner.content.push(mapped);
          appendedRows += 1;
        }
      }

      const winnerSeedRows = (winner as any).seedRows;
      const loserSeedRows = (loser as any).seedRows;
      if ((!Array.isArray(winnerSeedRows) || winnerSeedRows.length === 0)
        && Array.isArray(loserSeedRows) && loserSeedRows.length > 0) {
        (winner as any).seedRows = loserSeedRows;
      }
      if ((winner as any).sourceData === undefined && (loser as any).sourceData !== undefined) {
        (winner as any).sourceData = (loser as any).sourceData;
      }
      accumulateMergedTableAliases_ACU(winner, loser);

      delete (state as Record<string, unknown>)[loserKey];
      sheets.delete(loserKey);
      remaps.push({
        fromKey: loserKey,
        toKey: winnerKey,
        canonicalName,
        overriddenRows,
        appendedRows,
        conflictingRowIds,
        droppedColumns: [...droppedColumns].sort(),
      });
    }
  }

  return { changed: remaps.length > 0, remaps };
}
