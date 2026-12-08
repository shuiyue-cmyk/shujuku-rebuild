import {
  createLorebookEntriesRequired_ACU, deleteLorebookEntriesRequired_ACU,
  getLorebookEntriesRequired_ACU, setLorebookEntriesRequired_ACU,
} from '../../data/gateways/worldbook-gateway';
import { logWarn_ACU } from '../../shared/utils';
import { applyPlacementToEntry_ACU, isEntryPlacementMatched_ACU } from './injection-engine-config';
import { getEntryOrderNumber_ACU } from './injection-engine-order';

type Entry_ACU = Record<string, any>;
type EntryUid_ACU = string | number | symbol;

function createLorebookEntryBatch_ACU(bookName: string, isCurrent: () => boolean) {
  const creates = new Map<symbol, Entry_ACU>();
  const updates = new Map<string | number, Entry_ACU>();
  const deletes = new Set<string | number>();
  const afterCommit: Array<() => void> = [];
  let initial: Promise<Entry_ACU[]> | undefined;

  const readInitial = () => initial ??= getLorebookEntriesRequired_ACU(bookName);
  return {
    async read() {
      const entries = await readInitial();
      return [
        ...entries.filter(entry => !deletes.has(entry.uid))
          .map(entry => updates.has(entry.uid) ? { ...entry, ...updates.get(entry.uid) } : entry),
        ...Array.from(creates, ([uid, entry]) => ({ ...entry, uid })),
      ];
    },
    create(entries: Entry_ACU[]) {
      for (const entry of entries) creates.set(Symbol(), entry);
    },
    set(entries: Entry_ACU[]) {
      for (const { uid, ...patch } of entries) {
        if (typeof uid === 'symbol') {
          const pending = creates.get(uid);
          if (pending) creates.set(uid, { ...pending, ...patch });
        } else if (uid != null && !deletes.has(uid)) {
          updates.set(uid, { ...updates.get(uid), ...patch, uid });
        }
      }
    },
    delete(uids: EntryUid_ACU[]) {
      for (const uid of uids) {
        if (typeof uid === 'symbol') creates.delete(uid);
        else if (uid != null) {
          updates.delete(uid);
          deletes.add(uid);
        }
      }
    },
    afterCommit(callback: () => void) {
      afterCommit.push(callback);
    },
    async commit() {
      const desired = [...creates.values()];
      if (!isCurrent()) return;
      if (desired.length) {
        const beforeUids = new Set((await readInitial()).map(entry => entry.uid));
        if (!isCurrent()) return;
        // 替换条目要等新条目创建成功才删旧条目。旧 UID 此时仍占用，宿主不会复用它。
        await createLorebookEntriesRequired_ACU(bookName, desired);
        try {
          const current = isCurrent() ? await getLorebookEntriesRequired_ACU(bookName) : [];
          const newEntriesByComment = new Map<string, Entry_ACU[]>();
          for (const entry of current) {
            if (entry.uid == null || beforeUids.has(entry.uid)) continue;
            const entries = newEntriesByComment.get(entry.comment) ?? [];
            entries.push(entry);
            newEntriesByComment.set(entry.comment, entries);
          }
          for (const plan of desired) {
            const matching = newEntriesByComment.get(plan.comment);
            if (!matching?.length) continue;
            const index = matching.findIndex(entry => entry.content === plan.content);
            if (index < 0) continue;
            const [entry] = matching.splice(index, 1);
            if (getEntryOrderNumber_ACU(entry) !== plan.order || !isEntryPlacementMatched_ACU(entry, plan)) {
              updates.set(entry.uid, applyPlacementToEntry_ACU({ uid: entry.uid, order: plan.order }, plan));
            }
          }
        } catch (error) {
          logWarn_ACU('[Worldbook] Failed to verify generated entry placement:', error);
        }
      }
      if (isCurrent() && updates.size) await setLorebookEntriesRequired_ACU(bookName, [...updates.values()]);
      // 新条目一旦写入，同一批的旧条目就必须完成清理。
      if (deletes.size && (desired.length > 0 || isCurrent())) await deleteLorebookEntriesRequired_ACU(bookName, [...deletes]);
      if (isCurrent()) afterCommit.forEach(callback => callback());
    },
  };
}

export type LorebookEntryBatch_ACU = ReturnType<typeof createLorebookEntryBatch_ACU>;

const refreshByBook_ACU = new Map<string, Promise<unknown>>();

export async function runLorebookBookExclusive_ACU<T>(
  bookName: string,
  task: () => Promise<T>,
): Promise<T> {
  const previous = refreshByBook_ACU.get(bookName);
  const run = (previous?.catch((): void => undefined) ?? Promise.resolve()).then(task);
  refreshByBook_ACU.set(bookName, run);
  try {
    return await run;
  } finally {
    if (refreshByBook_ACU.get(bookName) === run) refreshByBook_ACU.delete(bookName);
  }
}

export async function runLorebookEntryBatch_ACU(
  bookName: string,
  isCurrent: () => boolean,
  refresh: (batch: LorebookEntryBatch_ACU) => Promise<void>,
): Promise<void> {
  await runLorebookBookExclusive_ACU(bookName, async () => {
    if (isCurrent()) await refresh(createLorebookEntryBatch_ACU(bookName, isCurrent));
  });
}
