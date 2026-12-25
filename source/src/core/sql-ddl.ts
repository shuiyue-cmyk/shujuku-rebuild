/**
 * core/sql-ddl.ts — Pure SQLite CREATE TABLE DDL parsing, rewriting, and generation.
 *
 * Full semantic parity with legacy ddl-utils.ts and generateFallbackDDL in schema-mapper.ts.
 * Zero global mutable state, zero dependencies outside core.
 */

import {
  decodeSqlIdentifier,
  formatSqlIdentifier,
  mapSqlColumnIdentifiers,
} from './sheet-identity';

// ─── Types ──────────────────────────────────────────────────────────────────

export interface DDLColumnInfo {
  readonly index: number;
  readonly sqlName: string;
  readonly declaredType: string | null;
  readonly comment: string | null;
  /** Complete column definition with comments stripped and whitespace collapsed. */
  readonly normalizedDefinition: string;
  readonly isPrimaryKey: boolean;
  readonly isNotNull: boolean;
  readonly hasDefault: boolean;
  /** Exact DEFAULT expression, or null when the definition has no DEFAULT. */
  readonly defaultExpression: string | null;
}

export interface ColumnNameMap {
  readonly sqlToChinese: Map<string, string>;
  readonly chineseToSql: Map<string, string>;
}

interface CreateTableBounds {
  readonly tableName: string;
  readonly tableNameStart: number;
  readonly tableNameEnd: number;
  readonly openingIndex: number;
  readonly closingIndex: number;
}

interface DdlBodyLine {
  readonly start: number;
  readonly end: number;
  readonly owner: string | null;
  readonly commentStart: number;
}

// ─── Low-level SQL Trivia & Identifier Scanners ─────────────────────────────

function skipSqlTrivia(value: string, start: number): number {
  let index = start;
  while (index < value.length) {
    const char = value[index]!;
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (char === '-' && value[index + 1] === '-') {
      index += 2;
      while (index < value.length && value[index] !== '\n' && value[index] !== '\r') {
        index += 1;
      }
      continue;
    }
    if (char === '/' && value[index + 1] === '*') {
      const end = value.indexOf('*/', index + 2);
      if (end < 0) return value.length;
      index = end + 2;
      continue;
    }
    break;
  }
  return index;
}

function consumeSqlKeyword(value: string, start: number, keyword: string): number {
  const end = start + keyword.length;
  const prevChar = start > 0 ? value[start - 1]! : '';
  const nextChar = end < value.length ? value[end]! : '';
  return value.slice(start, end).toUpperCase() === keyword &&
    !/[A-Z0-9_$]/i.test(prevChar) &&
    !/[A-Z0-9_$]/i.test(nextChar)
    ? end
    : -1;
}

