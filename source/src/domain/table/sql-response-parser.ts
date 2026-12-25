/**
 * domain/table/sql-response-parser.ts — Extracts and validates table mutation
 * statements (SQL & legacy DSL) from AI responses.
 *
 * Zero `eval` / `new Function`, zero global mutable state, zero legacy imports.
 */

import { decodeSqlIdentifier } from '../../core/sheet-identity';
import { normalizeSqlStructure, splitSqlStatements } from '../../core/sql-normalizer';
import type { TableCellValue } from '../../core/table-model';

export type ParsedDslCommand =
  | {
      readonly kind: 'insertRow';
      readonly sheetIndex: number;
      readonly rowData: Readonly<Record<string, TableCellValue>>;
      readonly raw: string;
    }
  | {
      readonly kind: 'updateRow';
      readonly sheetIndex: number;
      readonly rowIndex: number;
      readonly rowData: Readonly<Record<string, TableCellValue>>;
      readonly raw: string;
    }
  | {
      readonly kind: 'deleteRow';
      readonly sheetIndex: number;
      readonly rowIndex: number;
      readonly raw: string;
    };

export interface ExtractedTableEditBlocks {
  readonly sqlStatements: string[];
  readonly dslCommands: ParsedDslCommand[];
  readonly rawBlocks: string[];
}

export interface SqlTargetValidationResult {
  readonly valid: boolean;
  readonly unauthorizedTables: string[];
}

