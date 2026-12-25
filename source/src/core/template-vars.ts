/**
 * core/template-vars.ts — Zero-global-state template variable engine.
 *
 * Provides:
 * - `NameMapper`: bidirectional display/Chinese <-> SQLite physical name translator
 * - `TemplateEvalContext`: per-evaluation variable store (random/calc/max/min/dbSql)
 * - `evaluateNumericTags`: `<random>`, `<calc>`, `<max>`, `<min>` + safe arithmetic parser
 * - `evaluateIfBlocks`: recursive `[if ...][else][/if]` and `<if ...><else></if>`
 * - `evaluateCondExpression`: legacy unified `cond` expression engine (safe recursive descent)
 * - `evaluateDbSqlVariables`: read-only `{[sql ...]}` and `{[db.table...]}` evaluator
 *
 * Zero global mutable state, zero `eval`/`new Function`, zero imports outside core.
 */

import {
  NOOP_LOGGER,
  type ISqliteEngine,
  type Logger,
  type SqlCellValue,
} from './contracts';
import {
  canonicalizeDisplayName,
  decodeSqlIdentifier,
  formatSqlIdentifier,
  mapSqlColumnIdentifiers,
  resolvePhysicalTableNames,
  toSqlIdentifierBase,
} from './sheet-identity';
import {
  parseDDLChineseName,
  parseDDLColumnComments,
  parseDDLColumnInfos,
  parseDDLTableName,
} from './sql-ddl';
import {
  normalizeSqlStructure,
  validateReadOnlySql,
} from './sql-normalizer';
import {
  isSheetKey,
  type TableCatalog,
  type TableSheet,
} from './table-model';

// ─── NameMapper ─────────────────────────────────────────────────────────────

export interface TranslateSqlOptions {
  /**
   * Physical/display table names the SQL fragment is known to operate on
   * (e.g. an ORM chain's table). Used to disambiguate unqualified column
   * display names without guessing across unrelated tables.
   */
  readonly tableHints?: readonly string[];
}

interface DeclaredColumnIdentity {
  readonly physical: string;
  readonly display: string | null;
}

/**
 * Resolves a declared `columnAliases` source column (current physical name or
 * current display name) to exactly one physical column identity. Returns null
 * when the source matches nothing or matches multiple distinct columns.
 */
function resolveDeclaredColumnTarget(
  sourceColumn: string,
  identities: readonly DeclaredColumnIdentity[],
): string | null {
  const source = decodeSqlIdentifier(sourceColumn.trim());
  if (!source) return null;
  const unique = (candidates: readonly DeclaredColumnIdentity[]): string | null => {
    const physicals = new Set(candidates.map(c => c.physical));
    return physicals.size === 1 ? [...physicals][0]! : null;
  };
  const byPhysical = identities.filter(c => c.physical === source);
  if (byPhysical.length > 0) return unique(byPhysical);
  const byDisplay = identities.filter(c => c.display !== null && c.display === source);
  if (byDisplay.length > 0) return unique(byDisplay);
  const lower = source.toLowerCase();
  const byPhysicalInsensitive = identities.filter(c => c.physical.toLowerCase() === lower);
  if (byPhysicalInsensitive.length > 0) return unique(byPhysicalInsensitive);
  const canonical = canonicalizeDisplayName(source);
  if (!canonical) return null;
  const byCanonical = identities.filter(c =>
    (c.display !== null && canonicalizeDisplayName(c.display) === canonical) ||
    canonicalizeDisplayName(c.physical) === canonical,
  );
  return byCanonical.length > 0 ? unique(byCanonical) : null;
}

/** Collects every known alias for a sheet's physical table (declared tableAliases, sheet key, uid, authored DDL name, DDL display comment). */
function collectSheetTableAliases(sheetKey: string, sheet: TableSheet, ddl?: string): string[] {
  const aliases: string[] = [sheetKey, sheet.uid];
  if (ddl) {
    const ddlName = parseDDLTableName(ddl);
    if (ddlName) aliases.push(decodeSqlIdentifier(ddlName));
    const ddlDisplay = parseDDLChineseName(ddl);
    if (ddlDisplay) aliases.push(ddlDisplay);
  }
  for (const alias of sheet.sourceData.tableAliases ?? []) {
    if (typeof alias === 'string') aliases.push(alias);
  }
  return aliases;
}

interface SqlToken {
  readonly kind: 'word' | 'quoted' | 'string' | 'comment' | 'other';
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

function isSqlWordStartChar(ch: string): boolean {
  return /[A-Za-z_]/.test(ch) || ch.charCodeAt(0) >= 0x80;
}

function isSqlWordPartChar(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch) || ch.charCodeAt(0) >= 0x80;
}

function isSingleSqlWordToken(text: string): boolean {
  if (!text) return false;
  const chars = [...text];
  return chars.every((ch, index) => (index === 0 ? isSqlWordStartChar(ch) : isSqlWordPartChar(ch)));
}

/** Lossless SQL tokenizer: concatenating token texts reproduces the input exactly. */
function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    const start = i;
    if (ch === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i + 2);
      i = nl < 0 ? sql.length : nl;
      tokens.push({ kind: 'comment', text: sql.slice(start, i), start, end: i });
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      const close = sql.indexOf('*/', i + 2);
      i = close < 0 ? sql.length : close + 2;
      tokens.push({ kind: 'comment', text: sql.slice(start, i), start, end: i });
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      tokens.push({ kind: 'string', text: sql.slice(start, i), start, end: i });
      continue;
    }
    if (ch === '"' || ch === '`' || ch === '[') {
      const close = ch === '[' ? ']' : ch;
      i += 1;
      while (i < sql.length) {
        if (sql[i] === close) {
          if (sql[i + 1] === close) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      tokens.push({ kind: 'quoted', text: sql.slice(start, i), start, end: i });
      continue;
    }
    if (isSqlWordStartChar(ch)) {
      i += 1;
      while (i < sql.length && isSqlWordPartChar(sql[i]!)) i += 1;
      tokens.push({ kind: 'word', text: sql.slice(start, i), start, end: i });
      continue;
    }
    if (/\s/.test(ch)) {
      while (i < sql.length && /\s/.test(sql[i]!)) i += 1;
      tokens.push({ kind: 'other', text: sql.slice(start, i), start, end: i });
      continue;
    }
    i += 1;
    tokens.push({ kind: 'other', text: ch, start, end: i });
  }
  return tokens;
}

/**
 * Bidirectional mapper between display/Chinese table & column names and
 * SQLite physical identifiers. Completely instance-scoped (no singletons).
 */
export class NameMapper {
  private readonly tableNameMap = new Map<string, string>();
  private readonly columnNameMap = new Map<string, string>();
  private readonly reverseTableMap = new Map<string, string>();
  private readonly reverseColumnMap = new Map<string, string>();
  /** Aliases that pointed at two different physical names; permanently fail-closed (never translated). */
  private readonly ambiguousTableAliases = new Set<string>();
  private readonly ambiguousColumnAliases = new Set<string>();

  get tableCount(): number {
    return this.reverseTableMap.size;
  }

  private addTableAlias(alias: string, physical: string): void {
    const key = (alias ?? '').trim();
    if (!key || key === physical) return;
    if (this.ambiguousTableAliases.has(key)) return;
    const existing = this.tableNameMap.get(key);
    if (existing && existing !== physical) {
      this.tableNameMap.delete(key);
      this.ambiguousTableAliases.add(key);
      return;
    }
    this.tableNameMap.set(key, physical);
  }

  private addColumnAlias(table: string, physical: string, aliasRaw: string): void {
    const alias = (aliasRaw ?? '').trim();
    if (!alias || alias === physical) return;
    const key = `${table}.${alias}`;
    if (this.ambiguousColumnAliases.has(key)) return;
    const existing = this.columnNameMap.get(key);
    if (existing && existing !== physical) {
      this.columnNameMap.delete(key);
      this.ambiguousColumnAliases.add(key);
      return;
    }
    this.columnNameMap.set(key, physical);
  }

  registerTable(physicalTableName: string, displayTableName?: string, aliases?: readonly string[]): void {
    const physical = physicalTableName.trim();
    if (!physical) return;
    const display = displayTableName?.trim();
    if (display && display !== physical) {
      this.addTableAlias(display, physical);
      this.reverseTableMap.set(physical, display);
    } else if (!this.reverseTableMap.has(physical)) {
      this.reverseTableMap.set(physical, display || physical);
    }
    for (const alias of aliases ?? []) {
      this.addTableAlias(alias, physical);
    }
  }

  /** Registers an additional alias (declared `tableAliases`, sheet key, authored DDL name, ...) for a physical table. */
  registerTableAlias(physicalTableName: string, alias: string): void {
    const physical = physicalTableName.trim();
    if (physical) this.addTableAlias(alias, physical);
  }

  registerColumn(
    physicalTableName: string,
    physicalColumnName: string,
    displayColumnName?: string,
    aliases?: readonly string[],
  ): void {
    const table = physicalTableName.trim();
    const physical = physicalColumnName.trim();
    if (!table || !physical) return;
    const display = displayColumnName?.trim();
    if (display && display !== physical && physical !== 'row_id') {
      this.addColumnAlias(table, physical, display);
      this.reverseColumnMap.set(`${table}.${physical}`, display);
    } else if (!this.reverseColumnMap.has(`${table}.${physical}`)) {
      this.reverseColumnMap.set(`${table}.${physical}`, display || physical);
    }
    for (const alias of aliases ?? []) {
      this.registerColumnAlias(table, physical, alias);
    }
  }

  /** Registers an additional alias (declared `columnAliases`, pinyin slug, ...) for a physical column. */
  registerColumnAlias(physicalTableName: string, physicalColumnName: string, alias: string): void {
    const table = physicalTableName.trim();
    const physical = physicalColumnName.trim();
    if (!table || !physical || physical === 'row_id') return;
    this.addColumnAlias(table, physical, alias);
  }

  /** Builds a `NameMapper` from `physicalTableName -> DDL` entries. */
  static fromDDLs(ddlMap: ReadonlyMap<string, string>): NameMapper {
    const mapper = new NameMapper();
    for (const [physicalTableName, ddl] of ddlMap) {
      const table = String(physicalTableName || '').trim();
      if (!table || !ddl) continue;

      const chineseTable = parseDDLChineseName(ddl);
      mapper.registerTable(table, chineseTable ?? undefined);
      const authoredTableName = parseDDLTableName(ddl);
      if (authoredTableName) {
        mapper.registerTableAlias(table, decodeSqlIdentifier(authoredTableName));
      }

      const comments = parseDDLColumnComments(ddl);
      for (const [colName, comment] of comments) {
        const cleanCol = decodeSqlIdentifier(colName);
        if (comment && cleanCol !== 'row_id') {
          mapper.registerColumn(table, cleanCol, comment);
          // Deterministic pinyin slug of the display name (fallback-DDL slug)
          // also resolves to the authored physical column.
          const slug = toSqlIdentifierBase(comment);
          if (slug && slug !== cleanCol) {
            mapper.registerColumnAlias(table, cleanCol, slug);
          }
        }
      }

      for (const col of parseDDLColumnInfos(ddl)) {
        const cleanCol = decodeSqlIdentifier(col.sqlName);
        mapper.registerColumn(table, cleanCol);
      }
    }
    return mapper;
  }

  /** Builds a `NameMapper` directly from a canonical `TableCatalog`. */
  static fromCatalog(catalog: TableCatalog): NameMapper {
    const mapper = new NameMapper();
    const resolved = resolvePhysicalTableNames(catalog);

    for (const key of Object.keys(catalog)) {
      if (!isSheetKey(key)) continue;
      const raw = catalog[key];
      if (!raw || typeof raw !== 'object' || !('content' in raw)) continue;
      const sheet = raw as TableSheet;
      const physicalTable = resolved.get(key);
      if (!physicalTable) continue;

      const ddl = sheet.sourceData.ddl?.trim() || '';
      // Declared table aliases plus sheet key / uid / authored DDL name and
      // DDL display comment all resolve to the physical table (conflict-safe:
      // an alias claimed by two tables is dropped and never translated).
      mapper.registerTable(
        physicalTable,
        sheet.name,
        collectSheetTableAliases(key, sheet, ddl || undefined),
      );

      if (ddl) {
        const normalizedDdl = normalizeSqlStructure(ddl);
        const comments = parseDDLColumnComments(normalizedDdl);
        for (const [colName, comment] of comments) {
          const cleanCol = decodeSqlIdentifier(colName);
          if (comment && cleanCol !== 'row_id') {
            mapper.registerColumn(physicalTable, cleanCol, comment);
          }
        }
        const columnInfos = parseDDLColumnInfos(normalizedDdl);
        for (const col of columnInfos) {
          mapper.registerColumn(physicalTable, decodeSqlIdentifier(col.sqlName));
        }

        const identities: DeclaredColumnIdentity[] = columnInfos.map(col => ({
          physical: decodeSqlIdentifier(col.sqlName),
          display: col.comment,
        }));

        // Pinyin fallback slugs: the deterministic slug of each full header
        // row (one batch computation, collision suffixes included) resolves
        // to the physical column whose display/physical name matches the header.
        const headers = sheet.content[0];
        if (Array.isArray(headers) && headers.length > 0) {
          const { mappings } = mapSqlColumnIdentifiers(headers);
          for (const mapping of mappings) {
            if (mapping.isRowId) continue;
            const candidates = identities.filter(identity =>
              (identity.display !== null && identity.display !== '' &&
                canonicalizeDisplayName(identity.display) === mapping.canonicalName) ||
              canonicalizeDisplayName(identity.physical) === mapping.canonicalName,
            );
            const physicals = new Set(candidates.map(c => c.physical));
            if (physicals.size === 1) {
              mapper.registerColumnAlias(physicalTable, [...physicals][0]!, mapping.sqlName);
            }
          }
        }

        // Declared historical column aliases: { currentHeaderOrSql: [oldNames] }.
        const declaredAliases = sheet.sourceData.columnAliases;
        if (declaredAliases) {
          for (const [sourceColumn, historicalAliases] of Object.entries(declaredAliases)) {
            const target = resolveDeclaredColumnTarget(sourceColumn, identities);
            if (!target) continue;
            for (const alias of historicalAliases) {
              if (typeof alias === 'string') {
                mapper.registerColumnAlias(physicalTable, target, alias);
              }
            }
          }
        }
      } else {
        const headers = sheet.content[0];
        if (Array.isArray(headers) && headers.length > 0) {
          const { mappings } = mapSqlColumnIdentifiers(headers);
          for (const mapping of mappings) {
            mapper.registerColumn(
              physicalTable,
              mapping.sqlName,
              mapping.isRowId ? undefined : mapping.displayName,
            );
          }
          const identities: DeclaredColumnIdentity[] = mappings
            .filter(mapping => !mapping.isRowId)
            .map(mapping => ({ physical: mapping.sqlName, display: mapping.displayName }));
          const declaredAliases = sheet.sourceData.columnAliases;
          if (declaredAliases) {
            for (const [sourceColumn, historicalAliases] of Object.entries(declaredAliases)) {
              const target = resolveDeclaredColumnTarget(sourceColumn, identities);
              if (!target) continue;
              for (const alias of historicalAliases) {
                if (typeof alias === 'string') {
                  mapper.registerColumnAlias(physicalTable, target, alias);
                }
              }
            }
          }
        }
      }
    }

    return mapper;
  }

