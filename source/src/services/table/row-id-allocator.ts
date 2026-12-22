/**
 * Stable per-sheet `row_id` allocation.
 *
 * IDs are canonical positive-integer strings allocated as `max(numeric) + 1`
 * using BigInt. A timeline-scoped allocator remembers its high-water mark so
 * deleting the largest row never causes its ID to be reused.
 */
import type { TableCellValue } from '../../core/types/table';
import { canonicalRowId } from './row-normalizer';

const MAX_SAFE_ROW_ID = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_ROW_ID_ERROR = '无法分配 row_id：已达到正安全整数上限。';
const NUMERIC_ROW_ID_PATTERN = /^\d+$/;

export function collectSheetRowIds(rows: readonly unknown[] | null | undefined): Set<string> {
  const reserved = new Set<string>();
  for (const row of rows ?? []) {
    if (!Array.isArray(row)) continue;
    const rowId = canonicalRowId(row[0]);
    if (rowId) reserved.add(rowId);
  }
  return reserved;
}

/** Builds a reservation set from `content` (header skipped) or arbitrary rows. */
export function createRowIdReservation(
  rowsOrContent: readonly unknown[] | null | undefined,
  options: { skipHeader?: boolean } = {},
): Set<string> {
  if (!Array.isArray(rowsOrContent)) return new Set();
  const rows = options.skipHeader ? rowsOrContent.slice(1) : rowsOrContent;
  return collectSheetRowIds(rows);
}

function numericRowId(value: string): bigint | null {
  const trimmed = value.trim();
  if (!NUMERIC_ROW_ID_PATTERN.test(trimmed)) return null;
  const numeric = BigInt(trimmed);
  if (numeric > MAX_SAFE_ROW_ID) throw new Error(MAX_ROW_ID_ERROR);
  return numeric;
}

/**
 * Allocates an ID greater than every reserved numeric ID and reserves it.
 * Decimal spellings such as `01` keep their spelling in the set but still
 * contribute their numeric value to the high-water mark.
 */
export function allocateRowId(reserved: Set<string>): string {
  let maxRowId = 0n;
  for (const rawValue of reserved) {
    const numeric = numericRowId(String(rawValue ?? ''));
    if (numeric === null) continue;
    if (numeric > maxRowId) maxRowId = numeric;
  }
  if (maxRowId >= MAX_SAFE_ROW_ID) throw new Error(MAX_ROW_ID_ERROR);
  const next = String(maxRowId + 1n);
  reserved.add(next);
  return next;
}

/** Stateful monotonic allocator bound to one sheet timeline. */
export class RowIdAllocator {
  private readonly reserved: Set<string>;
  private highWater: bigint;

  constructor(rowsOrContent: readonly unknown[] | null | undefined = [], options: { skipHeader?: boolean } = {}) {
    this.reserved = createRowIdReservation(rowsOrContent, options);
    this.highWater = this.computeHighWater();
  }

  private computeHighWater(): bigint {
    let max = 0n;
    for (const rawValue of this.reserved) {
      const numeric = numericRowId(String(rawValue ?? ''));
      if (numeric !== null && numeric > max) max = numeric;
    }
    return max;
  }

  /** Registers an externally supplied ID and raises the high-water mark. */
  observe(value: TableCellValue | string | number | null | undefined): string | null {
    const rowId = canonicalRowId(value);
    if (!rowId) return null;
    this.reserved.add(rowId);
    const numeric = numericRowId(rowId);
    if (numeric !== null && numeric > this.highWater) this.highWater = numeric;
    return rowId;
  }

  allocate(): string {
    if (this.highWater >= MAX_SAFE_ROW_ID) throw new Error(MAX_ROW_ID_ERROR);
    this.highWater += 1n;
    const next = String(this.highWater);
    this.reserved.add(next);
    return next;
  }

  /** Allocates unless the row already carries an ID; existing IDs are observed. */
  ensure(rowId: TableCellValue | string | number | null | undefined): string {
    return this.observe(rowId) ?? this.allocate();
  }

  has(rowId: string): boolean {
    return this.reserved.has(rowId);
  }

  snapshot(): Set<string> {
    return new Set(this.reserved);
  }

  get highWaterMark(): string {
    return String(this.highWater);
  }
}

export function createRowIdAllocator(
  rowsOrContent: readonly unknown[] | null | undefined = [],
  options: { skipHeader?: boolean } = {},
): RowIdAllocator {
  return new RowIdAllocator(rowsOrContent, options);
}
