const deletionListeners_ACU = new Set<(path: string) => void>();

export function onVectorIndexFileDeleted_ACU(listener: (path: string) => void): void {
  deletionListeners_ACU.add(listener);
}

export function reportVectorIndexFileDeleted_ACU(path: string): void {
  for (const listener of deletionListeners_ACU) listener(path);
}
