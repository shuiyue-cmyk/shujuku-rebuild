/**
 * DecisionRecallPage / PlotPage — 决策召回总开关不动剧情推进开关、侧栏显隐与剧情推进灰显、用法切换与设置保存，
 * 剧情推进页的「由决策召回执行 recall 任务」开关与自动匹配。
 *
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it } from 'vitest';
import { byText, createV3Settings, flush, mountV3 } from './v3-harness';

function settingsWith(decisionRecall: Record<string, unknown>, plotPatch: Record<string, unknown> = {}) {
  const settings = createV3Settings();
  settings.decisionRecallSettings = { ...(settings.decisionRecallSettings || {}), ...decisionRecall };
  settings.plotSettings = { ...settings.plotSettings, ...plotPatch };
  return settings;
}

async function openPage(pageId: string, decisionRecall: Record<string, unknown> = { enabled: true }, plotPatch: Record<string, unknown> = {}) {
  const ctx = await mountV3({ settings: settingsWith(decisionRecall, plotPatch) });
  ctx.router.setActivePage(pageId);
  await flush();
  return ctx;
}

const switchByToggleKey = (key: string) => document.querySelector<HTMLButtonElement>(`button[role="switch"][data-acu-toggle-key="${key}"]`);
const navItem = (pageId: string) => document.querySelector<HTMLElement>(`.ub-nav__item[data-page-id="${pageId}"]`);
const modeRadio = (label: string) => byText<HTMLButtonElement>('[role="radiogroup"][aria-label="决策召回用法"] [role="radio"]', label);
const replaceSwitch = () => document.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="由决策召回执行 recall 任务"]');
/** 召回规则里的「打分分组与并发」默认收起。 */
async function openAdvancedRules() {
  byText<HTMLButtonElement>('#dr-rule button[aria-expanded]', '打分分组与并发')!.click();
  await flush();
}
/** 仪表盘里的「管理功能」默认收起。 */
async function openManageFeatures() {
  const btn = document.querySelector<HTMLButtonElement>('#dash-manage-features > button.ub-disc__head');
  if (btn && btn.getAttribute('aria-expanded') !== 'true') {
    btn.click();
    await flush();
  }
}
const visibleIds = (router: { visiblePages: Array<{ id: string }> }) => router.visiblePages.map(page => page.id);

const twoTaskPlot = {
  plotTasks: [
    { id: 'recall-task', name: '召回', extractTags: 'recall', extractInjectTags: '', stage: 1, order: 0, promptGroup: [] },
    { id: 'plan-task', name: '规划', extractTags: 'plot', extractInjectTags: '', stage: 2, order: 1, promptGroup: [] },
  ],
};

describe('决策召回总开关', () => {
  afterEach(async () => {
    const mount = await import('../../src/presentation-v2/bootstrap/mount');
    mount.__resetAcuV2MountForTests();
  });

  it('仪表盘打开决策召回：剧情推进开关不动，侧栏出现决策召回页、剧情推进入口灰显；关掉后都恢复', async () => {
    const { settings, saveSettings, errors, router } = await openPage('dashboard', { enabled: false });
    expect(visibleIds(router)).not.toContain('decision-recall');
    expect(navItem('decision-recall')).toBeNull();

    await openManageFeatures();
    switchByToggleKey('decisionRecallEnabled')!.click();
    await flush();

    expect(settings.decisionRecallSettings.enabled).toBe(true);
    expect(settings.plotSettings.enabled).toBe(true);
    expect(saveSettings).toHaveBeenCalled();
    expect(document.body.textContent).not.toContain('已关闭剧情推进');
    expect(visibleIds(router)).toEqual(expect.arrayContaining(['decision-recall', 'plot']));
    expect(navItem('plot')!.classList.contains('is-dimmed')).toBe(true);
    expect(navItem('plot')!.title).toContain('剧情推进已暂停');

    switchByToggleKey('decisionRecallEnabled')!.click();
    await flush();

    expect(settings.decisionRecallSettings.enabled).toBe(false);
    expect(settings.plotSettings.enabled).toBe(true);
    expect(visibleIds(router)).not.toContain('decision-recall');
    expect(navItem('plot')!.classList.contains('is-dimmed')).toBe(false);
    expect(errors).toEqual([]);
  });

  it('仪表盘开关剧情推进不动决策召回', async () => {
    const { settings } = await openPage('dashboard', { enabled: true });
    await openManageFeatures();
    switchByToggleKey('plotEnabled')!.click();
    await flush();
    expect(settings.plotSettings.enabled).toBe(false);
    expect(settings.decisionRecallSettings.enabled).toBe(true);
  });
});

