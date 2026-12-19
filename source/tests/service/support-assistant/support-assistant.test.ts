import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildDefaultSupportAssistantSettings_ACU,
  normalizeSupportAssistantSettings_ACU,
} from '../../../src/service/support-assistant/support-settings';
import {
  SUPPORT_KB_TOPICS_ACU,
  formatSupportKbCatalog_ACU,
  getSupportDetailTopicIds_ACU,
  getSupportKbTopicById_ACU,
} from '../../../src/service/support-assistant/knowledge-base';
import {
  buildSupportDiagnostics_ACU,
  sanitizeEndpointForDiagnostics_ACU,
  scrubDiagnosticText_ACU,
} from '../../../src/service/support-assistant/support-diagnostics';
import {
  SUPPORT_JPL_SPEC_DIRECTIVE_ACU,
  SUPPORT_KB_TOOL_NAME_ACU,
  askSupportAssistant_ACU,
  buildSupportSystemPrompt_ACU,
  parseSupportKbLookupTag_ACU,
  parseSupportKbToolArgs_ACU,
  resolveSupportApiTarget_ACU,
} from '../../../src/service/support-assistant/support-service';
import { settings_ACU, _set_settings_ACU } from '../../../src/service/runtime/state-manager';
import { _resetForTesting as resetLogBuffer, pushLog } from '../../../src/shared/log-buffer';
import * as apiCall from '../../../src/service/ai/api-call';

describe('support-assistant · 配置归一化', () => {
  it('默认复用当前活动 API 预设且默认不附带脱敏诊断', () => {
    const defaults = buildDefaultSupportAssistantSettings_ACU();
    expect(defaults.apiSource).toBe('preset');
    expect(defaults.apiPresetName).toBe('');
    expect(defaults.includeDiagnostics).toBe(false);
    expect(defaults.customApiConfig.customApiFormat).toBe('openai_compat');
    expect(defaults.customApiConfig.sendChannel).toBe('tavern');
  });

  it('非法配置值安全归一化并夹紧数值边界', () => {
    const normalized = normalizeSupportAssistantSettings_ACU({
      apiSource: 'custom',
      apiPresetName: '  my-preset  ',
      includeDiagnostics: true,
      customApiConfig: {
        url: ' https://api.example.com/v1 ',
        apiKey: ' sk-secret-123 ',
        model: ' gpt-4o-mini ',
        customApiFormat: 'invalid_proto',
        sendChannel: 'direct',
        maxTokens: 999999,
        temperature: 9,
      },
    });
    expect(normalized.apiSource).toBe('custom');
    expect(normalized.apiPresetName).toBe('my-preset');
    expect(normalized.includeDiagnostics).toBe(true);
    expect(normalized.customApiConfig.customApiFormat).toBe('openai_compat');
    expect(normalized.customApiConfig.sendChannel).toBe('direct');
    expect(normalized.customApiConfig.maxTokens).toBe(65536);
    expect(normalized.customApiConfig.temperature).toBe(2);
  });
});

describe('support-assistant · 知识库目录与概览核验', () => {
  it('知识库不残留大总结死代码，且所有专题均有摘要并可按 ID 调阅', () => {
    const allText = SUPPORT_KB_TOPICS_ACU.map(t => `${t.keywords.join(' ')} ${t.summary} ${t.content}`).join('\n');
    expect(allText).not.toContain('大总结');
    expect(allText).not.toContain('合并总结提示词');

    const detailIds = getSupportDetailTopicIds_ACU();
    expect(detailIds).toContain('api');
    expect(detailIds).toContain('form-fill');
    expect(detailIds).toContain('troubleshooting');
    expect(detailIds).not.toContain('overview');

    const catalog = formatSupportKbCatalog_ACU();
    for (const id of detailIds) {
      expect(catalog).toContain(`\`${id}\``);
      expect(getSupportKbTopicById_ACU(id)?.summary.length).toBeGreaterThan(8);
    }
  });

  it('正确解析原生工具参数与文本 <kb_lookup> 标签', () => {
    expect(parseSupportKbToolArgs_ACU('{"topic_ids":["api","troubleshooting"]}')).toEqual(['api', 'troubleshooting']);
    expect(parseSupportKbLookupTag_ACU('<kb_lookup>["form-fill", "table-worldbook"]</kb_lookup>')).toEqual([
      'form-fill',
      'table-worldbook',
    ]);
    expect(parseSupportKbLookupTag_ACU('<kb_lookup>plot, decision-recall</kb_lookup>')).toEqual([
      'plot',
      'decision-recall',
    ]);
  });
});

