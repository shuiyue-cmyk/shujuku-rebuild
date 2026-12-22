<template>
  <div
    id="acu-app-v2"
    class="ub-app"
    :data-ub-color-scheme="colorScheme"
    :data-ub-style="appStore.uiStyle"
    data-ub-liquid-glass="false"
    data-tt-mobile-surface="fullscreen-window"
  >
    <div id="ub-portal" class="ub-portal"></div>

    <div
      v-if="appStore.isOpen"
      class="ub-shell-layer"
      :class="`ub-shell-layer--${appStore.layoutMode}`"
      data-tt-mobile-surface="backdrop"
      @click.self="requestClose"
    >
      <section
        ref="shellRef"
        class="ub-shell"
        role="dialog"
        aria-modal="true"
        :aria-label="BRAND_COPY.name"
        tabindex="-1"
        @keydown.esc.stop.prevent="requestClose"
      >
        <HeaderBar
          :title="activeMeta.title"
          :subtitle="activeMeta.subtitle"
          :icon="activeMeta.icon"
          :layout-mode="appStore.layoutMode"
          :rail-collapsed="railCollapsed"
          @open-visualizer="openVisualizer"
          @toggle-layout="appStore.toggleLayoutMode()"
          @toggle-rail="railCollapsed = !railCollapsed"
          @close="requestClose"
        />

        <div class="ub-shell__body">
          <NavSidebar
            :active-page-id="appStore.activePage"
            :collapsed="railCollapsed"
            @navigate="navigateTo"
          />

          <main class="ub-shell__main" data-ub-main>
            <StatusBanner />
            <div ref="scrollRef" class="ub-shell__scroll" data-ub-scroll>
              <component
                :is="activePageComponent"
                v-if="activePageComponent"
                :key="pageRenderKey"
              />
              <UbEmptyState
                v-else
                title="页面不可用"
                :description="SHELL_COPY.noVisiblePages"
              />
            </div>
          </main>
        </div>
      </section>
    </div>

    <div v-if="appStore.visualizerOpen" class="ub-viz-overlay" data-ub-viz-overlay>
      <VisualizerSurface @close="closeVisualizer" />
    </div>

    <UbToastHost :toasts="hostToasts" @dismiss="onDismissToast" />
    <UbConfirmHost :dialog="confirmDialog" @resolve="onResolveConfirm" />
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import {
  BRAND_COPY,
  PAGE_BY_ID,
  PAGE_LIST,
  SHELL_COPY,
  type CopyPageId,
} from '../copy';
import { UbConfirmHost, UbEmptyState, UbToastHost } from '../primitives';
import { getHostWindow } from '../bootstrap/host-document';
import { useConfirmState, useToastState } from '../bootstrap/toast-bus';
import {
  BUILTIN_THEMES,
  resolveEffectiveTheme,
  resolveThemeById,
  systemPrefersDark,
} from '../bootstrap/theme-engine';
import { useAppStore, useSettingsStore } from '../stores';
import { VisualizerSurface } from '../surfaces';
import type { UiPageId } from '../../core/types/ui';
import BasicConfigPage from '../pages/BasicConfigPage.vue';
import DashboardPage from '../pages/DashboardPage.vue';
import FormFillPage from '../pages/FormFillPage.vue';
import TablesPage from '../pages/TablesPage.vue';
import TemplatesPage from '../pages/TemplatesPage.vue';
import PlotPage from '../pages/PlotPage.vue';
import WorldbookPage from '../pages/WorldbookPage.vue';
import ApiConfigPage from '../pages/ApiConfigPage.vue';
import ContinuationPage from '../pages/ContinuationPage.vue';
import VectorPage from '../pages/VectorPage.vue';
import OptimizationPage from '../pages/OptimizationPage.vue';
import DataMgmtPage from '../pages/DataMgmtPage.vue';
import SupportPage from '../pages/SupportPage.vue';
import DeveloperPage from '../pages/DeveloperPage.vue';
import HeaderBar from './HeaderBar.vue';
import NavSidebar from './NavSidebar.vue';
import StatusBanner from './StatusBanner.vue';

const props = withDefaults(defineProps<{
  onClose?: () => void;
}>(), {
  onClose: undefined,
});

const appStore = useAppStore();
const settingsStore = useSettingsStore();
const toastState = useToastState();
const confirmState = useConfirmState();

const railCollapsed = ref(false);
const shellRef = ref<HTMLElement | null>(null);
const scrollRef = ref<HTMLElement | null>(null);

const PAGE_COMPONENTS: Record<UiPageId, unknown> = {
  'basic-config': BasicConfigPage,
  dashboard: DashboardPage,
  'form-fill': FormFillPage,
  table: TablesPage,
  templates: TemplatesPage,
  plot: PlotPage,
  agent: WorldbookPage,
  api: ApiConfigPage,
  continuation: ContinuationPage,
  'vector-index': VectorPage,
  optimization: OptimizationPage,
  'data-mgmt': DataMgmtPage,
  'ai-support': SupportPage,
  developer: DeveloperPage,
};

const activeMeta = computed(() => PAGE_BY_ID[appStore.activePage as CopyPageId] ?? PAGE_LIST[0]);
const activePageComponent = computed(() => PAGE_COMPONENTS[appStore.activePage] ?? null);
const pageRenderKey = computed(() => `${appStore.activePage}:${settingsStore.chatKey}`);

