import { getLorebookEntries_ACU, listLorebooks_ACU, normalizeLorebookNameForMatch_ACU, resolveLorebookNameFromList_ACU } from '../../data/gateways/worldbook-gateway';

const LOREBOOK_READ_CONCURRENCY_LIMIT_ACU = 4;

export interface LorebookReadTarget_ACU {
  requestedName: string;
  hostName: string;
}

export interface LorebookReadContextStats_ACU {
  catalogCalls: number;
  logicalRequestCount: number;
  physicalReadCount: number;
  cacheHits: number;
  peakConcurrency: number;
  invalidatedCount: number;
  failedCount: number;
  durationMs: number;
}

export interface LorebookReadContext_ACU {
  readonly runId: string;
  readonly source: string;
  get availableBookNamesPromise(): Promise<string[]>;
  readBookEntries(hostName: string): Promise<any[]>;
  resolveBookName(requestedName: string): Promise<string | null>;
  invalidateBook(hostName: string): void;
  isActive(): boolean;
  isAborted(): boolean;
  getStats(): LorebookReadContextStats_ACU;
  dispose(): void;
}

function getLorebookListName_ACU(item: unknown): string {
  if (item && typeof item === 'object') return String((item as any).name ?? '').trim();
  return String(item ?? '').trim();
}

function cloneEntriesForRead_ACU(entries: any[], bookName: string): any[] {
  return (Array.isArray(entries) ? entries : []).map(entry => ({ ...entry, book: bookName }));
}

export interface CreateLorebookReadContextOptions_ACU {
  source: string;
  isActive?: () => boolean;
  isAborted?: () => boolean;
  onDisposeSummary?: (stats: LorebookReadContextStats_ACU, meta: { runId: string; source: string }) => void;
}

export function createLorebookReadContext_ACU(options: CreateLorebookReadContextOptions_ACU): LorebookReadContext_ACU {
  const runId = `wb-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const createdAt = Date.now();
  let disposed = false;
  let availableBookNamesPromise: Promise<string[]> | undefined;
  const bookEntriesPromises = new Map<string, Promise<any[]>>();
  const queue: Array<() => void> = [];
  let activeCount = 0;
  let peakConcurrency = 0;
  let logicalRequestCount = 0;
  let physicalReadCount = 0;
  let cacheHits = 0;
  let catalogCalls = 0;
  let invalidatedCount = 0;
  let failedCount = 0;

  const getIsActive = () => (options.isActive ? options.isActive() : !disposed);
  const getIsAborted = () => (options.isAborted ? options.isAborted() : disposed);

  function acquire(): Promise<void> {
    if (activeCount < LOREBOOK_READ_CONCURRENCY_LIMIT_ACU) {
      activeCount += 1;
      if (activeCount > peakConcurrency) peakConcurrency = activeCount;
      return Promise.resolve();
    }
    return new Promise(resolve => queue.push(resolve));
  }

  function release(): void {
    const next = queue.shift();
    if (next) {
      next();
      return;
    }
    activeCount -= 1;
  }

  async function runPhysicalRead(hostName: string): Promise<any[]> {
    if (disposed || getIsAborted() || !getIsActive()) throw new Error('TaskAbortedByUser');
    await acquire();
    try {
      if (disposed || getIsAborted() || !getIsActive()) throw new Error('TaskAbortedByUser');
      physicalReadCount += 1;
      try {
        return await getLorebookEntries_ACU(hostName);
      } catch (error) {
        failedCount += 1;
        throw error;
      }
    } finally {
      release();
    }
  }

  const context: LorebookReadContext_ACU = {
    runId,
    source: options.source,
    get availableBookNamesPromise() {
      if (!availableBookNamesPromise) {
        catalogCalls += 1;
        availableBookNamesPromise = Promise.resolve().then(listLorebooks_ACU);
      }
      return availableBookNamesPromise;
    },
    async readBookEntries(hostName: string) {
      logicalRequestCount += 1;
      const normalizedHost = String(hostName || '').trim();
      if (!normalizedHost) return [];
      const existing = bookEntriesPromises.get(normalizedHost);
      if (existing) {
        cacheHits += 1;
        return existing.then(entries => cloneEntriesForRead_ACU(entries, normalizedHost));
      }
      const rawPromise = runPhysicalRead(normalizedHost);
      const promise = rawPromise.catch((err: any) => {
        bookEntriesPromises.delete(normalizedHost);
        throw err;
      });
      bookEntriesPromises.set(normalizedHost, promise);
      return promise.then(entries => cloneEntriesForRead_ACU(entries, normalizedHost));
    },
    async resolveBookName(requestedName: string) {
      const requested = String(requestedName ?? '').trim();
      if (!requested) return null;
      const availableNames = (await this.availableBookNamesPromise)
        .map(getLorebookListName_ACU)
        .filter(Boolean);
      return resolveLorebookNameFromList_ACU(requested, availableNames);
    },
    invalidateBook(hostName: string) {
      const normalizedHost = String(hostName || '').trim();
      if (normalizedHost && bookEntriesPromises.delete(normalizedHost)) {
        invalidatedCount += 1;
      }
    },
    isActive: () => getIsActive(),
    isAborted: () => getIsAborted(),
    getStats: () => ({
      catalogCalls,
      logicalRequestCount,
      physicalReadCount,
      cacheHits,
      peakConcurrency,
      invalidatedCount,
      failedCount,
      durationMs: Date.now() - createdAt,
    }),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      const stats = {
        catalogCalls,
        logicalRequestCount,
        physicalReadCount,
        cacheHits,
        peakConcurrency,
        invalidatedCount,
        failedCount,
        durationMs: Date.now() - createdAt,
      };
      if (typeof options.onDisposeSummary === 'function') {
        options.onDisposeSummary(stats, { runId, source: options.source });
      }
      bookEntriesPromises.clear();
      while (queue.length > 0) {
        const resolve = queue.shift();
        resolve?.();
      }
      availableBookNamesPromise = undefined;
    },
  };

  return context;
}

export function buildLorebookReadScope_ACU(requestedNames: Iterable<string>): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const raw of requestedNames) {
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (name && !seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }
  return names;
}

export function dedupeLorebookHostNames_ACU(hostNames: Iterable<string>): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const raw of hostNames) {
    const name = String(raw ?? '').trim();
    if (!name) continue;
    const key = normalizeLorebookNameForMatch_ACU(name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    names.push(name);
  }
  return names;
}