describe('support-assistant · 诊断脱敏与系统提示词', () => {
  const originalSettings = settings_ACU;

  beforeEach(() => {
    resetLogBuffer();
    _set_settings_ACU({
      ...originalSettings,
      apiConfig: {
        url: 'https://api.example.com/v1?api_key=should-not-leak',
        apiKey: 'sk-topsecretvalue12345678',
        model: 'gpt-4o-mini',
        customApiFormat: 'openai_compat',
        sendChannel: 'tavern',
      },
      apiPresets: [],
      defaultApiPresetName: '',
    });
  });

  afterEach(() => {
    _set_settings_ACU(originalSettings);
    resetLogBuffer();
  });

  it('端点与日志脱敏不泄露密钥与查询参数', () => {
    expect(sanitizeEndpointForDiagnostics_ACU('https://user:pass@api.example.com/v1?key=secret')).toBe(
      'https://api.example.com/v1',
    );
    const scrubbed = scrubDiagnosticText_ACU('Authorization: Bearer abcdef123456 sk-live1234567890 AIzaSyD12345678901234567890');
    expect(scrubbed).not.toContain('abcdef123456');
    expect(scrubbed).not.toContain('sk-live1234567890');
    expect(scrubbed).not.toContain('AIzaSyD12345678901234567890');

    pushLog('error', ['[API] 请求失败 Bearer secret_token_999999']);
    const snapshot = buildSupportDiagnostics_ACU({ uiModeLabel: '高手模式' });
    expect(snapshot.errorCount).toBe(1);
    expect(snapshot.text).not.toContain('sk-topsecretvalue12345678');
    expect(snapshot.text).not.toContain('should-not-leak');
    expect(snapshot.text).not.toContain('secret_token_999999');
    expect(snapshot.text).toContain('高手模式');
  });

  it('首轮系统提示词仅含产品概览与专题目录，且包含 JPL Publication 95-9(NASA-CR-198884) 指令', () => {
    const prompt = buildSupportSystemPrompt_ACU({ uiModeLabel: '基础模式' });
    expect(prompt).toContain(SUPPORT_JPL_SPEC_DIRECTIVE_ACU);
    expect(prompt).toContain('回复遵循 JPL Publication 95-9(NASA-CR-198884)');
    expect(prompt).toContain('【产品概览】');
    expect(prompt).toContain('【知识库专题目录');
    expect(prompt).toContain(SUPPORT_KB_TOOL_NAME_ACU);
    expect(prompt).toContain('基础模式');
    // 详细专题正文不应在首轮直接塞入
    expect(prompt).not.toContain('=== 专题：全量故障排查手册');
    expect(prompt).not.toContain('=== 专题：交火模式（向量索引）');
    expect(prompt).not.toContain('用户授权附带的脱敏诊断信息');

    const promptWithDiag = buildSupportSystemPrompt_ACU({
      uiModeLabel: '高手模式',
      diagnosticsText: '【近期运行日志】\n- [ERROR] 401',
    });
    expect(promptWithDiag).toContain('用户授权附带的脱敏诊断信息');
  });
});

