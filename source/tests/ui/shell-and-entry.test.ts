// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { createDefaultSettings } from '../../src/core/defaults';
import { UI_PAGE_IDS } from '../../src/core/types/ui';
import type { UnbirthRuntime } from '../../src/services/runtime';

// The SQLite engine module resolves node_modules assets with `new URL(...)`,
// which Vite's jsdom transform rejects inside this worktree. The shell test
// never touches SQLite; keep the runtime barrel out of the module graph.
vi.mock('../../src/services/runtime', () => ({
  getRuntime: () => null,
  initializeRuntime: () => ({ dispose: () => undefined }),
  disposeRuntime: () => undefined,
  getSettings: () => ({}),
  getChatScope: () => ({ chatId: '', isolationKey: '' }),
  transactSettings: () => ({ ok: false, changed: [], postCommitWarnings: [] }),
  reloadSettings: () => undefined,
  saveSettings: () => ({ saved: false }),
  onRuntimeEvent: () => () => undefined,
}));
import {
  bootstrapUi,
  clearToasts,
  removeBuildBadge,
  requestConfirm,
  resetHostDocumentCache,
  resetHostRendererForTests,
  resetMenuButtonForTests,
  resetMountForTests,
  resetToastBusForTests,
  resetUiStateForTests,
  showToast,
} from '../../src/ui/bootstrap';

const flush = async (): Promise<void> => {
  await Promise.resolve();
  await new Promise<void>((resolveTimer) => setTimeout(resolveTimer, 0));
  await nextTick();
};

const flushAll = async (): Promise<void> => {
  for (let index = 0; index < 3; index += 1) await flush();
};

function createFakeRuntime(): UnbirthRuntime {
  const settings = createDefaultSettings();
  const state: Record<string, unknown> = {
    currentChatId: 'test-chat',
    isolationKey: 'test-isolation',
    currentDb: null,
    activeTemplate: null,
    isUpdating: false,
    updateProgress: { running: false, action: '', message: '', progress: null, runId: null, mode: null },
    autoLoopState: {
      enabled: false,
      active: false,
      currentIteration: 0,
      retryCount: 0,
      startedAt: null,
      deadlineAt: null,
      lastRunAt: null,
      stopReason: null,
      lastError: null,
    },
    flightMode: null,
    lastError: null,
    chatChangeEpoch: 0,
    stopEpoch: 0,
  };
  let surface: unknown = null;
  const runtime = {
    store: {
      getState: () => state,
      setState: (patch: Record<string, unknown>) => Object.assign(state, patch),
      on: () => () => undefined,
      subscribe: () => () => undefined,
      emit: () => undefined,
    },
    settings: {
      switchProfile: () => ({ ok: true }),
      exportSettingsJson: () => JSON.stringify(settings),
      importSettingsJson: () => ({ ok: true }),
    },
    getState: () => state,
    getSettings: () => settings,
    getCurrentDb: () => state.currentDb,
    setCurrentDb: (database: unknown) => { state.currentDb = database; },
    getChatScope: () => ({ chatId: 'test-chat', isolationKey: 'test-isolation' }),
    transactSettings: (fields: readonly string[], mutate: (draft: typeof settings) => void) => {
      try {
        mutate(settings);
      } catch (error) {
        return {
          ok: false,
          code: 'unknown',
          changed: [],
          message: error instanceof Error ? error.message : String(error),
          postCommitWarnings: [],
        };
      }
      return { ok: true, changed: fields.slice(), postCommitWarnings: [] };
    },
    updateSettings: (patch: Record<string, unknown>) => {
      Object.assign(settings, patch);
      return { ok: true, changed: Object.keys(patch), postCommitWarnings: [] };
    },
    saveSettings: () => ({ saved: true }),
    reloadSettings: () => undefined,
    refreshDatabase: async () => null,
    syncWorldbookNow: async () => ({
      status: 'no-target',
      targetBook: null,
      desiredCount: 0,
      created: 0,
      updated: 0,
      deleted: 0,
      kept: 0,
      skippedWrites: true,
      planHash: '',
      knownCustomEntryNames: [],
    }),
    runManualUpdate: async () => false,
    runSql: async () => ({ success: false, error: 'test sql disabled' }),
    stopAll: () => undefined,
    onRuntimeEvent: () => () => undefined,
    setUiSurface: (next: unknown) => { surface = next; },
    getUiSurface: () => surface,
    dispose: () => undefined,
  };
  return runtime as unknown as UnbirthRuntime;
}

