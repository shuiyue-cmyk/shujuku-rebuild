/**
 * useFormFillWorldbookConfig — 填表"附加世界书条目"来源（Component B，§4.2）
 *
 * 操作 worldbookConfig.source / worldbookConfig.manualSelection。
 * Backed by `src/`. Zero legacy imports.
 */
import { computed, ref } from 'vue';
import {
  getUiBridge,
  readSectionFromSettings,
  saveDecisionRecallWorldbookConfig,
  writeSectionToSettings,
  type DecisionRecallWorldbookConfig,
} from '../../ui-bridge';

export type FormFillWorldbookSource = 'character' | 'manual' | 'active';

/** 来源与手动选择所在的配置对象（原地读写后保存设置）。 */
export type WorldbookSourceConfigReader = () => Record<string, unknown>;

const WORLDBOOK_CONFIG_SECTION_KEY = 'worldbookConfig';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeSelection(names: unknown): string[] {
  if (!Array.isArray(names)) return [];
  const result: string[] = [];
  for (const name of names) {
    const trimmed = String(name || '').trim();
    if (trimmed && !result.includes(trimmed)) result.push(trimmed);
  }
  return result;
}

function readDefaultWorldbookConfig(): Record<string, unknown> {
  const raw = readSectionFromSettings<unknown>(WORLDBOOK_CONFIG_SECTION_KEY, null);
  return isPlainRecord(raw) ? { ...raw } : { source: 'character', manualSelection: [], enabledEntries: {} };
}

function persistDefaultWorldbookConfig(updater: (current: Record<string, unknown>) => Record<string, unknown>): Promise<boolean> {
  return writeSectionToSettings<Record<string, unknown>>(
    WORLDBOOK_CONFIG_SECTION_KEY,
    (current) => updater(isPlainRecord(current) ? { ...current } : {}),
    { source: 'character', manualSelection: [], enabledEntries: {} },
  );
}

function saveCustomConfigIfNeeded(
  getConfig: WorldbookSourceConfigReader | undefined,
  cfg?: Record<string, unknown>,
): void {
  if (!getConfig) return;
  const bridge = getUiBridge();
  if (!bridge) return;
  if (cfg) {
    void saveDecisionRecallWorldbookConfig(cfg as unknown as DecisionRecallWorldbookConfig);
  } else {
    bridge.runtime.services.host.saveSettingsDebounced();
  }
}

export function useFormFillWorldbookConfig(getConfig?: WorldbookSourceConfigReader) {
  const reader: WorldbookSourceConfigReader = getConfig ?? readDefaultWorldbookConfig;
  const source = ref<FormFillWorldbookSource>('character');
  const manualSelection = ref<string[]>([]);
  const manualBook = computed<string>(() => manualSelection.value[0] || '');

  function refreshFromSettings(): void {
    const cfg = reader();
    source.value = cfg.source === 'manual' ? 'manual' : (cfg.source === 'active' ? 'active' : 'character');
    const normalized = normalizeSelection(cfg.manualSelection);
    cfg.manualSelection = normalized;
    manualSelection.value = [...normalized];
  }

  function setSource(next: FormFillWorldbookSource): void {
    const previous = source.value;
    if (getConfig) {
      const cfg = getConfig();
      cfg.source = next;
      saveCustomConfigIfNeeded(getConfig, cfg);
    } else {
      void persistDefaultWorldbookConfig(current => ({ ...current, source: next })).then(ok => {
        if (!ok && source.value === next) {
          source.value = previous;
        }
      });
    }
    source.value = next;
  }

  function setManualSelection(names: string[]): void {
    const next = normalizeSelection(names);
    const previousSource = source.value;
    const previousSelection = manualSelection.value.slice();
    if (getConfig) {
      const cfg = getConfig();
      cfg.source = 'manual';
      cfg.manualSelection = next;
      saveCustomConfigIfNeeded(getConfig, cfg);
    } else {
      void persistDefaultWorldbookConfig(current => ({
        ...current,
        source: 'manual',
        manualSelection: next,
      })).then(ok => {
        if (!ok && manualSelection.value.join('\n') === next.join('\n')) {
          source.value = previousSource;
          manualSelection.value = previousSelection;
        }
      });
    }
    source.value = 'manual';
    manualSelection.value = [...next];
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
    const cfg = reader();
    if (cfg.source === 'manual') {
      return normalizeSelection(cfg.manualSelection);
    }
    const bridge = getUiBridge();
    if (!bridge) return [];
    const host = bridge.runtime.services.host;
    if (!host.isWorldbookAvailable()) return [];
    if (cfg.source === 'active') {
      try {
        const binding = await host.getCharacterWorldbookBinding();
        const names: string[] = [];
        if (binding.primary) names.push(binding.primary);
        if (binding.additional?.length) names.push(...binding.additional);
        return [...new Set(names.filter(Boolean))];
      } catch {
        return [];
      }
    }
    const names: string[] = [];
    try {
      const binding = await host.getCharacterWorldbookBinding();
      if (binding.primary) names.push(binding.primary);
      if (binding.additional?.length) names.push(...binding.additional);
    } catch {
      // Graceful fallback
    }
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
