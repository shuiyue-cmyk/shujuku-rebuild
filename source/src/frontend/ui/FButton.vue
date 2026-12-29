<script setup lang="ts">
withDefaults(defineProps<{
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost';
  type?: 'button' | 'submit' | 'reset';
  disabled?: boolean;
  block?: boolean;
  loading?: boolean;
}>(), {
  variant: 'secondary',
  type: 'button',
  disabled: false,
  block: false,
  loading: false,
});
</script>

<template>
  <button
    :type="type"
    class="f-btn"
    :class="[`f-btn--${variant}`, { 'f-btn--block': block }]"
    :disabled="disabled || loading"
    :aria-busy="loading ? 'true' : undefined"
  >
    <span v-if="loading" class="f-btn__spinner" aria-hidden="true" />
    <slot />
  </button>
</template>

<style scoped>
.f-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 44px;
  padding: 0 18px;
  border-radius: var(--acu-radius-md);
  border: 1px solid var(--acu-border);
  font-family: var(--acu-font-ui);
  font-size: var(--acu-font-base);
  font-weight: 600;
  line-height: 1.2;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.14s ease, border-color 0.14s ease, opacity 0.14s ease;
  -webkit-tap-highlight-color: transparent;
}
.f-btn--block {
  width: 100%;
}
.f-btn--primary {
  background: var(--acu-accent);
  border-color: var(--acu-accent);
  color: var(--acu-on-accent);
}
.f-btn--primary:hover:not(:disabled) {
  background: var(--acu-accent-2);
  border-color: var(--acu-accent-2);
}
.f-btn--secondary {
  background: var(--acu-bg-1);
  border-color: var(--acu-border-2);
  color: var(--acu-text-1);
}
.f-btn--secondary:hover:not(:disabled) {
  background: var(--acu-hover-overlay);
}
.f-btn--danger {
  background: var(--acu-danger);
  border-color: var(--acu-danger);
  color: #ffffff;
}
.f-btn--ghost {
  background: transparent;
  border-color: transparent;
  color: var(--acu-text-2);
}
.f-btn--ghost:hover:not(:disabled) {
  background: var(--acu-hover-overlay);
  color: var(--acu-text-1);
}
.f-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.f-btn__spinner {
  width: 14px;
  height: 14px;
  border: 2px solid currentColor;
  border-right-color: transparent;
  border-radius: 999px;
  animation: f-spin 0.7s linear infinite;
}
@keyframes f-spin {
  to { transform: rotate(360deg); }
}
</style>
