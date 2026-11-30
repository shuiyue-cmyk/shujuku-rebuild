
import {
  AGENT_MODULE_FIELD_ACU,
  AGENT_MODULE_FIELD_MATRIX_ACU,
  AGENT_MODULE_FRAME_SCHEMA_VERSION_ACU,
  AGENT_WRITABLE_MODULES_ACU,
  type AgentModuleFloorDelta_ACU,
  type AgentModuleFloorFrame_ACU,
  type AgentModuleFieldRecord_ACU,
  type AgentModuleFieldSnapshot_ACU,
  type AgentModuleFieldUpserts_ACU,
  type AgentModuleFieldValue_ACU,
  type AgentModuleFieldWrite_ACU,
  type AgentModuleRevisions_ACU,
  type AgentModuleSnapshot_ACU,
  type AgentWritableModule_ACU,
} from './agent-model';
import { isAiFloor_ACU } from '../../../shared/ai-floor';

export interface AgentModuleFrameDeps_ACU {
  validateSnapshot: (raw: unknown) => AgentModuleSnapshot_ACU | null;
  salvageSnapshot: (raw: unknown) => { snapshot: AgentModuleSnapshot_ACU; problems: string[] } | null;
  emptySnapshot: () => AgentModuleSnapshot_ACU;
  isSnapshotPrefixCompatible?: (snapshot: AgentModuleSnapshot_ACU, chat: readonly unknown[]) => boolean;
  alignSnapshotToFloor?: (snapshot: AgentModuleSnapshot_ACU, chat: readonly unknown[], floor: number) => AgentModuleSnapshot_ACU | null;
  restampPrefix?: (snapshot: AgentModuleSnapshot_ACU, chat: readonly unknown[]) => AgentModuleSnapshot_ACU;
}

export interface AgentModuleFoldCandidate_ACU {
  index: number;
  valid: boolean;
  problems: string[];
}

export interface AgentModuleFoldResult_ACU {
  snapshot: AgentModuleSnapshot_ACU;
  candidates: AgentModuleFoldCandidate_ACU[];
  adoptedIndex: number | null;
  salvaged: boolean;
  checkpointIndex: number | null;
  foldedDeltaCount: number;
  maxDeltaSeq: number;
  contributed: boolean;
  fields: AgentModuleFieldSnapshot_ACU;
  chatLength: number;
  tailFloor: unknown;
}

interface ParsedLegacy_ACU {
  kind: 'legacy';
  snapshot: AgentModuleSnapshot_ACU;
}

interface ParsedFrame_ACU {
  kind: 'frame';
  frame: AgentModuleFloorFrame_ACU;
  problems: string[];
}

interface ParsedBroken_ACU {
  kind: 'broken';
  problems: string[];
  salvaged: AgentModuleSnapshot_ACU | null;
}

type ParsedField_ACU = { kind: 'empty' } | ParsedLegacy_ACU | ParsedFrame_ACU | ParsedBroken_ACU;

let fieldParseMemo_ACU: WeakMap<AgentModuleFrameDeps_ACU, WeakMap<object, ParsedField_ACU>> = new WeakMap();