  resolveTableName(name: string): string {
    if (!name) return name;
    const trimmed = decodeSqlIdentifier(name.trim());
    if (this.ambiguousTableAliases.has(trimmed)) return trimmed;
    const mapped = this.tableNameMap.get(trimmed);
    if (mapped) return mapped;
    if (this.reverseTableMap.has(trimmed)) return trimmed;
    const insensitive = this.lookupTablePhysical(trimmed);
    if (insensitive) return insensitive;
    return trimmed;
  }

  resolveColumnName(tableName: string, columnName: string): string {
    if (!columnName) return columnName;
    const table = this.resolveTableName(tableName);
    const trimmed = decodeSqlIdentifier(columnName.trim());
    if (this.ambiguousColumnAliases.has(`${table}.${trimmed}`)) return trimmed;
    const mapped = this.columnNameMap.get(`${table}.${trimmed}`);
    if (mapped) return mapped;
    if (this.reverseColumnMap.has(`${table}.${trimmed}`)) return trimmed;
    const insensitive = this.lookupColumnPhysical(table, trimmed);
    if (insensitive) return insensitive;
    return trimmed;
  }

  hasColumnName(tableName: string, columnName: string): boolean {
    if (!tableName || !columnName) return false;
    const table = this.resolveTableName(tableName);
    const trimmed = decodeSqlIdentifier(columnName.trim());
    return (
      this.columnNameMap.has(`${table}.${trimmed}`) ||
      this.reverseColumnMap.has(`${table}.${trimmed}`) ||
      trimmed === 'row_id' ||
      this.lookupColumnPhysical(table, trimmed) !== null
    );
  }

  /** Exact (then ASCII case-insensitive) table-alias → physical lookup; ambiguous aliases yield null. */
  private lookupTablePhysical(alias: string): string | null {
    if (!alias || this.ambiguousTableAliases.has(alias)) return null;
    const exact = this.tableNameMap.get(alias);
    if (exact) return exact;
    if (this.reverseTableMap.has(alias)) return alias;
    const lower = alias.toLowerCase();
    const found = new Set<string>();
    for (const [key, physical] of this.tableNameMap) {
      if (key.toLowerCase() === lower) found.add(physical);
    }
    for (const physical of this.reverseTableMap.keys()) {
      if (physical.toLowerCase() === lower) found.add(physical);
    }
    // An ambiguous alias differing only in case poisons the insensitive match too.
    for (const ambiguous of this.ambiguousTableAliases) {
      if (ambiguous.toLowerCase() === lower) return null;
    }
    return found.size === 1 ? [...found][0]! : null;
  }

  /** Exact (then ASCII case-insensitive) column-alias → physical lookup within one table; ambiguous yields null. */
  private lookupColumnPhysical(table: string, alias: string): string | null {
    if (!alias) return null;
    const key = `${table}.${alias}`;
    if (this.ambiguousColumnAliases.has(key)) return null;
    const exact = this.columnNameMap.get(key);
    if (exact) return exact;
    const lower = alias.toLowerCase();
    const found = new Set<string>();
    for (const [entryKey, physical] of this.columnNameMap) {
      const dotIdx = entryKey.indexOf('.');
      if (dotIdx < 0) continue;
      if (entryKey.slice(0, dotIdx) === table && entryKey.slice(dotIdx + 1).toLowerCase() === lower) {
        found.add(physical);
      }
    }
    for (const ambiguous of this.ambiguousColumnAliases) {
      const dotIdx = ambiguous.indexOf('.');
      if (dotIdx >= 0 && ambiguous.slice(0, dotIdx) === table &&
        ambiguous.slice(dotIdx + 1).toLowerCase() === lower) {
        return null;
      }
    }
    return found.size === 1 ? [...found][0]! : null;
  }

  /** Distinct physical columns any table unambiguously maps `alias` to (exact match, else case-insensitive). */
  private columnPhysicalsForAlias(alias: string): Set<string> {
    const found = new Set<string>();
    for (const [entryKey, physical] of this.columnNameMap) {
      const dotIdx = entryKey.indexOf('.');
      if (dotIdx >= 0 && entryKey.slice(dotIdx + 1) === alias) found.add(physical);
    }
    if (found.size === 0 && /[A-Za-z]/.test(alias)) {
      const lower = alias.toLowerCase();
      for (const [entryKey, physical] of this.columnNameMap) {
        const dotIdx = entryKey.indexOf('.');
        if (dotIdx >= 0 && entryKey.slice(dotIdx + 1).toLowerCase() === lower) found.add(physical);
      }
    }
    return found;
  }

  /**
   * Resolves an unqualified column alias. Referenced-table candidates win; a
   * name owned by multiple referenced tables (with different physicals) is
   * ambiguous and resolves to null (fail-closed — left for SQLite to reject)
   * instead of silently picking one table's column.
   */
  private resolveUnqualifiedColumn(alias: string, referencedTables: ReadonlySet<string>): string | null {
    if (referencedTables.size > 0) {
      const found = new Set<string>();
      for (const table of referencedTables) {
        const physical = this.lookupColumnPhysical(table, alias);
        if (physical) found.add(physical);
      }
      if (found.size === 1) return [...found][0]!;
      if (found.size > 1) return null;
    }
    const globals = this.columnPhysicalsForAlias(alias);
    return globals.size === 1 ? [...globals][0]! : null;
  }

  getChineseTableName(englishName: string): string {
    return this.reverseTableMap.get(englishName) ?? englishName;
  }

  getChineseColumnName(tableName: string, englishName: string): string {
    return this.reverseColumnMap.get(`${tableName}.${englishName}`) ?? englishName;
  }

  getAllTableNames(): string[] {
    return [...this.reverseTableMap.keys()];
  }

