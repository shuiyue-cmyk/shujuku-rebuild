/**
 * core/sheet-identity.ts — Deterministic sheet keys, physical SQLite table names,
 * and column SQL identifier mapping.
 *
 * Full semantic parity with legacy sheet-identity.ts + sql-identifier-mapper.ts.
 * Pure functions only — zero global mutable memo or counter state.
 */

import { pinyin } from 'pinyin-pro';
import { isSheetKey, type TableCatalog, type TableSheet } from './table-model';

export const SHEET_KEY_ALGORITHM_VERSION = 1;
export const MAX_SHEET_SLUG_LENGTH = 48;
export const PHYSICAL_TABLE_NAME_ALGORITHM_VERSION = 1;
export const MAX_PHYSICAL_TABLE_NAME_LENGTH = 48;
export const RESERVED_TABLE_PREFIXES: readonly string[] = ['sqlite_', '_acu_', '_udb_'];

// ─── Types ──────────────────────────────────────────────────────────────────

export interface SheetNameDiagnostic {
  readonly code: 'empty_name' | 'duplicate_canonical_name' | 'duplicate_sheet_key';
  readonly index: number;
  readonly originalName: string;
  readonly canonicalName: string;
  readonly candidateKey: string | null;
  readonly conflictsWithIndex?: number;
}

export interface ExistingSheetIdentity {
  readonly canonicalName: string;
  readonly sheetKey: string;
}

export interface StableSheetKeyAllocationOptions {
  /** Persisted identities are immutable: allocation may not rewrite their keys. */
  readonly existing?: readonly ExistingSheetIdentity[];
}

export interface StableSheetKeyAllocation {
  readonly keys: Array<string | null>;
  readonly diagnostics: SheetNameDiagnostic[];
}

export interface PhysicalTableNameCollision {
  readonly physicalTableName: string;
  readonly sheetKeys: string[];
  readonly sheetNames: string[];
  readonly reason: 'identity_merge_failed' | 'homophone_distinct_names';
}

export class PhysicalTableNameCollisionError extends Error {
  readonly collisions: PhysicalTableNameCollision[];

  constructor(collisions: PhysicalTableNameCollision[]) {
    const detail = collisions
      .map(c => `「${c.physicalTableName}」← ${c.sheetNames.map((name, i) => `「${name}」(${c.sheetKeys[i]})`).join(' / ')}`)
      .join('；');
    const hasIdentityMergeFailure = collisions.some(c => c.reason === 'identity_merge_failed');
    super(
      hasIdentityMergeFailure
        ? `SQLite physical table name collision: identical canonical names retained under multiple keys (identity merge incomplete): ${detail}`
        : `SQLite physical table name collision: distinct sheet names resolve to the same slug (rename one table): ${detail}`,
    );
    this.name = 'PhysicalTableNameCollisionError';
    this.collisions = collisions;
  }
}

export interface SqlColumnMapping {
  readonly index: number;
  readonly displayName: string;
  readonly canonicalName: string;
  readonly sqlName: string;
  readonly isRowId: boolean;
}

export interface SqlIdentifierDiagnostic {
  readonly code:
    | 'empty_column_name'
    | 'duplicate_canonical_column_name'
    | 'missing_row_id'
    | 'misplaced_row_id';
  readonly index: number;
  readonly originalName: string;
  readonly normalizedDisplayName: string;
  readonly canonicalName: string;
  readonly candidateSqlName: string | null;
  readonly conflictsWithIndex?: number;
}

export interface SqlColumnMappingResult {
  readonly mappings: SqlColumnMapping[];
  readonly diagnostics: SqlIdentifierDiagnostic[];
}

// ─── Reserved SQLite Keywords ───────────────────────────────────────────────

