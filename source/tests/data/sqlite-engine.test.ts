// @vitest-environment node
/**
 * tests/data/sqlite-engine.test.ts
 * Unit tests for SqliteEngine and the sql.js runtime locator using real sql.js.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { gzipSync } from 'zlib';
import {
  SqliteEngine,
  SqliteRuntimeUnavailableError,
  SqliteStatementError,
  type SqliteEngineLike,
} from '../../src/data/sqlite/sqlite-engine';
import {
  buildSqlJsInitOptions,
  decodeInlineWasmBinary,
  decodeSqlWasmBase64,
  initSqlJsCached,
  resetSqlJsRuntimeCache,
  resolveSqlWasmUrl,
} from '../../src/data/sqlite/wasm-locator';

const rawWasm = readFileSync(join(process.cwd(), 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm'));
const wasmBase64 = rawWasm.toString('base64');

function restoreAfter(values: Record<string, unknown>): () => void {
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const key of Object.keys(values)) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    (globalThis as any)[key] = values[key];
  }
  return () => {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as any)[key];
    }
  };
}

describe('wasm-locator', () => {
  it('decodes base64 via Node Buffer', () => {
    const source = new Uint8Array([0, 1, 2, 127, 128, 253, 254, 255]);
    const decoded = decodeSqlWasmBase64(Buffer.from(source).toString('base64'));
    expect(Array.from(decoded)).toEqual(Array.from(source));
  });

  it('decodes base64 via browser atob when Buffer is unavailable', () => {
    const source = new Uint8Array([10, 20, 30, 40, 250]);
    const encoded = Buffer.from(source).toString('base64');
    const restore = restoreAfter({ Buffer: undefined });
    let decoded: Uint8Array;
    try {
      decoded = decodeSqlWasmBase64(encoded);
    } finally {
      restore();
    }
    expect(Array.from(decoded!)).toEqual(Array.from(source));
  });

  it('decodes base64 via the pure-JS fallback without Buffer or atob', () => {
    const source = new Uint8Array([1, 2, 3, 254, 255]);
    const encoded = Buffer.from(source).toString('base64');
    const restore = restoreAfter({ Buffer: undefined, atob: undefined });
    let decoded: Uint8Array;
    try {
      decoded = decodeSqlWasmBase64(encoded);
    } finally {
      restore();
    }
    expect(Array.from(decoded!)).toEqual(Array.from(source));
  });

  it('decodes raw and gzip-compressed inline wasm to identical bytes', async () => {
    const plain = await decodeInlineWasmBinary(wasmBase64);
    expect(Buffer.compare(Buffer.from(plain), rawWasm)).toBe(0);

    const gzippedBase64 = gzipSync(rawWasm, { level: 9 }).toString('base64');
    const unzipped = await decodeInlineWasmBinary(gzippedBase64);
    expect(Buffer.compare(Buffer.from(unzipped), rawWasm)).toBe(0);
  });

  it('buildSqlJsInitOptions uses inline wasmBinary when base64 is injected', async () => {
    const restore = restoreAfter({
      __ACU_SQLITE_WASM_BASE64__: wasmBase64,
      __ACU_SQLITE_ENGINE__: 'wasm',
    });
    try {
      const options = await buildSqlJsInitOptions();
      expect(options.wasmBinary).toBeInstanceOf(Uint8Array);
      expect(Buffer.compare(Buffer.from(options.wasmBinary!), rawWasm)).toBe(0);
    } finally {
      restore();
    }
  });

  it('fails loudly when wasm engine has no inline base64', async () => {
    const restore = restoreAfter({
      __ACU_SQLITE_WASM_BASE64__: '',
      __ACU_SQLITE_ENGINE__: 'wasm',
    });
    try {
      await expect(buildSqlJsInitOptions()).rejects.toBeInstanceOf(SqliteRuntimeUnavailableError);
    } finally {
      restore();
    }
  });

  it('fails loudly when inline base64 contains corrupt gzip data', async () => {
    const restore = restoreAfter({
      __ACU_SQLITE_WASM_BASE64__: Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xff]).toString('base64'),
      __ACU_SQLITE_ENGINE__: 'wasm',
    });
    try {
      await expect(buildSqlJsInitOptions()).rejects.toBeInstanceOf(SqliteRuntimeUnavailableError);
    } finally {
      restore();
    }
  });

  it('allows locateFile fallback for asm/non-wasm engines without inline base64', async () => {
    const restore = restoreAfter({
      __ACU_SQLITE_WASM_BASE64__: '',
      __ACU_SQLITE_ENGINE__: '',
    });
    try {
      const options = await buildSqlJsInitOptions();
      expect(options.wasmBinary).toBeUndefined();
      expect(typeof options.locateFile).toBe('function');
    } finally {
      restore();
    }
  });

  it('resolves explicit http(s) override and rejects non-http protocols', () => {
    let restore = restoreAfter({ ACU_SQL_WASM_URL_ACU: 'https://cdn.example.com/sqljs' });
    try {
      expect(resolveSqlWasmUrl('sql-wasm.wasm')).toBe('https://cdn.example.com/sqljs/sql-wasm.wasm');
    } finally {
      restore();
    }

    restore = restoreAfter({ ACU_SQL_WASM_URL_ACU: 'file:///C:/wasm/sql-wasm.wasm' });
    try {
      expect(resolveSqlWasmUrl('sql-wasm.wasm')).toMatch(/node_modules\/sql\.js\/dist\/sql-wasm\.wasm$/);
    } finally {
      restore();
    }
  });

  it('initSqlJsCached shares one runtime across concurrent and later callers', async () => {
    resetSqlJsRuntimeCache();
    const restore = restoreAfter({
      __ACU_SQLITE_WASM_BASE64__: wasmBase64,
      __ACU_SQLITE_ENGINE__: 'wasm',
    });
    try {
      const [first, second] = await Promise.all([initSqlJsCached(), initSqlJsCached()]);
      const third = await initSqlJsCached();
      expect(first).toBe(second);
      expect(first).toBe(third);
      expect(typeof first.Database).toBe('function');
    } finally {
      restore();
    }
  });
});

describe('SqliteEngine', () => {
  let engine: SqliteEngine;
  let restoreGlobals: (() => void) | null = null;

  beforeAll(() => {
    restoreGlobals = restoreAfter({
      __ACU_SQLITE_WASM_BASE64__: wasmBase64,
      __ACU_SQLITE_ENGINE__: 'wasm',
    });
  });

  afterAll(() => {
    restoreGlobals?.();
    resetSqlJsRuntimeCache();
  });

  beforeEach(async () => {
    engine = new SqliteEngine();
    await engine.open();
  });

  afterEach(() => {
    engine.close();
  });

  it('requires open() before use and toggles isOpen()', () => {
    const fresh = new SqliteEngine();
    expect(fresh.isOpen()).toBe(false);
    expect(() => fresh.query('SELECT 1')).toThrow('未初始化');
    expect(() => fresh.exec('SELECT 1')).toThrow('未初始化');

    fresh.close();
    expect(fresh.isOpen()).toBe(false);
  });

  it('open() replaces a previous database and reset() creates a clean one', async () => {
    engine.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, content TEXT);');
    engine.exec("INSERT INTO notes (content) VALUES ('hello');");
    expect(engine.listTables()).toEqual(['notes']);

    await engine.open();
    expect(engine.listTables()).toEqual([]);

    engine.exec('CREATE TABLE again (id INTEGER);');
    await engine.reset();
    expect(engine.isOpen()).toBe(true);
    expect(engine.listTables()).toEqual([]);
    expect(() => engine.query('SELECT * FROM again;')).toThrow(/no such table/i);
  });

  it('exec reports changes and query returns columns and rows', () => {
    engine.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, content TEXT, score REAL);');
    const inserted = engine.exec(
      'INSERT INTO notes (id, content, score) VALUES (?, ?, ?);',
      [1, '第一行', 9.5],
    );
    expect(inserted.changes).toBe(1);

    const result = engine.query('SELECT id, content, score FROM notes ORDER BY id;');
    expect(result.columns).toEqual(['id', 'content', 'score']);
    expect(result.values).toEqual([[1, '第一行', 9.5]]);
  });

  it('parameterized queries keep hostile and unicode content intact', () => {
    engine.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, content TEXT);');
    const hostile = "O'Brien'); DROP TABLE notes;-- 秘密\"";
    const inserted = engine.exec('INSERT INTO notes (id, content) VALUES (?, ?);', [1, hostile]);
    expect(inserted.changes).toBe(1);
    engine.exec('INSERT INTO notes (id, content) VALUES (?, ?);', [2, null]);

    expect(engine.listTables()).toEqual(['notes']);
    expect(engine.query('SELECT content FROM notes WHERE id = ?;', [1]).values).toEqual([[hostile]]);
    expect(engine.query('SELECT content FROM notes WHERE id = ?;', [2]).values).toEqual([[null]]);
  });

  it('query results with no rows still return empty columns/values', () => {
    engine.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, content TEXT);');
    const empty = engine.query('SELECT * FROM notes WHERE id = ?;', [999]);
    expect(empty.values).toEqual([]);
  });

  it('transaction commits on success and returns the callback result', () => {
    engine.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, content TEXT);');
    const value = engine.transaction(() => {
      engine.exec('INSERT INTO notes (id, content) VALUES (?, ?);', [1, 'committed']);
      return 'ok';
    });
    expect(value).toBe('ok');
    expect(engine.query('SELECT content FROM notes;').values).toEqual([['committed']]);
  });

  it('transaction rolls back on thrown error and preserves the original error', () => {
    engine.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, content TEXT);');
    engine.exec('INSERT INTO notes (id, content) VALUES (?, ?);', [1, 'baseline']);

    const failure = new Error('boom');
    let caught: unknown;
    try {
      engine.transaction(() => {
        engine.exec('INSERT INTO notes (id, content) VALUES (?, ?);', [2, 'discarded']);
        throw failure;
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(failure);
    expect(engine.query('SELECT id FROM notes ORDER BY id;').values).toEqual([[1]]);
  });

  it('transaction rolls back on SQLite errors inside the callback', () => {
    engine.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, content TEXT);');
    engine.exec('INSERT INTO notes (id, content) VALUES (?, ?);', [1, 'baseline']);

    expect(() => engine.transaction(() => {
      engine.exec('INSERT INTO notes (id, content) VALUES (?, ?);', [2, 'inserted']);
      engine.exec('INSERT INTO notes (id, content) VALUES (?, ?);', [1, 'duplicate']);
    })).toThrow(/UNIQUE/i);

    expect(engine.query('SELECT id FROM notes ORDER BY id;').values).toEqual([[1]]);
  });

  it('runBatch applies all statements atomically and counts total changes', () => {
    engine.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, content TEXT);');
    const result = engine.runBatch([
      "INSERT INTO notes (id, content) VALUES (1, 'a');",
      '',
      "INSERT INTO notes (id, content) VALUES (2, 'b');",
      "UPDATE notes SET content = 'c' WHERE id = 2;",
      'SELECT * FROM notes;',
    ]);
    expect(result).toEqual({ totalChanges: 3 });
    expect(engine.query('SELECT content FROM notes ORDER BY id;').values).toEqual([['a'], ['c']]);
  });

  it('runBatch rolls back the whole batch and reports the failing statement index', () => {
    engine.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, content TEXT);');
    let caught: unknown;
    try {
      engine.runBatch([
        "INSERT INTO notes (id, content) VALUES (1, 'secret-user-payload');",
        'INSERT INTO missing_table (id) VALUES (2);',
        "INSERT INTO notes (id, content) VALUES (3, 'never');",
      ]);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(SqliteStatementError);
    const statementError = caught as SqliteStatementError;
    expect(statementError.statementIndex).toBe(1);
    expect(statementError.message).toContain('第 2 条语句失败');
    expect(statementError.message).toContain('missing_table');
    // SQL text (and any user values inside it) must not leak into the diagnostic message.
    expect(statementError.message).not.toContain('secret-user-payload');
    expect(engine.query('SELECT COUNT(*) FROM notes;').values).toEqual([[0]]);
  });

  it('runBatch binds per-statement params and preserves an outer transaction', () => {
    engine.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, content TEXT);');
    engine.exec('BEGIN');
    engine.exec("INSERT INTO notes (id, content) VALUES (10, 'outer');");

    expect(() => engine.runBatch(
      [
        'INSERT INTO notes (id, content) VALUES (?, ?);',
        'INSERT INTO missing_table (id) VALUES (?);',
      ],
      [[1, 'inner'], [2]],
    )).toThrow('第 2 条语句失败');

    expect(engine.query('SELECT content FROM notes;').values).toEqual([['outer']]);
    engine.exec('COMMIT');

    const bound = engine.runBatch(['INSERT INTO notes (id, content) VALUES (?, ?);'], [[2, 'bound']]);
    expect(bound.totalChanges).toBe(1);
    expect(engine.query('SELECT content FROM notes WHERE id = ?;', [2]).values).toEqual([['bound']]);
  });

  it('runBatchWithFinalize reads uncommitted rows, commits, and rolls back when finalize throws', () => {
    engine.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, content TEXT);');

    const result = engine.runBatchWithFinalize(
      ["INSERT INTO notes (id, content) VALUES (1, 'pending');"],
      undefined,
      () => engine.query('SELECT COUNT(*) FROM notes;').values[0][0],
    );
    expect(result.totalChanges).toBe(1);
    expect(result.finalizeResult).toBe(1);
    expect(engine.query('SELECT COUNT(*) FROM notes;').values).toEqual([[1]]);

    expect(() => engine.runBatchWithFinalize(
      ["INSERT INTO notes (id, content) VALUES (2, 'rolled-back');"],
      undefined,
      () => {
        expect(engine.query('SELECT COUNT(*) FROM notes;').values[0][0]).toBe(2);
        throw new Error('finalize failed');
      },
    )).toThrow('finalize failed');
    expect(engine.query('SELECT id FROM notes;').values).toEqual([[1]]);
  });

  it('runBatchWithFinalize on an empty batch calls finalize once', () => {
    let calls = 0;
    const result = engine.runBatchWithFinalize([], undefined, () => {
      calls += 1;
      return 'empty';
    });
    expect(calls).toBe(1);
    expect(result).toEqual({ totalChanges: 0, finalizeResult: 'empty' });
  });

  it('readOnly queries allow one statement and reject writes without leaving query_only on', () => {
    engine.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, content TEXT);');
    engine.exec("INSERT INTO notes (id, content) VALUES (1, 'keep');");

    expect(engine.query('SELECT COUNT(*) FROM notes;', undefined, { readOnly: true }).values).toEqual([[1]]);
    expect(engine.query('SELECT 1; -- trailing comment', undefined, { readOnly: true }).values).toEqual([[1]]);
    expect(() => engine.query('SELECT 1; DELETE FROM notes;', undefined, { readOnly: true })).toThrow('只允许单条语句');
    expect(() => engine.query('DELETE FROM notes;', undefined, { readOnly: true })).toThrow();

    engine.exec("INSERT INTO notes (id, content) VALUES (2, 'writable-again');");
    expect(engine.query('SELECT COUNT(*) FROM notes;').values).toEqual([[2]]);
  });

  it('query errors do not include bound parameter values in the message', () => {
    engine.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, content TEXT);');
    const secret = '秘密参数值-user-secret';
    let caught: unknown;
    try {
      engine.query('SELECT * FROM notes WHERE content = ? AND missing_column = 1;', [secret]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).not.toContain(secret);
  });

  it('exportBinary / open(binary) roundtrips schema and data', async () => {
    engine.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, content TEXT, payload BLOB);');
    engine.exec('INSERT INTO notes (id, content) VALUES (?, ?);', [1, '张三']);
    const binary = engine.exportBinary();
    expect(binary).toBeInstanceOf(Uint8Array);
    expect(binary.byteLength).toBeGreaterThan(0);

    const restored = new SqliteEngine();
    await restored.open(binary);
    try {
      expect(restored.listTables()).toEqual(['notes']);
      expect(restored.query('SELECT id, content FROM notes;').values).toEqual([[1, '张三']]);
    } finally {
      restored.close();
    }
  });

  it('open(corruptBinary) rejects and keeps the existing database usable', async () => {
    engine.exec('CREATE TABLE keep_me (id INTEGER PRIMARY KEY);');
    engine.exec('INSERT INTO keep_me VALUES (7);');
    const corrupt = new TextEncoder().encode('这不是 SQLite 数据库文件'.repeat(20));

    await expect(engine.open(corrupt)).rejects.toThrow();
    expect(engine.isOpen()).toBe(true);
    expect(engine.query('SELECT id FROM keep_me;').values).toEqual([[7]]);
  });

  it('listTables excludes sqlite internals and _acu_ system tables', () => {
    engine.exec('CREATE TABLE zebra (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);');
    engine.exec('CREATE TABLE alpha (id INTEGER);');
    engine.exec('CREATE TABLE _acu_sheet_meta (sheet_key TEXT PRIMARY KEY);');
    engine.exec("INSERT INTO zebra (name) VALUES ('x');");

    expect(engine.listTables()).toEqual(['alpha', 'zebra']);
  });

  it('getTableColumns / getTableColumnInfo / getTableDdl expose table structure', () => {
    engine.exec(
      'CREATE TABLE notes ('
      + 'row_id INTEGER PRIMARY KEY, '
      + 'content TEXT NOT NULL DEFAULT \'x\', '
      + 'score REAL'
      + ');',
    );

    expect(engine.getTableColumns('notes')).toEqual(['row_id', 'content', 'score']);
    expect(engine.getTableColumns('missing_table')).toEqual([]);
    expect(engine.getTableColumnInfo('notes')).toEqual([
      { cid: 0, name: 'row_id', type: 'INTEGER', notNull: false, defaultValue: null, primaryKey: true },
      { cid: 1, name: 'content', type: 'TEXT', notNull: true, defaultValue: "'x'", primaryKey: false },
      { cid: 2, name: 'score', type: 'REAL', notNull: false, defaultValue: null, primaryKey: false },
    ]);
    expect(engine.getTableDdl('notes')).toContain('CREATE TABLE notes');
    expect(engine.getTableDdl('missing_table')).toBeNull();
    expect(() => engine.getTableColumns('DROP TABLE notes; --')).toThrow('非法表名');
    expect(() => engine.getTableDdl('1invalid')).toThrow('非法表名');
  });

  it('satisfies the SqliteEngineLike contract', () => {
    const like: SqliteEngineLike = engine;
    expect(like.isOpen()).toBe(true);
    expect(like.listTables()).toEqual([]);
  });
});
