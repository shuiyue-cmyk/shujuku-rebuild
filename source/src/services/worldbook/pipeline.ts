/**
 * Worldbook synchronization pipeline.
 *
 * Orchestrates formatting, injection planning, diffing, batching and cleanup.
 * Writes are serialized per target book; no-op refreshes skip host writes via
 * plan-hash + entry-fingerprint comparison and field-level reconciliation.
 */

import {
  WORLDBOOK_CUSTOM_EXPORT_PREFIX,
} from '../../core/constants';
import type { WorldbookEntry } from '../../core/types/host';
import type { TableDatabase } from '../../core/types/table';
import { logDebug, logWarn } from '../../core/utils/logger';
import { sha256Hex } from '../../core/utils/sha256';
import {
  classifyLorebookReadError,
  deleteWorldbookEntries,
  getPrimaryWorldbookName,
  getWorldbookEntries,
  listWorldbookNames,
  resolveWorldbookNameFromList,
  upsertWorldbookEntries,
} from '../../data/gateways/worldbook-gateway';
import {
  isCleanupEligibleEntry,
  isManagedEntry,
  mergeKnownCustomEntryNames,
  type CleanupScope,
} from './cleaner';
import { SUMMARY_INDEX_ENTRY_NAME } from './formatter';
import {
  allocConsecutiveOrderBlock,
  buildInjectionPlan,
  buildUsedOrderSet,
  getEntryOrderNumber,
  resolveIsolationPrefix,
  type DesiredWorldbookEntry,
  type InjectionPlan,
  type InjectionPlanOptions,
  type IsolationOptions,
} from './injection-engine';

// ─── Store port ─────────────────────────────────────────────────────────────

export interface WorldbookStore {
  listNames(): Promise<string[]>;
  getPrimaryBookName(): Promise<string | null>;
  readEntries(bookName: string): Promise<WorldbookEntry[]>;
  upsertEntries(bookName: string, entries: Array<Partial<WorldbookEntry>>): Promise<WorldbookEntry[]>;
  deleteEntries(bookName: string, predicate: (entry: WorldbookEntry, index: number) => boolean): Promise<WorldbookEntry[]>;
}

export function createGatewayWorldbookStore(): WorldbookStore {
  return {
    listNames: listWorldbookNames,
    getPrimaryBookName: getPrimaryWorldbookName,
    readEntries: getWorldbookEntries,
    upsertEntries: (bookName, entries) => upsertWorldbookEntries(bookName, entries as WorldbookEntry[]),
    deleteEntries: (bookName, predicate) => deleteWorldbookEntries(bookName, predicate),
  };
}

// ─── Target resolution ──────────────────────────────────────────────────────

export interface TargetResolutionOptions {
  /** `'character'` (default) resolves the character-bound primary book; anything else is a book name. */
  injectionTarget?: string;
  /** Explicit book override; used verbatim without list resolution. */
  targetBook?: string;
}

export async function resolveInjectionTarget(
  store: WorldbookStore,
  options: TargetResolutionOptions = {},
): Promise<string | null> {
  const override = options.targetBook;
  if (typeof override === 'string' && override.trim() !== '') return override;
  const injectionTarget = options.injectionTarget ?? 'character';
  if (!injectionTarget || injectionTarget === 'character') {
    return store.getPrimaryBookName();
  }
  const names = await store.listNames().catch(() => [] as string[]);
  const resolved = resolveWorldbookNameFromList(injectionTarget, names);
  if (resolved) return resolved;
  return names.length === 0 ? injectionTarget : null;
}

// ─── Ordering ───────────────────────────────────────────────────────────────

export interface OrderedDesiredEntry extends DesiredWorldbookEntry {
  order: number;
}

function scopeForMatching(scope: CleanupScope): CleanupScope {
  return scope;
}

/**
 * Assigns deterministic orders to desired entries using unified block
 * allocation. Managed entries (this scope) do not occupy orders, so repeated
 * refreshes converge to the same orders; outsiders always occupy theirs.
 */