  /**
   * Translates display/Chinese table and column names in SQL token-by-token.
   * String literals and comments are never touched. Identifier tokens are
   * matched whole (never by substring), `AS` aliases and implicit SELECT
   * output aliases are protected, qualified `table.column` references resolve
   * through their qualifier's table, and an unqualified column name owned by
   * multiple referenced tables with different physical columns is left
   * untouched (fail-closed) rather than silently rewritten to the wrong one.
   */
  translateSql(sql: string, options: TranslateSqlOptions = {}): string {
    if (!sql) return sql;
    const tokens = tokenizeSql(sql);

    // Significant tokens: everything except whitespace-only runs and comments.
    const sig: number[] = [];
    tokens.forEach((token, idx) => {
      if (token.kind === 'comment') return;
      if (token.kind === 'other' && /^\s*$/.test(token.text)) return;
      sig.push(idx);
    });
    const sigToken = (pos: number): SqlToken | undefined =>
      (pos >= 0 && pos < sig.length ? tokens[sig[pos]!] : undefined);
    const sigText = (pos: number): string => sigToken(pos)?.text ?? '';
    const sigUpper = (pos: number): string => sigText(pos).toUpperCase();
    const decodedAt = (pos: number): string => {
      const token = sigToken(pos);
      if (!token) return '';
      return token.kind === 'quoted' ? decodeSqlIdentifier(token.text) : token.text;
    };
    // Paren depth of the context containing each significant token.
    const depthAt: number[] = new Array<number>(sig.length).fill(0);
    {
      let depth = 0;
      for (let pos = 0; pos < sig.length; pos += 1) {
        if (sigText(pos) === ')') {
          depth = Math.max(0, depth - 1);
          depthAt[pos] = depth;
        } else {
          depthAt[pos] = depth;
          if (sigText(pos) === '(') depth += 1;
        }
      }
    }

    const GUARD_KEYWORDS = new Set([
      'SELECT', 'FROM', 'WHERE', 'GROUP', 'HAVING', 'ORDER', 'LIMIT', 'OFFSET', 'JOIN',
      'LEFT', 'RIGHT', 'INNER', 'OUTER', 'FULL', 'CROSS', 'ON', 'USING', 'UNION', 'EXCEPT',
      'INTERSECT', 'AS', 'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'LIKE', 'GLOB', 'MATCH',
      'REGEXP', 'BETWEEN', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'ASC', 'DESC', 'DISTINCT',
      'ALL', 'BY', 'SET', 'VALUES', 'INTO', 'UPDATE', 'DELETE', 'INSERT', 'REPLACE', 'WITH',
      'RECURSIVE', 'OVER', 'PARTITION', 'WINDOW', 'FILTER', 'RETURNING', 'COLLATE', 'ESCAPE',
      'INDEXED', 'FIRST', 'LAST', 'NULLS', 'TRUE', 'FALSE', 'CAST', 'CURRENT_DATE',
      'CURRENT_TIME', 'CURRENT_TIMESTAMP', 'BEGIN', 'COMMIT', 'ROLLBACK', 'CREATE', 'TABLE',
      'DROP', 'ALTER', 'PRAGMA', 'EXPLAIN', 'PLAN', 'QUERY',
    ]);
    const TABLE_ALIAS_STOP = new Set([
      'WHERE', 'GROUP', 'HAVING', 'ORDER', 'LIMIT', 'OFFSET', 'JOIN', 'LEFT', 'RIGHT', 'FULL',
      'INNER', 'OUTER', 'CROSS', 'NATURAL', 'ON', 'USING', 'UNION', 'EXCEPT', 'INTERSECT',
      'WINDOW', 'RETURNING', 'SET', 'VALUES', 'INDEXED', 'NOT',
    ]);

    const referencedTables = new Set<string>();
    const tablePositionTokens = new Set<number>();
    const protectedTokens = new Set<number>();
    // Implicit-alias protection is heuristic (a trailing projection word may
    // instead be a multi-word display name); phrase matching may override it,
    // but single-token translation always respects it.
    const implicitAliasTokens = new Set<number>();
    const qualifierToTable = new Map<string, string>();

    const protectTableAliasAfter = (tablePos: number, physical: string | null): void => {
      let aliasPos = tablePos + 1;
      if (sigUpper(aliasPos) === 'AS') aliasPos += 1;
      const aliasToken = sigToken(aliasPos);
      if (!aliasToken) return;
      if (aliasToken.kind !== 'word' && aliasToken.kind !== 'quoted') return;
      if (depthAt[aliasPos] !== depthAt[tablePos]) return;
      if (aliasToken.kind === 'word' && TABLE_ALIAS_STOP.has(aliasToken.text.toUpperCase())) return;
      protectedTokens.add(aliasPos);
      if (physical) qualifierToTable.set(decodedAt(aliasPos), physical);
    };

    const registerTableRefAt = (pos: number): string | null => {
      const token = sigToken(pos);
      if (!token || token.text === '(') return null;
      if (token.kind !== 'word' && token.kind !== 'quoted') return null;
      tablePositionTokens.add(pos);
      const physical = this.lookupTablePhysical(decodedAt(pos));
      if (physical) referencedTables.add(physical);
      protectTableAliasAfter(pos, physical);
      return physical;
    };

    // Table references after FROM / JOIN / INTO / UPDATE, plus subquery
    // aliases after a parenthesized FROM/JOIN target.
    for (let pos = 0; pos < sig.length; pos += 1) {
      const token = sigToken(pos)!;
      // Qualified prefixes anywhere also reference their table.
      if ((token.kind === 'word' || token.kind === 'quoted') && sigText(pos + 1) === '.') {
        const physical = this.lookupTablePhysical(decodedAt(pos));
        if (physical) referencedTables.add(physical);
      }
      if (token.kind !== 'word') continue;
      const upper = token.text.toUpperCase();
      if (upper !== 'FROM' && upper !== 'JOIN' && upper !== 'INTO' && upper !== 'UPDATE') continue;
      let targetPos = pos + 1;
      if (upper === 'UPDATE' && sigUpper(targetPos) === 'OR') targetPos += 2;
      const target = sigToken(targetPos);
      if (!target) continue;
      if (target.text === '(') {
        // Derived table: protect the implicit alias after the matching `)`.
        let depth = 0;
        let closePos = -1;
        for (let q = targetPos; q < sig.length; q += 1) {
          if (sigText(q) === '(') depth += 1;
          else if (sigText(q) === ')') {
            depth -= 1;
            if (depth === 0) {
              closePos = q;
              break;
            }
          }
        }
        if (closePos >= 0) {
          const aliasPos = sigUpper(closePos + 1) === 'AS' ? closePos + 2 : closePos + 1;
          const aliasToken = sigToken(aliasPos);
          if (aliasToken && (aliasToken.kind === 'word' || aliasToken.kind === 'quoted') &&
            depthAt[aliasPos] === depthAt[targetPos] &&
            !(aliasToken.kind === 'word' && TABLE_ALIAS_STOP.has(aliasToken.text.toUpperCase()))) {
            protectedTokens.add(aliasPos);
          }
        }
        continue;
      }
      registerTableRefAt(targetPos);
    }

    // FROM-list comma continuations (`FROM a, b`) reference further tables.
    const CLAUSE_TERMINATORS = new Set([
      'WHERE', 'GROUP', 'HAVING', 'ORDER', 'LIMIT', 'OFFSET', 'WINDOW', 'RETURNING',
      'UNION', 'EXCEPT', 'INTERSECT',
    ]);
    for (let pos = 0; pos < sig.length; pos += 1) {
      if (sigText(pos) !== ',') continue;
      const depth = depthAt[pos]!;
      let inFromList = false;
      for (let p = pos - 1; p >= 0; p -= 1) {
        if (depthAt[p]! < depth) break;
        if (sigText(p) === ';') break;
        if (depthAt[p] !== depth) continue;
        const token = sigToken(p)!;
        if (token.kind !== 'word') continue;
        const upper = token.text.toUpperCase();
        if (upper === 'FROM') {
          inFromList = true;
          break;
        }
        if (CLAUSE_TERMINATORS.has(upper)) break;
      }
      if (inFromList) registerTableRefAt(pos + 1);
    }

    for (const hint of options.tableHints ?? []) {
      const physical = this.lookupTablePhysical(decodeSqlIdentifier(String(hint ?? '').trim()));
      if (physical) referencedTables.add(physical);
    }

    // `AS <alias>` is always a definition, never a column/table reference.
    for (let pos = 0; pos < sig.length; pos += 1) {
      const token = sigToken(pos)!;
      if (token.kind !== 'word' || token.text.toUpperCase() !== 'AS') continue;
      const aliasToken = sigToken(pos + 1);
      if (aliasToken && (aliasToken.kind === 'word' || aliasToken.kind === 'quoted')) {
        protectedTokens.add(pos + 1);
      }
    }

    // CTE definition names (`WITH x AS (...)`, `..., y AS (...)`): the name
    // token before `AS (` at clause level is a definition, not a reference.
    for (let pos = 0; pos < sig.length; pos += 1) {
      const token = sigToken(pos)!;
      if (token.kind !== 'word' && token.kind !== 'quoted') continue;
      if (sigUpper(pos + 1) !== 'AS' || sigText(pos + 2) !== '(') continue;
      protectedTokens.add(pos);
    }

    // Implicit SELECT output aliases: within each projection, a trailing
    // word/quoted token after a complete operand expression names the output
    // column and must never be rewritten to a physical column.
    const SELECT_TERMINATORS = new Set([
      'FROM', 'WHERE', 'GROUP', 'HAVING', 'ORDER', 'LIMIT', 'OFFSET', 'WINDOW',
      'UNION', 'EXCEPT', 'INTERSECT', 'RETURNING',
    ]);
    const OPERAND_PREFIX_KEYWORDS = new Set([
      'AND', 'OR', 'IN', 'IS', 'LIKE', 'GLOB', 'MATCH', 'REGEXP', 'BETWEEN', 'ESCAPE',
      'COLLATE', 'NOT', 'THEN', 'ELSE', 'WHEN',
    ]);
    const ALIAS_STOPWORDS = new Set(['END', 'ASC', 'DESC', 'NULLS', 'FIRST', 'LAST', 'COLLATE']);
    for (let pos = 0; pos < sig.length; pos += 1) {
      const token = sigToken(pos)!;
      if (token.kind !== 'word' || token.text.toUpperCase() !== 'SELECT') continue;
      const baseDepth = depthAt[pos]!;
      let segStart = pos + 1;
      if (sigUpper(segStart) === 'DISTINCT' || sigUpper(segStart) === 'ALL') segStart += 1;
      const segments: Array<{ start: number; end: number }> = [];
      let scan = segStart;
      for (; scan < sig.length; scan += 1) {
        const depth = depthAt[scan]!;
        if (depth < baseDepth) break;
        if (depth !== baseDepth) continue;
        if (sigText(scan) === ',') {
          segments.push({ start: segStart, end: scan });
          segStart = scan + 1;
          continue;
        }
        if (sigText(scan) === ';') break;
        const scanToken = sigToken(scan)!;
        if (scanToken.kind === 'word' && SELECT_TERMINATORS.has(scanToken.text.toUpperCase())) break;
      }
      segments.push({ start: segStart, end: scan });
      for (const segment of segments) {
        if (segment.end - segment.start < 2) continue;
        let hasAs = false;
        for (let i = segment.start; i < segment.end; i += 1) {
          if (depthAt[i] === baseDepth && sigToken(i)!.kind === 'word' && sigUpper(i) === 'AS') {
            hasAs = true;
            break;
          }
        }
        if (hasAs) continue;
        const lastPos = segment.end - 1;
        const lastToken = sigToken(lastPos)!;
        if (lastToken.kind !== 'word' && lastToken.kind !== 'quoted') continue;
        if (lastToken.kind === 'word' && ALIAS_STOPWORDS.has(lastToken.text.toUpperCase())) continue;
        const prevToken = sigToken(lastPos - 1)!;
        if (prevToken.text === '.') continue;
        if (prevToken.kind === 'word' && OPERAND_PREFIX_KEYWORDS.has(prevToken.text.toUpperCase())) continue;
        if (prevToken.kind === 'other' &&
          (prevToken.text === '(' || '+-*/%=<>|&~!?:'.includes(prevToken.text))) {
          continue;
        }
        implicitAliasTokens.add(lastPos);
      }
    }

    // Multi-word display names (whitespace-separated word tokens) match as a
    // phrase, longest first — the token-aware equivalent of legacy
    // longest-name-first substring replacement.
    const phraseWordsOf = (display: string): string[] | null => {
      const words = display.trim().split(/\s+/).filter(Boolean);
      if (words.length < 2) return null;
      return words.every(isSingleSqlWordToken) ? words : null;
    };
    const tablePhrases: Array<{ display: string; words: string[] }> = [];
    for (const display of this.tableNameMap.keys()) {
      const words = phraseWordsOf(display);
      if (words) tablePhrases.push({ display: words.join(' '), words });
    }
    tablePhrases.sort((a, b) => b.words.length - a.words.length || b.display.length - a.display.length);
    const columnPhraseDisplays = new Set<string>();
    for (const entryKey of this.columnNameMap.keys()) {
      const dotIdx = entryKey.indexOf('.');
      if (dotIdx >= 0) columnPhraseDisplays.add(entryKey.slice(dotIdx + 1));
    }
    const columnPhrases: Array<{ display: string; words: string[] }> = [];
    for (const display of columnPhraseDisplays) {
      const words = phraseWordsOf(display);
      if (words) columnPhrases.push({ display: words.join(' '), words });
    }
    columnPhrases.sort((a, b) => b.words.length - a.words.length || b.display.length - a.display.length);

    const phraseMatchesAt = (pos: number, words: readonly string[]): boolean => {
      if (pos + words.length > sig.length) return false;
      for (let i = 0; i < words.length; i += 1) {
        const token = sigToken(pos + i)!;
        if (token.kind !== 'word' || token.text !== words[i]) return false;
        if (protectedTokens.has(pos + i)) return false;
        if (i > 0) {
          const prev = sigToken(pos + i - 1)!;
          if (!/^\s+$/.test(sql.slice(prev.end, token.start))) return false;
        }
      }
      return true;
    };

    const replacements = new Map<number, string>();
    const consumed = new Set<number>();
    const formatReplacement = (token: SqlToken, physical: string): string => {
      if (token.kind === 'quoted') {
        const quote = token.text[0]!;
        if (quote === '[') return `[${physical.replace(/]/g, ']]')}]`;
        return `${quote}${physical.split(quote).join(quote + quote)}${quote}`;
      }
      return formatSqlIdentifier(physical);
    };
    const applyPhrase = (pos: number, wordCount: number, physical: string): void => {
      const first = sigToken(pos)!;
      replacements.set(sig[pos]!, formatReplacement(first, physical));
      for (let i = 0; i < wordCount; i += 1) {
        consumed.add(pos + i);
        if (i > 0) replacements.set(sig[pos + i]!, '');
      }
      // Blank the whitespace separators between phrase tokens so no stray
      // double spaces remain where the phrase used to be.
      const firstTokenIdx = sig[pos]!;
      const lastTokenIdx = sig[pos + wordCount - 1]!;
      for (let idx = firstTokenIdx + 1; idx < lastTokenIdx; idx += 1) {
        if (tokens[idx]!.kind === 'other') replacements.set(idx, '');
      }
    };

    for (let pos = 0; pos < sig.length; pos += 1) {
      if (consumed.has(pos)) continue;
      const token = sigToken(pos)!;
      if (token.kind !== 'word' && token.kind !== 'quoted') continue;
      if (protectedTokens.has(pos)) continue;
      if (implicitAliasTokens.has(pos)) continue;
      const prevText = sigText(pos - 1);
      const nextText = sigText(pos + 1);

      // Multi-word phrase names in unqualified position.
      if (token.kind === 'word' && prevText !== '.' && nextText !== '.') {
        let applied = false;
        if (tablePositionTokens.has(pos)) {
          for (const phrase of tablePhrases) {
            if (!phraseMatchesAt(pos, phrase.words)) continue;
            const physical = this.lookupTablePhysical(phrase.display);
            if (physical) {
              applyPhrase(pos, phrase.words.length, physical);
              applied = true;
            }
            break;
          }
        } else {
          for (const phrase of columnPhrases) {
            if (!phraseMatchesAt(pos, phrase.words)) continue;
            const physical = this.resolveUnqualifiedColumn(phrase.display, referencedTables);
            if (physical) {
              applyPhrase(pos, phrase.words.length, physical);
              applied = true;
            }
            break;
          }
          if (!applied) {
            for (const phrase of tablePhrases) {
              if (!phraseMatchesAt(pos, phrase.words)) continue;
              const physical = this.lookupTablePhysical(phrase.display);
              if (physical) {
                applyPhrase(pos, phrase.words.length, physical);
                applied = true;
              }
              break;
            }
          }
        }
        if (applied) continue;
      }

      // Function-name position (`COUNT(`, `COALESCE(` ...) is never a column.
      if (nextText === '(') continue;
      if (token.kind === 'word' && GUARD_KEYWORDS.has(token.text.toUpperCase())) continue;
      const decoded = decodedAt(pos);

      if (nextText === '.') {
        // Qualifier position: translate only known table names; FROM aliases
        // and CTE names shadow any catalog name and stay untouched.
        if (qualifierToTable.has(decoded)) continue;
        const physical = this.lookupTablePhysical(decoded);
        if (physical && physical !== decoded) {
          replacements.set(sig[pos]!, formatReplacement(token, physical));
        }
        continue;
      }

      if (prevText === '.') {
        // Column position after a qualifier: resolve through that qualifier's
        // table only — never borrow another table's same-named column.
        const qualifierDecoded = decodedAt(pos - 2);
        const viaAlias = qualifierToTable.get(qualifierDecoded);
        const physicalTable = viaAlias ?? this.lookupTablePhysical(qualifierDecoded);
        if (physicalTable) {
          const physical = this.lookupColumnPhysical(physicalTable, decoded);
          if (physical && physical !== decoded) {
            replacements.set(sig[pos]!, formatReplacement(token, physical));
          }
          continue;
        }
        const physical = this.resolveUnqualifiedColumn(decoded, referencedTables);
        if (physical && physical !== decoded) {
          replacements.set(sig[pos]!, formatReplacement(token, physical));
        }
        continue;
      }

      if (tablePositionTokens.has(pos)) {
        const physical = this.lookupTablePhysical(decoded);
        if (physical && physical !== decoded) {
          replacements.set(sig[pos]!, formatReplacement(token, physical));
        }
        continue;
      }

      // General position: columns first (contextually disambiguated), then
      // table names anywhere (legacy behavior for bare table references).
      const columnPhysical = this.resolveUnqualifiedColumn(decoded, referencedTables);
      if (columnPhysical && columnPhysical !== decoded) {
        replacements.set(sig[pos]!, formatReplacement(token, columnPhysical));
        continue;
      }
      const tablePhysical = this.lookupTablePhysical(decoded);
      if (tablePhysical && tablePhysical !== decoded) {
        replacements.set(sig[pos]!, formatReplacement(token, tablePhysical));
      }
    }

    if (replacements.size === 0) return sql;
    return tokens.map((token, idx) => replacements.get(idx) ?? token.text).join('');
  }
}

// ─── TemplateEvalContext ────────────────────────────────────────────────────

export interface TemplateEvalSnapshot {
  readonly random: Record<string, number>;
  readonly calc: Record<string, number>;
  readonly max: Record<string, number>;
  readonly min: Record<string, number>;
  readonly dbSql: Record<string, string | number>;
}

/**
 * Per-evaluation variable store. Zero global singletons — create one instance
 * per template render cycle (or clone snapshots explicitly).
 */
export class TemplateEvalContext {
  readonly random = new Map<string, number>();
  readonly calc = new Map<string, number>();
  readonly max = new Map<string, number>();
  readonly min = new Map<string, number>();
  readonly dbSql = new Map<string, string | number>();

  clear(): void {
    this.random.clear();
    this.calc.clear();
    this.max.clear();
    this.min.clear();
    this.dbSql.clear();
  }

  snapshot(): TemplateEvalSnapshot {
    return {
      random: Object.fromEntries(this.random),
      calc: Object.fromEntries(this.calc),
      max: Object.fromEntries(this.max),
      min: Object.fromEntries(this.min),
      dbSql: Object.fromEntries(this.dbSql),
    };
  }

  replaceVarReferences(text: string): string {
    if (!text) return text;
    return text.replace(/\$(random|calc|max|min|v):([a-zA-Z_][a-zA-Z0-9_]*)/gi, (match, kind: string, id: string) => {
      switch (kind.toLowerCase()) {
        case 'random':
          return this.random.has(id) ? String(this.random.get(id)) : match;
        case 'calc':
          return this.calc.has(id) ? String(this.calc.get(id)) : match;
        case 'max':
          return this.max.has(id) ? String(this.max.get(id)) : match;
        case 'min':
          return this.min.has(id) ? String(this.min.get(id)) : match;
        case 'v':
          return this.dbSql.has(id) ? String(this.dbSql.get(id)) : match;
        default:
          return match;
      }
    });
  }
}

// ─── Safe Recursive-Descent Arithmetic Evaluator ────────────────────────────

type ArithResult =
  | { readonly ok: true; readonly value: number; readonly error?: undefined }
  | { readonly ok: false; readonly value?: undefined; readonly error: string };

type EvalOutcome<T> =
  | { readonly ok: true; readonly value: T; readonly error?: undefined }
  | { readonly ok: false; readonly value?: undefined; readonly error: string };

/** Evaluates `+ - * / %` and parentheses safely without `eval` or `new Function`. */
export function evaluateArithmeticExpression(expr: string): ArithResult {
  const src = expr.trim();
  if (!src) return { ok: false, error: 'Empty arithmetic expression' };

  let pos = 0;

  const skipWs = (): void => {
    while (pos < src.length && /\s/.test(src[pos]!)) pos += 1;
  };

  const parseExpression = (): ArithResult => {
    let left = parseTerm();
    if (!left.ok) return left;
    while (true) {
      skipWs();
      const ch = src[pos];
      if (ch !== '+' && ch !== '-') break;
      pos += 1;
      const right = parseTerm();
      if (!right.ok) return right;
      left = { ok: true, value: ch === '+' ? left.value + right.value : left.value - right.value };
    }
    return left;
  };

  const parseTerm = (): ArithResult => {
    let left = parseUnary();
    if (!left.ok) return left;
    while (true) {
      skipWs();
      const ch = src[pos];
      if (ch !== '*' && ch !== '/' && ch !== '%') break;
      pos += 1;
      const right = parseUnary();
      if (!right.ok) return right;
      if ((ch === '/' || ch === '%') && right.value === 0) {
        return { ok: false, error: 'Division by zero' };
      }
      const value: number =
        ch === '*'
          ? left.value * right.value
          : ch === '/'
            ? left.value / right.value
            : left.value % right.value;
      left = { ok: true, value };
    }
    return left;
  };

  const parseUnary = (): ArithResult => {
    skipWs();
    const ch = src[pos];
    if (ch === '+') {
      pos += 1;
      return parseUnary();
    }
    if (ch === '-') {
      pos += 1;
      const inner = parseUnary();
      return inner.ok ? { ok: true, value: -inner.value } : inner;
    }
    return parsePrimary();
  };

  const parsePrimary = (): ArithResult => {
    skipWs();
    if (pos >= src.length) {
      return { ok: false, error: 'Unexpected end of expression' };
    }
    if (src[pos] === '(') {
      pos += 1;
      const inner = parseExpression();
      if (!inner.ok) return inner;
      skipWs();
      if (src[pos] !== ')') {
        return { ok: false, error: 'Missing closing parenthesis' };
      }
      pos += 1;
      return inner;
    }
    const start = pos;
    let hasDot = false;
    while (pos < src.length) {
      const ch = src[pos]!;
      if (ch >= '0' && ch <= '9') {
        pos += 1;
      } else if (ch === '.' && !hasDot) {
        hasDot = true;
        pos += 1;
      } else {
        break;
      }
    }
    if (pos === start) {
      return { ok: false, error: `Unexpected character "${src[pos]}" at position ${pos}` };
    }
    const num = Number(src.slice(start, pos));
    if (!Number.isFinite(num)) {
      return { ok: false, error: `Invalid numeric literal "${src.slice(start, pos)}"` };
    }
    return { ok: true, value: num };
  };

  const result = parseExpression();
  if (!result.ok) return result;
  skipWs();
  if (pos < src.length) {
    return { ok: false, error: `Unexpected trailing token "${src.slice(pos)}"` };
  }
  if (!Number.isFinite(result.value)) {
    return { ok: false, error: 'Non-finite result' };
  }
  return result;
}

