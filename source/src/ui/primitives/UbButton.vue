<template>
  <button
    :type="type"
    class="ub-btn"
    :class="[`ub-btn--${variant}`, `ub-btn--${size}`, { 'ub-btn--block': block, 'is-loading': loading }]"
    :disabled="disabled || loading"
    :aria-busy="loading ? 'true' : undefined"
    @click="onClick"
  >
    <span v-if="loading" class="ub-btn__spinner" aria-hidden="true"></span>
    <span v-if="$slots.default" class="ub-btn__label"><slot /></span>
  </button>
</template>

<script setup lang="ts">
withDefaults(defineProps<{
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger' | 'outline';
  size?: 'sm' | 'md' | 'lg';
  loading?: boolean;
  disabled?: boolean;
  block?: boolean;
  type?: 'button' | 'submit';
}>(), {
  variant: 'secondary',
  size: 'md',
  loading: false,
  disabled: false,
  block: false,
  type: 'button',
});

const emit = defineEmits<{ (e: 'click', event: MouseEvent): void }>();

function onClick(event: MouseEvent): void {
  emit('click', event);
}
</script>

<style scoped>
.ub-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--ub-s2, 8px);
  flex-shrink: 0;
  min-width: 0;
  height: var(--ub-control-h, 36px);
  padding: 0 var(--ub-s4, 16px);
  border: 1px solid transparent;
  border-radius: var(--ub-radius, var(--ub-r-control, var(--acu-radius-sm, 9px)));
  background: transparent;
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  font: inherit;
  font-size: var(--ub-fs-sm, 13px);
  font-weight: 600;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
  transition: background-color 0.14s ease, border-color 0.14s ease, color 0.14s ease, box-shadow 0.14s ease, transform 0.08s ease;
}

.ub-btn:focus-visible {
  outline: 2px solid var(--ub-accent, var(--acu-accent, #6d8cff));
  outline-offset: 2px;
}

.ub-btn:active:not(:disabled) {
  transform: scale(0.98);
}

.ub-btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}

.ub-btn.is-loading:disabled {
  opacity: 0.72;
  cursor: progress;
}

.ub-btn--sm {
  height: var(--ub-control-h-sm, 28px);
  padding: 0 var(--ub-s3, 12px);
  gap: 6px;
  font-size: var(--ub-fs-xs, 12px);
}

.ub-btn--lg {
  height: 44px;
  padding: 0 var(--ub-s5, 20px);
  font-size: var(--ub-fs-md, 14px);
}

.ub-btn--block {
  display: flex;
  flex-shrink: 1;
  width: 100%;
}

.ub-btn--primary {
  border-color: transparent;
  background: var(--ub-accent, var(--acu-accent, #6d8cff));
  color: var(--ub-on-accent, var(--acu-on-accent, #ffffff));
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.18);
}

.ub-btn--primary:hover:not(:disabled) {
  filter: brightness(1.07);
}

.ub-btn--secondary {
  border-color: var(--ub-border, var(--acu-border-2, #2c3342));
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
}

.ub-btn--secondary:hover:not(:disabled) {
  background: var(--ub-hover-strong, color-mix(in srgb, var(--ub-text, #e8ebf2) 8%, var(--ub-surface-2, #1e232d)));
}

.ub-btn--ghost {
  border-color: transparent;
  background: transparent;
  color: var(--ub-text-muted, var(--acu-text-2, #b8c0cf));
}

.ub-btn--ghost:hover:not(:disabled) {
  background: var(--ub-hover, var(--acu-hover-overlay, rgba(255, 255, 255, 0.07)));
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
}

.ub-btn--danger {
  border-color: transparent;
  background: var(--ub-danger, var(--acu-danger, #f05a65));
  color: var(--ub-on-accent, var(--acu-on-accent, #ffffff));
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.18);
}

.ub-btn--danger:hover:not(:disabled) {
  filter: brightness(1.07);
}

.ub-btn--outline {
  border-color: var(--ub-border, var(--acu-border-2, #2c3342));
  background: transparent;
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
}

.ub-btn--outline:hover:not(:disabled) {
  border-color: var(--ub-accent, var(--acu-accent, #6d8cff));
  background: var(--ub-accent-soft, color-mix(in srgb, var(--ub-accent, #6d8cff) 10%, transparent));
  color: var(--ub-accent, var(--acu-accent, #6d8cff));
}

.ub-btn__spinner {
  flex: 0 0 auto;
  width: 1em;
  height: 1em;
  border: 2px solid currentColor;
  border-right-color: transparent;
  border-radius: 50%;
  animation: ub-btn-spin 0.7s linear infinite;
}

.ub-btn__label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

@keyframes ub-btn-spin {
  to { transform: rotate(360deg); }
}

@media (prefers-reduced-motion: reduce) {
  .ub-btn { transition: none; }
  .ub-btn__spinner { animation-duration: 1.6s; }
}
</style>