const RESERVED_PREFIXES: readonly string[] = ['_udb_', '_acu_', 'sqlite_'];
const SQL_DML_START_PATTERN = /^(?:INSERT|UPDATE|DELETE|REPLACE|WITH)\b/i;
const EXECUTABLE_COMMENT_PATTERN = /\b(?:INSERT|UPDATE|DELETE|REPLACE|insertRow|updateRow|deleteRow)\b/i;
const DSL_START_PATTERN = /\b(insertRow|updateRow|deleteRow)\s*\(/g;

const FORBIDDEN_TOP_LEVEL_SQL_PATTERN = /^(?:ATTACH|DETACH|DROP|ALTER|CREATE|PRAGMA|VACUUM|REINDEX|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i;

/**
 * Strips SQL comments (`--`, `/* *\/`) and single-quoted string literals while
 * preserving identifiers (including `"..."`, `` `...` ``, and `[...]`).
 */
function stripCommentsAndStringLiterals(sql: string): string {
  let result = '';
  let index = 0;

  while (index < sql.length) {
    const ch = sql[index]!;
    const next = sql[index + 1];

    if (ch === '-' && next === '-') {
      index += 2;
      while (index < sql.length && sql[index] !== '\n') index += 1;
      result += ' ';
      continue;
    }

    if (ch === '/' && next === '*') {
      index += 2;
      while (index < sql.length && !(sql[index] === '*' && sql[index + 1] === '/')) index += 1;
      index = Math.min(sql.length, index + 2);
      result += ' ';
      continue;
    }

    if (ch === "'") {
      index += 1;
      while (index < sql.length) {
        if (sql[index] === "'") {
          if (sql[index + 1] === "'") {
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        index += 1;
      }
      result += " '' ";
      continue;
    }

    if (ch === '"' || ch === '`' || ch === '[') {
      const close = ch === '[' ? ']' : ch;
      const start = index;
      index += 1;
      while (index < sql.length) {
        if (sql[index] === close) {
          if (sql[index + 1] === close) {
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        index += 1;
      }
      result += sql.slice(start, index);
      continue;
    }

    result += ch;
    index += 1;
  }

  return result;
}

/**
 * Removes HTML comment markers (`<!-- ... -->`) outside SQL string literals
 * and quoted identifiers. When `unwrapExecutable` is true and a comment body
 * contains SQL DML or DSL commands, its inner content is retained with only the
 * comment delimiters removed.
 */
function stripHtmlCommentsOutsideSqlStrings(
  source: string,
  unwrapExecutable: boolean,
): string {
  let result = '';
  let index = 0;
  let quote: string | null = null;

  while (index < source.length) {
    const ch = source[index]!;
    const next = source[index + 1];

    if (quote) {
      result += ch;
      if (ch === quote) {
        if (quote !== ']' && next === quote) {
          result += next;
          index += 1;
        } else {
          quote = null;
        }
      }
      index += 1;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      result += ch;
      index += 1;
      continue;
    }

    if (ch === '[') {
      quote = ']';
      result += ch;
      index += 1;
      continue;
    }

    if (source.startsWith('<!--', index)) {
      const end = source.indexOf('-->', index + 4);
      if (end === -1) {
        const inner = source.slice(index + 4);
        if (unwrapExecutable && EXECUTABLE_COMMENT_PATTERN.test(inner)) {
          result += `\n${inner}\n`;
        }
        break;
      }
      const inner = source.slice(index + 4, end);
      if (unwrapExecutable && EXECUTABLE_COMMENT_PATTERN.test(inner)) {
        result += `\n${inner}\n`;
      } else {
        result += inner.includes('\n') ? '\n' : ' ';
      }
      index = end + 3;
      continue;
    }

    result += ch;
    index += 1;
  }

  return result;
}

function readBalancedParenEnd(source: string, openIndex: number): number {
  let depth = 0;
  let quote: string | null = null;

  for (let i = openIndex; i < source.length; i += 1) {
    const ch = source[i]!;
    const prev = i > 0 ? source[i - 1] : '';

    if (quote) {
      if (ch === quote && prev !== '\\') {
        quote = null;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }

    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }

  return -1;
}

function splitTopLevelArgs(argsText: string): string[] {
  const args: string[] = [];
  let current = '';
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  let quote: string | null = null;

  for (let i = 0; i < argsText.length; i += 1) {
    const ch = argsText[i]!;
    const prev = i > 0 ? argsText[i - 1] : '';

    if (quote) {
      current += ch;
      if (ch === quote && prev !== '\\') {
        quote = null;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }

    if (ch === '{') braceDepth += 1;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);

    if (ch === ',' && braceDepth === 0 && bracketDepth === 0 && parenDepth === 0) {
      const trimmed = current.trim();
      if (trimmed) args.push(trimmed);
      current = '';
      continue;
    }

    current += ch;
  }

  const tail = current.trim();
  if (tail) args.push(tail);
  return args;
}

function coerceCellValue(raw: unknown): TableCellValue {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'boolean') return raw ? 1 : 0;
  if (typeof raw === 'string') return raw;
  return JSON.stringify(raw);
}

/**
 * Safely parses a JSON or relaxed JS-object literal (single-quoted strings,
 * unquoted identifier keys, trailing commas) without `eval` or `Function`.
 */
function parseRowDataObject(rawObject: string): Record<string, TableCellValue> | null {
  const trimmed = rawObject.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return null;
  }

  const attemptJson = (text: string): Record<string, TableCellValue> | null => {
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return null;
      }
      const record: Record<string, TableCellValue> = {};
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        record[key] = coerceCellValue(value);
      }
      return record;
    } catch {
      return null;
    }
  };

  const direct = attemptJson(trimmed);
  if (direct) return direct;

  // Normalize single-quoted strings, unquoted keys, and trailing commas outside double quotes.
  let normalized = '';
  let i = 0;
  while (i < trimmed.length) {
    const ch = trimmed[i]!;
    if (ch === '"') {
      normalized += ch;
      i += 1;
      while (i < trimmed.length) {
        const inner = trimmed[i]!;
        normalized += inner;
        if (inner === '\\' && i + 1 < trimmed.length) {
          i += 1;
          normalized += trimmed[i]!;
        } else if (inner === '"') {
          break;
        }
        i += 1;
      }
      i += 1;
      continue;
    }

    if (ch === "'") {
      normalized += '"';
      i += 1;
      while (i < trimmed.length) {
        const inner = trimmed[i]!;
        if (inner === '\\' && i + 1 < trimmed.length) {
          const next = trimmed[i + 1]!;
          if (next === "'") {
            normalized += "'";
          } else {
            normalized += '\\' + next;
          }
          i += 2;
          continue;
        }
        if (inner === "'") {
          break;
        }
        if (inner === '"') {
          normalized += '\\"';
        } else {
          normalized += inner;
        }
        i += 1;
      }
      normalized += '"';
      i += 1;
      continue;
    }

    normalized += ch;
    i += 1;
  }

  // Quote unquoted keys after `{` or `,`, and strip trailing commas before `}`.
  normalized = normalized
    .replace(/([{,]\s*)([A-Za-z0-9_]+)(\s*:)/g, '$1"$2"$3')
    .replace(/,\s*([}\]])/g, '$1');

  return attemptJson(normalized);
}

function parseDslCommandsFromText(text: string): { commands: ParsedDslCommand[]; remainingText: string } {
  const commands: ParsedDslCommand[] = [];
  const rangesToRemove: Array<[number, number]> = [];
  DSL_START_PATTERN.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = DSL_START_PATTERN.exec(text)) !== null) {
    const fnName = match[1]!;
    const startIndex = match.index;
    const openParenIndex = text.indexOf('(', startIndex);
    if (openParenIndex === -1) continue;

    const closeParenIndex = readBalancedParenEnd(text, openParenIndex);
    if (closeParenIndex === -1) continue;

    const rawCall = text.slice(startIndex, closeParenIndex + 1);
    const argsText = text.slice(openParenIndex + 1, closeParenIndex);
    const args = splitTopLevelArgs(argsText);

    if (fnName === 'insertRow' && args.length >= 2) {
      const sheetIndex = Number.parseInt(args[0]!, 10);
      const rowData = parseRowDataObject(args[1]!);
      if (Number.isInteger(sheetIndex) && sheetIndex >= 0 && rowData) {
        commands.push({ kind: 'insertRow', sheetIndex, rowData, raw: rawCall });
        rangesToRemove.push([startIndex, closeParenIndex + 1]);
        DSL_START_PATTERN.lastIndex = closeParenIndex + 1;
      }
    } else if (fnName === 'updateRow' && args.length >= 3) {
      const sheetIndex = Number.parseInt(args[0]!, 10);
      const rowIndex = Number.parseInt(args[1]!, 10);
      const rowData = parseRowDataObject(args[2]!);
      if (Number.isInteger(sheetIndex) && sheetIndex >= 0 && Number.isInteger(rowIndex) && rowIndex >= 0 && rowData) {
        commands.push({ kind: 'updateRow', sheetIndex, rowIndex, rowData, raw: rawCall });
        rangesToRemove.push([startIndex, closeParenIndex + 1]);
        DSL_START_PATTERN.lastIndex = closeParenIndex + 1;
      }
    } else if (fnName === 'deleteRow' && args.length >= 2) {
      const sheetIndex = Number.parseInt(args[0]!, 10);
      const rowIndex = Number.parseInt(args[1]!, 10);
      if (Number.isInteger(sheetIndex) && sheetIndex >= 0 && Number.isInteger(rowIndex) && rowIndex >= 0) {
        commands.push({ kind: 'deleteRow', sheetIndex, rowIndex, raw: rawCall });
        rangesToRemove.push([startIndex, closeParenIndex + 1]);
        DSL_START_PATTERN.lastIndex = closeParenIndex + 1;
      }
    }
  }

  if (rangesToRemove.length === 0) {
    return { commands, remainingText: text };
  }

  let remaining = '';
  let cursor = 0;
  for (const [start, end] of rangesToRemove) {
    remaining += text.slice(cursor, start);
    remaining += ';';
    cursor = end;
  }
  remaining += text.slice(cursor);

  return { commands, remainingText: remaining };
}

