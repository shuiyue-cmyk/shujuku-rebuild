// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'vue';
import {
  DOWNLOAD_REVOKE_DELAY_MS,
  downloadTextFile,
} from '../../src/ui/bootstrap/host-download';
import {
  getHostDocument,
  getHostSource,
  getHostWindow,
  resetHostDocumentCache,
  resolveHost,
  resolveHostDocument,
  resolveHostWindow,
} from '../../src/ui/bootstrap/host-document';
import {
  createHostDocumentApp,
  createHostVueRenderer,
  resetHostRendererForTests,
} from '../../src/ui/bootstrap/host-renderer';
import {
  readUiSection,
  readWarnLogEnabled,
  resetUiStateForTests,
  updateUiSection,
  writeUiSection,
} from '../../src/ui/bootstrap/ui-state';
import {
  BUILTIN_THEMES,
  DEFAULT_THEME_ID,
  HOST_SKIN_NODE_IDS,
  LEGACY_THEME_ALIASES,
  STYLE_THEMES,
  THEME_STYLE_NODE_ID,
  APPEARANCE_STYLE_NODE_ID,
  applyAppearance,
  applyHostStyleSkin,
  applySavedThemeToHostSurfaces,
  applyTheme,
  buildThemeFile,
  hostStyleSkinFor,
  isCustomThemeId,
  normalizeThemeSource,
  readPersistedEffectiveTheme,
  resetThemeForTests,
  resolveEffectiveTheme,
  resolveThemeById,
  sanitizePersistedThemes,
  watchSystemColorScheme,
} from '../../src/ui/bootstrap/theme-engine';
import {
  BUILD_BADGE_ELEMENT_ID,
  installBuildBadge,
  readBuildStamp,
  removeBuildBadge,
  setBuildBadgeVisible,
} from '../../src/ui/bootstrap/build-badge';
import {
  registerMenuButton,
  resetMenuButtonForTests,
} from '../../src/ui/bootstrap/menu-button';
import {
  TOAST_DEDUPE_WINDOW_MS,
  clearToasts,
  dismissToast,
  installHostToastRenderer,
  requestConfirm,
  resetToastBusForTests,
  resolveConfirm,
  setToastMuteProvider,
  showHostSurfaceToast,
  showToast,
  showUiToast,
  toastBus,
  useConfirmState,
  useToastState,
} from '../../src/ui/bootstrap/toast-bus';

const flushMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  resetHostDocumentCache();
  resetUiStateForTests();
  resetThemeForTests();
  resetToastBusForTests();
  resetMenuButtonForTests();
  removeBuildBadge();
  document.body.innerHTML = '';
  document.head.innerHTML = '';
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetHostDocumentCache();
  resetUiStateForTests();
  resetThemeForTests();
  resetToastBusForTests();
  resetMenuButtonForTests();
  removeBuildBadge();
  resetHostRendererForTests();
  document.body.innerHTML = '';
  document.head.innerHTML = '';
});

describe('host-document', () => {
  it('resolves and caches the current document when no accessible parent exists', () => {
    const first = resolveHost();
    expect(first.document).toBe(document);
    expect(first.window).toBe(window);
    expect(first.source).toBe('current-document');
    expect(resolveHostDocument()).toBe(document);
    expect(resolveHostWindow()).toBe(window);
    expect(getHostDocument()).toBe(document);
    expect(getHostWindow()).toBe(window);
    expect(getHostSource()).toBe('current-document');
    expect(resolveHost()).toBe(first);

    resetHostDocumentCache();
    expect(resolveHost()).not.toBe(first);
  });

  it('falls back to the current document when accessing parent throws (cross-origin)', () => {
    const original = Object.getOwnPropertyDescriptor(window, 'parent');
    Object.defineProperty(window, 'parent', {
      configurable: true,
      get() {
        throw new Error('cross-origin');
      },
    });
    try {
      resetHostDocumentCache();
      const resolved = resolveHost();
      expect(resolved.document).toBe(document);
      expect(resolved.source).toBe('current-document');
    } finally {
      if (original) Object.defineProperty(window, 'parent', original);
    }
  });
});