const colorScheme = computed<'light' | 'dark'>(() => {
  const active = resolveThemeById(appStore.themeId, []) ?? BUILTIN_THEMES[1] ?? BUILTIN_THEMES[0];
  const prefersDark = typeof window !== 'undefined' && systemPrefersDark(getHostWindow());
  const effective = resolveEffectiveTheme(active, {
    uiStyle: appStore.uiStyle,
    colorMode: 'system',
    systemPrefersDark: prefersDark,
  });
  return effective.colorScheme;
});

interface HostToastView {
  id: string;
  level: 'info' | 'success' | 'warn' | 'error';
  message: string;
}

const hostToasts = computed<HostToastView[]>(() =>
  toastState.toasts.value.map((item) => ({
    id: item.id,
    level: item.kind === 'warning' ? 'warn' : item.kind,
    message: item.text,
  })),
);

const confirmDialog = computed(() => {
  const request = confirmState.active.value;
  if (!request) return null;
  const message = request.dangerMessage
    ? `${request.message}\n\n${request.dangerMessage}`
    : request.message;
  return {
    id: request.id,
    title: request.title,
    message,
    confirmText: request.confirmLabel,
    cancelText: request.cancelLabel,
    danger: request.confirmVariant === 'danger',
  };
});

function onDismissToast(id: string): void {
  toastState.dismissToast(id);
}

function onResolveConfirm(accepted: boolean): void {
  const request = confirmState.active.value;
  if (!request) return;
  confirmState.resolveConfirm(request.id, accepted);
}

function navigateTo(id: string): void {
  if (!(id in PAGE_COMPONENTS)) return;
  appStore.setActivePage(id as UiPageId);
  nextTick(() => scrollRef.value?.scrollTo({ top: 0 }));
}

function requestClose(): void {
  appStore.setOpen(false);
  props.onClose?.();
}

function openVisualizer(): void {
  appStore.setVisualizerOpen(true);
}

function closeVisualizer(): void {
  appStore.setVisualizerOpen(false);
}

watch(() => appStore.isOpen, (open) => {
  if (open) nextTick(() => shellRef.value?.focus());
}, { immediate: true });
</script>

<style scoped>
.ub-app {
  --ub-app-font: var(--acu-font-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  font-family: var(--ub-app-font);
  color: var(--acu-text-1, #eef1f4);
}

.ub-portal {
  position: relative;
  z-index: 9000;
}

.ub-shell-layer {
  position: fixed;
  inset: 0;
  z-index: 9000;
  display: flex;
  background: color-mix(in srgb, #000 46%, transparent);
  animation: ub-shell-fade-in 0.16s ease-out both;
}

.ub-shell-layer--drawer {
  justify-content: flex-end;
  align-items: stretch;
}

.ub-shell-layer--modal {
  justify-content: center;
  align-items: center;
  padding: var(--acu-dialog-edge-gap, 16px);
}

.ub-shell {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
  border: 1px solid var(--acu-border, rgba(128, 128, 128, 0.2));
  background: var(--acu-bg-0, #15181c);
  color: var(--acu-text-1, #eef1f4);
  box-shadow: var(--acu-shadow, 0 18px 48px rgba(0, 0, 0, 0.45));
  outline: none;
}

.ub-shell-layer--drawer .ub-shell {
  width: min(1080px, 100vw);
  height: 100%;
  border-radius: var(--acu-radius-lg, 16px) 0 0 var(--acu-radius-lg, 16px);
  animation: ub-shell-slide-in 0.2s cubic-bezier(0.2, 0.8, 0.2, 1) both;
}

.ub-shell-layer--modal .ub-shell {
  width: min(1180px, 100%);
  height: min(90vh, 900px);
  border-radius: var(--acu-radius-lg, 16px);
  animation: ub-shell-pop-in 0.18s cubic-bezier(0.2, 0.8, 0.2, 1) both;
}

.ub-shell__body {
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
}

.ub-shell__main {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  background: var(--acu-bg-0, #15181c);
}

.ub-shell__scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: var(--acu-space-5, 20px);
}

.ub-viz-overlay {
  position: fixed;
  inset: 0;
  z-index: 9500;
  background: var(--acu-bg-0, #15181c);
  color: var(--acu-text-1, #eef1f4);
}

@keyframes ub-shell-fade-in {
  from { opacity: 0; }
  to { opacity: 1; }
}

@keyframes ub-shell-slide-in {
  from { transform: translateX(28px); opacity: 0.6; }
  to { transform: translateX(0); opacity: 1; }
}

@keyframes ub-shell-pop-in {
  from { transform: translateY(10px) scale(0.985); opacity: 0.6; }
  to { transform: translateY(0) scale(1); opacity: 1; }
}

@media (max-width: 760px) {
  .ub-shell-layer--modal {
    padding: 0;
  }

  .ub-shell-layer--modal .ub-shell,
  .ub-shell-layer--drawer .ub-shell {
    width: 100%;
    height: 100%;
    border: 0;
    border-radius: 0;
  }

  .ub-shell__scroll {
    padding: var(--acu-space-4, 14px);
  }
}
</style>
