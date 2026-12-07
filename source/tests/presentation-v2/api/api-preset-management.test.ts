/**
 * API preset draft helpers — 面板内新建/编辑表单的数据转换
 *
 * @vitest-environment jsdom
 */
import { describe, expect, it } from 'vitest';
import {
  apiPresetDraftFromPreset,
  apiPresetFromDraft,
  createEmptyApiPresetDraft,
} from '../../../src/presentation-v2/composables/useApiPresetManagement';
import { normalizeApiConfig_ACU } from '../../../src/service/settings/api-preset-service';

describe('api preset draft helpers', () => {

  it('保存前归一化名称、端点、模型和数字参数', () => {
    const preset = apiPresetFromDraft({
      ...createEmptyApiPresetDraft(),
      name: '  preset-b  ',
      url: '  https://b.test/v1  ',
      model: '  model-b  ',
      max_tokens: 128.8,
      temperature: Number.NaN,
    });

    expect(preset.name).toBe('preset-b');
    expect(preset.apiConfig.url).toBe('https://b.test/v1');
    expect(preset.apiConfig.model).toBe('model-b');
    expect(preset.apiConfig.max_tokens).toBe(128);
    expect(preset.apiConfig.temperature).toBe(1);
  });

  it('三个附加参数字段在 draft 转换中保留', () => {
    const draft = apiPresetDraftFromPreset({
      name: 'extra',
      apiMode: 'custom',
      apiConfig: {
        url: 'https://x.test',
        apiKey: 'k',
        model: 'm',
        max_tokens: 1000,
        temperature: 1,
        bodyParams: 'top_k: 50',
        excludeBodyParams: 'top_p',
        requestHeaders: 'X-Custom: val',
      },
    });

    expect(draft.bodyParams).toBe('top_k: 50');
    expect(draft.excludeBodyParams).toBe('top_p');
    expect(draft.requestHeaders).toBe('X-Custom: val');

    const preset = apiPresetFromDraft(draft);
    expect(preset.apiConfig.bodyParams).toBe('top_k: 50');
    expect(preset.apiConfig.excludeBodyParams).toBe('top_p');
    expect(preset.apiConfig.requestHeaders).toBe('X-Custom: val');
  });

  it('旧预设缺失附加参数字段时归一为空字符串', () => {
    const draft = apiPresetDraftFromPreset({
      name: 'old',
      apiMode: 'custom',
      apiConfig: {
        url: 'https://old.test',
        apiKey: '',
        model: 'old-model',
        max_tokens: 2000,
        temperature: 0.5,
      } as any,
    });

    expect(draft.bodyParams).toBe('');
    expect(draft.excludeBodyParams).toBe('');
    expect(draft.requestHeaders).toBe('');
  });

  // ═══ A2 护栏：streamingEnabled / reasoningEffort 的 undefined（跟随全局）通道 ═══
  it('旧预设未配置流式/思考强度时 draft 保持 undefined，往返保存不写键（打开即污染回归锁）', () => {
    const legacy = {
      name: 'legacy',
      apiMode: 'custom',
      apiConfig: { url: 'https://l.test', apiKey: '', model: 'l', max_tokens: 100, temperature: 1 },
    } as any;

    const draft = apiPresetDraftFromPreset(legacy);
    expect(draft.streamingEnabled).toBeUndefined();
    expect(draft.reasoningEffort).toBeUndefined();

    // 用户没碰过这两个控件就保存：键必须缺席，api-call 的「预设优先」判定不会截胡全局回退。
    const preset = apiPresetFromDraft(draft);
    expect('streamingEnabled' in preset.apiConfig).toBe(false);
    expect('reasoningEffort' in preset.apiConfig).toBe(false);

    // 二次往返稳定：不再出现 false/'medium' 固化。
    const round2 = apiPresetFromDraft(apiPresetDraftFromPreset(preset as any));
    expect('streamingEnabled' in round2.apiConfig).toBe(false);
    expect('reasoningEffort' in round2.apiConfig).toBe(false);
  });

  it('显式配置流式 false / 思考强度后写键并往返保留（false 不被当成未配置丢弃）', () => {
    const draft = apiPresetDraftFromPreset({
      name: 'explicit',
      apiMode: 'custom',
      apiConfig: {
        url: 'https://e.test', apiKey: '', model: 'e', max_tokens: 100, temperature: 1,
        streamingEnabled: false, reasoningEffort: 'xhigh',
      },
    } as any);
    expect(draft.streamingEnabled).toBe(false);
    expect(draft.reasoningEffort).toBe('xhigh');

    const preset = apiPresetFromDraft(draft);
    expect(preset.apiConfig.streamingEnabled).toBe(false);
    expect(preset.apiConfig.reasoningEffort).toBe('xhigh');
  });

  it('思考强度新增档位与 false / auto 往返保留（字符串档位不被当成未配置丢弃）', () => {
    for (const value of ['minimal', 'ultra', 'false', 'auto']) {
      const draft = apiPresetDraftFromPreset({
        name: 'effort-modes',
        apiMode: 'custom',
        apiConfig: {
          url: 'https://e.test', apiKey: '', model: 'e', max_tokens: 100, temperature: 1,
          reasoningEffort: value,
        },
      } as any);
      expect(draft.reasoningEffort).toBe(value);
      expect(apiPresetFromDraft(draft).apiConfig.reasoningEffort).toBe(value);
    }
  });

  it('归一白名单放行全部合法档位，非法档位落回 undefined', () => {
    for (const value of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'false', 'auto']) {
      const normalized = normalizeApiConfig_ACU({ url: 'https://e.test', model: 'e', reasoningEffort: value } as any);
      expect(normalized.reasoningEffort).toBe(value);
    }
    const invalid = normalizeApiConfig_ACU({ url: 'https://e.test', model: 'e', reasoningEffort: 'extreme' } as any);
    expect(invalid.reasoningEffort).toBeUndefined();
  });

  // ═══ 提示词后处理 / 接口协议：与请求体共用归一化 ═══
  it('旧预设缺失 promptPostProcessing / customApiFormat 时草稿归一为运行时默认值，而不是「未选择」', () => {
    const draft = apiPresetDraftFromPreset({
      name: 'legacy',
      apiMode: 'custom',
      apiConfig: {
        url: 'https://old.test',
        apiKey: '',
        model: 'old-model',
        max_tokens: 2000,
        temperature: 0.5,
      } as any,
    });

    // 运行时请求体对缺失字段按 strict 发送；草稿若显示「未选择」，用户直接保存就会把行为静默改成透传。
    expect(draft.promptPostProcessing).toBe('strict');
    expect(draft.customApiFormat).toBe('openai_compat');

    const preset = apiPresetFromDraft(draft);
    expect(preset.apiConfig.promptPostProcessing).toBe('strict');
    expect(preset.apiConfig.customApiFormat).toBe('openai_compat');
  });

  it('提示词后处理与接口协议在草稿转换中往返保留，显式「未选择」（空串）不被改写', () => {
    const draft = apiPresetDraftFromPreset({
      name: 'protocol',
      apiMode: 'custom',
      apiConfig: {
        url: 'https://api.example.com',
        apiKey: 'k',
        model: 'claude',
        max_tokens: 1000,
        temperature: 1,
        promptPostProcessing: '',
        customApiFormat: 'claude_messages',
      } as any,
    });

    expect(draft.promptPostProcessing).toBe('');
    expect(draft.customApiFormat).toBe('claude_messages');

    const preset = apiPresetFromDraft(draft);
    expect(preset.apiConfig.promptPostProcessing).toBe('');
    expect(preset.apiConfig.customApiFormat).toBe('claude_messages');
  });

  it('草稿中的非法提示词后处理 / 接口协议值保存时回退默认，不写入预设', () => {
    const preset = apiPresetFromDraft({
      ...createEmptyApiPresetDraft(),
      name: 'invalid',
      url: 'https://x.test',
      model: 'm',
      promptPostProcessing: 'fake-mode' as any,
      customApiFormat: 'unknown_format' as any,
    });

    expect(preset.apiConfig.promptPostProcessing).toBe('strict');
    expect(preset.apiConfig.customApiFormat).toBe('openai_compat');
  });

  it('保留多个 system 默认开启：缺失归一 true，显式 false 往返保留（移植上游 e1876435）', () => {
    expect(normalizeApiConfig_ACU({ url: 'https://e.test', model: 'e' } as any).preserveMultipleSystem).toBe(true);
    expect(normalizeApiConfig_ACU({ url: 'https://e.test', model: 'e', preserveMultipleSystem: false } as any).preserveMultipleSystem).toBe(false);
    expect(createEmptyApiPresetDraft().preserveMultipleSystem).toBe(true);
    const legacy = apiPresetDraftFromPreset({
      name: 'legacy', apiMode: 'custom',
      apiConfig: { url: 'https://old.test', apiKey: '', model: 'm', max_tokens: 1, temperature: 1 } as any,
    });
    expect(legacy.preserveMultipleSystem).toBe(true);
    expect(apiPresetFromDraft(legacy).apiConfig.preserveMultipleSystem).toBe(true);
    const off = apiPresetDraftFromPreset({
      name: 'off', apiMode: 'custom',
      apiConfig: { url: 'https://old.test', apiKey: '', model: 'm', max_tokens: 1, temperature: 1, preserveMultipleSystem: false } as any,
    });
    expect(off.preserveMultipleSystem).toBe(false);
    expect(apiPresetFromDraft(off).apiConfig.preserveMultipleSystem).toBe(false);
  });

  it('发送方式默认经酒馆转接：缺失与非法值归一 tavern，数据库直接发送往返保留', () => {
    expect(normalizeApiConfig_ACU({ url: 'https://e.test', model: 'e' } as any).sendChannel).toBe('tavern');
    expect(normalizeApiConfig_ACU({ url: 'https://e.test', model: 'e', sendChannel: 'weird' } as any).sendChannel).toBe('tavern');
    expect(normalizeApiConfig_ACU({ url: 'https://e.test', model: 'e', sendChannel: 'direct' } as any).sendChannel).toBe('direct');
    expect(createEmptyApiPresetDraft().sendChannel).toBe('tavern');
    const legacy = apiPresetDraftFromPreset({
      name: 'legacy', apiMode: 'custom',
      apiConfig: { url: 'https://old.test', apiKey: '', model: 'm', max_tokens: 1, temperature: 1 } as any,
    });
    expect(legacy.sendChannel).toBe('tavern');
    expect(apiPresetFromDraft(legacy).apiConfig.sendChannel).toBe('tavern');
    const direct = apiPresetDraftFromPreset({
      name: 'direct', apiMode: 'custom',
      apiConfig: { url: 'https://old.test', apiKey: '', model: 'm', max_tokens: 1, temperature: 1, sendChannel: 'direct' } as any,
    });
    expect(direct.sendChannel).toBe('direct');
    expect(apiPresetFromDraft(direct).apiConfig.sendChannel).toBe('direct');
  });

  it('附加提示词随预设保存与往返：旧预设默认全部不附加，各提示词各自多选目标互不干扰', () => {
    const legacy = apiPresetDraftFromPreset({
      name: 'legacy', apiMode: 'custom',
      apiConfig: { url: 'https://old.test', apiKey: '', model: 'm', max_tokens: 1, temperature: 1 } as any,
    });
    expect(legacy.extraPrompts.scopeGuard.fill).toBe(false);
    expect(legacy.extraPrompts.safetyReview.fill).toBe(false);

    legacy.extraPrompts.scopeGuard.fill = true;
    legacy.extraPrompts.scopeGuard.plot = true;
    legacy.extraPrompts.safetyReview.continuation = true;

    const saved = apiPresetFromDraft(legacy);
    expect(saved.apiConfig.extraPrompts?.scopeGuard.fill).toBe(true);
    expect(saved.apiConfig.extraPrompts?.scopeGuard.plot).toBe(true);
    expect(saved.apiConfig.extraPrompts?.scopeGuard.continuation).toBe(false);
    expect(saved.apiConfig.extraPrompts?.safetyReview.fill).toBe(false);
    expect(saved.apiConfig.extraPrompts?.safetyReview.continuation).toBe(true);

    const reloaded = apiPresetDraftFromPreset(saved);
    expect(reloaded.extraPrompts).toEqual(saved.apiConfig.extraPrompts);
    reloaded.extraPrompts.scopeGuard.fill = false;
    expect(saved.apiConfig.extraPrompts?.scopeGuard.fill, '修改草稿不得污染已保存预设').toBe(true);
  });

  it('上下文上限（contextLimitTokens）：留空不写键，正整数随预设保存与往返保留，非法值归一省略', () => {
    const emptyDraft = createEmptyApiPresetDraft();
    expect(emptyDraft.contextLimitTokens).toBe('');
    const emptyPreset = apiPresetFromDraft({ ...emptyDraft, name: 'no-limit', url: 'https://a.test', model: 'm' });
    expect('contextLimitTokens' in emptyPreset.apiConfig).toBe(false);

    const legacy = apiPresetDraftFromPreset({
      name: 'legacy',
      apiMode: 'custom',
      apiConfig: { url: 'https://old.test', apiKey: '', model: 'm', max_tokens: 1, temperature: 1 } as any,
    });
    expect(legacy.contextLimitTokens).toBe('');
    expect('contextLimitTokens' in apiPresetFromDraft(legacy).apiConfig).toBe(false);

    const limitedDraft = apiPresetDraftFromPreset({
      name: 'limited',
      apiMode: 'custom',
      apiConfig: { url: 'https://a.test', apiKey: '', model: 'm', max_tokens: 1000, temperature: 1, contextLimitTokens: 28000 },
    });
    expect(limitedDraft.contextLimitTokens).toBe(28000);
    const saved = apiPresetFromDraft(limitedDraft);
    expect(saved.apiConfig.contextLimitTokens).toBe(28000);

    expect(normalizeApiConfig_ACU({ url: 'https://a.test', model: 'm', contextLimitTokens: 0 } as any).contextLimitTokens).toBeUndefined();
    expect(normalizeApiConfig_ACU({ url: 'https://a.test', model: 'm', contextLimitTokens: -50 } as any).contextLimitTokens).toBeUndefined();
    expect(normalizeApiConfig_ACU({ url: 'https://a.test', model: 'm', contextLimitTokens: 12000.9 } as any).contextLimitTokens).toBe(12000);
  });

  it('并发限制（maxConcurrency）：留空不写键，正整数随预设保存与往返保留，非法值归一省略', () => {
    const emptyDraft = createEmptyApiPresetDraft();
    expect(emptyDraft.maxConcurrency).toBe('');
    const emptyPreset = apiPresetFromDraft({ ...emptyDraft, name: 'no-limit', url: 'https://a.test', model: 'm' });
    expect('maxConcurrency' in emptyPreset.apiConfig).toBe(false);

    const legacy = apiPresetDraftFromPreset({
      name: 'legacy',
      apiMode: 'custom',
      apiConfig: { url: 'https://old.test', apiKey: '', model: 'm', max_tokens: 1, temperature: 1 } as any,
    });
    expect(legacy.maxConcurrency).toBe('');
    expect('maxConcurrency' in apiPresetFromDraft(legacy).apiConfig).toBe(false);

    const limitedDraft = apiPresetDraftFromPreset({
      name: 'limited',
      apiMode: 'custom',
      apiConfig: { url: 'https://a.test', apiKey: '', model: 'm', max_tokens: 1000, temperature: 1, maxConcurrency: 3 },
    });
    expect(limitedDraft.maxConcurrency).toBe(3);
    const saved = apiPresetFromDraft(limitedDraft);
    expect(saved.apiConfig.maxConcurrency).toBe(3);

    expect(normalizeApiConfig_ACU({ url: 'https://a.test', model: 'm', maxConcurrency: 0 } as any).maxConcurrency).toBeUndefined();
    expect(normalizeApiConfig_ACU({ url: 'https://a.test', model: 'm', maxConcurrency: -3 } as any).maxConcurrency).toBeUndefined();
    expect(normalizeApiConfig_ACU({ url: 'https://a.test', model: 'm', maxConcurrency: 2.9 } as any).maxConcurrency).toBe(2);
  });

  it('独特会话请求头：默认关闭不写键，开启默认回显 x-unbirthdb-session，自定义头名往返保留且关闭后仍记忆', () => {
    const emptyDraft = createEmptyApiPresetDraft();
    expect(emptyDraft.uniqueSessionHeaderEnabled).toBe(false);
    expect(emptyDraft.uniqueSessionHeaderName).toBe('');
    const emptyPreset = apiPresetFromDraft({ ...emptyDraft, name: 'off', url: 'https://a.test', model: 'm' });
    expect('uniqueSessionHeaderEnabled' in emptyPreset.apiConfig).toBe(false);
    expect('uniqueSessionHeaderName' in emptyPreset.apiConfig).toBe(false);

    const enabledDefaultDraft = apiPresetDraftFromPreset({
      name: 'on-default',
      apiMode: 'custom',
      apiConfig: { url: 'https://a.test', apiKey: '', model: 'm', max_tokens: 1000, temperature: 1, uniqueSessionHeaderEnabled: true },
    });
    expect(enabledDefaultDraft.uniqueSessionHeaderEnabled).toBe(true);
    expect(enabledDefaultDraft.uniqueSessionHeaderName).toBe('x-unbirthdb-session');
    const savedDefault = apiPresetFromDraft(enabledDefaultDraft);
    expect(savedDefault.apiConfig.uniqueSessionHeaderEnabled).toBe(true);
    expect('uniqueSessionHeaderName' in savedDefault.apiConfig).toBe(false);

    const customDraft = apiPresetDraftFromPreset({
      name: 'on-custom',
      apiMode: 'custom',
      apiConfig: {
        url: 'https://a.test',
        apiKey: '',
        model: 'm',
        max_tokens: 1000,
        temperature: 1,
        uniqueSessionHeaderEnabled: true,
        uniqueSessionHeaderName: 'x-mytag-session',
      },
    });
    expect(customDraft.uniqueSessionHeaderEnabled).toBe(true);
    expect(customDraft.uniqueSessionHeaderName).toBe('x-mytag-session');

    // 关闭开关但保留用户写过的自定义名称
    customDraft.uniqueSessionHeaderEnabled = false;
    const savedDisabled = apiPresetFromDraft(customDraft);
    expect('uniqueSessionHeaderEnabled' in savedDisabled.apiConfig).toBe(false);
    expect(savedDisabled.apiConfig.uniqueSessionHeaderName).toBe('x-mytag-session');

    // 非法头名在 normalizeApiConfig_ACU 时被清除
    expect(normalizeApiConfig_ACU({ url: 'https://a.test', model: 'm', uniqueSessionHeaderEnabled: true, uniqueSessionHeaderName: 'Authorization' } as any).uniqueSessionHeaderName).toBeUndefined();
    expect(normalizeApiConfig_ACU({ url: 'https://a.test', model: 'm', uniqueSessionHeaderEnabled: true, uniqueSessionHeaderName: 'x-custom-session' } as any).uniqueSessionHeaderName).toBe('x-custom-session');
  });
});
