import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LOG_PREFIX,
  clearLogEntries,
  clearLogs,
  exportDebugLog,
  exportLogsText,
  formatLogArgs,
  getClearHistory,
  getKnownTags,
  getLogCount,
  getLogCountsByLevel,
  getLogEntries,
  getRecentLogs,
  getWarnLogEnabled,
  isDebugEnabled,
  logDebug,
  logError,
  logInfo,
  logWarn,
  maskSensitiveText,
  resetLoggerForTests,
  setDebugEnabled,
  setWarnLogEnabled,
  setWarnLogEnabledByDebugCapture,
  startDebugCapture,
  stopDebugCapture,
  subscribeLogClear,
  subscribeLogs,
} from '../../src/core/utils/logger';
import {
  classifyGlobalErrorOrigin,
  normalizeScriptUrl,
} from '../../src/core/utils/error-origin';
import {
  parseDdlColumns,
  quoteSqlIdent,
  scanSqlStatements,
  splitSqlStatements,
  toSqlIdentifier,
  validateRestrictedSqlDml,
} from '../../src/core/utils/sql-utils';
import {
  countAiFloors,
  extractXmlTagContent,
  getAiFloorPositions,
  isAiFloor,
  normalizeLineEndings,
  parseBoundaryRanges,
  replaceXmlTagContent,
  stripThinkingTags,
  trimBlankLines,
} from '../../src/core/utils/text';

let consoleSpies: Array<{ mockRestore: () => void }> = [];

function silenceConsole(): void {
  consoleSpies = [
    vi.spyOn(console, 'debug').mockImplementation(() => {}),
    vi.spyOn(console, 'info').mockImplementation(() => {}),
    vi.spyOn(console, 'warn').mockImplementation(() => {}),
    vi.spyOn(console, 'error').mockImplementation(() => {}),
  ];
}

beforeEach(() => {
  silenceConsole();
  resetLoggerForTests();
});

afterEach(() => {
  for (const spy of consoleSpies) spy.mockRestore();
  consoleSpies = [];
  vi.restoreAllMocks();
});

// ═══════════════════════════════════════════════════════════════════
// logger
// ═══════════════════════════════════════════════════════════════════

