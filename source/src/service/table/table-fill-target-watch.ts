import type { TableFillTargetGuard_ACU } from './table-fill-target-guard';

interface TableFillTargetWatch_ACU {
  guard: Pick<TableFillTargetGuard_ACU, 'isCurrent'>;
  targetIndex: number;
  controller: AbortController;
}

const activeWatches_ACU = new Set<TableFillTargetWatch_ACU>();

export function watchTableFillTarget_ACU(
  guard: Pick<TableFillTargetGuard_ACU, 'isCurrent'>,
  targetIndex: number,
  controller: AbortController,
): () => void {
  const watch: TableFillTargetWatch_ACU = { guard, targetIndex, controller };
  activeWatches_ACU.add(watch);
  return () => { activeWatches_ACU.delete(watch); };
}

export function abortTableFillRequestsWithStaleTarget_ACU(): number {
  const aborted = new Set<AbortController>();
  for (const watch of activeWatches_ACU) {
    if (watch.controller.signal.aborted) continue;
    let current = true;
    try {
      current = watch.guard.isCurrent(watch.targetIndex);
    } catch {
    }
    if (current) continue;
    watch.controller.abort();
    aborted.add(watch.controller);
  }
  return aborted.size;
}
