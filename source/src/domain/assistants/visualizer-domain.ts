/**
 * domain/assistants/visualizer-domain.ts — Stateful visualizer CRUD facade
 * over `ITableDomain` with monotonic revision tracking and row_id guards.
 *
 * Zero global mutable state, zero side-effect imports, zero legacy imports.
 */

import { NOOP_LOGGER, type Logger } from '../../core/contracts';
import {
  canonicalizeDisplayName,
  decodeSqlIdentifier,
  mapSqlColumnIdentifiers,
  resolvePhysicalTableName,
} from '../../core/sheet-identity';
import {
  generateFallbackDDL,
  matchesDDLColumnHeader,
  parseDDLColumnComments,
  parseDDLColumnNames,
  parseDDLTableName,
} from '../../core/sql-ddl';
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

/**
 * Baseline (`d681465c` `visualizer-data-ops.ts`) temporary row-id prefixes:
 * the vnext editor mints `temp_...` client ids (see visualizer-store) and
 * the legacy editor used `__acu_vis_tmp_row_...`. Neither may ever be
 * persisted as a real `row_id`.
 */
const TEMP_ROW_ID_PREFIXES: readonly string[] = ['temp_', '__acu_vis_tmp_row_'];

export function isVisualizerTemporaryRowId(rowId: unknown): boolean {
  const text = String(rowId ?? '').trim();
  return TEMP_ROW_ID_PREFIXES.some(prefix => text.startsWith(prefix));
}

/**
 * Replaces every temporary `row_id` in every `sheet_*` entry of `data`
 * (mutated in place) with a clean sequential numeric id per sheet: next
 * max numeric id + 1, skipping ids already in use on that sheet. Returns
 * the temp-id -> canonical-id mapping (temp ids are globally unique
 * client ids minted with a timestamp + counter, so a flat map is safe).
 * Accepts either a catalog-shaped record or a `{ tempData }` wrapper.
 */
export function replaceVisualizerTemporaryRowIds(
  data: Record<string, unknown>,
): Record<string, string> {
  const mapping: Record<string, string> = {};
  if (!data || typeof data !== 'object') return mapping;
  const wrapper = data['tempData'];
  const root: Record<string, unknown> =
    wrapper && typeof wrapper === 'object' && !Array.isArray(wrapper)
    && !Object.keys(data).some(key => key.startsWith('sheet_'))
      ? (wrapper as Record<string, unknown>)
      : data;
  for (const [sheetKey, sheetValue] of Object.entries(root)) {
    if (!sheetKey.startsWith('sheet_') || !sheetValue || typeof sheetValue !== 'object') continue;
    const content = (sheetValue as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    const used = new Set<string>();
    let maxNumeric = 0;
    for (let i = 1; i < content.length; i += 1) {
      const row = content[i];
      if (!Array.isArray(row) || row.length === 0) continue;
      const raw = String(row[0] ?? '').trim();
      if (!raw) continue;
      used.add(raw);
      if (!isVisualizerTemporaryRowId(raw) && /^\d+$/.test(raw)) {
        const parsed = Number.parseInt(raw, 10);
        if (Number.isSafeInteger(parsed) && parsed > maxNumeric) maxNumeric = parsed;
      }
    }
    let candidate = maxNumeric + 1;
    for (let i = 1; i < content.length; i += 1) {
      const row = content[i];
      if (!Array.isArray(row) || row.length === 0) continue;
      const raw = String(row[0] ?? '').trim();
      if (!isVisualizerTemporaryRowId(raw)) continue;
      while (used.has(String(candidate))) candidate += 1;
      const canonical = String(candidate);
      candidate += 1;
      used.add(canonical);
      row[0] = canonical;
      mapping[raw] = canonical;
    }
  }
  return mapping;
}

// ─── DDL preservation helpers (AI-21) ────────────────────────────────────────
// Baseline (`d681465c` shared/ddl-utils) never regenerated a sheet's DDL on
// header edits: it updated only the target column's `--` comment, appended
// one definition line, or removed one definition line, so custom comments,
// column constraints and table constraints survived. The helpers below keep
// that contract segment-wise (a definition segment is the text between two
// top-level commas), which also covers single-line DDL.

interface DdlBounds {
  readonly openIndex: number;
  readonly closeIndex: number;
}

/** Invokes `visit` for every code character (outside strings/comments). */
function forEachSqlCodeChar(
  text: string,
  visit: (index: number, ch: string) => boolean | void,
): void {
  let state: 'code' | 'sq' | 'dq' | 'bt' | 'br' | 'line' | 'block' = 'code';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    const next = text[i + 1] ?? '';
    if (state === 'sq') {
      if (ch === "'" && next === "'") { i += 1; continue; }
      if (ch === "'") state = 'code';
      continue;
    }
    if (state === 'dq') {
      if (ch === '"' && next === '"') { i += 1; continue; }
      if (ch === '"') state = 'code';
      continue;
    }
    if (state === 'bt') {
      if (ch === '`' && next === '`') { i += 1; continue; }
      if (ch === '`') state = 'code';
      continue;
    }
    if (state === 'br') {
      if (ch === ']' && next === ']') { i += 1; continue; }
      if (ch === ']') state = 'code';
      continue;
    }
    if (state === 'line') {
      if (ch === '\n') state = 'code';
      continue;
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') { state = 'code'; i += 1; }
      continue;
    }
    if (ch === "'") { state = 'sq'; continue; }
    if (ch === '"') { state = 'dq'; continue; }
    if (ch === '`') { state = 'bt'; continue; }
    if (ch === '[') { state = 'br'; continue; }
    if (ch === '-' && next === '-') { state = 'line'; i += 1; continue; }
    if (ch === '/' && next === '*') { state = 'block'; i += 1; continue; }
    if (visit(i, ch) === false) return;
  }
}

