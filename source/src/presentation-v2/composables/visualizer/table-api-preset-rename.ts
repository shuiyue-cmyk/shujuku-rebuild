import { settings_ACU } from '../../../service/runtime/state-manager';
import { saveSettings_ACU } from '../../../service/settings/settings-service';

type SheetMap = Record<string, any> | null | undefined;

export function migrateTableApiPresetOverridesForRenames_ACU(base: SheetMap, next: SheetMap): void {
  const overrides = settings_ACU.tableApiPresetOverridesByName as Record<string, string> | undefined;
  if (!overrides || typeof overrides !== 'object' || !base || !next) return;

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
  const applicable = renames.filter(({ newName }) => !Object.prototype.hasOwnProperty.call(snapshot, newName) || vacatedNames.has(newName));
  if (applicable.length === 0) return;
  for (const { oldName } of applicable) delete overrides[oldName];
  for (const { oldName, newName } of applicable) overrides[newName] = snapshot[oldName];
  saveSettings_ACU();
}

export function persistedSheetNameForOverrides_ACU(base: SheetMap, sheetKey: string | null | undefined, draftName: unknown): string {
  const persisted = sheetKey && base ? String(base[sheetKey]?.name ?? '').trim() : '';
  return persisted || String(draftName ?? '').trim();
}
