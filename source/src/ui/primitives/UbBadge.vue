<template>
  <span class="ub-badge" :class="[`ub-badge--${tone}`, `ub-badge--${size}`]"><slot /></span>
</template>

<script setup lang="ts">
withDefaults(defineProps<{
  tone?: 'neutral' | 'accent' | 'success' | 'warn' | 'danger';
  size?: 'sm' | 'md';
}>(), {
  tone: 'neutral',
  size: 'md',
});
</script>

<style scoped>
.ub-badge {
  display: inline-flex;
  align-items: center;
  gap: 0.3em;
  flex: 0 0 auto;
  max-width: 100%;
  padding: 0.18em 0.65em;
  border-radius: 999px;
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
  color: var(--ub-text-muted, var(--acu-text-2, #b8c0cf));
  font-size: var(--ub-fs-xs, 12px);
  font-weight: 700;
  line-height: 1.5;
  letter-spacing: 0.01em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.ub-badge--sm {
  padding: 0.1em 0.55em;
  font-size: var(--ub-fs-2xs, 11px);
}

.ub-badge--accent {
  background: var(--ub-accent-soft, color-mix(in srgb, var(--ub-accent, var(--acu-accent, #6d8cff)) 14%, transparent));
  color: var(--ub-accent, var(--acu-accent, #6d8cff));
}

.ub-badge--success {
  background: var(--ub-success-soft, color-mix(in srgb, var(--ub-success, var(--acu-success, #35c27e)) 15%, transparent));
  color: var(--ub-success, var(--acu-success, #35c27e));
}

.ub-badge--warn {
  background: var(--ub-warn-soft, color-mix(in srgb, var(--ub-warn, var(--acu-warning, #e6a23c)) 16%, transparent));
  color: var(--ub-warn, var(--acu-warning, #e6a23c));
}

.ub-badge--danger {
  background: var(--ub-danger-soft, color-mix(in srgb, var(--ub-danger, var(--acu-danger, #f05a65)) 14%, transparent));
  color: var(--ub-danger, var(--acu-danger, #f05a65));
}
</style>
