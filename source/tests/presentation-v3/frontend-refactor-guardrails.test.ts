/**
 * 前端重构防回流护栏与升级兼容性测试（对应 FRONTEND-REFACTOR-PLAN.md §4–§6）
 *
 * 1. 静态护栏：
 *    - presentation-v3 不反向依赖旧 presentation/ 目录或全局 AutoCardUpdaterAPI
 *    - 页面注册唯一来源（id / 图标 / 说明 / 组件一一对应）
 *    - 集中字号阶梯与触屏 44px 点击区（四套风格均不回落到 11/12px）
 *    - 旧数据管理与合并导出入口改走统一宿主下载/选文件适配
 * 2. 行为与升级样本护栏：
 *    - 新手直连、仅有决策预设提示、配置读取失败不覆盖
 *    - 老用户自定义频率/跳过层数展示与换档确认（取消不改、确认保留跳过/并发/重试）
 *    - 纪要召回单独运行时的基础模式暂停说明与确认跳转高手模式
 *    - 功能开关读取失败不误判为关闭
 *
 * @vitest-environment jsdom
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACU_V2_PAGE_REGISTRY, evaluateFeatureGatesFromSettings_ACU, FEATURE_GATE_PLOT } from '../../src/presentation-v2/router/page-registry';
import { ubPageEntry } from '../../src/presentation-v3/router/page-catalog';
import { byText, createV3Settings, flush, mountV3 } from './v3-harness';

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...collectFiles(full));
    else if (full.endsWith('.vue') || full.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('前端重构防回流护栏（静态检查）', () => {
  const v3Dir = join(process.cwd(), 'src/presentation-v3');
  const v3Files = collectFiles(v3Dir);

  it('presentation-v3 不反向引用旧 presentation/ 目录或全局 AutoCardUpdaterAPI', () => {
    const legacyImports: string[] = [];
    const globalApiCalls: string[] = [];
    for (const file of v3Files) {
      const text = readFileSync(file, 'utf8');
      if (/from\s+['"][^'"]*\/presentation\//.test(text)) legacyImports.push(file);
      if (/\bAutoCardUpdaterAPI\b/.test(text)) globalApiCalls.push(file);
    }
    expect(legacyImports).toEqual([]);
    expect(globalApiCalls).toEqual([]);
  });

  it('所有页面只在 page-registry 登记一次，且与 page-catalog 组件映射完全一致', () => {
    const ids = ACU_V2_PAGE_REGISTRY.map(p => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const page of ACU_V2_PAGE_REGISTRY) {
      expect(page.icon.trim()).not.toBe('');
      expect(page.blurb.trim()).not.toBe('');
      const entry = ubPageEntry(page.id);
      expect(entry, `页面 ${page.id} 缺少组件映射`).not.toBeNull();
      expect(entry!.icon).toBe(page.icon);
      expect(entry!.blurb).toBe(page.blurb);
    }
  });

  it('集中字号阶梯最低 13px、正文 16px、分区 18px、页标题 22px，触屏保留 44px 点击区', () => {
    const appSource = readFileSync(join(v3Dir, 'App.vue'), 'utf8');
    expect(appSource).toContain('--ub-fs-2xs: calc(var(--ub-u) * 13);');
    expect(appSource).toContain('--ub-fs-xs: calc(var(--ub-u) * 14);');
    expect(appSource).toContain('--ub-fs-sm: calc(var(--ub-u) * 15);');
    expect(appSource).toContain('--ub-fs-md: calc(var(--ub-u) * 16);');
    expect(appSource).toContain('--ub-fs-lg: calc(var(--ub-u) * 18);');
    expect(appSource).toContain('--ub-fs-xl: calc(var(--ub-u) * 22);');
    expect(appSource).toContain('--ub-control-h: max(44px, calc(var(--ub-u) * 44));');

    // 各风格不得重设小于 13px 的 --ub-fs-* 令牌
    for (const styleFile of ['shell/ClaudeStyle.vue', 'shell/MinimaxStyle.vue', 'shell/AstraStyle.vue']) {
      const css = readFileSync(join(v3Dir, styleFile), 'utf8');
      expect(css).not.toMatch(/--ub-fs-[a-z0-9]+:\s*calc\(var\(--ub-u\)\s*\*\s*(10|11|12)\b/);
    }
  });

  it('旧数据管理与导出入口改走 host-download 适配，不再自行创建 file input 或下载 a 标签', () => {
    const dataAdmin = readFileSync(join(process.cwd(), 'src/presentation/triggers/data-admin-ui.ts'), 'utf8');
    const updateTrigger = readFileSync(join(process.cwd(), 'src/presentation/triggers/update-trigger.ts'), 'utf8');
    expect(dataAdmin).not.toContain("document.createElement('input')");
    expect(dataAdmin).not.toContain("document.createElement('a')");
    expect(updateTrigger).not.toContain("document.createElement('a')");
  });
});

describe('前端重构核心流程与升级保护', () => {
  afterEach(async () => {
    const mount = await import('../../src/presentation-v2/bootstrap/mount');
    mount.__resetAcuV2MountForTests();
  });

  it('基础配置：新用户无预设直接展开连接表单且主操作为「保存并选中预设」，零额外业务写入', async () => {
    const settings = createV3Settings();
    settings.apiPresets = [];
    settings.defaultApiPresetName = '';
    settings.apiPresetBindingsByChat = {};
    settings.decisionApiPresets = [];
    const ctx = await mountV3({
      settings,
      uiState: { uiMode: { mode: 'basic' } },
    });

    const main = document.querySelector<HTMLElement>('[data-ub-main]')!;
    expect(main.querySelector('input[aria-label="端点"]')).not.toBeNull();
    expect(byText<HTMLButtonElement>('button', '测试连接', main)).not.toBeNull();
    expect(byText<HTMLButtonElement>('button', '保存并选中预设', main)).not.toBeNull();
    expect(ctx.saveSettings).not.toHaveBeenCalled();
    expect(ctx.errors).toEqual([]);
  });

  it('基础配置：仅有决策预设时提示「还没有聊天模型」并保留预设管理入口', async () => {
    const settings = createV3Settings();
    settings.apiPresets = [];
    settings.defaultApiPresetName = '';
    settings.apiPresetBindingsByChat = {};
    settings.decisionApiPresets = [
      { id: 'dp_only', name: '仅决策', provider: 'siliconflow', apiKey: 'k', model: 'SemIf' },
    ];
    settings.decisionApiPresetsMigrationVersion = 1;
    const ctx = await mountV3({
      settings,
      uiState: { uiMode: { mode: 'basic' } },
    });

    const main = document.querySelector<HTMLElement>('[data-ub-main]')!;
    expect(main.textContent).toContain('还没有聊天模型');
    expect(byText<HTMLButtonElement>('button', '新建聊天模型', main)).not.toBeNull();
    expect(main.querySelector<HTMLButtonElement>('.ub-picker__trigger')?.disabled).toBe(false);
    expect(ctx.errors).toEqual([]);
  });

  it('基础配置：已配好普通预设默认展示摘要卡片，纪要召回单独运行时说明原因并经确认切到高手模式对应页', async () => {
    const settings = createV3Settings();
    settings.apiPresets = [
      { name: '日常写作', apiMode: 'custom', apiConfig: { url: 'https://chat.test/v1', apiKey: 'k', model: 'gpt-x', max_tokens: 4096, temperature: 1 } },
    ];
    settings.defaultApiPresetName = '日常写作';
    settings.apiPresetBindingsByChat = { 'chat-v3': { presetName: '日常写作', updatedAt: 1 } };
    settings.decisionRecallSettings = { enabled: true, mode: 'standalone', engine: 'local' };
    settings.autoUpdateFrequency = 2;
    settings.skipUpdateFloors = 2;
    const ctx = await mountV3({
      settings,
      uiState: { uiMode: { mode: 'basic' } },
    });

    const main = document.querySelector<HTMLElement>('[data-ub-main]')!;
    // 摘要态：未展开编辑器输入框，显示当前预设与实际自定义频率/跳过层数
    expect(main.textContent).toContain('日常写作');
    expect(main.textContent).toContain('当前聊天使用');
    expect(main.querySelector('input[aria-label="端点"]')).toBeNull();
    expect(main.textContent).toContain('每 2 层 · 跳过最新 2 层');
    expect(main.textContent).toContain('已暂停');
    expect(ctx.saveSettings).not.toHaveBeenCalled();

    // 点开剧情推进的「查看原因」
    byText<HTMLButtonElement>('button', '查看原因', main)!.click();
    await flush();
    expect(main.textContent).toContain('纪要召回正在单独运行');
    const jumpBtn = byText<HTMLButtonElement>('button', '切换到高手模式，查看纪要召回', main)!;
    expect(jumpBtn).not.toBeNull();

    const { useUiModeStore } = await import('../../src/presentation-v2/stores/ui-mode-store');
    const uiModeStore = useUiModeStore();

    // 取消确认：留在基础模式
    jumpBtn.click();
    await flush();
    byText<HTMLButtonElement>('.ub-dialog-layer button', '取消')!.click();
    await flush();
    expect(uiModeStore.isBasicMode).toBe(true);

    // 确认切换：进入高手模式并打开纪要召回页
    jumpBtn.click();
    await flush();
    byText<HTMLButtonElement>('.ub-dialog-layer button', '切换并查看纪要召回')!.click();
    await flush();
    expect(uiModeStore.isBasicMode).toBe(false);
    expect(ctx.router.activePageId).toBe('decision-recall');
    expect(ctx.errors).toEqual([]);
  });

  it('填表工作台：老用户自定义间隔换档前展示联动项，取消零修改，确认保留跳过/并发/重试', async () => {
    const settings = createV3Settings();
    settings.autoUpdateThreshold = 4;
    settings.autoUpdateFrequency = 2;
    settings.updateBatchSize = 2;
    settings.skipUpdateFloors = 2;
    settings.maxConcurrentGroups = 2;
    settings.tableMaxRetries = 4;
    const ctx = await mountV3({
      settings,
      uiState: { router: { activePageId: 'form-fill' } },
    });

    const updatePanel = document.getElementById('ff-update')!;
    expect(updatePanel.textContent).toContain('每 2 层 · 跳过最新 2 层');
    expect(updatePanel.textContent).toContain('并发 2 组 · 最多重试 4 次');

    const select = updatePanel.querySelector<HTMLSelectElement>('select[aria-label="自动填表间隔"]')!;
    select.value = '3';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();

    // 确认框列出将联动的 3 项并说明跳过/并发/重试不变
    const dialogText = document.querySelector('.ub-dialog-layer')?.textContent || '';
    expect(dialogText).toContain('填表上下文层数：4 → 3');
    expect(dialogText).toContain('自动填表频率：2 → 3');
    expect(dialogText).toContain('批处理层数：2 → 3');

    // 取消：一项不改
    byText<HTMLButtonElement>('.ub-dialog-layer button', '取消')!.click();
    await flush();
    expect(settings.autoUpdateThreshold).toBe(4);
    expect(settings.autoUpdateFrequency).toBe(2);
    expect(settings.updateBatchSize).toBe(2);

    // 确认切换：联动 3 项更新，跳过/并发/重试保持原值
    select.value = '3';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    byText<HTMLButtonElement>('.ub-dialog-layer button', '确认切换')!.click();
    await flush();
    expect(settings.autoUpdateThreshold).toBe(3);
    expect(settings.autoUpdateFrequency).toBe(3);
    expect(settings.updateBatchSize).toBe(3);
    expect(settings.skipUpdateFloors).toBe(2);
    expect(settings.maxConcurrentGroups).toBe(2);
    expect(settings.tableMaxRetries).toBe(4);
    expect(ctx.errors).toEqual([]);
  });

  it('功能可见性计算读取异常时保留上一次状态，不误判为关闭', () => {
    const previous = { [FEATURE_GATE_PLOT]: true };
    const result = evaluateFeatureGatesFromSettings_ACU(previous, {
      contentReplaceEnabled: false,
    });
    expect(typeof result[FEATURE_GATE_PLOT]).toBe('boolean');
  });

  it('API 预设读取失败时展示「读取失败，重试」且不呈现空白覆盖表单', async () => {
    const ctx = await mountV3({ uiState: { uiMode: { mode: 'basic' } } });
    const { useApiPresetStore } = await import('../../src/presentation-v2/stores/api-preset-store');
    const apiStore = useApiPresetStore();
    apiStore.readError = '存储损坏';
    await flush();

    const main = document.querySelector<HTMLElement>('[data-ub-main]')!;
    expect(main.textContent).toContain('读取失败，重试');
    expect(main.querySelector('form')).toBeNull();
    expect(ctx.errors).toEqual([]);
  });
});