function collectSqlStatements(text: string): string[] {
  const withoutComments = stripHtmlCommentsOutsideSqlStrings(text, true);
  const normalized = normalizeSqlStructure(withoutComments);
  const parts = splitSqlStatements(normalized);
  const statements: string[] = [];

  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (SQL_DML_START_PATTERN.test(trimmed)) {
      statements.push(trimmed);
    }
  }

  return statements;
}

export interface ExtractTableEditOptions {
  /** When true (default), if multiple `<tableEdit>` blocks appear, only the last complete block is parsed. */
  readonly lastPairOnly?: boolean;
}

/**
 * Extracts SQL statements and legacy DSL commands from an AI response.
 * Supports:
 * - `<tableEdit>...</tableEdit>` blocks (with optional HTML comment wrappers)
 * - fenced ```` ```sql ... ``` ```` code blocks
 * - `<!-- SQL -->` markers followed by SQL statements
 * - legacy `insertRow(sheetIdx, {...})`, `updateRow(sheetIdx, rowIdx, {...})`, `deleteRow(sheetIdx, rowIdx)`
 */
export function extractTableEditBlocks(
  rawResponse: string,
  options: ExtractTableEditOptions = {},
): ExtractedTableEditBlocks {
  const source = typeof rawResponse === 'string' ? rawResponse : '';
  if (!source.trim()) {
    return { sqlStatements: [], dslCommands: [], rawBlocks: [] };
  }

  const lastPairOnly = options.lastPairOnly !== false;
  const rawBlocks: string[] = [];
  const sqlStatements: string[] = [];
  const dslCommands: ParsedDslCommand[] = [];
  const consumedRanges: Array<[number, number]> = [];

  const processBlockContent = (rawBlock: string): void => {
    // Strip markdown SQL fences inside `<tableEdit>` if present.
    const unwrappedFence = rawBlock.replace(/```(?:sql)?\s*([\s\S]*?)```/gi, '$1');
    const unwrappedComments = stripHtmlCommentsOutsideSqlStrings(unwrappedFence, true);
    const { commands, remainingText } = parseDslCommandsFromText(unwrappedComments);
    for (const cmd of commands) {
      dslCommands.push(cmd);
    }
    const stmts = collectSqlStatements(remainingText);
    for (const stmt of stmts) {
      sqlStatements.push(stmt);
    }
  };

  // 1. `<tableEdit>...</tableEdit>` blocks
  const tableEditRegex = /<tableEdit\b[^>]*>([\s\S]*?)<\/tableEdit>/gi;
  const tableEditMatches: Array<{ full: string; inner: string; start: number; end: number }> = [];
  let editMatch: RegExpExecArray | null;
  while ((editMatch = tableEditRegex.exec(source)) !== null) {
    tableEditMatches.push({
      full: editMatch[0],
      inner: editMatch[1] ?? '',
      start: editMatch.index,
      end: editMatch.index + editMatch[0].length,
    });
    // Mask ALL `<tableEdit>` blocks so discarded earlier blocks never leak into standalone fence parsing.
    consumedRanges.push([editMatch.index, editMatch.index + editMatch[0].length]);
  }

  if (tableEditMatches.length > 0) {
    const selected = lastPairOnly
      ? [tableEditMatches[tableEditMatches.length - 1]!]
      : tableEditMatches;
    for (const matched of selected) {
      rawBlocks.push(matched.full);
      processBlockContent(matched.inner);
    }
  }

  // Mask consumed `<tableEdit>` ranges so nested fences aren't double-parsed.
  const maskConsumed = (input: string, ranges: ReadonlyArray<readonly [number, number]>): string => {
    if (ranges.length === 0) return input;
    const sorted = ranges.slice().sort((a, b) => a[0] - b[0]);
    let out = '';
    let cursor = 0;
    for (const [start, end] of sorted) {
      if (start < cursor) continue;
      out += input.slice(cursor, start);
      out += ' '.repeat(end - start);
      cursor = end;
    }
    out += input.slice(cursor);
    return out;
  };

  const afterTableEdit = maskConsumed(source, consumedRanges);

  // 2. Standalone fenced ```sql ... ``` blocks
  const sqlFenceRegex = /```sql\b[^\n]*\n([\s\S]*?)```/gi;
  const fenceRanges: Array<[number, number]> = [];
  let fenceMatch: RegExpExecArray | null;
  while ((fenceMatch = sqlFenceRegex.exec(afterTableEdit)) !== null) {
    const inner = fenceMatch[1] ?? '';
    rawBlocks.push(fenceMatch[0]);
    fenceRanges.push([fenceMatch.index, fenceMatch.index + fenceMatch[0].length]);
    processBlockContent(inner);
  }

  const afterFences = maskConsumed(afterTableEdit, fenceRanges);

  // 3. Standalone `<!-- SQL -->` comment marker sections
  const sqlMarkerRegex = /<!--\s*SQL\s*-->([\s\S]*?)(?=<!--|$)/gi;
  let markerMatch: RegExpExecArray | null;
  while ((markerMatch = sqlMarkerRegex.exec(afterFences)) !== null) {
    const inner = markerMatch[1] ?? '';
    if (!inner.trim()) continue;
    const stmts = collectSqlStatements(inner);
    if (stmts.length > 0) {
      rawBlocks.push(markerMatch[0]);
      for (const stmt of stmts) {
        sqlStatements.push(stmt);
      }
    }
  }

  return { sqlStatements, dslCommands, rawBlocks };
}