function computeBlockSize(entries: readonly DesiredWorldbookEntry[]): number {
  const maxSlot = entries.reduce((max, entry) => Math.max(max, entry.blockSlot), 0);
  const declaredSize = entries.reduce((max, entry) => Math.max(max, entry.blockSize), 1);
  return Math.max(1, maxSlot + 1, declaredSize);
}

function canReserveBlock(usedOrders: ReadonlySet<number>, base: number, blockSize: number): boolean {
  if (!Number.isInteger(base) || base < 1 || base + blockSize - 1 > 99999) return false;
  for (let offset = 0; offset < blockSize; offset += 1) {
    if (usedOrders.has(base + offset)) return false;
  }
  return true;
}

function reserveBlock(usedOrders: Set<number>, base: number, blockSize: number): void {
  for (let offset = 0; offset < blockSize; offset += 1) usedOrders.add(base + offset);
}

export function assignDesiredEntryOrders(
  desired: readonly DesiredWorldbookEntry[],
  existing: readonly WorldbookEntry[],
  scope: CleanupScope,
): OrderedDesiredEntry[] {
  const ordered: OrderedDesiredEntry[] = desired.map((entry) => ({
    ...entry,
    keys: [...entry.keys],
    order: 0,
  }));
  const managedEntries = existing.filter((entry) => isManagedEntry(entry, scope));
  const usedOrders = buildUsedOrderSet(existing.filter((entry) => !isManagedEntry(entry, scope)));
  const managedByComment = new Map<string, WorldbookEntry>();
  for (const entry of managedEntries) {
    if (!managedByComment.has(entry.comment)) managedByComment.set(entry.comment, entry);
  }

  const blockOrder: string[] = [];
  const blockEntries = new Map<string, OrderedDesiredEntry[]>();
  for (const entry of ordered) {
    let entries = blockEntries.get(entry.blockId);
    if (!entries) {
      entries = [];
      blockEntries.set(entry.blockId, entries);
      blockOrder.push(entry.blockId);
    }
    entries.push(entry);
  }

  // Orders kept by preserved blocks (outline) and anchored summary rows must
  // be reserved before any other block allocates, otherwise blocks can collide.
  const reservedBases = new Map<string, number>();
  for (const blockId of blockOrder) {
    const entries = blockEntries.get(blockId)!;
    const preserveEntry = entries.find((entry) => entry.preserveExistingOrder);
    if (!preserveEntry) continue;
    const match = managedByComment.get(preserveEntry.comment);
    const existingOrder = match ? getEntryOrderNumber(match) : null;
    if (existingOrder === null) continue;
    const base = existingOrder - preserveEntry.blockSlot;
    const blockSize = computeBlockSize(entries);
    if (!canReserveBlock(usedOrders, base, blockSize)) continue;
    reservedBases.set(blockId, base);
    reserveBlock(usedOrders, base, blockSize);
  }

  const summaryBlock = blockEntries.get('builtin:summary');
  const summaryRowEntries = summaryBlock?.filter((entry) => entry.blockSlot === 1) ?? [];
  if (summaryBlock && summaryRowEntries.length > 0 && !reservedBases.has('builtin:summary')) {
    const existingOrders = summaryRowEntries.map((entry) => {
      const match = managedByComment.get(entry.comment);
      return match ? getEntryOrderNumber(match) : null;
    });
    const allFound = existingOrders.every((order) => order !== null);
    const sameOrder = allFound && new Set(existingOrders).size === 1;
    if (sameOrder) {
      // Keep the shared row order and center the MemoryStart/rows/MemoryEnd block on it.
      const rowOrder = existingOrders[0] as number;
      const base = rowOrder - 1;
      const blockSize = computeBlockSize(summaryBlock);
      if (canReserveBlock(usedOrders, base, blockSize)) {
        reservedBases.set('builtin:summary', base);
        reserveBlock(usedOrders, base, blockSize);
      }
    }
  }

  for (const blockId of blockOrder) {
    const entries = blockEntries.get(blockId)!;
    const reservedBase = reservedBases.get(blockId);
    if (reservedBase !== undefined) {
      for (const entry of entries) entry.order = reservedBase + entry.blockSlot;
      continue;
    }
    const blockSize = computeBlockSize(entries);
    const preferred = Math.min(...entries.map((entry) => entry.preferredStartOrder));
    const base = allocConsecutiveOrderBlock(usedOrders, blockSize, Math.max(1, preferred), 1, 99999);
    for (const entry of entries) entry.order = base + entry.blockSlot;
  }
  return ordered;
}

