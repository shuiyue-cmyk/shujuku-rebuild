import { describe, expect, it } from 'vitest';
import {
  PhysicalTableNameCollisionError,
  RESERVED_TABLE_PREFIXES,
  allocateStableSheetKeys,
  assertNoPhysicalTableNameCollision,
  buildStableSheetKeyCandidate,
  canonicalizeDisplayName,
  createPhysicalTableNameResolver,
  decodeSqlIdentifier,
  detectPhysicalTableNameCollisions,
  formatSqlIdentifier,
  mapSqlColumnIdentifiers,
  quoteSqlIdentifier,
  resolvePhysicalTableName,
  resolvePhysicalTableNames,
  toAsciiSlug,
} from '../../src/core/sheet-identity';

describe('sheet-identity', () => {
  it('canonicalizes display names and generates deterministic pinyin slugs', () => {
    expect(canonicalizeDisplayName('  角色   列表  ')).toBe('角色 列表');
    expect(canonicalizeDisplayName('ＡＢＣ  Test')).toBe('abc test');
    expect(canonicalizeDisplayName(null)).toBe('');

    expect(toAsciiSlug('角色表')).toBe('jue_se_biao');
    expect(toAsciiSlug('Hello World!')).toBe('hello_world');
    expect(toAsciiSlug('   ')).toBe('');
    expect(buildStableSheetKeyCandidate('背包')).toBe('sheet_bei_bao');
    expect(buildStableSheetKeyCandidate('')).toBeNull();
  });

  it('allocates stable sheet keys preserving existing keys and hashing collisions', () => {
    const first = allocateStableSheetKeys(['角色', '物品', ''], {
      existing: [{ canonicalName: '角色', sheetKey: 'sheet_legacy_char' }],
    });
    expect(first.keys[0]).toBe('sheet_legacy_char');
    expect(first.keys[1]).toBe('sheet_wu_pin');
    expect(first.keys[2]).toBeNull();
    expect(first.diagnostics.some(d => d.code === 'empty_name' && d.index === 2)).toBe(true);

    // Distinct homophones receive order-independent hashed keys
    const forward = allocateStableSheetKeys(['式', '事']);
    const backward = allocateStableSheetKeys(['事', '式']);
    expect(forward.keys[0]).not.toBe(forward.keys[1]);
    expect(forward.keys[0]).toBe(backward.keys[1]);
    expect(forward.keys[1]).toBe(backward.keys[0]);

    // Duplicate canonical names emit diagnostic
    const dup = allocateStableSheetKeys(['背包', '  背包  ']);
    expect(dup.diagnostics.some(d => d.code === 'duplicate_canonical_name')).toBe(true);
  });

  it('reserves sqlite_, _acu_, _udb_ and numeric prefixes in physical table names', () => {
    expect(RESERVED_TABLE_PREFIXES).toEqual(['sqlite_', '_acu_', '_udb_']);
    expect(resolvePhysicalTableName('123Table', 'sheet_num')).toBe('table_123table');
    expect(resolvePhysicalTableName('sqlite_master', 'sheet_sys')).toBe('table_sqlitemaster');
    expect(resolvePhysicalTableName('udbmeta', 'sheet_u')).toBe('udbmeta');
    expect(resolvePhysicalTableName('', 'sheet_abc')).toBe('abc');
  });

  it('resolves physical table names and throws fail-loud PhysicalTableNameCollisionError', () => {
    const ok = resolvePhysicalTableNames({
      sheet_a: { name: '角色表' },
      sheet_b: { name: '物品表' },
    });
    expect(ok.get('sheet_a')).toBe('juesebiao');
    expect(ok.get('sheet_b')).toBe('wupinbiao');
    expect(() => assertNoPhysicalTableNameCollision({ sheet_a: { name: '角色表' }, sheet_b: { name: '物品表' } })).not.toThrow();

    const homophones = {
      sheet_1: { name: '式' },
      sheet_2: { name: '事' },
    };
    const collisions = detectPhysicalTableNameCollisions(homophones);
    expect(collisions).toHaveLength(1);
    expect(collisions[0]!.reason).toBe('homophone_distinct_names');
    expect(() => resolvePhysicalTableNames(homophones)).toThrow(PhysicalTableNameCollisionError);

    const sameCanonical = {
      sheet_1: { name: '背包' },
      sheet_2: { name: '  背包 ' },
    };
    expect(detectPhysicalTableNameCollisions(sameCanonical)[0]!.reason).toBe('identity_merge_failed');

    const resolver = createPhysicalTableNameResolver({ sheet_a: { name: '任务' } });
    expect(resolver.resolved).toBeNull();
    expect(resolver.get('sheet_a')).toBe('renwu');
    expect(resolver.resolved?.size).toBe(1);
  });

  it('maps SQL column identifiers with null row_id placeholder, suffixes, and diagnostics', () => {
    const res = mapSqlColumnIdentifiers([null, '姓名', 'select', '2025']);
    expect(res.diagnostics).toEqual([]);
    expect(res.mappings.map(m => m.sqlName)).toEqual(['row_id', 'xing_ming', 'col_select', 'col_2025']);
    expect(res.mappings[0]!.isRowId).toBe(true);

    const collision = mapSqlColumnIdentifiers(['row_id', '式', '事']);
    expect(collision.diagnostics).toEqual([]);
    expect(collision.mappings.map(m => m.sqlName)).toEqual(['row_id', 'shi', 'shi_2']);

    const bad = mapSqlColumnIdentifiers(['name', '', 'row_id', 'name']);
    const codes = bad.diagnostics.map(d => d.code);
    expect(codes).toContain('missing_row_id');
    expect(codes).toContain('empty_column_name');
    expect(codes).toContain('misplaced_row_id');
    expect(codes).toContain('duplicate_canonical_column_name');
  });

  it('quotes, formats, and decodes SQL identifiers safely', () => {
    expect(quoteSqlIdentifier('my "col"')).toBe('"my ""col"""');
    expect(formatSqlIdentifier('normal_col')).toBe('normal_col');
    expect(formatSqlIdentifier('select')).toBe('"select"');
    expect(formatSqlIdentifier('has space')).toBe('"has space"');

    expect(decodeSqlIdentifier('"a""b"')).toBe('a"b');
    expect(decodeSqlIdentifier('`c``d`')).toBe('c`d');
    expect(decodeSqlIdentifier('[e]]f]')).toBe('e]f');
    expect(decodeSqlIdentifier('plain')).toBe('plain');
  });
});
