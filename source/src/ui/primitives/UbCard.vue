<template>
  <section class="ub-card" :class="{ 'is-collapsed': isCollapsed }">
    <header v-if="hasHeader" class="ub-card__header">
      <div class="ub-card__titles">
        <button
          v-if="collapsible"
          type="button"
          class="ub-card__toggle"
          :aria-expanded="isCollapsed ? 'false' : 'true'"
          :aria-controls="bodyId"
          @click="toggle"
        >
          <svg class="ub-card__chevron" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
            <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          <span v-if="title" class="ub-card__title">{{ title }}</span>
        </button>
        <h3 v-else-if="title" class="ub-card__title">{{ title }}</h3>
        <p v-if="subtitle" class="ub-card__subtitle">{{ subtitle }}</p>
      </div>
      <div v-if="$slots['header-actions']" class="ub-card__actions">
        <slot name="header-actions" />
      </div>
    </header>

    <div
      v-show="!isCollapsed"
      :id="bodyId"
      class="ub-card__body"
      :class="{ 'is-padded': padded, 'has-header': hasHeader }"
    >
      <slot />
    </div>

    <footer v-if="$slots.footer && !isCollapsed" class="ub-card__footer">
      <slot name="footer" />
    </footer>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, useId, useSlots } from 'vue';

const props = withDefaults(defineProps<{
  title?: string;
  subtitle?: string;
  padded?: boolean;
  collapsible?: boolean;
  defaultCollapsed?: boolean;
}>(), {
  title: undefined,
  subtitle: undefined,
  padded: true,
  collapsible: false,
  defaultCollapsed: false,
});

const slots = useSlots();
const bodyId = `ub-card-body-${useId()}`;
const isCollapsed = ref(props.collapsible && props.defaultCollapsed);

const hasHeader = computed(() => Boolean(
  props.title || props.subtitle || props.collapsible || slots['header-actions'],
));

function toggle(): void {
  if (!props.collapsible) return;
  isCollapsed.value = !isCollapsed.value;
}
</script>

<style scoped>
.ub-card {
  min-width: 0;
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, var(--ub-r-card, var(--acu-radius-lg, 12px)));
  background: var(--ub-surface, var(--acu-bg-1, #161a22));
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  box-shadow: var(--ub-shadow, var(--acu-shadow, 0 1px 2px rgba(0, 0, 0, 0.24)));
  overflow: hidden;
}

.ub-card__header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--ub-s3, 12px);
  padding: var(--ub-s4, 16px) var(--ub-s4, 16px) var(--ub-s3, 12px);
}

.ub-card.is-collapsed .ub-card__header {
  padding-bottom: var(--ub-s4, 16px);
}

.ub-card__titles {
  flex: 1 1 auto;
  min-width: 0;
}

.ub-card__title {
  margin: 0;
  color: inherit;
  font-size: var(--ub-fs-md, 14px);
  font-weight: 700;
  line-height: 1.4;
  letter-spacing: -0.01em;
}

.ub-card__subtitle {
  margin: 4px 0 0;
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.55;
}

.ub-card__toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.ub-card__toggle:focus-visible {
  outline: 2px solid var(--ub-accent, var(--acu-accent, #6d8cff));
  outline-offset: 2px;
}

.ub-card__toggle .ub-card__title {
  min-width: 0;
  overflow-wrap: anywhere;
}

.ub-card__chevron {
  flex: 0 0 auto;
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  transition: transform 0.16s ease;
}

.ub-card.is-collapsed .ub-card__chevron {
  transform: rotate(-90deg);
}

.ub-card__actions {
  display: flex;
  align-items: center;
  gap: var(--ub-s2, 8px);
  flex: 0 0 auto;
}

.ub-card__body {
  min-width: 0;
}

.ub-card__body.is-padded {
  padding: var(--ub-s4, 16px);
}

.ub-card__body.is-padded.has-header {
  padding-top: 0;
}

.ub-card__footer {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--ub-s2, 8px);
  padding: var(--ub-s3, 12px) var(--ub-s4, 16px);
  border-top: 1px solid var(--ub-border, var(--acu-border, #232a37));
}

@media (prefers-reduced-motion: reduce) {
  .ub-card__chevron { transition: none; }
}
</style>
