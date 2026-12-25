// presentation-v2/composables/useApiPresetStaleness.ts — API preset staleness guard
// Backed by vnext `ISettingsDomain.getSnapshot().apiPresetRevision`.

import { computed, onBeforeUnmount, onMounted, ref, type Ref } from 'vue';
import { storeToRefs } from 'pinia';
import { getUiBridge } from '../../ui-bridge/runtime-context';
import { useDevOptionsStore } from '../stores/dev-options-store';

let localRevisionOffset = 0;
const confirmedRevisions = new Map<string, number>();
const revisionListeners = new Set<() => void>();

function readCurrentRevision(): number {
  const bridge = getUiBridge();
  const baseRevision = bridge ? bridge.runtime.services.settings.getSnapshot().apiPresetRevision : 0;
  return baseRevision + localRevisionOffset;
}

function notifyRevisionChanged(): void {
  for (const listener of [...revisionListeners]) {
    try {
      listener();
    } catch {
      // Isolate listener errors.
    }
  }
}

export function bumpApiPresetRevision_ACU(): number {
  localRevisionOffset += 1;
  notifyRevisionChanged();
  return readCurrentRevision();
}

export function isApiPresetStale_ACU(key: string): boolean {
  const revision = readCurrentRevision();
  if (revision <= 0) return false;
  const confirmed = confirmedRevisions.get(key);
  return confirmed === undefined || confirmed < revision;
}

export function confirmApiPresetStaleness_ACU(key: string): void {
  confirmedRevisions.set(key, readCurrentRevision());
}

export function useApiPresetStaleness(key: string) {
  let apiReconfirm: Ref<boolean>;
  try {
    apiReconfirm = storeToRefs(useDevOptionsStore()).apiReconfirm;
  } catch {
    apiReconfirm = ref(true);
  }
  const rawStale = ref(isApiPresetStale_ACU(key));
  const isStale = computed(() => apiReconfirm.value !== false && rawStale.value);
  let unsubscribeLocal: (() => void) | null = null;
  let unsubscribeSettings: (() => void) | null = null;
  let lastSeenSettingsRevision = getUiBridge()?.runtime.services.settings.getSnapshot().apiPresetRevision ?? 0;

  const recompute = () => {
    rawStale.value = isApiPresetStale_ACU(key);
  };

  onMounted(() => {
    recompute();
    revisionListeners.add(recompute);
    unsubscribeLocal = () => {
      revisionListeners.delete(recompute);
    };
    const bridge = getUiBridge();
    if (bridge) {
      unsubscribeSettings = bridge.runtime.services.settings.subscribe(snapshot => {
        if (snapshot.apiPresetRevision !== lastSeenSettingsRevision) {
          lastSeenSettingsRevision = snapshot.apiPresetRevision;
          recompute();
        }
      });
    }
  });

  onBeforeUnmount(() => {
    unsubscribeLocal?.();
    unsubscribeLocal = null;
    unsubscribeSettings?.();
    unsubscribeSettings = null;
  });

  const markConfirmed = () => {
    confirmApiPresetStaleness_ACU(key);
    recompute();
  };

  return { isStale, markConfirmed };
}
