<template>
  <div class="ub-field" :class="{ 'is-disabled': disabled, 'is-readonly': readonly }">
    <label v-if="label" class="ub-field__label" :for="inputId">{{ label }}</label>

    <textarea
      v-if="type === 'textarea'"
      :id="inputId"
      class="ub-field__control ub-field__control--textarea"
      :value="displayValue"
      :placeholder="placeholder"
      :rows="rows"
      :disabled="disabled"
      :readonly="readonly"
      :aria-describedby="hint ? hintId : undefined"
      @input="onInput"
    ></textarea>

    <input
      v-else
      :id="inputId"
      class="ub-field__control"
      :class="{ 'ub-field__control--number': type === 'number' }"
      :type="nativeType"
      :value="displayValue"
      :placeholder="placeholder"
      :disabled="disabled"
      :readonly="readonly"
      :min="min"
      :max="max"
      :step="step"
      :inputmode="type === 'number' ? 'decimal' : undefined"
      :aria-describedby="hint ? hintId : undefined"
      @input="onInput"
      @wheel="onWheel"
    >

    <span v-if="hint" :id="hintId" class="ub-field__hint">{{ hint }}</span>
  </div>
</template>

<script setup lang="ts">
import { computed, useId } from 'vue';

const props = withDefaults(defineProps<{
  modelValue: string | number;
  label?: string;
  hint?: string;
  placeholder?: string;
  type?: 'text' | 'password' | 'number' | 'textarea' | 'search';
  rows?: number;
  disabled?: boolean;
  readonly?: boolean;
  min?: number;
  max?: number;
  step?: number;
}>(), {
  label: undefined,
  hint: undefined,
  placeholder: undefined,
  type: 'text',
  rows: 4,
  disabled: false,
  readonly: false,
  min: undefined,
  max: undefined,
  step: undefined,
});

const emit = defineEmits<{ (e: 'update:modelValue', value: string | number): void }>();

const uid = useId();
const inputId = `ub-input-${uid}`;
const hintId = `ub-input-hint-${uid}`;

const displayValue = computed(() => (props.modelValue == null ? '' : String(props.modelValue)));
const nativeType = computed(() => (props.type === 'textarea' ? 'text' : props.type));

/** 数字框保留空串 / 单个负号等中间态，交给业务层校验；非法值同样原样回传。 */
function parseValue(raw: string): string | number {
  if (props.type !== 'number') return raw;
  if (raw === '' || raw === '-') return raw;
  const value = Number(raw);
  return Number.isNaN(value) ? raw : value;
}

function onInput(event: Event): void {
  const target = event.target as HTMLInputElement | HTMLTextAreaElement | null;
  emit('update:modelValue', parseValue(target?.value ?? ''));
}

/** 聚焦的数字框上滚动滚轮会误改数值：直接失焦，让滚轮继续滚动页面。 */
function onWheel(event: WheelEvent): void {
  if (props.type !== 'number') return;
  const input = event.currentTarget as HTMLInputElement | null;
  if (!input || input.ownerDocument.activeElement !== input) return;
  event.preventDefault();
  input.blur();
}
</script>

<style scoped>
.ub-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  width: 100%;
}

.ub-field__label {
  color: var(--ub-text-muted, var(--acu-text-2, #b8c0cf));
  font-size: var(--ub-fs-xs, 12px);
  font-weight: 600;
  line-height: 1.4;
}

.ub-field__control {
  width: 100%;
  min-width: 0;
  height: var(--ub-control-h, 36px);
  padding: 0 var(--ub-s3, 12px);
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, var(--ub-r-control, var(--acu-radius-sm, 9px)));
  background: var(--ub-input-bg, var(--acu-bg-0, #0f1218));
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  font: inherit;
  font-size: var(--ub-fs-sm, 13px);
  line-height: 1.5;
  outline: none;
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}

.ub-field__control::placeholder {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  opacity: 1;
}

.ub-field__control:focus {
  border-color: var(--ub-accent, var(--acu-accent, #6d8cff));
  box-shadow: 0 0 0 3px rgba(109, 140, 255, 0.18);
  box-shadow: 0 0 0 3px var(--ub-accent-soft, color-mix(in srgb, var(--ub-accent, var(--acu-accent, #6d8cff)) 16%, transparent));
}

.ub-field__control--number {
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.ub-field__control--textarea {
  height: auto;
  min-height: calc(var(--ub-control-h, 36px) * 2.2);
  padding: var(--ub-s2, 8px) var(--ub-s3, 12px);
  line-height: 1.6;
  resize: vertical;
}

.ub-field__hint {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.ub-field.is-disabled .ub-field__label,
.ub-field.is-disabled .ub-field__hint {
  opacity: 0.6;
}

.ub-field.is-disabled .ub-field__control {
  opacity: 0.55;
  cursor: not-allowed;
}

.ub-field.is-readonly .ub-field__control {
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
  cursor: default;
}

@media (prefers-reduced-motion: reduce) {
  .ub-field__control { transition: none; }
}
</style>
