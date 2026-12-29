<script setup lang="ts">
import { useFrontendToastStore } from '../state/toast-store';

const toast = useFrontendToastStore();

function onAction(id: string, dismissOnClick: boolean | undefined, fn: () => void | Promise<void>): void {
  void fn();
  if (dismissOnClick !== false) toast.dismiss(id);
}
</script>

<template>
  <div v-if="toast.items.length" class="f-toasts" role="region" aria-label="状态通知">
    <div v-for="item in toast.items" :key="item.id" class="f-toast" :class="`f-toast--${item.kind}`">
      <div class="f-toast__text">{{ item.text }}</div>
      <div class="f-toast__actions">
        <button
          v-if="item.action"
          type="button"
          class="f-toast__btn"
          :class="{ 'is-danger': item.action.variant === 'danger' }"
          @click="onAction(item.id, item.action.dismissOnClick, item.action.onClick)"
        >
          {{ item.action.label }}
        </button>
        <button
          v-if="item.dismissible"
          type="button"
          class="f-toast__close"
          aria-label="关闭通知"
          @click="toast.dismiss(item.id)"
        >
          ×
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.f-toasts {
  position: fixed;
  right: 16px;
  bottom: 76px;
  z-index: 80;
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: min(440px, calc(100vw - 32px));
}
.f-toast {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 14px;
  border-radius: var(--acu-radius-md);
  border: 1px solid var(--acu-border-2);
  background: var(--acu-bg-1);
  color: var(--acu-text-1);
  box-shadow: var(--acu-shadow);
  font-size: var(--acu-font-base);
}
.f-toast--success { border-left: 4px solid var(--acu-success); }
.f-toast--warning { border-left: 4px solid var(--acu-warning); }
.f-toast--error { border-left: 4px solid var(--acu-danger); }
.f-toast--info { border-left: 4px solid var(--acu-accent); }
.f-toast__text {
  flex: 1 1 auto;
  white-space: pre-wrap;
  line-height: 1.45;
}
.f-toast__actions {
  display: flex;
  align-items: center;
  gap: 6px;
}
.f-toast__btn,
.f-toast__close {
  min-width: 44px;
  min-height: 44px;
  padding: 0 10px;
  border: 1px solid var(--acu-border);
  border-radius: var(--acu-radius-sm);
  background: var(--acu-bg-2);
  color: var(--acu-text-1);
  font-size: var(--acu-font-secondary);
  font-weight: 600;
  cursor: pointer;
}
.f-toast__btn.is-danger {
  background: var(--acu-danger);
  border-color: var(--acu-danger);
  color: #ffffff;
}
</style>