export const SQLITE_RESERVED_IDENTIFIERS: ReadonlySet<string> = new Set([
  'abort', 'action', 'add', 'after', 'all', 'alter', 'analyze', 'and', 'as', 'asc', 'attach',
  'autoincrement', 'before', 'begin', 'between', 'by', 'cascade', 'case', 'cast', 'check',
  'collate', 'column', 'commit', 'conflict', 'constraint', 'create', 'cross', 'current_date',
  'current', 'current_time', 'current_timestamp', 'database', 'default', 'deferrable', 'deferred', 'delete',
  'desc', 'detach', 'distinct', 'drop', 'each', 'else', 'end', 'escape', 'except', 'exclude',
  'exclusive', 'exists', 'explain', 'fail', 'filter', 'first', 'following', 'for', 'foreign',
  'from', 'full', 'generated', 'glob', 'group', 'groups', 'having', 'if', 'ignore', 'immediate', 'in',
  'index', 'indexed', 'initially', 'inner', 'insert', 'instead', 'intersect', 'into', 'is',
  'isnull', 'join', 'key', 'last', 'left', 'like', 'limit', 'match', 'materialized', 'natural', 'no', 'not',
  'nothing', 'notnull', 'null', 'nulls', 'of', 'offset', 'on', 'or', 'order', 'others', 'outer',
  'over', 'partition', 'plan', 'pragma', 'preceding', 'primary', 'query', 'raise', 'range',
  'recursive', 'references', 'regexp', 'reindex', 'release', 'rename', 'replace', 'restrict',
  'returning', 'right', 'rollback', 'row', 'rowid', 'rows', 'savepoint', 'select', 'set', 'table', 'temp',
  'temporary', 'then', 'ties', 'to', 'transaction', 'trigger', 'unbounded', 'union', 'unique',
  'update', 'using', 'vacuum', 'values', 'view', 'virtual', 'when', 'where', 'window', 'with',
  'without',
]);

// ─── Canonicalization & Slugs ───────────────────────────────────────────────

/** Comparison-only normalization. Never write this value back to the display name. */
export function canonicalizeDisplayName(value: unknown): string {
  return String(value ?? '')
    .normalize('NFKC')
    .trim()
    .replace(/\s+/g, ' ')
    .toLocaleLowerCase('en-US');
}

/** Converts a display name to a deterministic ASCII slug via `pinyin-pro`. */
export function toAsciiSlug(displayName: unknown, maxLength = MAX_SHEET_SLUG_LENGTH): string {
  const canonical = canonicalizeDisplayName(displayName);
  if (!canonical) return '';

  const romanized = pinyin(canonical, {
    toneType: 'none',
    traditional: true,
    v: true,
    separator: '_',
    nonZh: 'consecutive',
  });

  return romanized
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, Math.max(1, maxLength))
    .replace(/_+$/g, '');
}

/** Returns an unreserved candidate key only; callers must allocate before persisting. */
export function buildStableSheetKeyCandidate(displayName: unknown): string | null {
  const slug = toAsciiSlug(displayName);
  return slug ? `sheet_${slug}` : null;
}

// ─── Stable Sheet Key Allocation ────────────────────────────────────────────

function truncateForHash(slug: string): string {
  return slug.slice(0, Math.max(1, MAX_SHEET_SLUG_LENGTH - 11)).replace(/_+$/g, '') || 'sheet';
}

function stableHash(value: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const char of value) {
    hash ^= BigInt(char.codePointAt(0)!);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0').slice(0, 10);
}

/**
 * Allocates stable `sheet_*` keys for display names while preserving supplied
 * persisted identities verbatim. Colliding slugs receive a canonical-name hash
 * so new-key selection is input-order independent.
 */
