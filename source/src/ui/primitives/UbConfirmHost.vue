<template>
  <UbModal :open="dialog !== null" :title="dialog?.title" size="sm" :close-on-backdrop="false" @close="finish(false)">
    <p v-if="dialog" class="ub-confirm__message">{{ dialog.message }}</p>
    <template #footer>
      <button type="button" class="ub-confirm__btn ub-confirm__btn--cancel" @click="finish(false)">
        {{ dialog?.cancelText || '取消' }}
      </button>
      <button
        type="button"
        class="ub-confirm__btn"
        :class="dialog?.danger ? 'ub-confirm__btn--danger' : 'ub-confirm__btn--primary'"
        @click="finish(true)"
      >
        {{ dialog?.confirmText || '确认' }}
      </button>
    </template>
  </UbModal>
</template>

<script setup lang="ts">
import { watch } from 'vue';
import UbModal from './UbModal.vue';

export interface UbConfirmDialog {
  id: string;
  title: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
}

const props = defineProps<{ dialog: UbConfirmDialog | null }>();

const emit = defineEmits<{ (e: 'resolve', accepted: boolean): void }>();

let settled = false;

watch(() => props.dialog?.id, () => {
  settled = false;
});

function finish(accepted: boolean): void {
  if (!props.dialog || settled) return;
  settled = true;
  emit('resolve', accepted);
}
</script>

<style scoped>
.ub-confirm__message {
  margin: 0;
  color: var(--acu-text-2, #a1a1aa);
  font-size: var(--acu-font-size-body, 14px);
  line-height: var(--acu-line-height-readable, 1.65);
  overflow-wrap: anywhere;
  white-space: pre-line;
}

.ub-confirm__btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: var(--acu-button-height-md, 34px);
  padding: 0 var(--acu-control-padding-x-md, 14px);
  border: 1px solid transparent;
  border-radius: var(--acu-radius-sm, 8px);
  font: inherit;
  font-size: var(--acu-font-size-caption, 13px);
  font-weight: 600;
  cursor: pointer;
  transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease, opacity 0.14s ease;
}

.ub-confirm__btn:focus-visible {
  outline: 2px solid var(--acu-accent, #d97757);
  outline-offset: 2px;
}

.ub-confirm__btn--cancel {
  border-color: var(--acu-border-2, rgba(128, 128, 128, 0.35));
  background: transparent;
  color: var(--acu-text-1, #f4f4f5);
}

.ub-confirm__btn--cancel:hover {
  background: var(--acu-hover-overlay, rgba(128, 128, 128, 0.14));
}

.ub-confirm__btn--primary {
  background: var(--acu-accent, #d97757);
  color: var(--acu-on-accent, #ffffff);
}

.ub-confirm__btn--primary:hover {
  background: var(--acu-accent-2, #cc5a36);
}

.ub-confirm__btn--danger {
  background: var(--acu-danger, #dc2626);
  color: var(--acu-on-accent, #ffffff);
}

.ub-confirm__btn--danger:hover {
  opacity: 0.9;
}
</style>