describe('host-download', () => {
  it('clicks an anchor on the host document and revokes the object URL after the delay', () => {
    vi.useFakeTimers();
    const createObjectURL = vi.fn(() => 'blob:test-url');
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: revokeObjectURL, configurable: true });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    downloadTextFile('data.json', '{"a":1}', 'application/json');

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(document.querySelector('a[download="data.json"]')).toBeNull();
    expect(revokeObjectURL).not.toHaveBeenCalled();

    vi.advanceTimersByTime(DOWNLOAD_REVOKE_DELAY_MS);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:test-url');
  });
});

describe('host-renderer', () => {
  it('binds node operations to the host document and installs the SFC style host', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const renderer = createHostVueRenderer(document);
    expect(renderer).toBeTruthy();
    expect(document.querySelector('style[data-acu-v2-sfc]')).not.toBeNull();

    const app = createHostDocumentApp(
      { render: () => h('div', { id: 'host-render-test' }, 'hello') },
      {},
      document,
    );
    app.mount(container);
    expect(container.querySelector('#host-render-test')?.textContent).toBe('hello');
    app.unmount();
  });
});

describe('ui-state', () => {
  it('persists sections while preserving unknown top-level sections', () => {
    localStorage.setItem(
      'acu_v2_ui_state',
      JSON.stringify({ unknownSection: { keep: true }, theme: { activeId: 'midnight' } }),
    );
    writeUiSection('appearance', { uiScale: '110' });
    const raw = JSON.parse(localStorage.getItem('acu_v2_ui_state') || '{}');
    expect(raw.unknownSection).toEqual({ keep: true });
    expect(raw.theme).toEqual({ activeId: 'midnight' });
    expect(raw.appearance).toEqual({ uiScale: '110' });
    expect(raw.version).toBeUndefined();
  });

  it('supports updateUiSection and readWarnLogEnabled', () => {
    updateUiSection<number>('counter', (current) => (current ?? 0) + 1);
    updateUiSection<number>('counter', (current) => (current ?? 0) + 1);
    expect(readUiSection<number>('counter')).toBe(2);
    expect(readWarnLogEnabled()).toBe(false);
    writeUiSection('devOptions', { warnLogEnabled: true });
    expect(readWarnLogEnabled()).toBe(true);
  });

  it('returns empty state on corrupt JSON', () => {
    localStorage.setItem('acu_v2_ui_state', '{not json');
    expect(readUiSection('theme')).toBeUndefined();
    writeUiSection('theme', { activeId: 'claude' });
    expect(readUiSection('theme')).toEqual({ activeId: 'claude' });
  });

  it('keeps memory authoritative when localStorage writes throw', () => {
    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });
    writeUiSection('theme', { activeId: 'claude-night' });
    expect(readUiSection('theme')).toEqual({ activeId: 'claude-night' });
    writeUiSection('router', { activePageId: 'dashboard' });
    const theme = readUiSection('theme');
    expect(theme).toEqual({ activeId: 'claude-night' });
    expect(readUiSection('router')).toEqual({ activePageId: 'dashboard' });
    setSpy.mockRestore();
    // Memory remains authoritative after a failed write.
    expect(readUiSection('theme')).toEqual({ activeId: 'claude-night' });
  });
});

