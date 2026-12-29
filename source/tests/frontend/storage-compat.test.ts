// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { ACU_V2_STORAGE_KEY } from '../../src/shared/v2-ui-state';
import { readAllUiState, resetFrontendStorageForTests } from '../../src/frontend/state/storage';
import { useFrontendAppearanceStore } from '../../src/frontend/state/appearance-store';
import { useFrontendUiStore } from '../../src/frontend/state/ui-store';

describe('旧 UI 偏好存储兼容', () => {
  beforeEach(() => {
    resetFrontendStorageForTests();
    setActivePinia(createPinia());
  });

  it('读写外观、主题和模式时保留旧版未映射字段', () => {
    window.localStorage.setItem(ACU_V2_STORAGE_KEY, JSON.stringify({
      appearance: {
        uiScale: '110',
        uiStyle: 'claude',
        liquidGlass: true,
        claudeColorMode: 'dark',
        railCollapsed: true,
        claudeStyleSuggested: true,
      },
      theme: {
        activeId: 'strawberry-dragon',
        customThemes: [],
      },
      router: {
        activePageId: 'form-fill',
      },
    }));

    setActivePinia(createPinia());
    const appearance = useFrontendAppearanceStore();
    const ui = useFrontendUiStore();

    expect(appearance.uiScale).toBe('110');
    expect(appearance.uiStyle).toBe('claude');
    expect(appearance.liquidGlass).toBe(true);
    expect(appearance.colorMode).toBe('dark');
    // 旧别名兼容
    expect(appearance.activeThemeId).toBe('creamy-minimal');

    appearance.setUiScale('125');
    appearance.setColorMode('light');
    ui.setMode('advanced');
    ui.navigate('tables');

    const persisted = readAllUiState() as Record<string, any>;
    expect(persisted.appearance.uiScale).toBe('125');
    expect(persisted.appearance.claudeColorMode).toBe('light');
    expect(persisted.appearance.railCollapsed).toBe(true);
    expect(persisted.appearance.claudeStyleSuggested).toBe(true);
    expect(persisted.router.activePageId).toBe('form-fill');
    expect(persisted.uiMode.mode).toBe('advanced');
  });
});