// ─── Diffing helpers ────────────────────────────────────────────────────────

function arraysEqual(left: readonly unknown[] | null | undefined, right: readonly unknown[] | null | undefined): boolean {
  const a = left ?? [];
  const b = right ?? [];
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (String(a[index]) !== String(b[index])) return false;
  }
  return true;
}

/**
 * Host-option guard for generated-table replacement: entries the user or host
 * decorated beyond the extension's modeled fields are not silently kept.
 */
export function hasDefaultHostOptions(entry: WorldbookEntry): boolean {
  return (entry.probability ?? 100) === 100
    && (entry.filters?.length ?? 0) === 0
    && !entry.group
    && !entry.automation_id
    && entry.exclude_recursion !== true
    && !entry.delay_until_recursion
    && entry.sticky == null
    && entry.cooldown == null
    && entry.delay == null
    && (entry.scan_depth == null || entry.scan_depth === 'same_as_global')
    && (entry.case_sensitive == null || entry.case_sensitive === 'same_as_global')
    && (entry.match_whole_words == null || entry.match_whole_words === 'same_as_global')
    && (entry.use_group_scoring == null || entry.use_group_scoring === 'same_as_global')
    && entry.group_prioritized !== true
    && (entry.group_weight == null || entry.group_weight === 100)
    && (entry.logic == null || entry.logic === 'and_any');
}

export function isReplacementEquivalent(existing: WorldbookEntry, desired: OrderedDesiredEntry): boolean {
  return existing.comment === desired.comment
    && existing.content === desired.content
    && existing.enabled === desired.enabled
    && existing.type === desired.type
    && existing.prevent_recursion === desired.prevent_recursion
    && existing.position === desired.position
    && (existing.depth ?? null) === desired.depth
    && existing.order === desired.order
    && arraysEqual(existing.keys, desired.keys)
    && hasDefaultHostOptions(existing);
}

function buildPatchFields(existing: WorldbookEntry, desired: OrderedDesiredEntry): Partial<WorldbookEntry> | null {
  const patch: Partial<WorldbookEntry> = { uid: existing.uid };
  let changed = false;
  if (existing.content !== desired.content) {
    patch.content = desired.content;
    changed = true;
  }
  if (existing.enabled !== desired.enabled) {
    patch.enabled = desired.enabled;
    changed = true;
  }
  if (existing.type !== desired.type) {
    patch.type = desired.type;
    changed = true;
  }
  if (!arraysEqual(existing.keys, desired.keys)) {
    patch.keys = [...desired.keys];
    changed = true;
  }
  if (existing.prevent_recursion !== desired.prevent_recursion) {
    patch.prevent_recursion = desired.prevent_recursion;
    changed = true;
  }
  if (existing.position !== desired.position || (existing.depth ?? null) !== desired.depth) {
    patch.position = desired.position;
    patch.depth = desired.depth;
    changed = true;
  }
  if (existing.order !== desired.order) {
    patch.order = desired.order;
    changed = true;
  }
  return changed ? patch : null;
}

function desiredToFullEntry(desired: OrderedDesiredEntry, uid: number): Partial<WorldbookEntry> {
  return {
    uid,
    comment: desired.comment,
    content: desired.content,
    keys: [...desired.keys],
    type: desired.type,
    enabled: desired.enabled,
    position: desired.position,
    depth: desired.depth,
    order: desired.order,
    prevent_recursion: desired.prevent_recursion,
  };
}

// ─── Summary index cache (crossfire protection) ─────────────────────────────

interface SummaryIndexCacheEntry {
  rows: Set<string>;
  content: string;
}

interface AppliedPlanSignature {
  planHash: string;
  entriesFingerprint: string;
}

function buildScopeCacheKey(chatIdentifier: string, isolationPrefix: string, bookName: string): string {
  return JSON.stringify([chatIdentifier, isolationPrefix, bookName]);
}