describe('support-assistant · API 解析与 Agent 按需调阅问答', () => {
  const originalSettings = settings_ACU;

  beforeEach(() => {
    resetLogBuffer();
    _set_settings_ACU({
      ...originalSettings,
      apiMode: 'custom',
      apiConfig: {
        url: 'https://api.example.com/v1',
        apiKey: 'sk-main-secret-12345678',
        model: 'gpt-4o-mini',
        customApiFormat: 'openai_compat',
        sendChannel: 'tavern',
      },
      apiPresets: [
        {
          name: '客服预设',
          apiMode: 'custom',
          apiConfig: {
            url: 'https://preset.example.com/v1',
            apiKey: 'sk-preset-secret-12345678',
            model: 'gpt-4o',
            customApiFormat: 'openai_compat',
            sendChannel: 'tavern',
            streamingEnabled: true,
          },
          tavernProfile: '',
        },
      ],
      defaultApiPresetName: '',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    _set_settings_ACU(originalSettings);
    resetLogBuffer();
  });

  it('支持复用指定预设与独立自定义 API，并在缺项或预设失效时给出明确提示', () => {
    const presetOk = resolveSupportApiTarget_ACU({ apiSource: 'preset', apiPresetName: '客服预设' });
    expect(presetOk.ok).toBe(true);
    expect(presetOk.model).toBe('gpt-4o');
    expect(presetOk.label).toBe('客服预设');

    const missingPreset = resolveSupportApiTarget_ACU({ apiSource: 'preset', apiPresetName: '不存在的预设' });
    expect(missingPreset.ok).toBe(false);

    const customMissing = resolveSupportApiTarget_ACU({
      apiSource: 'custom',
      customApiConfig: { url: '', apiKey: '', model: '' },
    });
    expect(customMissing.ok).toBe(false);

    const customOk = resolveSupportApiTarget_ACU({
      apiSource: 'custom',
      customApiConfig: {
        url: 'https://custom.example.com/v1',
        apiKey: 'sk-custom-99999999',
        model: 'deepseek-chat',
        customApiFormat: 'openai_compat',
        sendChannel: 'direct',
        maxTokens: 2048,
        temperature: 0.2,
      },
    });
    expect(customOk.ok).toBe(true);
    expect(customOk.label).toBe('独立 API');
    expect(customOk.model).toBe('deepseek-chat');
    expect(customOk.resolved?.apiConfig.sendChannel).toBe('direct');
  });

  it('模型先调用 read_support_kb 按需调阅专题详文，再结合详文返回最终答复', async () => {
    const capturedBodies: any[] = [];
    const spy = vi.spyOn(apiCall, 'postChatCompletionTurn_ACU').mockImplementation(async (body: any) => {
      capturedBodies.push(JSON.parse(JSON.stringify(body)));
      if (capturedBodies.length === 1) {
        return {
          content: '',
          toolCalls: [
            {
              id: 'call_kb_1',
              name: SUPPORT_KB_TOOL_NAME_ACU,
              arguments: JSON.stringify({ topic_ids: ['form-fill', 'troubleshooting'], reason: '排查自动填表不触发' }),
            },
          ],
        };
      }
      return {
        content: '请依次核对仪表盘自动更新开关、填表间隔与最新层不填表设置。',
        toolCalls: [],
      };
    });

    const progressMessages: string[] = [];
    const res = await askSupportAssistant_ACU({
      question: '为什么发完消息没有自动填表？',
      history: [],
      settings: {
        ...buildDefaultSupportAssistantSettings_ACU(),
        apiSource: 'preset',
        apiPresetName: '客服预设',
        includeDiagnostics: true,
      },
      uiModeLabel: '高手模式',
      onProgress: p => progressMessages.push(p.message),
    });

    expect(spy).toHaveBeenCalledTimes(2);
    // 第 1 轮：挂载了 read_support_kb 工具且强制非流式，仅发概览+目录+脱敏诊断
    expect(capturedBodies[0].stream).toBe(false);
    expect(capturedBodies[0].tools?.[0]?.function?.name).toBe(SUPPORT_KB_TOOL_NAME_ACU);
    expect(capturedBodies[0].messages[0].content).toContain('回复遵循 JPL Publication 95-9(NASA-CR-198884)');
    expect(capturedBodies[0].messages[0].content).toContain('用户授权附带的脱敏诊断信息');
    expect(capturedBodies[0].messages[0].content).not.toContain('=== 专题：填表工作台');

    // 第 2 轮：tool 消息里已注入 form-fill 与 troubleshooting 专题详文
    const toolMsg = capturedBodies[1].messages.find((m: any) => m.role === 'tool');
    expect(toolMsg?.tool_call_id).toBe('call_kb_1');
    expect(toolMsg?.content).toContain('=== 专题：填表工作台');
    expect(toolMsg?.content).toContain('=== 专题：全量故障排查手册');

    expect(res.lookupRounds).toBe(1);
    expect(res.matchedTopics.map(t => t.id)).toEqual(['overview', 'form-fill', 'troubleshooting']);
    expect(res.reply).toBe('请依次核对仪表盘自动更新开关、填表间隔与最新层不填表设置。');
    expect(progressMessages.some(m => m.includes('填表工作台'))).toBe(true);
  });

  it('中转接口拒绝 tools 报 400 时自动降级无 tools，并支持 <kb_lookup> 文本协议调阅', async () => {
    let calls = 0;
    const capturedBodies: any[] = [];
    vi.spyOn(apiCall, 'postChatCompletionTurn_ACU').mockImplementation(async (body: any) => {
      calls += 1;
      capturedBodies.push(JSON.parse(JSON.stringify(body)));
      if (calls === 1) {
        throw new apiCall.AgentApiHttpError_ACU(400, 'tools parameter not supported');
      }
      if (calls === 2) {
        return { content: '<kb_lookup>["api"]</kb_lookup>', toolCalls: [] };
      }
      return { content: '请检查 API 页的发送方式与接口协议设置。', toolCalls: [] };
    });

    const res = await askSupportAssistant_ACU({
      question: '直连报跨域怎么办？',
      history: [],
      settings: {
        ...buildDefaultSupportAssistantSettings_ACU(),
        apiSource: 'preset',
        apiPresetName: '客服预设',
      },
      uiModeLabel: '基础模式',
    });

    expect(calls).toBe(3);
    expect(capturedBodies[0].tools).toBeDefined();
    expect(capturedBodies[1].tools).toBeUndefined();
    expect(capturedBodies[2].tools).toBeUndefined();
    expect(res.lookupRounds).toBe(1);
    expect(res.matchedTopics.map(t => t.id)).toEqual(['overview', 'api']);
    expect(res.reply).toBe('请检查 API 页的发送方式与接口协议设置。');
  });

  it('简单问题可直接依据产品概览作答（零额外调阅轮次）', async () => {
    vi.spyOn(apiCall, 'postChatCompletionTurn_ACU').mockResolvedValue({
      content: '点击侧栏底部的「切换到高手模式」按钮即可切换。',
      toolCalls: [],
    });

    const res = await askSupportAssistant_ACU({
      question: '怎么切换到高手模式？',
      history: [],
      settings: {
        ...buildDefaultSupportAssistantSettings_ACU(),
        apiSource: 'preset',
        apiPresetName: '客服预设',
      },
      uiModeLabel: '基础模式',
    });

    expect(res.lookupRounds).toBe(0);
    expect(res.matchedTopics.map(t => t.id)).toEqual(['overview']);
    expect(res.reply).toContain('切换到高手模式');
  });
});