describe('DecisionRecallPage', () => {
  afterEach(async () => {
    const mount = await import('../../src/presentation-v2/bootstrap/mount');
    mount.__resetAcuV2MountForTests();
  });

  it('改为替换剧情推进的任务：剧情推进入口恢复、显示当前预设里由决策召回执行的任务；改回单独召回又灰显', async () => {
    const { settings, saveSettings, errors } = await openPage('decision-recall', { enabled: true, replacePlotRecallTasks: true }, twoTaskPlot);
    expect(modeRadio('单独召回')!.getAttribute('aria-checked')).toBe('true');
    expect(navItem('plot')!.classList.contains('is-dimmed')).toBe(true);

    modeRadio('替换剧情推进的任务')!.click();
    await flush();

    expect(settings.decisionRecallSettings.mode).toBe('plot_task');
    expect(settings.decisionRecallSettings.enabled).toBe(true);
    expect(settings.plotSettings.enabled).toBe(true);
    expect(saveSettings).toHaveBeenCalled();
    expect(navItem('plot')!.classList.contains('is-dimmed')).toBe(false);
    expect(document.body.textContent).toContain('当前预设里由决策召回执行的任务：召回');

    modeRadio('单独召回')!.click();
    await flush();

    expect(settings.decisionRecallSettings.mode).toBe('standalone');
    expect(navItem('plot')!.classList.contains('is-dimmed')).toBe(true);
    expect(errors).toEqual([]);
  });

  it('替换剧情推进的任务但剧情推进页的开关没开时，提示照常由剧情推进召回并可去剧情推进页', async () => {
    const { router } = await openPage('decision-recall', { enabled: true, mode: 'plot_task' }, twoTaskPlot);
    expect(document.body.textContent).toContain('「由决策召回执行 recall 任务」没开');
    byText<HTMLButtonElement>('button', '去剧情推进页')!.click();
    await flush();
    expect(router.activePageId).toBe('plot');
  });

  it('从决策切到本地，隐藏预设选择和计费项，单阶段按标签接管，切回保留预设绑定', async () => {
    const { settings, errors } = await openPage('decision-recall', { enabled: true, decisionPresetId: 'dp_keep' }, {
      plotTasks: [{ ...twoTaskPlot.plotTasks[0], name: '上回发生了什么' }],
    });
    settings.decisionApiPresets = [
      { id: 'dp_keep', name: '保留预设', provider: 'custom', customUrl: 'http://127.0.0.1:8080/v1/systemone', apiKey: '', model: 'preserved' },
    ];
    settings.decisionApiPresetsMigrationVersion = 1;
    const engine = (label: string) => byText<HTMLButtonElement>('[aria-label="召回引擎"] [role="radio"]', label)!;
    engine('本地算法').click();
    await flush();
    expect(settings.decisionRecallSettings.engine).toBe('local');
    expect(document.querySelector('#dr-model')).toBeNull();
    expect(document.body.textContent).not.toContain('实际计费');
    expect(document.body.textContent).not.toContain('附加世界书条目');
    expect(document.querySelector('[aria-label="固定最近纪要"]')).toBeTruthy();
    modeRadio('替换剧情推进的任务')!.click();
    await flush();
    document.querySelector<HTMLButtonElement>('[aria-label="由本地召回执行 recall 任务"]')!.click();
    await flush();
    expect(settings.decisionRecallSettings.replacePlotRecallTasks).toBe(true);
    expect(document.body.textContent).toContain('由本地召回执行的任务：上回发生了什么');
    engine('决策模型').click();
    await flush();
    expect(settings.decisionRecallSettings.decisionPresetId).toBe('dp_keep');
    expect(document.querySelector('#dr-model')).toBeTruthy();
    expect(errors).toEqual([]);
  });

  it('决策模型区块只保留预设下拉与管理入口，无重复的服务商/地址/Key/模型输入框', async () => {
    const ctx = await openPage('decision-recall');
    expect(document.querySelector('#dr-model')).not.toBeNull();
    expect(document.querySelector('input[aria-label="决策接口地址"]')).toBeNull();
    expect(document.querySelector('select[aria-label="常用决策模型"]')).toBeNull();
    expect(document.body.textContent).toContain('决策模型预设');
    expect(document.body.textContent).toContain('去 API 页新建');
    expect(document.body.textContent).not.toContain('跟随当前聊天');
    // 点击去 API 页新建跳转到 API 页
    byText<HTMLButtonElement>('#dr-model button', '去 API 页新建')!.click();
    await flush();
    expect(ctx.router.activePageId).toBe('api');
  });

  it('未选择/已失效决策预设显示对应提示，选中有效预设后显示服务商与模型摘要', async () => {
    const ctx = await mountV3({
      settings: {
        ...settingsWith({ enabled: true, decisionPresetId: '' }),
        decisionApiPresets: [
          { id: 'dp_1', name: '快速判断', provider: 'siliconflow', apiKey: 'sk-sf', model: 'SemIf' },
        ],
        decisionApiPresetsMigrationVersion: 1,
      },
    });
    ctx.router.setActivePage('decision-recall');
    await flush();
    expect(document.body.textContent).toContain('未选择决策模型预设');

    ctx.settings.decisionRecallSettings.decisionPresetId = 'missing-id';
    ctx.router.setActivePage('dashboard');
    await flush();
    ctx.router.setActivePage('decision-recall');
    await flush();
    expect(document.body.textContent).toContain('不存在或已删除');

    ctx.settings.decisionRecallSettings.decisionPresetId = 'dp_1';
    ctx.router.setActivePage('dashboard');
    await flush();
    ctx.router.setActivePage('decision-recall');
    await flush();
    expect(document.body.textContent).toContain('硅基流动（中国）');
    expect(document.body.textContent).toContain('SemIf');
  });

  it('召回规则只露出打分时看什么与失败重试次数，其余收在高级设置里（同填表工作台），改过就标为自定义', async () => {
    await openPage('decision-recall');
    const rule = document.getElementById('dr-rule')!;
    expect(rule.querySelector('[aria-label="打分时看什么"]')).not.toBeNull();
    expect(rule.querySelector('input[aria-label="失败重试次数"]')).not.toBeNull();
    for (const label of ['召回条数', '参考最近 AI 回复', '每组条数', '判定次数', '并发数']) {
      expect(rule.querySelector(`input[aria-label="${label}"]`)).toBeNull();
    }
    const toggle = () => byText<HTMLButtonElement>('#dr-rule button[aria-expanded]', '打分分组与并发')!;
    expect(toggle().textContent).toContain('默认');

    await openAdvancedRules();
    for (const label of ['召回条数', '参考最近 AI 回复', '每组条数', '判定次数', '并发数']) {
      expect(rule.querySelector(`input[aria-label="${label}"]`)).not.toBeNull();
    }
    // 复用统一无边框 flush 折叠控件
    expect(rule.querySelector('.ub-disc--flush')).not.toBeNull();

    const input = rule.querySelector<HTMLInputElement>('input[aria-label="判定次数"]')!;
    input.value = '3';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new Event('change'));
    await flush();
    expect(toggle().textContent).toContain('自定义');
  });

  it('参考最近 AI 回复可填 0–10，说明文字随之变化', async () => {
    const { settings } = await openPage('decision-recall');
    await openAdvancedRules();
    const input = () => document.querySelector<HTMLInputElement>('input[aria-label="参考最近 AI 回复"]')!;
    input().value = '0';
    input().dispatchEvent(new Event('input'));
    input().dispatchEvent(new Event('change'));
    await flush();
    expect(settings.decisionRecallSettings.contextAiFloors).toBe(0);
    expect(document.getElementById('dr-rule')!.textContent).toContain('参考用户最新输入（不带 AI 回复）');

    input().value = '99';
    input().dispatchEvent(new Event('input'));
    input().dispatchEvent(new Event('change'));
    await flush();
    expect(settings.decisionRecallSettings.contextAiFloors).toBe(10);
    expect(input().value).toBe('10');
    expect(document.getElementById('dr-test')!.textContent).toContain('最近 10 楼 AI 回复');
  });

  it('每组条数、判定次数、并发数可填，超范围时规整后保存', async () => {
    const { settings } = await openPage('decision-recall');
    await openAdvancedRules();
    const fill = (label: string, value: string) => {
      const input = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
      input.value = value;
      input.dispatchEvent(new Event('input'));
      input.dispatchEvent(new Event('change'));
    };
    fill('每组条数', '10');
    fill('判定次数', '99');
    fill('并发数', '64');
    await flush();
    expect(settings.decisionRecallSettings).toMatchObject({ batchSize: 10, judgeRuns: 10, concurrency: 64 });
    expect(document.querySelector<HTMLInputElement>('input[aria-label="判定次数"]')!.value).toBe('10');
    // 总时限按判定次数放宽
    expect(document.body.textContent).toContain('整次召回最多 900 秒');
  });

  it('召回条数填超范围时规整到 45 再保存', async () => {
    const { settings } = await openPage('decision-recall');
    await openAdvancedRules();
    const input = document.querySelector<HTMLInputElement>('input[aria-label="召回条数"]')!;
    input.value = '99';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new Event('change'));
    await flush();
    expect(settings.decisionRecallSettings.recallCount).toBe(45);
  });
});

