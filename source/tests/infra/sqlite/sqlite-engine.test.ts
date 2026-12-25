import { afterEach, describe, expect, it } from 'vitest';
import { ReadOnlySqlError, SqliteEngine } from '@infra/sqlite/sqlite-engine';

describe('SqliteEngine (real sql.js WASM)', () => {
  const engines: SqliteEngine[] = [];

  async function createOpenEngine(): Promise<SqliteEngine> {
    const engine = new SqliteEngine();
    engines.push(engine);
    await engine.init();
    return engine;
  }

  afterEach(() => {
    while (engines.length > 0) {
      engines.pop()?.dispose();
    }
  });

  it('initializes, exports bytes, and restores into a fresh engine instance', async () => {
    const engineA = await createOpenEngine();
    expect(engineA.isOpen).toBe(true);

    engineA.run('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL);');
    const insert = engineA.run('INSERT INTO users (name) VALUES (?);', ['Alice']);
    expect(insert.changes).toBe(1);
    expect(insert.lastInsertRowid).toBe(1);

    const bytes = engineA.exportBytes();
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes.byteLength).toBeGreaterThan(0);

    const engineB = new SqliteEngine();
    engines.push(engineB);
    await engineB.open(bytes);
    expect(engineB.isOpen).toBe(true);

    const rows = engineB.query('SELECT id, name FROM users;');
    expect(rows.columns).toEqual(['id', 'name']);
    expect(rows.values).toEqual([[1, 'Alice']]);

    engineB.close();
    expect(engineB.isOpen).toBe(false);
    expect(() => engineB.query('SELECT 1;')).toThrow(/not open/i);
  });

  it('rejects corrupt bytes on open without replacing an existing healthy database', async () => {
    const engine = await createOpenEngine();
    engine.run('CREATE TABLE keep_me (id INTEGER PRIMARY KEY);');

    const corrupt = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    await expect(engine.open(corrupt)).rejects.toThrow();

    expect(engine.isOpen).toBe(true);
    expect(engine.tableExists('keep_me')).toBe(true);
  });

  it('supports full CRUD operations and getTableColumns / tableExists', async () => {
    const engine = await createOpenEngine();
    engine.run(`
      CREATE TABLE items (
        row_id INTEGER PRIMARY KEY,
        title TEXT NOT NULL,
        price INTEGER DEFAULT 0
      );
    `);

    expect(engine.tableExists('items')).toBe(true);
    expect(engine.tableExists('missing_table')).toBe(false);

    const cols = engine.getTableColumns('items');
    expect(cols).toEqual([
      { cid: 0, name: 'row_id', type: 'INTEGER', notnull: false, defaultValue: null, pk: 1 },
      { cid: 1, name: 'title', type: 'TEXT', notnull: true, defaultValue: null, pk: 0 },
      { cid: 2, name: 'price', type: 'INTEGER', notnull: false, defaultValue: '0', pk: 0 },
    ]);

    engine.run('INSERT INTO items (row_id, title, price) VALUES (?, ?, ?);', [1, 'Potion', 50]);
    engine.run('INSERT INTO items (row_id, title, price) VALUES (?, ?, ?);', [2, 'Elixir', 200]);

    const updated = engine.run('UPDATE items SET price = ? WHERE row_id = ?;', [75, 1]);
    expect(updated.changes).toBe(1);

    const deleted = engine.run('DELETE FROM items WHERE row_id = ?;', [2]);
    expect(deleted.changes).toBe(1);

    const result = engine.query('SELECT row_id, title, price FROM items;');
    expect(result.values).toEqual([[1, 'Potion', 75]]);
  });

  it('executes runBatch atomically and rolls back all statements on error', async () => {
    const engine = await createOpenEngine();
    engine.run('CREATE TABLE accounts (id INTEGER PRIMARY KEY, balance INTEGER NOT NULL CHECK(balance >= 0));');

    const okBatch = engine.runBatch([
      '-- seed comment\nINSERT INTO accounts (id, balance) VALUES (1, 100); INSERT INTO accounts (id, balance) VALUES (2, 50);',
      '/* empty comment only */',
      'UPDATE accounts SET balance = balance - 20 WHERE id = 1;',
      'UPDATE accounts SET balance = balance + 20 WHERE id = 2;',
    ]);
    expect(okBatch.statementsExecuted).toBe(4);
    expect(okBatch.totalChanges).toBe(4);

    // Trigger CHECK constraint violation midway through batch.
    expect(() =>
      engine.runBatch([
        'UPDATE accounts SET balance = 500 WHERE id = 1;',
        'UPDATE accounts SET balance = -10 WHERE id = 2;',
      ]),
    ).toThrow(/Statement #2 failed/i);

    const afterRollback = engine.query('SELECT id, balance FROM accounts ORDER BY id ASC;');
    expect(afterRollback.values).toEqual([
      [1, 80],
      [2, 70],
    ]);
  });

  it('adds Chinese diagnostics and UNIQUE guidance to batch failures while preserving raw SQLite messages (W6-A #61)', async () => {
    const engine = await createOpenEngine();
    engine.run('CREATE TABLE items2 (row_id INTEGER PRIMARY KEY, code TEXT UNIQUE);');
    engine.run("INSERT INTO items2 (row_id, code) VALUES (1, 'A');");

    const capture = (statements: string[]): string => {
      try {
        engine.runBatch(statements);
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
      return '';
    };

    // Duplicate row_id: raw SQLite text preserved + Chinese remedy (UPDATE / INSERT OR REPLACE).
    const rowIdError = capture(["INSERT INTO items2 (row_id, code) VALUES (1, 'B');"]);
    expect(rowIdError).toContain('Statement #1 failed');
    expect(rowIdError).toContain('第 1 条语句失败');
    expect(rowIdError).toContain('UNIQUE constraint failed: items2.row_id');
    expect(rowIdError).toContain('row_id');
    expect(rowIdError).toContain('UPDATE');
    expect(rowIdError).toContain('INSERT OR REPLACE');

    // Duplicate unique business key: guidance mentions the conflicted key.
    const codeError = capture(["INSERT INTO items2 (row_id, code) VALUES (2, 'A');"]);
    expect(codeError).toContain('UNIQUE constraint failed: items2.code');
    expect(codeError).toContain('items2.code');
    expect(codeError).toContain('INSERT OR REPLACE');
    expect(codeError).toContain('更新已有行');

    // Non-UNIQUE failures keep the raw message verbatim (e.g. datatype mismatch).
    const mismatchError = capture(["INSERT INTO items2 (row_id, code) VALUES ('not-a-number', 'C');"]);
    expect(mismatchError).toContain('Statement #1 failed');
    expect(mismatchError).toContain('datatype mismatch');

    // Failed batches rolled back: only the seed row remains.
    expect(engine.query('SELECT row_id, code FROM items2 ORDER BY row_id ASC;').values).toEqual([[1, 'A']]);
  });

  it('supports nested transactions via savepoints with partial rollback', async () => {
    const engine = await createOpenEngine();
    engine.run('CREATE TABLE logs (id INTEGER PRIMARY KEY AUTOINCREMENT, msg TEXT NOT NULL);');

    engine.transaction(() => {
      engine.run('INSERT INTO logs (msg) VALUES (?);', ['outer-before']);

      expect(() => {
        engine.transaction(() => {
          engine.run('INSERT INTO logs (msg) VALUES (?);', ['inner-will-rollback']);
          throw new Error('inner boom');
        });
      }).toThrow('inner boom');

      // Nested transaction that succeeds inside outer transaction.
      engine.transaction(() => {
        engine.run('INSERT INTO logs (msg) VALUES (?);', ['inner-committed']);
      });

      engine.run('INSERT INTO logs (msg) VALUES (?);', ['outer-after']);
    });

    const rows = engine.query('SELECT msg FROM logs ORDER BY id ASC;');
    expect(rows.values).toEqual([
      ['outer-before'],
      ['inner-committed'],
      ['outer-after'],
    ]);
  });

  it('rolls back entire outer transaction when outer throws after nested commit', async () => {
    const engine = await createOpenEngine();
    engine.run('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);');

    expect(() => {
      engine.transaction(() => {
        engine.transaction(() => {
          engine.run('INSERT INTO notes (id, body) VALUES (1, ?);', ['nested']);
        });
        throw new Error('outer boom');
      });
    }).toThrow('outer boom');

    const rows = engine.query('SELECT * FROM notes;');
    expect(rows.values).toEqual([]);
  });

  it('enforces readOnly gate: allows SELECT/WITH/PRAGMA table_info and blocks writes & multi-statement injection', async () => {
    const engine = await createOpenEngine();
    engine.run('CREATE TABLE players (id INTEGER PRIMARY KEY, name TEXT NOT NULL, hp INTEGER NOT NULL);');
    engine.run('INSERT INTO players (id, name, hp) VALUES (1, ?, 100);', ['Hero']);

    // Allowed read-only queries
    const selectRes = engine.query('SELECT name, hp FROM players WHERE id = ?;', [1], { readOnly: true });
    expect(selectRes.columns).toEqual(['name', 'hp']);
    expect(selectRes.values).toEqual([['Hero', 100]]);

    const cteRes = engine.query(
      'WITH active AS (SELECT name FROM players WHERE hp > 0) SELECT name FROM active;',
      undefined,
      { readOnly: true },
    );
    expect(cteRes.values).toEqual([['Hero']]);

    const pragmaRes = engine.query('PRAGMA table_info(players);', undefined, { readOnly: true });
    expect(pragmaRes.values.length).toBe(3);

    // Blocked mutations & multi-statement injection
    const blocked: string[] = [
      "INSERT INTO players (id, name, hp) VALUES (2, 'Evil', 1);",
      'UPDATE players SET hp = 0 WHERE id = 1;',
      'DELETE FROM players WHERE id = 1;',
      'DROP TABLE players;',
      'SELECT * FROM players; DROP TABLE players;',
      'SELECT * FROM players; INSERT INTO players (id, name, hp) VALUES (3, "X", 0);',
      'PRAGMA query_only = OFF;',
    ];

    for (const sql of blocked) {
      expect(() => engine.query(sql, undefined, { readOnly: true })).toThrow(ReadOnlySqlError);
    }

    // Verify PRAGMA query_only was restored cleanly so normal writes still succeed.
    const writeAfter = engine.run('INSERT INTO players (id, name, hp) VALUES (2, ?, 80);', ['Mage']);
    expect(writeAfter.changes).toBe(1);
    expect(engine.query('SELECT COUNT(*) FROM players;').values).toEqual([[2]]);
  });

  it('hides sqlite_%, _udb_%, and _acu_% tables from getTableNames unless includeInternal is true', async () => {
    const engine = await createOpenEngine();
    engine.run('CREATE TABLE user_table (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT);');
    engine.run('CREATE TABLE _udb_sheet_meta (sheet_key TEXT PRIMARY KEY);');
    engine.run('CREATE TABLE _acu_legacy_meta (k TEXT PRIMARY KEY);');

    expect(engine.getTableNames()).toEqual(['user_table']);
    expect(engine.getTableNames(false)).toEqual(['user_table']);
    expect(engine.getTableNames(true)).toEqual([
      '_acu_legacy_meta',
      '_udb_sheet_meta',
      'user_table',
    ]);
  });
});
