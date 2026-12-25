/**
 * domain/table/sql-response-parser.ts — Extracts and validates table mutation
 * statements (SQL & legacy DSL) from AI responses.
 *
 * Zero `eval` / `new Function`, zero global mutable state, zero legacy imports.
 */

import { decodeSqlIdentifier } from '../../core/sheet-identity';
import {
  normalizeSqlParenBalance,
  normalizeSqlQuoteLookalikes,
  normalizeSqlStructure,
  normalizeStatementValues,
  splitSqlStatements,
} from '../../core/sql-normalizer';
import type { TableCellValue } from '../../core/table-model';
import type { AiToolCall, AiToolDefinition } from '../contracts';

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
 * Quotes unquoted identifier keys following `{`/` ,` and removes trailing
 * commas, scanning character-by-character so double-quoted string contents
 * (including escapes) are passed through verbatim.
 */
function quoteUnquotedKeysOutsideStrings(text: string): string {
  let result = '';
  let i = 0;
  let inString = false;

  while (i < text.length) {
    const ch = text[i]!;

    if (inString) {
      result += ch;
      if (ch === '\\' && i + 1 < text.length) {
        result += text[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      result += ch;
      i += 1;
      continue;
    }

    // Trailing comma: `,` followed only by whitespace then `}` or `]`.
    if (ch === ',') {
      let lookahead = i + 1;
      while (lookahead < text.length && /\s/.test(text[lookahead]!)) lookahead += 1;
      const nextCh = lookahead < text.length ? text[lookahead]! : '';
      if (nextCh === '}' || nextCh === ']') {
        i += 1;
        continue;
      }
      result += ch;
      i += 1;
      continue;
    }

    // Unquoted key: identifier whose previous significant char is `{` or `,`
    // and which is followed by optional whitespace + `:`.
    if (/[A-Za-z0-9_]/.test(ch)) {
      let prevIdx = result.length - 1;
      while (prevIdx >= 0 && /\s/.test(result[prevIdx]!)) prevIdx -= 1;
      const prevCh = prevIdx >= 0 ? result[prevIdx]! : '';
      let endIdx = i;
      while (endIdx < text.length && /[A-Za-z0-9_]/.test(text[endIdx]!)) endIdx += 1;
      let colonIdx = endIdx;
      while (colonIdx < text.length && /\s/.test(text[colonIdx]!)) colonIdx += 1;
      const isKeyContext = prevCh === '{' || prevCh === ',';
      if (isKeyContext && colonIdx < text.length && text[colonIdx] === ':') {
        result += `"${text.slice(i, endIdx)}"`;
      } else {
        result += text.slice(i, endIdx);
      }
      i = endIdx;
      continue;
    }

    result += ch;
    i += 1;
  }

  return result;
}

// ─── Multi-stage JSON sanitization pipeline (legacy DSL tolerance) ──────────
// Restored from baseline `sanitizeJsonPipeline_ACU` + `coerceLooseRowObject_ACU`
// (service/ai/prompt-builder/json-sanitizer.ts), adapted to this parser's
// DSL row objects. Stages only rewrite text outside string literals (or, for
// the escape/control layers, inside them in ways that preserve their content).

function nextNonWhitespaceMeta(text: string, startIndex: number): { char: string; index: number } {
  for (let i = startIndex; i < text.length; i += 1) {
    if (!/\s/.test(text[i]!)) return { char: text[i]!, index: i };
  }
  return { char: '', index: -1 };
}

function isLikelyJsonValueStart(char: string): boolean {
  return char !== '' && (
    char === '"' ||
    char === '{' ||
    char === '[' ||
    char === '-' ||
    /\d/.test(char) ||
    char === 't' ||
    char === 'f' ||
    char === 'n'
  );
}

function isLikelyStringCloser(
  text: string,
  quoteIndex: number,
  stringKind: string | null,
  containerType: string | null,
): boolean {
  const nextMeta = nextNonWhitespaceMeta(text, quoteIndex + 1);
  const nextChar = nextMeta.char;
  if (!nextChar) return stringKind !== 'key';
  if (stringKind === 'key') return nextChar === ':';
  if (nextChar === '}' || nextChar === ']') return true;
  if (nextChar !== ',') return false;
  const afterComma = nextNonWhitespaceMeta(text, nextMeta.index + 1).char;
  if (!afterComma) return true;
  if (containerType === 'object') return afterComma === '"' || afterComma === '}';
  if (containerType === 'array') return afterComma === ']' || isLikelyJsonValueStart(afterComma);
  return isLikelyJsonValueStart(afterComma) || afterComma === '}' || afterComma === ']';
}

/** Fullwidth/CJK corner quotes used as JSON delimiters become `"`. Inside `"..."` strings they are content and stay. */
function normalizeJsonQuotesLayer(jsonStr: string): string {
  if (!jsonStr) return jsonStr;
  let result = '';
  let inString = false;
  for (let index = 0; index < jsonStr.length; index += 1) {
    const char = jsonStr[index]!;
    if (inString) {
      result += char;
      if (char === '\\' && index + 1 < jsonStr.length) {
        result += jsonStr[index + 1]!;
        index += 1;
        continue;
      }
      if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      result += char;
      continue;
    }
    result += /[＂「」『』]/.test(char) ? '"' : char;
  }
  return result;
}

interface JsonContainerFrame {
  readonly type: 'object' | 'array';
  expecting: string;
}

/** Escapes bare `"` characters that appear inside a string value but are not its closer. */
function escapeUnescapedQuotesLayer(jsonStr: string): string {
  let result = '';
  let inString = false;
  let escapeNext = false;
  let currentStringKind: string | null = null;
  const containerStack: JsonContainerFrame[] = [];
  const topContainer = (): JsonContainerFrame | null => (containerStack.length > 0 ? containerStack[containerStack.length - 1]! : null);
  const markParentValueCompleted = (): void => {
    const parent = topContainer();
    if (parent) parent.expecting = 'commaOrEnd';
  };

  for (let i = 0; i < jsonStr.length; i += 1) {
    const char = jsonStr[i]!;
    if (escapeNext) {
      result += char;
      escapeNext = false;
      continue;
    }
    if (inString) {
      if (char === '\\') {
        result += char;
        escapeNext = true;
        continue;
      }
      if (char === '"') {
        const top = topContainer();
        if (isLikelyStringCloser(jsonStr, i, currentStringKind, top?.type ?? null)) {
          result += char;
          inString = false;
          if (currentStringKind === 'key' && top && top.type === 'object') {
            top.expecting = 'colon';
          } else {
            markParentValueCompleted();
          }
          currentStringKind = null;
        } else {
          result += '\\"';
        }
        continue;
      }
      result += char;
      continue;
    }
    if (char === '"') {
      result += char;
      inString = true;
      const top = topContainer();
      currentStringKind = top && top.type === 'object' && (top.expecting === 'key' || top.expecting === 'keyOrEnd') ? 'key' : 'value';
      continue;
    }
    if (char === '{') {
      result += char;
      containerStack.push({ type: 'object', expecting: 'keyOrEnd' });
      continue;
    }
    if (char === '[') {
      result += char;
      containerStack.push({ type: 'array', expecting: 'valueOrEnd' });
      continue;
    }
    if (char === ':') {
      result += char;
      const top = topContainer();
      if (top && top.type === 'object') top.expecting = 'value';
      continue;
    }
    if (char === ',') {
      result += char;
      const top = topContainer();
      if (top && top.type === 'object') top.expecting = 'key';
      if (top && top.type === 'array') top.expecting = 'value';
      continue;
    }
    if (char === '}' || char === ']') {
      result += char;
      containerStack.pop();
      markParentValueCompleted();
      continue;
    }
    result += char;
  }
  return result;
}

/** Converts literal control characters inside string values to JSON escapes. */
function sanitizeJsonControlCharsLayer(jsonStr: string): string {
  if (!jsonStr) return jsonStr;
  let result = '';
  let inString = false;
  let escapeNext = false;
  for (let i = 0; i < jsonStr.length; i += 1) {
    const char = jsonStr[i]!;
    if (escapeNext) {
      result += char;
      escapeNext = false;
      continue;
    }
    if (char === '\\') {
      result += char;
      if (inString) escapeNext = true;
      continue;
    }
    if (char === '"') {
      result += char;
      inString = !inString;
      continue;
    }
    if (inString && char === '\n') {
      result += '\\n';
      continue;
    }
    if (inString && char === '\r') {
      result += '\\r';
      continue;
    }
    if (inString && char === '\t') {
      result += '\\t';
      continue;
    }
    if (inString && char === '\0') {
      result += '\\u0000';
      continue;
    }
    result += char;
  }
  return result;
}

function removeJsonTrailingCommasLayer(jsonStr: string): string {
  if (!jsonStr) return jsonStr;
  let result = '';
  let inString = false;
  let escapeNext = false;
  for (let i = 0; i < jsonStr.length; i += 1) {
    const char = jsonStr[i]!;
    if (escapeNext) {
      result += char;
      escapeNext = false;
      continue;
    }
    if (char === '\\') {
      result += char;
      if (inString) escapeNext = true;
      continue;
    }
    if (char === '"') {
      result += char;
      inString = !inString;
      continue;
    }
    if (!inString && char === ',') {
      const nextChar = nextNonWhitespaceMeta(jsonStr, i + 1).char;
      if (nextChar === '}' || nextChar === ']') continue;
    }
    result += char;
  }
  return result;
}

/**
 * Quotes bare numeric object keys (`{0: ...}`, `, -1: ...`) outside string
 * literals. Runs before the quote-escaping layer so numeric keys following a
 * string value are not mistaken for unescaped inner quotes.
 */
function fixJsonNumericKeysLayer(jsonStr: string): string {
  if (!jsonStr) return jsonStr;
  let result = '';
  let inString = false;
  let escapeNext = false;
  for (let i = 0; i < jsonStr.length;) {
    const char = jsonStr[i]!;
    if (inString) {
      result += char;
      if (escapeNext) escapeNext = false;
      else if (char === '\\') escapeNext = true;
      else if (char === '"') inString = false;
      i += 1;
      continue;
    }
    if (char === '"') {
      inString = true;
      result += char;
      i += 1;
      continue;
    }
    if (char === '-' || /\d/.test(char)) {
      let prevIdx = result.length - 1;
      while (prevIdx >= 0 && /\s/.test(result[prevIdx]!)) prevIdx -= 1;
      const prevChar = prevIdx >= 0 ? result[prevIdx]! : '';
      let end = i;
      if (jsonStr[end] === '-') end += 1;
      let digitCount = 0;
      while (end < jsonStr.length && /\d/.test(jsonStr[end]!)) {
        end += 1;
        digitCount += 1;
      }
      let colonIdx = end;
      while (colonIdx < jsonStr.length && /\s/.test(jsonStr[colonIdx]!)) colonIdx += 1;
      if (digitCount > 0 && (prevChar === '{' || prevChar === ',') && jsonStr[colonIdx] === ':') {
        result += `"${jsonStr.slice(i, end)}"`;
        i = end;
        continue;
      }
    }
    result += char;
    i += 1;
  }
  return result;
}

export interface SanitizeJsonPipelineResult {
  readonly success: boolean;
  readonly result: string;
  readonly layersApplied: string[];
  readonly error: string | null;
}

/**
 * Runs the legacy multi-stage JSON sanitization pipeline: quote normalization,
 * unescaped-quote escaping, control-character sanitization, trailing-comma
 * removal, and numeric-key quoting. Exported for DSL-object recovery and tests.
 */
export function sanitizeJsonPipeline(jsonStr: string): SanitizeJsonPipelineResult {
  if (typeof jsonStr !== 'string') {
    return { success: false, result: jsonStr, layersApplied: [], error: 'Input is not a string' };
  }
  const layersApplied: string[] = [];
  let current = jsonStr;

  const normalizedQuotes = normalizeJsonQuotesLayer(current);
  if (normalizedQuotes !== current) layersApplied.push('normalizeQuotes');
  current = normalizedQuotes;

  // Numeric keys first: quoting them before quote-escaping keeps a following
  // string value's closer recognizable (baseline order escaped first).
  const fixedNumericKeys = fixJsonNumericKeysLayer(current);
  if (fixedNumericKeys !== current) layersApplied.push('fixNumericKeys');
  current = fixedNumericKeys;

  const escapedQuotes = escapeUnescapedQuotesLayer(current);
  if (escapedQuotes !== current) layersApplied.push('escapeUnescapedQuotes');
  current = escapedQuotes;

  const sanitizedControlChars = sanitizeJsonControlCharsLayer(current);
  if (sanitizedControlChars !== current) layersApplied.push('sanitizeControlChars');
  current = sanitizedControlChars;

  const withoutTrailingCommas = removeJsonTrailingCommasLayer(current);
  if (withoutTrailingCommas !== current) layersApplied.push('removeTrailingCommas');
  current = withoutTrailingCommas;

  return { success: true, result: current, layersApplied, error: null };
}

function splitTopLevelSegments(text: string, delimiterChar = ','): string[] {
  if (!text) return [];
  const segments: string[] = [];
  let current = '';
  let inString = false;
  let escapeNext = false;
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;
    if (escapeNext) {
      current += char;
      escapeNext = false;
      continue;
    }
    if (char === '\\') {
      current += char;
      if (inString) escapeNext = true;
      continue;
    }
    if (char === '"') {
      current += char;
      inString = !inString;
      continue;
    }
    if (!inString) {
      if (char === '{') braceDepth += 1;
      else if (char === '}') braceDepth = Math.max(0, braceDepth - 1);
      else if (char === '[') bracketDepth += 1;
      else if (char === ']') bracketDepth = Math.max(0, bracketDepth - 1);
      else if (char === '(') parenDepth += 1;
      else if (char === ')') parenDepth = Math.max(0, parenDepth - 1);
      else if (char === delimiterChar && braceDepth === 0 && bracketDepth === 0 && parenDepth === 0) {
        if (current.trim()) segments.push(current.trim());
        current = '';
        continue;
      }
    }
    current += char;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function findTopLevelDelimiterIndex(text: string, delimiterChar = ':'): number {
  if (!text) return -1;
  let inString = false;
  let escapeNext = false;
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;
    if (escapeNext) {
      escapeNext = false;
      continue;
    }
    if (char === '\\') {
      if (inString) escapeNext = true;
      continue;
    }
    if (char === '"') {
      inString = !inString;
      continue;
    }
    if (!inString) {
      if (char === '{') braceDepth += 1;
      else if (char === '}') braceDepth = Math.max(0, braceDepth - 1);
      else if (char === '[') bracketDepth += 1;
      else if (char === ']') bracketDepth = Math.max(0, bracketDepth - 1);
      else if (char === '(') parenDepth += 1;
      else if (char === ')') parenDepth = Math.max(0, parenDepth - 1);
      else if (char === delimiterChar && braceDepth === 0 && bracketDepth === 0 && parenDepth === 0) return i;
    }
  }
  return -1;
}

interface LooseJsonValueResult {
  readonly success: boolean;
  readonly value: unknown;
}

function tryParseLooseJsonValue(rawValue: unknown): LooseJsonValueResult {
  if (typeof rawValue !== 'string') return { success: true, value: rawValue };
  const trimmed = rawValue.trim();
  if (!trimmed) return { success: false, value: null };
  const normalizedValue = trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2
    ? `"${trimmed.slice(1, -1)
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n')
        .replace(/\t/g, '\\t')}"`
    : trimmed;
  const wrappedValue = `[${normalizedValue}]`;
  try {
    return { success: true, value: (JSON.parse(wrappedValue) as unknown[])[0] };
  } catch {
    const sanitizedWrapped = sanitizeJsonPipeline(wrappedValue);
    if (sanitizedWrapped.success) {
      try {
        return { success: true, value: (JSON.parse(sanitizedWrapped.result) as unknown[])[0] };
      } catch {
        return { success: false, value: null };
      }
    }
    return { success: false, value: null };
  }
}

function parseLooseObjectKey(rawKey: string): string | null {
  const trimmed = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (!trimmed) return null;
  if (/^-?\d+$/.test(trimmed)) return trimmed;
  const parsedKey = tryParseLooseJsonValue(trimmed);
  if (parsedKey.success && (typeof parsedKey.value === 'string' || typeof parsedKey.value === 'number')) {
    return String(parsedKey.value);
  }
  return trimmed.replace(/^["']|["']$/g, '');
}

/**
 * Segment-wise loose row-object recovery (baseline `coerceLooseRowObject_ACU`):
 * splits top-level `key: value` segments and parses each side tolerantly.
 * Returns null when any segment cannot be recovered — never guesses.
 */
function coerceLooseRowObject(jsonStr: string): Record<string, TableCellValue> | null {
  if (typeof jsonStr !== 'string') return null;
  const trimmed = jsonStr.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  const body = trimmed.slice(1, -1).trim();
  if (!body) return {};
  const segments = splitTopLevelSegments(body, ',').filter(Boolean);
  if (segments.length === 0) return null;

  const result: Record<string, TableCellValue> = {};
  let nextAutoKey = 0;
  for (const segment of segments) {
    const colonIndex = findTopLevelDelimiterIndex(segment, ':');
    if (colonIndex !== -1) {
      const parsedKey = parseLooseObjectKey(segment.slice(0, colonIndex));
      const parsedValue = tryParseLooseJsonValue(segment.slice(colonIndex + 1));
      if (!parsedKey || !parsedValue.success) return null;
      if (parsedKey === '__proto__' || parsedKey === 'constructor' || parsedKey === 'prototype') continue;
      result[parsedKey] = coerceCellValue(parsedValue.value);
      const numericKey = Number.parseInt(parsedKey, 10);
      if (!Number.isNaN(numericKey) && String(numericKey) === parsedKey) {
        nextAutoKey = Math.max(nextAutoKey, numericKey + 1);
      }
      continue;
    }
    const parsedValue = tryParseLooseJsonValue(segment);
    if (!parsedValue.success) return null;
    while (Object.prototype.hasOwnProperty.call(result, String(nextAutoKey))) {
      nextAutoKey += 1;
    }
    result[String(nextAutoKey)] = coerceCellValue(parsedValue.value);
    nextAutoKey += 1;
  }
  return Object.keys(result).length > 0 ? result : null;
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

  // Quote unquoted keys after `{` or `,` and strip trailing commas — only
  // OUTSIDE double-quoted strings, so legitimate cell values such as
  // `"a, b: c"` are never rewritten into invalid JSON.
  const relaxed = attemptJson(quoteUnquotedKeysOutsideStrings(normalized));
  if (relaxed) return relaxed;

  // Multi-stage sanitization pipeline (baseline sanitizeJsonPipeline_ACU):
  // fullwidth quote delimiters, bare inner quotes, literal control
  // characters in values, trailing commas, and numeric keys.
  const pipedRelaxed = sanitizeJsonPipeline(normalized);
  if (pipedRelaxed.success) {
    const recovered = attemptJson(pipedRelaxed.result);
    if (recovered) return recovered;
  }
  const pipedRaw = sanitizeJsonPipeline(trimmed);
  if (pipedRaw.success) {
    const recovered = attemptJson(pipedRaw.result);
    if (recovered) return recovered;
  }

  // Segment-wise loose-object recovery (baseline coerceLooseRowObject_ACU),
  // first on the raw text, then on its sanitized form.
  const looseRaw = coerceLooseRowObject(trimmed);
  if (looseRaw) return looseRaw;
  if (pipedRaw.success) {
    return coerceLooseRowObject(pipedRaw.result);
  }
  return null;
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
  // Whole-text quote-lookalike repair first: curly/fullwidth delimiters must
  // become ASCII before splitting so semicolons inside quoted values do not
  // cut statements apart. The repair is a no-op whenever ASCII quotes are
  // already in use as delimiters (legacy content stays untouched).
  const quoteRepaired = normalizeSqlQuoteLookalikes(normalized);
  const parts = splitSqlStatements(quoteRepaired);
  const statements: string[] = [];

  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (SQL_DML_START_PATTERN.test(trimmed)) {
      // Per-statement tolerance (baseline restricted-DML pipeline): repair
      // remaining quote lookalikes and trailing surplus `)`s, then normalize
      // constrained values (code_index NFKC + uppercase).
      const repaired = normalizeStatementValues(
        normalizeSqlParenBalance(normalizeSqlQuoteLookalikes(trimmed)),
      );
      statements.push(repaired);
    }
  }

  return statements;
}

export interface ExtractTableEditOptions {
  /** When true (default), if multiple `<tableEdit>` blocks appear, only the last complete block is parsed. */
  readonly lastPairOnly?: boolean;
  /**
   * Legacy compat only (default false): also execute standalone ```` ```sql ````
   * fences outside `<tableEdit>`. The production fill path must keep this off —
   * example SQL in prose must never be executed.
   */
  readonly allowStandaloneSqlFences?: boolean;
  /** Legacy compat only (default false): also execute `<!-- SQL -->` marker sections outside `<tableEdit>`. */
  readonly allowStandaloneSqlMarkers?: boolean;
}

/**
 * Extracts SQL statements and legacy DSL commands from an AI response.
 * Production path accepts ONLY complete `<tableEdit>...</tableEdit>` blocks
 * (honoring `lastPairOnly`) plus explicit native `table_sql` tool calls
 * (see {@link extractTableEditBlocksFromNativeToolCalls}). Standalone
 * ```` ```sql ```` fences / `<!-- SQL -->` markers are ignored unless the
 * caller explicitly opts into the legacy compat flags.
 * Inside `<tableEdit>`, legacy `insertRow(sheetIdx, {...})`,
 * `updateRow(sheetIdx, rowIdx, {...})`, `deleteRow(sheetIdx, rowIdx)`
 * commands are also recognized.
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

  // An unclosed `<tableEdit>` opening must never let following prose/fences
  // be treated as executable: mask from the first unclosed opening to EOF
  // for any legacy standalone scanning below.
  const unclosedRanges: Array<[number, number]> = [];
  {
    const openRegex = /<tableEdit\b[^>]*>/gi;
    let openMatch: RegExpExecArray | null;
    while ((openMatch = openRegex.exec(source)) !== null) {
      const start = openMatch.index;
      const insideComplete = consumedRanges.some(([s, e]) => start >= s && start < e);
      if (!insideComplete) {
        unclosedRanges.push([start, source.length]);
        break;
      }
    }
  }

  const afterTableEdit = maskConsumed(source, [...consumedRanges, ...unclosedRanges]);

  // 2. Standalone fenced ```sql ... ``` blocks (legacy compat opt-in only).
  // Bare fences in prose are examples/illustrations — executing them would
  // silently mutate tables, so they are skipped by default. When enabled,
  // `lastPairOnly` keeps only the final fence.
  const fenceRanges: Array<[number, number]> = [];
  if (options.allowStandaloneSqlFences === true) {
    const sqlFenceRegex = /```sql\b[^\n]*\n([\s\S]*?)```/gi;
    const fenceMatches: Array<{ full: string; inner: string; start: number; end: number }> = [];
    let fenceMatch: RegExpExecArray | null;
    while ((fenceMatch = sqlFenceRegex.exec(afterTableEdit)) !== null) {
      fenceMatches.push({
        full: fenceMatch[0],
        inner: fenceMatch[1] ?? '',
        start: fenceMatch.index,
        end: fenceMatch.index + fenceMatch[0].length,
      });
      fenceRanges.push([fenceMatch.index, fenceMatch.index + fenceMatch[0].length]);
    }
    const selectedFences = lastPairOnly && fenceMatches.length > 0
      ? [fenceMatches[fenceMatches.length - 1]!]
      : fenceMatches;
    for (const selected of selectedFences) {
      rawBlocks.push(selected.full);
      processBlockContent(selected.inner);
    }
  }

  const afterFences = maskConsumed(afterTableEdit, fenceRanges);

  // 3. Standalone `<!-- SQL -->` comment marker sections (legacy opt-in only).
  if (options.allowStandaloneSqlMarkers === true) {
    const sqlMarkerRegex = /<!--\s*SQL\s*-->([\s\S]*?)(?=<!--|$)/gi;
    const markerMatches: Array<{ full: string; inner: string }> = [];
    let markerMatch: RegExpExecArray | null;
    while ((markerMatch = sqlMarkerRegex.exec(afterFences)) !== null) {
      const inner = markerMatch[1] ?? '';
      if (!inner.trim()) continue;
      const stmts = collectSqlStatements(inner);
      if (stmts.length > 0) {
        markerMatches.push({ full: markerMatch[0], inner });
      }
    }
    const selectedMarkers = lastPairOnly && markerMatches.length > 0
      ? [markerMatches[markerMatches.length - 1]!]
      : markerMatches;
    for (const selected of selectedMarkers) {
      rawBlocks.push(selected.full);
      const stmts = collectSqlStatements(selected.inner);
      for (const stmt of stmts) {
        sqlStatements.push(stmt);
      }
    }
  }

  return { sqlStatements, dslCommands, rawBlocks };
}

// ─── Native table-fill tools (`table_sql` / `table_fill_done`) ─────────────

export const TABLE_SQL_TOOL_NAME = 'table_sql';
export const TABLE_FILL_DONE_TOOL_NAME = 'table_fill_done';

/** Canonical native tool definitions sent as `AiCompletionRequest.tools`. */
export const TABLE_FILL_NATIVE_TOOLS: readonly AiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: TABLE_SQL_TOOL_NAME,
      description: '分批提交本轮表格修改。收到回执后核对原任务并补交遗漏，确认没有待提交的修改时调用 table_fill_done。',
      parameters: {
        type: 'object',
        properties: {
          sql: { type: 'string', description: '本批新增的 INSERT / UPDATE / DELETE 语句，每条以分号结尾。' },
        },
        required: ['sql'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: TABLE_FILL_DONE_TOOL_NAME,
      description: '确认本轮无需再填表。核对各表后单独调用，结束本轮并保存已接收的修改。整批无需修改时直接调用，不提交占位数据。',
      parameters: {
        type: 'object',
        properties: {
          confirmed: { type: 'boolean', description: '核对后确认没有待提交的修改时填 true。' },
        },
        required: ['confirmed'],
        additionalProperties: false,
      },
    },
  },
];

/** Builds the tool definitions list (fresh array per call, safe to pass to the gateway). */
export function buildTableFillNativeTools(): AiToolDefinition[] {
  return TABLE_FILL_NATIVE_TOOLS.slice();
}

export type TableFillToolArguments =
  | { readonly sql: string }
  | { readonly error: string };

/** Parses a `table_sql` call's JSON arguments into its `sql` string. */
export function parseTableFillToolArguments(args: unknown): TableFillToolArguments {
  let parsed: unknown;
  try {
    parsed = JSON.parse(typeof args === 'string' ? args : '{}');
  } catch {
    return { error: `${TABLE_SQL_TOOL_NAME} 工具参数不是合法 JSON，请重新调用并确保参数完整。` };
  }
  const value = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)['sql']
    : undefined;
  return typeof value === 'string'
    ? { sql: value.trim() }
    : { error: `${TABLE_SQL_TOOL_NAME} 工具参数缺少字符串字段 sql。` };
}

/** True only for a sole, strictly-shaped `{"confirmed":true}` done call. */
export function isTableFillDoneArguments(args: unknown): boolean {
  try {
    const parsed: unknown = JSON.parse(typeof args === 'string' ? args : '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const record = parsed as Record<string, unknown>;
    const keys = Object.keys(record);
    return keys.length === 1 && record['confirmed'] === true;
  } catch {
    return false;
  }
}

/**
 * Synthesizes the canonical text form of native tool submissions: residual
 * prose (with any `<tableEdit>` blocks stripped) plus one `<tableEdit>`
 * block built from the accepted SQL, so the existing text extraction and
 * execution pipeline consumes tool submissions unchanged.
 */
export function formatTableFillToolResponse(content: string, sql: string): string {
  const residual = content.replace(/<tableEdit>[\s\S]*?<\/tableEdit>/gi, '').trim();
  const block = `<tableEdit>\n${sql}\n</tableEdit>`;
  return residual ? `${residual}\n${block}` : block;
}

export interface NativeToolCallLike {
  readonly id?: string;
  readonly name: string;
  readonly arguments: string;
}

/**
 * Extracts executable statements from explicit native `table_sql` tool calls
 * (the only non-`<tableEdit>` text path allowed to execute). Returns an empty
 * result when no usable `table_sql` call is present; callers should then fall
 * back to `<tableEdit>` text extraction on the prose content.
 */
export function extractTableEditBlocksFromNativeToolCalls(
  calls: readonly NativeToolCallLike[] | undefined | null,
  content = '',
): ExtractedTableEditBlocks {
  const sqlParts: string[] = [];
  let hasDone = false;
  for (const call of calls ?? []) {
    if (call.name === TABLE_SQL_TOOL_NAME) {
      const parsed = parseTableFillToolArguments(call.arguments);
      if ('sql' in parsed && parsed.sql) sqlParts.push(parsed.sql);
    } else if (call.name === TABLE_FILL_DONE_TOOL_NAME && isTableFillDoneArguments(call.arguments)) {
      hasDone = true;
    }
  }
  if (sqlParts.length === 0 && !hasDone) {
    return { sqlStatements: [], dslCommands: [], rawBlocks: [] };
  }
  const synthesized = formatTableFillToolResponse(content, sqlParts.join('\n'));
  return extractTableEditBlocks(synthesized, { lastPairOnly: true });
}

/** Re-exports the gateway tool-call shape for callers that only have `AiToolCall`s. */
export type TableFillNativeToolCall = AiToolCall;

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
    const normalized = normalizeSqlParenBalance(
      normalizeSqlQuoteLookalikes(normalizeSqlStructure(rawStmt)),
    );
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