// ─── Catalog Cell Lookup ────────────────────────────────────────────────────

/** Converts full-width comparison operators to half-width (legacy `normalizeOperators_ACU`). */
export function normalizeOperators(expression: string): string {
  if (!expression) return expression;
  return expression
    .replace(/＞/g, '>')
    .replace(/＜/g, '<')
    .replace(/＝/g, '==')
    .replace(/≥/g, '>=')
    .replace(/≦/g, '<=')
    .replace(/≤/g, '<=')
    .replace(/≠/g, '!=');
}

interface TopLevelComparison {
  readonly index: number;
  readonly operator: string;
  readonly left: string;
  readonly right: string;
}

/**
 * Finds the first comparison operator at paren/bracket depth 0 outside quotes.
 * Recognizes ASCII and full-width operators; `=`/`===` normalize to `==`.
 */
function findTopLevelComparison(expr: string): TopLevelComparison | null {
  const fullWidthOps: ReadonlyArray<readonly [string, string]> = [
    ['\uFF1E\uFF1D', '>='],
    ['\u2265', '>='],
    ['\uFF1C\uFF1D', '<='],
    ['\u2266', '<='],
    ['\u2264', '<='],
    ['\u2260', '!='],
    ['\uFF1D\uFF1D', '=='],
    ['\uFF1E', '>'],
    ['\uFF1C', '<'],
    ['\uFF1D', '=='],
  ];
  const asciiOps = ['>=', '<=', '!=', '===', '==', '<>', '>', '<', '='] as const;
  let quote: string | null = null;
  let depth = 0;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]!;
    if (quote) {
      if (ch === quote && expr[i - 1] !== '\\') {
        if (expr[i + 1] === quote) i += 1;
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(' || ch === '[') {
      depth += 1;
      continue;
    }
    if (ch === ')' || ch === ']') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 0) continue;
    let matched: string | null = null;
    let normalized = '';
    for (const [fw, fwNorm] of fullWidthOps) {
      if (expr.startsWith(fw, i)) {
        matched = fw;
        normalized = fwNorm;
        break;
      }
    }
    if (!matched) {
      for (const op of asciiOps) {
        if (expr.startsWith(op, i)) {
          matched = op;
          normalized = op === '=' || op === '===' ? '==' : op;
          break;
        }
      }
    }
    if (matched) {
      // Standalone `!` (negation) is not an operator; `!=` already matched above.
      return {
        index: i,
        operator: normalized,
        left: expr.slice(0, i),
        right: expr.slice(i + matched.length),
      };
    }
  }
  return null;
}

function findSheetByName(catalog: TableCatalog | undefined, tableName: string): TableSheet | null {
  if (!catalog) return null;
  const targetTable = tableName.trim();
  if (!targetTable) return null;
  for (const key of Object.keys(catalog)) {
    if (!isSheetKey(key)) continue;
    const candidate = catalog[key];
    if (!candidate || typeof candidate !== 'object' || !('content' in candidate)) continue;
    const s = candidate as TableSheet;
    if (String(s.name ?? '').trim() === targetTable || key === targetTable) {
      return s;
    }
  }
  return null;
}

function lookupCellExact(
  sheet: TableSheet,
  rowName: string,
  colName: string,
): { found: true; value: string } | { found: false } {
  if (sheet.content.length < 2) return { found: false };
  const headers = sheet.content[0];
  if (!headers) return { found: false };
  const colIdx = headers.findIndex(h => String(h ?? '').trim() === colName);
  if (colIdx < 0) return { found: false };
  for (let r = 1; r < sheet.content.length; r += 1) {
    const row = sheet.content[r];
    if (!row) continue;
    // Legacy semantics: the row identifier may match in ANY cell of the row.
    if (row.some(cell => String(cell ?? '').trim() === rowName)) {
      const cell = row[colIdx];
      return { found: true, value: cell === null || cell === undefined ? '' : String(cell) };
    }
  }
  return { found: false };
}

function lookupCellValue(
  catalog: TableCatalog | undefined,
  tableName: string,
  rowName: string,
  colName: string,
): { found: true; value: string } | { found: false } {
  const targetRow = rowName.trim();
  const targetCol = colName.trim();
  if (!targetRow || !targetCol) return { found: false };
  const sheet = findSheetByName(catalog, tableName);
  if (!sheet) return { found: false };
  const exact = lookupCellExact(sheet, targetRow, targetCol);
  if (exact.found) return exact;
  // Legacy fallback: tolerate row/col names written in swapped order.
  return lookupCellExact(sheet, targetCol, targetRow);
}

/**
 * Legacy `cell:` expression evaluation (`evaluateCellExpression_ACU`):
 * 3-part `table/row/col <op> value` (with row/col swap fallback) and
 * 2-part fuzzy `table/name <op> value` (match by row label or column header).
 * A missing table/cell yields `true` only for `!=`.
 */
export function evaluateCellExpression(expression: string, catalog?: TableCatalog): boolean {
  if (!expression || typeof expression !== 'string') return false;
  const expr = normalizeOperators(expression.trim());
  if (!expr) return false;
  const cmp = findTopLevelComparison(expr);
  if (!cmp) return false;
  const op = cmp.operator;
  const parts = cmp.left.split('/').map(p => p.trim()).filter(Boolean);
  if (parts.length < 2 || parts.length > 3) return false;
  const right = cmp.right.trim();
  const sheet = findSheetByName(catalog, parts[0]!);
  if (!sheet || !Array.isArray(sheet.content) || sheet.content.length < 1) {
    return op === '!=';
  }
  const headerRow = sheet.content[0];
  if (!headerRow) return false;
  const dataRows = sheet.content.slice(1);

  if (parts.length === 3) {
    const lookup = lookupCellValue(catalog, parts[0]!, parts[1]!, parts[2]!);
    if (!lookup.found) return op === '!=';
    return compareValues(lookup.value, op, right);
  }

  const targetName = parts[1]!;
  const firstHeader = headerRow[0];
  const rowNameIndex =
    firstHeader === null || firstHeader === undefined || String(firstHeader).trim().toLowerCase() === 'row_id' ? 1 : 0;
  let foundAnyCell = false;
  const targetRow = dataRows.find(row => Array.isArray(row) && String(row[rowNameIndex] ?? '').trim() === targetName);
  if (targetRow) {
    foundAnyCell = true;
    for (let colIdx = rowNameIndex + 1; colIdx < targetRow.length; colIdx += 1) {
      if (compareValues(String(targetRow[colIdx] ?? ''), op, right)) return true;
    }
  }
  const colIndex = headerRow.findIndex(h => String(h ?? '').trim() === targetName);
  if (colIndex !== -1) {
    foundAnyCell = true;
    for (const row of dataRows) {
      if (!Array.isArray(row)) continue;
      if (compareValues(String(row[colIndex] ?? ''), op, right)) return true;
    }
  }
  return foundAnyCell ? false : op === '!=';
}

// ─── Numeric Tags (<random>, <calc>, <max>, <min>) ──────────────────────────

export interface NumericTagOptions {
  readonly catalog?: TableCatalog;
  readonly logger?: Logger;
}

function resolveNumericAtom(
  expr: string,
  ctx: TemplateEvalContext,
  catalog?: TableCatalog,
): number | null {
  const trimmed = expr.trim();
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    return Number.isFinite(num) ? num : null;
  }

  if (trimmed.startsWith('cell:')) {
    const parts = trimmed.slice(5).split('/');
    if (parts.length !== 3) return null;
    const lookup = lookupCellValue(catalog, parts[0]!, parts[1]!, parts[2]!);
    if (!lookup.found || lookup.value === '') return null;
    const num = Number(lookup.value);
    return Number.isFinite(num) ? num : null;
  }

  const refMatch = trimmed.match(/^\$(random|calc|max|min|v):([a-zA-Z_][a-zA-Z0-9_]*)$/i);
  if (refMatch) {
    const kind = refMatch[1]!.toLowerCase();
    const id = refMatch[2]!;
    switch (kind) {
      case 'random': return ctx.random.get(id) ?? null;
      case 'calc': return ctx.calc.get(id) ?? null;
      case 'max': return ctx.max.get(id) ?? null;
      case 'min': return ctx.min.get(id) ?? null;
      case 'v': {
        const v = ctx.dbSql.get(id);
        if (v === undefined) return null;
        const num = Number(v);
        return Number.isFinite(num) ? num : null;
      }
      default: return null;
    }
  }

  return null;
}

function resolveCalcExpression(
  expr: string,
  ctx: TemplateEvalContext,
  catalog?: TableCatalog,
): EvalOutcome<number> {
  let missing = false;
  let substituted = expr.trim().replace(/cell:([^/]+\/[^/]+\/[^+\-*%()\s]+)/gi, (_m, path: string) => {
    const parts = path.split('/');
    if (parts.length !== 3) {
      missing = true;
      return '0';
    }
    const lookup = lookupCellValue(catalog, parts[0]!, parts[1]!, parts[2]!);
    if (!lookup.found || lookup.value === '') {
      missing = true;
      return '0';
    }
    const num = Number(lookup.value);
    if (!Number.isFinite(num)) {
      missing = true;
      return '0';
    }
    return String(num);
  });

  substituted = substituted.replace(/\$(random|calc|max|min|v):([a-zA-Z_][a-zA-Z0-9_]*)/gi, (_m, kind: string, id: string) => {
    const val = resolveNumericAtom(`$${kind}:${id}`, ctx, catalog);
    if (val === null) {
      missing = true;
      return '0';
    }
    return String(val);
  });

  if (missing) {
    return { ok: false, error: `Unresolved variable in expression: ${expr}` };
  }

  const evalResult = evaluateArithmeticExpression(substituted);
  if (!evalResult.ok) return evalResult;
  return { ok: true, value: Math.floor(evalResult.value) };
}

function extractAttr(attrs: string, name: string): string | null {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*"([^"]*)"`, 'i');
  const match = attrs.match(re);
  return match ? match[1]! : null;
}

/**
 * Evaluates `<random>`, `<calc>`, `<max>`, and `<min>` tags in document order
 * against the supplied `TemplateEvalContext` (no global state), then replaces
 * `$random:id`, `$calc:id`, `$max:id`, and `$min:id` references.
 */
export function evaluateNumericTags(
  text: string,
  ctx: TemplateEvalContext,
  rng: () => number = Math.random,
  options: NumericTagOptions = {},
): string {
  if (!text) return '';
  const logger = options.logger ?? NOOP_LOGGER;
  const catalog = options.catalog;

  const tagRegex = /<(random|calc|max|min)\s+([^>]*?)\s*\/?>/gi;
  const evaluated = text.replace(tagRegex, (match, rawTag: string, attrs: string) => {
    const tag = rawTag.toLowerCase();

    if (tag === 'random') {
      const id = extractAttr(attrs, 'id')?.trim() || null;
      const minRaw = extractAttr(attrs, 'min');
      const maxRaw = extractAttr(attrs, 'max');
      if (minRaw === null || maxRaw === null) {
        logger.warn('[template-vars] <random> missing min or max attribute:', attrs);
        return match;
      }
      const min = Number.parseInt(minRaw, 10);
      const max = Number.parseInt(maxRaw, 10);
      if (!Number.isFinite(min) || !Number.isFinite(max)) {
        logger.warn('[template-vars] <random> invalid bounds:', minRaw, maxRaw);
        return match;
      }
      const low = Math.min(min, max);
      const high = Math.max(min, max);
      const rawRng = rng();
      const clampedRng = Math.min(0.9999999999999999, Math.max(0, Number.isFinite(rawRng) ? rawRng : 0));
      const value = Math.floor(clampedRng * (high - low + 1)) + low;
      if (id) {
        ctx.random.set(id, value);
        return '';
      }
      return String(value);
    }

    if (tag === 'calc') {
      const id = extractAttr(attrs, 'id')?.trim() || '';
      const expr = extractAttr(attrs, 'expr')?.trim() || '';
      if (!id || !expr) {
        logger.warn('[template-vars] <calc> missing id or expr attribute:', attrs);
        return match;
      }
      const result = resolveCalcExpression(expr, ctx, catalog);
      if (!result.ok) {
        logger.warn('[template-vars] <calc> evaluation failed:', id, result.error);
        return match;
      }
      ctx.calc.set(id, result.value);
      return '';
    }

    if (tag === 'max' || tag === 'min') {
      const id = extractAttr(attrs, 'id')?.trim() || '';
      const valuesRaw = extractAttr(attrs, 'values')?.trim() || '';
      if (!id || !valuesRaw) {
        logger.warn(`[template-vars] <${tag}> missing id or values attribute:`, attrs);
        return match;
      }
      const parts = valuesRaw.split(',').map(p => p.trim()).filter(Boolean);
      if (parts.length === 0) {
        logger.warn(`[template-vars] <${tag}> empty values list:`, id);
        return match;
      }
      const nums: number[] = [];
      for (const part of parts) {
        const val = resolveNumericAtom(part, ctx, catalog);
        if (val === null) {
          logger.warn(`[template-vars] <${tag}> unresolved value "${part}" for ${id}`);
          return match;
        }
        nums.push(val);
      }
      const aggregate = tag === 'max' ? Math.max(...nums) : Math.min(...nums);
      if (tag === 'max') {
        ctx.max.set(id, aggregate);
      } else {
        ctx.min.set(id, aggregate);
      }
      return '';
    }

    return match;
  });

  return evaluated.replace(/\$(random|calc|max|min|v):([a-zA-Z_][a-zA-Z0-9_]*)/gi, (match, kind: string, id: string) => {
    switch (kind.toLowerCase()) {
      case 'random': return ctx.random.has(id) ? String(ctx.random.get(id)) : match;
      case 'calc': return ctx.calc.has(id) ? String(ctx.calc.get(id)) : match;
      case 'max': return ctx.max.has(id) ? String(ctx.max.get(id)) : match;
      case 'min': return ctx.min.has(id) ? String(ctx.min.get(id)) : match;
      // $v: aliases defined by {[db...]}/{[sql...]} tags in an earlier message
      // of the same turn resolve here even without any db tag in this message.
      case 'v': return ctx.dbSql.has(id) ? String(ctx.dbSql.get(id)) : match;
      default: return match;
    }
  });
}

// ─── Seed / Keyword / Regex / Comparison Evaluators ─────────────────────────