describe('剧情推进页随决策召回用法', () => {
  afterEach(async () => {
    const mount = await import('../../src/presentation-v2/bootstrap/mount');
    mount.__resetAcuV2MountForTests();
  });

  it('单独召回时剧情推进页灰掉、不可编辑，并提示去决策召回页；发送体验照样可改', async () => {
    const { errors } = await openPage('plot', { enabled: true, mode: 'standalone' });
    expect(document.body.textContent).toContain('剧情推进已暂停');
    const bodies = Array.from(document.querySelectorAll<HTMLElement>('.ub-plot__body'));
    expect(bodies).toHaveLength(2);
    bodies.forEach(body => {
      expect(body.classList.contains('is-paused')).toBe(true);
      expect(body.hasAttribute('inert')).toBe(true);
    });
    expect(document.querySelector('#plot-experience')!.closest('.ub-plot__body')).toBeNull();
    expect(document.body.textContent).not.toContain('不读这里选的世界书');
    expect(errors).toEqual([]);
  });

  it('替换剧情推进的任务时剧情推进页恢复；打开页内开关后自动匹配 recall 任务，并提示这些任务不读这里选的世界书', async () => {
    const { settings, saveSettings, errors } = await openPage('plot', { enabled: true, mode: 'plot_task' }, twoTaskPlot);
    expect(document.body.textContent).not.toContain('剧情推进已暂停');
    document.querySelectorAll<HTMLElement>('.ub-plot__body').forEach(body => {
      expect(body.classList.contains('is-paused')).toBe(false);
      expect(body.hasAttribute('inert')).toBe(false);
    });
    const toggle = replaceSwitch()!;
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(document.body.textContent).not.toContain('不读这里选的世界书');

    toggle.click();
    await flush();

    expect(settings.decisionRecallSettings.replacePlotRecallTasks).toBe(true);
    expect(saveSettings).toHaveBeenCalled();
    expect(document.body.textContent).toContain('当前预设里由决策召回执行的任务：召回。');
    expect(document.body.textContent).toContain('由决策召回执行的任务不读这里选的世界书');

    replaceSwitch()!.click();
    await flush();
    expect(settings.decisionRecallSettings.replacePlotRecallTasks).toBe(false);
    expect(document.body.textContent).not.toContain('不读这里选的世界书');
    expect(errors).toEqual([]);
  });

  it('仅启用一个 recall 任务时可由本地算法执行，预设中的停用任务不影响匹配', async () => {
    await openPage('plot', { engine: 'local', enabled: true, mode: 'plot_task', replacePlotRecallTasks: true }, {
      plotTasks: [twoTaskPlot.plotTasks[0], { ...twoTaskPlot.plotTasks[1], enabled: false }],
    });
    expect(document.body.textContent).toContain('由本地召回执行的任务：召回');
    expect(document.body.textContent).toContain('由本地召回执行的任务不读这里选的世界书');
  });

  it('停用的 recall 任务不算替换对象', async () => {
    const third = { id: 'extra-task', name: '补充', extractTags: 'extra', extractInjectTags: '', stage: 2, order: 2, promptGroup: [] };
    await openPage('plot', { enabled: true, mode: 'plot_task', replacePlotRecallTasks: true }, {
      plotTasks: [{ ...twoTaskPlot.plotTasks[0], enabled: false }, twoTaskPlot.plotTasks[1], third],
    });
    expect(document.body.textContent).toContain('没有「标签摘取」只有 recall 的任务');
    expect(document.body.textContent).not.toContain('由决策召回执行的任务：召回');
  });

  it('决策召回关着或用法是单独召回时不显示页内开关', async () => {
    await openPage('plot', { enabled: false, mode: 'plot_task', replacePlotRecallTasks: true }, twoTaskPlot);
    expect(document.body.textContent).not.toContain('剧情推进已暂停');
    expect(document.body.textContent).not.toContain('不读这里选的世界书');
    expect(replaceSwitch()).toBeNull();
    const mount = await import('../../src/presentation-v2/bootstrap/mount');
    mount.__resetAcuV2MountForTests();

    await openPage('plot', { enabled: true, mode: 'standalone', replacePlotRecallTasks: true }, twoTaskPlot);
    expect(replaceSwitch()).toBeNull();
  });
});