function isRecord_ACU(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function __resetAgentModuleFrameCachesForTests_ACU(): void {
  fieldParseMemo_ACU = new WeakMap();
}

function cloneJson_ACU<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isWritableModuleKey_ACU(value: string): value is AgentWritableModule_ACU {
  return (AGENT_WRITABLE_MODULES_ACU as readonly string[]).includes(value);
}

function isFieldWrite_ACU(value: unknown): value is AgentModuleFieldWrite_ACU {
  return isRecord_ACU(value) && (value.unset === true || Object.prototype.hasOwnProperty.call(value, 'value'));
}

export function parseAgentModuleFieldUpserts_ACU(raw: unknown): AgentModuleFieldUpserts_ACU | null {
  if (!isRecord_ACU(raw)) return null;
  const parsed: AgentModuleFieldUpserts_ACU = {};
  for (const [moduleKey, moduleUpserts] of Object.entries(raw)) {
    if (!isRecord_ACU(moduleUpserts)) return null;
    if (!isWritableModuleKey_ACU(moduleKey)) continue;
    const matrix = AGENT_MODULE_FIELD_MATRIX_ACU[moduleKey];
    const kept: Record<string, Record<string, AgentModuleFieldWrite_ACU>> = {};
    for (const [rawId, writes] of Object.entries(moduleUpserts)) {
      if (!isRecord_ACU(writes)) return null;
      const id = String(rawId ?? '').trim();
      if (!id) return null;
      const keptFields: Record<string, AgentModuleFieldWrite_ACU> = {};
      for (const [field, write] of Object.entries(writes)) {
        if (!isFieldWrite_ACU(write)) return null;
        if (!matrix.fields.includes(field)) continue;
        keptFields[field] = write.unset === true ? { unset: true } : { value: cloneJson_ACU(write.value) };
      }
      if (Object.keys(keptFields).length) kept[id] = { ...(kept[id] ?? {}), ...keptFields };
    }
    if (Object.keys(kept).length) parsed[moduleKey] = kept;
  }
  return parsed;
}

export function readMessageSwipeId_ACU(message: unknown): string {
  if (!isRecord_ACU(message)) return '0';
  const swipeId = message.swipe_id;
  return typeof swipeId === 'number' && Number.isInteger(swipeId) && swipeId >= 0 ? String(swipeId) : '0';
}

function resolveFrameFloor_ACU(chat: readonly unknown[], targetIndex: number): number {
  for (let index = Math.min(targetIndex, chat.length - 1); index >= 0; index -= 1) {
    if (isAiFloor_ACU(chat[index])) return index;
  }
  return -1;
}

function collectStrayFrameFloors_ACU(chat: readonly unknown[], deps: AgentModuleFrameDeps_ACU): number[] {
  const stray: number[] = [];
  for (let index = 0; index < chat.length; index += 1) {
    const message = chat[index];
    if (isAiFloor_ACU(message)) continue;
    const raw = fieldOf_ACU(message);
    if (raw === undefined) continue;
    const parsed = parseField_ACU(raw, deps);
    if (parsed.kind !== 'frame') continue;
    const swipeId = readMessageSwipeId_ACU(message);
    const carriesCurrentSwipe = (parsed.frame.checkpoint && parsed.frame.checkpoint.swipeId === swipeId)
      || parsed.frame.deltas.some(delta => delta.swipeId === swipeId);
    if (!carriesCurrentSwipe) continue;
    stray.push(index);
  }
  return stray;
}

function removeCurrentSwipeFrame_ACU(message: unknown): void {
  if (!isRecord_ACU(message)) return;
  const raw = message[AGENT_MODULE_FIELD_ACU];
  if (raw === undefined || !isRecord_ACU(raw)) return;
  const swipeId = readMessageSwipeId_ACU(message);
  const next: Record<string, unknown> = { ...raw };
  if (isRecord_ACU(next.checkpoint) && next.checkpoint.swipeId === swipeId) delete next.checkpoint;
  if (Array.isArray(next.deltas)) {
    next.deltas = (next.deltas as Array<Record<string, unknown>>).filter(delta => delta?.swipeId !== swipeId);
  }
  const emptied = next.checkpoint === undefined && Array.isArray(next.deltas) && next.deltas.length === 0;
  if (emptied) delete message[AGENT_MODULE_FIELD_ACU];
  else message[AGENT_MODULE_FIELD_ACU] = next;
}

function restampFoldedSnapshot_ACU(
  deps: AgentModuleFrameDeps_ACU,
  snapshot: AgentModuleSnapshot_ACU,
  chat: readonly unknown[],
  floor: number,
): AgentModuleSnapshot_ACU {
  const clampedWaterline = Math.min(Math.max(snapshot.settledThroughIndex, 0), Math.max(floor, 0));
  const next: AgentModuleSnapshot_ACU = { ...snapshot, settledThroughIndex: clampedWaterline };
  if (deps.restampPrefix) return deps.restampPrefix(next, chat);
  delete (next as { settledPrefixFingerprint?: string }).settledPrefixFingerprint;
  return next;
}

function alignSnapshotToFloor_ACU(
  deps: AgentModuleFrameDeps_ACU,
  snapshot: AgentModuleSnapshot_ACU,
  chat: readonly unknown[],
  floor: number,
): AgentModuleSnapshot_ACU {
  if (snapshot.settledThroughIndex <= floor) return snapshot;
  if (!deps.alignSnapshotToFloor) return snapshot;
  try {
    return deps.alignSnapshotToFloor(snapshot, chat, floor) ?? snapshot;
  } catch {
    return snapshot;
  }
}

function clampWaterline_ACU(value: number, targetIndex: number): number {
  if (!Number.isInteger(value) || value < 0) return 0;
  return Math.min(value, Math.max(0, targetIndex));
}

function semanticPayload_ACU(snapshot: AgentModuleSnapshot_ACU): string {
  return JSON.stringify({
    settledThroughIndex: snapshot.settledThroughIndex,
    revisions: snapshot.revisions,
    hooks: snapshot.hooks,
    infoGap: snapshot.infoGap,
    constraints: snapshot.constraints,
    storyArc: snapshot.storyArc,
    chronology: snapshot.chronology,
    webRefs: snapshot.webRefs,
    userRequirements: snapshot.userRequirements ?? [],
    materialCompletion: snapshot.materialCompletion,
    pendingFixes: snapshot.pendingFixes ?? [],
    ...(snapshot.settlementBoundary ? { settlementBoundary: snapshot.settlementBoundary } : {}),
  });
}

function sameSemantic_ACU(left: AgentModuleSnapshot_ACU, right: AgentModuleSnapshot_ACU): boolean {
  return semanticPayload_ACU(left) === semanticPayload_ACU(right);
}

function emptyFrame_ACU(): AgentModuleFloorFrame_ACU {
  return { schemaVersion: AGENT_MODULE_FRAME_SCHEMA_VERSION_ACU, deltas: [] };
}

function isCompatibleBaseline_ACU(
  snapshot: AgentModuleSnapshot_ACU,
  chat: readonly unknown[],
  deps: AgentModuleFrameDeps_ACU,
): boolean {
  if (!deps.isSnapshotPrefixCompatible) return true;
  try {
    return deps.isSnapshotPrefixCompatible(snapshot, chat);
  } catch {
    return false;
  }
}

function parseDelta_ACU(raw: unknown, deps: AgentModuleFrameDeps_ACU): AgentModuleFloorDelta_ACU | null {
  if (!isRecord_ACU(raw)) return null;
  if (typeof raw.seq !== 'number' || !Number.isInteger(raw.seq) || raw.seq < 1) return null;
  if (typeof raw.swipeId !== 'string' || !raw.swipeId.trim()) return null;
  if (!isRecord_ACU(raw.writes) || !isRecord_ACU(raw.revisions)) return null;
  const seed = deps.emptySnapshot();
  seed.settledThroughIndex = 0;
  const applied = applyDelta_ACU(seed, {
    seq: raw.seq,
    swipeId: raw.swipeId,
    writes: raw.writes as AgentModuleFloorDelta_ACU['writes'],
    revisions: raw.revisions as AgentModuleFloorDelta_ACU['revisions'],
    ...(Array.isArray(raw.userRequirements) ? { userRequirements: raw.userRequirements as string[] } : {}),
    ...(isRecord_ACU(raw.removedIds) ? { removedIds: raw.removedIds as AgentModuleFloorDelta_ACU['removedIds'] } : {}),
    ...(isRecord_ACU(raw.materialCompletion) ? { materialCompletion: raw.materialCompletion as unknown as AgentModuleFloorDelta_ACU['materialCompletion'] } : {}),
    ...(isRecord_ACU(raw.settlementBoundary) ? { settlementBoundary: raw.settlementBoundary as unknown as AgentModuleFloorDelta_ACU['settlementBoundary'] } : {}),
    ...(raw.settledThroughIndex === undefined ? {} : { settledThroughIndex: raw.settledThroughIndex as number }),
    updatedAt: typeof raw.updatedAt === 'number' && raw.updatedAt >= 0 ? raw.updatedAt : 0,
  });
  if (!deps.validateSnapshot(applied)) return null;
  const delta: AgentModuleFloorDelta_ACU = {
    seq: raw.seq,
    swipeId: raw.swipeId,
    writes: cloneJson_ACU(raw.writes) as AgentModuleFloorDelta_ACU['writes'],
    revisions: cloneJson_ACU(raw.revisions) as Partial<AgentModuleRevisions_ACU>,
    updatedAt: typeof raw.updatedAt === 'number' && raw.updatedAt >= 0 ? raw.updatedAt : 0,
  };
  if (Array.isArray(raw.userRequirements)) delta.userRequirements = cloneJson_ACU(raw.userRequirements) as string[];
  if (isRecord_ACU(raw.fieldUpserts)) delta.fieldUpserts = cloneJson_ACU(raw.fieldUpserts) as AgentModuleFieldUpserts_ACU;
  if (isRecord_ACU(raw.removedIds)) delta.removedIds = cloneJson_ACU(raw.removedIds) as AgentModuleFloorDelta_ACU['removedIds'];
  if (isRecord_ACU(raw.materialCompletion)) delta.materialCompletion = cloneJson_ACU(applied.materialCompletion);
  if (isRecord_ACU(raw.settlementBoundary)) delta.settlementBoundary = cloneJson_ACU(applied.settlementBoundary);
  if (typeof raw.settledThroughIndex === 'number' && Number.isInteger(raw.settledThroughIndex) && raw.settledThroughIndex >= 0) {
    delta.settledThroughIndex = raw.settledThroughIndex;
  }
  return delta;
}

function parseFieldUncached_ACU(raw: Record<string, unknown>, deps: AgentModuleFrameDeps_ACU): ParsedField_ACU {
  if (raw.schemaVersion === AGENT_MODULE_FRAME_SCHEMA_VERSION_ACU) {
    if (!Array.isArray(raw.deltas)) return { kind: 'broken', problems: ['schema 3 缺少 deltas 数组'], salvaged: null };
    const problems: string[] = [];
    const deltas: AgentModuleFloorDelta_ACU[] = [];
    raw.deltas.forEach((item, index) => {
      const delta = parseDelta_ACU(item, deps);
      if (delta) deltas.push(delta);
      else problems.push(`deltas[${index}] 无法折叠，已跳过`);
    });
    deltas.sort((left, right) => left.seq - right.seq);
    const frame: AgentModuleFloorFrame_ACU = { schemaVersion: AGENT_MODULE_FRAME_SCHEMA_VERSION_ACU, deltas };
    if (isRecord_ACU(raw.checkpoint)) {
      const snapshot = deps.validateSnapshot(raw.checkpoint.snapshot);
      const swipeId = typeof raw.checkpoint.swipeId === 'string' && raw.checkpoint.swipeId.trim() ? raw.checkpoint.swipeId : '';
      if (snapshot && swipeId) frame.checkpoint = { swipeId, snapshot };
      else problems.push('checkpoint 未通过严格校验，已忽略');
    }
    return { kind: 'frame', frame, problems };
  }
  const legacy = deps.validateSnapshot(raw);
  if (legacy) return { kind: 'legacy', snapshot: legacy };
  const salvaged = deps.salvageSnapshot(raw);
  return {
    kind: 'broken',
    problems: salvaged?.problems ?? ['快照不是可折叠的资料帧'],
    salvaged: salvaged?.snapshot ?? null,
  };
}

function fieldParseCacheFor_ACU(deps: AgentModuleFrameDeps_ACU): WeakMap<object, ParsedField_ACU> {
  let cache = fieldParseMemo_ACU.get(deps);
  if (!cache) {
    cache = new WeakMap<object, ParsedField_ACU>();
    fieldParseMemo_ACU.set(deps, cache);
  }
  return cache;
}

function withPrivateProblems_ACU(parsed: ParsedField_ACU): ParsedField_ACU {
  if (parsed.kind === 'frame' || parsed.kind === 'broken') return { ...parsed, problems: parsed.problems.slice() };
  return parsed;
}

function parseField_ACU(raw: unknown, deps: AgentModuleFrameDeps_ACU): ParsedField_ACU {
  if (raw === undefined) return { kind: 'empty' };
  if (!isRecord_ACU(raw)) return { kind: 'broken', problems: ['资料字段不是对象'], salvaged: null };
  const cache = fieldParseCacheFor_ACU(deps);
  const memo = cache.get(raw);
  if (memo) {
    return withPrivateProblems_ACU(memo);
  }
  const parsed = parseFieldUncached_ACU(raw, deps);
  cache.set(raw, parsed);
  return withPrivateProblems_ACU(parsed);
}

function entryId_ACU(item: unknown): string {
  if (!isRecord_ACU(item) || typeof item.id !== 'string') return '';
  return item.id;
}

function applyModuleWrite_ACU(current: readonly unknown[], upserts: readonly unknown[] | undefined, removed: readonly string[] | undefined): unknown[] {
  const removedIds = new Set(removed ?? []);
  const replacements = new Map<string, unknown>();
  for (const item of upserts ?? []) {
    const id = entryId_ACU(item);
    if (id) replacements.set(id, item);
  }
  const next: unknown[] = [];
  const seen = new Set<string>();
  for (const item of current) {
    const id = entryId_ACU(item);
    if (!id || removedIds.has(id)) continue;
    if (replacements.has(id)) {
      next.push(cloneJson_ACU(replacements.get(id)));
      seen.add(id);
    } else next.push(cloneJson_ACU(item));
  }
  for (const [id, item] of replacements) {
    if (!seen.has(id) && !removedIds.has(id)) next.push(cloneJson_ACU(item));
  }
  return next;
}

function applyDelta_ACU(snapshot: AgentModuleSnapshot_ACU, delta: AgentModuleFloorDelta_ACU): AgentModuleSnapshot_ACU {
  const next = cloneJson_ACU(snapshot);
  for (const key of AGENT_WRITABLE_MODULES_ACU) {
    if (!Object.prototype.hasOwnProperty.call(delta.writes, key) && !delta.removedIds?.[key]) continue;
    (next as unknown as Record<string, unknown>)[key] = applyModuleWrite_ACU(
      next[key] as unknown[],
      delta.writes[key] as unknown[] | undefined,
      delta.removedIds?.[key],
    );
  }
  if (Object.prototype.hasOwnProperty.call(delta, 'userRequirements') && delta.userRequirements !== undefined) {
    next.userRequirements = cloneJson_ACU(delta.userRequirements);
  }
  next.revisions = { ...next.revisions, ...delta.revisions };
  if (typeof delta.settledThroughIndex === 'number') next.settledThroughIndex = delta.settledThroughIndex;
  if (Object.prototype.hasOwnProperty.call(delta.writes, 'pendingFixes')) {
    next.pendingFixes = cloneJson_ACU((delta.writes as Record<string, unknown>).pendingFixes) as AgentModuleSnapshot_ACU['pendingFixes'];
  }
  if (!Array.isArray(next.pendingFixes)) next.pendingFixes = [];
  if (delta.materialCompletion !== undefined) next.materialCompletion = cloneJson_ACU(delta.materialCompletion);
  if (delta.settlementBoundary !== undefined) next.settlementBoundary = cloneJson_ACU(delta.settlementBoundary);
  next.updatedAt = delta.updatedAt;
  return next;
}

function diffSnapshot_ACU(before: AgentModuleSnapshot_ACU, after: AgentModuleSnapshot_ACU, swipeId: string, seq: number): AgentModuleFloorDelta_ACU | null {
  const writes: AgentModuleFloorDelta_ACU['writes'] = {};
  const removedIds: NonNullable<AgentModuleFloorDelta_ACU['removedIds']> = {};
  const revisions: Partial<AgentModuleRevisions_ACU> = {};
  let changed = false;
  for (const key of AGENT_WRITABLE_MODULES_ACU) {
    const previous = before[key] as unknown as Array<Record<string, unknown>>;
    const nextItems = after[key] as unknown as Array<Record<string, unknown>>;
    const previousById = new Map(previous.map(item => [entryId_ACU(item), item]));
    const nextIds = new Set(nextItems.map(item => entryId_ACU(item)));
    const upserts = nextItems.filter(item => {
      const id = entryId_ACU(item);
      const prior = previousById.get(id);
      return !prior || JSON.stringify(prior) !== JSON.stringify(item);
    });
    const removed = previous.map(item => entryId_ACU(item)).filter(id => id && !nextIds.has(id));
    if (upserts.length) {
      (writes as Record<string, unknown>)[key] = cloneJson_ACU(upserts);
      changed = true;
    }
    if (removed.length) {
      removedIds[key] = removed;
      changed = true;
    }
    if (before.revisions[key] !== after.revisions[key]) {
      revisions[key] = after.revisions[key];
      changed = true;
    }
  }
  const beforeFixes = JSON.stringify(before.pendingFixes ?? []);
  const afterFixes = JSON.stringify(after.pendingFixes ?? []);
  if (beforeFixes !== afterFixes) {
    (writes as Record<string, unknown>).pendingFixes = cloneJson_ACU(after.pendingFixes ?? []);
    changed = true;
  }
  const beforeRequirements = JSON.stringify(before.userRequirements ?? []);
  const afterRequirements = JSON.stringify(after.userRequirements ?? []);
  let userRequirements: string[] | undefined;
  if (beforeRequirements !== afterRequirements) {
    userRequirements = cloneJson_ACU(after.userRequirements ?? []);
    changed = true;
  }
  if (before.revisions.userRequirements !== after.revisions.userRequirements) {
    revisions.userRequirements = after.revisions.userRequirements;
    changed = true;
  }
  const delta: AgentModuleFloorDelta_ACU = { seq, swipeId, writes, revisions, updatedAt: after.updatedAt };
  if (userRequirements !== undefined) delta.userRequirements = userRequirements;
  if (Object.keys(removedIds).length) delta.removedIds = removedIds;
  if (JSON.stringify(before.materialCompletion) !== JSON.stringify(after.materialCompletion)) {
    delta.materialCompletion = cloneJson_ACU(after.materialCompletion);
    changed = true;
  }
  if (JSON.stringify(before.settlementBoundary) !== JSON.stringify(after.settlementBoundary)) {
    if (after.settlementBoundary) delta.settlementBoundary = cloneJson_ACU(after.settlementBoundary);
    changed = true;
  }
  if (before.settledThroughIndex !== after.settledThroughIndex) {
    delta.settledThroughIndex = after.settledThroughIndex;
    changed = true;
  }
  return changed ? delta : null;
}

function emptyFieldView_ACU(): AgentModuleFieldSnapshot_ACU {
  return { records: {} };
}

function seedFieldViewFromSnapshot_ACU(snapshot: AgentModuleSnapshot_ACU, updatedAt: number): AgentModuleFieldSnapshot_ACU {
  const view = emptyFieldView_ACU();
  syncAllModuleRecordsToView_ACU(view, snapshot, updatedAt);
  return view;
}

function syncModuleRecordToView_ACU(
  view: AgentModuleFieldSnapshot_ACU,
  module: AgentWritableModule_ACU,
  items: readonly unknown[],
  updatedAt: number,
): void {
  const matrix = AGENT_MODULE_FIELD_MATRIX_ACU[module];
  const bucket: Record<string, AgentModuleFieldRecord_ACU> = {};
  for (const item of items) {
    if (!isRecord_ACU(item)) continue;
    const id = entryId_ACU(item);
    if (!id) continue;
    const fields: Record<string, AgentModuleFieldValue_ACU> = {};
    for (const key of matrix.fields) {
      if (Object.prototype.hasOwnProperty.call(item, key)) {
        fields[key] = { value: cloneJson_ACU((item as Record<string, unknown>)[key]), revision: 0, updatedAt };
      }
    }
    bucket[id] = { module, id, status: 'legacy_unknown', fields, missingFields: [], updatedAt };
  }
  view.records[module] = bucket;
}

function syncAllModuleRecordsToView_ACU(view: AgentModuleFieldSnapshot_ACU, snapshot: AgentModuleSnapshot_ACU, updatedAt: number): void {
  for (const key of AGENT_WRITABLE_MODULES_ACU) {
    syncModuleRecordToView_ACU(view, key, snapshot[key] as unknown as unknown[], updatedAt);
  }
}

function reconcileFieldViewWithSnapshot_ACU(view: AgentModuleFieldSnapshot_ACU, snapshot: AgentModuleSnapshot_ACU, updatedAt: number): void {
  for (const key of AGENT_WRITABLE_MODULES_ACU) {
    const items = snapshot[key] as unknown as unknown[];
    const bucket = (view.records[key] ??= {});
    const matrix = AGENT_MODULE_FIELD_MATRIX_ACU[key];
    const domainIds = new Set<string>();
    for (const item of items) {
      if (!isRecord_ACU(item)) continue;
      const id = entryId_ACU(item);
      if (!id) continue;
      domainIds.add(id);
      const fields: Record<string, AgentModuleFieldValue_ACU> = {};
      for (const field of matrix.fields) {
        if (Object.prototype.hasOwnProperty.call(item, field)) {
          fields[field] = { value: cloneJson_ACU((item as Record<string, unknown>)[field]), revision: 0, updatedAt };
        }
      }
      bucket[id] = { module: key, id, status: 'legacy_unknown', fields, missingFields: [], updatedAt };
    }
    for (const id of Object.keys(bucket)) {
      if (!domainIds.has(id) && bucket[id].status === 'legacy_unknown') delete bucket[id];
    }
  }
}

function recomputeFieldRecordStatus_ACU(record: AgentModuleFieldRecord_ACU): void {
  const matrix = AGENT_MODULE_FIELD_MATRIX_ACU[record.module];
  record.missingFields = matrix.required.filter(key => !(key in record.fields));
  record.status = record.missingFields.length ? 'partial' : 'complete';
}

function applyFieldUpsertsToView_ACU(
  view: AgentModuleFieldSnapshot_ACU,
  upserts: AgentModuleFieldUpserts_ACU,
  updatedAt: number,
): AgentModuleFieldSnapshot_ACU {
  const next: AgentModuleFieldSnapshot_ACU = { records: {} };
  for (const key of AGENT_WRITABLE_MODULES_ACU) {
    const bucket = view.records[key];
    if (bucket) next.records[key] = cloneJson_ACU(bucket) as Record<string, AgentModuleFieldRecord_ACU>;
  }
  for (const key of AGENT_WRITABLE_MODULES_ACU) {
    const moduleUpserts = upserts[key];
    if (!moduleUpserts) continue;
    const matrix = AGENT_MODULE_FIELD_MATRIX_ACU[key];
    const bucket = (next.records[key] ??= {});
    for (const [id, fieldWrites] of Object.entries(moduleUpserts)) {
      const stableId = String(id ?? '').trim();
      if (!stableId || !isRecord_ACU(fieldWrites)) continue;
      const record = (bucket[stableId] ??= { module: key, id: stableId, status: 'partial', fields: {}, missingFields: [], updatedAt: 0 });
      for (const [field, write] of Object.entries(fieldWrites as Record<string, AgentModuleFieldWrite_ACU>)) {
        if (!matrix.fields.includes(field)) continue;
        if (write && typeof write === 'object' && (write as AgentModuleFieldWrite_ACU).unset === true) {
          delete record.fields[field];
          continue;
        }
        if (!write || typeof write !== 'object' || !Object.prototype.hasOwnProperty.call(write, 'value')) continue;
        const previous = record.fields[field];
        record.fields[field] = {
          value: cloneJson_ACU((write as AgentModuleFieldWrite_ACU).value),
          revision: (previous?.revision ?? 0) + 1,
          updatedAt,
        };
      }
      record.updatedAt = updatedAt;
      recomputeFieldRecordStatus_ACU(record);
    }
  }
  return next;
}

function fieldOf_ACU(message: unknown): unknown {
  if (!isRecord_ACU(message) || !Object.prototype.hasOwnProperty.call(message, AGENT_MODULE_FIELD_ACU)) return undefined;
  return message[AGENT_MODULE_FIELD_ACU];
}

function maxSeq_ACU(chat: readonly unknown[], deps: AgentModuleFrameDeps_ACU): number {
  let max = 0;
  for (const message of chat) {
    const parsed = parseField_ACU(fieldOf_ACU(message), deps);
    if (parsed.kind !== 'frame') continue;
    for (const delta of parsed.frame.deltas) max = Math.max(max, delta.seq);
  }
  return max;
}

function hasSchema3Checkpoint_ACU(chat: readonly unknown[], deps: AgentModuleFrameDeps_ACU): boolean {
  return chat.some(message => {
    const parsed = parseField_ACU(fieldOf_ACU(message), deps);
    return parsed.kind === 'frame' && !!parsed.frame.checkpoint;
  });
}

function hasUsableSchema3Checkpoint_ACU(chat: readonly unknown[], deps: AgentModuleFrameDeps_ACU): boolean {
  return chat.some(message => {
    const parsed = parseField_ACU(fieldOf_ACU(message), deps);
    if (parsed.kind !== 'frame' || !parsed.frame.checkpoint) return false;
    if (parsed.frame.checkpoint.swipeId !== readMessageSwipeId_ACU(message)) return false;
    return isCompatibleBaseline_ACU(parsed.frame.checkpoint.snapshot, chat, deps);
  });
}

export function foldAgentModuleSnapshot_ACU(
  chat: readonly unknown[],
  deps: AgentModuleFrameDeps_ACU,
  throughIndex = chat.length - 1,
): AgentModuleFoldResult_ACU {
  let snapshot = deps.emptySnapshot();
  let contributed = false;
  let sawSchema3Checkpoint = false;
  let checkpointIndex: number | null = null;
  let foldedDeltaCount = 0;
  let maxDeltaSeq = 0;
  let adoptedIndex: number | null = null;
  let adoptedWaterline: number | null = null;
  const candidates: AgentModuleFoldCandidate_ACU[] = [];
  let salvage: { index: number; snapshot: AgentModuleSnapshot_ACU; problems: string[] } | null = null;
  let incompatibleSeen = false;
  let view = emptyFieldView_ACU();
  const end = Math.min(throughIndex, chat.length - 1);

  for (let index = 0; index <= end; index += 1) {
    const message = chat[index];
    const raw = fieldOf_ACU(message);
    if (raw === undefined) continue;
    const parsed = parseField_ACU(raw, deps);
    const swipeId = readMessageSwipeId_ACU(message);
    if (parsed.kind === 'legacy') {
      if (!isCompatibleBaseline_ACU(parsed.snapshot, chat, deps)) {
        incompatibleSeen = true;
        candidates.push({ index, valid: false, problems: ['结算水位之前的聊天前缀已变化（删楼、替换或重排），拒绝复用此快照'] });
        continue;
      }
      candidates.push({ index, valid: true, problems: [] });
      if (!sawSchema3Checkpoint && swipeId === '0') {
        snapshot = cloneJson_ACU(parsed.snapshot);
        view = seedFieldViewFromSnapshot_ACU(snapshot, parsed.snapshot.updatedAt);
        contributed = true;
        checkpointIndex = index;
        adoptedIndex = index;
        adoptedWaterline = snapshot.settledThroughIndex;
        foldedDeltaCount = 0;
      }
      continue;
    }
    if (parsed.kind === 'broken') {
      if (parsed.salvaged && !isCompatibleBaseline_ACU(parsed.salvaged, chat, deps)) {
        incompatibleSeen = true;
        candidates.push({ index, valid: false, problems: [...parsed.problems, '结算水位之前的聊天前缀已变化（删楼、替换或重排），拒绝复用抢救快照'] });
        continue;
      }
      candidates.push({ index, valid: false, problems: parsed.problems });
      if (parsed.salvaged && !incompatibleSeen) salvage = { index, snapshot: parsed.salvaged, problems: parsed.problems };
      continue;
    }
    if (parsed.kind !== 'frame') continue;
    candidates.push({ index, valid: parsed.problems.length === 0, problems: parsed.problems });
    if (parsed.frame.checkpoint && parsed.frame.checkpoint.swipeId === swipeId) {
      if (!isCompatibleBaseline_ACU(parsed.frame.checkpoint.snapshot, chat, deps)) {
        incompatibleSeen = true;
        candidates[candidates.length - 1].problems.push('结算水位之前的聊天前缀已变化（删楼、替换或重排），拒绝复用此基线');
      } else {
        snapshot = cloneJson_ACU(parsed.frame.checkpoint.snapshot);
        view = seedFieldViewFromSnapshot_ACU(snapshot, parsed.frame.checkpoint.snapshot.updatedAt);
        contributed = true;
        sawSchema3Checkpoint = true;
        checkpointIndex = index;
        adoptedIndex = index;
        adoptedWaterline = snapshot.settledThroughIndex;
        foldedDeltaCount = 0;
      }
    }
    for (const delta of parsed.frame.deltas) {
      if (delta.seq > maxDeltaSeq) maxDeltaSeq = delta.seq;
      if (delta.swipeId !== swipeId) continue;
      snapshot = applyDelta_ACU(snapshot, delta);
      if (delta.fieldUpserts) view = applyFieldUpsertsToView_ACU(view, delta.fieldUpserts, delta.updatedAt);
      reconcileFieldViewWithSnapshot_ACU(view, snapshot, delta.updatedAt);
      contributed = true;
      foldedDeltaCount += 1;
      if (adoptedIndex === null) adoptedIndex = index;
    }
  }

  if (!contributed && salvage && !incompatibleSeen) {
    return {
      snapshot: cloneJson_ACU(salvage.snapshot),
      fields: seedFieldViewFromSnapshot_ACU(salvage.snapshot, salvage.snapshot.updatedAt),
      candidates,
      adoptedIndex: salvage.index,
      salvaged: true,
      checkpointIndex: salvage.index,
      foldedDeltaCount: 0,
      maxDeltaSeq,
      contributed: true,
      chatLength: chat.length,
      tailFloor: chat[chat.length - 1],
    };
  }
  if (
    contributed
    && typeof snapshot.settledPrefixFingerprint === 'string' && snapshot.settledPrefixFingerprint
    && adoptedWaterline !== null && snapshot.settledThroughIndex !== adoptedWaterline
    && deps.restampPrefix
  ) {
    snapshot = deps.restampPrefix(snapshot, chat);
  }
  return {
    snapshot,
    fields: view,
    candidates,
    adoptedIndex: contributed ? adoptedIndex : null,
    salvaged: false,
    checkpointIndex: contributed ? checkpointIndex : null,
    foldedDeltaCount,
    maxDeltaSeq,
    contributed,
    chatLength: chat.length,
    tailFloor: chat[chat.length - 1],
  };
}

function readFrame_ACU(message: unknown, deps: AgentModuleFrameDeps_ACU): AgentModuleFloorFrame_ACU {
  const parsed = parseField_ACU(fieldOf_ACU(message), deps);
  if (parsed.kind === 'frame') return cloneJson_ACU(parsed.frame);
  return emptyFrame_ACU();
}

function writeFrame_ACU(message: Record<string, unknown>, frame: AgentModuleFloorFrame_ACU): void {
  const next: AgentModuleFloorFrame_ACU = {
    schemaVersion: AGENT_MODULE_FRAME_SCHEMA_VERSION_ACU,
    deltas: frame.deltas,
  };
  if (frame.checkpoint) next.checkpoint = frame.checkpoint;
  message[AGENT_MODULE_FIELD_ACU] = next;
}

function stripCurrentSwipeThrough_ACU(chat: unknown[], anchorIndex: number, deps: AgentModuleFrameDeps_ACU): void {
  for (let index = 0; index < chat.length; index += 1) {
    if (index > anchorIndex) continue;
    const message = chat[index];
    if (!isRecord_ACU(message)) continue;
    const parsed = parseField_ACU(fieldOf_ACU(message), deps);
    if (parsed.kind !== 'frame') continue;
    const swipeId = readMessageSwipeId_ACU(message);
    const frame = cloneJson_ACU(parsed.frame);
    if (frame.checkpoint?.swipeId === swipeId) delete frame.checkpoint;
    frame.deltas = frame.deltas.filter(delta => delta.swipeId !== swipeId);
    if (!frame.checkpoint && frame.deltas.length === 0) delete message[AGENT_MODULE_FIELD_ACU];
    else writeFrame_ACU(message, frame);
  }
}

export function relocateContinuationCheckpoint_ACU(
  chat: unknown[],
  anchorIndex: number,
  deps: AgentModuleFrameDeps_ACU,
): boolean {
  if (!Number.isInteger(anchorIndex) || anchorIndex < 0 || anchorIndex >= chat.length) return false;
  const anchor = chat[anchorIndex];
  if (!isAiFloor_ACU(anchor)) return false;
  const folded = foldAgentModuleSnapshot_ACU(chat, deps, anchorIndex);
  if (!folded.contributed || folded.salvaged) return false;
  const before = JSON.stringify(chat.map(message => fieldOf_ACU(message)));
  stripCurrentSwipeThrough_ACU(chat, anchorIndex, deps);
  const frame = readFrame_ACU(anchor, deps);
  frame.checkpoint = {
    swipeId: readMessageSwipeId_ACU(anchor),
    snapshot: cloneJson_ACU(restampFoldedSnapshot_ACU(deps, folded.snapshot, chat, anchorIndex)),
  };
  writeFrame_ACU(anchor as Record<string, unknown>, frame);
  const after = JSON.stringify(chat.map(message => fieldOf_ACU(message)));
  return before !== after;
}

function appendDelta_ACU(chat: unknown[], targetIndex: number, delta: AgentModuleFloorDelta_ACU, deps: AgentModuleFrameDeps_ACU): void {
  const message = chat[targetIndex];
  if (!isRecord_ACU(message)) return;
  const frame = readFrame_ACU(message, deps);
  frame.deltas = [...frame.deltas, delta].sort((left, right) => left.seq - right.seq);
  writeFrame_ACU(message, frame);
}

export interface AgentModuleWritePlan_ACU {
  changed: boolean;
  assignments: Array<{ index: number; existed: boolean; previous: unknown; value: unknown }>;
  frameFloor?: number | null;
  reason?: string;
}

function isFoldResultForChat_ACU(folded: AgentModuleFoldResult_ACU, chat: readonly unknown[]): boolean {
  if (folded.chatLength !== chat.length) return false;
  if (folded.tailFloor !== chat[chat.length - 1]) return false;
  return folded.checkpointIndex === null
    || (folded.checkpointIndex >= 0 && folded.checkpointIndex < chat.length);
}

export function planAgentModuleSnapshotWrite_ACU(
  chat: unknown[],
  targetIndex: number,
  next: AgentModuleSnapshot_ACU,
  deps: AgentModuleFrameDeps_ACU,
  tableAnchorIndex: number | null,
  folded: AgentModuleFoldResult_ACU,
): AgentModuleWritePlan_ACU {
  const scratch = chat.map(message => (isRecord_ACU(message) ? { ...message } : message));
  const frameFloor = resolveFrameFloor_ACU(scratch, targetIndex);
  if (frameFloor < 0) {
    return { changed: false, assignments: [], reason: '当前聊天没有可承载资料帧的 AI 楼层（用户楼、工具楼、隐藏楼都不能承载）' };
  }
  const strayFloorIndexes = collectStrayFrameFloors_ACU(scratch, deps);
  const before = isFoldResultForChat_ACU(folded, chat)
    ? folded
    : foldAgentModuleSnapshot_ACU(scratch, deps);
  const clamped: AgentModuleSnapshot_ACU = alignSnapshotToFloor_ACU(deps, {
    ...cloneJson_ACU(next),
    settledThroughIndex: clampWaterline_ACU(next.settledThroughIndex, targetIndex),
    updatedAt: Date.now(),
  }, scratch, frameFloor);
  if (clamped.settledThroughIndex > frameFloor) {
    return { changed: false, assignments: [], frameFloor, reason: '资料快照的结算水位无法对齐到承载楼（聊天前缀已变化），拒绝写入' };
  }
  if (before.contributed && !before.salvaged && sameSemantic_ACU(before.snapshot, clamped) && !strayFloorIndexes.length) {
    return { changed: false, assignments: [], frameFloor };
  }
  const base = before.contributed ? before.snapshot : deps.emptySnapshot();
  const delta = diffSnapshot_ACU(base, clamped, readMessageSwipeId_ACU(scratch[frameFloor]), before.maxDeltaSeq + 1);
  const hadUsableCheckpoint = !strayFloorIndexes.length && hasUsableSchema3Checkpoint_ACU(scratch, deps);
  let absorbedByCheckpoint = false;
  if (hadUsableCheckpoint) {
    if (delta) appendDelta_ACU(scratch, frameFloor, delta, deps);
  } else {
    const tableAnchor = tableAnchorIndex !== null && isAiFloor_ACU(scratch[tableAnchorIndex]) ? tableAnchorIndex : null;
    const anchor = strayFloorIndexes.length ? frameFloor : (tableAnchor ?? frameFloor);
    const anchorMessage = scratch[anchor];
    if (isRecord_ACU(anchorMessage)) {
      const useClamped = frameFloor <= anchor || !delta;
      const checkpointSnapshot = useClamped
        ? alignSnapshotToFloor_ACU(deps, clamped, scratch, anchor)
        : restampFoldedSnapshot_ACU(deps, base, scratch, anchor);
      if (checkpointSnapshot.settledThroughIndex <= anchor && deps.validateSnapshot(checkpointSnapshot)) {
        stripCurrentSwipeThrough_ACU(scratch, anchor, deps);
        const frame = readFrame_ACU(anchorMessage, deps);
        frame.checkpoint = { swipeId: readMessageSwipeId_ACU(anchorMessage), snapshot: cloneJson_ACU(checkpointSnapshot) };
        if (anchor === frameFloor) frame.deltas = frame.deltas.filter(item => item.swipeId !== frame.checkpoint?.swipeId);
        writeFrame_ACU(anchorMessage, frame);
        absorbedByCheckpoint = true;
      }
    }
    if (delta && frameFloor > anchor) appendDelta_ACU(scratch, frameFloor, delta, deps);
  }
  if (absorbedByCheckpoint) {
    for (const index of strayFloorIndexes) removeCurrentSwipeFrame_ACU(scratch[index]);
  }
  const assignments: AgentModuleWritePlan_ACU['assignments'] = [];
  scratch.forEach((message, index) => {
    const previous = fieldOf_ACU(chat[index]);
    const value = fieldOf_ACU(message);
    if (JSON.stringify(previous) === JSON.stringify(value)) return;
    assignments.push({
      index,
      existed: previous !== undefined,
      previous,
      value,
    });
  });
  return { changed: assignments.length > 0, assignments, frameFloor };
}

export function planAgentModuleFieldWrite_ACU(
  chat: unknown[],
  targetIndex: number,
  fieldUpserts: AgentModuleFieldUpserts_ACU,
  deps: AgentModuleFrameDeps_ACU,
): AgentModuleWritePlan_ACU {
  if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= chat.length) {
    return { changed: false, assignments: [] };
  }
  const frameFloor = resolveFrameFloor_ACU(chat, targetIndex);
  if (frameFloor < 0) {
    return { changed: false, assignments: [], reason: '当前聊天没有可承载资料帧的 AI 楼层（用户楼、工具楼、隐藏楼都不能承载）' };
  }
  if (collectStrayFrameFloors_ACU(chat, deps).length) {
    return {
      changed: false,
      assignments: [],
      frameFloor,
      reason: '检测到旧版本遗留在非 AI 楼层上的资料帧，需先完成一次整条快照写入以自愈（本轮结算会自动完成）',
    };
  }
  const existing = fieldOf_ACU(chat[frameFloor]);
  if (existing !== undefined && parseField_ACU(existing, deps).kind !== 'frame') {
    return { changed: false, assignments: [], frameFloor, reason: '承载楼层携带的是旧式全量资料或已损坏的帧，需先经整条写入迁移' };
  }
  const cleaned: AgentModuleFieldUpserts_ACU = {};
  let hasWrite = false;
  for (const key of AGENT_WRITABLE_MODULES_ACU) {
    const moduleUpserts = fieldUpserts[key];
    if (!moduleUpserts || !isRecord_ACU(moduleUpserts)) continue;
    const matrix = AGENT_MODULE_FIELD_MATRIX_ACU[key];
    const kept: Record<string, Record<string, AgentModuleFieldWrite_ACU>> = {};
    for (const [rawId, writes] of Object.entries(moduleUpserts)) {
      const id = String(rawId ?? '').trim();
      if (!id || !isRecord_ACU(writes)) continue;
      const keptFields: Record<string, AgentModuleFieldWrite_ACU> = {};
      for (const [field, write] of Object.entries(writes as Record<string, AgentModuleFieldWrite_ACU>)) {
        if (!matrix.fields.includes(field)) continue;
        if (write && typeof write === 'object' && (write as AgentModuleFieldWrite_ACU).unset === true) {
          keptFields[field] = { unset: true };
          continue;
        }
        if (!write || typeof write !== 'object' || !Object.prototype.hasOwnProperty.call(write, 'value')) continue;
        keptFields[field] = { value: cloneJson_ACU((write as AgentModuleFieldWrite_ACU).value) };
      }
      if (Object.keys(keptFields).length) {
        kept[id] = keptFields;
        hasWrite = true;
      }
    }
    if (Object.keys(kept).length) cleaned[key] = kept;
  }
  if (!hasWrite) return { changed: false, assignments: [] };
  const scratch = chat.map(message => (isRecord_ACU(message) ? { ...message } : message));
  const delta: AgentModuleFloorDelta_ACU = {
    seq: maxSeq_ACU(scratch, deps) + 1,
    swipeId: readMessageSwipeId_ACU(scratch[frameFloor]),
    writes: {},
    fieldUpserts: cleaned,
    revisions: {},
    updatedAt: Date.now(),
  };
  appendDelta_ACU(scratch, frameFloor, delta, deps);
  const assignments: AgentModuleWritePlan_ACU['assignments'] = [];
  scratch.forEach((message, index) => {
    const previous = fieldOf_ACU(chat[index]);
    const value = fieldOf_ACU(message);
    if (JSON.stringify(previous) === JSON.stringify(value)) return;
    assignments.push({ index, existed: previous !== undefined, previous, value });
  });
  return { changed: assignments.length > 0, assignments, frameFloor };
}