export function allocateStableSheetKeys(
  names: readonly unknown[],
  options: StableSheetKeyAllocationOptions = {},
): StableSheetKeyAllocation {
  const canonicalNames = names.map(canonicalizeDisplayName);
  const slugs = names.map(name => toAsciiSlug(name));
  const diagnostics: SheetNameDiagnostic[] = [];
  const firstCanonicalIndex = new Map<string, number>();
  const slugGroups = new Map<string, number[]>();
  const existingByCanonicalName = new Map<string, string>();
  const reservedKeys = new Set<string>();

  for (const existing of options.existing ?? []) {
    const canonicalName = canonicalizeDisplayName(existing.canonicalName);
    const sheetKey = String(existing.sheetKey ?? '');
    if (canonicalName && sheetKey) {
      existingByCanonicalName.set(canonicalName, sheetKey);
    }
    if (sheetKey) {
      reservedKeys.add(sheetKey.toLowerCase());
    }
  }

  for (let index = 0; index < canonicalNames.length; index += 1) {
    const canonicalName = canonicalNames[index]!;
    const slug = slugs[index]!;
    const originalName = String(names[index] ?? '');
    if (!canonicalName || !slug) {
      diagnostics.push({
        code: 'empty_name',
        index,
        originalName,
        canonicalName,
        candidateKey: null,
      });
      continue;
    }
    const firstIndex = firstCanonicalIndex.get(canonicalName);
    if (firstIndex === undefined) {
      firstCanonicalIndex.set(canonicalName, index);
    } else {
      diagnostics.push({
        code: 'duplicate_canonical_name',
        index,
        originalName,
        canonicalName,
        candidateKey: null,
        conflictsWithIndex: firstIndex,
      });
    }
    const group = slugGroups.get(slug) ?? [];
    group.push(index);
    slugGroups.set(slug, group);
  }

  const keys: Array<string | null> = slugs.map((slug, index) => {
    const canonicalName = canonicalNames[index]!;
    if (!slug || !canonicalName) return null;
    const existingKey = existingByCanonicalName.get(canonicalName);
    if (existingKey) return existingKey;
    const group = slugGroups.get(slug) ?? [];
    const bareKey = `sheet_${slug}`;
    if (group.length === 1 && !reservedKeys.has(bareKey.toLowerCase())) {
      return bareKey;
    }
    return `sheet_${truncateForHash(slug)}_${stableHash(canonicalName)}`;
  });

  const firstKeyIndex = new Map<string, number>();
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index];
    if (!key) continue;
    const canonicalName = canonicalNames[index]!;
    const firstIndex = firstKeyIndex.get(key);
    if (firstIndex === undefined) {
      firstKeyIndex.set(key, index);
    } else {
      diagnostics.push({
        code: 'duplicate_sheet_key',
        index,
        originalName: String(names[index] ?? ''),
        canonicalName,
        candidateKey: key,
        conflictsWithIndex: firstIndex,
      });
    }
    if (!existingByCanonicalName.has(canonicalName) && reservedKeys.has(key.toLowerCase())) {
      diagnostics.push({
        code: 'duplicate_sheet_key',
        index,
        originalName: String(names[index] ?? ''),
        canonicalName,
        candidateKey: key,
      });
    }
  }

  return { keys, diagnostics };
}

// ─── Physical Table Name Resolution ─────────────────────────────────────────

function extractSheetName(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && 'name' in value) {
    const name = (value as { name?: unknown }).name;
    return typeof name === 'string' ? name : undefined;
  }
  return undefined;
}

/**
 * Resolves a single sheet's deterministic SQLite physical table name from its
 * display name (or sheet object) and `sheetKey`. Prefixes reserved or numeric
 * identifiers with `table_`.
 */
export function resolvePhysicalTableName(
  name: string | Pick<TableSheet, 'name'> | null | undefined,
  sheetKey: string,
): string {
  const displayName = extractSheetName(name);
  const displaySlug = toAsciiSlug(displayName).replace(/_/g, '');
  const keySlug = displaySlug
    ? ''
    : toAsciiSlug(String(sheetKey || '').replace(/^sheet_/, '')).replace(/_/g, '');

  let candidate = (displaySlug || keySlug || 'sheet').slice(0, MAX_PHYSICAL_TABLE_NAME_LENGTH);
  const lower = candidate.toLowerCase();
  const rawLower = (displayName ?? String(sheetKey || '').replace(/^sheet_/, '')).trim().toLowerCase();
  if (
    /^[0-9]/.test(candidate) ||
    RESERVED_TABLE_PREFIXES.some(prefix => lower.startsWith(prefix) || rawLower.startsWith(prefix))
  ) {
    candidate = `table_${candidate}`;
  }
  return candidate.slice(0, MAX_PHYSICAL_TABLE_NAME_LENGTH) || 'table_sheet';
}

function buildCollision(
  physicalTableName: string,
  sheetKeys: string[],
  sheetNames: string[],
): PhysicalTableNameCollision {
  const canonicalNames = sheetNames.map(canonicalizeDisplayName);
  const allSame = canonicalNames.length > 0 && canonicalNames.every(n => n === canonicalNames[0]);
  return {
    physicalTableName,
    sheetKeys,
    sheetNames,
    reason: allSame ? 'identity_merge_failed' : 'homophone_distinct_names',
  };
}

/**
 * Detects physical table name collisions across all `sheet_*` entries without throwing.
 */
