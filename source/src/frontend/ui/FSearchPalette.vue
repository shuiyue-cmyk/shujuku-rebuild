<script setup lang="ts">
import { computed, ref } from 'vue';
import { searchLegacyRoutes, type LegacyRouteMapping } from '../runtime/legacy-routes';
import { useFrontendUiStore } from '../state/ui-store';

const ui = useFrontendUiStore();
const query = ref('');

const results = computed<LegacyRouteMapping[]>(() => searchLegacyRoutes(query.value));

const TAB_LABELS = {
  chat: '当前聊天',
  tables: '表格',
  plot: '剧情',
  settings: '设置',
} as const;

function jump(item: LegacyRouteMapping): void {
  ui.navigate(item.tab, item.detail ? { ...item.detail } : null);
  query.value = '';
}
</script>

<template>
  <div v-if="ui.searchOpen" class="f-search-backdrop" @click.self="ui.setSearchOpen(false)">
    <div class="f-search" role="dialog" aria-label="检索功能与旧入口">
      <div class="f-search__bar">
        <input
          v-model="query"
          type="search"
          class="f-search__input"
          placeholder="搜索功能或旧页面名（如：填表规则、纪要召回、API）"
          aria-label="搜索功能或旧页面名"
          autofocus
        />
        <button type="button" class="f-search__close" aria-label="关闭搜索" @click="ui.setSearchOpen(false)">关闭</button>
      </div>
      <div class="f-search__list">
        <button
          v-for="item in results"
          :key="item.legacyId"
          type="button"
          class="f-search__item"
          @click="jump(item)"
        >
          <span class="f-search__main">
            <strong>{{ item.legacyTitle }}</strong>
            <span class="f-search__action">{{ item.actionLabel }}</span>
          </span>
          <span class="f-search__dest">{{ TAB_LABELS[item.tab] }}</span>
        </button>
        <p v-if="!results.length" class="f-search__empty">没有匹配的功能入口。</p>
      </div>
    </div>
  </div>
</template>

<style scoped>
.f-search-backdrop {
  position: fixed;
  inset: 0;
  z-index: 70;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 64px 16px 16px;
  background: rgba(15, 23, 42, 0.4);
}
.f-search {
  width: min(560px, 100%);
  max-height: 75vh;
  display: flex;
  flex-direction: column;
  border-radius: var(--acu-radius-lg);
  border: 1px solid var(--acu-border);
  background: var(--acu-bg-1);
  color: var(--acu-text-1);
  box-shadow: var(--acu-shadow);
  overflow: hidden;
}
.f-search__bar {
  display: flex;
  gap: 8px;
  padding: 12px;
  border-bottom: 1px solid var(--acu-border);
}
.f-search__input {
  flex: 1 1 auto;
  min-height: 44px;
  padding: 0 12px;
  border: 1px solid var(--acu-border-2);
  border-radius: var(--acu-radius-sm);
  background: var(--acu-bg-0);
  color: var(--acu-text-1);
  font-size: var(--acu-font-base);
}
.f-search__close {
  min-height: 44px;
  padding: 0 14px;
  border: 1px solid var(--acu-border);
  border-radius: var(--acu-radius-sm);
  background: var(--acu-bg-2);
  color: var(--acu-text-1);
  font-size: var(--acu-font-base);
  font-weight: 600;
  cursor: pointer;
}
.f-search__list {
  overflow-y: auto;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.f-search__item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 48px;
  padding: 10px 12px;
  border: 0;
  border-radius: var(--acu-radius-sm);
  background: transparent;
  color: var(--acu-text-1);
  text-align: left;
  cursor: pointer;
  font-size: var(--acu-font-base);
}
.f-search__item:hover {
  background: var(--acu-hover-overlay);
}
.f-search__main {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.f-search__action {
  font-size: var(--acu-font-secondary);
  color: var(--acu-text-2);
}
.f-search__dest {
  font-size: var(--acu-font-secondary);
  color: var(--acu-accent);
  font-weight: 600;
  white-space: nowrap;
}
.f-search__empty {
  padding: 18px;
  margin: 0;
  text-align: center;
  font-size: var(--acu-font-base);
  color: var(--acu-text-2);
}
</style>
