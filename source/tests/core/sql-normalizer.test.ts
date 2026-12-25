import { describe, expect, it } from 'vitest';
import {
  isReadOnlySqlStatement,
  normalizeSqlStructure,
  splitSqlStatements,
  validateReadOnlySql,
} from '../../src/core/sql-normalizer';

describe('sql-normalizer', () => {
  it('converts fullwidth SQL structure chars without touching strings or comments', () => {
    const raw =
      "SELECT\u3000a，b FROM t WHERE name＝'测试（１），；＝' AND x＞１； -- 注释（测试），；\n/* 块注释，；＝ */";
    const norm = normalizeSqlStructure(raw);
    expect(norm).toBe(
      "SELECT a,b FROM t WHERE name='测试（１），；＝' AND x>１; -- 注释（测试），；\n/* 块注释，；＝ */",
    );
  });

  it('splits multi-statement SQL respecting strings, quoted identifiers, comments, and BEGIN...END', () => {
    const sql = `
      -- comment with ; semicolon
      INSERT INTO "a;b" VALUES ('x;y', 'it''s;ok');
      /* block; comment */
      CREATE TRIGGER trg AFTER INSERT ON t
      BEGIN
        SELECT CASE WHEN NEW.x > 0 THEN 1 ELSE 0 END;
        INSERT INTO audit VALUES (NEW.id);
      END;
      BEGIN IMMEDIATE TRANSACTION;
      UPDATE t SET x = 1;
      COMMIT;
      SELECT 1; -- trailing comment only
    `;
    const stmts = splitSqlStatements(sql);
    expect(stmts).toHaveLength(6);
    expect(stmts[0]).toContain(`INSERT INTO "a;b" VALUES ('x;y', 'it''s;ok')`);
    expect(stmts[1]).toContain('CREATE TRIGGER trg');
    expect(stmts[1]).toContain('INSERT INTO audit VALUES (NEW.id);');
    expect(stmts[1]).toMatch(/END$/);
    expect(stmts[2]).toBe('BEGIN IMMEDIATE TRANSACTION');
    expect(stmts[3]).toBe('UPDATE t SET x = 1');
    expect(stmts[4]).toBe('COMMIT');
    expect(stmts[5]).toBe('SELECT 1');

    expect(() => splitSqlStatements("SELECT 'unterminated", { strictQuotes: true })).toThrow();
  });

  it('validates read-only SQL strictly', () => {
    // Allowed
    expect(validateReadOnlySql('SELECT * FROM chars WHERE hp > 0;')).toEqual({ valid: true });
    expect(validateReadOnlySql('VALUES (1, 2), (3, 4)')).toEqual({ valid: true });
    expect(validateReadOnlySql('EXPLAIN QUERY PLAN SELECT * FROM chars')).toEqual({ valid: true });
    expect(validateReadOnlySql('WITH cte AS (SELECT 1 AS x) SELECT * FROM cte')).toEqual({ valid: true });
    expect(validateReadOnlySql('WITH cte AS (SELECT 1) VALUES (2)')).toEqual({ valid: true });
    expect(validateReadOnlySql("PRAGMA table_info('chars')")).toEqual({ valid: true });
    expect(validateReadOnlySql("PRAGMA /* c */ foreign_key_list('orders')")).toEqual({ valid: true });
    expect(validateReadOnlySql('SELECT * FROM chars WHERE note = \'DROP TABLE chars;\'')).toEqual({ valid: true });
    expect(isReadOnlySqlStatement('SELECT CASE WHEN 1 THEN REPLACE(\'a\',\'a\',\'b\') END')).toBe(true);

    // Rejected
    expect(validateReadOnlySql('   ').valid).toBe(false);
    expect(validateReadOnlySql('SELECT 1; SELECT 2;').reason).toBe('multiple_statements');
    expect(validateReadOnlySql('PRAGMA journal_mode = WAL').reason).toBe('pragma_not_allowed');
    expect(validateReadOnlySql('PRAGMA table_info()').reason).toBe('pragma_argument_required');
    expect(validateReadOnlySql('PRAGMA table_info(chars) = 1').reason).toBe('pragma_assignment_not_allowed');

    const forbidden = [
      'ALTER TABLE t ADD COLUMN c TEXT',
      'ANALYZE',
      'ATTACH DATABASE "x" AS y',
      'BEGIN',
      'COMMIT',
      'CREATE TABLE x (id INT)',
      'DELETE FROM t',
      'DETACH DATABASE y',
      'DROP TABLE t',
      'INSERT INTO t VALUES (1)',
      'REINDEX',
      'RELEASE s',
      'ROLLBACK',
      'SAVEPOINT s',
      'TRUNCATE TABLE t',
      'UPDATE t SET a = 1',
      'VACUUM',
    ];
    for (const stmt of forbidden) {
      const res = validateReadOnlySql(stmt);
      expect(res.valid, stmt).toBe(false);
      expect(res.reason, stmt).toBe('write_or_maintenance_statement');
    }

    expect(validateReadOnlySql('WITH c AS (SELECT 1) REPLACE INTO t VALUES (1)').valid).toBe(false);
  });
});