const IDENT_PATTERN = `(?:"(?:[^"]|"")*"|\`(?:[^\`]|\`\`)*\`|\\[(?:[^\\]]|\\]\\])*\\]|[A-Za-z_][A-Za-z0-9_$]*)`;

const INSERT_TARGET_REGEX = new RegExp(
  `\\b(?:INSERT(?:\\s+OR\\s+(?:ABORT|FAIL|IGNORE|REPLACE|ROLLBACK))?|REPLACE)\\s+INTO\\s+(?:${IDENT_PATTERN}\\s*\\.\\s*)?(${IDENT_PATTERN})`,
  'gi',
);
const UPDATE_TARGET_REGEX = new RegExp(
  `\\bUPDATE(?:\\s+OR\\s+(?:ABORT|FAIL|IGNORE|REPLACE|ROLLBACK))?\\s+(?:${IDENT_PATTERN}\\s*\\.\\s*)?(${IDENT_PATTERN})`,
  'gi',
);
const DELETE_TARGET_REGEX = new RegExp(
  `\\bDELETE\\s+FROM\\s+(?:${IDENT_PATTERN}\\s*\\.\\s*)?(${IDENT_PATTERN})`,
  'gi',
);

function isReservedPhysicalTable(tableNameLower: string): boolean {
  return RESERVED_PREFIXES.some(prefix => tableNameLower.startsWith(prefix));
}