/**
 * Evaluates a keyword/seed expression with `,` (OR), `&` (AND), `!` (NOT),
 * and `(...)` grouping against `content` + `plotContent`.
 */
export function evaluateSeedExpression(
  expression: string,
  content: string,
  plotContent = '',
): boolean {
  if (!expression || (!content && !plotContent)) return false;
  const trimmed = expression.trim();
  if (!trimmed) return false;
  const lowerContent = `${content}\n${plotContent}`.toLowerCase();

  const evalKeyword = (kw: string, groupResults: Map<string, boolean>): boolean => {
    const token = kw.trim();
    if (!token) return false;
    if (token.startsWith('!')) {
      const inner = token.slice(1).trim();
      if (!inner) return true;
      if (groupResults.has(inner)) return !groupResults.get(inner)!;
      return !lowerContent.includes(inner.toLowerCase());
    }
    if (groupResults.has(token)) return groupResults.get(token)!;
    return lowerContent.includes(token.toLowerCase());
  };

  const evalAndGroup = (group: string, groupResults: Map<string, boolean>): boolean => {
    const parts = group.split('&').map(p => p.trim()).filter(Boolean);
    if (parts.length === 0) return false;
    return parts.every(part => evalKeyword(part, groupResults));
  };

  const groupResults = new Map<string, boolean>();
  let groupCounter = 0;

  const evalExpr = (raw: string): boolean => {
    let current = raw;
    // Iteratively resolve innermost parentheses
    while (/\([^()]*\)/.test(current)) {
      current = current.replace(/\(([^()]*)\)/g, (_m, inner: string) => {
        const key = `__G_${groupCounter}__`;
        groupCounter += 1;
        groupResults.set(key, evalExpr(inner));
        return key;
      });
    }
    const orParts = current.split(',').map(p => p.trim()).filter(Boolean);
    if (orParts.length === 0) return false;
    return orParts.some(part => evalAndGroup(part, groupResults));
  };

  return evalExpr(trimmed);
}