describe('logger levels and gating', () => {
  it('uses the exact literal default prefix', () => {
    expect(LOG_PREFIX).toBe('[UB·数据库]');
    logError('boom');
    const [entry] = getLogEntries();
    expect(entry.level).toBe('error');
    expect(entry.message).toBe('[UB·数据库] boom');
    expect(entry.tag).toBe('未分类');
  });

  it('extracts a bracketed module tag from the first message argument', () => {
    logError('[SQL] broken statement');
    expect(getLogEntries()[0].tag).toBe('SQL');
    expect(getLogEntries()[0].message).toBe('[UB·数据库] [SQL] broken statement');
    expect(getKnownTags()).toEqual(['SQL']);
  });

  it('keeps debug disabled by default and records after setDebugEnabled(true)', () => {
    logDebug('hidden');
    expect(isDebugEnabled()).toBe(false);
    expect(getLogEntries()).toEqual([]);

    setDebugEnabled(true);
    logDebug('[填充] visible', 42);
    expect(isDebugEnabled()).toBe(true);
    expect(getLogEntries()).toHaveLength(1);
    expect(getLogEntries()[0]).toMatchObject({ level: 'debug', tag: '填充' });
    expect(getLogEntries()[0].message).toContain('[UB·数据库] [填充] visible 42');
  });

  it('records logInfo unconditionally and notifies subscribers', () => {
    const seen: string[] = [];
    const off = subscribeLogs((entry) => seen.push(`${entry.level}:${entry.tag}`));
    logInfo('[同步] done');
    expect(getLogEntries()).toHaveLength(1);
    expect(getLogEntries()[0].level).toBe('info');
    expect(seen).toEqual(['info:同步']);
    off();
  });

  it('keeps warn disabled (console and buffer) until a capture source is enabled', () => {
    logWarn('[SQL] muted');
    expect(getWarnLogEnabled()).toBe(false);
    expect(getLogEntries()).toEqual([]);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('combines independent dev-option and debug-capture warn sources without overwriting each other', () => {
    setWarnLogEnabled(true);
    setWarnLogEnabledByDebugCapture(true);
    setWarnLogEnabledByDebugCapture(false);
    expect(getWarnLogEnabled()).toBe(true);
    logWarn('still captured');
    expect(getLogEntries().map((entry) => entry.level)).toEqual(['warn']);

    stopDebugCapture();
    expect(getWarnLogEnabled()).toBe(true);

    setWarnLogEnabled(false);
    expect(getWarnLogEnabled()).toBe(false);
    logWarn('muted again');
    expect(getLogEntries()).toHaveLength(1);
  });

  it('startDebugCapture enables debug and temporary warn; stopDebugCapture leaves dev-option warn on', () => {
    setWarnLogEnabled(true);
    startDebugCapture();
    expect(isDebugEnabled()).toBe(true);
    expect(getWarnLogEnabled()).toBe(true);
    logDebug('dbg');
    logWarn('wrn');
    expect(getLogEntries().map((entry) => entry.level)).toEqual(['debug', 'warn']);

    stopDebugCapture();
    expect(isDebugEnabled()).toBe(false);
    expect(getWarnLogEnabled()).toBe(true);
    logDebug('dropped');
    logWarn('kept');
    expect(getLogEntries().map((entry) => entry.level)).toEqual(['debug', 'warn', 'warn']);
  });

  it('error is always buffered even when debug and warn are disabled', () => {
    logError('fatal');
    expect(getLogEntries()).toHaveLength(1);
    expect(getLogEntries()[0].level).toBe('error');
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  it('does not duplicate the prefix when callers pass it explicitly', () => {
    logError(LOG_PREFIX, '[导入] explicit');
    expect(getLogEntries()[0].message).toBe('[UB·数据库] [导入] explicit');
    expect(getLogEntries()[0].tag).toBe('导入');
  });
});

describe('logger ring buffer, subscriptions and clearing', () => {
  it('overwrites the oldest entries after 50000 entries while keeping chronological order and level counts', () => {
    for (let index = 0; index < 50050; index += 1) {
      logError(`line-${index}`);
    }
    expect(getLogCount()).toBe(50000);
    const entries = getLogEntries();
    expect(entries).toHaveLength(50000);
    expect(entries[0].message).toBe('[UB·数据库] line-50');
    expect(entries[entries.length - 1].message).toBe('[UB·数据库] line-50049');
    expect(entries[0].id).toBeLessThan(entries[entries.length - 1].id);
    expect(getLogCountsByLevel().error).toBe(50000);
  });

  it('getLogEntries returns a detached copy', () => {
    logError('one');
    const entries = getLogEntries();
    entries.length = 0;
    expect(getLogCount()).toBe(1);
  });

  it('getRecentLogs returns only the tail without touching the buffer', () => {
    for (let index = 1; index <= 5; index += 1) logInfo(`entry-${index}`);
    expect(getRecentLogs(2).map((entry) => entry.message)).toEqual([
      '[UB·数据库] entry-4',
      '[UB·数据库] entry-5',
    ]);
    expect(getRecentLogs(0)).toEqual([]);
    expect(getRecentLogs(99)).toHaveLength(5);
    expect(getLogCount()).toBe(5);
  });

  it('deduplicates callbacks and isolates subscriber exceptions', () => {
    const received: number[] = [];
    const callback = (entry: { id: number }) => received.push(entry.id);
    subscribeLogs(() => {
      throw new Error('subscriber boom');
    });
    subscribeLogs(callback);
    subscribeLogs(callback);
    logError('x');
    expect(received).toHaveLength(1);
  });

  it('unsubscribes through the returned disposer', () => {
    const received: number[] = [];
    const off = subscribeLogs((entry) => received.push(entry.id));
    logError('a');
    off();
    logError('b');
    expect(received).toHaveLength(1);
  });

  it('clearLogEntries resets counts/tags, records caller history and notifies clear subscribers after reset', () => {
    logError('[SQL] a');
    let seenCount = -1;
    let cleared = 0;
    subscribeLogClear(() => {
      seenCount = getLogCount();
      cleared += 1;
    });
    subscribeLogClear(() => {
      throw new Error('clear subscriber boom');
    });

    clearLogEntries('logViewer.clearAll');
    expect(getLogCount()).toBe(0);
    expect(getLogEntries()).toEqual([]);
    expect(getKnownTags()).toEqual([]);
    expect(getLogCountsByLevel()).toEqual({});
    expect(seenCount).toBe(0);
    expect(cleared).toBe(1);
    expect(getClearHistory().map((record) => record.caller)).toEqual(['logViewer.clearAll']);
    expect(getClearHistory()[0].at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('keeps only the most recent 20 clear records and exposes blueprint aliases', () => {
    for (let index = 0; index < 25; index += 1) clearLogs(`caller-${index}`);
    const history = getClearHistory();
    expect(history).toHaveLength(20);
    expect(history[0].caller).toBe('caller-5');
    expect(history[19].caller).toBe('caller-24');
    expect(clearLogs).toBe(clearLogEntries);
    expect(exportDebugLog).toBe(exportLogsText);
  });

  it('exportLogsText formats entries and supports an explicit subset', () => {
    logError('[导入] failed');
    logInfo('[同步] ok');
    const text = exportLogsText();
    const lines = text.split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^\[\d{4}-\d{2}-\d{2}T.*Z\] \[ERROR\] \[导入\] \[UB·数据库\] \[导入\] failed$/);
    expect(lines[1]).toContain('[INFO] [同步]');
    expect(exportLogsText(getRecentLogs(1))).toBe(lines[1]);
    expect(exportLogsText([])).toBe('');
  });

  it('update counts correctly when the ring overwrites mixed levels', () => {
    // Fill the ring with 50000 errors, then overwrite the first slots with info.
    for (let index = 0; index < 50000; index += 1) logError('e');
    for (let index = 0; index < 3; index += 1) logInfo('i');
    expect(getLogCountsByLevel()).toEqual({ error: 49997, info: 3 });
  });
});

describe('logger sensitive value masking', () => {
  it('masks sensitive object keys and nested values without touching benign keys', () => {
    const out = formatLogArgs(['[API]', {
      apiKey: 'sk-abcdefghijklmn012345678',
      embeddingApiKey: 'embed-secret',
      nested: { token: 'tok-abc', username: 'visible' },
      keyboardLayout: 'keep-me',
      authority: 'keep-me-too',
    }]);
    expect(out).toContain('"apiKey":"***"');
    expect(out).toContain('"embeddingApiKey":"***"');
    expect(out).toContain('"token":"***"');
    expect(out).toContain('"username":"visible"');
    expect(out).toContain('"keyboardLayout":"keep-me"');
    expect(out).toContain('"authority":"keep-me-too"');
    expect(out).not.toContain('embed-secret');
    expect(out).not.toContain('tok-abc');
  });

  it('masks sensitive non-enumerable properties and inline string patterns', () => {
    const carrier: Record<string, unknown> = {};
    Object.defineProperty(carrier, 'rerankApiKey', { value: 'hidden-secret', enumerable: false });
    Object.defineProperty(carrier, 'username', { value: 'visible', enumerable: false });
    const out = formatLogArgs([carrier]);
    expect(out).toContain('rerankApiKey=***');
    expect(out).not.toContain('hidden-secret');
    expect(out).toContain('username=visible');

    expect(maskSensitiveText('config={"embeddingApiKey":"leak-me","model":"m1"}')).toContain('"embeddingApiKey":"***"');
    expect(maskSensitiveText('config={"embeddingApiKey":"leak-me","model":"m1"}')).toContain('"model":"m1"');
    expect(maskSensitiveText('embeddingApiKey=supersecret tokenizer=ok')).not.toContain('supersecret');
    expect(maskSensitiveText('embeddingApiKey=supersecret tokenizer=ok')).toContain('tokenizer=ok');
  });

  it('masks auth headers, bearer tokens, query keys, sk- and AIza secrets', () => {
    const out = maskSensitiveText(
      'Authorization: Bearer abc.def.ghi https://relay.example.com/v1?key=AIzaSyDREALLOOKINGSECRETabcdef&model=m1 Authorization: Basic dXNlcm5hbWU6cGFzc3dvcmQ= sk-abcdefghijklmnopqrstuvwx',
    );
    expect(out).not.toContain('abc.def.ghi');
    expect(out).not.toContain('AIzaSyDREALLOOKINGSECRETabcdef');
    expect(out).not.toContain('dXNlcm5hbWU6cGFzc3dvcmQ=');
    expect(out).not.toContain('sk-abcdefghijklmnopqrstuvwx');
    expect(out).toContain('key=***');
    expect(out).toContain('model=m1');
    expect(maskSensitiveText('Incorrect API key provided: AIzaSyABCDEFGHIJKLMNOPQRSTUVW')).not.toContain('AIzaSyABCDEFGHIJKLMNOPQRSTUVW');
    expect(maskSensitiveText('bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0')).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(maskSensitiveText('basic authentication flow')).toContain('basic authentication');
  });

  it('masks secrets written to the console as well as the ring buffer', () => {
    const secret = 'sk-console-secret-0123456789abcdef';
    logError('[API]', { apiKey: secret });
    const calls = (console.error as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    const printed = calls.flat().map((value) => String(value)).join(' ');
    expect(printed).not.toContain(secret);
    expect(printed).toContain('***');
    expect(getLogEntries()[0].message).not.toContain(secret);
  });

  it('masks Error messages/stacks, handles circular references and unserializable values', () => {
    const error = new Error('Authorization: Bearer secret-token-value');
    const circular = new Error('failed');
    Object.defineProperty(circular, 'cause', { value: circular });
    expect(formatLogArgs([error])).not.toContain('secret-token-value');
    expect(formatLogArgs([circular])).toContain('[Circular]');

    const self: Record<string, unknown> = { name: 'loop' };
    self.self = self;
    expect(formatLogArgs([self])).toContain('[Circular]');

    const throwing = {
      toJSON(): never {
        throw new Error('nope');
      },
    };
    expect(formatLogArgs([throwing])).toContain('toJSON');
  });

  it('serializes primitives, functions and long arrays predictably', () => {
    expect(formatLogArgs([null, undefined, 1, true, 10n, Symbol('s')])).toBe('null undefined 1 true 10 Symbol(s)');
    expect(formatLogArgs([function named() {}])).toBe('[Function named]');
    expect(formatLogArgs([new Array(201).fill(1)])).toBe('"[Array(201) truncated]"');
  });
});

// ═══════════════════════════════════════════════════════════════════
// error-origin
// ═══════════════════════════════════════════════════════════════════

describe('error-origin', () => {
  const OWN = normalizeScriptUrl('tauri://localhost/scripts/extensions/third-party/shujuku/index.js?v=4624#x');

  it('normalizeScriptUrl strips query/fragment, trims and handles empty inputs', () => {
    expect(OWN).toBe('tauri://localhost/scripts/extensions/third-party/shujuku/index.js');
    expect(normalizeScriptUrl('  https://x.test/a.js?b=1#c  ')).toBe('https://x.test/a.js');
    expect(normalizeScriptUrl(null)).toBe('');
    expect(normalizeScriptUrl(undefined)).toBe('');
    expect(normalizeScriptUrl('plain.js')).toBe('plain.js');
  });

  it('classifies an own stack frame (even with cache-busting params) as own', () => {
    const stack = 'Error: boom\n    at fill (tauri://localhost/scripts/extensions/third-party/shujuku/index.js?v=4624:120:9)';
    expect(classifyGlobalErrorOrigin(stack, OWN)).toBe('own');
    expect(classifyGlobalErrorOrigin('Error', OWN, 'tauri://localhost/scripts/extensions/third-party/shujuku/index.js?x=1:1:1')).toBe('own');
  });

  it('matches percent-encoded script URLs after decoding', () => {
    const encodedOwn = normalizeScriptUrl('tauri://localhost/scripts/%E6%95%B0%E6%8D%AE/index.js');
    const decodedOwn = normalizeScriptUrl('tauri://localhost/scripts/数据/index.js');
    const stack = 'Error: x\n    at f (tauri://localhost/scripts/%E6%95%B0%E6%8D%AE/index.js:1:1)';
    expect(classifyGlobalErrorOrigin(stack, decodedOwn)).toBe('own');
    expect(classifyGlobalErrorOrigin(stack, encodedOwn)).toBe('own');
  });

  it('classifies host or other-extension frames as foreign', () => {
    const stack = [
      'invalidate@tauri://localhost/tauri/main/services/embedded-runtime/embedded-runtime-manager.js:324:28',
      'registerWrapper@tauri://localhost/tauri/main/adapters/embedded-runtime/js-slash-runner-runtime-adapter.js:96:27',
    ].join('\n');
    expect(classifyGlobalErrorOrigin(stack, OWN)).toBe('foreign');
    expect(classifyGlobalErrorOrigin('Error', OWN, 'https://cdn.example.com/other.js:1:1')).toBe('foreign');
  });

  it('returns unknown when no location is present or own URL is missing', () => {
    expect(classifyGlobalErrorOrigin('TypeError: x is undefined', OWN)).toBe('unknown');
    expect(classifyGlobalErrorOrigin('请求 https://api.example.com 失败', OWN)).toBe('unknown');
    expect(classifyGlobalErrorOrigin('at a (tauri://localhost/x.js:1:1)', '')).toBe('unknown');
    expect(classifyGlobalErrorOrigin(undefined, OWN)).toBe('unknown');
  });

  it('handles blob: URLs and ignores a filename without a scheme', () => {
    const ownBlob = 'blob:tauri://localhost/1234';
    expect(classifyGlobalErrorOrigin('Error', ownBlob, 'blob:tauri://localhost/1234')).toBe('own');
    expect(classifyGlobalErrorOrigin('Error', OWN, 'index.js')).toBe('unknown');
  });
});

// ═══════════════════════════════════════════════════════════════════
// sql-utils: splitting
// ═══════════════════════════════════════════════════════════════════

describe('splitSqlStatements', () => {
  it('splits on semicolons outside quotes and comments', () => {
    expect(splitSqlStatements("INSERT INTO t VALUES (1, 'a;b'); UPDATE t SET x = \"c;d\"; DELETE FROM t")).toEqual([
      "INSERT INTO t VALUES (1, 'a;b')",
      'UPDATE t SET x = "c;d"',
      'DELETE FROM t',
    ]);
  });

  it('handles doubled quote escapes', () => {
    expect(splitSqlStatements("INSERT INTO t VALUES ('it''s; ok'); SELECT 1")).toEqual([
      "INSERT INTO t VALUES ('it''s; ok')",
      'SELECT 1',
    ]);
    expect(splitSqlStatements('SELECT "a""b;c" FROM t; SELECT 2')).toEqual([
      'SELECT "a""b;c" FROM t',
      'SELECT 2',
    ]);
  });

  it('strips line and block comments and ignores semicolons within them', () => {
    expect(splitSqlStatements('-- 更新角色; 补充说明\nUPDATE t SET hp = 1 WHERE row_id = 1; -- 结尾注释')).toEqual([
      'UPDATE t SET hp = 1 WHERE row_id = 1',
    ]);
    expect(splitSqlStatements('UPDATE t /* 说明; 不是分隔 */ SET hp = 2; /* 只有注释 */')).toEqual([
      'UPDATE t   SET hp = 2',
    ]);
  });

  it('treats comment markers inside quotes as content', () => {
    expect(splitSqlStatements("INSERT INTO t VALUES ('a -- b', '/* c */'); SELECT 2")).toEqual([
      "INSERT INTO t VALUES ('a -- b', '/* c */')",
      'SELECT 2',
    ]);
  });

  it('supports backtick and bracket identifiers', () => {
    expect(splitSqlStatements('SELECT [a;b], `c;d` FROM t; SELECT 3')).toEqual([
      'SELECT [a;b], `c;d` FROM t',
      'SELECT 3',
    ]);
  });

  it('drops empty and comment-only statements', () => {
    expect(splitSqlStatements('')).toEqual([]);
    expect(splitSqlStatements('  \n ; ; ')).toEqual([]);
    expect(splitSqlStatements('-- 只有注释\n/* 还有块注释 */')).toEqual([]);
  });

  it('keeps an unterminated string by default and throws with strictQuotes', () => {
    expect(splitSqlStatements("INSERT INTO t VALUES ('abc; def")).toEqual(["INSERT INTO t VALUES ('abc; def"]);
    expect(() => splitSqlStatements("INSERT INTO t VALUES ('abc", { strictQuotes: true })).toThrow('未闭合');
    expect(splitSqlStatements('SELECT [abc; def')).toEqual(['SELECT [abc; def']);
  });

  it('scanSqlStatements reports an open quote flag', () => {
    expect(scanSqlStatements('SELECT 1; SELECT 2')).toEqual({ statements: ['SELECT 1', 'SELECT 2'], openQuote: false });
    expect(scanSqlStatements("SELECT 'x").openQuote).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════
// sql-utils: restricted DML validation
// ═══════════════════════════════════════════════════════════════════

describe('validateRestrictedSqlDml', () => {
  it('accepts safe SELECT/INSERT/UPDATE/DELETE statements including WITH queries', () => {
    expect(validateRestrictedSqlDml('SELECT * FROM t')).toMatchObject({ valid: true, errors: [] });
    expect(validateRestrictedSqlDml("INSERT INTO t (id, name) VALUES (1, 'a'); UPDATE t SET name = 'b' WHERE id = 1; DELETE FROM t WHERE id = 1")).toMatchObject({ valid: true });
    expect(validateRestrictedSqlDml('WITH cte AS (SELECT id FROM t) SELECT * FROM cte')).toMatchObject({ valid: true });
    expect(validateRestrictedSqlDml('  -- comment only  ')).toMatchObject({ valid: true, statements: [] });
    expect(validateRestrictedSqlDml('')).toMatchObject({ valid: true, statements: [] });
  });

  it('ignores keywords inside string literals and comments', () => {
    const result = validateRestrictedSqlDml(
      "INSERT INTO t (note) VALUES ('DROP TABLE x; PRAGMA user_version; VACUUM'); -- DROP TABLE y\nSELECT 'ATTACH'",
    );
    expect(result.valid).toBe(true);
  });

  it.each([
    'DROP TABLE t',
    'ALTER TABLE t ADD COLUMN x TEXT',
    'CREATE TABLE t (id INTEGER)',
    'ATTACH DATABASE x AS y',
    'DETACH DATABASE y',
    'PRAGMA user_version = 1',
    'VACUUM',
    'REINDEX',
    'ANALYZE',
    'BEGIN TRANSACTION',
    'COMMIT',
    'ROLLBACK',
    'REPLACE INTO t (id) VALUES (1)',
    'EXPLAIN SELECT 1',
  ])('rejects unsafe statement: %s', (sql) => {
    const result = validateRestrictedSqlDml(sql);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('reports the offending statement index in multi-statement input', () => {
    const result = validateRestrictedSqlDml("SELECT 1; DROP TABLE t; SELECT 2");
    expect(result.valid).toBe(false);
    expect(result.statements).toHaveLength(3);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('第 2 条语句');
    expect(result.errors[0]).toContain('DROP');
  });

  it('rejects unterminated string literals', () => {
    const result = validateRestrictedSqlDml("SELECT 'unterminated");
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toContain('未闭合');
  });

  it('allows schema statements only in schema-migration mode while still blocking ATTACH/VACUUM', () => {
    expect(validateRestrictedSqlDml('CREATE TABLE t (id INTEGER)', { allowSchemaStatements: true }).valid).toBe(true);
    expect(validateRestrictedSqlDml('DROP TABLE t', { allowSchemaStatements: true }).valid).toBe(true);
    expect(validateRestrictedSqlDml('ALTER TABLE t ADD COLUMN name TEXT', { allowSchemaStatements: true }).valid).toBe(true);
    expect(validateRestrictedSqlDml('PRAGMA table_info(t)', { allowSchemaStatements: true }).valid).toBe(true);
    expect(validateRestrictedSqlDml('ATTACH DATABASE x AS y', { allowSchemaStatements: true }).valid).toBe(false);
    expect(validateRestrictedSqlDml('VACUUM', { allowSchemaStatements: true }).valid).toBe(false);
  });

  it('rejects destructive keywords hidden behind a WITH statement', () => {
    expect(validateRestrictedSqlDml('WITH cte AS (SELECT 1) DROP TABLE t').valid).toBe(false);
    expect(validateRestrictedSqlDml('WITH cte AS (SELECT 1) SELECT * FROM cte').valid).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════
// sql-utils: identifiers
// ═══════════════════════════════════════════════════════════════════

describe('toSqlIdentifier / quoteSqlIdent', () => {
  it('maps Chinese and mixed names deterministically through pinyin', () => {
    expect(toSqlIdentifier('物品名称')).toBe('wu_pin_ming_cheng');
    expect(toSqlIdentifier('角色 Level')).toBe('jue_se_level');
    expect(toSqlIdentifier('物品名称')).toBe(toSqlIdentifier('物品名称'));
    expect(toSqlIdentifier('地点类型')).toBe('di_dian_lei_xing');
  });

  it('normalizes ASCII case, whitespace and punctuation', () => {
    expect(toSqlIdentifier('  Name  ')).toBe('name');
    expect(toSqlIdentifier('a b')).toBe('a_b');
    expect(toSqlIdentifier('a-b')).toBe('a_b');
    expect(toSqlIdentifier('HTTPServer_URL')).toBe('httpserver_url');
  });

  it('prefixes leading digits, reserved words, row_id and reserved prefixes', () => {
    expect(toSqlIdentifier('2026')).toBe('col_2026');
    expect(toSqlIdentifier('select')).toBe('col_select');
    expect(toSqlIdentifier('table')).toBe('col_table');
    expect(toSqlIdentifier('returning')).toBe('col_returning');
    expect(toSqlIdentifier('row_id')).toBe('col_row_id');
    expect(toSqlIdentifier('sqlite_master')).toBe('col_sqlite_master');
    expect(toSqlIdentifier('_acu_sheet_meta')).toMatch(/^col_/);
  });

  it('produces stable hash-based fallbacks for empty or slug-less inputs', () => {
    expect(toSqlIdentifier('')).toBe('col');
    expect(toSqlIdentifier('   ')).toBe('col');
    const first = toSqlIdentifier('😀');
    const second = toSqlIdentifier('😎');
    expect(first).toMatch(/^col_[a-z0-9]+$/);
    expect(toSqlIdentifier('😀')).toBe(first);
    expect(first).not.toBe(second);
  });

  it('truncates long names to at most 48 characters', () => {
    const long = toSqlIdentifier('a'.repeat(100));
    expect(long.length).toBeLessThanOrEqual(48);
    expect(long).toBe('a'.repeat(48));
  });

  it('quotes identifiers with doubled double quotes', () => {
    expect(quoteSqlIdent('users')).toBe('"users"');
    expect(quoteSqlIdent('a"b')).toBe('"a""b"');
    expect(quoteSqlIdent('表 名')).toBe('"表 名"');
  });
});

// ═══════════════════════════════════════════════════════════════════
// sql-utils: DDL parsing
// ═══════════════════════════════════════════════════════════════════

describe('parseDdlColumns', () => {
  it('parses table name, column definitions, types, constraints and comments', () => {
    const ddl = [
      'CREATE TABLE users ( -- 用户表',
      '  row_id INTEGER PRIMARY KEY, -- 行号',
      '  name TEXT NOT NULL, -- 名称',
      '  score REAL DEFAULT 0, -- 分数',
      "  note TEXT DEFAULT 'a, b -- not comment',",
      '  UNIQUE(name)',
      ');',
    ].join('\n');
    const parsed = parseDdlColumns(ddl);
    expect(parsed.tableName).toBe('users');
    expect(parsed.columns.map((column) => column.name)).toEqual(['row_id', 'name', 'score', 'note']);
    expect(parsed.columns.map((column) => column.declaredType)).toEqual(['INTEGER', 'TEXT', 'REAL', 'TEXT']);
    expect(parsed.columns.map((column) => column.comment)).toEqual(['行号', '名称', '分数', null]);
    expect(parsed.columns[0].isPrimaryKey).toBe(true);
    expect(parsed.columns[1].isNotNull).toBe(true);
    expect(parsed.columns[1].isPrimaryKey).toBe(false);
    expect(parsed.columns[2].hasDefault).toBe(true);
    expect(parsed.columns[2].defaultExpression).toBe('0');
    expect(parsed.columns[3].defaultExpression).toBe("'a, b -- not comment'");
    expect(parsed.columns[3].hasDefault).toBe(true);
    expect(parsed.columns[0].definition).toBe('row_id INTEGER PRIMARY KEY');
  });

  it('supports quoted names, TEMP tables and IF NOT EXISTS', () => {
    const quoted = parseDdlColumns('CREATE TABLE IF NOT EXISTS "my table" ("名称" TEXT, `id` INTEGER PRIMARY KEY)');
    expect(quoted.tableName).toBe('my table');
    expect(quoted.columns.map((column) => column.name)).toEqual(['名称', 'id']);
    expect(quoted.columns.map((column) => column.declaredType)).toEqual(['TEXT', 'INTEGER']);

    const temp = parseDdlColumns('CREATE TEMP TABLE tmp (row_id INTEGER PRIMARY KEY)');
    expect(temp.tableName).toBe('tmp');
    expect(temp.columns).toHaveLength(1);
  });

  it('handles nested parentheses, comma-containing defaults and inline comments', () => {
    const ddl = [
      'CREATE TABLE t (',
      '  row_id INTEGER PRIMARY KEY,',
      '  amount DECIMAL(10, 2) NOT NULL DEFAULT (0), -- 金额',
      "  label TEXT DEFAULT 'x,y(z)', -- 标签",
      '  CHECK (amount >= 0)',
      ')',
    ].join('\n');
    const parsed = parseDdlColumns(ddl);
    expect(parsed.columns.map((column) => column.name)).toEqual(['row_id', 'amount', 'label']);
    expect(parsed.columns[1].declaredType).toBe('DECIMAL');
    expect(parsed.columns[1].isNotNull).toBe(true);
    expect(parsed.columns[1].defaultExpression).toBe('(0)');
    expect(parsed.columns[1].comment).toBe('金额');
    expect(parsed.columns[2].defaultExpression).toBe("'x,y(z)'");
    expect(parsed.columns[2].comment).toBe('标签');
  });

  it('attaches comments to the last column starting on the comment line and ignores lone comment lines', () => {
    const ddl = [
      'CREATE TABLE t (',
      '  -- 独立注释不应归属下一列',
      '  a TEXT, b TEXT -- 属于 b',
      '  , c TEXT -- 属于 c',
      ')',
    ].join('\n');
    const parsed = parseDdlColumns(ddl);
    expect(parsed.columns.map((column) => column.name)).toEqual(['a', 'b', 'c']);
    expect(parsed.columns[0].comment).toBeNull();
    expect(parsed.columns[1].comment).toBe('属于 b');
    expect(parsed.columns[2].comment).toBe('属于 c');
  });

  it('returns an empty result for non-CREATE TABLE input', () => {
    expect(parseDdlColumns('')).toEqual({ tableName: null, columns: [] });
    expect(parseDdlColumns('SELECT * FROM t')).toEqual({ tableName: null, columns: [] });
    expect(parseDdlColumns('CREATE INDEX idx ON t (a)')).toEqual({ tableName: null, columns: [] });
  });
});

// ═══════════════════════════════════════════════════════════════════
// text helpers
// ═══════════════════════════════════════════════════════════════════

describe('text normalization helpers', () => {
  it('normalizeLineEndings converts CRLF and CR to LF', () => {
    expect(normalizeLineEndings('a\r\nb\rc\nd')).toBe('a\nb\nc\nd');
    expect(normalizeLineEndings('')).toBe('');
  });

  it('trimBlankLines removes only leading and trailing whitespace-only lines', () => {
    expect(trimBlankLines('\n  \n  hello  \n\n world \n \n')).toBe('  hello  \n\n world ');
    expect(trimBlankLines('   \n\t\n')).toBe('');
    expect(trimBlankLines('one line')).toBe('one line');
    expect(trimBlankLines('a\r\n\r\nb\r\n')).toBe('a\r\n\r\nb');
  });
});

describe('parseBoundaryRanges', () => {
  it('parses comma-separated singletons and inclusive ranges', () => {
    expect(parseBoundaryRanges('1-5,8,10-12')).toEqual([
      { start: 1, end: 5 },
      { start: 8, end: 8 },
      { start: 10, end: 12 },
    ]);
    expect(parseBoundaryRanges('1 - 5， 8; 10~12')).toEqual([
      { start: 1, end: 5 },
      { start: 8, end: 8 },
      { start: 10, end: 12 },
    ]);
  });

  it('sorts, swaps reversed bounds and merges overlapping or adjacent ranges', () => {
    expect(parseBoundaryRanges('10,3-5,1-2,4-8,12-11')).toEqual([
      { start: 1, end: 8 },
      { start: 10, end: 12 },
    ]);
  });

  it('ignores malformed fragments and empty input', () => {
    expect(parseBoundaryRanges('')).toEqual([]);
    expect(parseBoundaryRanges('abc, -1, 1-, ,3-x, 2')).toEqual([{ start: 2, end: 2 }]);
  });
});

describe('XML tag content helpers', () => {
  it('extracts inner content case-insensitively, supporting attributes and trimming', () => {
    const text = 'before <TABLEEDIT data-x="1">\n  SELECT 1;\n</tableEdit> after';
    expect(extractXmlTagContent(text, 'tableEdit')).toBe('SELECT 1;');
    expect(extractXmlTagContent('<content>hello</content>', 'CONTENT')).toBe('hello');
    expect(extractXmlTagContent('<tag></tag>', 'tag')).toBe('');
  });

  it('returns null when the tag pair is missing or the name is empty', () => {
    expect(extractXmlTagContent('<content>hello</content>', 'recall')).toBeNull();
    expect(extractXmlTagContent('<tags>no</tags>', 'tag')).toBeNull();
    expect(extractXmlTagContent('anything', '')).toBeNull();
  });

  it('replaces the inner content of the first matching pair and preserves tags/attributes', () => {
    const source = 'a<tag x="1">old</tag>b<tag>second</tag>';
    expect(replaceXmlTagContent(source, 'tag', 'new')).toBe('a<tag x="1">new</tag>b<tag>second</tag>');
    expect(replaceXmlTagContent('no tag here', 'tag', 'new')).toBe('no tag here');
    expect(replaceXmlTagContent('<TAG>old</TAG>', 'tag', '$&$1')).toBe('<TAG>$&$1</TAG>');
    expect(replaceXmlTagContent('text', '', 'new')).toBe('text');
  });

  it('strips closed reasoning blocks and dangling tags for all supported names', () => {
    expect(stripThinkingTags('a<think>secret</think>b')).toBe('ab');
    expect(stripThinkingTags('a<thinking foo="1">x</thinking>b')).toBe('ab');
    expect(stripThinkingTags('a<thought>x</thought><reasoning>y</reasoning><analysis>z</analysis>b')).toBe('ab');
    expect(stripThinkingTags('a<think>only close tag</think>b<think>')).toBe('ab');
    expect(stripThinkingTags('a</think>b')).toBe('ab');
    expect(stripThinkingTags('<thinking>keep? no</thinking> ok')).toBe(' ok');
    expect(stripThinkingTags('plain text')).toBe('plain text');
    expect(stripThinkingTags('')).toBe('');
  });
});

describe('AI floor helpers', () => {
  const user = { is_user: true, mes: 'user' };
  const ai = { is_user: false, mes: 'ai' };
  const narrator = { is_user: false, mes: 'narrator', extra: { type: 'narrator' } };
  const tool = { role: 'tool', is_system: true, is_user: false, mes: 'tool' };
  const unhiddenTool = { role: 'tool', is_system: false, is_user: false, mes: 'tool' };
  const hidden = { is_user: false, is_system: true, mes: 'hidden' };

  it('isAiFloor counts narrator but excludes user, hidden and tool messages', () => {
    expect(isAiFloor(ai)).toBe(true);
    expect(isAiFloor(narrator)).toBe(true);
    expect(isAiFloor(user)).toBe(false);
    expect(isAiFloor(hidden)).toBe(false);
    expect(isAiFloor(tool)).toBe(false);
    expect(isAiFloor(unhiddenTool)).toBe(false);
    expect(isAiFloor(null)).toBe(false);
    expect(isAiFloor('text')).toBe(false);
  });

  it('countAiFloors and getAiFloorPositions agree, handle sparse/non-array inputs', () => {
    const chat = [user, ai, narrator, hidden, tool, ai];
    expect(countAiFloors(chat)).toBe(3);
    expect(getAiFloorPositions(chat)).toEqual([1, 2, 5]);
    expect(getAiFloorPositions(chat)).toHaveLength(countAiFloors(chat));

    const sparse = new Array(5);
    sparse[1] = ai;
    sparse[3] = user;
    sparse[4] = narrator;
    expect(countAiFloors(sparse)).toBe(2);
    expect(getAiFloorPositions(sparse)).toEqual([1, 4]);

    expect(countAiFloors(null)).toBe(0);
    expect(countAiFloors(undefined)).toBe(0);
    expect(countAiFloors({ length: 2 } as unknown as unknown[])).toBe(0);
    expect(getAiFloorPositions(null)).toEqual([]);
    expect(getAiFloorPositions({ length: 2 } as unknown as unknown[])).toEqual([]);
  });
});