export function continuationCheckpointArtifact_ACU(
  message: unknown,
  deps: AgentModuleFrameDeps_ACU,
): { swipeId: string; snapshot: AgentModuleSnapshot_ACU } | null {
  const parsed = parseField_ACU(fieldOf_ACU(message), deps);
  if (parsed.kind !== 'frame' || !parsed.frame.checkpoint) return null;
  return cloneJson_ACU(parsed.frame.checkpoint);
}

export function graftContinuationCheckpoint_ACU(
  message: unknown,
  artifact: { swipeId: string; snapshot: AgentModuleSnapshot_ACU },
  deps: AgentModuleFrameDeps_ACU,
): boolean {
  if (!isRecord_ACU(message)) return false;
  if (!isAiFloor_ACU(message)) return false;
  const frame = readFrame_ACU(message, deps);
  if (frame.checkpoint && frame.checkpoint.swipeId === artifact.swipeId) return false;
  if (frame.checkpoint) return false;
  frame.checkpoint = cloneJson_ACU(artifact);
  writeFrame_ACU(message, frame);
  return true;
}

export function assertSingleActiveContinuationCheckpoint_ACU(chat: readonly unknown[], deps: AgentModuleFrameDeps_ACU): string | null {
  const seen = new Map<string, number>();
  for (let index = 0; index < chat.length; index += 1) {
    const message = chat[index];
    const parsed = parseField_ACU(fieldOf_ACU(message), deps);
    if (parsed.kind !== 'frame' || !parsed.frame.checkpoint) continue;
    if (parsed.frame.checkpoint.swipeId !== readMessageSwipeId_ACU(message)) continue;
    const swipeId = parsed.frame.checkpoint.swipeId;
    const previous = seen.get(swipeId);
    if (previous !== undefined) return `续写资料 swipe ${swipeId} 存在多个活跃基线：楼层 ${previous} 与 ${index}`;
    seen.set(swipeId, index);
  }
  return null;
}

export function chatHasContinuationMaterial_ACU(chat: readonly unknown[]): boolean {
  return chat.some(message => fieldOf_ACU(message) !== undefined);
}
