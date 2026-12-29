<script setup lang="ts">
withDefaults(defineProps<{
  tone?: 'info' | 'warning' | 'danger' | 'success';
  title?: string;
}>(), {
  tone: 'info',
  title: '',
});
</script>

<template>
  <div class="f-alert" :class="`f-alert--${tone}`" role="status">
    <div class="f-alert__body">
      <div v-if="title" class="f-alert__title">{{ title }}</div>
      <div class="f-alert__content"><slot /></div>
    </div>
    <div v-if="$slots.actions" class="f-alert__actions">
      <slot name="actions" />
    </div>
  </div>
</template>

<style scoped>
.f-alert {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 16px;
  border-radius: var(--acu-radius-md);
  border: 1px solid var(--acu-border);
  background: var(--acu-bg-1);
  /* 重要警告与正文等大（16px 基准） */
  font-size: var(--acu-font-base);
  line-height: 1.5;
  color: var(--acu-text-1);
}
.f-alert--info {
  border-color: color-mix(in srgb, var(--acu-accent) 35%, var(--acu-border));
  background: color-mix(in srgb, var(--acu-accent) 7%, var(--acu-bg-1));
}
.f-alert--success {
  border-color: color-mix(in srgb, var(--acu-success) 38%, var(--acu-border));
  background: color-mix(in srgb, var(--acu-success) 8%, var(--acu-bg-1));
}
.f-alert--warning {
  border-color: color-mix(in srgb, var(--acu-warning) 45%, var(--acu-border));
  background: color-mix(in srgb, var(--acu-warning) 10%, var(--acu-bg-1));
}
.f-alert--danger {
  border-color: color-mix(in srgb, var(--acu-danger) 48%, var(--acu-border));
  background: color-mix(in srgb, var(--acu-danger) 10%, var(--acu-bg-1));
}
.f-alert__body {
  flex: 1 1 240px;
  min-width: 0;
}
.f-alert__title {
  font-weight: 700;
  margin-bottom: 2px;
}
.f-alert__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
</style>