function collectMatches(regex: RegExp, text: string, out: string[]): void {
  regex.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const rawToken = match[1];
    if (!rawToken) continue;
    const decoded = decodeSqlIdentifier(rawToken);
    if (decoded) {
      out.push(decoded);
    }
  }
}

/**
 * Validates that every `INSERT INTO`, `REPLACE INTO`, `UPDATE`, and `DELETE FROM`
 * statement targets ONLY allowed physical table names, and blocks all statements
 * targeting reserved internal tables (`_udb_*`, `_acu_*`, `sqlite_*`) or
 * forbidden DDL/admin statements.
 */
export function validateSqlTargetTables(
  statements: readonly string[],
  allowedPhysicalTableNames: ReadonlySet<string>,
): SqlTargetValidationResult {
  const allowedLower = new Set<string>();
  for (const name of allowedPhysicalTableNames) {
    allowedLower.add(name.trim().toLowerCase());
  }

  const unauthorized = new Set<string>();

  for (const rawStmt of statements) {
    const normalized = normalizeSqlStructure(rawStmt);
    const cleaned = stripCommentsAndStringLiterals(normalized).trim();
    if (!cleaned) continue;

    if (FORBIDDEN_TOP_LEVEL_SQL_PATTERN.test(cleaned)) {
      const firstToken = cleaned.split(/\s+/)[0]?.toUpperCase() ?? 'FORBIDDEN';
      unauthorized.add(`<forbidden:${firstToken}>`);
      continue;
    }

    const targets: string[] = [];
    collectMatches(INSERT_TARGET_REGEX, cleaned, targets);
    collectMatches(UPDATE_TARGET_REGEX, cleaned, targets);
    collectMatches(DELETE_TARGET_REGEX, cleaned, targets);

    for (const target of targets) {
      const lower = target.toLowerCase();
      if (isReservedPhysicalTable(lower) || !allowedLower.has(lower)) {
        unauthorized.add(target);
      }
    }
  }

  const unauthorizedTables = Array.from(unauthorized).sort((a, b) => a.localeCompare(b));
  return {
    valid: unauthorizedTables.length === 0,
    unauthorizedTables,
  };
}
