<template>
  <Teleport defer to="#ub-portal">
    <div
      v-if="toasts.length"
      class="ub-toasts"
      data-tt-mobile-surface="backdrop"
      role="status"
      aria-label="通知"
    >
      <TransitionGroup name="ub-toast" tag="ol" class="ub-toasts__list">
        <li
          v-for="toast in toasts"
          :key="toast.id"
          class="ub-toast acu-toast"
          :class="[`ub-toast--${toast.level}`, `acu-toast--${compatKind(toast.level)}`]"
          :role="toast.level === 'error' ? 'alert' : 'status'"
        >
          <i :class="[iconFor(toast.level), 'ub-toast__icon']" aria-hidden="true"></i>
          <div class="ub-toast__content">
            <p v-if="toast.title" class="ub-toast__title">{{ toast.title }}</p>
            <p class="ub-toast__message">{{ toast.message }}</p>
          </div>
          <button
            type="button"
            class="ub-toast__close"
            aria-label="关闭通知"
            @click="emit('dismiss', toast.id)"
          >
            <i class="fa-solid fa-xmark" aria-hidden="true"></i>
          </button>
        </li>
      </TransitionGroup>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
export type UbToastLevel = 'info' | 'success' | 'warn' | 'error';

export interface UbToast {
  id: string;
  level: UbToastLevel;
  title?: string;
  message: string;
}

defineProps<{ toasts: UbToast[] }>();

const emit = defineEmits<{ (e: 'dismiss', id: string): void }>();

function compatKind(level: UbToastLevel): string {
  return level === 'warn' ? 'warning' : level;
}

function iconFor(level: UbToastLevel): string {
  if (level === 'success') return 'fa-solid fa-circle-check';
  if (level === 'warn') return 'fa-solid fa-triangle-exclamation';
  if (level === 'error') return 'fa-solid fa-circle-exclamation';
  return 'fa-solid fa-circle-info';
}
</script>

<style scoped>
.ub-toasts {
  position: fixed;
  top: calc(var(--acu-toast-top, 16px) + env(safe-area-inset-top, 0px));
  right: var(--acu-toast-edge-gap, 16px);
  z-index: 9410;
  width: min(var(--acu-toast-width, 380px), calc(100vw - 24px));
  pointer-events: none;
}

.ub-toasts__list {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: var(--acu-space-2, 8px);
  margin: 0;
  padding: 0;
  list-style: none;
}

.ub-toast {
  --ub-toast-accent: var(--acu-accent, #d97757);
  display: flex;
  align-items: flex-start;
  gap: var(--acu-space-2, 8px);
  padding: var(--acu-space-3, 12px) var(--acu-space-2, 8px) var(--acu-space-3, 12px) var(--acu-space-3, 12px);
  border: 1px solid var(--acu-border, rgba(128, 128, 128, 0.2));
  border-left: 3px solid var(--ub-toast-accent);
  border-radius: var(--acu-radius-md, 10px);
  background: var(--acu-bg-1, #1f1f23);
  color: var(--acu-text-1, #f4f4f5);
  box-shadow: var(--acu-shadow, 0 10px 28px rgba(0, 0, 0, 0.36));
  pointer-events: auto;
}

.ub-toast--success {
  --ub-toast-accent: var(--acu-success, #2f8a57);
}

.ub-toast--warn {
  --ub-toast-accent: var(--acu-warning, #b26b12);
}

.ub-toast--error {
  --ub-toast-accent: var(--acu-danger, #dc2626);
}

.ub-toast__icon {
  flex: 0 0 auto;
  margin-top: 2px;
  color: var(--ub-toast-accent);
  font-size: 14px;
  line-height: 1.4;
}

.ub-toast__content {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.ub-toast__title {
  margin: 0;
  color: var(--acu-text-1, #f4f4f5);
  font-size: var(--acu-font-size-caption, 13px);
  font-weight: 700;
  line-height: 1.4;
}

.ub-toast__message {
  margin: 0;
  color: var(--acu-text-2, #a1a1aa);
  font-size: var(--acu-font-size-caption, 13px);
  line-height: var(--acu-line-height-body, 1.5);
  overflow-wrap: anywhere;
  white-space: pre-line;
}

.ub-toast__close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: var(--acu-radius-sm, 8px);
  background: transparent;
  color: var(--acu-text-3, #71717a);
  font-size: 12px;
  cursor: pointer;
  transition: background 0.14s ease, color 0.14s ease;
}

.ub-toast__close:hover {
  background: var(--acu-hover-overlay, rgba(128, 128, 128, 0.14));
  color: var(--acu-text-1, #f4f4f5);
}

.ub-toast__close:focus-visible {
  outline: 2px solid var(--acu-accent, #d97757);
  outline-offset: 1px;
}

.ub-toast-enter-active,
.ub-toast-leave-active {
  transition: opacity 0.18s ease, transform 0.18s ease;
}

.ub-toast-enter-from,
.ub-toast-leave-to {
  opacity: 0;
  transform: translateX(12px) scale(0.98);
}

@media (max-width: 760px) {
  .ub-toasts {
    top: calc(var(--acu-toast-top-compact, 10px) + env(safe-area-inset-top, 0px));
    left: var(--acu-toast-edge-gap-compact, 10px);
    right: var(--acu-toast-edge-gap-compact, 10px);
    width: auto;
  }
}
</style>
