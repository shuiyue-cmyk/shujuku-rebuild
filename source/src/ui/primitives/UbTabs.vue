<template>
  <div class="ub-tabs" :class="[`ub-tabs--${variant}`]" role="tablist" :aria-label="ariaLabel">
    <button
      v-for="item in visibleItems"
      :key="item.id"
      type="button"
      role="tab"
      class="ub-tabs__item"
      :class="{ 'is-active': item.id === modelValue }"
      :aria-selected="item.id === modelValue ? 'true' : 'false'"
      :disabled="item.disabled"
      @click="select(item)"
    >
      <i v-if="item.icon" :class="[item.icon, 'ub-tabs__icon']" aria-hidden="true"></i>
      <span class="ub-tabs__label">{{ item.label }}</span>
      <span v-if="hasBadge(item.badge)" class="ub-tabs__badge">{{ item.badge }}</span>
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';

export interface UbTabItem {
  id: string;
  label: string;
  badge?: string | number;
  icon?: string;
  disabled?: boolean;
  hidden?: boolean;
}

const props = withDefaults(defineProps<{
  modelValue: string;
  items: UbTabItem[];
  variant?: 'tabs' | 'segmented';
  ariaLabel?: string;
}>(), {
  variant: 'tabs',
  ariaLabel: undefined,
});

const emit = defineEmits<{ (e: 'update:modelValue', value: string): void }>();

const visibleItems = computed(() => props.items.filter((item) => !item.hidden));

function hasBadge(badge: string | number | undefined): boolean {
  return badge !== undefined && badge !== null && badge !== '';
}

function select(item: UbTabItem): void {
  if (item.disabled || item.id === props.modelValue) return;
  emit('update:modelValue', item.id);
}
</script>

<style scoped>
.ub-tabs {
  display: flex;
  align-items: stretch;
  flex-shrink: 0;
  gap: var(--acu-space-1, 4px);
  max-width: 100%;
  overflow-x: auto;
  scrollbar-width: none;
}

.ub-tabs::-webkit-scrollbar {
  display: none;
}

.ub-tabs__item {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--acu-space-1, 4px);
  flex-shrink: 0;
  min-height: var(--acu-control-height-md, 34px);
  padding: 0 var(--acu-space-3, 12px);
  border: 0;
  border-radius: var(--acu-radius-sm, 8px);
  background: transparent;
  color: var(--acu-text-2, #a1a1aa);
  font: inherit;
  font-size: var(--acu-font-size-caption, 13px);
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  transition: background 0.14s ease, color 0.14s ease, box-shadow 0.14s ease;
}

.ub-tabs__icon {
  font-size: 0.9em;
}

.ub-tabs__badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--acu-hover-overlay, rgba(128, 128, 128, 0.14));
  color: var(--acu-text-2, #a1a1aa);
  font-size: var(--acu-font-size-micro, 11px);
  font-weight: 700;
  line-height: 1;
}

/* Underline tabs */
.ub-tabs--tabs {
  border-bottom: 1px solid var(--acu-border, rgba(128, 128, 128, 0.2));
  border-radius: 0;
  gap: 2px;
}

.ub-tabs--tabs .ub-tabs__item {
  border-radius: 0;
  margin-bottom: -1px;
  border-bottom: 2px solid transparent;
}

.ub-tabs--tabs .ub-tabs__item:hover:not(:disabled):not(.is-active) {
  color: var(--acu-text-1, #f4f4f5);
  background: var(--acu-hover-overlay, rgba(128, 128, 128, 0.08));
}

.ub-tabs--tabs .ub-tabs__item.is-active {
  color: var(--acu-accent, #d97757);
  border-bottom-color: var(--acu-accent, #d97757);
}

.ub-tabs--tabs .ub-tabs__item.is-active .ub-tabs__badge {
  background: var(--acu-accent-glow, rgba(217, 119, 87, 0.2));
  color: var(--acu-accent, #d97757);
}

/* Segmented control */
.ub-tabs--segmented {
  display: inline-flex;
  gap: 2px;
  padding: 3px;
  border-radius: calc(var(--acu-radius-md, 10px) + 3px);
  background: var(--acu-bg-2, #1c1c1f);
}

.ub-tabs--segmented .ub-tabs__item {
  border-radius: var(--acu-radius-md, 10px);
  min-height: calc(var(--acu-control-height-md, 34px) - 6px);
}

.ub-tabs--segmented .ub-tabs__item:hover:not(:disabled):not(.is-active) {
  color: var(--acu-text-1, #f4f4f5);
}

.ub-tabs--segmented .ub-tabs__item.is-active {
  background: var(--acu-bg-1, #26262a);
  color: var(--acu-text-1, #f4f4f5);
  box-shadow: var(--acu-shadow, 0 1px 3px rgba(0, 0, 0, 0.25));
}

.ub-tabs__item:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.ub-tabs__item:focus-visible {
  outline: 2px solid var(--acu-accent, #d97757);
  outline-offset: 1px;
}
</style>