describe('theme-engine', () => {
  const baseTokens = () => ({ ...BUILTIN_THEMES[0].tokens });

  it('exposes the 8 built-in themes with default-dark as default and legacy alias', () => {
    expect(BUILTIN_THEMES).toHaveLength(8);
    expect(BUILTIN_THEMES.map((theme) => theme.id)).toEqual([
      'default-light',
      'default-dark',
      'creamy-minimal',
      'jirai-kei',
      'claude',
      'claude-night',
      'mist-blue',
      'midnight',
    ]);
    expect(DEFAULT_THEME_ID).toBe('default-dark');
    expect(LEGACY_THEME_ALIASES['strawberry-dragon']).toBe('creamy-minimal');
    expect(resolveThemeById('strawberry-dragon' as never, [])?.id).toBe('creamy-minimal');
    expect(resolveThemeById('default-dark', [])?.name).toBe('深色');
  });

  it('validates and normalizes imported custom themes', () => {
    const bare = normalizeThemeSource({ name: 'My Theme', colorScheme: 'light', tokens: baseTokens() }, []);
    expect(bare.id).toBe('custom:my-theme');
    expect(bare.name).toBe('My Theme');

    const wrapped = buildThemeFile(bare);
    expect(wrapped.kind).toBe('acu-v2-theme');
    expect(wrapped.version).toBe(1);
    const again = normalizeThemeSource(wrapped, [bare]);
    expect(again.id).toBe(bare.id);
    expect(bare.id).toMatch(/^custom:/);

    const unique = normalizeThemeSource({ name: 'My Theme', colorScheme: 'dark', tokens: baseTokens() }, [bare]);
    expect(unique.id).toBe('custom:my-theme-2');

    expect(isCustomThemeId('custom:abc')).toBe(true);
    expect(isCustomThemeId('custom:a')).toBe(false);
    expect(isCustomThemeId('default-dark')).toBe(false);

    const reject = (tokens: Record<string, unknown>) =>
      expect(() => normalizeThemeSource({ name: 'Bad', colorScheme: 'light', tokens }, [])).toThrow();
    reject({ ...baseTokens(), accent: 'red; color: blue' });
    reject({ ...baseTokens(), accent: 'url(https://evil.test/x)' });
    reject({ ...baseTokens(), accent: '-webkit-image-set(url(x) 1x)' });
    reject({ ...baseTokens(), accent: 'https://evil.test/a.png' });
    reject({ ...baseTokens(), accent: '\\75 rl(x)' });
    reject({ ...baseTokens(), accent: '/* comment */' });
    reject({ ...baseTokens(), accent: 'a'.repeat(241) });
    expect(() => normalizeThemeSource({ kind: 'acu-v2-theme', version: 2, theme: { name: 'x', colorScheme: 'light', tokens: baseTokens() } }, [])).toThrow();
    expect(() => normalizeThemeSource({ name: 'x', colorScheme: 'light', tokens: { bg0: '#fff' } }, [])).toThrow();
  });

  it('sanitizes persisted custom themes, enforces limits and redirects builtin names', () => {
    const custom = (index: number) => ({
      id: `custom:theme-${index}`,
      name: `Theme ${index}`,
      colorScheme: 'dark',
      tokens: baseTokens(),
    });
    const many = Array.from({ length: 30 }, (_, index) => custom(index));
    const { customThemes } = sanitizePersistedThemes(many);
    expect(customThemes).toHaveLength(24);

    const override = {
      id: 'custom:fake-dark',
      name: '深色',
      colorScheme: 'light',
      tokens: baseTokens(),
    };
    const result = sanitizePersistedThemes([override, { id: 'bad-id', name: 'x', colorScheme: 'light', tokens: baseTokens() }]);
    expect(result.customThemes).toHaveLength(0);
    expect(result.builtinOverridesByCustomId['custom:fake-dark']).toBe('default-dark');
  });

  it('resolves effective style themes by object identity', () => {
    for (const style of ['claude', 'minimax', 'astra'] as const) {
      expect(resolveEffectiveTheme(BUILTIN_THEMES[0], {
        uiStyle: style,
        colorMode: 'system',
        systemPrefersDark: true,
      })).toBe(STYLE_THEMES[style].dark);
      expect(resolveEffectiveTheme(BUILTIN_THEMES[1], {
        uiStyle: style,
        colorMode: 'light',
        systemPrefersDark: true,
      })).toBe(STYLE_THEMES[style].light);
    }
    const active = BUILTIN_THEMES[2];
    expect(resolveEffectiveTheme(active, { uiStyle: 'default', colorMode: 'dark', systemPrefersDark: true })).toBe(active);
    expect(hostStyleSkinFor(STYLE_THEMES.claude.dark)).toEqual({ style: 'claude', colorScheme: 'dark' });
    expect(hostStyleSkinFor({ ...STYLE_THEMES.claude.dark, tokens: { ...baseTokens() } })).toBeNull();
  });

  it('injects theme CSS into the host style node and updates root color scheme', () => {
    const root = document.createElement('div');
    root.id = 'acu-app-v2';
    document.body.appendChild(root);
    const theme = BUILTIN_THEMES.find((item) => item.id === 'midnight')!;
    applyTheme(theme);

    const style = document.getElementById(THEME_STYLE_NODE_ID) as HTMLStyleElement;
    expect(style).not.toBeNull();
    expect(style.hasAttribute('data-ub-theme')).toBe(true);
    expect(style.textContent).toContain('#acu-app-v2');
    expect(style.textContent).toContain('.acu-host-surface');
    expect(style.textContent).toContain('--acu-bg-0: #0F1020;');
    expect(style.textContent).toContain('--acu-font-ui:');
    expect(style.textContent).toContain('::-webkit-scrollbar');
    expect(root.style.colorScheme).toBe('dark');
  });

  it('applies UI scale appearance tokens and root markers', () => {
    const root = document.createElement('div');
    root.id = 'acu-app-v2';
    document.body.appendChild(root);
    applyAppearance({ value: '110', cssScale: '1.1' });
    const style = document.getElementById(APPEARANCE_STYLE_NODE_ID) as HTMLStyleElement;
    expect(style.textContent).toContain('--acu-ui-scale: 1.1;');
    expect(style.textContent).toContain('--acu-space-4: 17.6px;');
    const firstContent = style.textContent;
    applyAppearance({ value: '110', cssScale: '1.1' });
    expect(style.textContent).toBe(firstContent);
    expect(root.style.getPropertyValue('--acu-ui-scale')).toBe('1.1');
    expect(root.getAttribute('data-acu-ui-scale')).toBe('110');
  });

  it('applies and clears host skins in dedicated style nodes', () => {
    applyHostStyleSkin({ style: 'claude', colorScheme: 'dark' });
    expect(document.getElementById(HOST_SKIN_NODE_IDS.claude)?.textContent).toContain('Claude 风格');
    expect(document.getElementById(HOST_SKIN_NODE_IDS.minimax)).toBeNull();
    applyHostStyleSkin({ style: 'astra', colorScheme: 'light' });
    expect(document.getElementById(HOST_SKIN_NODE_IDS.claude)?.textContent).toBe('');
    expect(document.getElementById(HOST_SKIN_NODE_IDS.astra)?.textContent).toContain('#A57A34');
    applyHostStyleSkin(null);
    expect(document.getElementById(HOST_SKIN_NODE_IDS.astra)?.textContent).toBe('');
  });

  it('applies the persisted effective theme to host surfaces', () => {
    localStorage.setItem('acu_v2_ui_state', JSON.stringify({
      theme: { activeId: 'midnight' },
      appearance: { uiStyle: 'default', claudeColorMode: 'system' },
    }));
    applySavedThemeToHostSurfaces();
    const style = document.getElementById(THEME_STYLE_NODE_ID) as HTMLStyleElement;
    expect(style.textContent).toContain('--acu-bg-0: #0F1020;');
    expect(readPersistedEffectiveTheme(window).id).toBe('midnight');
  });

  it('subscribes and unsubscribes to system color scheme changes', () => {
    const listeners: Array<(event: { matches: boolean }) => void> = [];
    const win = {
      matchMedia: () => ({
        matches: false,
        addEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => listeners.push(listener),
        removeEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => {
          const index = listeners.indexOf(listener);
          if (index >= 0) listeners.splice(index, 1);
        },
      }),
    } as unknown as Window;
    const onChange = vi.fn();
    const stop = watchSystemColorScheme(win, onChange);
    listeners[0]({ matches: true });
    expect(onChange).toHaveBeenCalledWith(true);
    stop();
    expect(listeners).toHaveLength(0);
  });
});

