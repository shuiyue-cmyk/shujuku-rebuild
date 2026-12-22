<template>
  <label class="ub-switch" :class="{ 'is-on': modelValue, 'is-disabled': disabled, 'has-text': hasText }">
    <span v-if="hasText" class="ub-switch__text">
      <span v-if="label || $slots.default" class="ub-switch__label"><slot>{{ label }}</slot></span>
      <span v-if="description || $slots.description" class="ub-switch__description">
        <slot name="description">{{ description }}</slot>
      </span>
    </span>
    <span class="ub-switch__control">
      <input
        class="ub-switch__input"
        type="checkbox"
        role="switch"
        :checked="modelValue"
        :aria-checked="modelValue ? 'true' : 'false'"
        :disabled="disabled"
        @change="onChange"
      >
      <span class="ub-switch__track" aria-hidden="true">
        <span class="ub-switch__thumb"></span>
      </span>
    </span>
  </label>
</template>

<script setup lang="ts">
import { computed, useSlots } from 'vue';

const props = withDefaults(defineProps<{
  modelValue: boolean;
  label?: string;
  description?: string;
  disabled?: boolean;
}>(), {
  label: undefined,
  description: undefined,
  disabled: false,
});

const emit = defineEmits<{ (e: 'update:modelValue', value: boolean): void }>();

const slots = useSlots();
const hasText = computed(() => Boolean(props.label || props.description || slots.default || slots.description));

function onChange(event: Event): void {
  emit('update:modelValue', (event.target as HTMLInputElement | null)?.checked ?? false);
}
</script>

<style scoped>
.ub-switch {
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--ub-s3, 12px);
  min-width: 0;
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  font-size: var(--ub-fs-sm, 13px);
  line-height: 1.45;
  cursor: pointer;
  user-select: none;
  -webkit-tap-highlight-color: transparent;
}

.ub-switch.has-text {
  display: flex;
  width: 100%;
}

.ub-switch.is-disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.ub-switch__text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1 1 auto;
  min-width: 0;
}

.ub-switch__label {
  font-weight: 600;
  overflow-wrap: anywhere;
}

.ub-switch__description {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.ub-switch__control {
  position: relative;
  display: inline-flex;
  flex: 0 0 auto;
  width: 42px;
  height: 24px;
}

.ub-switch__input {
  position: absolute;
  inset: 0;
  z-index: 2;
  width: 100%;
  height: 100%;
  margin: 0;
  opacity: 0;
  cursor: inherit;
}

.ub-switch__track {
  position: absolute;
  inset: 0;
  z-index: 1;
  border-radius: 999px;
  background: var(--ub-switch-off, var(--ub-surface-2, var(--acu-bg-2, #2a3140)));
  pointer-events: none;
  transition: background-color 0.18s ease;
}

.ub-switch.is-on .ub-switch__track {
  background: var(--ub-accent, var(--acu-accent, #6d8cff));
}

.ub-switch__thumb {
  position: absolute;
  top: 3px;
  left: 3px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--ub-switch-thumb, #ffffff);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.32);
  transition: transform 0.18s cubic-bezier(0.3, 0.7, 0.4, 1.2);
}

.ub-switch.is-on .ub-switch__thumb {
  transform: translateX(18px);
}

.ub-switch__input:focus-visible + .ub-switch__track {
  outline: 2px solid var(--ub-accent, var(--acu-accent, #6d8cff));
  outline-offset: 2px;
}

@media (prefers-reduced-motion: reduce) {
  .ub-switch__track,
  .ub-switch__thumb { transition: none; }
}
</style>
