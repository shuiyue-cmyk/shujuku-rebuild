/**
 * tests/presentation-v3/decision-api-presets-ui.test.ts
 * 统一决策模型 API 预设 UI 交互：
 * - API 页勾选「决策模型」切换表单、隐藏普通项与导航项、保留名称、不串密钥
 * - 仅有决策预设时仍可打开列表、编辑、删除
 * - 保存决策预设不改变当前聊天普通预设与星标
 * - 编辑已有预设切换类型进入「另存为新预设」且不复制密钥
 * - 删除决策预设弹窗列出引用（含已关闭功能），支持改绑或解除绑定
 * - 三处功能页（Agent / 纪要召回 / 正文替换）均只展示决策预设下拉与管理入口，不含「跟随当前聊天」
 *
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it } from 'vitest';
import { byText, createV3Settings, flush, mountV3 } from './v3-harness';

function setInput(selector: string, value: string) {
  const input = document.querySelector<HTMLInputElement>(selector)!;
  input.value = value;
  input.dispatchEvent(new Event('input'));
  input.dispatchEvent(new Event('change'));
}

async function openPickerAndChoose(labelText: string) {
  const trigger = document.querySelector<HTMLButtonElement>('.ub-picker__trigger')!;
  trigger.click();
  await flush();
  byText<HTMLElement>('.ub-picker-panel__item', labelText)!.click();
  await flush();
}

function makeSettings(overrides: Record<string, any> = {}) {
  return { ...createV3Settings(), ...overrides };
}

describe('统一决策模型 API 预设 UI', () => {
  afterEach(async () => {
    const mount = await import('../../src/presentation-v2/bootstrap/mount');
    mount.__resetAcuV2MountForTests();
  });

  it('新建预设勾选「决策模型」保留名称、隐藏普通表单项、不带入密钥、保存不改变聊天绑定', async () => {
    const settings = makeSettings({
      apiPresets: [
        {
          name: '日常写作',
          apiMode: 'custom',
          apiConfig: { url: 'https://chat.example.com/v1', apiKey: 'chat-secret', model: 'gpt-x', max_tokens: 4096, temperature: 1 },
        },
      ],
      defaultApiPresetName: '日常写作',
      apiPresetBindingsByChat: { 'chat-v3': { presetName: '日常写作', updatedAt: 1 } },
      decisionApiPresets: [],
      decisionApiPresetsMigrationVersion: 1,
    });
    const ctx = await mountV3({ settings });
    ctx.router.setActivePage('api');
    await flush();

    // 点击新建
    document.querySelector<HTMLButtonElement>('button[title="新建预设"]')!.click();
    await flush();
    setInput('input[aria-label="预设名称"]', '快速判断');
    setInput('input[aria-label="API 密钥"]', 'ordinary-draft-key');
    await flush();

    // 勾选决策模型
    const checkbox = document.querySelector<HTMLInputElement>('input[type="checkbox"][aria-label="决策模型"]')!;
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event('change'));
    await flush();

    // 保留名称、隐藏普通生成参数、不带入旧密钥
    expect(document.querySelector<HTMLInputElement>('input[aria-label="预设名称"]')!.value).toBe('快速判断');
    expect(document.querySelector<HTMLInputElement>('input[aria-label="API 密钥"]')!.value).toBe('');
    expect(document.querySelector('#api-generation')).toBeNull();
    expect(document.querySelector('#api-extra-prompts')).toBeNull();

    // 切回普通草稿保留各自内容
    const checkboxBack = document.querySelector<HTMLInputElement>('input[type="checkbox"][aria-label="决策模型"]')!;
    checkboxBack.checked = false;
    checkboxBack.dispatchEvent(new Event('change'));
    await flush();
    expect(document.querySelector<HTMLInputElement>('input[aria-label="API 密钥"]')!.value).toBe('ordinary-draft-key');

    // 再切回决策草稿，填写免密本地服务并保存
    const checkboxAgain = document.querySelector<HTMLInputElement>('input[type="checkbox"][aria-label="决策模型"]')!;
    checkboxAgain.checked = true;
    checkboxAgain.dispatchEvent(new Event('change'));
    await flush();
    setInput('input[aria-label="决策接口地址"]', 'http://127.0.0.1:8080/v1/systemone');
    setInput('input[aria-label="模型名"]', 'local-decision');
    await flush();

    byText<HTMLButtonElement>('button', '保存决策预设')!.click();
    await flush();

    expect(settings.decisionApiPresets).toHaveLength(1);
    expect(settings.decisionApiPresets[0]).toMatchObject({
      name: '快速判断',
      provider: 'custom',
      customUrl: 'http://127.0.0.1:8080/v1/systemone',
      apiKey: '',
      model: 'local-decision',
    });
    // 当前聊天普通预设与星标完全未变
    expect(settings.defaultApiPresetName).toBe('日常写作');
    expect(settings.apiPresetBindingsByChat['chat-v3'].presetName).toBe('日常写作');
    expect(ctx.errors).toEqual([]);
  });

  it('仅有决策预设时仍可打开列表、编辑，且编辑已有预设切换类型走「另存为新预设」不复制密钥', async () => {
    const settings = makeSettings({
      apiPresets: [],
      defaultApiPresetName: '',
      apiPresetBindingsByChat: {},
      decisionApiPresets: [
        { id: 'dp_only', name: '唯一决策', provider: 'siliconflow', apiKey: 'sk-sf-only', model: 'SemIf' },
      ],
      decisionApiPresetsMigrationVersion: 1,
    });
    const ctx = await mountV3({ settings });
    ctx.router.setActivePage('api');
    await flush();

    const trigger = document.querySelector<HTMLButtonElement>('.ub-picker__trigger')!;
    expect(trigger.disabled).toBe(false);
    expect(document.querySelector<HTMLInputElement>('input[aria-label="预设名称"]')!.value).toBe('唯一决策');

    // 取消勾选「决策模型」→ 进入另存为新普通预设，不复制密钥
    const checkbox = document.querySelector<HTMLInputElement>('input[type="checkbox"][aria-label="决策模型"]')!;
    checkbox.checked = false;
    checkbox.dispatchEvent(new Event('change'));
    await flush();
    expect(document.body.textContent).toContain('另存为新普通预设');
    expect(document.querySelector<HTMLInputElement>('input[aria-label="API 密钥"]')!.value).toBe('');
    expect(ctx.errors).toEqual([]);
  });

  it('删除被引用决策预设时列出受影响功能（含已关闭），支持改绑至另一预设', async () => {
    const settings = makeSettings({
      decisionApiPresets: [
        { id: 'dp_1', name: '旧预设', provider: 'siliconflow', apiKey: 'k1', model: 'SemIf' },
        { id: 'dp_2', name: '新预设', provider: 'openrouter', apiKey: 'k2', model: 'm2' },
      ],
      decisionApiPresetsMigrationVersion: 1,
      agentChoiceSettings: { decisionPresetId: 'dp_1' },
      decisionRecallSettings: { enabled: false, decisionPresetId: 'dp_1' },
      contentOptimizationSettings: { enabled: true, decisionGate: { enabled: true, decisionPresetId: 'dp_2', threshold: 50 } },
    });
    const ctx = await mountV3({ settings });
    ctx.router.setActivePage('api');
    await flush();

    await openPickerAndChoose('旧预设');
    expect(document.body.textContent).toContain('正在使用此预设');
    expect(document.body.textContent).toContain('世界书 Agent');
    expect(document.body.textContent).toContain('纪要召回（当前已关闭）');

    document.querySelector<HTMLButtonElement>('button[title="删除当前决策预设"]')!.click();
    await flush();
    expect(document.body.textContent).toContain('以下功能正在引用此预设');

    const rebindSelect = document.querySelector<HTMLSelectElement>('select[aria-label="删除后改绑目标"]')!;
    rebindSelect.value = 'dp_2';
    rebindSelect.dispatchEvent(new Event('change'));
    await flush();

    byText<HTMLButtonElement>('button', '确认删除并应用绑定变更')!.click();
    await flush();

    expect(settings.decisionApiPresets).toHaveLength(1);
    expect(settings.agentChoiceSettings.decisionPresetId).toBe('dp_2');
    expect(settings.decisionRecallSettings.decisionPresetId).toBe('dp_2');
    expect(ctx.errors).toEqual([]);
  });

  it('正文替换页「替换前判定」只显示决策预设下拉与管理入口，无重复密钥输入', async () => {
    const settings = makeSettings({
      decisionApiPresets: [
        { id: 'dp_local', name: '本地免密', provider: 'custom', customUrl: 'http://127.0.0.1:8080/v1/systemone', apiKey: '', model: 'local-j' },
      ],
      decisionApiPresetsMigrationVersion: 1,
      contentOptimizationSettings: {
        enabled: true,
        apiPreset: '',
        decisionGate: { enabled: true, decisionPresetId: 'dp_local', threshold: 50 },
      },
    });
    const ctx = await mountV3({ settings });
    ctx.router.setActivePage('content-replace');
    await flush();

    const section = document.getElementById('cr-decision')!;
    expect(section.textContent).toContain('决策模型预设');
    expect(section.textContent).toContain('管理预设');
    expect(section.textContent).toContain('自定义');
    expect(section.textContent).toContain('local-j');
    expect(section.textContent).not.toContain('跟随当前聊天');
    expect(section.querySelector('input[type="password"]')).toBeNull();
    expect(ctx.errors).toEqual([]);
  });
});
