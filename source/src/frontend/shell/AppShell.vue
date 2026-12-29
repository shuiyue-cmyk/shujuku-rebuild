<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted } from 'vue';
import { useFrontendUiStore, type FrontendNavTab } from '../state/ui-store';
import FDialogHost from '../ui/FDialogHost.vue';
import FSearchPalette from '../ui/FSearchPalette.vue';
import FToastHost from '../ui/FToastHost.vue';
import ChatHomeView from '../views/ChatHomeView.vue';
import PlotView from '../views/PlotView.vue';
import SettingsView from '../views/SettingsView.vue';
import TablesView from '../views/TablesView.vue';

const emit = defineEmits<{
  close: [];
}>();

const ui = useFrontendUiStore();

const NAV_ITEMS: readonly { id: FrontendNavTab; label: string }[] = [
  { id: 'chat', label: '当前聊天' },
  { id: 'tables', label: '表格' },
  { id: 'plot', label: '剧情' },
  { id: 'settings', label: '设置' },
];

const activeView = computed(() => {
  switch (ui.activeTab) {
    case 'tables': return TablesView;
    case 'plot': return PlotView;
    case 'settings': return SettingsView;
    default: return ChatHomeView;
  }
});

function toggleMode(): void {
  ui.setMode(ui.mode === 'basic' ? 'advanced' : 'basic');
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    if (ui.searchOpen) ui.setSearchOpen(false);
    else if (ui.detail) ui.closeDetail();
    else emit('close');
  } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    ui.setSearchOpen(!ui.searchOpen);
  }
}

onMounted(() => window.addEventListener('keydown', onKeydown));
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown));
</script>

<template>
  <div class="f-shell" role="application" aria-label="UnbirthDB 工作台">
    <header class="f-topbar">
      <nav class="f-nav-desktop" aria-label="主导航">
        <button
          v-for="item in NAV_ITEMS"
          :key="item.id"
          type="button"
          class="f-nav-btn"
          :class="{ 'is-active': ui.activeTab === item.id }"
          :aria-current="ui.activeTab === item.id ? 'page' : undefined"
          @click="ui.navigate(item.id)"
        >
          {{ item.label }}
        </button>
      </nav>

      <div class="f-topbar__tools">
        <button type="button" class="f-tool-btn" aria-label="检索功能或旧入口" @click="ui.setSearchOpen(true)">搜索</button>
        <button type="button" class="f-tool-btn" :aria-pressed="ui.mode === 'advanced' ? 'true' : 'false'" @click="toggleMode">
          {{ ui.mode === 'basic' ? '基础' : '高手' }}
        </button>
        <button type="button" class="f-tool-btn" aria-label="关闭面板" @click="emit('close')">关闭</button>
      </div>
    </header>

    <main class="f-main">
      <div class="f-main__inner">
        <component :is="activeView" />
      </div>
    </main>

    <nav class="f-nav-mobile" aria-label="底部主导航">
      <button
        v-for="item in NAV_ITEMS"
        :key="item.id"
        type="button"
        class="f-mob-btn"
        :class="{ 'is-active': ui.activeTab === item.id }"
        :aria-current="ui.activeTab === item.id ? 'page' : undefined"
        @click="ui.navigate(item.id)"
      >
        {{ item.label }}
      </button>
    </nav>

    <FSearchPalette />
    <FToastHost />
    <FDialogHost />
  </div>
</template>

<style scoped>
.f-shell {
  position: fixed;
  inset: 0;
  z-index: 2147483000;
  display: flex;
  flex-direction: column;
  background: var(--acu-bg-0);
  color: var(--acu-text-1);
  font-family: var(--acu-font-ui);
  font-size: var(--acu-font-base);
}
.f-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--acu-border);
  background: var(--acu-bg-1);
  backdrop-filter: var(--acu-backdrop);
}
.f-nav-desktop {
  display: flex;
  align-items: center;
  gap: 6px;
}
.f-nav-btn,
.f-tool-btn {
  min-width: 44px;
  min-height: 44px;
  padding: 0 14px;
  border: 1px solid transparent;
  border-radius: var(--acu-radius-md);
  background: transparent;
  color: var(--acu-text-2);
  font-family: var(--acu-font-ui);
  font-size: var(--acu-font-base);
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}
.f-nav-btn.is-active {
  background: var(--acu-accent-glow);
  color: var(--acu-accent);
  border-color: color-mix(in srgb, var(--acu-accent) 30%, transparent);
}
.f-tool-btn {
  border-color: var(--acu-border);
  color: var(--acu-text-1);
}
.f-topbar__tools {
  display: flex;
  align-items: center;
  gap: 8px;
}
.f-main {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 18px 16px 24px;
}
.f-main__inner {
  width: min(1040px, 100%);
  margin: 0 auto;
}
.f-nav-mobile {
  display: none;
}
@media (max-width: 760px) {
  .f-nav-desktop {
    display: none;
  }
  .f-topbar {
    justify-content: flex-end;
    padding: 8px 12px;
  }
  .f-main {
    padding: 12px 12px calc(74px + env(safe-area-inset-bottom, 0px));
  }
  .f-nav-mobile {
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 2px;
    padding: 6px 6px calc(6px + env(safe-area-inset-bottom, 0px));
    border-top: 1px solid var(--acu-border);
    background: var(--acu-bg-1);
    backdrop-filter: var(--acu-backdrop);
  }
  .f-mob-btn {
    min-height: 48px;
    padding: 0 4px;
    border: 0;
    border-radius: var(--acu-radius-sm);
    background: transparent;
    color: var(--acu-text-2);
    font-family: var(--acu-font-ui);
    font-size: var(--acu-font-base);
    font-weight: 600;
    cursor: pointer;
  }
  .f-mob-btn.is-active {
    color: var(--acu-accent);
    background: var(--acu-accent-glow);
  }
}
</style>
