
const REVISION_KEY = 'acu-preset-revision-global';
const CONFIRMED_PREFIX = 'acu-preset-stale-confirmed:';
const REVISION_EVENT = 'acu-preset-revision-changed';

function readRevision(): number {
  try {
    const raw = Number(localStorage.getItem(REVISION_KEY));
    return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0;
  } catch {
    return 0;
  }
}

function writeRevision(value: number): void {
  try { localStorage.setItem(REVISION_KEY, String(value)); } catch {}
}

export function bumpApiPresetRevision_ACU(reason?: string): void {
  const next = readRevision() + 1;
  writeRevision(next);
  try {
    void reason;
    window.dispatchEvent(new CustomEvent(REVISION_EVENT, { detail: next }));
  } catch {}
}

function confirmedStorageKey(key: string): string {
  return `${CONFIRMED_PREFIX}${key}`;
}

export function getConfirmedApiPresetRevision_ACU(key: string): number | null {
  try {
    const raw = localStorage.getItem(confirmedStorageKey(key));
    if (raw === null) return null;
    const num = Number(raw);
    return Number.isFinite(num) && num >= 0 ? Math.floor(num) : null;
  } catch {
    return null;
  }
}

export function confirmApiPresetStaleness_ACU(key: string): void {
  try { localStorage.setItem(confirmedStorageKey(key), String(readRevision())); } catch {}
}

export function isApiPresetStale_ACU(key: string): boolean {
  const confirmed = getConfirmedApiPresetRevision_ACU(key);
  const current = readRevision();
  if (confirmed === null) return current > 0;
  return confirmed !== current;
}

export function onApiPresetRevisionChanged_ACU(listener: () => void): () => void {
  try {
    window.addEventListener(REVISION_EVENT, listener);
    return () => window.removeEventListener(REVISION_EVENT, listener);
  } catch {
    return () => {};
  }
}
