/**
 * Converts vnext table/settings commit notifications into a reactive Vue refresh tick.
 *
 * UI-14: a settings write must not blindly trigger a visualizer external
 * refresh — saving e.g. a table API preset while the visualizer holds an
 * unsaved draft would otherwise raise a spurious "external data changed"
 * banner whose reload discards the draft. The external refresh is now
 * reserved for table updates and for template/catalog-relevant settings
 * changes (`activeTemplatePresetName`, `customTemplates`,
 * `chatTemplateOverrides`, `templatePresets`, `activeIsolationCode`);
 * other settings writes still emit the reactive tick so pages watching it
 * (dashboard / form-fill / template section) repaint, but they no longer
 * pretend the visualizer's underlying data changed.
 */
import { onBeforeUnmount, ref, type Ref } from 'vue';
import type { SettingsSnapshot } from '../../domain/contracts';
import { getUiBridge } from '../../ui-bridge/runtime-context';
import { requestVisualizerExternalRefresh_ACU } from '../surfaces/visualizer/open-visualizer-surface';

const templateRuntimeChangeTick = ref(0);

export function useTemplateRuntimeChangeTick(): Ref<number> {
  return templateRuntimeChangeTick;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Stable fingerprint of the template/catalog-relevant slice of a settings
 * snapshot. Compared across successive emissions so only real changes to
 * those fields count as external visualizer data changes.
 */
function templateSettingsFingerprint(snapshot: unknown): string {
  const root = isPlainRecord(snapshot) ? snapshot : {};
  const profile = isPlainRecord(root['profile']) ? root['profile'] : {};
  const sections = isPlainRecord(profile['sections']) ? profile['sections'] : {};
  const globalMeta = isPlainRecord(root['globalMeta']) ? root['globalMeta'] : {};
  return JSON.stringify({
    activeIsolationCode: root['activeIsolationCode'] ?? globalMeta['activeIsolationCode'] ?? '',
    activeTemplatePresetName:
      profile['activeTemplatePresetName'] ?? sections['activeTemplatePresetName'] ?? root['activeTemplatePresetName'] ?? '',
    customTemplates: root['customTemplates'] ?? sections['customTemplates'] ?? null,
    templatePresets: root['templatePresets'] ?? sections['templatePresets'] ?? null,
    chatTemplateOverrides: sections['chatTemplateOverrides'] ?? root['chatTemplateOverrides'] ?? null,
  });
}

export function useTemplateRuntimeChangeListener(): void {
  let disposed = false;
  let refreshQueued = false;
  let externalRefreshQueued = false;

  const scheduleTick = (externalRefresh: boolean): void => {
    if (disposed) return;
    if (externalRefresh) externalRefreshQueued = true;
    if (refreshQueued) return;
    refreshQueued = true;
    queueMicrotask(() => {
      refreshQueued = false;
      const shouldRefreshExternal = externalRefreshQueued;
      externalRefreshQueued = false;
      if (disposed) return;
      templateRuntimeChangeTick.value += 1;
      if (shouldRefreshExternal) {
        void requestVisualizerExternalRefresh_ACU();
      }
    });
  };

  const bridge = getUiBridge();
  const settings = bridge ? bridge.runtime.services.settings : null;
  // Table updates are real catalog changes: always refresh the visualizer.
  const scheduleTableTick = (): void => scheduleTick(true);
  const unsubTable = bridge ? bridge.runtime.services.table.onTableUpdated(scheduleTableTick) : null;

  // Seed the fingerprint from the current snapshot so the first irrelevant
  // write after mount is not mistaken for a template change.
  let lastTemplateFingerprint: string | null = null;
  if (settings) {
    try {
      const snapshot = settings.getSnapshot();
      if (snapshot) lastTemplateFingerprint = templateSettingsFingerprint(snapshot);
    } catch {
      lastTemplateFingerprint = null;
    }
  }

  const handleSettingsChange = (snapshot: SettingsSnapshot): void => {
    let nextSnapshot: SettingsSnapshot | null = snapshot ?? null;
    if (!nextSnapshot && settings) {
      try {
        nextSnapshot = settings.getSnapshot();
      } catch {
        nextSnapshot = null;
      }
    }
    if (!nextSnapshot) {
      // No usable snapshot: repaint listeners but do not claim the
      // visualizer's data changed.
      scheduleTick(false);
      return;
    }
    const fingerprint = templateSettingsFingerprint(nextSnapshot);
    // A null baseline (snapshot unreadable at mount) means this emission
    // is the first observable state: seed it without an external refresh.
    const templateChanged = lastTemplateFingerprint !== null && fingerprint !== lastTemplateFingerprint;
    lastTemplateFingerprint = fingerprint;
    scheduleTick(templateChanged);
  };

  const unsubSettings = settings ? settings.subscribe(handleSettingsChange) : null;

  onBeforeUnmount(() => {
    disposed = true;
    unsubTable?.();
    unsubSettings?.();
  });
}
