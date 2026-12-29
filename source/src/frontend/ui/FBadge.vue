<script setup lang="ts">
withDefaults(defineProps<{
  tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger';
}>(), {
  tone: 'neutral',
});
</script>

<template>
  <span class="f-badge" :class="`f-badge--${tone}`"><slot /></span>
</template>

<style scoped>
.f-badge {
  display: inline-flex;
  align-items: center;
  min-height: 26px;
  padding: 2px 10px;
  border-radius: 999px;
  font-size: var(--acu-font-secondary);
  font-weight: 600;
  line-height: 1.2;
  white-space: nowrap;
}
.f-badge--neutral {
  background: var(--acu-bg-2);
  color: var(--acu-text-2);
}
.f-badge--accent {
  background: var(--acu-accent-glow);
  color: var(--acu-accent);
}
.f-badge--success {
  background: color-mix(in srgb, var(--acu-success) 14%, transparent);
  color: var(--acu-success);
}
.f-badge--warning {
  background: color-mix(in srgb, var(--acu-warning) 16%, transparent);
  color: var(--acu-warning);
}
.f-badge--danger {
  background: color-mix(in srgb, var(--acu-danger) 15%, transparent);
  color: var(--acu-danger);
}
</style>