describe('build-badge', () => {
  it('installs a hidden badge and toggles its visibility', () => {
    expect(readBuildStamp()).toBe('dev');
    expect(installBuildBadge()).toBe(true);
    expect(installBuildBadge()).toBe(true);
    const badge = document.getElementById(BUILD_BADGE_ELEMENT_ID) as HTMLElement;
    expect(badge).not.toBeNull();
    expect(badge.textContent).toContain('UnbirthDB');
    expect(badge.textContent).toContain('dev');
    expect(badge.style.display).toBe('none');
    setBuildBadgeVisible(true);
    expect(badge.style.display).toBe('');
    setBuildBadgeVisible(false);
    expect(badge.style.display).toBe('none');
    removeBuildBadge();
    expect(document.getElementById(BUILD_BADGE_ELEMENT_ID)).toBeNull();
  });
});

describe('menu-button', () => {
  it('injects the menu entry into #extensionsMenu with the expected structure', () => {
    const menu = document.createElement('div');
    menu.id = 'extensionsMenu';
    document.body.appendChild(menu);

    registerMenuButton();
    const container = document.getElementById('acu-v2-menu-container');
    const item = document.getElementById('acu-v2-menu-item');
    expect(container).not.toBeNull();
    expect(menu.contains(container)).toBe(true);
    expect(container?.className).toBe('extension_container interactable');
    expect(item?.className).toBe('list-group-item flex-container flexGap5 interactable');
    expect(item?.title).toBe('打开 UnbirthDB');
    expect(item?.querySelector('.fa-database.extensionsMenuExtensionButton')).not.toBeNull();
    expect(item?.textContent).toContain('UnbirthDB');

    // Idempotent re-registration does not create a second container.
    registerMenuButton();
    expect(document.querySelectorAll('#acu-v2-menu-container')).toHaveLength(1);
  });

  it('injects when #extensionsMenu is appended later (MutationObserver)', async () => {
    registerMenuButton();
    expect(document.getElementById('acu-v2-menu-container')).toBeNull();
    const menu = document.createElement('div');
    menu.id = 'extensionsMenu';
    document.body.appendChild(menu);
    await flushMicrotasks();
    expect(menu.querySelector('#acu-v2-menu-container')).not.toBeNull();
  });

  it('calls onOpen on click and closes a visible host menu first', async () => {
    vi.useFakeTimers();
    const menu = document.createElement('div');
    menu.id = 'extensionsMenu';
    const menuButton = document.createElement('button');
    menuButton.id = 'extensionsMenuButton';
    const buttonClick = vi.spyOn(menuButton, 'click');
    document.body.append(menu, menuButton);

    const onOpen = vi.fn();
    registerMenuButton({ onOpen });
    const item = document.getElementById('acu-v2-menu-item') as HTMLElement;
    item.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(200);
    expect(buttonClick).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('falls back beside #leftSendForm after polling and cleans up on reset', async () => {
    vi.useFakeTimers();
    const form = document.createElement('form');
    form.id = 'leftSendForm';
    document.body.appendChild(form);

    registerMenuButton();
    expect(document.getElementById('acu-v2-menu-container')).toBeNull();
    await vi.advanceTimersByTimeAsync(6 * 2000 + 500);

    const container = document.getElementById('acu-v2-menu-container');
    expect(container).not.toBeNull();
    expect(container?.previousElementSibling?.id).toBe('leftSendForm');

    resetMenuButtonForTests();
    expect(document.getElementById('acu-v2-menu-container')).toBeNull();
  });
});

describe('toast-bus', () => {
  it('pushes toasts, dedupes within the cooldown window, and auto-dismisses', () => {
    vi.useFakeTimers();
    const first = showToast('info', 'hello');
    expect(first).not.toBeNull();
    expect(showToast('info', 'hello')).toBeNull();
    expect(useToastState().toasts.value).toHaveLength(1);

    vi.advanceTimersByTime(TOAST_DEDUPE_WINDOW_MS + 10);
    expect(showToast('info', 'hello')).not.toBeNull();
    expect(useToastState().toasts.value).toHaveLength(2);

    vi.advanceTimersByTime(2600);
    expect(useToastState().toasts.value).toHaveLength(0);

    const id = showToast({ kind: 'success', text: 'saved' });
    expect(id).not.toBeNull();
    dismissToast(id!);
    expect(toastBus.toasts.value).toHaveLength(0);
  });

  it('honors mute rules while allowing errors, unmuteable toasts and actions', () => {
    setToastMuteProvider(() => true);
    expect(showToast('info', 'muted info')).toBeNull();
    expect(showToast('success', 'muted success')).toBeNull();
    expect(showToast('error', 'visible error')).not.toBeNull();
    expect(showToast('info', 'important', { muteable: false })).not.toBeNull();
    expect(showToast('info', 'action', { action: { label: 'Go', onClick: () => {} } })).not.toBeNull();
    clearToasts();
    expect(useToastState().toasts.value).toHaveLength(0);
  });

  it('renders host-surface toasts with safe text nodes and routes showUiToast', () => {
    vi.useFakeTimers();
    installHostToastRenderer();
    expect(showHostSurfaceToast({ kind: 'warning', text: '<b>not html</b>' })).toBe(true);
    const toast = document.querySelector('.acu-host-surface .acu-toast.acu-toast--warning');
    expect(toast).not.toBeNull();
    expect(toast?.querySelector('b')).toBeNull();
    expect(toast?.textContent).toContain('<b>not html</b>');

    showUiToast({ kind: 'error', text: 'ui toast' });
    expect(document.querySelectorAll('.acu-host-surface .acu-toast--error')).toHaveLength(1);

    vi.advanceTimersByTime(5000);
    expect(document.querySelectorAll('.acu-host-surface .acu-toast')).toHaveLength(0);
  });

  it('resolves confirm requests through the reactive queue', async () => {
    const state = useConfirmState();
    const firstPromise = requestConfirm({ title: 'One', message: 'first' });
    const secondPromise = requestConfirm({ title: 'Two', message: 'second' });
    expect(state.queue.value).toHaveLength(2);
    expect(state.active.value?.title).toBe('One');
    expect(state.pendingCount.value).toBe(2);

    expect(resolveConfirm(state.active.value!.id, true)).toBe(true);
    expect(state.active.value?.title).toBe('Two');
    await expect(firstPromise).resolves.toBe(true);

    expect(resolveConfirm(state.active.value!.id, false)).toBe(true);
    await expect(secondPromise).resolves.toBe(false);
    expect(state.active.value).toBeNull();
    expect(resolveConfirm('missing', true)).toBe(false);
  });

  it('reset clears pending confirmations as rejected and clears host DOM', async () => {
    const pending = requestConfirm({ title: 'Pending', message: 'x' });
    showHostSurfaceToast({ kind: 'info', text: 'bye' });
    resetToastBusForTests();
    await expect(pending).resolves.toBe(false);
    expect(document.querySelector('.acu-host-surface .acu-toast')).toBeNull();
    expect(useToastState().toasts.value).toHaveLength(0);
  });
});