function getV2Api(): Record<string, (...args: unknown[]) => unknown> {
  const api = (window as unknown as Record<string, unknown>).AutoCardUpdaterV2API;
  expect(api).toBeTruthy();
  return api as Record<string, (...args: unknown[]) => unknown>;
}

beforeEach(() => {
  resetMountForTests();
  resetHostDocumentCache();
  resetUiStateForTests();
  resetHostRendererForTests();
  resetToastBusForTests();
  resetMenuButtonForTests();
  removeBuildBadge();
  localStorage.clear();
  document.body.innerHTML = '';
  document.head.innerHTML = '';
  const menu = document.createElement('div');
  menu.id = 'extensionsMenu';
  document.body.appendChild(menu);
});

afterEach(() => {
  clearToasts();
  resetMountForTests();
  resetHostDocumentCache();
  resetUiStateForTests();
  resetHostRendererForTests();
  resetToastBusForTests();
  resetMenuButtonForTests();
  removeBuildBadge();
  delete (globalThis as unknown as Record<string, unknown>).__UB_UI_BRIDGE__;
  document.body.innerHTML = '';
  document.head.innerHTML = '';
});

describe('shell and bootstrap', () => {
  it('bootstraps the UI lazily, installs the menu entry, and exposes AutoCardUpdaterV2API', async () => {
    const handle = await bootstrapUi(createFakeRuntime());
    try {
      expect((globalThis as unknown as Record<string, unknown>).__UB_UI_BRIDGE__).toBeTruthy();
      expect(document.getElementById('acu-v2-menu-container')).not.toBeNull();
      expect(document.getElementById('acu-v2-menu-item')).not.toBeNull();
      expect(document.querySelector('#acu-app-v2')).toBeNull();
      expect(document.querySelector('style[data-acu-v2-sfc]')).toBeNull();

      const api = getV2Api();
      for (const method of ['open', 'close', 'toggle', 'navigate', 'openVisualizer', 'getState', 'destroy']) {
        expect(typeof api[method]).toBe('function');
      }
      expect(api.getState()).toMatchObject({ mounted: false, isOpen: false });

      await api.open();
      await flushAll();
      expect(document.querySelector('#ub-vnext-root')).not.toBeNull();
      expect(document.querySelector('#acu-app-v2')).not.toBeNull();
      expect(document.querySelectorAll('style[data-acu-v2-sfc]')).toHaveLength(1);
      expect(document.querySelector('[data-ub-main]')).not.toBeNull();
      expect(handle.isMounted()).toBe(true);
      expect(api.getState()).toMatchObject({ mounted: true, isOpen: true });
    } finally {
      handle.unmount();
    }
  });

  it('navigates across all 14 pages through AutoCardUpdaterV2API.navigate', async () => {
    const handle = await bootstrapUi(createFakeRuntime());
    try {
      await handle.open();
      await flushAll();
      const api = getV2Api();
      for (const pageId of UI_PAGE_IDS) {
        expect(api.navigate(pageId)).toBe(true);
        await flushAll();
        expect(api.getState()).toMatchObject({ activePage: pageId, isOpen: true });
        expect(document.querySelector('[data-ub-main]')).not.toBeNull();
      }
      expect(api.navigate('not-a-page')).toBe(false);
    } finally {
      handle.unmount();
    }
  });

  it('opens and closes the fullscreen Visualizer overlay', async () => {
    const handle = await bootstrapUi(createFakeRuntime());
    try {
      const api = getV2Api();
      const opened = await api.openVisualizer();
      await flushAll();
      expect(opened).toBe(true);
      expect(api.getState()).toMatchObject({ visualizerOpen: true, isOpen: true });
      expect(document.querySelector('[data-ub-viz-overlay]')).not.toBeNull();
      handle.closeVisualizer();
      await flushAll();
      expect(api.getState()).toMatchObject({ visualizerOpen: false });
      expect(document.querySelector('[data-ub-viz-overlay]')).toBeNull();
    } finally {
      handle.unmount();
    }
  });

  it('renders toasts and confirm dialogs from the toast bus inside the shell', async () => {
    const handle = await bootstrapUi(createFakeRuntime());
    try {
      await handle.open();
      await flushAll();

      showToast('success', '数据库已保存');
      await flushAll();
      const toast = document.querySelector('.ub-toast');
      expect(toast).not.toBeNull();
      expect(toast?.textContent).toContain('数据库已保存');
      expect(toast?.classList.contains('acu-toast--success')).toBe(true);
      clearToasts();
      await flushAll();

      const pending = requestConfirm({
        title: '确认删除',
        message: '删除后无法恢复，确定继续吗？',
        confirmLabel: '删除',
        confirmVariant: 'danger',
      });
      await flushAll();
      expect(document.querySelector('.ub-modal__title')?.textContent).toContain('确认删除');
      expect(document.querySelector('.ub-confirm__message')?.textContent).toContain('删除后无法恢复');
      const confirmButton = document.querySelector('.ub-confirm__btn--danger') as HTMLButtonElement | null;
      expect(confirmButton).not.toBeNull();
      confirmButton?.click();
      await expect(pending).resolves.toBe(true);
      await flushAll();
      expect(document.querySelector('.ub-modal')).toBeNull();
    } finally {
      handle.unmount();
    }
  });

  it('supports close, toggle and destroy on the handle', async () => {
    const handle = await bootstrapUi(createFakeRuntime());
    const api = getV2Api();
    await api.open();
    await flushAll();
    expect(api.getState()).toMatchObject({ isOpen: true });
    api.close();
    await flushAll();
    expect(api.getState()).toMatchObject({ isOpen: false });
    await api.toggle();
    await flushAll();
    expect(api.getState()).toMatchObject({ isOpen: true });

    api.destroy();
    await flushAll();
    expect((window as unknown as Record<string, unknown>).AutoCardUpdaterV2API).toBeUndefined();
    expect(document.getElementById('ub-vnext-root')).toBeNull();
  });

  it('keeps the active data-isolation profile when resetting settings to defaults', async () => {
    const runtime = createFakeRuntime();
    const settings = runtime.getSettings() as unknown as Record<string, unknown>;
    settings.dataIsolationCode = 'profile-a';
    settings.dataIsolationEnabled = true;
    settings.dataIsolationHistory = ['profile-a'];
    settings.autoUpdateEnabled = !createDefaultSettings().autoUpdateEnabled;

    const handle = await bootstrapUi(runtime);
    try {
      const bridge = (globalThis as unknown as Record<string, unknown>).__UB_UI_BRIDGE__ as {
        settings: { resetSettingsToDefaults(): Promise<{ ok: boolean }> };
      };
      const result = await bridge.settings.resetSettingsToDefaults();
      expect(result.ok).toBe(true);
      expect(settings.dataIsolationCode).toBe('profile-a');
      expect(settings.dataIsolationEnabled).toBe(true);
      expect(settings.dataIsolationHistory).toEqual(['profile-a']);
      expect(settings.autoUpdateEnabled).toBe(createDefaultSettings().autoUpdateEnabled);
    } finally {
      handle.unmount();
    }
  });

  it('applies syncWorldbook targetBook to settings and keeps selection unchanged on write failure', async () => {
    const runtime = createFakeRuntime();
    const handle = await bootstrapUi(runtime);
    try {
      const bridge = (globalThis as unknown as Record<string, unknown>).__UB_UI_BRIDGE__ as {
        worldbook: {
          syncWorldbook(options?: { targetBook?: string }): Promise<{ status: string; targetBook: string | null }>;
          getSelectedTarget(): string;
        };
      };

      const synced = await bridge.worldbook.syncWorldbook({ targetBook: 'Book B' });
      expect(synced.status).toBe('no-target');
      expect(runtime.getSettings().worldbookConfig?.injectionTarget).toBe('Book B');
      expect(bridge.worldbook.getSelectedTarget()).toBe('Book B');

      const originalTransact = runtime.transactSettings;
      (runtime as unknown as Record<string, unknown>).transactSettings = () => ({
        ok: false,
        code: 'save_failed',
        changed: [],
        message: '保存失败',
        postCommitWarnings: [],
      });
      const failed = await bridge.worldbook.syncWorldbook({ targetBook: 'Book C' });
      expect(failed.status).toBe('failed');
      expect(runtime.getSettings().worldbookConfig?.injectionTarget).toBe('Book B');
      expect(bridge.worldbook.getSelectedTarget()).toBe('Book B');
      (runtime as unknown as Record<string, unknown>).transactSettings = originalTransact;
    } finally {
      handle.unmount();
    }
  });

  it('forwards SQL console options such as strictDml to runtime.runSql', async () => {
    const runtime = createFakeRuntime();
    const calls: unknown[][] = [];
    (runtime as unknown as Record<string, unknown>).runSql = async (...args: unknown[]) => {
      calls.push(args);
      return {
        success: true,
        type: 'mutation',
        database: {},
        affectedSheetKeys: [],
        statements: ['UPDATE t SET x = 1'],
        sql: 'UPDATE t SET x = 1',
      };
    };
    const handle = await bootstrapUi(runtime);
    try {
      const bridge = (globalThis as unknown as Record<string, unknown>).__UB_UI_BRIDGE__ as {
        table: {
          executeSql(sql: string, params?: unknown[], options?: { strictDml?: boolean }): Promise<{ ok: boolean; kind: string }>;
        };
      };
      const result = await bridge.table.executeSql('UPDATE t SET x = 1', ['p'], { strictDml: true });
      expect(result).toMatchObject({ ok: true, kind: 'mutation' });
      expect(calls[0]).toEqual(['UPDATE t SET x = 1', ['p'], { strictDml: true }]);
    } finally {
      handle.unmount();
    }
  });
});

