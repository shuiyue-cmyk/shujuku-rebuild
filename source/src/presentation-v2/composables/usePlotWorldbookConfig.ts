/**
 * usePlotWorldbookConfig — 剧情推进世界书配置（D23.1）
 *
 * Backed by `src/` (`services.settings` + `services.host`).
 * Zero legacy imports.
 */
import { computed, ref } from 'vue';
import {
  getUiBridge,
  readSectionFromSettings,
  writeSectionToSettings,
} from '../../ui-bridge/runtime-context';

export type PlotWorldbookSource = 'character' | 'manual';

interface PlotWorldbookConfigShape {
  source: PlotWorldbookSource;
  manualSelection: string[];
  enabledEntries?: Record<string, unknown>;
}

const PLOT_SETTINGS_SECTION_KEY = 'plotSettings';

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

function readPlotWorldbookConfig(): PlotWorldbookConfigShape {
  const plot = readSectionFromSettings<unknown>(PLOT_SETTINGS_SECTION_KEY, null);
  const rawCfg = isPlainRecord(plot) && isPlainRecord(plot.plotWorldbookConfig)
    ? plot.plotWorldbookConfig
    : null;
  const source: PlotWorldbookSource = rawCfg?.source === 'manual' ? 'manual' : 'character';
  const manualSelection = normalizeSelection(rawCfg?.manualSelection);
  const enabledEntries = isPlainRecord(rawCfg?.enabledEntries) ? { ...rawCfg.enabledEntries } : {};
  return { source, manualSelection, enabledEntries };
}

function persistPlotWorldbookConfig(
  updater: (current: PlotWorldbookConfigShape) => PlotWorldbookConfigShape,
): void {
  void writeSectionToSettings<Record<string, unknown>>(
    PLOT_SETTINGS_SECTION_KEY,
    (currentPlot) => {
      const plot = isPlainRecord(currentPlot) ? { ...currentPlot } : {};
      const rawCfg = isPlainRecord(plot.plotWorldbookConfig) ? plot.plotWorldbookConfig : {};
      const current: PlotWorldbookConfigShape = {
        source: rawCfg.source === 'manual' ? 'manual' : 'character',
        manualSelection: normalizeSelection(rawCfg.manualSelection),
        enabledEntries: isPlainRecord(rawCfg.enabledEntries) ? { ...rawCfg.enabledEntries } : {},
      };
      plot.plotWorldbookConfig = updater(current);
      return plot;
    },
    {},
  );
}

export function usePlotWorldbookConfig() {
  const source = ref<PlotWorldbookSource>('character');
  const manualSelection = ref<string[]>([]);
  const manualBook = computed<string>(() => manualSelection.value[0] || '');

  function refreshFromSettings(): void {
    const cfg = readPlotWorldbookConfig();
    source.value = cfg.source;
    manualSelection.value = [...cfg.manualSelection];
  }

  function setSource(next: PlotWorldbookSource): void {
    source.value = next;
    persistPlotWorldbookConfig(current => ({ ...current, source: next }));
  }

  function setManualSelection(names: string[]): void {
    const next = normalizeSelection(names);
    source.value = 'manual';
    manualSelection.value = [...next];
    persistPlotWorldbookConfig(current => ({
      ...current,
      source: 'manual',
      manualSelection: next,
    }));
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
    const cfg = readPlotWorldbookConfig();
    if (cfg.source === 'manual') {
      return normalizeSelection(cfg.manualSelection);
    }
    const bridge = getUiBridge();
    if (!bridge) return [];
    const host = bridge.runtime.services.host;
    if (!host.isWorldbookAvailable()) return [];
    try {
      const binding = await host.getCharacterWorldbookBinding();
      const ordered: string[] = [];
      if (binding.primary) ordered.push(binding.primary);
      for (const extra of binding.additional) {
        const trimmed = extra.trim();
        if (trimmed && !ordered.includes(trimmed)) ordered.push(trimmed);
      }
      return ordered;
    } catch {
      return [];
    }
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