export function detectPhysicalTableNameCollisions(
  sheets: TableCatalog | Record<string, unknown>,
): PhysicalTableNameCollision[] {
  const record = sheets as Record<string, unknown>;
  const sortedKeys = Object.keys(record).filter(isSheetKey).sort();
  const ownerByLower = new Map<string, { sheetKey: string; base: string; sheetName: string }>();
  const grouped = new Map<string, { physicalTableName: string; sheetKeys: string[]; sheetNames: string[] }>();

  for (const sheetKey of sortedKeys) {
    const rawSheet = record[sheetKey];
    const displayName = extractSheetName(rawSheet);
    const base = resolvePhysicalTableName(displayName, sheetKey);
    const lower = base.toLowerCase();
    const sheetName = displayName || sheetKey;
    const owner = ownerByLower.get(lower);
    if (!owner) {
      ownerByLower.set(lower, { sheetKey, base, sheetName });
      continue;
    }
    if (owner.sheetKey === sheetKey) continue;
    const existing = grouped.get(lower) ?? {
      physicalTableName: owner.base,
      sheetKeys: [owner.sheetKey],
      sheetNames: [owner.sheetName],
    };
    existing.sheetKeys.push(sheetKey);
    existing.sheetNames.push(sheetName);
    grouped.set(lower, existing);
  }

  return [...grouped.values()].map(entry =>
    buildCollision(entry.physicalTableName, entry.sheetKeys, entry.sheetNames),
  );
}

/** Startup guard: throws `PhysicalTableNameCollisionError` if any collision exists. */
export function assertNoPhysicalTableNameCollision(
  sheets: TableCatalog | Record<string, unknown>,
): void {
  const collisions = detectPhysicalTableNameCollisions(sheets);
  if (collisions.length > 0) {
    throw new PhysicalTableNameCollisionError(collisions);
  }
}

/**
 * Resolves all `sheet_*` keys in `sheets` to deterministic physical SQLite table names.
 * Throws fail-loud `PhysicalTableNameCollisionError` on any collision.
 */
export function resolvePhysicalTableNames(
  sheets: TableCatalog | Record<string, unknown>,
): Map<string, string> {
  const record = sheets as Record<string, unknown>;
  const sortedKeys = Object.keys(record).filter(isSheetKey).sort();
  const result = new Map<string, string>();
  const ownerByLower = new Map<string, { sheetKey: string; sheetName: string }>();
  const collisions: PhysicalTableNameCollision[] = [];

  for (const sheetKey of sortedKeys) {
    const rawSheet = record[sheetKey];
    const displayName = extractSheetName(rawSheet);
    const base = resolvePhysicalTableName(displayName, sheetKey);
    const lower = base.toLowerCase();
    const sheetName = displayName || sheetKey;
    const owner = ownerByLower.get(lower);
    if (owner && owner.sheetKey !== sheetKey) {
      collisions.push(buildCollision(base, [owner.sheetKey, sheetKey], [owner.sheetName, sheetName]));
      continue;
    }
    ownerByLower.set(lower, { sheetKey, sheetName });
    result.set(sheetKey, base);
  }

  if (collisions.length > 0) {
    throw new PhysicalTableNameCollisionError(collisions);
  }
  return result;
}

export function getPhysicalTableNameFromResolvedMap(
  resolved: ReadonlyMap<string, string>,
  sheetKey: string,
): string {
  const physicalName = resolved.get(sheetKey);
  if (!physicalName) {
    throw new Error(`Unable to resolve SQLite physical table name for sheet: ${sheetKey}`);
  }
  return physicalName;
}

export function getPhysicalTableNameForSheet(
  sheets: TableCatalog | Record<string, unknown>,
  sheetKey: string,
): string {
  return getPhysicalTableNameFromResolvedMap(resolvePhysicalTableNames(sheets), sheetKey);
}

export interface PhysicalTableNameResolver {
  get(sheetKey: string): string;
  readonly resolved: ReadonlyMap<string, string> | null;
}

/** Lazy whole-catalog physical table name resolver for hot loops. */
export function createPhysicalTableNameResolver(
  sheets: TableCatalog | Record<string, unknown>,
): PhysicalTableNameResolver {
  let resolved: ReadonlyMap<string, string> | null = null;
  return {
    get(sheetKey: string): string {
      if (!resolved) resolved = resolvePhysicalTableNames(sheets);
      return getPhysicalTableNameFromResolvedMap(resolved, sheetKey);
    },
    get resolved(): ReadonlyMap<string, string> | null {
      return resolved;
    },
  };
}

// ─── Column Identifier Mapping ──────────────────────────────────────────────

function reserveRowId(usedSqlNames: Set<string>, index: number): string {
  if (index === 0 && !usedSqlNames.has('row_id')) {
    usedSqlNames.add('row_id');
    return 'row_id';
  }
  return reserveSqlName('row_id', usedSqlNames);
}

