
import { SqliteEngine } from '../../../data/sqlite/sqlite-engine';
import {
  AGENT_MODULE_FIELD_MATRIX_ACU,
  AGENT_MODULE_SCHEMA_VERSION_ACU,
  AGENT_WRITABLE_MODULES_ACU,
  type AgentModuleFieldRecord_ACU,
  type AgentModuleFieldSnapshot_ACU,
  type AgentModuleFieldStatus_ACU,
  type AgentModuleFieldUpserts_ACU,
  type AgentModuleFieldValue_ACU,
  type AgentModuleFieldWrite_ACU,
  type AgentModuleFloorDelta_ACU,
  type AgentModuleRevisions_ACU,
  type AgentModuleSnapshot_ACU,
  type AgentWritableModule_ACU,
} from './agent-model';

const MODULE_TABLE_PREFIX_ACU = 'mod_';
const BASE_TABLE_ACU = 'snapshot_base';
const META_TABLE_ACU = 'module_meta';
const CHANGES_TABLE_ACU = 'module_changes';
const FIELD_RECORDS_TABLE_ACU = 'field_records';
const FIELD_VALUES_TABLE_ACU = 'field_values';
const FIELD_CHANGES_TABLE_ACU = 'field_changes';

function isRecord_ACU(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneJson_ACU<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function canonicalJson_ACU(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson_ACU).join(',')}]`;
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalJson_ACU(record[key])}`).join(',')}}`;
}

function entryId_ACU(item: unknown): string {
  if (!isRecord_ACU(item) || typeof item.id !== 'string' || !item.id.trim()) return '';
  return item.id;
}

function isWritableModule_ACU(value: unknown): value is AgentWritableModule_ACU {
  return typeof value === 'string' && (AGENT_WRITABLE_MODULES_ACU as readonly string[]).includes(value);
}

function moduleTable_ACU(module: AgentWritableModule_ACU): string {
  return `${MODULE_TABLE_PREFIX_ACU}${module}`;
}

interface AgentModuleSqlViewCounters_ACU {
  materializations: number;
  disposed: number;
}

const sqlViewCounters_ACU: AgentModuleSqlViewCounters_ACU = { materializations: 0, disposed: 0 };
let sqlViewCountersEnabled_ACU = false;

export function __resetAgentModuleSqlViewCountersForTests_ACU(): void {
  sqlViewCounters_ACU.materializations = 0;
  sqlViewCounters_ACU.disposed = 0;
  sqlViewCountersEnabled_ACU = true;
}

export function __readAgentModuleSqlViewCountersForTests_ACU(): AgentModuleSqlViewCounters_ACU {
  return { ...sqlViewCounters_ACU };
}

export class AgentModuleSqlViewError_ACU extends Error {
  readonly module?: string;
  readonly expected?: number;
  readonly actual?: number;
  constructor(message: string, detail?: { module?: string; expected?: number; actual?: number }) {
    super(message);
    this.name = 'AgentModuleSqlViewError_ACU';
    this.module = detail?.module;
    this.expected = detail?.expected;
    this.actual = detail?.actual;
  }
}

export interface AgentModuleSqlRowWrite_ACU {
  module: AgentWritableModule_ACU;
  upserts?: readonly unknown[];
  removedIds?: readonly string[];
  expectedRevision: number;
}

export interface AgentModuleSqlFieldBatch_ACU {
  module: AgentWritableModule_ACU;
  expectedRevision: number;
  updatedAt: number;
  fieldWrites?: Record<string, Record<string, AgentModuleFieldWrite_ACU>>;
  discardPartialIds?: readonly string[];
}

export interface AgentModuleSqlView_ACU {
  readonly engine: SqliteEngine;
  hasChanges(): boolean;
  applyRowWrite(input: AgentModuleSqlRowWrite_ACU): number;
  applyFieldBatch(input: AgentModuleSqlFieldBatch_ACU): number;
  exportDelta(): Pick<AgentModuleFloorDelta_ACU, 'writes' | 'removedIds' | 'revisions' | 'fieldUpserts'>;
  readSnapshot(): AgentModuleSnapshot_ACU;
  readFieldRecord(module: AgentWritableModule_ACU, id: string): AgentModuleFieldRecord_ACU | null;
  readPartialRecords(module?: AgentWritableModule_ACU): AgentModuleFieldRecord_ACU[];
  dispose(): void;
}

function createSchema_ACU(engine: SqliteEngine): void {
  for (const module of AGENT_WRITABLE_MODULES_ACU) {
    engine.run(`CREATE TABLE ${moduleTable_ACU(module)} (id TEXT PRIMARY KEY, payload TEXT NOT NULL)`);
  }
  engine.run(`CREATE TABLE ${META_TABLE_ACU} (module TEXT PRIMARY KEY, revision INTEGER NOT NULL)`);
  engine.run(`CREATE TABLE ${CHANGES_TABLE_ACU} (seq INTEGER PRIMARY KEY AUTOINCREMENT, module TEXT NOT NULL, change_key TEXT NOT NULL, change_kind TEXT NOT NULL, payload TEXT)`);
  engine.run(`CREATE TABLE ${BASE_TABLE_ACU} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  engine.run(`CREATE TABLE ${FIELD_RECORDS_TABLE_ACU} (module TEXT NOT NULL, id TEXT NOT NULL, status TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (module, id))`);
  engine.run(`CREATE TABLE ${FIELD_VALUES_TABLE_ACU} (module TEXT NOT NULL, id TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (module, id, field))`);
  engine.run(`CREATE TABLE ${FIELD_CHANGES_TABLE_ACU} (seq INTEGER PRIMARY KEY AUTOINCREMENT, module TEXT NOT NULL, id TEXT NOT NULL, field TEXT NOT NULL)`);
}