function findCreateTableBounds(ddl: string): DdlBounds | null {
  const match = /CREATE\s+TABLE\b/i.exec(ddl);
  if (!match) return null;
  let openIndex = -1;
  let found = false;
  forEachSqlCodeChar(ddl.slice(match.index + match[0].length), (idx, ch) => {
    const absolute = match.index + match[0].length + idx;
    if (ch === ';') return false;
    if (ch === '(') { openIndex = absolute; found = true; return false; }
    return undefined;
  });
  if (!found || openIndex < 0) return null;
  let depth = 0;
  let closeIndex = -1;
  forEachSqlCodeChar(ddl.slice(openIndex), (idx, ch) => {
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) { closeIndex = openIndex + idx; return false; }
    }
    return undefined;
  });
  return closeIndex >= 0 ? { openIndex, closeIndex } : null;
}

function splitSqlDefinitionSegments(body: string): string[] {
  const segments: string[] = [];
  let depth = 0;
  let start = 0;
  forEachSqlCodeChar(body, (idx, ch) => {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      segments.push(body.slice(start, idx));
      start = idx + 1;
    }
    return undefined;
  });
  segments.push(body.slice(start));
  return segments;
}

interface LeadingIdentifier {
  readonly name: string;
  readonly index: number;
  readonly rawLength: number;
}