// ── Architecture layer boundaries ───────────────────────────────────────────

const SRC_ROOT = resolve(process.cwd(), 'src');
const LAYERS = ['core', 'data', 'services', 'ui'] as const;
type Layer = (typeof LAYERS)[number];

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = resolve(dir, entry);
    if (statSync(full).isDirectory()) {
      walkFiles(full, out);
    } else if (/\.(ts|vue)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

function extractImports(source: string): string[] {
  const specifiers: string[] = [];
  const pattern = /(?:^|[\r\n])\s*(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  let match: RegExpExecArray | null = pattern.exec(source);
  while (match) {
    specifiers.push(match[1]);
    match = pattern.exec(source);
  }
  const dynamicPattern = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  while ((match = dynamicPattern.exec(source))) specifiers.push(match[1]);
  return specifiers;
}

function resolveSpecifier(file: string, specifier: string): { layer: Layer | null; external: string } {
  if (specifier.startsWith('@core/')) return { layer: 'core', external: '' };
  if (specifier.startsWith('@data/')) return { layer: 'data', external: '' };
  if (specifier.startsWith('@services/')) return { layer: 'services', external: '' };
  if (specifier.startsWith('@ui/')) return { layer: 'ui', external: '' };
  if (specifier.startsWith('.')) {
    const target = resolve(dirname(file), specifier).split(sep).join('/');
    const src = SRC_ROOT.split(sep).join('/');
    if (!target.startsWith(src)) return { layer: null, external: specifier };
    const rel = target.slice(src.length).replace(/^\//, '');
    const first = rel.split('/')[0] as Layer;
    return { layer: LAYERS.includes(first) ? first : null, external: '' };
  }
  return { layer: null, external: specifier };
}

describe('architecture layer boundaries', () => {
  it('enforces core/data/services/ui import direction and zero Vue/Pinia/jQuery in non-UI layers', () => {
    const violations: string[] = [];

    for (const layer of LAYERS) {
      const dir = resolve(SRC_ROOT, layer);
      for (const file of walkFiles(dir)) {
        if (layer === 'ui' && file.includes(`${sep}build${sep}`) && file.endsWith('.ts')) continue;
        const source = readFileSync(file, 'utf8');
        const relFile = relative(SRC_ROOT, file).split(sep).join('/');
        for (const specifier of extractImports(source)) {
          const { layer: targetLayer, external } = resolveSpecifier(file, specifier);
          const isVueOrPinia = external === 'vue' || external.startsWith('vue/')
            || external === 'pinia' || external.startsWith('pinia/');
          const isJquery = external === 'jquery' || external.startsWith('jquery/');
          if (targetLayer === null || targetLayer === layer) continue;

          if (layer === 'core' && (targetLayer === 'data' || targetLayer === 'services' || targetLayer === 'ui')) {
            violations.push(`${relFile}: core must not import ${specifier}`);
          }
          if (layer === 'core' && (isVueOrPinia || isJquery)) {
            violations.push(`${relFile}: core must not import ${external}`);
          }
          if (layer === 'data' && (targetLayer === 'services' || targetLayer === 'ui')) {
            violations.push(`${relFile}: data must not import ${specifier}`);
          }
          if (layer === 'data' && (isVueOrPinia || isJquery)) {
            violations.push(`${relFile}: data must not import ${external}`);
          }
          if (layer === 'services' && targetLayer === 'ui') {
            violations.push(`${relFile}: services must not import ${specifier}`);
          }
          if (layer === 'services' && (isVueOrPinia || isJquery)) {
            violations.push(`${relFile}: services must not import ${external}`);
          }
          if (layer === 'ui' && targetLayer === 'data') {
            violations.push(`${relFile}: ui must not import ${specifier} directly`);
          }
          if (layer === 'ui' && isJquery) {
            violations.push(`${relFile}: ui must not import ${external}`);
          }
          for (const forbidden of ['presentation/', 'presentation-v2/', 'presentation-v3/']) {
            if (specifier.includes(forbidden)) {
              violations.push(`${relFile}: must not import legacy ${specifier}`);
            }
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('keeps entry-extension startup sequence aligned with the orchestration contract', () => {
    const entry = readFileSync(resolve(SRC_ROOT, 'entry-extension.ts'), 'utf8');
    const start = entry.indexOf('export async function extensionMain');
    expect(start).toBeGreaterThanOrEqual(0);
    const body = entry.slice(start);
    const markers = [
      'installGlobalErrorCapture();',
      'installGlobalBuildBadge();',
      'checkAndMarkInstance()',
      'waitForHostReady(',
      'releaseInstanceMark();',
      'applySavedThemeToHostSurfaces();',
      'initializeRuntime()',
      'bootstrapUi(runtime)',
    ];
    const positions = markers.map((marker) => body.indexOf(marker));
    for (const position of positions) expect(position).toBeGreaterThanOrEqual(0);
    const order = [...positions].sort((a, b) => a - b);
    expect(positions).toEqual(order);
  });
});
