import { describe, expect, it } from 'vitest';
import {
  normalizeConstrainedValue,
  normalizeSqlParenBalance,
  normalizeSqlQuoteLookalikes,
  normalizeStatementValues,
} from '../../../src/core/sql-normalizer';

describe('normalizeSqlQuoteLookalikes (W6-A #54)', () => {
  it('converts curly single quotes to ASCII when no ASCII quote exists', () => {
    expect(normalizeSqlQuoteLookalikes('‘x’')).toBe("'x'");
    expect(normalizeSqlQuoteLookalikes('＇x＇')).toBe("'x'");
  });

  it('converts curly/fullwidth double quotes when no ASCII or curly single quote exists', () => {
    expect(normalizeSqlQuoteLookalikes('“x”')).toBe("'x'");
    expect(normalizeSqlQuoteLookalikes('INSERT INTO t (a) VALUES (“v”);')).toBe("INSERT INTO t (a) VALUES ('v');");
  });

  it('never rewrites curly quotes when ASCII single quotes are already delimiters', () => {
    const sql = "INSERT INTO t (a) VALUES ('他说“好”‘行’');";
    expect(normalizeSqlQuoteLookalikes(sql)).toBe(sql);
  });

  it('prefers single-curly delimiters and preserves double-curly content inside them', () => {
    expect(normalizeSqlQuoteLookalikes('‘他说“好”’')).toBe("'他说“好”'");
  });

  it('treats backslash-quote as escape when a bare quote exists, as delimiter otherwise', () => {
    expect(normalizeSqlQuoteLookalikes("VALUES ('a\\'b')")).toBe("VALUES ('a''b')");
    expect(normalizeSqlQuoteLookalikes("VALUES (\\'a\\')")).toBe("VALUES ('a')");
  });

  it('strips zero-width characters', () => {
    expect(normalizeSqlQuoteLookalikes('​VALUES‍ (1)﻿')).toBe('VALUES (1)');
  });
});

describe('normalizeSqlParenBalance (W6-A #54)', () => {
  it('strips trailing surplus closing parens', () => {
    expect(normalizeSqlParenBalance('SELECT (1))')).toBe('SELECT (1)');
    expect(normalizeSqlParenBalance("INSERT INTO t (a) VALUES ('x'))")).toBe("INSERT INTO t (a) VALUES ('x')");
  });

  it('ignores parens inside string literals', () => {
    expect(normalizeSqlParenBalance("INSERT INTO t (a) VALUES ('a)b'))")).toBe("INSERT INTO t (a) VALUES ('a)b')");
  });

  it('leaves balanced statements unchanged', () => {
    const sql = "INSERT INTO t (a) VALUES ('x(y)');";
    expect(normalizeSqlParenBalance(sql)).toBe(sql);
  });
});

describe('normalizeConstrainedValue / normalizeStatementValues — code_index (W6-A #54)', () => {
  it('NFKC-normalizes and uppercases code_index values without padding or truncating', () => {
    expect(normalizeConstrainedValue('code_index', 'am0001')).toBe('AM0001');
    expect(normalizeConstrainedValue('code_index', 'ａｍ０００１')).toBe('AM0001');
    expect(normalizeConstrainedValue('CODE_INDEX', ' am0002 ')).toBe('AM0002');
    expect(normalizeConstrainedValue('code_index', 'am12')).toBe('AM12');
    expect(normalizeConstrainedValue('code_index', 'ax0001')).toBe('AX0001');
  });

  it('leaves non-whitelisted columns and nullish values unchanged', () => {
    expect(normalizeConstrainedValue('summary', 'am0001')).toBe('am0001');
    expect(normalizeConstrainedValue('code_index', null)).toBeNull();
    expect(normalizeConstrainedValue('code_index', undefined)).toBeNull();
  });

  it('normalizes INSERT code_index values only', () => {
    const sql = "INSERT INTO chronicle (row_id, code_index, summary) VALUES (1, 'am0002', 'test');";
    expect(normalizeStatementValues(sql)).toBe(
      "INSERT INTO chronicle (row_id, code_index, summary) VALUES (1, 'AM0002', 'test');",
    );
    const untouched = "INSERT INTO chronicle (row_id, summary) VALUES (1, 'am0001 test');";
    expect(normalizeStatementValues(untouched)).toBe(untouched);
  });

  it('normalizes UPDATE code_index values and respects string literals containing WHERE', () => {
    const sql = "UPDATE chronicle SET summary = 'keep WHERE here', code_index = 'am0003';";
    expect(normalizeStatementValues(sql)).toBe(sql.replace('am0003', 'AM0003'));
    const plain = "UPDATE chronicle SET code_index = 'am0003' WHERE row_id = 1;";
    expect(normalizeStatementValues(plain)).toBe("UPDATE chronicle SET code_index = 'AM0003' WHERE row_id = 1;");
  });

  it('supports quoted identifiers and leaves SELECT unchanged', () => {
    const sql = `INSERT INTO "a table" (summary, "code_index") VALUES (COALESCE('x', 'y'), 'am0003');`;
    expect(normalizeStatementValues(sql)).toBe(sql.replace('am0003', 'AM0003'));
    const select = "SELECT * FROM chronicle WHERE code_index = 'am0001';";
    expect(normalizeStatementValues(select)).toBe(select);
  });
});