function reserveSqlName(baseName: string, usedSqlNames: Set<string>): string {
  let candidate = baseName;
  let suffix = 2;
  while (usedSqlNames.has(candidate.toLowerCase())) {
    candidate = `${baseName}_${suffix}`;
    suffix += 1;
  }
  usedSqlNames.add(candidate.toLowerCase());
  return candidate;
}

export function toSqlIdentifierBase(displayName: unknown, index = 0): string {
  const slug = toAsciiSlug(displayName);
  const normalized = slug.replace(/^\d+/, match => `col_${match}`);
  if (normalized === 'row_id' || SQLITE_RESERVED_IDENTIFIERS.has(normalized)) {
    return `col_${normalized}`;
  }
  return normalized || `col_${index + 1}`;
}

/**
 * Maps display headers to deterministic SQLite column identifiers.
 * Column 0 accepts `'row_id'`, `null`, or `undefined` as the row_id identity.
 * Physical collisions receive `_2`, `_3`, ... suffixes in header order.
 */
export function mapSqlColumnIdentifiers(headers: readonly unknown[]): SqlColumnMappingResult {
  const usedSqlNames = new Set<string>();
  const firstCanonicalIndex = new Map<string, number>();
  const mappings: SqlColumnMapping[] = [];
  const diagnostics: SqlIdentifierDiagnostic[] = [];

  const firstHeaderCanonical = canonicalizeDisplayName(headers[0]);
  const firstIsRowIdPlaceholder = headers[0] === null || headers[0] === undefined;
  if (!firstIsRowIdPlaceholder && firstHeaderCanonical !== 'row_id') {
    diagnostics.push({
      code: 'missing_row_id',
      index: 0,
      originalName: String(headers[0] ?? ''),
      normalizedDisplayName: String(headers[0] ?? '').normalize('NFKC').trim(),
      canonicalName: firstHeaderCanonical,
      candidateSqlName: null,
    });
  }

  for (let index = 0; index < headers.length; index += 1) {
    const header = headers[index];
    const originalName = String(header ?? '');
    const displayName = originalName.normalize('NFKC').trim();
    const canonicalName = canonicalizeDisplayName(displayName);
    const isRowId = index === 0 && (canonicalName === 'row_id' || header === null || header === undefined);
    const firstIndex = canonicalName ? firstCanonicalIndex.get(canonicalName) : undefined;

    if (!canonicalName && !isRowId) {
      diagnostics.push({
        code: 'empty_column_name',
        index,
        originalName,
        normalizedDisplayName: displayName,
        canonicalName,
        candidateSqlName: null,
      });
    } else if (firstIndex === undefined) {
      if (canonicalName) {
        firstCanonicalIndex.set(canonicalName, index);
      }
    } else {
      diagnostics.push({
        code: 'duplicate_canonical_column_name',
        index,
        originalName,
        normalizedDisplayName: displayName,
        canonicalName,
        candidateSqlName: null,
        conflictsWithIndex: firstIndex,
      });
    }

    const baseName = isRowId ? 'row_id' : toSqlIdentifierBase(displayName, index);
    const sqlName = isRowId
      ? reserveRowId(usedSqlNames, index)
      : reserveSqlName(baseName, usedSqlNames);

    if (!isRowId && canonicalName === 'row_id') {
      diagnostics.push({
        code: 'misplaced_row_id',
        index,
        originalName,
        normalizedDisplayName: displayName,
        canonicalName,
        candidateSqlName: sqlName,
      });
    }

    mappings.push({
      index,
      displayName,
      canonicalName,
      sqlName,
      isRowId,
    });
  }

  return { mappings, diagnostics };
}

// ─── SQL Identifier Quoting / Formatting / Decoding ─────────────────────────

export function quoteSqlIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export function formatSqlIdentifier(name: string): string {
  return /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name) && !SQLITE_RESERVED_IDENTIFIERS.has(name.toLowerCase())
    ? name
    : quoteSqlIdentifier(name);
}

export function decodeSqlIdentifier(token: unknown): string {
  const text = String(token ?? '').trim();
  if (
    text.length >= 2 &&
    ((text[0] === '"' && text[text.length - 1] === '"') ||
      (text[0] === '`' && text[text.length - 1] === '`'))
  ) {
    const quote = text[0];
    return text.slice(1, -1).split(quote + quote).join(quote);
  }
  if (text.length >= 2 && text[0] === '[' && text[text.length - 1] === ']') {
    return text.slice(1, -1).split(']]').join(']');
  }
  return text;
}
