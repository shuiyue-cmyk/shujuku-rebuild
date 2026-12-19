/**
 * router-store.test — pageRegistry 行为、可见性过滤、持久化、close 行为
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const STORAGE_KEY = 'acu_v2_ui_state';

type RouterStoreModule = typeof import('../../../src/presentation-v2/stores/router-store');
type PageRegistryModule = typeof import('../../../src/presentation-v2/router/page-registry');
type RootShellModule = typeof import('../../../src/presentation-v2/stores/root-shell-store');
type PiniaModule = typeof import('pinia');

async function freshImport(): Promise<{
  router: RouterStoreModule;
  registry: PageRegistryModule;
  rootShell: RootShellModule;
  pinia: PiniaModule;
}> {
  vi.resetModules();
  const pinia = await import('pinia');
  const router = await import('../../../src/presentation-v2/stores/router-store');
  const registry = await import('../../../src/presentation-v2/router/page-registry');
  const rootShell = await import('../../../src/presentation-v2/stores/root-shell-store');
  return { router, registry, rootShell, pinia };
}

function persistAdvancedMode(activePageId?: string): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify({
    uiMode: { mode: 'advanced' },
    ...(activePageId ? { router: { activePageId } } : {}),
  }));
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  localStorage.clear();
});

describe('router-store · pageRegistry 基线', () => {

  it('一级页名称与分组顺序符合手动触发 / 配置归属', async () => {
    const m = await freshImport();
    m.pinia.setActivePinia(m.pinia.createPinia());
    const r = m.router.useRouterStore();

    expect(r.pageRegistry.map(p => [p.id, p.title, p.group])).toEqual([
      ['basic-config', '基础配置', 'overview'],
      ['dashboard', '仪表盘', 'overview'],
      ['form-fill', '填表工作台', 'config'],
      ['table', '填表规则', 'config'],
      ['plot', '剧情推进', 'config'],
      ['decision-recall', '纪要召回', 'config'],
      ['agent', 'Agent', 'config'],
      ['api', 'API', 'config'],
      ['continuation', '智能续写', 'feature'],
      ['vector-index', '交火模式', 'feature'],
      ['content-replace', '正文替换', 'feature'],
      ['token-savings', 'Token 节省', 'feature'],
      ['data-mgmt', '数据管理', 'tool'],
      ['advanced-tools', '高级工具', 'tool'],
      ['ai-support', 'AI 客服', 'tool'],
      ['developer', '开发者选项', 'developer'],
    ]);
  });
});

describe('router-store · 基础模式默认可见性', () => {
  it('未持久化时默认进入基础配置页，sidebar 显示基础配置与 AI 客服同列', async () => {
    const m = await freshImport();
    m.pinia.setActivePinia(m.pinia.createPinia());
    const r = m.router.useRouterStore();
    expect(r.activePageId).toBe('basic-config');
    expect(r.visiblePages.map(p => p.id)).toEqual(['basic-config', 'ai-support']);
    expect(r.visiblePagesByGroup.overview.map(p => p.id)).toEqual(['basic-config', 'ai-support']);
    expect(r.visiblePagesByGroup.tool).toEqual([]);
  });

  it('基础模式拒绝切到高手模式页面', async () => {
    const m = await freshImport();
    m.pinia.setActivePinia(m.pinia.createPinia());
    const r = m.router.useRouterStore();
    r.setActivePage('api');
    expect(r.activePageId).toBe('basic-config');
  });
});

describe('router-store · 高手模式可见性', () => {

  it('R10B-20：syncFeatureGatesFromSettings 按设置权威源刷新功能页入口，当前页被隐藏时收回', async () => {
    persistAdvancedMode('plot');
    const m = await freshImport();
    const state = await import('../../../src/service/runtime/state-manager');
    state._set_settings_ACU({ ...state.settings_ACU, plotSettings: { ...(state.settings_ACU.plotSettings || {}), enabled: true } });
    m.pinia.setActivePinia(m.pinia.createPinia());
    const r = m.router.useRouterStore();
    expect(r.activePageId).toBe('plot');

    // 别的途径（导入设置 / 恢复默认 / 外部 API）把剧情推进关了
    state.settings_ACU.plotSettings.enabled = false;
    r.syncFeatureGatesFromSettings();

    expect(r.visiblePages.map(p => p.id)).not.toContain('plot');
    expect(r.activePageId).not.toBe('plot');
  });

  it('决策召回页随总开关显隐；单独召回时剧情推进入口灰显、替换剧情推进的任务时恢复', async () => {
    persistAdvancedMode('dashboard');
    const m = await freshImport();
    const state = await import('../../../src/service/runtime/state-manager');
    state._set_settings_ACU({
      ...state.settings_ACU,
      plotSettings: { ...(state.settings_ACU.plotSettings || {}), enabled: true },
      decisionRecallSettings: { enabled: false, mode: 'standalone' },
    });
    m.pinia.setActivePinia(m.pinia.createPinia());
    const r = m.router.useRouterStore();
    const pausedFlag = m.registry.FEATURE_FLAG_PLOT_PAUSED;
    expect(r.visiblePages.map(p => p.id)).not.toContain('decision-recall');
    expect(r.featureGates[pausedFlag]).toBe(false);

    state.settings_ACU.decisionRecallSettings.enabled = true;
    r.syncFeatureGatesFromSettings();
    expect(r.visiblePages.map(p => p.id)).toContain('decision-recall');
    // 剧情推进入口仍在，只是灰显
    expect(r.visiblePages.map(p => p.id)).toContain('plot');
    expect(r.featureGates[pausedFlag]).toBe(true);

    state.settings_ACU.decisionRecallSettings.mode = 'plot_task';
    r.syncFeatureGatesFromSettings();
    expect(r.visiblePages.map(p => p.id)).toContain('decision-recall');
    expect(r.featureGates[pausedFlag]).toBe(false);
  });

  it('初始化时正文替换用户偏好为开，显示正文替换页', async () => {
    persistAdvancedMode();
    const m = await freshImport();
    const state = await import('../../../src/service/runtime/state-manager');
    state._set_settings_ACU({
      ...state.settings_ACU,
      contentOptimizationSettings: {
        ...(state.settings_ACU.contentOptimizationSettings || {}),
        enabled: true,
        enabledSwitchTouched: true,
        enabledPreference: true,
      },
    });
    m.pinia.setActivePinia(m.pinia.createPinia());

    const r = m.router.useRouterStore();

    expect(r.visiblePages.map(p => p.id)).toContain('content-replace');
    expect(state.settings_ACU.contentOptimizationSettings?.enabled).toBe(true);
  });

  it('初始化时 enabled 已置位（旧版本迁移数据）时保留正文替换页可见', async () => {
    persistAdvancedMode();
    const m = await freshImport();
    const state = await import('../../../src/service/runtime/state-manager');
    state._set_settings_ACU({
      ...state.settings_ACU,
      contentOptimizationSettings: {
        ...(state.settings_ACU.contentOptimizationSettings || {}),
        enabled: true,
      },
    });
    m.pinia.setActivePinia(m.pinia.createPinia());

    const r = m.router.useRouterStore();

    expect(r.visiblePages.map(p => p.id)).toContain('content-replace');
    expect(state.settings_ACU.contentOptimizationSettings?.enabled).toBe(true);
  });

  it('交火模式、正文替换都关闭时功能分组只剩智能续写', async () => {
    persistAdvancedMode();
    const m = await freshImport();
    const state = await import('../../../src/service/runtime/state-manager');
    state._set_settings_ACU({
      ...state.settings_ACU,
      summaryVectorIndexModeDefault: false,
      contentOptimizationSettings: {
        ...(state.settings_ACU.contentOptimizationSettings || {}),
        enabled: false,
      },
    });
    m.pinia.setActivePinia(m.pinia.createPinia());
    const r = m.router.useRouterStore();

    expect(r.visiblePagesByGroup.feature.map((p: any) => p.id)).toEqual(['continuation']);
    expect(r.visiblePages.map(p => p.id)).not.toContain('vector-index');
    expect(r.visiblePages.map(p => p.id)).not.toContain('content-replace');
  });

  it('developer 一级页随 developerOptionsEnabled 切换可见性（plan §D24）', async () => {
    persistAdvancedMode();
    const m = await freshImport();
    m.pinia.setActivePinia(m.pinia.createPinia());
    const r = m.router.useRouterStore();
    const devOptions = (await import('../../../src/presentation-v2/stores/dev-options-store')).useDevOptionsStore();

    expect(r.visiblePages.map(p => p.id)).not.toContain('developer');
    devOptions.setDeveloperOptionsEnabled(true);
    expect(r.visiblePages.map(p => p.id)).toContain('developer');
    devOptions.setDeveloperOptionsEnabled(false);
    expect(r.visiblePages.map(p => p.id)).not.toContain('developer');
  });
});

describe('router-store · 切页 + 持久化', () => {
  it('冷启动不恢复智能续写页，但仍允许用户主动进入', async () => {
    persistAdvancedMode('continuation');
    const m = await freshImport();
    m.pinia.setActivePinia(m.pinia.createPinia());
    const r = m.router.useRouterStore();
    expect(r.activePageId).toBe('dashboard');
    r.setActivePage('continuation');
    expect(r.activePageId).toBe('continuation');
  });

  it('未持久化时默认页是 basic-config', async () => {
    const m = await freshImport();
    m.pinia.setActivePinia(m.pinia.createPinia());
    const r = m.router.useRouterStore();
    expect(r.activePageId).toBe('basic-config');
  });

  it('高手模式未持久化路由时默认页是 dashboard', async () => {
    persistAdvancedMode();
    const m = await freshImport();
    m.pinia.setActivePinia(m.pinia.createPinia());
    const r = m.router.useRouterStore();
    expect(r.activePageId).toBe('dashboard');
  });

  it('localStorage 中已有合法 id 时使用持久化值', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ uiMode: { mode: 'advanced' }, router: { activePageId: 'plot' } }));
    const m = await freshImport();
    m.pinia.setActivePinia(m.pinia.createPinia());
    const r = m.router.useRouterStore();
    expect(r.activePageId).toBe('plot');
  });

  it('旧 SQL 控制台持久化路由会迁移到高级工具', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ uiMode: { mode: 'advanced' }, router: { activePageId: 'sql-console' } }));
    const m = await freshImport();
    const state = await import('../../../src/service/runtime/state-manager');
    state._set_settings_ACU({ ...state.settings_ACU, storageMode: 'sqlite' });
    m.pinia.setActivePinia(m.pinia.createPinia());

    const r = m.router.useRouterStore();

    expect(r.activePageId).toBe('advanced-tools');
  });

  it('旧运行日志持久化路由会迁移到高级工具', async () => {
    persistAdvancedMode('log-viewer');
    const m = await freshImport();
    m.pinia.setActivePinia(m.pinia.createPinia());
    const r = m.router.useRouterStore();
    expect(r.activePageId).toBe('advanced-tools');
  });

  it('未知 id 落回默认页', async () => {
    persistAdvancedMode('no-such-page');
    const m = await freshImport();
    m.pinia.setActivePinia(m.pinia.createPinia());
    const r = m.router.useRouterStore();
    expect(r.activePageId).toBe('dashboard');
  });

  it('setActivePage 写入 localStorage', async () => {
    persistAdvancedMode();
    const m = await freshImport();
    m.pinia.setActivePinia(m.pinia.createPinia());
    const r = m.router.useRouterStore();
    r.setActivePage('data-mgmt');
    expect(r.activePageId).toBe('data-mgmt');
    const persisted = JSON.parse(localStorage.getItem(STORAGE_KEY)!);
    expect(persisted.router.activePageId).toBe('data-mgmt');
  });

  it('剧情推进与交火模式按功能开关控制一级页可见性', async () => {
    persistAdvancedMode();
    const m = await freshImport();
    m.pinia.setActivePinia(m.pinia.createPinia());
    const r = m.router.useRouterStore();

    expect(r.visiblePagesByGroup.config.map(p => p.id)).toContain('plot');
    expect(r.visiblePages.map(p => p.id)).not.toContain('vector-index');

    r.setFeatureGate(m.registry.FEATURE_GATE_PLOT, false);
    expect(r.visiblePages.map(p => p.id)).not.toContain('plot');
    r.setActivePage('plot');
    expect(r.activePageId).toBe('dashboard');

    r.setFeatureGate(m.registry.FEATURE_GATE_VECTOR_INDEX, true);
    expect(r.visiblePages.map(p => p.id)).toContain('vector-index');
  });

  it('setActivePage 拒绝切到不可见页', async () => {
    persistAdvancedMode();
    const m = await freshImport();
    m.pinia.setActivePinia(m.pinia.createPinia());
    const r = m.router.useRouterStore();
    r.setActivePage('advanced-tools');
    expect(r.activePageId).toBe('advanced-tools');
    r.setActivePage('sql-console');
    expect(r.activePageId).toBe('advanced-tools'); // 旧 id 兼容迁移
  });

});

describe('root-shell-store · close 行为（P0-6）', () => {
  it('requestOpenRefresh 累加打开刷新 tick', async () => {
    const m = await freshImport();
    m.pinia.setActivePinia(m.pinia.createPinia());
    const shell = m.rootShell.useRootShellStore();
    expect(shell.openRefreshTick).toBe(0);
    shell.requestOpenRefresh();
    shell.requestOpenRefresh();
    expect(shell.openRefreshTick).toBe(2);
  });

  it('requestScrollReset 累加 tick', async () => {
    const m = await freshImport();
    m.pinia.setActivePinia(m.pinia.createPinia());
    const shell = m.rootShell.useRootShellStore();
    expect(shell.scrollResetTick).toBe(0);
    shell.requestScrollReset();
    shell.requestScrollReset();
    expect(shell.scrollResetTick).toBe(2);
  });
});
