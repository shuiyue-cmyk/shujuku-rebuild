// presentation-v2/composables/useApiPresetStaleness.ts — API preset staleness guard
// Backed by vnext `ISettingsDomain.getSnapshot().apiPresetRevision`.
//
// Acknowledged revisions persist across reloads (master kept them in
// localStorage): the per-selector confirmed revision is written to
// localStorage (`acu-preset-stale-confirmed:<key>`) and mirrored into
// settings `uiPreferences.acknowledgedApiPresetRevisions`, so refreshing the
// page does not re-highlight already-acknowledged selectors in yellow.
// Locally bumped revisions (e.g. a default-preset-only binding change, which
// does not move the snapshot revision) persist their offset the same way.

import { computed, onBeforeUnmount, onMounted, ref, type Ref } from 'vue';
import { storeToRefs } from 'pinia';
import { getUiBridge } from '../../ui-bridge/runtime-context';
import { useDevOptionsStore } from '../stores/dev-options-store';

const CONFIRMED_PREFIX = 'acu-preset-stale-confirmed:';
const REVISION_OFFSET_KEY = 'acu-preset-revision-offset';

let localRevisionOffset = 0;
const confirmedRevisions = new Map<string, number>();
const revisionListeners = new Set<() => void>();

function readLocalStorageValue(key: string): string | null | undefined {
  try {
    const storage = (globalThis as { localStorage?: Storage }).localStorage;
    if (!storage) return undefined;
    return storage.getItem(key);
  } catch {
    return undefined;
  }
}

function writeLocalStorageValue(key: string, value: string): boolean {
  try {
    const storage = (globalThis as { localStorage?: Storage }).localStorage;
    if (!storage) return false;
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function parseStoredRevision(raw: string | null): number | null {
  if (raw === null) return null;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : null;
}

function readBaseRevision(): number {
  const bridge = getUiBridge();
  return bridge ? bridge.runtime.services.settings.getSnapshot().apiPresetRevision : 0;
}

function readCurrentRevision(): number {
  const rawOffset = readLocalStorageValue(REVISION_OFFSET_KEY);
  if (rawOffset !== undefined) {
    // Storage is authoritative when present so a reload (or a cleared
    // storage in tests) restores the persisted offset instead of leaking
    // in-memory bumps across sessions.
    localRevisionOffset = parseStoredRevision(rawOffset) ?? 0;
  }
  return readBaseRevision() + localRevisionOffset;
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
  const base = readBaseRevision();
  // Re-sync the offset first (storage-authoritative when available).
  readCurrentRevision();
  localRevisionOffset += 1;
  writeLocalStorageValue(REVISION_OFFSET_KEY, String(localRevisionOffset));
  notifyRevisionChanged();
  return base + localRevisionOffset;
}

function readConfirmedFromSettings(key: string): number | undefined {
  try {
    const bridge = getUiBridge();
    if (!bridge) return undefined;
    const sections = bridge.runtime.services.settings.getSnapshot().profile.sections;
    const prefs: unknown = sections['uiPreferences'];
    if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) return undefined;
    const ack: unknown = (prefs as Record<string, unknown>)['acknowledgedApiPresetRevisions'];
    if (!ack || typeof ack !== 'object' || Array.isArray(ack)) return undefined;
    const value = (ack as Record<string, unknown>)[key];
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? Math.trunc(value)
      : undefined;
  } catch {
    return undefined;
  }
}

function persistConfirmedToSettings(key: string, revision: number): void {
  try {
    const bridge = getUiBridge();
    if (!bridge) return;
    const settings = bridge.runtime.services.settings;
    if (typeof settings.withWrite !== 'function') return;
    const activeCode = settings.getActiveIsolationCode();
    void settings.withWrite(draft => {
      const profile = draft.profiles[activeCode];
      if (!profile) return;
      const existingPrefsRaw: unknown = profile.sections['uiPreferences'];
      const existingPrefs: Record<string, unknown> =
        existingPrefsRaw && typeof existingPrefsRaw === 'object' && !Array.isArray(existingPrefsRaw)
          ? { ...(existingPrefsRaw as Record<string, unknown>) }
          : {};
      const existingAckRaw: unknown = existingPrefs['acknowledgedApiPresetRevisions'];
      const existingAck: Record<string, unknown> =
        existingAckRaw && typeof existingAckRaw === 'object' && !Array.isArray(existingAckRaw)
          ? { ...(existingAckRaw as Record<string, unknown>) }
          : {};
      existingAck[key] = revision;
      existingPrefs['acknowledgedApiPresetRevisions'] = existingAck;
      profile.sections['uiPreferences'] = existingPrefs;
    }).catch((): undefined => undefined);
  } catch {
    // Settings persistence is best-effort; localStorage already recorded it.
  }
}

export function getConfirmedApiPresetRevision_ACU(key: string): number | null {
  const rawLocal = readLocalStorageValue(`${CONFIRMED_PREFIX}${key}`);
  if (rawLocal !== undefined) {
    // Storage available: it (or settings, when storage never held the key)
    // is authoritative over the in-memory cache.
    const fromLocal = parseStoredRevision(rawLocal);
    if (fromLocal !== null) {
      confirmedRevisions.set(key, fromLocal);
      return fromLocal;
    }
    const fromSettings = readConfirmedFromSettings(key);
    if (fromSettings !== undefined) {
      confirmedRevisions.set(key, fromSettings);
      return fromSettings;
    }
    return null;
  }
  const cached = confirmedRevisions.get(key);
  if (cached !== undefined) return cached;
  const fromSettings = readConfirmedFromSettings(key);
  if (fromSettings !== undefined) {
    confirmedRevisions.set(key, fromSettings);
    return fromSettings;
  }
  return null;
}

export function isApiPresetStale_ACU(key: string): boolean {
  const revision = readCurrentRevision();
  if (revision <= 0) return false;
  const confirmed = getConfirmedApiPresetRevision_ACU(key);
  return confirmed === null || confirmed < revision;
}

export function confirmApiPresetStaleness_ACU(key: string): void {
  const revision = readCurrentRevision();
  confirmedRevisions.set(key, revision);
  writeLocalStorageValue(`${CONFIRMED_PREFIX}${key}`, String(revision));
  persistConfirmedToSettings(key, revision);
}

export function onApiPresetRevisionChanged_ACU(listener: () => void): () => void {
  revisionListeners.add(listener);
  return () => {
    revisionListeners.delete(listener);
  };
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
