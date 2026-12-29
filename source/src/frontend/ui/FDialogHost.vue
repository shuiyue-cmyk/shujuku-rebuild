<script setup lang="ts">
import { useFrontendDialogStore } from '../state/dialog-store';
import FAlert from './FAlert.vue';
import FButton from './FButton.vue';

const dialog = useFrontendDialogStore();
</script>

<template>
  <div v-if="dialog.current" class="f-dialog-backdrop" @click.self="dialog.cancel()">
    <div class="f-dialog" role="alertdialog" aria-modal="true" :aria-label="dialog.current.title">
      <h2 class="f-dialog__title">{{ dialog.current.title }}</h2>
      <p class="f-dialog__msg">{{ dialog.current.message }}</p>
      <FAlert v-if="dialog.current.scopeSummary" tone="info" title="影响范围">
        {{ dialog.current.scopeSummary }}
      </FAlert>
      <FAlert v-if="dialog.current.dangerNote" tone="danger" title="风险提示">
        {{ dialog.current.dangerNote }}
      </FAlert>
      <div class="f-dialog__actions">
        <FButton variant="secondary" @click="dialog.cancel()">{{ dialog.current.cancelLabel || '取消' }}</FButton>
        <FButton :variant="dialog.current.confirmVariant === 'danger' ? 'danger' : 'primary'" @click="dialog.accept()">
          {{ dialog.current.confirmLabel || '确认' }}
        </FButton>
      </div>
    </div>
  </div>
</template>

<style scoped>
.f-dialog-backdrop {
  position: fixed;
  inset: 0;
  z-index: 90;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: rgba(15, 23, 42, 0.48);
}
.f-dialog {
  width: min(540px, 100%);
  max-height: 90vh;
  overflow-y: auto;
  padding: 20px;
  border-radius: var(--acu-radius-lg);
  border: 1px solid var(--acu-border);
  background: var(--acu-bg-1);
  color: var(--acu-text-1);
  box-shadow: var(--acu-shadow);
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.f-dialog__title {
  margin: 0;
  font-size: calc(var(--acu-font-base) * 1.18);
  font-weight: 700;
}
.f-dialog__msg {
  margin: 0;
  font-size: var(--acu-font-base);
  line-height: 1.55;
  white-space: pre-wrap;
}
.f-dialog__actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 10px;
}
</style>