function readRevision_ACU(engine: SqliteEngine, module: AgentWritableModule_ACU | 'userRequirements'): number {
  const rows = engine.query(`SELECT revision FROM ${META_TABLE_ACU} WHERE module = ?`, [module]).values;
  if (!rows.length) return 0;
  const value = Number(rows[0][0]);
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

function recordChange_ACU(engine: SqliteEngine, module: string, key: string, kind: 'upsert' | 'remove', payload: string | null): void {
  engine.run(`INSERT INTO ${CHANGES_TABLE_ACU} (module, change_key, change_kind, payload) VALUES (?, ?, ?, ?)`, [module, key, kind, payload]);
}

interface FieldRecordRow_ACU {
  status: AgentModuleFieldStatus_ACU;
  updatedAt: number;
}

function readFieldRecordRow_ACU(engine: SqliteEngine, module: string, id: string): FieldRecordRow_ACU | null {
  const rows = engine.query(`SELECT status, updated_at FROM ${FIELD_RECORDS_TABLE_ACU} WHERE module = ? AND id = ?`, [module, id]).values;
  if (!rows.length) return null;
  return { status: String(rows[0][0]) as AgentModuleFieldStatus_ACU, updatedAt: Number(rows[0][1]) };
}

interface FieldValueRow_ACU {
  canonical: string;
  revision: number;
  updatedAt: number;
}

function readFieldValueRows_ACU(engine: SqliteEngine, module: string, id: string): Map<string, FieldValueRow_ACU> {
  const rows = engine.query(`SELECT field, value, revision, updated_at FROM ${FIELD_VALUES_TABLE_ACU} WHERE module = ? AND id = ?`, [module, id]).values;
  const map = new Map<string, FieldValueRow_ACU>();
  for (const row of rows) {
    map.set(String(row[0]), { canonical: String(row[1]), revision: Number(row[2]), updatedAt: Number(row[3]) });
  }
  return map;
}

function recordFieldChange_ACU(engine: SqliteEngine, module: string, id: string, field: string): void {
  engine.run(`INSERT INTO ${FIELD_CHANGES_TABLE_ACU} (module, id, field) VALUES (?, ?, ?)`, [module, id, field]);
}

function recomputeFieldStatus_ACU(module: AgentWritableModule_ACU, fields: Map<string, FieldValueRow_ACU>): AgentModuleFieldStatus_ACU {
  const matrix = AGENT_MODULE_FIELD_MATRIX_ACU[module];
  return matrix.required.every(field => fields.has(field)) ? 'complete' : 'partial';
}

function loadFieldView_ACU(engine: SqliteEngine, fields: AgentModuleFieldSnapshot_ACU | undefined): void {
  if (!fields) return;
  for (const module of AGENT_WRITABLE_MODULES_ACU) {
    const bucket = fields.records[module];
    if (!bucket) continue;
    const matrix = AGENT_MODULE_FIELD_MATRIX_ACU[module];
    for (const [rawId, record] of Object.entries(bucket)) {
      const id = String(record.id || rawId).trim();
      const entries = Object.entries(record.fields ?? {});
      if (!id || !entries.length) continue;
      engine.run(
        `INSERT INTO ${FIELD_RECORDS_TABLE_ACU} (module, id, status, updated_at) VALUES (?, ?, ?, ?)`,
        [module, id, record.status, record.updatedAt],
      );
      for (const [field, entry] of entries) {
        if (!matrix.fields.includes(field)) continue;
        engine.run(
          `INSERT INTO ${FIELD_VALUES_TABLE_ACU} (module, id, field, value, revision, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
          [module, id, field, canonicalJson_ACU(entry.value), entry.revision, entry.updatedAt],
        );
      }
    }
  }
}

function buildFieldRecord_ACU(engine: SqliteEngine, module: AgentWritableModule_ACU, id: string, row: FieldRecordRow_ACU): AgentModuleFieldRecord_ACU {
  const values = readFieldValueRows_ACU(engine, module, id);
  const fields: Record<string, AgentModuleFieldValue_ACU> = {};
  for (const [field, entry] of values) {
    fields[field] = { value: JSON.parse(entry.canonical), revision: entry.revision, updatedAt: entry.updatedAt };
  }
  const matrix = AGENT_MODULE_FIELD_MATRIX_ACU[module];
  return {
    module,
    id,
    status: row.status,
    fields,
    missingFields: row.status === 'partial' ? matrix.required.filter(field => !Object.prototype.hasOwnProperty.call(fields, field)) : [],
    updatedAt: row.updatedAt,
  };
}

function readFieldRecord_ACU(engine: SqliteEngine, module: AgentWritableModule_ACU, id: string): AgentModuleFieldRecord_ACU | null {
  if (!isWritableModule_ACU(module)) throw new AgentModuleSqlViewError_ACU(`未知资料模块: ${String(module)}`);
  const normalized = String(id ?? '').trim();
  if (!normalized) return null;
  const row = readFieldRecordRow_ACU(engine, module, normalized);
  if (!row) return null;
  return buildFieldRecord_ACU(engine, module, normalized, row);
}

function readPartialRecords_ACU(engine: SqliteEngine, module?: AgentWritableModule_ACU): AgentModuleFieldRecord_ACU[] {
  if (module !== undefined && !isWritableModule_ACU(module)) throw new AgentModuleSqlViewError_ACU(`未知资料模块: ${String(module)}`);
  const records: AgentModuleFieldRecord_ACU[] = [];
  for (const key of module ? [module] : AGENT_WRITABLE_MODULES_ACU) {
    const rows = engine.query(`SELECT id, updated_at FROM ${FIELD_RECORDS_TABLE_ACU} WHERE module = ? AND status = 'partial' ORDER BY id`, [key]).values;
    for (const row of rows) {
      records.push(buildFieldRecord_ACU(engine, key, String(row[0]), { status: 'partial', updatedAt: Number(row[1]) }));
    }
  }
  return records;
}

function loadSnapshot_ACU(engine: SqliteEngine, snapshot: AgentModuleSnapshot_ACU): void {
  for (const module of AGENT_WRITABLE_MODULES_ACU) {
    for (const entry of snapshot[module] as readonly unknown[]) {
      const id = entryId_ACU(entry);
      if (!id) throw new AgentModuleSqlViewError_ACU(`模块 ${module} 存在无 id 条目，无法物化进 SQL 视图`, { module });
      engine.run(`INSERT INTO ${moduleTable_ACU(module)} (id, payload) VALUES (?, ?)`, [id, JSON.stringify(entry)]);
    }
    engine.run(`INSERT INTO ${META_TABLE_ACU} (module, revision) VALUES (?, ?)`, [module, snapshot.revisions[module]]);
  }
  engine.run(`INSERT INTO ${META_TABLE_ACU} (module, revision) VALUES (?, ?)`, ['userRequirements', snapshot.revisions.userRequirements]);
  engine.run(`INSERT INTO ${BASE_TABLE_ACU} (key, value) VALUES ('settledThroughIndex', ?)`, [String(snapshot.settledThroughIndex)]);
  engine.run(`INSERT INTO ${BASE_TABLE_ACU} (key, value) VALUES ('updatedAt', ?)`, [String(snapshot.updatedAt)]);
  engine.run(`INSERT INTO ${BASE_TABLE_ACU} (key, value) VALUES ('userRequirements', ?)`, [JSON.stringify(snapshot.userRequirements)]);
  engine.run(`INSERT INTO ${BASE_TABLE_ACU} (key, value) VALUES ('pendingFixes', ?)`, [JSON.stringify(snapshot.pendingFixes)]);
  if (snapshot.settlementBoundary) {
    engine.run(`INSERT INTO ${BASE_TABLE_ACU} (key, value) VALUES ('settlementBoundary', ?)`, [JSON.stringify(snapshot.settlementBoundary)]);
  }
  if (snapshot.settledPrefixFingerprint) {
    engine.run(`INSERT INTO ${BASE_TABLE_ACU} (key, value) VALUES ('settledPrefixFingerprint', ?)`, [snapshot.settledPrefixFingerprint]);
  }
}

function applyRowWrite_ACU(engine: SqliteEngine, input: AgentModuleSqlRowWrite_ACU): number {
  if (!isWritableModule_ACU(input.module)) {
    throw new AgentModuleSqlViewError_ACU(`未知资料模块: ${String((input as { module?: unknown }).module)}`);
  }
  const module = input.module;
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0) {
    throw new AgentModuleSqlViewError_ACU(`模块 ${module} 的 expectedRevision 非法: ${String(input.expectedRevision)}`, { module });
  }
  for (const item of input.upserts ?? []) {
    if (!entryId_ACU(item)) throw new AgentModuleSqlViewError_ACU(`模块 ${module} upsert 条目缺少合法 id`, { module });
  }
  for (const id of input.removedIds ?? []) {
    if (typeof id !== 'string' || !id.trim()) throw new AgentModuleSqlViewError_ACU(`模块 ${module} removedIds 含非法 id`, { module });
  }
  const table = moduleTable_ACU(module);
  engine.run('BEGIN');
  try {
    const current = readRevision_ACU(engine, module);
    if (current !== input.expectedRevision) {
      throw new AgentModuleSqlViewError_ACU(`模块 ${module} revision 冲突：期望 ${input.expectedRevision}，实际 ${current}`, { module, expected: input.expectedRevision, actual: current });
    }
    for (const id of input.removedIds ?? []) {
      engine.run(`DELETE FROM ${table} WHERE id = ?`, [id]);
      recordChange_ACU(engine, module, id, 'remove', null);
    }
    for (const item of input.upserts ?? []) {
      const id = entryId_ACU(item);
      engine.run(`INSERT INTO ${table} (id, payload) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload`, [id, JSON.stringify(item)]);
      recordChange_ACU(engine, module, id, 'upsert', JSON.stringify(item));
    }
    const next = current + 1;
    engine.run(`UPDATE ${META_TABLE_ACU} SET revision = ? WHERE module = ?`, [next, module]);
    engine.run('COMMIT');
    return next;
  } catch (error) {
    try { engine.run('ROLLBACK'); } catch {  }
    throw error;
  }
}

interface ChangeState_ACU {
  kind: 'upsert' | 'remove';
  payload: string | null;
}

function applyFieldBatch_ACU(engine: SqliteEngine, input: AgentModuleSqlFieldBatch_ACU): number {
  if (!isWritableModule_ACU(input.module)) {
    throw new AgentModuleSqlViewError_ACU(`未知资料模块: ${String((input as { module?: unknown }).module)}`);
  }
  const module = input.module;
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0) {
    throw new AgentModuleSqlViewError_ACU(`模块 ${module} 的 expectedRevision 非法: ${String(input.expectedRevision)}`, { module });
  }
  if (!Number.isFinite(input.updatedAt) || input.updatedAt < 0) {
    throw new AgentModuleSqlViewError_ACU(`模块 ${module} 的 updatedAt 非法: ${String(input.updatedAt)}`, { module });
  }
  const matrix = AGENT_MODULE_FIELD_MATRIX_ACU[module];
  const writeIds = new Map<string, Record<string, AgentModuleFieldWrite_ACU>>();
  for (const [rawId, writes] of Object.entries(input.fieldWrites ?? {})) {
    const id = String(rawId ?? '').trim();
    if (!id) throw new AgentModuleSqlViewError_ACU(`模块 ${module} 逐栏写入含非法 id`, { module });
    if (!isRecord_ACU(writes)) throw new AgentModuleSqlViewError_ACU(`模块 ${module}#${id} 的栏目写集必须是对象`, { module });
    const merged = writeIds.get(id) ?? {};
    for (const [field, write] of Object.entries(writes)) {
      if (!matrix.fields.includes(field)) {
        throw new AgentModuleSqlViewError_ACU(`模块 ${module}#${id} 的栏目 ${field} 不在栏目矩阵`, { module });
      }
      if (!isRecord_ACU(write) || (write.unset !== true && !Object.prototype.hasOwnProperty.call(write, 'value'))) {
        throw new AgentModuleSqlViewError_ACU(`模块 ${module}#${id} 的栏目 ${field} 写入必须给 value 或 unset`, { module });
      }
      merged[field] = write;
    }
    writeIds.set(id, merged);
  }
  const discardIds = new Set<string>();
  for (const rawId of input.discardPartialIds ?? []) {
    const id = String(rawId ?? '').trim();
    if (!id) throw new AgentModuleSqlViewError_ACU(`模块 ${module} 草稿丢弃含非法 id`, { module });
    discardIds.add(id);
  }
  if (!writeIds.size && !discardIds.size) {
    throw new AgentModuleSqlViewError_ACU(`模块 ${module} 的逐栏批次为空`, { module });
  }
  engine.run('BEGIN');
  try {
    const current = readRevision_ACU(engine, module);
    if (current !== input.expectedRevision) {
      throw new AgentModuleSqlViewError_ACU(`模块 ${module} revision 冲突：期望 ${input.expectedRevision}，实际 ${current}`, { module, expected: input.expectedRevision, actual: current });
    }
    for (const [id, writes] of writeIds) {
      engine.run(
        `INSERT INTO ${FIELD_RECORDS_TABLE_ACU} (module, id, status, updated_at) VALUES (?, ?, 'partial', ?) ON CONFLICT(module, id) DO NOTHING`,
        [module, id, input.updatedAt],
      );
      for (const [field, write] of Object.entries(writes)) {
        const rows = engine.query(`SELECT value, revision FROM ${FIELD_VALUES_TABLE_ACU} WHERE module = ? AND id = ? AND field = ?`, [module, id, field]).values;
        if (write.unset === true) {
          if (rows.length) {
            engine.run(`DELETE FROM ${FIELD_VALUES_TABLE_ACU} WHERE module = ? AND id = ? AND field = ?`, [module, id, field]);
          }
          recordFieldChange_ACU(engine, module, id, field);
          continue;
        }
        const canonical = canonicalJson_ACU(write.value);
        if (rows.length && String(rows[0][0]) === canonical) {
          recordFieldChange_ACU(engine, module, id, field);
          continue;
        }
        const revision = rows.length ? Number(rows[0][1]) + 1 : 1;
        engine.run(
          `INSERT INTO ${FIELD_VALUES_TABLE_ACU} (module, id, field, value, revision, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(module, id, field) DO UPDATE SET value = excluded.value, revision = excluded.revision, updated_at = excluded.updated_at`,
          [module, id, field, canonical, revision, input.updatedAt],
        );
        recordFieldChange_ACU(engine, module, id, field);
      }
      const remaining = readFieldValueRows_ACU(engine, module, id);
      const status = remaining.size ? recomputeFieldStatus_ACU(module, remaining) : 'partial';
      if (!remaining.size) {
        engine.run(`DELETE FROM ${FIELD_RECORDS_TABLE_ACU} WHERE module = ? AND id = ?`, [module, id]);
      } else {
        engine.run(`UPDATE ${FIELD_RECORDS_TABLE_ACU} SET status = ?, updated_at = ? WHERE module = ? AND id = ?`, [status, input.updatedAt, module, id]);
      }
    }
    for (const id of discardIds) {
      const values = readFieldValueRows_ACU(engine, module, id);
      for (const field of values.keys()) recordFieldChange_ACU(engine, module, id, field);
      engine.run(`DELETE FROM ${FIELD_VALUES_TABLE_ACU} WHERE module = ? AND id = ?`, [module, id]);
      engine.run(`DELETE FROM ${FIELD_RECORDS_TABLE_ACU} WHERE module = ? AND id = ?`, [module, id]);
    }
    engine.run('COMMIT');
    return current;
  } catch (error) {
    try { engine.run('ROLLBACK'); } catch {  }
    throw error;
  }
}

function exportDelta_ACU(engine: SqliteEngine): Pick<AgentModuleFloorDelta_ACU, 'writes' | 'removedIds' | 'revisions' | 'fieldUpserts'> {
  const rows = engine.query(`SELECT module, change_key, change_kind, payload FROM ${CHANGES_TABLE_ACU} ORDER BY seq`).values;
  const byModule = new Map<string, Map<string, ChangeState_ACU>>();
  for (const row of rows) {
    const module = String(row[0]);
    let bucket = byModule.get(module);
    if (!bucket) {
      bucket = new Map();
      byModule.set(module, bucket);
    }
    bucket.set(String(row[1]), { kind: row[2] as ChangeState_ACU['kind'], payload: row[3] === null || row[3] === undefined ? null : String(row[3]) });
  }
  const writes: Record<string, unknown> = {};
  const removedIds: Record<string, string[]> = {};
  const revisions: Partial<AgentModuleRevisions_ACU> = {};
  for (const [module, bucket] of byModule) {
    if (!isWritableModule_ACU(module)) continue;
    const upserts: unknown[] = [];
    const removed: string[] = [];
    for (const [key, state] of bucket) {
      if (state.kind === 'upsert' && state.payload !== null) upserts.push(JSON.parse(state.payload));
      if (state.kind === 'remove') removed.push(key);
    }
    if (upserts.length) writes[module] = upserts;
    if (removed.length) removedIds[module] = removed;
    revisions[module] = readRevision_ACU(engine, module);
  }
  engine.run(`DELETE FROM ${CHANGES_TABLE_ACU}`);
  const delta: Pick<AgentModuleFloorDelta_ACU, 'writes' | 'removedIds' | 'revisions' | 'fieldUpserts'> = {
    writes: writes as AgentModuleFloorDelta_ACU['writes'],
    revisions,
  };
  if (Object.keys(removedIds).length) delta.removedIds = removedIds as NonNullable<AgentModuleFloorDelta_ACU['removedIds']>;
  const fieldUpserts = exportFieldUpserts_ACU(engine);
  if (fieldUpserts) delta.fieldUpserts = fieldUpserts;
  return delta;
}

function exportFieldUpserts_ACU(engine: SqliteEngine): AgentModuleFieldUpserts_ACU | undefined {
  const rows = engine.query(`SELECT module, id, field FROM ${FIELD_CHANGES_TABLE_ACU} ORDER BY seq`).values;
  const seen = new Map<string, { module: string; id: string; field: string }>();
  for (const row of rows) {
    const module = String(row[0]);
    const id = String(row[1]);
    const field = String(row[2]);
    const key = `${module} ${id} ${field}`;
    if (!seen.has(key)) seen.set(key, { module, id, field });
  }
  const upserts: AgentModuleFieldUpserts_ACU = {};
  let touched = false;
  for (const { module, id, field } of seen.values()) {
    if (!isWritableModule_ACU(module)) continue;
    const valueRows = engine.query(`SELECT value FROM ${FIELD_VALUES_TABLE_ACU} WHERE module = ? AND id = ? AND field = ?`, [module, id, field]).values;
    const write: AgentModuleFieldWrite_ACU = valueRows.length ? { value: JSON.parse(String(valueRows[0][0])) } : { unset: true };
    const bucket = (upserts[module] ??= {});
    const record = (bucket[id] ??= {});
    record[field] = write;
    touched = true;
  }
  engine.run(`DELETE FROM ${FIELD_CHANGES_TABLE_ACU}`);
  return touched ? upserts : undefined;
}

function readSnapshot_ACU(engine: SqliteEngine): AgentModuleSnapshot_ACU {
  const base = new Map(engine.query(`SELECT key, value FROM ${BASE_TABLE_ACU}`).values.map(row => [String(row[0]), String(row[1])]));
  const snapshot = {
    schemaVersion: AGENT_MODULE_SCHEMA_VERSION_ACU,
    settledThroughIndex: Number(base.get('settledThroughIndex') ?? '0'),
    updatedAt: Number(base.get('updatedAt') ?? '0'),
    revisions: {} as AgentModuleRevisions_ACU,
    hooks: [],
    infoGap: [],
    constraints: [],
    storyArc: [],
    chronology: [],
    webRefs: [],
    userRequirements: JSON.parse(base.get('userRequirements') ?? '[]'),
    pendingFixes: JSON.parse(base.get('pendingFixes') ?? '[]'),
    ...(base.has('settlementBoundary') ? { settlementBoundary: JSON.parse(base.get('settlementBoundary')!) } : {}),
  } as unknown as AgentModuleSnapshot_ACU;
  const fingerprint = base.get('settledPrefixFingerprint');
  if (typeof fingerprint === 'string' && fingerprint) {
    (snapshot as { settledPrefixFingerprint?: string }).settledPrefixFingerprint = fingerprint;
  }
  for (const module of AGENT_WRITABLE_MODULES_ACU) {
    const rows = engine.query(`SELECT payload FROM ${moduleTable_ACU(module)} ORDER BY rowid`).values;
    const items = rows.map(row => JSON.parse(String(row[0])));
    (snapshot as unknown as Record<string, unknown>)[module] = items;
    (snapshot.revisions as unknown as Record<string, number>)[module] = readRevision_ACU(engine, module);
  }
  (snapshot.revisions as unknown as Record<string, number>).userRequirements = readRevision_ACU(engine, 'userRequirements');
  return snapshot;
}

export async function materializeAgentModuleSqlView_ACU(
  snapshot: AgentModuleSnapshot_ACU,
  fieldsOrEngine?: AgentModuleFieldSnapshot_ACU | SqliteEngine,
  maybeEngine?: SqliteEngine,
): Promise<AgentModuleSqlView_ACU> {
  if (sqlViewCountersEnabled_ACU) sqlViewCounters_ACU.materializations += 1;
  const db = (fieldsOrEngine instanceof SqliteEngine ? fieldsOrEngine : maybeEngine) ?? new SqliteEngine();
  const fields = fieldsOrEngine instanceof SqliteEngine ? undefined : fieldsOrEngine;
  try {
    await db.init();
    createSchema_ACU(db);
    loadSnapshot_ACU(db, cloneJson_ACU(snapshot));
    loadFieldView_ACU(db, fields ? cloneJson_ACU(fields) : undefined);
  } catch (error) {
    db.dispose();
    if (sqlViewCountersEnabled_ACU) sqlViewCounters_ACU.disposed += 1;
    if (error instanceof AgentModuleSqlViewError_ACU) throw error;
    throw new AgentModuleSqlViewError_ACU(`续写资料 SQL 视物化失败: ${error instanceof Error ? error.message : String(error)}`);
  }
  return {
    engine: db,
    hasChanges: () => Number(db.query(`SELECT (SELECT COUNT(*) FROM ${CHANGES_TABLE_ACU}) + (SELECT COUNT(*) FROM ${FIELD_CHANGES_TABLE_ACU})`).values[0]?.[0] ?? 0) > 0,
    applyRowWrite: input => applyRowWrite_ACU(db, input),
    applyFieldBatch: input => applyFieldBatch_ACU(db, input),
    exportDelta: () => exportDelta_ACU(db),
    readSnapshot: () => readSnapshot_ACU(db),
    readFieldRecord: (module, id) => readFieldRecord_ACU(db, module, id),
    readPartialRecords: module => readPartialRecords_ACU(db, module),
    dispose: () => {
      db.dispose();
      if (sqlViewCountersEnabled_ACU) sqlViewCounters_ACU.disposed += 1;
    },
  };
}