describe('DecisionRecallPage 附加世界书条目', () => {
  afterEach(async () => {
    const mount = await import('../../src/presentation-v2/bootstrap/mount');
    mount.__resetAcuV2MountForTests();
  });

  const sourceRadio = (label: string) => byText<HTMLButtonElement>('#dr-worldbook [role="radiogroup"][aria-label="世界书来源"] [role="radio"]', label);
  const recallWorldbookConfigs = (settings: any) => Object.values<any>(settings.characterSettings || {})
    .map(item => item?.decisionRecallWorldbookConfig)
    .filter(Boolean);

  it('默认正文接收；改来源只动决策召回自己的那份（按角色卡保存），不动填表的世界书来源', async () => {
    const { settings, saveSettings, errors } = await openPage('decision-recall', { enabled: true });
    expect(document.querySelector('#dr-worldbook')).not.toBeNull();
    expect(sourceRadio('正文接收')!.getAttribute('aria-checked')).toBe('true');
    expect(document.body.textContent).not.toContain('不带世界书');
    expect(recallWorldbookConfigs(settings)).toEqual([{ source: 'active', manualSelection: [], enabledEntries: {} }]);
    const fillSources = () => Object.values<any>(settings.characterSettings).map(item => item?.worldbookConfig?.source);
    const fillBefore = fillSources();

    saveSettings.mockClear();
    sourceRadio('手动选择')!.click();
    await flush();

    expect(recallWorldbookConfigs(settings).map(cfg => cfg.source)).toEqual(['manual']);
    expect(fillSources()).toEqual(fillBefore);
    expect(saveSettings).toHaveBeenCalled();
    expect(sourceRadio('手动选择')!.getAttribute('aria-checked')).toBe('true');
    expect(errors).toEqual([]);
  });
});
