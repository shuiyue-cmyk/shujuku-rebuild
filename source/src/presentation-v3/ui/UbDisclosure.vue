<template>
  <div :id="id" class="ub-disc" :class="{ 'is-open': expanded, 'ub-disc--flat': flat, 'ub-disc--flush': flush }">
    <button
      type="button"
      class="ub-disc__head"
      :aria-expanded="expanded ? 'true' : 'false'"
      :aria-controls="bodyId"
      @click="emit('toggle')"
    >
      <i class="fa-solid fa-chevron-right ub-disc__chevron" aria-hidden="true"></i>
      <span class="ub-disc__label">{{ label }}</span>
      <span v-if="meta" class="ub-disc__meta">{{ meta }}</span>
      <UbBadge v-if="badge" :variant="badgeVariant">{{ badge }}</UbBadge>
    </button>
    <div v-if="expanded" :id="bodyId" class="ub-disc__body" :class="{ 'ub-disc__body--rows': flush }" :style="maxHeight ? { maxHeight, overflowY: 'auto' } : undefined">
      <slot />
    </div>
  </div>
</template>

<script setup lang="ts">
import UbBadge, { type UbBadgeVariant } from './UbBadge.vue';

withDefaults(defineProps<{
  id?: string;
  label: string;
  meta?: string;
  badge?: string;
  badgeVariant?: UbBadgeVariant;
  expanded: boolean;
  bodyId?: string;
  maxHeight?: string;
  flat?: boolean;
  /** 嵌在 UbSection 卡片内作为分组折叠行：顶部分隔线 + 内部直接承接 UbRow。 */
  flush?: boolean;
}>(), {
  id: undefined,
  meta: undefined,
  badge: undefined,
  badgeVariant: 'neutral',
  bodyId: undefined,
  maxHeight: undefined,
  flat: false,
  flush: false,
});

const emit = defineEmits<{ (e: 'toggle'): void }>();
</script>

<style scoped>
.ub-disc {
  min-width: 0;
  border: 1px solid var(--ub-line-soft);
  border-radius: var(--ub-r-control);
  background: var(--ub-panel);
  scroll-margin-top: var(--ub-s5);
}

.ub-disc--flat {
  border: 0;
  border-radius: 0;
  background: transparent;
}

.ub-disc--flush {
  border: 0;
  border-top: 1px solid var(--ub-line-soft);
  border-radius: 0;
  background: transparent;
}

.ub-disc--flush:first-child {
  border-top: 0;
}

.ub-disc__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ub-s2);
  width: 100%;
  min-height: var(--ub-control-h);
  padding: var(--ub-s2) var(--ub-s3);
  border: 0;
  background: transparent;
  color: var(--ub-text);
  font: inherit;
  font-size: var(--ub-fs-md);
  font-weight: 600;
  text-align: left;
  cursor: pointer;
}

.ub-disc--flush > .ub-disc__head {
  padding: var(--ub-s3) var(--ub-s4);
  background: var(--ub-sunken);
  color: var(--ub-text-2);
}

.ub-disc--flush > .ub-disc__head:hover {
  color: var(--ub-text);
}

.ub-disc__head:hover {
  background: var(--ub-hover);
}

.ub-disc__head:focus-visible {
  outline: 2px solid var(--ub-accent);
  outline-offset: -2px;
}

.ub-disc__chevron {
  flex: 0 0 auto;
  color: var(--ub-text-3);
  font-size: 0.78em;
  transition: transform 0.16s ease;
}

.is-open > .ub-disc__head .ub-disc__chevron {
  transform: rotate(90deg);
}

.ub-disc__label {
  flex: 1 1 auto;
  min-width: 0;
}

.ub-disc__meta {
  flex: 0 1 auto;
  color: var(--ub-text-3);
  font-size: var(--ub-fs-xs);
  font-weight: 500;
  line-height: 1.4;
}

.ub-disc__body {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2);
  padding: var(--ub-s1) var(--ub-s3) var(--ub-s3);
}

.ub-disc__body--rows {
  gap: 0;
  padding: 0;
  background: color-mix(in srgb, var(--ub-sunken) 45%, transparent);
}
</style>
