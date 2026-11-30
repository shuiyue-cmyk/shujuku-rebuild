
export const VIZ_PAGE_SIZE = 30;
const SHORT_FIELD_CHAR_LIMIT = 24;

export function isShortDataField(value: string): boolean {
  const normalized = String(value || '').trim();
  if (normalized.includes('\n') || normalized.includes('\r')) return false;
  return Array.from(normalized.replace(/\s+/g, ' ')).length <= SHORT_FIELD_CHAR_LIMIT;
}

export interface FieldRow<T> {
  key: string;
  wide: boolean;
  fields: T[];
}

export function pairFieldRows<T extends { columnIndex: number }>(fields: T[], isShort: boolean[]): FieldRow<T>[] {
  const rows: FieldRow<T>[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    const next = fields[index + 1];
    if (next && isShort[index] === true && isShort[index + 1] === true) {
      rows.push({ key: `${field.columnIndex}-${next.columnIndex}`, wide: false, fields: [field, next] });
      index += 1;
    } else {
      rows.push({ key: String(field.columnIndex), wide: true, fields: [field] });
    }
  }
  return rows;
}

export interface PageWindow {
  page: number;
  pageCount: number;
  start: number;
  end: number;
}

export function pageWindow(rowCount: number, requestedPage: number, pageSize = VIZ_PAGE_SIZE): PageWindow {
  const pageCount = Math.max(1, Math.ceil(rowCount / pageSize));
  const raw = Math.trunc(Number(requestedPage));
  const page = Number.isFinite(raw) ? Math.min(pageCount, Math.max(1, raw)) : 1;
  const start = Math.min(rowCount, (page - 1) * pageSize);
  return { page, pageCount, start, end: Math.min(rowCount, start + pageSize) };
}