function computeEntriesFingerprint(entries: readonly WorldbookEntry[]): string {
  return sha256Hex(JSON.stringify(entries.map((entry) => [
    entry.uid,
    entry.comment,
    entry.content,
    entry.enabled,
    entry.type,
    entry.position,
    entry.depth,
    entry.order,
    entry.keys,
    entry.prevent_recursion,
    entry.probability,
    entry.filters,
    entry.group,
    entry.automation_id,
    entry.exclude_recursion,
    entry.delay_until_recursion,
    entry.sticky,
    entry.cooldown,
    entry.delay,
    entry.scan_depth,
    entry.case_sensitive,
    entry.match_whole_words,
    entry.use_group_scoring,
    entry.group_prioritized,
    entry.group_weight,
    entry.logic,
  ])));
}

function computePlanHash(ordered: readonly OrderedDesiredEntry[], summarySourceRows: ReadonlySet<string>): string {
  return sha256Hex(JSON.stringify({
    entries: ordered.map((entry) => [
      entry.comment,
      entry.content,
      entry.enabled,
      entry.type,
      entry.keys,
      entry.position,
      entry.depth,
      entry.order,
      entry.prevent_recursion,
      entry.policy,
    ]),
    summarySourceRows: [...summarySourceRows].sort(),
  }));
}

// ─── Pipeline options & result ──────────────────────────────────────────────

export interface SyncWorldbookOptions extends IsolationOptions, TargetResolutionOptions {
  database: TableDatabase | null;
  isImport?: boolean;
  zeroTkOccupyMode?: boolean;
  outlineEntryEnabled?: boolean;
  summaryIndexEnabled?: boolean;
  summaryVectorIndexModeEnabled?: boolean;
  sqliteMode?: boolean;
  knownCustomEntryNames?: readonly string[];
  chatIdentifier?: string;
  isCurrent?: () => boolean;
  isRowHidden?: (sheetKey: string, rowId: string) => boolean;
  store?: WorldbookStore;
}

export type SyncWorldbookStatus = 'no-target' | 'stale' | 'unchanged' | 'updated' | 'failed';

export interface SyncWorldbookResult {
  status: SyncWorldbookStatus;
  targetBook: string | null;
  desiredCount: number;
  created: number;
  updated: number;
  deleted: number;
  kept: number;
  skippedWrites: boolean;
  planHash: string;
  knownCustomEntryNames: string[];
  error?: string;
}

function emptyResult(
  status: SyncWorldbookStatus,
  targetBook: string | null,
  knownCustomEntryNames: readonly string[],
): SyncWorldbookResult {
  return {
    status,
    targetBook,
    desiredCount: 0,
    created: 0,
    updated: 0,
    deleted: 0,
    kept: 0,
    skippedWrites: true,
    planHash: '',
    knownCustomEntryNames: [...knownCustomEntryNames],
  };
}

export interface RestoreSummaryIndexOptions extends IsolationOptions, TargetResolutionOptions {
  chatIdentifier?: string;
  isCurrent?: () => boolean;
  store?: WorldbookStore;
}

// ─── Pipeline ───────────────────────────────────────────────────────────────

export class WorldbookSyncPipeline {
  private readonly defaultStore: WorldbookStore;
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly appliedPlans = new Map<string, AppliedPlanSignature>();
  private readonly summaryIndexCache = new Map<string, SummaryIndexCacheEntry>();

  constructor(store?: WorldbookStore) {
    this.defaultStore = store ?? createGatewayWorldbookStore();
  }

  resetState(): void {
    this.appliedPlans.clear();
    this.summaryIndexCache.clear();
  }

  private resolveStore(override?: WorldbookStore): WorldbookStore {
    return override ?? this.defaultStore;
  }

