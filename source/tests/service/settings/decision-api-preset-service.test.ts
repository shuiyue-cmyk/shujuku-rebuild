/**
 * tests/service/settings/decision-api-preset-service.test.ts
 * 统一决策模型 API 预设服务：隔离、CRUD、事务回滚、连接测试、在途取消、免密自定义与零普通兜底。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  saveResult: { saved: true, storageType: 'tavern' as const } as any,
  settings: {
    dataIsolationCode: '',
    apiMode: 'custom',
    apiConfig: { url: 'https://chat.example.com/v1', apiKey: 'chat-key', model: 'chat-model', max_tokens: 4096, temperature: 1 },
    apiPresets: [
      {
        name: '日常写作',
        apiMode: 'custom',
        apiConfig: { url: 'https://chat.example.com/v1', apiKey: 'chat-key', model: 'chat-model', max_tokens: 4096, temperature: 1 },
      },
    ],
    defaultApiPresetName: '日常写作',
    apiPresetBindingsByChat: { chat1: { presetName: '日常写作', updatedAt: 1 } },
    decisionApiPresets: [] as any[],
    decisionApiPresetsMigrationVersion: 1,
    agentChoiceSettings: { decisionPresetId: '' },
    decisionRecallSettings: { enabled: false, decisionPresetId: '' },
    contentOptimizationSettings: { apiPreset: '日常写作', decisionGate: { enabled: false, decisionPresetId: '', threshold: 50 } },
  },
}));

vi.mock('../../../src/service/runtime/state-manager', () => ({
  settings_ACU: h.settings,
  currentChatFileIdentifier_ACU: 'chat1',
}));
vi.mock('../../../src/service/settings/settings-service', () => ({
  saveSettings_ACU: vi.fn(() => h.saveResult),
}));
vi.mock('../../../src/data/repositories/profile-repo', () => ({
  globalMeta_ACU: { activeIsolationCode: '', vectorMemoryConfigGlobal: null },
}));

import {
  acquireDecisionRequestScope_ACU,
  deleteDecisionApiPreset_ACU,
  getDecisionApiPresetUsage_ACU,
  listDecisionApiPresets_ACU,
  resolveDecisionPresetForFeature_ACU,
  saveDecisionApiPreset_ACU,
  testDecisionApiPresetConnection_ACU,
} from '../../../src/service/settings/decision-api-preset-service';
import {
  getBoundPresetNameForChat_ACU,
  resolveApiConfigByPreset_ACU,
} from '../../../src/service/settings/api-preset-service';

beforeEach(() => {
  h.saveResult = { saved: true, storageType: 'tavern' };
  h.settings.dataIsolationCode = '';
  h.settings.apiConfig = { url: 'https://chat.example.com/v1', apiKey: 'chat-key', model: 'chat-model', max_tokens: 4096, temperature: 1 };
  h.settings.apiPresets = [
    {
      name: '日常写作',
      apiMode: 'custom',
      apiConfig: { url: 'https://chat.example.com/v1', apiKey: 'chat-key', model: 'chat-model', max_tokens: 4096, temperature: 1 },
    },
  ];
  h.settings.defaultApiPresetName = '日常写作';
  h.settings.apiPresetBindingsByChat = { chat1: { presetName: '日常写作', updatedAt: 1 } };
  h.settings.decisionApiPresets = [];
  h.settings.decisionApiPresetsMigrationVersion = 1;
  h.settings.agentChoiceSettings = { decisionPresetId: '' };
  h.settings.decisionRecallSettings = { enabled: false, decisionPresetId: '' };
  h.settings.contentOptimizationSettings = { apiPreset: '日常写作', decisionGate: { enabled: false, decisionPresetId: '', threshold: 50 } };
});

describe('decision-api-preset-service 隔离与 CRUD', () => {
  it('保存、改名、更新密钥均不影响普通预设、聊天绑定和默认星标', () => {
    const created = saveDecisionApiPreset_ACU({
      name: '快速判断',
      provider: 'siliconflow',
      apiKey: 'sk-sf-1',
      model: 'SemIf',
    });
    expect(created.ok).toBe(true);
    const id = created.preset!.id;

    // 普通预设与聊天绑定完全未变
    expect(h.settings.apiPresets).toHaveLength(1);
    expect(h.settings.defaultApiPresetName).toBe('日常写作');
    expect(getBoundPresetNameForChat_ACU()).toBe('日常写作');
    expect(h.settings.apiConfig.model).toBe('chat-model');

    // 绑定给 Agent 和纪要召回（纪要召回即使关闭也算被引用）
    h.settings.agentChoiceSettings.decisionPresetId = id;
    h.settings.decisionRecallSettings.decisionPresetId = id;
    expect(getDecisionApiPresetUsage_ACU(id)).toEqual([
      { feature: 'agentChoice', label: '世界书 Agent', enabled: true },
      { feature: 'decisionRecall', label: '纪要召回', enabled: false },
    ]);

    // 改名不断链，且不中止在途请求
    const scope = acquireDecisionRequestScope_ACU('agentChoice', id);
    const renamed = saveDecisionApiPreset_ACU({
      id,
      name: '高速判断',
      provider: 'siliconflow',
      apiKey: 'sk-sf-1',
      model: 'SemIf',
    });
    expect(renamed.ok).toBe(true);
    expect(scope.signal.aborted).toBe(false);
    expect(scope.isCurrent()).toBe(true);
    expect(resolveDecisionPresetForFeature_ACU('agentChoice')).toMatchObject({ status: 'ok', presetName: '高速判断' });
    scope.release();

    // 改密钥会中止受影响的在途请求，但不影响普通预设和无关功能
    const agentScope = acquireDecisionRequestScope_ACU('agentChoice', id);
    const otherRes = saveDecisionApiPreset_ACU({ name: '文章判定', provider: 'openrouter', apiKey: 'sk-or-2', model: '~typesafe/jev-latest' });
    h.settings.contentOptimizationSettings.decisionGate.decisionPresetId = otherRes.preset!.id;
    const gateScope = acquireDecisionRequestScope_ACU('decisionGate', otherRes.preset!.id);

    saveDecisionApiPreset_ACU({
      id,
      name: '高速判断',
      provider: 'siliconflow',
      apiKey: 'sk-sf-NEW',
      model: 'SemIf',
    });
    expect(agentScope.signal.aborted).toBe(true);
    expect(agentScope.isCurrent()).toBe(false);
    expect(gateScope.signal.aborted).toBe(false);
    expect(gateScope.isCurrent()).toBe(true);
    expect(resolveDecisionPresetForFeature_ACU('decisionRecall').apiKey).toBe('sk-sf-NEW');
    expect(resolveDecisionPresetForFeature_ACU('decisionGate').apiKey).toBe('sk-or-2');
    agentScope.release();
    gateScope.release();
  });

  it('禁止普通预设解析器拿到决策预设，也禁止决策解析器回退普通预设', () => {
    const created = saveDecisionApiPreset_ACU({ name: '同名预设', provider: 'openrouter', apiKey: 'sk-dec', model: 'm' });
    expect(resolveApiConfigByPreset_ACU('同名预设').resolved).toBe(false);
    expect(resolveApiConfigByPreset_ACU(created.preset!.id).resolved).toBe(false);

    h.settings.agentChoiceSettings.decisionPresetId = '日常写作';
    expect(resolveDecisionPresetForFeature_ACU('agentChoice').status).toBe('missing');
  });

  it('同类别名称唯一，去空白后查重；拒绝地址内嵌账号密码', () => {
    expect(saveDecisionApiPreset_ACU({ name: '判', provider: 'custom', customUrl: 'http://127.0.0.1:8080/v1/systemone', apiKey: '', model: 'm' }).ok).toBe(true);
    expect(saveDecisionApiPreset_ACU({ name: ' 判 ', provider: 'siliconflow', apiKey: 'sk', model: 'SemIf' }).ok).toBe(false);
    expect(saveDecisionApiPreset_ACU({ name: '非法地址', provider: 'custom', customUrl: 'https://user:pass@example.com/v1/systemone', apiKey: '', model: 'm' }).ok).toBe(false);
  });

  it('删除时支持原子改绑、显式解绑（不自动选第一项），以及保存失败全部回滚', () => {
    const p1 = saveDecisionApiPreset_ACU({ name: '一', provider: 'siliconflow', apiKey: 'k1', model: 'SemIf' }).preset!;
    const p2 = saveDecisionApiPreset_ACU({ name: '二', provider: 'openrouter', apiKey: 'k2', model: 'm2' }).preset!;
    h.settings.agentChoiceSettings.decisionPresetId = p1.id;
    h.settings.decisionRecallSettings.decisionPresetId = p1.id;

    // 模拟保存失败：删除与改绑全部回滚
    h.saveResult = { saved: false, storageType: 'memory', error: 'disk full' };
    const failed = deleteDecisionApiPreset_ACU(p1.id, { rebindToId: p2.id });
    expect(failed.ok).toBe(false);
    expect(listDecisionApiPresets_ACU()).toHaveLength(2);
    expect(h.settings.agentChoiceSettings.decisionPresetId).toBe(p1.id);
    expect(h.settings.decisionRecallSettings.decisionPresetId).toBe(p1.id);

    // 恢复可写：改绑成功并中止旧预设请求
    h.saveResult = { saved: true, storageType: 'tavern' };
    const scope = acquireDecisionRequestScope_ACU('agentChoice', p1.id);
    const rebound = deleteDecisionApiPreset_ACU(p1.id, { rebindToId: p2.id });
    expect(rebound.ok).toBe(true);
    expect(scope.signal.aborted).toBe(true);
    expect(h.settings.agentChoiceSettings.decisionPresetId).toBe(p2.id);
    expect(h.settings.decisionRecallSettings.decisionPresetId).toBe(p2.id);
    scope.release();

    // 删除后不自动选中第一项，且新建同名项不自动接管旧引用
    const p3 = saveDecisionApiPreset_ACU({ name: '三', provider: 'siliconflow', apiKey: 'k3', model: 'SemIf' }).preset!;
    const deleted = deleteDecisionApiPreset_ACU(p2.id);
    expect(deleted.ok).toBe(true);
    expect(h.settings.agentChoiceSettings.decisionPresetId).toBe('');
    expect(h.settings.decisionRecallSettings.decisionPresetId).toBe('');
    const recreated = saveDecisionApiPreset_ACU({ name: '二', provider: 'openrouter', apiKey: 'k2-new', model: 'm2' }).preset!;
    expect(recreated.id).not.toBe(p2.id);
    expect(p3.id).toBeTruthy();
    expect(h.settings.agentChoiceSettings.decisionPresetId).toBe('');
  });
});

describe('testDecisionApiPresetConnection_ACU 固定选择题测试', () => {
  it('发送无用户数据的固定选择题；免密自定义不发认证头，且不改请求路径', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init: any) => ({
      ok: true,
      status: 200,
      json: async () => ({
        model: 'local-decision',
        answers: { connection_check: { type: 'choice', choice: '正常' } },
      }),
    }) as any);

    const res = await testDecisionApiPresetConnection_ACU({
      provider: 'custom',
      customUrl: 'http://127.0.0.1:8080/my/custom/decision',
      apiKey: '',
      model: 'local-decision',
    }, { fetch: fetchImpl });

    expect(res.ok).toBe(true);
    expect(res.choice).toBe('正常');
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:8080/my/custom/decision');
    expect(init.redirect).toBe('error');
    expect(init.credentials).toBe('omit');
    expect(init.headers.Authorization).toBeUndefined();
  });

  it('HTTP 200 但响应不含合法题号/选项时提示协议不兼容', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: 'ok' } }] }),
    }) as any);
    const res = await testDecisionApiPresetConnection_ACU({
      provider: 'siliconflow',
      apiKey: 'sk-sf',
      model: 'SemIf',
    }, { fetch: fetchImpl });
    expect(res.ok).toBe(false);
    expect(res.protocolIncompatible).toBe(true);
    expect(res.error).toContain('协议不兼容');
  });

  it('错误回显密钥时脱敏处理', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 401,
      json: async () => ({ message: 'bad key secret-token-value-12345' }),
    }) as any);
    const res = await testDecisionApiPresetConnection_ACU({
      provider: 'siliconflow',
      apiKey: 'secret-token-value-12345',
      model: 'SemIf',
    }, { fetch: fetchImpl });
    expect(res.ok).toBe(false);
    expect(res.error).not.toContain('secret-token-value-12345');
  });
});
