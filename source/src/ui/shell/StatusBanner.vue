<template>
  <div v-if="visible" class="ub-status" role="status" aria-live="polite" data-ub-status-banner>
    <div v-if="updateMessage" class="ub-status__item ub-status__item--progress">
      <span class="ub-status__spinner" aria-hidden="true"></span>
      <span class="ub-status__text">{{ updateMessage }}</span>
      <span v-if="progressPercent !== null" class="ub-status__bar" aria-hidden="true">
        <span class="ub-status__bar-fill" :style="{ width: `${progressPercent}%` }"></span>
      </span>
      <span v-if="progressPercent !== null" class="ub-status__percent">{{ progressPercent }}%</span>
    </div>

    <div v-if="flightEnabled" class="ub-status__item ub-status__item--flight" data-ub-status-flight>
      <i class="fa-solid fa-plane-up" aria-hidden="true"></i>
      <span class="ub-status__text">{{ FLIGHT_MODE_COPY.label }} · {{ FLIGHT_MODE_COPY.description }}</span>
    </div>

    <div v-if="saveError" class="ub-status__item ub-status__item--error" data-ub-status-error>
      <i class="fa-solid fa-triangle-exclamation" aria-hidden="true"></i>
      <span class="ub-status__text">{{ saveError }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { FLIGHT_MODE_COPY, SHELL_COPY } from '../copy';
import { useAppStore, usePlotStore, useSettingsStore, useTableStore } from '../stores';

const appStore = useAppStore();
const tableStore = useTableStore();
const plotStore = usePlotStore();
const settingsStore = useSettingsStore();

const updateMessage = computed<string>(() => {
  if (tableStore.isUpdating) {
    return tableStore.updateProgress.message || SHELL_COPY.updaterRunningBanner;
  }
  if (appStore.isBusy) {
    return appStore.busyLabel || SHELL_COPY.updaterRunningBanner;
  }
  return '';
});

const progressPercent = computed<number | null>(() => {
  const raw = tableStore.isUpdating ? tableStore.updateProgress.progress : appStore.busyProgress;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  return Math.max(0, Math.min(100, Math.round(raw * 100)));
});

const flightEnabled = computed<boolean>(() => plotStore.flightMode.enabled === true);

const saveError = computed<string>(() => {
  const result = settingsStore.lastResult;
  if (result && result.ok === false) {
    return result.message || SHELL_COPY.saveErrorBanner;
  }
  return '';
});

const visible = computed<boolean>(() => Boolean(updateMessage.value || flightEnabled.value || saveError.value));
</script>

<style scoped>
.ub-status {
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
  gap: 4px;
  padding: 6px var(--acu-space-4, 16px);
  border-bottom: 1px solid var(--acu-border, rgba(128, 128, 128, 0.18));
  background: var(--acu-bg-2, #272c32);
  color: var(--acu-text-2, #bac2cb);
  font-size: 12px;
}

.ub-status__item {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 22px;
  min-width: 0;
}

.ub-status__text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ub-status__item--progress {
  color: var(--acu-accent, #7fd6ca);
}

.ub-status__item--flight {
  color: var(--acu-warning, #c9a35e);
}

.ub-status__item--error {
  color: var(--acu-danger, #d07a74);
}

.ub-status__spinner {
  flex: 0 0 auto;
  width: 11px;
  height: 11px;
  border: 2px solid currentColor;
  border-right-color: transparent;
  border-radius: 50%;
  animation: ub-status-spin 0.75s linear infinite;
}

.ub-status__bar {
  flex: 1 1 auto;
  min-width: 60px;
  height: 5px;
  max-width: 220px;
  border-radius: 999px;
  background: color-mix(in srgb, currentColor 18%, transparent);
  overflow: hidden;
}

.ub-status__bar-fill {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: currentColor;
  transition: width 0.2s ease;
}

.ub-status__percent {
  flex: 0 0 auto;
  font-variant-numeric: tabular-nums;
}

@keyframes ub-status-spin {
  to { transform: rotate(360deg); }
}

@media (prefers-reduced-motion: reduce) {
  .ub-status__spinner { animation-duration: 1.8s; }
}
</style>