function compareValues(leftRaw: string, opRaw: string, rightRaw: string): boolean {
  const op = normalizeOperators(opRaw.trim());
  const left = leftRaw.trim().replace(/^(['"])(.*)\1$/, '$2');
  const right = rightRaw.trim().replace(/^(['"])(.*)\1$/, '$2');
  const leftNum = Number(left);
  const rightNum = Number(right);
  const numeric = left !== '' && right !== '' && Number.isFinite(leftNum) && Number.isFinite(rightNum);

  switch (op) {
    case '==':
    case '===':
    case '=':
      return numeric ? leftNum === rightNum : left === right;
    case '!=':
    case '<>':
      return numeric ? leftNum !== rightNum : left !== right;
    case '>':
      return numeric ? leftNum > rightNum : left > right;
    case '>=':
      return numeric ? leftNum >= rightNum : left >= right;
    case '<':
      return numeric ? leftNum < rightNum : left < right;
    case '<=':
      return numeric ? leftNum <= rightNum : left <= right;
    default:
      return false;
  }
}

function isTruthyValue(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) && value !== 0;
  const text = String(value).trim().toLowerCase();
  if (!text || text === '0' || text === 'false' || text === 'null' || text === 'none') {
    return false;
  }
  return true;
}

// ─── DB / SQL Read-Only Evaluation ──────────────────────────────────────────

export interface DbSqlEvalOptions {
  readonly engine: ISqliteEngine;
  readonly nameMapper: NameMapper;
  readonly ctx: TemplateEvalContext;
  readonly logger?: Logger;
  /** Random source for `db.rand(...)` and inline `random:min-max` (defaults to `Math.random`). */
  readonly rng?: () => number;
}

function formatQueryOutput(columns: readonly string[], values: readonly (readonly SqlCellValue[])[]): string {
  if (values.length === 0) return '';
  if (values.length === 1 && columns.length === 1) {
    const cell = values[0]![0];
    return cell === null || cell === undefined ? '' : String(cell);
  }
  if (columns.length === 1) {
    return values
      .map(row => (row[0] === null || row[0] === undefined ? '' : String(row[0])))
      .join(', ');
  }
  return values
    .map(row => row.map(c => (c === null || c === undefined ? '' : String(c))).join(' | '))
    .join('\n');
}

function splitTopLevelArgs(argsStr: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: string | null = null;
  let parenDepth = 0;
  let bracketDepth = 0;

  for (let i = 0; i < argsStr.length; i += 1) {
    const ch = argsStr[i]!;
    if (quote) {
      current += ch;
      if (ch === quote && argsStr[i - 1] !== '\\') {
        if (argsStr[i + 1] === quote) {
          current += quote;
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(') parenDepth += 1;
    if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    if (ch === '[') bracketDepth += 1;
    if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      args.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) args.push(current.trim());
  return args;
}

function parseOrmLiteral(raw: string): SqlCellValue | SqlCellValue[] {
  const trimmed = raw.trim();
  if (/^null$/i.test(trimmed)) return null;
  if (/^true$/i.test(trimmed)) return 1;
  if (/^false$/i.test(trimmed)) return 0;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if ((trimmed.startsWith("'") && trimmed.endsWith("'")) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
    const q = trimmed[0]!;
    return trimmed.slice(1, -1).split(q + q).join(q).replace(/\\'/g, "'").replace(/\\"/g, '"');
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return splitTopLevelArgs(trimmed.slice(1, -1)).map(item => {
      const parsed = parseOrmLiteral(item);
      return Array.isArray(parsed) ? String(item) : parsed;
    });
  }
  return trimmed;
}

interface ParsedOrmCall {
  readonly method: string;
  readonly args: (SqlCellValue | SqlCellValue[])[];
}

function parseOrmChain(expr: string): { tableName: string; calls: ParsedOrmCall[] } | null {
  const trimmed = expr.trim();
  if (!trimmed.startsWith('db.')) return null;

  const rest = trimmed.slice(3);
  const firstDot = rest.indexOf('.');
  if (firstDot <= 0) return null;

  const tableName = rest.slice(0, firstDot).trim();
  let cursor = firstDot + 1;
  const calls: ParsedOrmCall[] = [];

  while (cursor < rest.length) {
    const openParen = rest.indexOf('(', cursor);
    if (openParen < 0) return null;
    const method = rest.slice(cursor, openParen).trim();
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(method)) return null;

    let depth = 1;
    let quote: string | null = null;
    let i = openParen + 1;
    for (; i < rest.length && depth > 0; i += 1) {
      const ch = rest[i]!;
      if (quote) {
        if (ch === quote && rest[i - 1] !== '\\') {
          if (rest[i + 1] === quote) i += 1;
          else quote = null;
        }
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        continue;
      }
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
    }
    if (depth !== 0) return null;

    const rawArgs = rest.slice(openParen + 1, i - 1);
    const args = rawArgs.trim() ? splitTopLevelArgs(rawArgs).map(parseOrmLiteral) : [];
    calls.push({ method, args });

    cursor = i;
    while (cursor < rest.length && /\s/.test(rest[cursor]!)) cursor += 1;
    if (cursor < rest.length) {
      if (rest[cursor] !== '.') return null;
      cursor += 1;
    }
  }

  return calls.length > 0 ? { tableName, calls } : null;
}

const ALLOWED_FILTER_OPS = new Set([
  '=', '==', '!=', '<>', '>', '>=', '<', '<=',
  'LIKE', 'NOT LIKE', 'IN', 'NOT IN', 'IS', 'IS NOT',
]);

function clampRngValue(rng: () => number): number {
  const raw = rng();
  return Math.min(0.9999999999999999, Math.max(0, Number.isFinite(raw) ? raw : 0));
}

/**
 * Executes static legacy calls `db.expr(...)` / `db.rand(...)` / `db.calc(...)` /
 * `db.max(...)` / `db.min(...)`. Returns null when the expression is not a static call.
 */
function executeStaticDbCall(
  expr: string,
  options: DbSqlEvalOptions,
): EvalOutcome<string | number | boolean> | null {
  const match = expr.match(/^db\.(expr|rand|calc|max|min)\s*\(([\s\S]*)\)\s*$/i);
  if (!match) return null;
  const method = match[1]!.toLowerCase();
  const rawArgs = match[2]!.trim() ? splitTopLevelArgs(match[2]!) : [];
  const logger = options.logger ?? NOOP_LOGGER;

  if (method === 'rand') {
    if (rawArgs.length < 2) return { ok: false, error: 'db.rand requires min and max arguments' };
    let lo = Math.floor(Number(parseOrmLiteral(rawArgs[0]!)));
    let hi = Math.floor(Number(parseOrmLiteral(rawArgs[1]!)));
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
      return { ok: false, error: `db.rand invalid bounds: ${rawArgs[0]}, ${rawArgs[1]}` };
    }
    if (lo > hi) { const tmp = lo; lo = hi; hi = tmp; }
    const value = Math.floor(clampRngValue(options.rng ?? Math.random) * (hi - lo + 1)) + lo;
    return { ok: true, value };
  }

  if (method === 'max' || method === 'min') {
    const nums: number[] = [];
    for (const raw of rawArgs) {
      const parsed = parseOrmLiteral(raw);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        const n = Number(item);
        if (Number.isFinite(n)) nums.push(n);
      }
    }
    if (nums.length === 0) return { ok: false, error: `db.${method} requires numeric arguments` };
    return { ok: true, value: method === 'max' ? Math.max(...nums) : Math.min(...nums) };
  }

  if (rawArgs.length !== 1) {
    return { ok: false, error: `db.${method} requires exactly one argument` };
  }
  const argValue = parseOrmLiteral(rawArgs[0]!);
  if (Array.isArray(argValue)) {
    return { ok: false, error: `db.${method} argument must be a scalar expression` };
  }
  const argText = String(argValue ?? '').trim();

  if (method === 'calc') {
    if (!argText) return { ok: false, error: 'db.calc empty expression' };
    if (/\$(?:v|random|calc|max|min):[a-zA-Z_][a-zA-Z0-9_]*/i.test(argText)) {
      logger.warn('[template-vars] db.calc unresolved variable reference:', argText);
      return { ok: false, error: `db.calc unresolved variable in expression: ${argText}` };
    }
    const calcResult = evaluateArithmeticExpression(argText);
    if (!calcResult.ok) return calcResult;
    return { ok: true, value: calcResult.value };
  }

  // db.expr(...): wrap in SELECT, translate display names, re-validate read-only.
  if (!argText) return { ok: false, error: 'db.expr empty expression' };
  const candidate = normalizeSqlStructure(`SELECT ${argText}`);
  const translated = options.nameMapper.translateSql(candidate);
  const check = validateReadOnlySql(translated);
  if (!check.valid) {
    return { ok: false, error: `Rejected db.expr SQL (${check.reason}): ${translated}` };
  }
  try {
    const res = options.engine.query(translated, undefined, { readOnly: true });
    const cell = res.values[0]?.[0];
    if (cell === null || cell === undefined) return { ok: true, value: '' };
    return { ok: true, value: typeof cell === 'number' ? cell : String(cell) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function executeOrmChain(
  expr: string,
  options: DbSqlEvalOptions,
): EvalOutcome<string | number | boolean> {
  // Legacy inline replacement: `$v:name` (and other ctx refs) are substituted
  // before parsing so e.g. where("col", ">", $v:min) queries with the real value.
  const inlinedExpr = options.ctx.replaceVarReferences(expr.trim());

  const staticResult = executeStaticDbCall(inlinedExpr, options);
  if (staticResult) return staticResult;

  const parsed = parseOrmChain(inlinedExpr);
  if (!parsed) {
    return { ok: false, error: `Invalid ORM expression: ${expr}` };
  }

  const physicalTable = options.nameMapper.resolveTableName(parsed.tableName);
  const quotedTable = formatSqlIdentifier(physicalTable);

  interface WhereGroup {
    clauses: string[];
    params: SqlCellValue[];
  }
  const groups: WhereGroup[] = [{ clauses: [], params: [] }];
  let currentGroup: WhereGroup = groups[0]!;
  const pushClause = (clause: string, clauseParams: readonly SqlCellValue[] = []): void => {
    currentGroup.clauses.push(clause);
    currentGroup.params.push(...clauseParams);
  };
  const startOrGroup = (): void => {
    if (currentGroup.clauses.length > 0) {
      currentGroup = { clauses: [], params: [] };
      groups.push(currentGroup);
    }
  };

  let orderClause = '';
  let limitVal: number | null = null;
  let offsetVal: number | null = null;
  const groupByCols: string[] = [];
  let havingExpr: string | null = null;
  let distinctFlag = false;
  let terminal: ParsedOrmCall | null = null;

  const colSql = (colArg: SqlCellValue | SqlCellValue[] | undefined): string => {
    const raw = String(colArg ?? '').trim();
    const resolved = options.nameMapper.resolveColumnName(physicalTable, raw);
    return formatSqlIdentifier(resolved);
  };
  const scalarParam = (val: SqlCellValue | SqlCellValue[]): SqlCellValue =>
    Array.isArray(val) ? String(val) : val;

  const addWhere = (call: ParsedOrmCall): string | null => {
    if (call.args.length === 0) return null;
    const col = colSql(call.args[0]);
    if (call.args.length === 2) {
      const val = call.args[1]!;
      if (val === null) {
        pushClause(`${col} IS NULL`);
      } else if (Array.isArray(val)) {
        if (val.length === 0) pushClause('1 = 0');
        else pushClause(`${col} IN (${val.map(() => '?').join(', ')})`, val);
      } else {
        pushClause(`${col} = ?`, [val]);
      }
      return null;
    }
    const opRaw = String(call.args[1] ?? '=').trim().toUpperCase().replace(/\s+/g, ' ');
    const op = opRaw === '==' ? '=' : opRaw;
    if (!ALLOWED_FILTER_OPS.has(op)) {
      return `Disallowed where operator: ${opRaw}`;
    }
    const val = call.args[2]!;
    if (op === 'IN' || op === 'NOT IN') {
      const list: SqlCellValue[] = Array.isArray(val) ? val : val === null ? [] : [val];
      if (list.length === 0) {
        if (op === 'IN') pushClause('1 = 0');
      } else {
        pushClause(`${col} ${op} (${list.map(() => '?').join(', ')})`, list);
      }
      return null;
    }
    if (op === 'IS' || op === 'IS NOT') {
      if (val === null) {
        pushClause(op === 'IS' ? `${col} IS NULL` : `${col} IS NOT NULL`);
      } else {
        pushClause(`${col} ${op} ?`, [scalarParam(val)]);
      }
      return null;
    }
    if (val === null) {
      if (op === '=') pushClause(`${col} IS NULL`);
      else if (op === '!=' || op === '<>') pushClause(`${col} IS NOT NULL`);
      else pushClause(`${col} ${op} ?`, [null]);
      return null;
    }
    pushClause(`${col} ${op} ?`, [scalarParam(val)]);
    return null;
  };

  for (const call of parsed.calls) {
    switch (call.method) {
      case 'where': {
        const err = addWhere(call);
        if (err) return { ok: false, error: err };
        break;
      }
      case 'orWhere': {
        startOrGroup();
        const err = addWhere(call);
        if (err) return { ok: false, error: err };
        break;
      }
      case 'whereNull':
        pushClause(`${colSql(call.args[0])} IS NULL`);
        break;
      case 'whereNotNull':
        pushClause(`${colSql(call.args[0])} IS NOT NULL`);
        break;
      case 'whereLike': {
        const val = call.args[1];
        pushClause(`${colSql(call.args[0])} LIKE ?`, [scalarParam(val ?? '')]);
        break;
      }
      case 'whereIn':
      case 'whereNotIn': {
        const listArg = call.args[1];
        const list: SqlCellValue[] = Array.isArray(listArg) ? listArg : listArg === null || listArg === undefined ? [] : [listArg];
        if (list.length === 0) {
          if (call.method === 'whereIn') pushClause('1 = 0');
        } else {
          const op = call.method === 'whereIn' ? 'IN' : 'NOT IN';
          pushClause(`${colSql(call.args[0])} ${op} (${list.map(() => '?').join(', ')})`, list);
        }
        break;
      }
      case 'whereBetween': {
        let lo: SqlCellValue = scalarParam(call.args[1] ?? null);
        let hi: SqlCellValue = scalarParam(call.args[2] ?? null);
        if (typeof lo === 'number' && typeof hi === 'number' && lo > hi) {
          const tmp = lo; lo = hi; hi = tmp;
        }
        pushClause(`${colSql(call.args[0])} BETWEEN ? AND ?`, [lo, hi]);
        break;
      }
      case 'groupBy':
        groupByCols.push(colSql(call.args[0]));
        break;
      case 'distinct':
        distinctFlag = true;
        break;
      case 'having': {
        const rawExpr = String(call.args[0] ?? '');
        if (rawExpr.includes(';')) {
          return { ok: false, error: '[ORM] having expression must not contain a semicolon' };
        }
        havingExpr = options.nameMapper.translateSql(rawExpr.trim(), { tableHints: [physicalTable] });
        break;
      }
      case 'orderBy': {
        const dir = String(call.args[1] ?? 'ASC').trim().toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
        orderClause = ` ORDER BY ${colSql(call.args[0])} ${dir}`;
        break;
      }
      case 'limit': {
        const n = Number(call.args[0]);
        if (Number.isFinite(n) && n >= 0) limitVal = Math.floor(n);
        break;
      }
      case 'offset': {
        const n = Number(call.args[0]);
        if (Number.isFinite(n) && n >= 0) offsetVal = Math.floor(n);
        break;
      }
      case 'get':
      case 'first':
      case 'list':
      case 'all':
      case 'count':
      case 'sum':
      case 'avg':
      case 'max':
      case 'min':
      case 'exists':
      case 'value':
      case 'toSQL':
        terminal = call;
        break;
      default:
        return { ok: false, error: `Unsupported ORM method: ${call.method}` };
    }
  }

  if (!terminal) {
    return { ok: false, error: `ORM chain missing terminal method: ${expr}` };
  }

  const activeGroups = groups.filter(g => g.clauses.length > 0);
  const params: SqlCellValue[] = activeGroups.flatMap(g => g.params);
  const whereSql =
    activeGroups.length === 0
      ? ''
      : activeGroups.length === 1
        ? ` WHERE ${activeGroups[0]!.clauses.join(' AND ')}`
        : ` WHERE ${activeGroups.map(g => `(${g.clauses.join(' AND ')})`).join(' OR ')}`;
  const groupHavingSql =
    `${groupByCols.length > 0 ? ` GROUP BY ${groupByCols.join(', ')}` : ''}` +
    `${havingExpr ? ` HAVING ${havingExpr}` : ''}`;
  const distinctSql = distinctFlag ? 'DISTINCT ' : '';
  const limitOffsetSql = (forceLimitOne = false): string => {
    if (forceLimitOne) return ' LIMIT 1';
    if (limitVal !== null && offsetVal !== null) return ` LIMIT ${limitVal} OFFSET ${offsetVal}`;
    if (limitVal !== null) return ` LIMIT ${limitVal}`;
    if (offsetVal !== null) return ` LIMIT -1 OFFSET ${offsetVal}`;
    return '';
  };

  let sql = '';
  let resultKind: 'rows' | 'numeric' | 'exists' | 'value' = 'rows';

  switch (terminal.method) {
    case 'toSQL':
      return { ok: true, value: `SELECT ${distinctSql}* FROM ${quotedTable}${whereSql}${groupHavingSql}${orderClause}${limitOffsetSql()}` };
    case 'count':
      sql = `SELECT COUNT(*) AS cnt FROM ${quotedTable}${whereSql}${groupHavingSql}`;
      resultKind = 'numeric';
      break;
    case 'exists':
      sql = `SELECT 1 FROM ${quotedTable}${whereSql}${groupHavingSql} LIMIT 1`;
      resultKind = 'exists';
      break;
    case 'sum':
    case 'avg':
    case 'max':
    case 'min': {
      const agg = terminal.method.toUpperCase();
      sql = `SELECT ${agg}(${colSql(terminal.args[0])}) AS val FROM ${quotedTable}${whereSql}${groupHavingSql}`;
      resultKind = 'numeric';
      break;
    }
    case 'value': {
      const rawExpr = String(terminal.args[0] ?? '').trim();
      if (!rawExpr) return { ok: false, error: 'ORM value() requires an expression argument' };
      const translatedExpr = options.nameMapper.translateSql(rawExpr, { tableHints: [physicalTable] });
      sql = `SELECT ${translatedExpr} FROM ${quotedTable}${whereSql}${groupHavingSql}${orderClause}${limitOffsetSql()}`;
      resultKind = 'value';
      break;
    }
    case 'first': {
      const selectCols = terminal.args.length > 0 ? terminal.args.map(colSql).join(', ') : '*';
      sql = `SELECT ${distinctSql}${selectCols} FROM ${quotedTable}${whereSql}${groupHavingSql}${orderClause} LIMIT 1`;
      break;
    }
    case 'get':
    case 'list':
    case 'all': {
      const selectCols = terminal.args.length > 0 ? terminal.args.map(colSql).join(', ') : '*';
      sql = `SELECT ${distinctSql}${selectCols} FROM ${quotedTable}${whereSql}${groupHavingSql}${orderClause}${limitOffsetSql()}`;
      break;
    }
    default:
      return { ok: false, error: `Unsupported terminal method: ${terminal.method}` };
  }

  const check = validateReadOnlySql(sql);
  if (!check.valid) {
    return { ok: false, error: `Rejected SQL (${check.reason}): ${sql}` };
  }

  try {
    const res = options.engine.query(sql, params, { readOnly: true });
    if (resultKind === 'exists') {
      return { ok: true, value: res.values.length > 0 };
    }
    if (resultKind === 'numeric') {
      const cell = res.values[0]?.[0];
      return { ok: true, value: cell === null || cell === undefined ? 0 : Number(cell) };
    }
    if (resultKind === 'value') {
      const cell = res.values[0]?.[0];
      if (cell === null || cell === undefined) return { ok: true, value: '' };
      return { ok: true, value: typeof cell === 'number' ? cell : String(cell) };
    }
    return { ok: true, value: formatQueryOutput(res.columns, res.values) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function executeRawReadOnlySql(
  rawSql: string,
  options: DbSqlEvalOptions,
): EvalOutcome<string> {
  let sql = rawSql.trim();
  if (
    (sql.startsWith('"') && sql.endsWith('"')) ||
    (sql.startsWith("'") && sql.endsWith("'"))
  ) {
    sql = sql.slice(1, -1).trim();
  }
  sql = normalizeSqlStructure(sql);

  const preCheck = validateReadOnlySql(sql);
  if (!preCheck.valid) {
    return { ok: false, error: `Rejected non-read-only SQL (${preCheck.reason})` };
  }

  const translated = options.nameMapper.translateSql(sql);
  const postCheck = validateReadOnlySql(translated);
  if (!postCheck.valid) {
    return { ok: false, error: `Rejected translated SQL (${postCheck.reason})` };
  }

  try {
    const res = options.engine.query(translated, undefined, { readOnly: true });
    return { ok: true, value: formatQueryOutput(res.columns, res.values) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function scanSqlLexState(text: string, upto: number): { depth: number; inQuote: boolean } {
  let quote: string | null = null;
  let depth = 0;
  for (let i = 0; i < upto; i += 1) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote && text[i - 1] !== '\\') {
        if (text[i + 1] === quote) i += 1;
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
  }
  return { depth, inQuote: quote !== null };
}

function splitTagAlias(expr: string, kind: 'db' | 'sql'): { expr: string; alias: string | null } {
  const trimmed = expr.trim();
  if (kind === 'sql') {
    // Only a quoted SQL literal may carry a template alias after its closing
    // quote. Unquoted SQL is taken verbatim so a trailing SQL `AS display`
    // column alias is never mistaken for a template variable alias.
    const quote = trimmed[0];
    if (quote !== '"' && quote !== "'") return { expr: trimmed, alias: null };
    let close = -1;
    for (let i = 1; i < trimmed.length; i += 1) {
      if (trimmed[i] === quote && trimmed[i - 1] !== '\\') {
        if (trimmed[i + 1] === quote) {
          i += 1;
          continue;
        }
        close = i;
        break;
      }
    }
    if (close < 0) return { expr: trimmed, alias: null };
    const tail = trimmed.slice(close + 1);
    const aliasMatch = tail.match(/^\s+as\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*$/i);
    if (!aliasMatch) return { expr: trimmed, alias: null };
    return { expr: trimmed.slice(0, close + 1).trim(), alias: aliasMatch[1]! };
  }

  // ORM expressions: the alias `as` must sit at top level (outside quotes and
  // argument parentheses), e.g. `db.t.where("x as y").get("z") as var`.
  const aliasMatch = trimmed.match(/^([\s\S]*?)\s+as\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*$/i);
  if (!aliasMatch) return { expr: trimmed, alias: null };
  const exprPart = aliasMatch[1]!;
  const state = scanSqlLexState(trimmed, exprPart.length);
  if (state.inQuote || state.depth !== 0) return { expr: trimmed, alias: null };
  return { expr: exprPart.trim(), alias: aliasMatch[2]! };
}

/**
 * Evaluates `{[db....]}` and `{[sql ...]}` read-only query tags using the
 * injected `ISqliteEngine`, `NameMapper`, and `TemplateEvalContext`.
 * Rejects any non-read-only or multi-statement SQL via `validateReadOnlySql`.
 */
export function evaluateDbSqlVariables(
  text: string,
  options: DbSqlEvalOptions,
): string {
  if (!text) return '';
  const logger = options.logger ?? NOOP_LOGGER;

  let result = '';
  let cursor = 0;

  while (cursor < text.length) {
    const dbIdx = text.indexOf('{[db.', cursor);
    const sqlIdx = text.indexOf('{[sql ', cursor);
    const candidates = [dbIdx, sqlIdx].filter(idx => idx >= 0);
    if (candidates.length === 0) {
      result += text.slice(cursor);
      break;
    }

    const start = Math.min(...candidates);
    result += text.slice(cursor, start);

    // Find matching `]}` respecting quotes and nested brackets
    let quote: string | null = null;
    let bracketDepth = 1;
    let end = -1;
    for (let i = start + 2; i < text.length; i += 1) {
      const ch = text[i]!;
      if (quote) {
        if (ch === quote && text[i - 1] !== '\\') {
          // SQL doubled-quote escape (`''` / `""`): stay inside the string.
          if (text[i + 1] === quote) {
            i += 1;
          } else {
            quote = null;
          }
        }
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        quote = ch;
        continue;
      }
      if (ch === '[') bracketDepth += 1;
      if (ch === ']') {
        bracketDepth -= 1;
        if (bracketDepth === 0 && text[i + 1] === '}') {
          end = i + 2;
          break;
        }
      }
    }

    if (end < 0) {
      result += text.slice(start);
      break;
    }

    const fullTag = text.slice(start, end);
    const inner = text.slice(start + 2, end - 2).trim();
    cursor = end;

    if (inner.startsWith('db.')) {
      const { expr, alias } = splitTagAlias(inner, 'db');
      const evalRes = executeOrmChain(expr, options);
      if (!evalRes.ok) {
        logger.warn('[template-vars] db query rejected/failed:', evalRes.error);
        result += fullTag;
        continue;
      }
      const storedValue: string | number =
        typeof evalRes.value === 'boolean' ? (evalRes.value ? 1 : 0) : evalRes.value;
      if (alias) {
        options.ctx.dbSql.set(alias, storedValue);
      } else {
        result += String(evalRes.value);
      }
    } else if (/^sql\s+/i.test(inner)) {
      const body = inner.replace(/^sql\s+/i, '');
      const { expr, alias } = splitTagAlias(body, 'sql');
      let effectiveAlias = alias;
      let evalRes = executeRawReadOnlySql(expr, options);
      if (!evalRes.ok && !effectiveAlias) {
        const trailingAliasMatch = body
          .trim()
          .match(/^([\s\S]*?)\s+as\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*$/i);
        if (trailingAliasMatch) {
          const candidateExpr = trailingAliasMatch[1]!.trim();
          const state = scanSqlLexState(body.trim(), trailingAliasMatch[1]!.length);
          if (!state.inQuote && state.depth === 0) {
            const fallbackRes = executeRawReadOnlySql(candidateExpr, options);
            if (fallbackRes.ok) {
              evalRes = fallbackRes;
              effectiveAlias = trailingAliasMatch[2]!;
            }
          }
        }
      }
      if (!evalRes.ok) {
        logger.warn('[template-vars] sql query rejected/failed:', evalRes.error);
        result += fullTag;
        continue;
      }
      if (effectiveAlias) {
        options.ctx.dbSql.set(effectiveAlias, evalRes.value);
      } else {
        result += evalRes.value;
      }
    } else {
      result += fullTag;
    }
  }

  return options.ctx.replaceVarReferences(result);
}

// ─── Recursive If-Block Evaluator ───────────────────────────────────────────

export interface IfBlockEvalOptions {
  readonly seedContent?: string;
  /** Alias for `seedContent`: combined latest user/AI text matched by seed/keyword/regex conditions. */
  readonly allText?: string;
  readonly plotContent?: string;
  readonly catalog?: TableCatalog;
  /** Alias for `catalog`. */
  readonly tableData?: TableCatalog;
  readonly ctx?: TemplateEvalContext;
  /** Alias for `ctx`. */
  readonly vars?: TemplateEvalContext;
  readonly engine?: ISqliteEngine;
  readonly nameMapper?: NameMapper;
  readonly maxNestingDepth?: number;
  /** Random source for inline `random:min-max` conditions (defaults to `Math.random`). */
  readonly rng?: () => number;
  readonly logger?: Logger;
}

/** Fills canonical option fields from their aliases (`allText`, `tableData`, `vars`). */
function normalizeIfOptions(options: IfBlockEvalOptions): IfBlockEvalOptions {
  return {
    ...options,
    seedContent: options.seedContent ?? options.allText,
    catalog: options.catalog ?? options.tableData,
    ctx: options.ctx ?? options.vars,
  };
}

function seedTextsOf(options: IfBlockEvalOptions): { seedText: string; plotText: string } {
  return {
    seedText: options.seedContent ?? '',
    plotText: options.plotContent ?? '',
  };
}

function evaluateRegexCondition(expression: string, options: IfBlockEvalOptions): boolean {
  const logger = options.logger ?? NOOP_LOGGER;
  const { seedText, plotText } = seedTextsOf(options);
  const trimmed = expression.trim();
  if (!trimmed) return false;
  const literalMatch = trimmed.match(/^\/(.+)\/([dgimsuvy]*)$/s);
  try {
    const re = literalMatch
      ? new RegExp(literalMatch[1]!, literalMatch[2]!)
      : new RegExp(trimmed, 'i');
    return re.test(`${seedText}\n${plotText}`);
  } catch (error) {
    logger.warn('[template-vars] invalid regex condition:', trimmed, error);
    return false;
  }
}

function evaluateNumericSubCondition(
  rest: string,
  kind: 'random' | 'calc' | 'max' | 'min',
  options: IfBlockEvalOptions,
): boolean {
  const logger = options.logger ?? NOOP_LOGGER;
  const expr = normalizeOperators(rest.trim());
  if (!expr) return false;
  const cmp = findTopLevelComparison(expr);
  if (!cmp) {
    logger.warn(`[template-vars] ${kind} condition missing comparison operator:`, rest);
    return false;
  }
  const ref = cmp.left.trim().replace(/^(['"])(.*)\1$/, '$2');
  let value: number | null = null;
  if (kind === 'random') {
    const inline = ref.match(/^(-?\d+)-(-?\d+)$/);
    if (inline) {
      const min = Number.parseInt(inline[1]!, 10);
      const max = Number.parseInt(inline[2]!, 10);
      value = Math.floor(clampRngValue(options.rng ?? Math.random) * (Math.abs(max - min) + 1)) + Math.min(min, max);
    } else {
      value = options.ctx?.random.get(ref) ?? null;
    }
  } else if (kind === 'calc') {
    value = options.ctx?.calc.get(ref) ?? null;
  } else if (kind === 'max') {
    value = options.ctx?.max.get(ref) ?? null;
  } else {
    value = options.ctx?.min.get(ref) ?? null;
  }
  if (value === null || value === undefined) {
    logger.warn(`[template-vars] ${kind} condition variable not found:`, ref);
    return false;
  }
  const expected = parseFloat(cmp.right.trim());
  if (!Number.isFinite(expected)) {
    logger.warn(`[template-vars] ${kind} condition invalid comparison value:`, cmp.right);
    return false;
  }
  return compareValues(String(value), cmp.operator, String(expected));
}

function evaluateVarSubCondition(rest: string, options: IfBlockEvalOptions): boolean {
  const logger = options.logger ?? NOOP_LOGGER;
  const expr = normalizeOperators(rest.trim());
  if (!expr) return false;
  const cmp = findTopLevelComparison(expr);
  const name = (cmp ? cmp.left : expr).trim().replace(/^(['"])(.*)\1$/, '$2');
  if (!options.ctx?.dbSql.has(name)) {
    logger.warn('[template-vars] var condition variable not found:', name);
    return false;
  }
  const value = options.ctx.dbSql.get(name)!;
  if (!cmp) return isTruthyValue(value);
  return compareValues(String(value), cmp.operator, cmp.right.trim());
}

function evaluateDbSubCondition(rest: string, options: IfBlockEvalOptions): boolean {
  const logger = options.logger ?? NOOP_LOGGER;
  if (!options.engine || !options.nameMapper || !options.ctx) {
    logger.warn('[template-vars] db condition requires engine, nameMapper, and ctx');
    return false;
  }
  const trimmed = rest.trim();
  if (!trimmed) return false;
  const fullExpr = trimmed.startsWith('db.') ? trimmed : `db.${trimmed}`;
  const cmp = findTopLevelComparison(fullExpr);
  const ormExpr = (cmp ? cmp.left : fullExpr).trim();
  const evalRes = executeOrmChain(ormExpr, {
    engine: options.engine,
    nameMapper: options.nameMapper,
    ctx: options.ctx,
    logger,
    rng: options.rng,
  });
  if (!evalRes.ok) {
    logger.warn('[template-vars] db condition failed:', evalRes.error);
    return false;
  }
  if (cmp) {
    return compareValues(String(evalRes.value), cmp.operator, cmp.right.trim());
  }
  return isTruthyValue(evalRes.value);
}

interface SqlTopLevelComparison {
  readonly index: number;
  readonly opLength: number;
  readonly operator: string;
  /** Top-level SQL clause the operator sits in (`SELECT` until `FROM` is seen). */
  readonly clause: string;
  /** Earlier top-level comparisons already seen within the same clause. */
  readonly earlierInClause: number;
  /** A top-level `AND`/`OR` appeared earlier within the same clause. */
  readonly connectiveBefore: boolean;
}

/**
 * Finds every comparison operator at paren/bracket depth 0 outside SQL
 * quotes (`''` doubling honored) and comments, tagged with the top-level
 * clause it sits in. Full-width operators are normalized to their ASCII
 * forms (`=`/`===` normalize to `==`).
 */
function findAllTopLevelSqlComparisons(sql: string): SqlTopLevelComparison[] {
  const fullWidthOps: ReadonlyArray<readonly [string, string]> = [
    ['\uFF1E\uFF1D', '>='],
    ['\u2265', '>='],
    ['\uFF1C\uFF1D', '<='],
    ['\u2266', '<='],
    ['\u2264', '<='],
    ['\u2260', '!='],
    ['\uFF1D\uFF1D', '=='],
    ['\uFF1E', '>'],
    ['\uFF1C', '<'],
    ['\uFF1D', '=='],
  ];
  const asciiOps = ['>=', '<=', '!=', '===', '==', '<>', '>', '<', '='] as const;
  const clauseKeywords: ReadonlySet<string> = new Set(['FROM', 'WHERE', 'HAVING', 'GROUP', 'ORDER', 'LIMIT']);
  const results: SqlTopLevelComparison[] = [];
  let quote: string | null = null;
  let depth = 0;
  let clause = 'SELECT';
  let comparisonsInClause = 0;
  let connectiveInClause = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i]!;
    if (quote) {
      if (ch === quote && sql[i - 1] !== '\\') {
        if (sql[i + 1] === quote) i += 1;
        else quote = null;
      }
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i + 2);
      i = nl < 0 ? sql.length : nl;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      const close = sql.indexOf('*/', i + 2);
      i = close < 0 ? sql.length : close + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(' || ch === '[') {
      depth += 1;
      continue;
    }
    if (ch === ')' || ch === ']') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 0) continue;
    if (/[A-Za-z_]/.test(ch)) {
      let wordEnd = i + 1;
      while (wordEnd < sql.length && /[A-Za-z0-9_]/.test(sql[wordEnd]!)) wordEnd += 1;
      const word = sql.slice(i, wordEnd).toUpperCase();
      if (clauseKeywords.has(word)) {
        clause = word;
        comparisonsInClause = 0;
        connectiveInClause = false;
      } else if (word === 'AND' || word === 'OR') {
        connectiveInClause = true;
      }
      i = wordEnd - 1;
      continue;
    }
    let matched: string | null = null;
    let normalized = '';
    for (const [fw, fwNorm] of fullWidthOps) {
      if (sql.startsWith(fw, i)) {
        matched = fw;
        normalized = fwNorm;
        break;
      }
    }
    if (!matched) {
      for (const op of asciiOps) {
        if (sql.startsWith(op, i)) {
          matched = op;
          normalized = op === '=' || op === '===' ? '==' : op;
          break;
        }
      }
    }
    if (matched) {
      results.push({
        index: i,
        opLength: matched.length,
        operator: normalized,
        clause,
        earlierInClause: comparisonsInClause,
        connectiveBefore: connectiveInClause,
      });
      comparisonsInClause += 1;
      i += matched.length - 1;
    }
  }
  return results;
}

/** True when `rhs` is a single literal/bare-word token suitable for `compareValues`. */
function isSimpleSqlComparisonRhs(rhsRaw: string): boolean {
  const rhs = rhsRaw.trim();
  if (!rhs) return false;
  if (/^'(?:[^']|'')*'$/.test(rhs) || /^"(?:[^"]|"")*"$/.test(rhs)) return true;
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(rhs)) return true;
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(rhs);
}

const SQL_QUERY_START_RE = /^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*\(?\s*(?:SELECT|WITH)\b/i;

function evaluateSqlSubCondition(rest: string, options: IfBlockEvalOptions): boolean {
  const logger = options.logger ?? NOOP_LOGGER;
  if (!options.engine || !options.nameMapper || !options.ctx) {
    logger.warn('[template-vars] sql condition requires engine, nameMapper, and ctx');
    return false;
  }
  const sqlOptions: DbSqlEvalOptions = {
    engine: options.engine,
    nameMapper: options.nameMapper,
    ctx: options.ctx,
    logger,
    rng: options.rng,
  };
  const trimmed = rest.trim();

  // Trailing-comparison form (`sql:SELECT ... > 1`): split the LAST
  // eligible top-level comparison whose LHS is a complete, executable SQL
  // query and whose RHS is a single literal token, then compare via
  // `compareValues`. Eligibility by clause keeps genuine SQL comparisons
  // intact:
  // - `FROM`/`LIMIT`: a comparison there can only be the trailing one
  //   (`FROM t > 1`, `LIMIT 1 > 0`) — always eligible.
  // - `WHERE`/`HAVING`: only a chained comparison (an earlier comparison in
  //   the same clause, with no `AND`/`OR` in between) is trailing
  //   (`WHERE row_id = 1 > 50`, `WHERE hp > 50 == 1`); a lone
  //   `WHERE hp > 50` belongs to the SQL and keeps whole-SQL truthiness.
  // - `SELECT`/`GROUP`/`ORDER`: never trailing.
  const candidates = findAllTopLevelSqlComparisons(trimmed);
  const isEligibleTrailing = (cand: SqlTopLevelComparison): boolean => {
    if (cand.clause === 'FROM' || cand.clause === 'LIMIT') return true;
    if (cand.clause === 'WHERE' || cand.clause === 'HAVING') {
      return cand.earlierInClause > 0 && !cand.connectiveBefore;
    }
    return false;
  };
  for (let c = candidates.length - 1; c >= 0; c -= 1) {
    const cand = candidates[c]!;
    if (!isEligibleTrailing(cand)) continue;
    const lhs = trimmed.slice(0, cand.index).trim();
    const rhs = trimmed
      .slice(cand.index + cand.opLength)
      .trim()
      .replace(/;+\s*$/, '');
    if (!lhs || !isSimpleSqlComparisonRhs(rhs)) continue;
    if (!SQL_QUERY_START_RE.test(lhs)) continue;
    const lhsRes = executeRawReadOnlySql(lhs, sqlOptions);
    if (!lhsRes.ok) continue;
    return compareValues(lhsRes.value, cand.operator, rhs);
  }

  const evalRes = executeRawReadOnlySql(trimmed, sqlOptions);
  if (!evalRes.ok) {
    logger.warn('[template-vars] sql condition failed:', evalRes.error);
    return false;
  }
  return isTruthyValue(evalRes.value);
}

function evaluateExistence(rest: string, options: IfBlockEvalOptions): boolean {
  const { seedText, plotText } = seedTextsOf(options);
  const expr = rest.trim();
  if (!expr) return false;
  const prefixMatch = expr.match(/^(seed|keyword|regex|cell|random|calc|max|min|db|sql|v|var)\s*:\s*([\s\S]*)$/i);
  if (!prefixMatch) {
    return evaluateSeedExpression(expr, seedText, plotText);
  }
  const prefix = prefixMatch[1]!.toLowerCase();
  const inner = prefixMatch[2]!.trim();

  if (prefix === 'seed' || prefix === 'keyword') {
    return evaluateSeedExpression(inner, seedText, plotText);
  }
  if (prefix === 'regex') {
    return evaluateRegexCondition(inner, options);
  }
  if (prefix === 'cell') {
    const path = inner.replace(/^cell:/i, '').trim();
    const parts = path.split('/').map(p => p.trim()).filter(Boolean);
    if (parts.length === 3) {
      const lookup = lookupCellValue(options.catalog, parts[0]!, parts[1]!, parts[2]!);
      return lookup.found && lookup.value.trim() !== '';
    }
    if (parts.length === 2) {
      const sheet = findSheetByName(options.catalog, parts[0]!);
      if (!sheet) return false;
      const header = sheet.content[0] ?? [];
      if (header.some(h => String(h ?? '').trim() === parts[1])) return true;
      return sheet.content.slice(1).some(row => Array.isArray(row) && row.some(c => String(c ?? '').trim() === parts[1]));
    }
    return false;
  }
  if (prefix === 'v' || prefix === 'var') {
    const cmp = findTopLevelComparison(inner);
    const name = (cmp ? cmp.left : inner).trim().replace(/^(['"])(.*)\1$/, '$2');
    const value = options.ctx?.dbSql.get(name);
    return value !== undefined && !(typeof value === 'string' && value === '');
  }
  if (prefix === 'random' || prefix === 'calc' || prefix === 'max' || prefix === 'min') {
    const cmp = findTopLevelComparison(inner);
    const name = (cmp ? cmp.left : inner).trim().replace(/^(['"])(.*)\1$/, '$2');
    const map =
      prefix === 'random' ? options.ctx?.random
      : prefix === 'calc' ? options.ctx?.calc
      : prefix === 'max' ? options.ctx?.max
      : options.ctx?.min;
    return map?.has(name) ?? false;
  }
  if (prefix === 'db') {
    if (!options.engine || !options.nameMapper || !options.ctx) return false;
    const fullExpr = inner.startsWith('db.') ? inner : `db.${inner}`;
    const evalRes = executeOrmChain(fullExpr, {
      engine: options.engine,
      nameMapper: options.nameMapper,
      ctx: options.ctx,
      logger: options.logger ?? NOOP_LOGGER,
      rng: options.rng,
    });
    return evalRes.ok && evalRes.value !== '' && evalRes.value !== 0 && evalRes.value !== false;
  }
  if (prefix === 'sql') {
    if (!options.engine || !options.nameMapper || !options.ctx) return false;
    const evalRes = executeRawReadOnlySql(inner, {
      engine: options.engine,
      nameMapper: options.nameMapper,
      ctx: options.ctx,
      logger: options.logger ?? NOOP_LOGGER,
      rng: options.rng,
    });
    return evalRes.ok && evalRes.value !== '';
  }
  return false;
}

function isBareComparisonCandidate(expression: string): boolean {
  const cmp = findTopLevelComparison(normalizeOperators(expression));
  if (!cmp) return false;
  const left = cmp.left.trim();
  const right = cmp.right.trim();
  if (!left || !right) return false;
  const isQuoted = (s: string): boolean => /^(['"]).*\1$/.test(s);
  const isNumericToken = (s: string): boolean => /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(s);
  return isQuoted(left) || isQuoted(right) || (isNumericToken(left) && isNumericToken(right)) || isNumericToken(left);
}

function evaluateSubConditionCore(subCondition: string, options: IfBlockEvalOptions): boolean {
  const trimmed = subCondition.trim();
  if (!trimmed) return false;
  const { seedText, plotText } = seedTextsOf(options);
  const prefixMatch = trimmed.match(/^(seed|keyword|regex|cell|random|calc|max|min|db|sql|v|var|exists|empty)\s*:\s*([\s\S]*)$/i);
  if (prefixMatch) {
    const prefix = prefixMatch[1]!.toLowerCase();
    const rest = prefixMatch[2]!;
    switch (prefix) {
      case 'seed':
      case 'keyword':
        return evaluateSeedExpression(rest, seedText, plotText);
      case 'regex':
        return evaluateRegexCondition(rest, options);
      case 'cell':
        return evaluateCellExpression(rest, options.catalog);
      case 'random':
      case 'calc':
      case 'max':
      case 'min':
        return evaluateNumericSubCondition(rest, prefix, options);
      case 'v':
      case 'var':
        return evaluateVarSubCondition(rest, options);
      case 'db':
        return evaluateDbSubCondition(rest, options);
      case 'sql':
        return evaluateSqlSubCondition(rest, options);
      case 'exists':
        return evaluateExistence(rest, options);
      case 'empty':
        return !evaluateExistence(rest, options);
      default:
        return false;
    }
  }
  if (isBareComparisonCandidate(trimmed)) {
    const cmp = findTopLevelComparison(normalizeOperators(trimmed))!;
    return compareValues(cmp.left, cmp.operator, cmp.right);
  }
  return evaluateSeedExpression(trimmed, seedText, plotText);
}

function evaluateSubCondition(subCondition: string, options: IfBlockEvalOptions): boolean {
  const trimmed = subCondition.trim();
  if (!trimmed) return false;
  let negated = false;
  let actual = trimmed;
  if (actual.startsWith('!') && !actual.startsWith('!=')) {
    negated = true;
    actual = actual.slice(1).trim();
  }
  const result = evaluateSubConditionCore(actual, options);
  return negated ? !result : result;
}

/**
 * Legacy unified `cond` expression engine (safe recursive descent, no `eval`).
 * Grammar: `,`/`||` (OR) binds loosest, then `&`/`&&` (AND), then `!` and
 * parentheses. Sub-conditions carry prefixes: `seed:`/`keyword:`, `regex:`,
 * `cell:`, `random:` (incl. inline `random:min-max`), `calc:`/`max:`/`min:`,
 * `v:`/`var:`, `db:`, `sql:`, `exists:`/`empty:`. Unprefixed sub-conditions
 * fall back to seed-keyword matching, as in the legacy implementation.
 */
export function evaluateCondExpression(expression: string, options: IfBlockEvalOptions = {}): boolean {
  const opts = normalizeIfOptions(options);
  if (!expression || typeof expression !== 'string') return false;
  const logger = opts.logger ?? NOOP_LOGGER;
  const expr = opts.ctx ? opts.ctx.replaceVarReferences(expression.trim()) : expression.trim();
  if (!expr) return false;

  let pos = 0;
  let depth = 0;

  const skipWhitespace = (): void => {
    while (pos < expr.length && /\s/.test(expr[pos]!)) pos += 1;
  };

  const parseOrExpr = (): boolean => {
    skipWhitespace();
    let result = parseAndExpr();
    while (pos < expr.length) {
      skipWhitespace();
      if (expr.startsWith('||', pos)) {
        pos += 2;
      } else if (expr[pos] === ',') {
        pos += 1;
      } else {
        break;
      }
      skipWhitespace();
      const right = parseAndExpr();
      result = result || right;
    }
    return result;
  };

  const parseAndExpr = (): boolean => {
    skipWhitespace();
    let result = parsePrimary();
    while (pos < expr.length) {
      skipWhitespace();
      if (expr.startsWith('&&', pos)) {
        pos += 2;
      } else if (expr[pos] === '&') {
        pos += 1;
      } else {
        break;
      }
      skipWhitespace();
      const right = parsePrimary();
      result = result && right;
    }
    return result;
  };

  const parsePrimary = (): boolean => {
    skipWhitespace();
    if (pos >= expr.length) return false;

    let isNegated = false;
    if (expr[pos] === '!' && expr[pos + 1] !== '=') {
      isNegated = true;
      pos += 1;
      skipWhitespace();
    }

    if (expr[pos] === '(') {
      if (depth > 200) return false;
      pos += 1;
      depth += 1;
      const result = parseOrExpr();
      depth -= 1;
      skipWhitespace();
      if (expr[pos] === ')') pos += 1;
      return isNegated ? !result : result;
    }

    let subCond = '';
    let parenDepth = 0;
    let quote: string | null = null;
    while (pos < expr.length) {
      const ch = expr[pos]!;
      if (quote) {
        subCond += ch;
        const prev = expr[pos - 1];
        pos += 1;
        if (ch === quote && prev !== '\\') {
          if (expr[pos] === quote) {
            subCond += quote;
            pos += 1;
          } else {
            quote = null;
          }
        }
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        quote = ch;
        subCond += ch;
        pos += 1;
      } else if (ch === '(') {
        parenDepth += 1;
        subCond += ch;
        pos += 1;
      } else if (ch === ')') {
        if (parenDepth > 0) {
          parenDepth -= 1;
          subCond += ch;
          pos += 1;
        } else {
          break;
        }
      } else if (parenDepth === 0 && (ch === '&' || ch === ',')) {
        break;
      } else if (parenDepth === 0 && ch === '|' && expr[pos + 1] === '|') {
        break;
      } else {
        subCond += ch;
        pos += 1;
      }
    }

    const result = evaluateSubCondition(subCond, opts);
    return isNegated ? !result : result;
  };

  try {
    const result = parseOrExpr();
    skipWhitespace();
    return result;
  } catch (error) {
    logger.warn('[template-vars] evaluateCondExpression failed:', error, 'expression:', expression);
    return false;
  }
}

function evaluateConditionString(
  kind: string | null,
  expression: string,
  options: IfBlockEvalOptions,
): boolean {
  const opts = normalizeIfOptions(options);
  const ctx = opts.ctx;
  const resolvedExpr = ctx ? ctx.replaceVarReferences(expression.trim()) : expression.trim();
  if (!resolvedExpr) return false;

  const effectiveKind = (kind || '').toLowerCase();
  const { seedText, plotText } = seedTextsOf(opts);

  if (effectiveKind === 'keyword' || effectiveKind === 'seed') {
    return evaluateSeedExpression(resolvedExpr, seedText, plotText);
  }

  if (effectiveKind === 'regex') {
    return evaluateRegexCondition(resolvedExpr, opts);
  }

  if (effectiveKind === 'cell') {
    const cmp = findTopLevelComparison(normalizeOperators(resolvedExpr));
    if (cmp) {
      return evaluateCellExpression(resolvedExpr, opts.catalog);
    }
    const path = resolvedExpr.replace(/^cell:/i, '').trim();
    const parts = path.split('/').map(p => p.trim()).filter(Boolean);
    if (parts.length === 3) {
      const lookup = lookupCellValue(opts.catalog, parts[0]!, parts[1]!, parts[2]!);
      return lookup.found ? isTruthyValue(lookup.value) : false;
    }
    if (parts.length === 2) {
      const sheet = findSheetByName(opts.catalog, parts[0]!);
      if (!sheet) return false;
      const header = sheet.content[0] ?? [];
      if (header.some(h => String(h ?? '').trim() === parts[1])) return true;
      return sheet.content.slice(1).some(row => Array.isArray(row) && row.some(c => String(c ?? '').trim() === parts[1]));
    }
    return false;
  }

  if (effectiveKind === 'db') {
    return evaluateDbSubCondition(resolvedExpr, opts);
  }

  if (effectiveKind === 'sql') {
    return evaluateSqlSubCondition(resolvedExpr, opts);
  }

  if (effectiveKind === 'cond') {
    return evaluateCondExpression(resolvedExpr, opts);
  }

  if (
    effectiveKind === 'v' || effectiveKind === 'var' ||
    effectiveKind === 'random' || effectiveKind === 'calc' ||
    effectiveKind === 'max' || effectiveKind === 'min' ||
    effectiveKind === 'exists' || effectiveKind === 'empty'
  ) {
    return evaluateSubCondition(`${effectiveKind}:${resolvedExpr}`, opts);
  }

  // Infer condition kind for unprefixed `[if ...]` syntax
  if (resolvedExpr.startsWith('!')) {
    const rest = resolvedExpr.slice(1).trim();
    if (
      /^(seed|keyword|regex|cell|db|sql|cond|v|var|random|calc|max|min|exists|empty)\s*:/i.test(rest) ||
      rest.startsWith('db.') ||
      rest.startsWith('(')
    ) {
      return evaluateCondExpression(resolvedExpr, opts);
    }
  }
  const prefixMatch = resolvedExpr.match(/^(seed|keyword|regex|cell|db|sql|cond|v|var|random|calc|max|min|exists|empty)\s*:\s*([\s\S]+)$/i);
  if (prefixMatch) {
    const prefix = prefixMatch[1]!.toLowerCase();
    const rest = prefixMatch[2]!;
    if (prefix === 'cond') {
      return evaluateCondExpression(rest, opts);
    }
    if (
      prefix === 'v' || prefix === 'var' || prefix === 'random' || prefix === 'calc' ||
      prefix === 'max' || prefix === 'min' || prefix === 'exists' || prefix === 'empty'
    ) {
      return evaluateCondExpression(resolvedExpr, opts);
    }
    return evaluateConditionString(prefix, rest, opts);
  }
  if (resolvedExpr.startsWith('db.')) {
    return evaluateConditionString('db', resolvedExpr, opts);
  }
  if (/^\/.+\/[dgimsuvy]*$/s.test(resolvedExpr)) {
    return evaluateConditionString('regex', resolvedExpr, opts);
  }
  if (isBareComparisonCandidate(resolvedExpr)) {
    return evaluateCondExpression(resolvedExpr, opts);
  }
  return evaluateSeedExpression(resolvedExpr, seedText, plotText);
}

interface IfSyntaxSpec {
  readonly openRe: RegExp;
  readonly elseRe: RegExp;
  readonly closeRe: RegExp;
}

const BRACKET_IF_SYNTAX: IfSyntaxSpec = {
  openRe: /\[if\s+([^\]]+)\]/i,
  elseRe: /\[else\]/i,
  closeRe: /\[\/if\]/i,
};

const ANGLE_IF_SYNTAX: IfSyntaxSpec = {
  openRe: /<if\s+(seed|cell|cond|db|sql|keyword|regex|var|random|calc|max|min|exists|empty)\s*=\s*"([^"]*)"\s*>/i,
  elseRe: /<else>/i,
  closeRe: /<\/if>/i,
};

function evaluateIfBlocksForSyntax(
  text: string,
  syntax: IfSyntaxSpec,
  isBracket: boolean,
  options: IfBlockEvalOptions,
  depth: number,
): string {
  const maxDepth =
    options.maxNestingDepth !== undefined && Number.isFinite(options.maxNestingDepth) && options.maxNestingDepth >= 0
      ? Math.floor(options.maxNestingDepth)
      : 10;
  if (depth > maxDepth) {
    (options.logger ?? NOOP_LOGGER).warn(`[template-vars] exceeded max if nesting depth (${maxDepth})`);
    return text;
  }

  let result = '';
  let cursor = 0;

  while (cursor < text.length) {
    const remaining = text.slice(cursor);
    const openMatch = remaining.match(syntax.openRe);
    if (!openMatch || openMatch.index === undefined) {
      result += remaining;
      break;
    }

    const openStart = cursor + openMatch.index;
    const openEnd = openStart + openMatch[0].length;
    result += text.slice(cursor, openStart);

    const kind = isBracket ? null : openMatch[1]!;
    const expr = isBracket ? openMatch[1]! : openMatch[2]!;

    // Scan forward for matching close tag and top-level else tag
    let nesting = 1;
    let scan = openEnd;
    let topElseStart = -1;
    let topElseEnd = -1;
    let closeStart = -1;
    let closeEnd = -1;

    while (scan < text.length && nesting > 0) {
      const rest = text.slice(scan);
      const nextOpen = rest.match(syntax.openRe);
      const nextClose = rest.match(syntax.closeRe);
      const nextElse = nesting === 1 ? rest.match(syntax.elseRe) : null;

      const candidates: Array<{ type: 'open' | 'close' | 'else'; start: number; end: number }> = [];
      if (nextOpen && nextOpen.index !== undefined) {
        candidates.push({ type: 'open', start: scan + nextOpen.index, end: scan + nextOpen.index + nextOpen[0].length });
      }
      if (nextClose && nextClose.index !== undefined) {
        candidates.push({ type: 'close', start: scan + nextClose.index, end: scan + nextClose.index + nextClose[0].length });
      }
      if (nextElse && nextElse.index !== undefined) {
        candidates.push({ type: 'else', start: scan + nextElse.index, end: scan + nextElse.index + nextElse[0].length });
      }

      if (candidates.length === 0) break;
      candidates.sort((a, b) => a.start - b.start);
      const nearest = candidates[0]!;

      if (nearest.type === 'open') {
        nesting += 1;
        scan = nearest.end;
      } else if (nearest.type === 'else') {
        if (topElseStart < 0) {
          topElseStart = nearest.start;
          topElseEnd = nearest.end;
        }
        scan = nearest.end;
      } else {
        nesting -= 1;
        if (nesting === 0) {
          closeStart = nearest.start;
          closeEnd = nearest.end;
        } else {
          scan = nearest.end;
        }
      }
    }

    if (closeStart < 0) {
      // Unclosed if block — leave opening tag untouched and continue scanning
      result += openMatch[0];
      cursor = openEnd;
      continue;
    }

    const trueBranch = topElseStart >= 0 ? text.slice(openEnd, topElseStart) : text.slice(openEnd, closeStart);
    const falseBranch = topElseStart >= 0 ? text.slice(topElseEnd, closeStart) : '';

    const conditionMet = evaluateConditionString(kind, expr, options);
    const selected = conditionMet ? trueBranch : falseBranch;
    const withVars = options.ctx ? options.ctx.replaceVarReferences(selected) : selected;
    result += evaluateIfBlocksForSyntax(withVars, syntax, isBracket, options, depth + 1);
    cursor = closeEnd;
  }

  return result;
}

/**
 * Recursively evaluates conditional template blocks supporting both
 * `[if ...][else][/if]` and legacy `<if type="...">...<else>...</if>` syntaxes.
 */
export function evaluateIfBlocks(
  text: string,
  options: IfBlockEvalOptions = {},
): string {
  if (!text) return '';
  const normalized = normalizeIfOptions(options);
  let output = evaluateIfBlocksForSyntax(text, BRACKET_IF_SYNTAX, true, normalized, 0);
  output = evaluateIfBlocksForSyntax(output, ANGLE_IF_SYNTAX, false, normalized, 0);
  return output;
}
