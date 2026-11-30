export type WorldbookEntryScope_ACU = ReadonlyArray<{ bookName: string; uid: number }> | null | undefined;

export function createWorldbookEntryScopePredicate_ACU(scope: WorldbookEntryScope_ACU): (bookName: string, uid: number) => boolean {
  if (!scope) return () => true;
  const keys = new Set(scope.map(item => `${item.bookName}\u0000${item.uid}`));
  return (bookName, uid) => keys.has(`${bookName}\u0000${uid}`);
}
