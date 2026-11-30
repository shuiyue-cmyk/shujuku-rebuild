import type { Sheet_ACU, TableDataObject_ACU } from './models/table-data';

export function findEmptyBusinessHeaderIndexes_ACU(sheet: Sheet_ACU | null | undefined): number[] {
  if (!sheet || typeof sheet !== 'object') return [];
  const headerRow = sheet.content?.[0];
  if (!Array.isArray(headerRow)) return [];
  const emptyIndexes: number[] = [];
  for (let index = 1; index < headerRow.length; index += 1) {
    const value = headerRow[index];
    const isEmpty = value === null || value === undefined
      || String(value).normalize('NFKC').trim() === '';
    if (isEmpty) emptyIndexes.push(index + 1);
  }
  return emptyIndexes;
}

export function isSqlActiveTemplateSheet_ACU(sheet: Sheet_ACU | null | undefined): boolean {
  return findEmptyBusinessHeaderIndexes_ACU(sheet).length === 0;
}

export function projectSqlActiveTemplateData_ACU(data: TableDataObject_ACU | null | undefined): {
  data: TableDataObject_ACU;
  skippedSheets: Array<{ sheetKey: string; name: string; emptyHeaderIndexes: number[] }>;
} {
  if (!data || typeof data !== 'object') {
    return { data: (data || {}) as TableDataObject_ACU, skippedSheets: [] };
  }
  const out: any = {};
  const skippedSheets: Array<{ sheetKey: string; name: string; emptyHeaderIndexes: number[] }> = [];
  Object.keys(data).forEach(key => {
    const value = (data as any)[key];
    if (!key.startsWith('sheet_')) {
      out[key] = value;
      return;
    }
    const emptyHeaderIndexes = findEmptyBusinessHeaderIndexes_ACU(value);
    if (emptyHeaderIndexes.length > 0) {
      skippedSheets.push({
        sheetKey: key,
        name: String((value as any)?.name ?? key),
        emptyHeaderIndexes,
      });
      return;
    }
    out[key] = value;
  });
  return { data: out as TableDataObject_ACU, skippedSheets };
}
