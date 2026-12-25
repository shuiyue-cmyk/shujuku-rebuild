/**
 * Migrates per-table API preset overrides stored under
 * `profile.sections.tableApiPresetOverridesByName` after template renames commit.
 */
import { getUiBridge } from '../../../ui-bridge/runtime-context';

type SheetMap = Record<string, any> | null | undefined;

export function migrateTableApiPresetOverridesForRenames_ACU(base: SheetMap, next: SheetMap): void {
  const bridge = getUiBridge();
  if (!bridge || !base || !next) return;

  const settings = bridge.runtime.services.settings;
  const raw = settings.getActiveProfile().sections.tableApiPresetOverridesByName;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const overrides = raw as Record<string, string>;

  const renames: Array<{ oldName: string; newName: string }> = [];
  for (const key of Object.keys(next)) {
    if (!key.startsWith('sheet_')) continue;
    const oldName = String(base[key]?.name ?? '').trim();
    const newName = String(next[key]?.name ?? '').trim();
    if (oldName && newName && oldName !== newName && Object.prototype.hasOwnProperty.call(overrides, oldName)) {
      renames.push({ oldName, newName });
    }
  }
  if (renames.length === 0) return;

  const snapshot = { ...overrides };
  const vacatedNames = new Set(renames.map(item => item.oldName));
  const applicable = renames.filter(
    ({ newName }) => !Object.prototype.hasOwnProperty.call(snapshot, newName) || vacatedNames.has(newName),
  );
  if (applicable.length === 0) return;

  const nextOverrides: Record<string, string> = { ...snapshot };
  for (const { oldName } of applicable) delete nextOverrides[oldName];
  for (const { oldName, newName } of applicable) {
    const val = snapshot[oldName];
    if (val !== undefined) nextOverrides[newName] = val;
  }

  const activeCode = settings.getActiveIsolationCode();
  void settings.withWrite(draft => {
    const profile = draft.profiles[activeCode];
    if (profile) {
      profile.sections.tableApiPresetOverridesByName = nextOverrides;
    }
  });
}

/** Reads the persisted sheet name from the baseline snapshot so draft renames do not shift overrides early. */
export function persistedSheetNameForOverrides_ACU(
  base: SheetMap,
  sheetKey: string | null | undefined,
  draftName: unknown,
): string {
  const persisted = sheetKey && base ? String(base[sheetKey]?.name ?? '').trim() : '';
  return persisted || String(draftName ?? '').trim();
}
