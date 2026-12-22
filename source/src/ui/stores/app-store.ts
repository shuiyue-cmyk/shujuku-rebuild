/**
 * Shell-level UI state: panel visibility, active page, layout mode,
 * visualizer flag, global busy banner, appearance (theme / scale) and host
 * readiness. Persisted preferences live in `localStorage['acu_v2_ui_state']`
 * sections `router`, `theme` and `appearance`; unknown sections are preserved.
 */

import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import {
  BUILTIN_THEME_IDS,
  UI_PAGE_IDS,
  UI_SCALES,
  UI_STATE_STORAGE_KEY,
  UI_STYLES,
  type PersistedAppearanceSection,
  type PersistedRouterSection,
  type PersistedThemeSection,
  type ThemeId,
  type UiPageId,
  type UiScale,
  type UiStyle,
} from '../../core/types/ui';
import { getUiRuntimeBridge } from './runtime-bridge';

export type LayoutMode = 'drawer' | 'modal';

export interface GlobalBusyState {
  active: boolean;
  label: string;
  progress: number | null;
}

const DEFAULT_PAGE_ID: UiPageId = 'basic-config';
const DEFAULT_THEME_ID: ThemeId = 'default-dark';
const DEFAULT_UI_SCALE: UiScale = '100';
const DEFAULT_UI_STYLE: UiStyle = 'default';

function readUiState(): Record<string, unknown> {
  try {
    const raw = globalThis.localStorage?.getItem(UI_STATE_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function readSection<T extends object>(state: Record<string, unknown>, key: string): Partial<T> {
  const value = state[key];
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Partial<T>) : {};
}

function writeUiSection(section: string, patch: Record<string, unknown>): void {
  try {
    const storage = globalThis.localStorage;
    if (!storage) return;
    const root = readUiState();
    root[section] = { ...readSection<Record<string, unknown>>(root, section), ...patch };
    storage.setItem(UI_STATE_STORAGE_KEY, JSON.stringify(root));
  } catch {
    // Persistence is best-effort; the in-memory store stays authoritative.
  }
}

function isUiPageId(value: unknown): value is UiPageId {
  return typeof value === 'string' && (UI_PAGE_IDS as readonly string[]).includes(value);
}

function isUiScale(value: unknown): value is UiScale {
  return typeof value === 'string' && (UI_SCALES as readonly string[]).includes(value);
}

function isUiStyle(value: unknown): value is UiStyle {
  return typeof value === 'string' && (UI_STYLES as readonly string[]).includes(value);
}

function isThemeId(value: unknown): value is ThemeId {
  return typeof value === 'string'
    && ((BUILTIN_THEME_IDS as readonly string[]).includes(value) || value.startsWith('custom:'));
}

export const useAppStore = defineStore('ub-app', () => {
  const persisted = readUiState();
  const persistedRouter = readSection<PersistedRouterSection>(persisted, 'router');
  const persistedAppearance = readSection<PersistedAppearanceSection>(persisted, 'appearance');
  const persistedTheme = readSection<PersistedThemeSection>(persisted, 'theme');

  const isOpen = ref(false);
  const activePage = ref<UiPageId>(
    isUiPageId(persistedRouter.activePageId) ? persistedRouter.activePageId : DEFAULT_PAGE_ID,
  );
  const layoutMode = ref<LayoutMode>('drawer');
  const visualizerOpen = ref(false);
  const busy = ref<GlobalBusyState>({ active: false, label: '', progress: null });
  const themeId = ref<ThemeId>(
    isThemeId(persistedTheme.activeId) ? persistedTheme.activeId : DEFAULT_THEME_ID,
  );
  const uiScale = ref<UiScale>(
    isUiScale(persistedAppearance.uiScale) ? persistedAppearance.uiScale : DEFAULT_UI_SCALE,
  );
  const uiStyle = ref<UiStyle>(
    isUiStyle(persistedAppearance.uiStyle) ? persistedAppearance.uiStyle : DEFAULT_UI_STYLE,
  );
  const hostReady = ref(false);

  const activePageId = computed(() => activePage.value);
  const isBusy = computed(() => busy.value.active);
  const busyLabel = computed(() => busy.value.label);
  const busyProgress = computed(() => busy.value.progress);

  function open(): void {
    isOpen.value = true;
  }

  function close(): void {
    isOpen.value = false;
  }

  function toggle(): void {
    isOpen.value = !isOpen.value;
  }

  function setOpen(value: boolean): void {
    isOpen.value = Boolean(value);
  }

  function setActivePage(page: UiPageId): void {
    if (!isUiPageId(page)) return;
    activePage.value = page;
    writeUiSection('router', { activePageId: page });
  }

  function setLayoutMode(mode: LayoutMode): void {
    layoutMode.value = mode;
  }

  function toggleLayoutMode(): void {
    layoutMode.value = layoutMode.value === 'drawer' ? 'modal' : 'drawer';
  }

  function setVisualizerOpen(value: boolean): void {
    visualizerOpen.value = Boolean(value);
  }

  function beginBusy(label = '', progress: number | null = null): void {
    busy.value = { active: true, label, progress };
  }

  function updateBusy(patch: Partial<GlobalBusyState>): void {
    busy.value = { ...busy.value, ...patch };
  }

  function endBusy(): void {
    busy.value = { active: false, label: '', progress: null };
  }

  function setTheme(id: ThemeId): void {
    if (!isThemeId(id)) return;
    themeId.value = id;
    writeUiSection('theme', { activeId: id });
  }

  function setUiScale(scale: UiScale): void {
    if (!isUiScale(scale)) return;
    uiScale.value = scale;
    writeUiSection('appearance', { uiScale: scale });
  }

  function setUiStyle(style: UiStyle): void {
    if (!isUiStyle(style)) return;
    uiStyle.value = style;
    writeUiSection('appearance', { uiStyle: style });
  }

  function setHostReady(value: boolean): void {
    hostReady.value = Boolean(value);
  }

  function refreshHostReady(): void {
    hostReady.value = getUiRuntimeBridge()?.runtime.isHostReady() ?? false;
  }

  return {
    isOpen,
    activePage,
    layoutMode,
    visualizerOpen,
    busy,
    themeId,
    uiScale,
    uiStyle,
    hostReady,
    activePageId,
    isBusy,
    busyLabel,
    busyProgress,
    open,
    close,
    toggle,
    setOpen,
    setActivePage,
    setLayoutMode,
    toggleLayoutMode,
    setVisualizerOpen,
    beginBusy,
    updateBusy,
    endBusy,
    setTheme,
    setUiScale,
    setUiStyle,
    setHostReady,
    refreshHostReady,
  };
});