function skipSqlIdentifier(value: string, start: number): number {
  const quote = value[start];
  if (quote === '"' || quote === '`' || quote === '[') {
    const close = quote === '[' ? ']' : quote;
    let index = start + 1;
    while (index < value.length) {
      if (value[index] === close) {
        if (value[index + 1] === close) {
          index += 2;
          continue;
        }
        return index + 1;
      }
      index += 1;
    }
    return value.length;
  }
  let index = start;
  while (index < value.length && !/[\s(]/.test(value[index]!)) {
    index += 1;
  }
  return index;
}

function findSqlLineCommentStart(value: string): number {
  let quote: "'" | '"' | '`' | '[' | null = null;
  let inBlockComment = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]!;
    if (inBlockComment) {
      if (char === '*' && value[index + 1] === '/') {
        inBlockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (quote === '[') {
        if (char === ']') {
          if (value[index + 1] === ']') index += 1;
          else quote = null;
        }
      } else if (char === quote) {
        if (value[index + 1] === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (char === '/' && value[index + 1] === '*') {
      inBlockComment = true;
      index += 1;
      continue;
    }
    if (char === '-' && value[index + 1] === '-') {
      return index;
    }
    if (char === "'" || char === '"' || char === '`' || char === '[') {
      quote = char;
    }
  }
  return -1;
}

function stripSqlComments(value: string): string {
  let result = '';
  let quote: "'" | '"' | '`' | '[' | null = null;
  let inBlockComment = false;

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]!;
    if (inBlockComment) {
      if (char === '*' && value[index + 1] === '/') {
        inBlockComment = false;
        index += 1;
      } else if (char === '\n') {
        result += '\n';
      }
      continue;
    }
    if (quote) {
      result += char;
      if (quote === '[') {
        if (char === ']') {
          if (value[index + 1] === ']') {
            result += ']';
            index += 1;
          } else {
            quote = null;
          }
        }
      } else if (char === quote) {
        if (value[index + 1] === quote) {
          result += quote;
          index += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === "'" || char === '"' || char === '`' || char === '[') {
      quote = char;
      result += char;
      continue;
    }
    if (char === '/' && value[index + 1] === '*') {
      inBlockComment = true;
      index += 1;
      continue;
    }
    if (char === '-' && value[index + 1] === '-') {
      while (index < value.length && value[index] !== '\n') {
        index += 1;
      }
      if (index < value.length) {
        result += '\n';
      }
      continue;
    }
    result += char;
  }

  return result;
}

function findCreateTableDefinitionBounds(value: string): CreateTableBounds | null {
  let index = skipSqlTrivia(value, 0);
  index = consumeSqlKeyword(value, index, 'CREATE');
  if (index < 0) return null;

  index = skipSqlTrivia(value, index);
  const afterTemp = consumeSqlKeyword(value, index, 'TEMP');
  const afterTemporary = afterTemp < 0 ? consumeSqlKeyword(value, index, 'TEMPORARY') : afterTemp;
  if (afterTemporary >= 0) {
    index = skipSqlTrivia(value, afterTemporary);
  }

  index = consumeSqlKeyword(value, index, 'TABLE');
  if (index < 0) return null;

  index = skipSqlTrivia(value, index);
  const afterIf = consumeSqlKeyword(value, index, 'IF');
  if (afterIf >= 0) {
    const afterNot = consumeSqlKeyword(value, skipSqlTrivia(value, afterIf), 'NOT');
    const afterExists = afterNot < 0 ? -1 : consumeSqlKeyword(value, skipSqlTrivia(value, afterNot), 'EXISTS');
    if (afterExists < 0) return null;
    index = skipSqlTrivia(value, afterExists);
  }

  const tableNameStart = index;
  const tableNameEnd = skipSqlIdentifier(value, index);
  if (tableNameEnd <= tableNameStart) return null;

  index = skipSqlTrivia(value, tableNameEnd);
  if (value[index] !== '(') return null;

  const openingIndex = index;
  let depth = 0;
  let quote: "'" | '"' | '`' | '[' | null = null;

  for (; index < value.length; index += 1) {
    const char = value[index]!;
    if (quote) {
      if (quote === '[') {
        if (char === ']') {
          if (value[index + 1] === ']') index += 1;
          else quote = null;
        }
      } else if (char === quote) {
        if (value[index + 1] === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (char === '-' && value[index + 1] === '-') {
      index = skipSqlTrivia(value, index) - 1;
      continue;
    }
    if (char === '/' && value[index + 1] === '*') {
      index = skipSqlTrivia(value, index) - 1;
      continue;
    }
    if (char === "'" || char === '"' || char === '`' || char === '[') {
      quote = char;
      continue;
    }
    if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
      if (depth === 0) {
        return {
          tableName: value.slice(tableNameStart, tableNameEnd),
          tableNameStart,
          tableNameEnd,
          openingIndex,
          closingIndex: index,
        };
      }
    }
  }

  return null;
}

function getCreateTableDefinitionBody(ddl: string): string | null {
  const bounds = findCreateTableDefinitionBounds(String(ddl || ''));
  return bounds ? ddl.slice(bounds.openingIndex + 1, bounds.closingIndex) : null;
}

function splitColumnDefinitions(body: string): string[] {
  const results: string[] = [];
  let current = '';
  let depth = 0;
  let inLineComment = false;
  let inBlockComment = false;
  let quote: "'" | '"' | '`' | '[' | null = null;

  for (let i = 0; i < body.length; i += 1) {
    const char = body[i]!;

    if (quote) {
      current += char;
      if (quote === '[') {
        if (char === ']') {
          if (i + 1 < body.length && body[i + 1] === ']') {
            current += ']';
            i += 1;
          } else {
            quote = null;
          }
        }
        continue;
      }
      if (char === quote) {
        if (i + 1 < body.length && body[i + 1] === quote) {
          current += body[i + 1]!;
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }

    if (inBlockComment) {
      current += char;
      if (char === '*' && i + 1 < body.length && body[i + 1] === '/') {
        current += body[i + 1]!;
        i += 1;
        inBlockComment = false;
      }
      continue;
    }

    if (inLineComment) {
      current += char;
      if (char === '\n') {
        inLineComment = false;
      }
      continue;
    }

    if (char === '/' && i + 1 < body.length && body[i + 1] === '*') {
      inBlockComment = true;
      current += char;
      continue;
    }

    if (char === '-' && i + 1 < body.length && body[i + 1] === '-') {
      inLineComment = true;
      current += char;
      continue;
    }

    if (char === "'" || char === '"' || char === '`' || char === '[') {
      quote = char;
      current += char;
      continue;
    }

    if (char === '(') {
      depth += 1;
      current += char;
    } else if (char === ')') {
      depth -= 1;
      current += char;
    } else if (char === ',' && depth === 0) {
      results.push(current);
      current = '';
    } else {
      current += char;
    }
  }

  if (current.trim()) {
    results.push(current);
  }

  return results;
}

function readLeadingIdentifier(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const end = skipSqlIdentifier(trimmed, 0);
  if (end <= 0) return null;
  const token = trimmed.slice(0, end);
  return token.trim() || null;
}

function scanDdlBodyLines(body: string): DdlBodyLine[] {
  const lines: DdlBodyLine[] = [];
  let lineStart = 0;
  let owner: string | null = null;
  let commentStart = -1;
  let depth = 0;
  let quote: "'" | '"' | '`' | '[' | null = null;
  let inBlockComment = false;
  let expectDefinition = true;

  const finishLine = (end: number): void => {
    lines.push({ start: lineStart, end, owner, commentStart });
    lineStart = end + 1;
    owner = null;
    commentStart = -1;
  };

  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]!;
    if (char === '\n' && !quote) {
      finishLine(index);
      continue;
    }
    if (quote) {
      if (quote === '[') {
        if (char === ']') {
          if (body[index + 1] === ']') index += 1;
          else quote = null;
        }
      } else if (char === quote) {
        if (body[index + 1] === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (inBlockComment) {
      if (char === '*' && body[index + 1] === '/') {
        inBlockComment = false;
        index += 1;
      }
      continue;
    }
    if (char === '-' && body[index + 1] === '-') {
      commentStart = index;
      const newline = body.indexOf('\n', index);
      index = (newline < 0 ? body.length : newline) - 1;
      continue;
    }
    if (char === '/' && body[index + 1] === '*') {
      inBlockComment = true;
      index += 1;
      continue;
    }
    if (expectDefinition && depth === 0 && !/[\s,]/.test(char)) {
      const tokenEnd = skipSqlIdentifier(body, index);
      owner = body.slice(index, tokenEnd);
      expectDefinition = false;
      index = tokenEnd - 1;
      continue;
    }
    if (char === "'" || char === '"' || char === '`' || char === '[') {
      quote = char;
      continue;
    }
    if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth = Math.max(0, depth - 1);
    } else if (char === ',' && depth === 0) {
      expectDefinition = true;
    }
  }

  finishLine(body.length);
  return lines;
}

function readDdlLineComment(body: string, line: DdlBodyLine): string {
  return body.slice(line.commentStart + 2, line.end).trim().replace(/\s*,\s*$/, '').trim();
}

function extractTopLevelSqlTokens(definition: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let depth = 0;
  let quote: "'" | '"' | '`' | '[' | null = null;
  let inBlockComment = false;

  const flush = (): void => {
    if (current) tokens.push(current.toUpperCase());
    current = '';
  };

  for (let index = 0; index < definition.length; index += 1) {
    const char = definition[index]!;
    if (inBlockComment) {
      if (char === '*' && definition[index + 1] === '/') {
        inBlockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (quote === '[') {
        if (char === ']') {
          if (definition[index + 1] === ']') index += 1;
          else quote = null;
        }
      } else if (char === quote) {
        if (definition[index + 1] === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"' || char === '`' || char === '[') {
      flush();
      quote = char;
      continue;
    }
    if (char === '/' && definition[index + 1] === '*') {
      flush();
      inBlockComment = true;
      index += 1;
      continue;
    }
    if (char === '(') {
      flush();
      depth += 1;
      continue;
    }
    if (char === ')') {
      flush();
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0 && /[A-Za-z0-9_]/.test(char)) {
      current += char;
    } else {
      flush();
    }
  }
  flush();
  return tokens;
}

const COLUMN_CONSTRAINT_STOP_KEYWORDS = new Set([
  'PRIMARY', 'NOT', 'UNIQUE', 'CHECK', 'DEFAULT', 'COLLATE', 'REFERENCES', 'GENERATED', 'CONSTRAINT',
]);

function extractDDLDefaultExpression(definition: string): string | null {
  const value = stripSqlComments(definition);
  let quote: "'" | '"' | '`' | '[' | null = null;
  let depth = 0;
  let defaultExprStart = -1;

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]!;
    if (quote) {
      if (quote === '[') {
        if (char === ']') {
          if (value[index + 1] === ']') index += 1;
          else quote = null;
        }
      } else if (char === quote) {
        if (value[index + 1] === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"' || char === '`' || char === '[') {
      quote = char;
      continue;
    }
    if (char === '(') {
      depth += 1;
      continue;
    }
    if (char === ')') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0) {
      if (defaultExprStart < 0) {
        const afterDefault = consumeSqlKeyword(value, index, 'DEFAULT');
        if (afterDefault >= 0) {
          defaultExprStart = skipSqlTrivia(value, afterDefault);
          index = defaultExprStart - 1;
        }
      } else {
        // Stop at the next top-level column constraint keyword after the default expression begins
        if (index > defaultExprStart && /[A-Za-z]/.test(char) && !/[A-Za-z0-9_]/.test(value[index - 1] ?? '')) {
          let wordEnd = index;
          while (wordEnd < value.length && /[A-Za-z0-9_]/.test(value[wordEnd]!)) wordEnd += 1;
          const word = value.slice(index, wordEnd).toUpperCase();
          if (COLUMN_CONSTRAINT_STOP_KEYWORDS.has(word)) {
            const expr = value.slice(defaultExprStart, index).trim();
            return expr || null;
          }
          index = wordEnd - 1;
        }
      }
    }
  }

  if (defaultExprStart >= 0) {
    const expr = value.slice(defaultExprStart).trim();
    return expr || null;
  }
  return null;
}

function hasSequentialTokens(tokens: readonly string[], first: string, second: string): boolean {
  return tokens.some((token, index) => token === first && tokens[index + 1] === second);
}

const TABLE_CONSTRAINT_RE = /^(?:PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK|CONSTRAINT)\b/i;

// ─── Public API ─────────────────────────────────────────────────────────────

/** Parses the table identifier from a `CREATE TABLE` DDL statement. */
export function parseDDLTableName(ddl: string): string | null {
  const bounds = findCreateTableDefinitionBounds(String(ddl || ''));
  return bounds?.tableName || null;
}

/**
 * Rebinds only the `CREATE TABLE` identifier in a parsed DDL statement.
 * Literals, comments, constraints, and nested expressions remain untouched.
 */
export function rebindCreateTableName(ddl: string, tableName: string): string {
  const value = String(ddl || '');
  const replacement = String(tableName || '').trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(replacement)) {
    throw new Error(`Invalid SQLite physical table name: ${replacement || '(empty)'}`);
  }
  const bounds = findCreateTableDefinitionBounds(value);
  if (!bounds) {
    throw new Error('Unable to parse CREATE TABLE statement; cannot rebind table name.');
  }
  return `${value.slice(0, bounds.tableNameStart)}${formatSqlIdentifier(replacement)}${value.slice(bounds.tableNameEnd)}`;
}

/**
 * Parses the Chinese/display table name from the first line comment of a DDL statement.
 * Expected format: `CREATE TABLE table_name ( -- 中文表名`
 */
export function parseDDLChineseName(ddl: string): string | null {
  if (!ddl) return null;
  const firstLine = ddl.split('\n')[0] ?? '';
  const match = firstLine.match(/--\s*(.+?)\s*$/);
  return match?.[1] ? match[1].trim() : null;
}

/** Parses ordered column names from a `CREATE TABLE` DDL statement (excluding table constraints). */
export function parseDDLColumnNames(ddl: string): string[] {
  if (!ddl) return [];
  const body = getCreateTableDefinitionBody(ddl);
  if (body === null) return [];

  const columns: string[] = [];
  for (const rawDef of splitColumnDefinitions(body)) {
    const withoutComments = stripSqlComments(rawDef).trim();
    if (!withoutComments) continue;
    if (TABLE_CONSTRAINT_RE.test(withoutComments)) continue;
    const colName = readLeadingIdentifier(withoutComments);
    if (colName) {
      columns.push(colName);
    }
  }
  return columns;
}

/** Parses `column_name -> line comment` mappings from a `CREATE TABLE` DDL statement. */
export function parseDDLColumnComments(ddl: string): Map<string, string> {
  const comments = new Map<string, string>();
  if (!ddl) return comments;

  const body = getCreateTableDefinitionBody(ddl);
  if (body === null) return comments;

  for (const line of scanDdlBodyLines(body)) {
    if (!line.owner || line.commentStart < 0) continue;
    const comment = readDdlLineComment(body, line);
    if (comment) {
      comments.set(line.owner, comment);
    }
  }
  return comments;
}

/** Parses full column metadata (types, comments, PK/NOT NULL/DEFAULT flags) from DDL. */
export function parseDDLColumnInfos(ddl: string): DDLColumnInfo[] {
  const columnNames = parseDDLColumnNames(ddl);
  const comments = parseDDLColumnComments(ddl);
  const body = getCreateTableDefinitionBody(ddl);
  const definitions = body === null ? [] : splitColumnDefinitions(body);
  const definitionsByName = new Map<string, string>();

  for (const rawDef of definitions) {
    const withoutComments = stripSqlComments(rawDef).trim();
    if (!withoutComments || TABLE_CONSTRAINT_RE.test(withoutComments)) continue;
    const colName = readLeadingIdentifier(withoutComments);
    if (colName) {
      definitionsByName.set(colName, withoutComments);
    }
  }

  return columnNames.map((sqlName, index) => {
    const rawComment = comments.get(sqlName);
    const comment = typeof rawComment === 'string' && rawComment.trim() ? rawComment.trim() : null;
    const definition = definitionsByName.get(sqlName) ?? '';
    const tokens = extractTopLevelSqlTokens(definition);
    const defaultExpression = extractDDLDefaultExpression(definition);
    const nameTokenOffset = /^["`[]/.test(sqlName) ? 0 : 1;
    const declaredType = tokens[nameTokenOffset] ?? null;

    return {
      index,
      sqlName,
      declaredType:
        declaredType && COLUMN_CONSTRAINT_STOP_KEYWORDS.has(declaredType) ? null : declaredType,
      comment,
      normalizedDefinition: definition.replace(/\s+/g, ' ').trim(),
      isPrimaryKey: hasSequentialTokens(tokens, 'PRIMARY', 'KEY'),
      isNotNull: hasSequentialTokens(tokens, 'NOT', 'NULL'),
      hasDefault: defaultExpression !== null,
      defaultExpression,
    };
  });
}

/** Returns normalized table-level constraints verbatim. */
export function parseDDLTableConstraints(ddl: string): string[] {
  const body = getCreateTableDefinitionBody(ddl);
  if (body === null) return [];
  const constraints: string[] = [];
  for (const rawDef of splitColumnDefinitions(body)) {
    const withoutComments = stripSqlComments(rawDef).trim();
    if (withoutComments && TABLE_CONSTRAINT_RE.test(withoutComments)) {
      constraints.push(withoutComments.replace(/\s+/g, ' ').trim());
    }
  }
  return constraints;
}

/** Returns normalized `CREATE TABLE` options following the closing parenthesis. */
export function parseDDLTableSuffix(ddl: string): string {
  const value = String(ddl || '');
  const bounds = findCreateTableDefinitionBounds(value);
  return bounds
    ? stripSqlComments(value.slice(bounds.closingIndex + 1))
        .replace(/;\s*$/, '')
        .replace(/\s+/g, ' ')
        .trim()
    : '';
}

/** Removes comments and collapses whitespace while preserving SQL literals. */
export function normalizeDDLForSchemaDescriptor(ddl: string): string {
  return stripSqlComments(String(ddl || '')).replace(/\s+/g, ' ').trim();
}

/** Exact matching contract between a DDL column and a sheet display header. */
export function matchesDDLColumnHeader(sqlName: string, comment: string | null, header: string): boolean {
  if (!header) return false;
  return header === sqlName || (sqlName === 'row_id' && header === '行号') || (!!comment && header === comment);
}

/**
 * Builds bidirectional SQL column name <-> Chinese/display name maps from DDL.
 * When `headers` is provided, columns lacking inline DDL comments fall back to
 * their positional header display name (skipping `null`/`undefined` placeholders).
 */
export function buildColumnNameMap(
  ddl: string,
  headers?: readonly (string | number | null | undefined)[],
): ColumnNameMap {
  const comments = parseDDLColumnComments(ddl);
  const sqlToChinese = new Map<string, string>();
  const chineseToSql = new Map<string, string>();

  for (const [colName, comment] of comments) {
    sqlToChinese.set(colName, comment);
    chineseToSql.set(comment, colName);
  }

  if (headers && headers.length > 0) {
    const columnNames = parseDDLColumnNames(ddl);
    const count = Math.min(columnNames.length, headers.length);
    for (let i = 0; i < count; i += 1) {
      const colName = columnNames[i]!;
      const rawHeader = headers[i];
      if (rawHeader === null || rawHeader === undefined) continue;
      const headerText = String(rawHeader).trim();
      if (!headerText) continue;
      if (!sqlToChinese.has(colName)) {
        sqlToChinese.set(colName, headerText);
      }
      if (!chineseToSql.has(headerText)) {
        chineseToSql.set(headerText, colName);
      }
    }
  }

  return { sqlToChinese, chineseToSql };
}

function sanitizeTableIdentifier(name: string): string {
  const cleaned = String(name || '')
    .replace(/[^a-zA-Z0-9_]/g, '_')
    .replace(/^(\d)/, '_$1');
  return cleaned || 'unknown_table';
}

/**
 * Generates an all-TEXT fallback `CREATE TABLE` DDL from sheet headers.
 * Column 0 (`'row_id'` or `null` placeholder) becomes `row_id INTEGER PRIMARY KEY`.
 * Fails loudly on invalid/empty/duplicate/misplaced headers.
 */
export function generateFallbackDDL(
  tableName: string,
  headers: readonly (string | number | null | undefined)[],
  chineseName?: string,
): string {
  const rawHeaders = Array.isArray(headers) ? headers : [];
  const normalizedHeaders = rawHeaders.length > 0 ? rawHeaders : ['row_id'];
  const { mappings, diagnostics } = mapSqlColumnIdentifiers(normalizedHeaders);

  if (diagnostics.length > 0) {
    throw new Error(
      `Invalid fallback DDL headers: ${diagnostics
        .map(d => `col ${d.index + 1} "${d.originalName}" (${d.code})`)
        .join('; ')}`,
    );
  }
  if (!mappings[0]?.isRowId) {
    throw new Error('Fallback DDL requires column 0 to be row_id, and all headers must be unique and non-empty.');
  }

  const lines = mappings.map(mapping => {
    if (mapping.isRowId) {
      return '  row_id INTEGER PRIMARY KEY -- 行号';
    }
    return `  ${mapping.sqlName} TEXT -- ${mapping.displayName.replace(/[\r\n]+/g, ' ')}`;
  });

  const formattedLines = lines.map((line, idx) => {
    if (idx >= lines.length - 1) return line;
    const commentIdx = line.indexOf('--');
    if (commentIdx > 0) {
      return `${line.slice(0, commentIdx).trimEnd()}, ${line.slice(commentIdx)}`;
    }
    return `${line},`;
  });

  const trimmedChinese = typeof chineseName === 'string' ? chineseName.replace(/[\r\n]+/g, ' ').trim() : '';
  const headerComment = trimmedChinese ? ` -- ${trimmedChinese}` : '';
  const safeTable = formatSqlIdentifier(sanitizeTableIdentifier(tableName));

  return `CREATE TABLE ${safeTable} (${headerComment}\n${formattedLines.join('\n')}\n);`;
}

/**
 * Downgrades the leading `row_id INTEGER PRIMARY KEY [AUTOINCREMENT]` constraint
 * to plain `row_id INTEGER` for legacy replay compatibility.
 */
export function downgradeRowIdPrimaryKeyForLegacyReplay(ddl: string): string {
  const value = String(ddl || '');
  const bounds = findCreateTableDefinitionBounds(value);
  if (!bounds) {
    throw new Error('Unable to parse CREATE TABLE statement; cannot downgrade row_id primary key.');
  }
  if (/\bWITHOUT\s+ROWID\b/i.test(parseDDLTableSuffix(value))) {
    throw new Error('Legacy replay does not support WITHOUT ROWID tables.');
  }

  const body = value.slice(bounds.openingIndex + 1, bounds.closingIndex);
  const definitions = splitColumnDefinitions(body);
  if (definitions.length === 0) {
    throw new Error('DDL has no row_id column to downgrade.');
  }

  const first = definitions[0]!;
  const leadingTriviaEnd = skipSqlTrivia(first, 0);
  const leadingTrivia = first.slice(0, leadingTriviaEnd);
  const firstBody = first.slice(leadingTriviaEnd);
  const commentIndex = findSqlLineCommentStart(firstBody);
  const definition = commentIndex < 0 ? firstBody : firstBody.slice(0, commentIndex);
  const comment = commentIndex < 0 ? '' : firstBody.slice(commentIndex);

  const match = definition.match(
    /^(\s*)((?:"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[(?:[^\]]|\]\])*\]|[A-Za-z_][A-Za-z0-9_]*))(\s+INTEGER\b)([\s\S]*)$/i,
  );
  if (!match || decodeSqlIdentifier(match[2]).toLowerCase() !== 'row_id') {
    throw new Error('Legacy replay requires leading row_id INTEGER PRIMARY KEY column.');
  }

  const tail = match[4]!;
  if (!/\bPRIMARY\s+KEY\b/i.test(tail)) {
    throw new Error('Legacy replay DDL is missing a downgradable row_id PRIMARY KEY constraint.');
  }

  const downgradedTail = tail
    .replace(/\s+PRIMARY\s+KEY\b/i, '')
    .replace(/\s+AUTOINCREMENT\b/i, '');
  if (/\b(?:PRIMARY\s+KEY|AUTOINCREMENT)\b/i.test(downgradedTail)) {
    throw new Error('Unable to safely downgrade row_id constraints for legacy replay.');
  }

  definitions[0] = `${leadingTrivia}${match[1]!}${match[2]!}${match[3]!}${downgradedTail}${comment}`;
  const next = `${value.slice(0, bounds.openingIndex + 1)}${definitions.join(',')}${value.slice(bounds.closingIndex)}`;

  const columns = parseDDLColumnInfos(next);
  const firstColumn = columns[0];
  if (
    !firstColumn ||
    decodeSqlIdentifier(firstColumn.sqlName).toLowerCase() !== 'row_id' ||
    firstColumn.declaredType !== 'INTEGER' ||
    firstColumn.isPrimaryKey ||
    parseDDLTableName(next) !== bounds.tableName
  ) {
    throw new Error('Downgraded DDL failed structural verification.');
  }

  return next;
}
