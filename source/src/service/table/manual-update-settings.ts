
import { settings_ACU } from '../runtime/state-manager';

function normalizePositiveInteger_ACU(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.floor(n);
}

function normalizeNonNegativeInteger_ACU(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

export const MANUAL_UPDATE_BATCH_SIZE_DEFAULT_ACU = 3;

export function resolveManualUpdateBatchSize_ACU(): number {
  return settings_ACU.manualUpdateBatchSize == null
    ? MANUAL_UPDATE_BATCH_SIZE_DEFAULT_ACU
    : normalizePositiveInteger_ACU(settings_ACU.manualUpdateBatchSize, MANUAL_UPDATE_BATCH_SIZE_DEFAULT_ACU);
}

export function resolveManualUpdateContextDepth_ACU(): number {
  const fallback = normalizeNonNegativeInteger_ACU(settings_ACU.autoUpdateThreshold, 3);
  return settings_ACU.manualUpdateContextDepth == null
    ? fallback
    : normalizeNonNegativeInteger_ACU(settings_ACU.manualUpdateContextDepth, fallback);
}
