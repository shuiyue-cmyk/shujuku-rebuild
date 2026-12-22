<template>
  <nav class="ub-nav" :class="{ 'is-collapsed': collapsed }" :aria-label="SHELL_COPY.navLabel">
    <div class="ub-nav__brand">
      <span class="ub-nav__mark" aria-hidden="true">{{ BRAND_COPY.badge }}</span>
      <div v-if="!collapsed" class="ub-nav__brand-text">
        <strong class="ub-nav__brand-name">{{ BRAND_COPY.name }}</strong>
        <span class="ub-nav__brand-sub">{{ BRAND_COPY.productSubtitle }}</span>
      </div>
    </div>

    <div class="ub-nav__scroll">
      <section v-for="group in groups" :key="group.id" class="ub-nav__group" :aria-label="group.title">
        <h4 v-if="!collapsed" class="ub-nav__group-title">{{ group.title }}</h4>
        <ul class="ub-nav__list" :aria-label="SHELL_COPY.navGroupsLabel">
          <li v-for="page in group.pages" :key="page.id">
            <button
              type="button"
              class="ub-nav__item"
              :class="{ 'is-active': page.id === activePageId }"
              :data-page-id="page.id"
              :title="collapsed ? `${page.title} · ${page.subtitle}` : page.subtitle"
              :aria-current="page.id === activePageId ? 'page' : undefined"
              @click="emit('navigate', page.id)"
            >
              <i :class="[page.icon, 'ub-nav__icon']" aria-hidden="true"></i>
              <span v-if="!collapsed" class="ub-nav__label">{{ page.title }}</span>
            </button>
          </li>
        </ul>
      </section>
    </div>
  </nav>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import {
  BRAND_COPY,
  NAV_GROUPS,
  PAGE_LIST,
  SHELL_COPY,
  type CopyPageGroup,
  type CopyPageId,
  type CopyPageMeta,
} from '../copy';

const props = withDefaults(defineProps<{
  activePageId: string;
  collapsed?: boolean;
}>(), {
  collapsed: false,
});

const emit = defineEmits<{ (e: 'navigate', id: CopyPageId): void }>();

interface NavGroup {
  id: CopyPageGroup;
  title: string;
  pages: CopyPageMeta[];
}

const groups = computed<NavGroup[]>(() => {
  const result: NavGroup[] = [];
  for (const group of NAV_GROUPS) {
    const pages = PAGE_LIST.filter(page => page.group === group.id);
    if (pages.length > 0) result.push({ id: group.id, title: group.title, pages });
  }
  return result;
});
</script>

<style scoped>
.ub-nav {
  display: flex;
  flex-direction: column;
  flex: 0 0 220px;
  width: 220px;
  min-height: 0;
  border-right: 1px solid var(--acu-border, rgba(128, 128, 128, 0.18));
  background: var(--acu-sidebar-bg, var(--acu-bg-0, #121519));
  color: var(--acu-text-1, #eef1f4);
  transition: width 0.18s ease, flex-basis 0.18s ease;
}

.ub-nav.is-collapsed {
  flex-basis: 64px;
  width: 64px;
}

.ub-nav__brand {
  display: flex;
  align-items: center;
  gap: var(--acu-space-2, 10px);
  flex-shrink: 0;
  min-height: 56px;
  padding: var(--acu-space-3, 12px) var(--acu-space-4, 16px);
  border-bottom: 1px solid var(--acu-border, rgba(128, 128, 128, 0.18));
}

.is-collapsed .ub-nav__brand {
  justify-content: center;
  padding-left: 8px;
  padding-right: 8px;
}

.ub-nav__mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 32px;
  height: 32px;
  border-radius: var(--acu-radius-md, 10px);
  background: var(--acu-accent, #7fd6ca);
  color: var(--acu-on-accent, #15181c);
  font-size: 12px;
  font-weight: 800;
  letter-spacing: 0.02em;
}

.ub-nav__brand-text {
  display: flex;
  flex-direction: column;
  min-width: 0;
  line-height: 1.25;
}

.ub-nav__brand-name {
  overflow: hidden;
  font-size: var(--acu-font-size-body, 14px);
  font-weight: 700;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ub-nav__brand-sub {
  overflow: hidden;
  color: var(--acu-text-3, #8a949f);
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ub-nav__scroll {
  display: flex;
  flex-direction: column;
  gap: var(--acu-space-4, 16px);
  flex: 1 1 auto;
  min-height: 0;
  padding: var(--acu-space-4, 14px) var(--acu-space-2, 8px);
  overflow-y: auto;
  overscroll-behavior: contain;
}

.ub-nav__group {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex-shrink: 0;
}

.ub-nav__group-title {
  margin: 0;
  padding: 0 var(--acu-space-3, 10px) 4px;
  color: var(--acu-text-3, #8a949f);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.ub-nav__list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.ub-nav__item {
  display: flex;
  align-items: center;
  gap: var(--acu-space-3, 10px);
  width: 100%;
  min-height: 36px;
  padding: 0 var(--acu-space-3, 10px);
  border: 0;
  border-radius: var(--acu-radius-sm, 8px);
  background: transparent;
  color: var(--acu-text-2, #bac2cb);
  font: inherit;
  font-size: var(--acu-font-size-caption, 13px);
  font-weight: 500;
  text-align: left;
  cursor: pointer;
  transition: background 0.14s ease, color 0.14s ease;
}

.ub-nav__item:hover {
  background: var(--acu-hover-overlay, rgba(128, 128, 128, 0.12));
  color: var(--acu-text-1, #eef1f4);
}

.ub-nav__item.is-active {
  background: color-mix(in srgb, var(--acu-accent, #7fd6ca) 16%, transparent);
  color: var(--acu-accent, #7fd6ca);
  font-weight: 700;
}

.ub-nav__item:focus-visible {
  outline: 2px solid var(--acu-accent, #7fd6ca);
  outline-offset: -2px;
}

.is-collapsed .ub-nav__item {
  justify-content: center;
  padding: 0;
}

.ub-nav__icon {
  flex: 0 0 auto;
  width: 16px;
  font-size: 13px;
  text-align: center;
}

.ub-nav__label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (max-width: 760px) {
  .ub-nav {
    flex-basis: 60px;
    width: 60px;
  }
}
</style>
