<script setup lang="ts">
const props = withDefaults(defineProps<{
  modelValue: boolean;
  label: string;
  description?: string;
  disabled?: boolean;
}>(), {
  description: '',
  disabled: false,
});

const emit = defineEmits<{
  'update:modelValue': [value: boolean];
}>();

function toggle(): void {
  if (props.disabled) return;
  emit('update:modelValue', !props.modelValue);
}
</script>

<template>
  <button
    type="button"
    role="switch"
    class="f-switch"
    :aria-checked="modelValue ? 'true' : 'false'"
    :aria-label="label"
    :disabled="disabled"
    @click="toggle"
  >
    <span class="f-switch__text">
      <span class="f-switch__label">{{ label }}</span>
      <span v-if="description" class="f-switch__desc">{{ description }}</span>
    </span>
    <span class="f-switch__track" :class="{ 'is-on': modelValue }" aria-hidden="true">
      <span class="f-switch__thumb" />
    </span>
  </button>
</template>

<style scoped>
.f-switch {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  width: 100%;
  min-height: 48px;
  padding: 10px 14px;
  border: 1px solid var(--acu-border);
  border-radius: var(--acu-radius-md);
  background: var(--acu-bg-1);
  color: var(--acu-text-1);
  text-align: left;
  cursor: pointer;
  font-family: var(--acu-font-ui);
}
.f-switch:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.f-switch__text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.f-switch__label {
  font-size: var(--acu-font-base);
  font-weight: 600;
}
.f-switch__desc {
  font-size: var(--acu-font-secondary);
  color: var(--acu-text-2);
}
.f-switch__track {
  position: relative;
  flex: 0 0 48px;
  width: 48px;
  height: 28px;
  border-radius: 999px;
  background: var(--acu-border-2);
  transition: background-color 0.16s ease;
}
.f-switch__track.is-on {
  background: var(--acu-accent);
}
.f-switch__thumb {
  position: absolute;
  top: 3px;
  left: 3px;
  width: 22px;
  height: 22px;
  border-radius: 999px;
  background: #ffffff;
  transition: transform 0.16s ease;
}
.f-switch__track.is-on .f-switch__thumb {
  transform: translateX(20px);
}
</style>