function readLeadingIdentifier(segment: string): LeadingIdentifier | null {
  let i = 0;
  for (;;) {
    while (i < segment.length && /\s/.test(segment[i]!)) i += 1;
    if (segment.startsWith('--', i)) {
      const eol = segment.indexOf('\n', i);
      i = eol >= 0 ? eol + 1 : segment.length;
      continue;
    }
    if (segment.startsWith('/*', i)) {
      const end = segment.indexOf('*/', i + 2);
      i = end >= 0 ? end + 2 : segment.length;
      continue;
    }
    break;
  }
  if (i >= segment.length) return null;
  const rest = segment.slice(i);
  const quoted = rest.match(/^(?:"[^"]+"|`[^`]+`|\[[^\]]+\])/);
  const bare = quoted ? null : rest.match(/^[^\s,()]+/);
  const raw = quoted?.[0] ?? bare?.[0] ?? '';
  if (!raw) return null;
  return { name: decodeSqlIdentifier(raw), index: i, rawLength: raw.length };
}

function findLineCommentStart(text: string, fromIndex = 0): number {
  let state: 'code' | 'sq' | 'dq' | 'bt' | 'br' | 'block' = 'code';
  for (let i = fromIndex; i < text.length; i += 1) {
    const ch = text[i]!;
    const next = text[i + 1] ?? '';
    if (state === 'sq') {
      if (ch === "'" && next === "'") { i += 1; continue; }
      if (ch === "'") state = 'code';
      continue;
    }
    if (state === 'dq') {
      if (ch === '"' && next === '"') { i += 1; continue; }
      if (ch === '"') state = 'code';
      continue;
    }
    if (state === 'bt') {
      if (ch === '`' && next === '`') { i += 1; continue; }
      if (ch === '`') state = 'code';
      continue;
    }
    if (state === 'br') {
      if (ch === ']' && next === ']') { i += 1; continue; }
      if (ch === ']') state = 'code';
      continue;
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') { state = 'code'; i += 1; }
      continue;
    }
    if (ch === "'") { state = 'sq'; continue; }
    if (ch === '"') { state = 'dq'; continue; }
    if (ch === '`') { state = 'bt'; continue; }
    if (ch === '[') { state = 'br'; continue; }
    if (ch === '/' && next === '*') { state = 'block'; i += 1; continue; }
    if (ch === '-' && next === '-') return i;
  }
  return -1;
}

function replaceLineCommentAt(text: string, commentStart: number, newHeader: string): string {
  const eol = text.indexOf('\n', commentStart);
  const comment = `-- ${newHeader.replace(/\s+/g, ' ').trim()}`;
  return eol >= 0
    ? text.slice(0, commentStart) + comment + text.slice(eol)
    : text.slice(0, commentStart) + comment;
}

/** Comment sitting on the same line right after the preceding comma (owns to the previous column). */
function leadingSameLineCommentStart(segment: string): number | null {
  let i = 0;
  while (segment[i] === ' ' || segment[i] === '\t') i += 1;
  return segment.startsWith('--', i) ? i : null;
}

function segmentIndexForSqlColumn(segments: readonly string[], sqlColumn: string): number {
  const target = decodeSqlIdentifier(sqlColumn).toLowerCase();
  return segments.findIndex(segment => {
    const leading = readLeadingIdentifier(segment);
    return leading !== null && leading.name.toLowerCase() === target;
  });
}

function rebuildDdlWithSegments(ddl: string, bounds: DdlBounds, segments: readonly string[]): string {
  return ddl.slice(0, bounds.openIndex + 1) + segments.join(',') + ddl.slice(bounds.closeIndex);
}

/**
 * Validates DDL column names AND order against a full header row (column 0
 * is the `row_id` position, possibly a `null` placeholder) — not merely
 * the column count. A column matches its header when the decoded SQL
 * identifier equals the mapped physical name for that position, or the
 * inline `-- comment` equals the header (Chinese-header convention).
 */
export function validateVisualizerDDLAgainstHeaders(
  ddlText: string,
  headerRow: readonly unknown[],
): { valid: boolean; message: string } {
  const trimmed = String(ddlText ?? '').trim();
  if (!trimmed) return { valid: false, message: 'DDL 为空。' };
  if (!parseDDLTableName(trimmed)) return { valid: false, message: '无法解析 CREATE TABLE 表名。' };
  const columns = parseDDLColumnNames(trimmed);
  if (columns.length === 0) return { valid: false, message: 'DDL 中未声明任何列。' };
  const comments = parseDDLColumnComments(trimmed);
  const mapped = mapSqlColumnIdentifiers(headerRow);
  if (mapped.diagnostics.length > 0) {
    const diag = mapped.diagnostics[0]!;
    return { valid: false, message: `表头非法: 列${diag.index + 1} "${diag.originalName}" (${diag.code})` };
  }
  if (columns.length !== mapped.mappings.length) {
    return {
      valid: false,
      message: `DDL 声明 ${columns.length} 列，但表头有 ${mapped.mappings.length} 列，必须逐列匹配。`,
    };
  }
  for (let i = 0; i < columns.length; i += 1) {
    const rawColumn = columns[i]!;
    const sqlName = decodeSqlIdentifier(rawColumn);
    const header = String(headerRow[i] ?? (i === 0 ? 'row_id' : '')).trim();
    const expectedSql = mapped.mappings[i]?.sqlName ?? '';
    const comment = comments.get(rawColumn) ?? comments.get(sqlName) ?? null;
    const ok = sqlName.toLowerCase() === expectedSql.toLowerCase()
      || matchesDDLColumnHeader(sqlName, comment, header)
      || (i === 0 && sqlName.toLowerCase() === 'row_id');
    if (!ok) {
      return {
        valid: false,
        message: `DDL 第${i + 1}列 "${rawColumn}" 与表头 "${header}" 不匹配（期望物理列 "${expectedSql}"，中文表头须用英文物理列名 + "-- ${header}" 注释）。`,
      };
    }
  }
  return { valid: true, message: 'DDL 与表头匹配。' };
}

/**
 * Renames a column header by updating only that column's inline `--`
 * comment in the existing DDL. Every other byte (types, constraints,
 * other comments, table suffix) is preserved. Returns the original DDL
 * unchanged when the column cannot be located safely.
 */
export function updateVisualizerDDLColumnComment(
  ddl: string,
  sqlColumn: string,
  newHeader: string,
): string {
  const bounds = findCreateTableBounds(ddl);
  if (!bounds) return ddl;
  const body = ddl.slice(bounds.openIndex + 1, bounds.closeIndex);
  const segments = splitSqlDefinitionSegments(body);
  const idx = segmentIndexForSqlColumn(segments, sqlColumn);
  if (idx < 0) return ddl;
  const segment = segments[idx]!;
  const leading = readLeadingIdentifier(segment);
  if (!leading) return ddl;
  const headerText = newHeader.replace(/\s+/g, ' ').trim();
  const ownComment = findLineCommentStart(segment, leading.index + leading.rawLength);
  if (ownComment >= 0) {
    segments[idx] = replaceLineCommentAt(segment, ownComment, headerText);
    return rebuildDdlWithSegments(ddl, bounds, segments);
  }
  const nextSegment = segments[idx + 1];
  if (nextSegment !== undefined) {
    const nextComment = leadingSameLineCommentStart(nextSegment);
    if (nextComment !== null) {
      segments[idx + 1] = replaceLineCommentAt(nextSegment, nextComment, headerText);
      return rebuildDdlWithSegments(ddl, bounds, segments);
    }
  }
  const trimmedEnd = segment.replace(/\s+$/, '').length;
  const needsNewline = idx < segments.length - 1;
  segments[idx] = segment.slice(0, trimmedEnd)
    + ` -- ${headerText}${needsNewline ? '\n' : ''}`
    + segment.slice(trimmedEnd);
  return rebuildDdlWithSegments(ddl, bounds, segments);
}

/**
 * Appends one business-column definition (`<mapped> TEXT -- <header>`) to
 * the existing DDL, preserving every existing byte. Throws when the
 * CREATE TABLE body cannot be located so callers can fail closed.
 */
export function appendVisualizerDDLColumn(ddl: string, header: string): string {
  const displayName = header.replace(/\s+/g, ' ').trim();
  if (!displayName) throw new Error('列名不能为空。');
  const bounds = findCreateTableBounds(ddl);
  if (!bounds) throw new Error('无法解析 CREATE TABLE 语句，不能安全追加列。');
  const columns = parseDDLColumnNames(ddl);
  if (columns.length === 0) throw new Error('DDL 中未声明任何列，不能安全追加列。');
  const mapped = mapSqlColumnIdentifiers(['row_id', displayName]);
  const baseMapping = mapped.mappings[1];
  if (mapped.diagnostics.length > 0 || !baseMapping) {
    throw new Error(`无法为列「${displayName}」生成合法物理列名。`);
  }
  const usedNames = new Set(columns.map(column => decodeSqlIdentifier(column).toLowerCase()));
  let sqlName = baseMapping.sqlName;
  for (let suffix = 2; usedNames.has(sqlName.toLowerCase()); suffix += 1) {
    sqlName = `${baseMapping.sqlName}_${suffix}`;
  }
  const body = ddl.slice(bounds.openIndex + 1, bounds.closeIndex);
  const segments = splitSqlDefinitionSegments(body);
  const lastIndex = segments.length - 1;
  const lastSegment = segments[lastIndex] ?? '';
  const newDefinition = `\n  ${sqlName} TEXT -- ${displayName}`;
  if (segments.length > 1 && readLeadingIdentifier(lastSegment) === null) {
    // Trailing comma already present: the trailing blank segment follows it.
    segments[lastIndex] = newDefinition + lastSegment;
  } else {
    const tailAfterLastNewline = lastSegment.slice(lastSegment.lastIndexOf('\n') + 1);
    const endsInLineComment = findLineCommentStart(tailAfterLastNewline) >= 0;
    segments[lastIndex] = lastSegment + `${endsInLineComment ? '\n' : ''},${newDefinition}`;
  }
  // The new definition ends in a `-- comment`; the closing paren that
  // follows the body must not land inside that comment.
  const finalSegment = segments[lastIndex] ?? '';
  const finalTail = finalSegment.slice(finalSegment.lastIndexOf('\n') + 1);
  if (findLineCommentStart(finalTail) >= 0) {
    segments[lastIndex] = `${finalSegment}\n`;
  }
  return rebuildDdlWithSegments(ddl, bounds, segments);
}

/**
 * Removes exactly one column definition (the segment at `sourceIndex`,
 * counting the leading `row_id`) from the existing DDL, preserving every
 * other byte — including the previous column's trailing comment, which
 * textually lives at the start of the removed segment. Throws when the
 * target cannot be located safely so callers can fail closed.
 */
export function removeVisualizerDDLColumnAtIndex(ddl: string, sourceIndex: number): string {
  const bounds = findCreateTableBounds(ddl);
  if (!bounds) throw new Error('无法解析 CREATE TABLE 语句，不能安全删除列。');
  const columns = parseDDLColumnNames(ddl);
  const targetIndex = Math.trunc(sourceIndex);
  if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= columns.length) {
    throw new Error('目标列不在可解析的 DDL 列定义中。');
  }
  const target = columns[targetIndex]!;
  if (decodeSqlIdentifier(target).toLowerCase() === 'row_id') {
    throw new Error('row_id 不允许删除。');
  }
  const body = ddl.slice(bounds.openIndex + 1, bounds.closeIndex);
  const segments = splitSqlDefinitionSegments(body);
  const idx = segmentIndexForSqlColumn(segments, target);
  if (idx < 0) throw new Error(`无法定位 DDL 列定义「${target}」。`);
  const segment = segments[idx]!;
  const leading = readLeadingIdentifier(segment);
  if (!leading) throw new Error(`无法定位 DDL 列定义「${target}」。`);
  const leadingTrivia = segment.slice(0, leading.index);
  const nextSegment = segments[idx + 1];
  if (idx + 1 < segments.length && nextSegment !== undefined) {
    let cleanedNext = nextSegment;
    const ownedComment = leadingSameLineCommentStart(cleanedNext);
    if (ownedComment !== null) {
      const eol = cleanedNext.indexOf('\n', ownedComment);
      cleanedNext = eol >= 0
        ? cleanedNext.slice(0, ownedComment) + cleanedNext.slice(eol)
        : cleanedNext.slice(0, ownedComment);
    }
    segments[idx + 1] = leadingTrivia + cleanedNext;
    segments.splice(idx, 1);
  } else {
    if (idx > 0) {
      segments[idx - 1] = segments[idx - 1]! + leadingTrivia;
    }
    segments.splice(idx, 1);
  }
  return rebuildDdlWithSegments(ddl, bounds, segments);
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

/**
 * Applies a DDL-preserving column edit (AI-21): when the sheet already has
 * custom DDL, run `transform` and keep its result only if it still
 * validates against the (already mutated) headers; otherwise fall back to
 * regenerating the fallback DDL so the persisted sheet stays valid. With
 * no existing DDL the fallback generator is used directly.
 */
function tryPreserveDdlForColumnChange(
  sheetKey: string,
  sheet: TableSheet,
  transform: (ddl: string) => string,
): void {
  const existingDdl = String(sheet.sourceData?.ddl ?? '').trim();
  if (!existingDdl) {
    tryUpdateFallbackDdl(sheetKey, sheet);
    return;
  }
  try {
    const nextDdl = transform(existingDdl);
    const headers = sheet.content[0] ?? [];
    if (validateVisualizerDDLAgainstHeaders(nextDdl, headers).valid) {
      sheet.sourceData.ddl = nextDdl;
      return;
    }
  } catch {
    // Fall through to the fallback regeneration below.
  }
  tryUpdateFallbackDdl(sheetKey, sheet);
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
      // Defense in depth (AI-25): a temporary client row_id must never be
      // persisted, no matter which mutation path produced it.
      replaceVisualizerTemporaryRowIds({ [sheetKey]: sheet });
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
      if (isVisualizerTemporaryRowId(newId)) {
        return this.fail(`row_id "${newId}" is a temporary client id and cannot be persisted.`);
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
    // A temporary client id is not a real row_id: allocate canonical instead.
    if (providedId && !isVisualizerTemporaryRowId(providedId)) {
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

    tryPreserveDdlForColumnChange(sheetKey, sheet, ddl => appendVisualizerDDLColumn(ddl, trimmedName));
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

    tryPreserveDdlForColumnChange(sheetKey, sheet, ddl => {
      const sqlColumn = parseDDLColumnNames(ddl)[colIndex];
      if (!sqlColumn || decodeSqlIdentifier(sqlColumn).toLowerCase() === 'row_id') {
        throw new Error('DDL column for rename not found; falling back to regeneration.');
      }
      return updateVisualizerDDLColumnComment(ddl, sqlColumn, trimmedName);
    });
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

    tryPreserveDdlForColumnChange(sheetKey, sheet, ddl => removeVisualizerDDLColumnAtIndex(ddl, colIndex));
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