  private enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve();
    const run = previous.then(task, task);
    const settled: Promise<void> = run.then((): void => undefined, (): void => undefined);
    this.queues.set(key, settled);
    void settled.then(() => {
      if (this.queues.get(key) === settled) this.queues.delete(key);
    });
    return run;
  }

  async sync(options: SyncWorldbookOptions): Promise<SyncWorldbookResult> {
    const store = this.resolveStore(options.store);
    const knownPrevious = options.knownCustomEntryNames ?? [];
    let targetBook: string | null;
    try {
      targetBook = await resolveInjectionTarget(store, options);
    } catch (error) {
      logWarn('[WorldbookPipeline] 解析注入目标世界书失败。', error);
      return {
        ...emptyResult('failed', null, knownPrevious),
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (!targetBook) return emptyResult('no-target', null, knownPrevious);
    return this.enqueue(targetBook, () => this.runSync(targetBook, store, options));
  }

  private commitSummaryIndexCache(
    plan: InjectionPlan,
    cacheKey: string,
    fullContent: string | undefined,
  ): void {
    if (plan.scope.isImport) return;
    if (!plan.summaryIndexComment || fullContent === undefined) {
      this.summaryIndexCache.delete(cacheKey);
      return;
    }
    this.summaryIndexCache.set(cacheKey, {
      rows: new Set(plan.summaryIndexSourceRows),
      content: fullContent,
    });
  }

  private async runSync(
    targetBook: string,
    store: WorldbookStore,
    options: SyncWorldbookOptions,
  ): Promise<SyncWorldbookResult> {
    const knownPrevious = [...(options.knownCustomEntryNames ?? [])];
    const isCurrent = (): boolean => (options.isCurrent ? options.isCurrent() : true);
    if (!isCurrent()) return emptyResult('stale', targetBook, knownPrevious);

    let plan: InjectionPlan;
    try {
      const planOptions: InjectionPlanOptions = {
        isolationPrefix: options.isolationPrefix,
        isolationCode: options.isolationCode,
        isolationEnabled: options.isolationEnabled,
        isImport: options.isImport,
        zeroTkOccupyMode: options.zeroTkOccupyMode,
        outlineEntryEnabled: options.outlineEntryEnabled,
        summaryIndexEnabled: options.summaryIndexEnabled,
        sqliteMode: options.sqliteMode,
        isRowHidden: options.isRowHidden,
      };
      plan = buildInjectionPlan(options.database, planOptions);
    } catch (error) {
      logWarn('[WorldbookPipeline] 生成世界书注入计划失败。', error);
      return {
        ...emptyResult('failed', targetBook, knownPrevious),
        error: error instanceof Error ? error.message : String(error),
      };
    }

    const nextKnownNames = mergeKnownCustomEntryNames(
      knownPrevious,
      plan.knownCustomNames,
      { isolationPrefix: plan.scope.isolationPrefix, isImport: plan.scope.isImport },
    );
    const cleanupScope: CleanupScope = {
      isolationPrefix: plan.scope.isolationPrefix,
      isolationEnabled: options.isolationEnabled,
      isImport: plan.scope.isImport,
      knownCustomEntryNames: knownPrevious,
    };
    const chatIdentifier = options.chatIdentifier ?? '';
    const cacheKey = buildScopeCacheKey(chatIdentifier, plan.scope.isolationPrefix, targetBook);

    // Dedup duplicate desired comments (ambiguous ownership keeps first).
    const seenComments = new Set<string>();
    const planned: DesiredWorldbookEntry[] = [];
    for (const entry of plan.entries) {
      if (seenComments.has(entry.comment)) {
        logWarn('[WorldbookPipeline] 忽略重复的期望世界书条目注释。', { comment: entry.comment });
        continue;
      }
      seenComments.add(entry.comment);
      planned.push({ ...entry, keys: [...entry.keys] });
    }

    let existing: WorldbookEntry[];
    try {
      existing = await store.readEntries(targetBook);
    } catch (error) {
      const code = classifyLorebookReadError(error);
      logWarn('[WorldbookPipeline] 读取世界书失败，未执行任何写入。', { targetBook, code });
      return {
        ...emptyResult('failed', targetBook, nextKnownNames),
        desiredCount: planned.length,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (!isCurrent()) return emptyResult('stale', targetBook, nextKnownNames);

    // ── Crossfire summary index protection ─────────────────────────────────
    const crossfireMode = options.summaryVectorIndexModeEnabled === true
      && !plan.scope.isImport
      && plan.summaryIndexComment !== '';
    const forceReplaceComments = new Set<string>();
    const desiredSummaryIndex = crossfireMode
      ? planned.find((entry) => entry.comment === plan.summaryIndexComment)
      : undefined;
    const summaryIndexFullContent = desiredSummaryIndex?.content;
    if (crossfireMode && desiredSummaryIndex) {
      const cached = this.summaryIndexCache.get(cacheKey);
      const existingIndex = existing.find((entry) => entry.comment === plan.summaryIndexComment);
      if (existingIndex) {
        const rowsRemoved = !!cached
          && [...cached.rows].some((rowKey) => !plan.summaryIndexSourceRows.has(rowKey));
        if (cached && !rowsRemoved) {
          // Ordinary refresh: keep existing index body, patch metadata only.
          desiredSummaryIndex.content = existingIndex.content;
        } else if (rowsRemoved) {
          forceReplaceComments.add(desiredSummaryIndex.comment);
        } else if (existingIndex.content !== desiredSummaryIndex.content) {
          // Cold cache cannot prove existing body came from current rows.
          forceReplaceComments.add(desiredSummaryIndex.comment);
        }
      }
    }

    const ordered = assignDesiredEntryOrders(planned, existing, scopeForMatching(cleanupScope));
    const planHash = computePlanHash(ordered, plan.summaryIndexSourceRows);
    const entriesFingerprint = computeEntriesFingerprint(existing);

    const applied = this.appliedPlans.get(cacheKey);
    if (applied && applied.planHash === planHash && applied.entriesFingerprint === entriesFingerprint
      && forceReplaceComments.size === 0
      && !(crossfireMode && desiredSummaryIndex && !this.summaryIndexCache.has(cacheKey))) {
      this.commitSummaryIndexCache(plan, cacheKey, summaryIndexFullContent);
      return {
        status: 'unchanged',
        targetBook,
        desiredCount: ordered.length,
        created: 0,
        updated: 0,
        deleted: 0,
        kept: ordered.length,
        skippedWrites: true,
        planHash,
        knownCustomEntryNames: nextKnownNames,
      };
    }

    // ── Reconciliation ─────────────────────────────────────────────────────
    const managedExisting = existing.filter((entry) => isManagedEntry(entry, cleanupScope));
    const managedByComment = new Map<string, WorldbookEntry[]>();
    for (const entry of managedExisting) {
      const list = managedByComment.get(entry.comment) ?? [];
      list.push(entry);
      managedByComment.set(entry.comment, list);
    }
    const consumedUids = new Set<number>();
    const deleteUids = new Set<number>();
    const creates: Array<Partial<WorldbookEntry>> = [];
    const patches: Array<Partial<WorldbookEntry>> = [];
    let nextUid = existing.reduce((max, entry) => (Number.isFinite(entry.uid) && entry.uid > max ? entry.uid : max), -1) + 1;
    let kept = 0;

    for (const desired of ordered) {
      const candidates = managedByComment.get(desired.comment) ?? [];
      const match = candidates.find((candidate) => !consumedUids.has(candidate.uid));
      if (!match) {
        creates.push(desiredToFullEntry(desired, nextUid));
        nextUid += 1;
        continue;
      }
      consumedUids.add(match.uid);
      const forceReplace = forceReplaceComments.has(desired.comment);
      if (desired.policy === 'patch') {
        if (forceReplace) {
          creates.push(desiredToFullEntry(desired, nextUid));
          nextUid += 1;
          deleteUids.add(match.uid);
          continue;
        }
        const patch = buildPatchFields(match, desired);
        if (patch) patches.push(patch);
        else kept += 1;
        continue;
      }
      if (forceReplace || !isReplacementEquivalent(match, desired)) {
        creates.push(desiredToFullEntry(desired, nextUid));
        nextUid += 1;
        deleteUids.add(match.uid);
      } else {
        kept += 1;
      }
    }

    // Unmatched managed entries: delete stale cleanup-eligible ones (imports protected).
    for (const entry of managedExisting) {
      if (consumedUids.has(entry.uid) || deleteUids.has(entry.uid)) continue;
      if (isCleanupEligibleEntry(entry, cleanupScope)) deleteUids.add(entry.uid);
    }

    if (creates.length === 0 && patches.length === 0 && deleteUids.size === 0) {
      this.appliedPlans.set(cacheKey, { planHash, entriesFingerprint });
      this.commitSummaryIndexCache(plan, cacheKey, summaryIndexFullContent);
      return {
        ...emptyResult('unchanged', targetBook, nextKnownNames),
        desiredCount: ordered.length,
        kept,
        skippedWrites: true,
        planHash,
      };
    }

    if (!isCurrent()) return emptyResult('stale', targetBook, nextKnownNames);

    let created = 0;
    let updated = 0;
    let deleted = 0;
    try {
      if (creates.length > 0 || patches.length > 0) {
        await store.upsertEntries(targetBook, [...creates, ...patches]);
        created = creates.length;
        updated = patches.length;
      }
      if (deleteUids.size > 0) {
        await store.deleteEntries(targetBook, (entry) => deleteUids.has(entry.uid));
        deleted = deleteUids.size;
      }
    } catch (error) {
      logWarn('[WorldbookPipeline] 写入世界书失败。', { targetBook, error });
      return {
        ...emptyResult('failed', targetBook, nextKnownNames),
        desiredCount: ordered.length,
        created,
        updated,
        deleted,
        kept,
        skippedWrites: created + updated + deleted === 0,
        planHash,
        error: error instanceof Error ? error.message : String(error),
      };
    }

    this.appliedPlans.delete(cacheKey);
    this.commitSummaryIndexCache(plan, cacheKey, summaryIndexFullContent);
    logDebug('[WorldbookPipeline] 世界书同步完成。', {
      targetBook,
      created,
      updated,
      deleted,
      kept,
    });
    return {
      status: 'updated',
      targetBook,
      desiredCount: ordered.length,
      created,
      updated,
      deleted,
      kept,
      skippedWrites: false,
      planHash,
      knownCustomEntryNames: nextKnownNames,
    };
  }

  async restoreSummaryIndexContent(options: RestoreSummaryIndexOptions): Promise<boolean> {
    const store = this.resolveStore(options.store);
    let targetBook: string | null;
    try {
      targetBook = await resolveInjectionTarget(store, options);
    } catch {
      return false;
    }
    if (!targetBook) return false;
    const isCurrent = (): boolean => (options.isCurrent ? options.isCurrent() : true);
    return this.enqueue(targetBook, async () => {
      if (!isCurrent()) return false;
      const isolationPrefix = resolveIsolationPrefix(options);
      const cacheKey = buildScopeCacheKey(options.chatIdentifier ?? '', isolationPrefix, targetBook);
      const cached = this.summaryIndexCache.get(cacheKey);
      if (!cached) return false;
      const comment = `${isolationPrefix}${WORLDBOOK_CUSTOM_EXPORT_PREFIX}-${SUMMARY_INDEX_ENTRY_NAME}`;
      let entries: WorldbookEntry[];
      try {
        entries = await store.readEntries(targetBook);
      } catch {
        return false;
      }
      const existing = entries.find((entry) => entry.comment === comment);
      if (!existing || existing.content === cached.content) return false;
      if (!isCurrent()) return false;
      try {
        // Content only: enabled remains governed by zero-TK policy.
        await store.upsertEntries(targetBook, [{ uid: existing.uid, content: cached.content }]);
        return true;
      } catch (error) {
        logWarn('[WorldbookPipeline] 回填纪要索引正文失败。', error);
        return false;
      }
    });
  }
}

// Kept as a no-op helper placeholder removed — see runSync for result shape.
// ─── Default singleton facade ───────────────────────────────────────────────

const defaultPipeline = new WorldbookSyncPipeline();

export function syncWorldbook(options: SyncWorldbookOptions): Promise<SyncWorldbookResult> {
  return defaultPipeline.sync(options);
}

export function restoreSummaryIndexContent(options: RestoreSummaryIndexOptions): Promise<boolean> {
  return defaultPipeline.restoreSummaryIndexContent(options);
}

export function resetWorldbookPipelineState(): void {
  defaultPipeline.resetState();
}
