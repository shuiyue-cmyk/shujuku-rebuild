<template>
  <header class="ub-header">
    <div class="ub-header__titles">
      <span class="ub-header__icon-wrap" aria-hidden="true">
        <i :class="[icon || 'fa-solid fa-database', 'ub-header__icon']"></i>
      </span>
      <div class="ub-header__text">
        <h2 class="ub-header__title">{{ title }}</h2>
        <p v-if="subtitle" class="ub-header__subtitle">{{ subtitle }}</p>
      </div>
    </div>

    <div class="ub-header__actions">
      <UbButton
        variant="ghost"
        size="sm"
        :aria-label="SHELL_COPY.railCollapse"
        :title="railCollapsed ? SHELL_COPY.railExpand : SHELL_COPY.railCollapse"
        data-ub-header-rail
        @click="emit('toggle-rail')"
      >
        <i :class="railCollapsed ? 'fa-solid fa-angles-right' : 'fa-solid fa-angles-left'" aria-hidden="true"></i>
      </UbButton>

      <UbButton
        variant="outline"
        size="sm"
        :title="VISUALIZER_COPY.title"
        data-ub-header-visualizer
        @click="emit('open-visualizer')"
      >
        <i class="fa-solid fa-table-columns" aria-hidden="true"></i>
        <span>{{ VISUALIZER_COPY.title }}</span>
      </UbButton>

      <UbButton
        variant="ghost"
        size="sm"
        :title="layoutMode === 'drawer' ? '切换到弹窗模式' : '切换到抽屉模式'"
        data-ub-header-layout
        @click="emit('toggle-layout')"
      >
        <i :class="layoutMode === 'drawer' ? 'fa-solid fa-window-maximize' : 'fa-solid fa-panel-right'" aria-hidden="true"></i>
        <span>{{ layoutMode === 'drawer' ? '弹窗' : '抽屉' }}</span>
      </UbButton>

      <UbButton
        variant="ghost"
        size="sm"
        :aria-label="SHELL_COPY.close"
        :title="SHELL_COPY.closeTitle"
        data-ub-header-close
        @click="emit('close')"
      >
        <i class="fa-solid fa-xmark" aria-hidden="true"></i>
      </UbButton>
    </div>
  </header>
</template>

<script setup lang="ts">
import { UbButton } from '../primitives';
import { SHELL_COPY, VISUALIZER_COPY } from '../copy';

withDefaults(defineProps<{
  title: string;
  subtitle?: string;
  icon?: string;
  layoutMode?: 'drawer' | 'modal';
  railCollapsed?: boolean;
}>(), {
  subtitle: '',
  icon: 'fa-solid fa-database',
  layoutMode: 'drawer',
  railCollapsed: false,
});

const emit = defineEmits<{
  (e: 'open-visualizer'): void;
  (e: 'toggle-layout'): void;
  (e: 'toggle-rail'): void;
  (e: 'close'): void;
}>();
</script>

<style scoped>
.ub-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--acu-space-3, 12px);
  flex-shrink: 0;
  min-height: 58px;
  padding: var(--acu-space-3, 12px) var(--acu-space-4, 16px);
  border-bottom: 1px solid var(--acu-border, rgba(128, 128, 128, 0.18));
  background: var(--acu-bg-1, #1e2227);
  color: var(--acu-text-1, #eef1f4);
}

.ub-header__titles {
  display: flex;
  align-items: center;
  gap: var(--acu-space-3, 12px);
  min-width: 0;
}

.ub-header__icon-wrap {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 34px;
  height: 34px;
  border-radius: var(--acu-radius-md, 10px);
  background: color-mix(in srgb, var(--acu-accent, #7fd6ca) 15%, transparent);
  color: var(--acu-accent, #7fd6ca);
  font-size: 14px;
}

.ub-header__text {
  display: flex;
  flex-direction: column;
  min-width: 0;
  line-height: 1.3;
}

.ub-header__title {
  margin: 0;
  overflow: hidden;
  font-size: var(--acu-font-size-panel-title, 16px);
  font-weight: 700;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ub-header__subtitle {
  margin: 0;
  overflow: hidden;
  color: var(--acu-text-3, #8a949f);
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ub-header__actions {
  display: flex;
  align-items: center;
  gap: var(--acu-space-2, 6px);
  flex-shrink: 0;
}

@media (max-width: 760px) {
  .ub-header {
    padding: var(--acu-space-2, 8px) var(--acu-space-3, 10px);
  }

  .ub-header__subtitle {
    display: none;
  }

  .ub-header__actions :deep(.ub-btn--outline span) {
    display: none;
  }

  .ub-header__actions :deep(.ub-btn) {
    padding: 0 8px;
  }
}
</style>
