<template>
  <div class="ub-select-field" :class="{ 'is-disabled': disabled }">
    <label v-if="label" class="ub-select-field__label" :for="selectId">{{ label }}</label>

    <span class="ub-select-field__control">
      <select
        :id="selectId"
        class="ub-select-field__native"
        :class="{ 'is-placeholder': !hasSelection }"
        :value="hasSelection ? String(modelValue) : PLACEHOLDER_VALUE"
        :disabled="disabled"
        :aria-describedby="hint ? hintId : undefined"
        @change="onChange"
      >
        <option v-if="!hasSelection" :value="PLACEHOLDER_VALUE" disabled>{{ placeholder }}</option>
        <option
          v-for="(option, index) in options"
          :key="`${index}:${String(option.value)}`"
          :value="String(option.value)"
          :disabled="option.disabled"
        >{{ option.label }}</option>
      </select>
      <svg class="ub-select-field__chevron" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </span>

    <span v-if="hint" :id="hintId" class="ub-select-field__hint">{{ hint }}</span>
  </div>
</template>

<script setup lang="ts">
import { computed, useId } from 'vue';

const PLACEHOLDER_VALUE = '__ub_select_placeholder__';

const props = withDefaults(defineProps<{
  modelValue: string | number;
  options: Array<{ label: string; value: string | number; disabled?: boolean }>;
  label?: string;
  hint?: string;
  placeholder?: string;
  disabled?: boolean;
}>(), {
  label: undefined,
  hint: undefined,
  placeholder: '请选择',
  disabled: false,
});

const emit = defineEmits<{ (e: 'update:modelValue', value: string | number): void }>();

const uid = useId();
const selectId = `ub-select-${uid}`;
const hintId = `ub-select-hint-${uid}`;

const hasSelection = computed(() =>
  props.options.some(option => String(option.value) === String(props.modelValue)),
);

function onChange(event: Event): void {
  const raw = (event.target as HTMLSelectElement | null)?.value ?? '';
  if (raw === PLACEHOLDER_VALUE) return;
  const match = props.options.find(option => String(option.value) === raw);
  if (match) emit('update:modelValue', match.value);
}
</script>

<style scoped>
.ub-select-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  width: 100%;
}

.ub-select-field__label {
  color: var(--ub-text-muted, var(--acu-text-2, #b8c0cf));
  font-size: var(--ub-fs-xs, 12px);
  font-weight: 600;
  line-height: 1.4;
}

.ub-select-field__control {
  position: relative;
  display: flex;
  align-items: center;
  min-width: 0;
  width: 100%;
}

.ub-select-field__native {
  appearance: none;
  -webkit-appearance: none;
  width: 100%;
  min-width: 0;
  height: var(--ub-control-h, 36px);
  padding: 0 calc(var(--ub-s3, 12px) * 2 + 14px) 0 var(--ub-s3, 12px);
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, var(--ub-r-control, var(--acu-radius-sm, 9px)));
  background: var(--ub-input-bg, var(--acu-bg-0, #0f1218));
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  font: inherit;
  font-size: var(--ub-fs-sm, 13px);
  line-height: 1.5;
  text-overflow: ellipsis;
  cursor: pointer;
  outline: none;
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}

.ub-select-field__native.is-placeholder {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
}

.ub-select-field__native:focus-visible {
  border-color: var(--ub-accent, var(--acu-accent, #6d8cff));
  box-shadow: 0 0 0 3px rgba(109, 140, 255, 0.18);
  box-shadow: 0 0 0 3px var(--ub-accent-soft, color-mix(in srgb, var(--ub-accent, var(--acu-accent, #6d8cff)) 16%, transparent));
}

.ub-select-field__native option,
.ub-select-field__native optgroup {
  background: var(--ub-surface, var(--acu-bg-1, #161a22));
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
}

.ub-select-field__chevron {
  position: absolute;
  right: var(--ub-s3, 12px);
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  pointer-events: none;
}

.ub-select-field__hint {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.ub-select-field.is-disabled .ub-select-field__label,
.ub-select-field.is-disabled .ub-select-field__hint {
  opacity: 0.6;
}

.ub-select-field.is-disabled .ub-select-field__native {
  opacity: 0.55;
  cursor: not-allowed;
}

@media (prefers-reduced-motion: reduce) {
  .ub-select-field__native { transition: none; }
}
</style>
