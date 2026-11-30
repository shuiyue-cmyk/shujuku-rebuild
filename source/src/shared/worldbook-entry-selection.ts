export function isEntryExplicitlySelected_ACU(enabledEntriesMap: unknown, bookName: unknown, uid: unknown): boolean {
  if (!enabledEntriesMap || typeof enabledEntriesMap !== 'object') return false;
  const list = (enabledEntriesMap as Record<string, unknown>)[String(bookName ?? '')];
  if (!Array.isArray(list)) return false;
  const target = String(uid ?? '').trim();
  return target !== '' && list.some(item => String(item ?? '').trim() === target);
}
