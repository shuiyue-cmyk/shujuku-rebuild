<script setup lang="ts">
export interface SegmentedOption {
  value: string;
  label: string;
}

defineProps<{
  modelValue: string;
  options: readonly SegmentedOption[];
  ariaLabel?: string;
}>();

const emit = defineEmits<{
  'update:modelValue': [value: string];
}>();
</script>

<template>
  <div class="f-seg" role="radiogroup" :aria-label="ariaLabel">
    <button
      v-for="opt in options"
      :key="opt.value"
      type="button"
      role="radio"
      class="f-seg__btn"
      :class="{ 'is-active': modelValue === opt.value }"
      :aria-checked="modelValue === opt.value ? 'true' : 'false'"
      @click="emit('update:modelValue', opt.value)"
    >
      {{ opt.label }}
    </button>
  </div>
</template>

<style scoped>
.f-seg {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 4px;
  border-radius: var(--acu-radius-md);
  background: var(--acu-bg-2);
  border: 1px solid var(--acu-border);
}
.f-seg__btn {
  min-height: 44px;
  padding: 0 14px;
  border: 0;
  border-radius: var(--acu-radius-sm);
  background: transparent;
  color: var(--acu-text-2);
  font-family: var(--acu-font-ui);
  font-size: var(--acu-font-base);
  font-weight: 600;
  cursor: pointer;
}
.f-seg__btn.is-active {
  background: var(--acu-bg-1);
  color: var(--acu-text-1);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
}
</style>
