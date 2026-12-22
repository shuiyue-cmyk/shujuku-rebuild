<template>
  <div class="ub-empty" role="status">
    <span class="ub-empty__icon" aria-hidden="true">
      <i :class="icon"></i>
    </span>
    <h4 class="ub-empty__title">{{ title }}</h4>
    <p v-if="description" class="ub-empty__desc">{{ description }}</p>
    <div v-if="$slots.action" class="ub-empty__actions">
      <slot name="action" />
    </div>
  </div>
</template>

<script setup lang="ts">
withDefaults(defineProps<{
  title: string;
  description?: string;
  icon?: string;
}>(), {
  description: undefined,
  icon: 'fa-solid fa-inbox',
});
</script>

<style scoped>
.ub-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--acu-space-2, 8px);
  padding: var(--acu-space-6, 24px) var(--acu-space-4, 16px);
  border: 1px dashed var(--acu-border, rgba(128, 128, 128, 0.25));
  border-radius: var(--acu-radius-lg, 16px);
  background: var(--acu-bg-2, #26262a);
  color: var(--acu-text-2, #a1a1aa);
  text-align: center;
}

.ub-empty__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  border-radius: 999px;
  background: var(--acu-hover-overlay, rgba(128, 128, 128, 0.12));
  color: var(--acu-text-3, #71717a);
  font-size: 16px;
}

.ub-empty__title {
  margin: 0;
  color: var(--acu-text-1, #f4f4f5);
  font-size: var(--acu-font-size-body-lg, 15px);
  font-weight: 700;
}

.ub-empty__desc {
  max-width: 44ch;
  margin: 0;
  color: var(--acu-text-2, #a1a1aa);
  font-size: var(--acu-font-size-caption, 13px);
  line-height: var(--acu-line-height-body, 1.5);
  overflow-wrap: anywhere;
}

.ub-empty__actions {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--acu-space-2, 8px);
  flex-wrap: wrap;
  margin-top: var(--acu-space-2, 8px);
}
</style>
