import { computed, ref } from 'vue';
import { getCurrentWorldbookConfig_ACU } from '../../service/settings/settings-readers';
import { saveSettings_ACU } from '../../service/settings/settings-service';
import { getCharLorebooks_ACU, getActiveWorldbookNamesForFill_ACU } from '../../service/worldbook/worldbook-service';

export type FormFillWorldbookSource = 'character' | 'manual' | 'active';

function normalizeSelection(names: unknown): string[] {
  if (!Array.isArray(names)) return [];
  const result: string[] = [];
  for (const name of names) {
    const trimmed = String(name || '').trim();
    if (trimmed && !result.includes(trimmed)) result.push(trimmed);
  }
  return result;
}

export type WorldbookSourceConfigReader = () => Record<string, any>;

export function useFormFillWorldbookConfig(getConfig: WorldbookSourceConfigReader = getCurrentWorldbookConfig_ACU) {
  const source = ref<FormFillWorldbookSource>('character');
  const manualSelection = ref<string[]>([]);
  const manualBook = computed<string>(() => manualSelection.value[0] || '');

  function refreshFromSettings(): void {
    const cfg = getConfig();
    source.value = cfg.source === 'manual' ? 'manual' : (cfg.source === 'active' ? 'active' : 'character');
    cfg.manualSelection = normalizeSelection(cfg.manualSelection);
    manualSelection.value = [...cfg.manualSelection];
  }

  function setSource(next: FormFillWorldbookSource): void {
    const cfg = getConfig();
    cfg.source = next;
    source.value = next;
    saveSettings_ACU();
  }

  function setManualSelection(names: string[]): void {
    const cfg = getConfig();
    const next = normalizeSelection(names);
    cfg.source = 'manual';
    cfg.manualSelection = next;
    source.value = 'manual';
    manualSelection.value = [...next];
    saveSettings_ACU();
  }

  function toggleManualBook(name: string, checked: boolean): void {
    const trimmed = String(name || '').trim();
    if (!trimmed) return;
    const current = normalizeSelection(manualSelection.value);
    const next = checked
      ? (current.includes(trimmed) ? current : [...current, trimmed])
      : current.filter(item => item !== trimmed);
    setManualSelection(next);
  }

  async function resolveBookNames(): Promise<string[]> {
    const cfg = getConfig();
    if (cfg.source === 'manual') {
      return normalizeSelection(cfg.manualSelection);
    }
    if (cfg.source === 'active') {
      try {
        return await getActiveWorldbookNamesForFill_ACU();
      } catch {  }
      return [];
    }
    const names: string[] = [];
    try {
      const charLorebooks = await getCharLorebooks_ACU({ type: 'all' });
      if (charLorebooks.primary) names.push(charLorebooks.primary);
      if (charLorebooks.additional?.length) names.push(...charLorebooks.additional);
    } catch {  }
    return [...new Set(names.filter(Boolean))];
  }

  return {
    source,
    manualSelection,
    manualBook,
    refreshFromSettings,
    setSource,
    setManualSelection,
    toggleManualBook,
    resolveBookNames,
  };
}
