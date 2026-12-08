/**
 * tests/service/ai/prompt-api-call.test.ts
 * AI API 调用 — prompt 组装 + 流式/非流式响应处理 单元测试
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const {
  mockSettings,
  mockCurrentAbortControllerRef,
  mockCurrentJsonTableData,
  mockSetCurrentAbortController,
  mockTrackAbortController,
  mockUntrackAbortController,
  mockGetApiConfigByPreset,
  mockGetPersonaDescription,
  mockGetCharDescription,
  mockGetConnectionManagerProfiles,
  mockGetHostRequestHeaders,
  mockApplyExcludeRulesToText,
  mockGetLatestAIMessageContent,
  mockGetPlotFromHistory,
  mockParseIfBlocksInContent,
  mockParseRandomTags,
  mockReplaceRandomVariables,
  mockReplaceDbSqlVariables,
  mockBuildCustomBody,
} = vi.hoisted(() => {
  const mockCurrentAbortControllerRef = { value: null as any };
  return {
    mockSettings: {
      tableApiPreset: '',
      charCardPrompt: [
        { role: 'SYSTEM', content: '系统提示词 $0 $1 $4' },
        { role: 'USER', content: '用户提示词 $U $C $6 $8' },
      ],
      tableContextExcludeTags: '',
      tableContextExcludeRules: [],
      streamingEnabled: false,
      promptTemplateSettings: { enabled: true },
    } as any,
    mockCurrentAbortControllerRef,
    mockCurrentJsonTableData: { sheet_0: { name: '表' } } as any,
    mockSetCurrentAbortController: vi.fn((v: any) => { mockCurrentAbortControllerRef.value = v; }),
    mockTrackAbortController: vi.fn(),
    mockUntrackAbortController: vi.fn(),
    mockGetApiConfigByPreset: vi.fn(),
    mockGetPersonaDescription: vi.fn(() => '用户设定'),
    mockGetCharDescription: vi.fn(() => '角色描述'),
    mockGetConnectionManagerProfiles: vi.fn(() => []),
    mockGetHostRequestHeaders: vi.fn(() => ({ 'X-Custom': 'test' })),
    mockApplyExcludeRulesToText: vi.fn((text: string) => text),
    mockGetLatestAIMessageContent: vi.fn(() => '最近AI内容'),
    mockGetPlotFromHistory: vi.fn(() => '上轮剧情'),
    mockParseIfBlocksInContent: vi.fn((text: string) => text),
    mockParseRandomTags: vi.fn((text: string) => text),
    mockReplaceRandomVariables: vi.fn((text: string) => text),
    mockReplaceDbSqlVariables: vi.fn((text: string) => text),
    mockBuildCustomBody: vi.fn((messages: any[], _config: any, _overrides: any = {}) => ({
      messages,
      model: 'gpt-4',
      max_tokens: 4096,
      temperature: 1.0,
      top_p: 0.95,
      stream: false,
    })),
  };
});

vi.mock('../../../src/service/runtime/state-manager', () => ({
  get currentAbortController_ACU() { return mockCurrentAbortControllerRef.value; },
  trackAbortController_ACU: mockTrackAbortController,
  untrackAbortController_ACU: mockUntrackAbortController,
  _set_currentAbortController_ACU: mockSetCurrentAbortController,
  currentJsonTableData_ACU: mockCurrentJsonTableData,
  settings_ACU: mockSettings,
}));

vi.mock('../../../src/data/gateways/host-state-gateway', () => ({
  getPersonaDescription_ACU: mockGetPersonaDescription,
  getCharDescription_ACU: mockGetCharDescription,
}));

vi.mock('../../../src/data/gateways/ai-gateway', () => ({
  getConnectionManagerProfiles_ACU: mockGetConnectionManagerProfiles,
  getHostRequestHeaders_ACU: mockGetHostRequestHeaders,
}));

vi.mock('../../../src/shared/utils', () => ({
  logDebug_ACU: vi.fn(),
  logError_ACU: vi.fn(),
  logWarn_ACU: vi.fn(),
  normalizeExcludeRules_ACU: (rules: any) => Array.isArray(rules) ? rules : [],
}));

vi.mock('../../../src/service/runtime/helpers-remaining', () => ({
  applyExcludeRulesToText_ACU: mockApplyExcludeRulesToText,
  getLatestAIMessageContent_ACU: mockGetLatestAIMessageContent,
  getPlotFromHistory_ACU: mockGetPlotFromHistory,
  parseIfBlocksInContent_ACU: mockParseIfBlocksInContent,
  parseRandomTags_ACU: mockParseRandomTags,
  replaceRandomVariables_ACU: mockReplaceRandomVariables,
}));

vi.mock('../../../src/service/runtime/template-vars/sql-query-var', () => ({
  replaceDbSqlVariables: mockReplaceDbSqlVariables,
}));

vi.mock('../../../src/service/template/chat-scope', () => ({
  getSortedSheetKeys_ACU: vi.fn((data: any) => Object.keys(data || {}).filter((key) => key.startsWith('sheet_'))),
}));

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

vi.mock('../../../src/service/ai/api-call', () => ({
  getApiConfigByPreset_ACU: mockGetApiConfigByPreset,
  buildCustomApiRequestBody_ACU: mockBuildCustomBody,
  // 代理到 stubGlobal fetch，保持既有 mockFetch 断言语义
  postChatCompletion_ACU: vi.fn(async (body: any, signal?: any) => {
    const res = await mockFetch('/api/backends/chat-completions/generate', {
      method: 'POST', headers: {}, body: JSON.stringify(body), signal,
    });
    if (!res.ok) { const errTxt = await res.text(); throw new Error(`API请求失败: ${res.status} ${errTxt}`); }
    const data = await res.json();
    return data?.choices?.[0]?.message?.content ?? data?.content ?? null;
  }),
  postChatCompletionTurn_ACU: vi.fn(async (body: any, signal?: any) => {
    const res = await mockFetch('/api/backends/chat-completions/generate', {
      method: 'POST', headers: {}, body: JSON.stringify(body), signal,
    });
    if (!res.ok) { const errTxt = await res.text(); throw new Error(`API请求失败: ${res.status} ${errTxt}`); }
    const data = await res.json();
    const message = data?.choices?.[0]?.message;
    const content = typeof message?.content === 'string' ? message.content : '';
    const toolCalls = (Array.isArray(message?.tool_calls) ? message.tool_calls : [])
      .filter((call: any) => call?.function?.name)
      .map((call: any) => ({ id: call.id, name: call.function.name, arguments: String(call.function.arguments ?? '{}') }));
    if (!content && toolCalls.length === 0) return null;
    return { content, toolCalls };
  }),
}));

import {
  buildTableFillSessionSubScope_ACU,
  callCustomOpenAI_ACU,
  extractAiUsageMetadata_ACU,
  handleApiResponse_ACU,
  RetryableAiResponseError_ACU,
} from '../../../src/service/ai/prompt-builder/prompt-api-call';
import {
  registerUiSurface_ACU,
  resetUiSurfaceRegistryForTests_ACU,
} from '../../../src/shared/ui-surface-registry';
import { buildTableFillNativeTools_ACU } from '../../../src/service/ai/prompt-builder/table-fill-tools';
import { estimateTextTokens_ACU } from '../../../src/service/ai/token-counter';
import { resetPresetConcurrencyLimiter_ACU } from '../../../src/service/ai/preset-concurrency-limiter';

beforeEach(() => {
  vi.clearAllMocks();
  resetPresetConcurrencyLimiter_ACU();
  mockCurrentAbortControllerRef.value = null;
  mockSettings.tableApiPreset = '';
  mockSettings.charCardPrompt = [
    { role: 'SYSTEM', content: '系统提示词 $0 $1 $4' },
    { role: 'USER', content: '用户提示词 $U $C $6 $8' },
  ];
  mockSettings.tableContextExcludeTags = '';
  mockSettings.tableContextExcludeRules = [];
  mockSettings.streamingEnabled = false;
  delete mockSettings.tableFillNativeToolsEnabled;
  mockSettings.promptTemplateSettings = { enabled: true };

  mockApplyExcludeRulesToText.mockImplementation((text: string) => text);
  mockParseIfBlocksInContent.mockImplementation((text: string) => text);
  mockParseRandomTags.mockImplementation((text: string) => text);
  mockReplaceRandomVariables.mockImplementation((text: string) => text);
  mockReplaceDbSqlVariables.mockImplementation((text: string) => text);
  mockGetApiConfigByPreset.mockReturnValue({
    apiMode: 'custom',
    apiConfig: { useMainApi: true, url: '', model: '', max_tokens: 4096 },
    tavernProfile: '',
  });
  mockGetPersonaDescription.mockReturnValue('用户设定');
  mockGetCharDescription.mockReturnValue('角色描述');
  mockGetPlotFromHistory.mockReturnValue('上轮剧情');
});

afterEach(() => {
  delete (globalThis as any).EjsTemplate;
});

// ═══ handleApiResponse_ACU（流式输出开关已剥离，恒非流式） ═══
describe('handleApiResponse_ACU', () => {

  it.each([
    [false, JSON.stringify({ error: 'quota exceeded', content: 'partial' })],
    [true, JSON.stringify({ error: { message: 'quota exceeded' } })],
    [true, 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\ndata: {"error":{"message":"quota exceeded"}}\n\ndata: [DONE]\n'],
    [true, 'data: {"type":"response.failed","response":{"error":{"message":"quota exceeded"}}}\n'],
  ])('明确的服务商错误使整个回复失败（stream=%s）', async (stream, body) => {
    await expect(handleApiResponse_ACU(new Response(body), stream)).rejects.toThrow('quota exceeded');
  });

  it('非流式模式：解析失败返回 null', async () => {
    const mockResponse = {
      json: vi.fn().mockRejectedValue(new Error('JSON 解析失败')),
    };
    const result = await handleApiResponse_ACU(mockResponse);
    expect(result).toBeNull();
  });

  it('非流式模式：响应体读取 AbortError 必须原样重抛', async () => {
    const abortError = new DOMException('body read aborted', 'AbortError');
    const mockResponse = { json: vi.fn().mockRejectedValue(abortError) };

    await expect(handleApiResponse_ACU(mockResponse, false)).rejects.toBe(abortError);
  });

  it('非流式模式：未知格式返回 null', async () => {
    const mockResponse = {
      json: vi.fn().mockResolvedValue({ unknownField: true }),
    };
    const result = await handleApiResponse_ACU(mockResponse);
    expect(result).toBeNull();
  });
});

// ═══ callCustomOpenAI_ACU — prompt 组装 ═══
describe('callCustomOpenAI_ACU — prompt 组装', () => {
  beforeEach(() => {
    mockGetApiConfigByPreset.mockReturnValue({
      apiMode: 'custom',
      apiConfig: { url: 'https://api.example.com', model: 'gpt-4', max_tokens: 4096, temperature: 1.0 },
    });
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'AI回复' } }] }),
    });
  });

  // 上游 3cd3824b：模板插件未必支持取消，停止填表只停本轮等待，迟到结果不得继续组装或发请求
  it.each(['resolve', 'reject'])('取消挂起的 EJS 等待，迟到 %s 不再发请求', async outcome => {
    const controller = new AbortController();
    let release!: (value: string) => void;
    let fail!: (error: Error) => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const pending = new Promise<string>((resolve, reject) => { release = resolve; fail = reject; });
    (globalThis as any).EjsTemplate = { evalTemplate: vi.fn(() => { entered(); return pending; }) };
    const request = callCustomOpenAI_ACU({}, controller);
    const rejected = expect(request).rejects.toMatchObject({ name: 'AbortError' });
    await started;
    controller.abort();
    await rejected;
    expect(mockUntrackAbortController).toHaveBeenCalledWith(controller);
    if (outcome === 'resolve') release('迟到模板');
    else fail(new Error('迟到失败'));
    await Promise.resolve();
    await Promise.resolve();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('已取消的调用不启动模板或网络', async () => {
    const controller = new AbortController();
    controller.abort();
    const evaluate = vi.fn();
    (globalThis as any).EjsTemplate = { evalTemplate: evaluate };
    await expect(callCustomOpenAI_ACU({}, controller)).rejects.toMatchObject({ name: 'AbortError' });
    expect(evaluate).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each(['Error', 'AbortError'])('模板 %s：普通失败仍回退原文，取消类失败原样抛出', async name => {
    const error = Object.assign(new Error('模板失败'), { name });
    (globalThis as any).EjsTemplate = { evalTemplate: vi.fn().mockRejectedValue(error) };
    if (name === 'AbortError') {
      await expect(callCustomOpenAI_ACU({})).rejects.toBe(error);
      expect(mockFetch).not.toHaveBeenCalled();
    } else {
      await expect(callCustomOpenAI_ACU({})).resolves.toBe('AI回复');
    }
  });

  it('占位符 $0/$1/$4/$6/$8/$9/$U/$C 被正确替换', async () => {
    mockSettings.charCardPrompt = [
      { role: 'USER', content: '表格:$0 消息:$1 世界书:$4 剧情:$6 额外:$8 内部已排除世界书:$9/$9 用户:$U 角色:$C' },
    ];

    const result = await callCustomOpenAI_ACU({
      tableDataText: '表格数据',
      messagesText: '消息数据',
      worldbookContent: '世界书数据',
      worldbookDatabaseExcludedContent: '仅保留非内部条目',
      manualExtraHint: '额外提示',
    });

    expect(result).toBe('AI回复');
    // 验证 generateRaw 收到的 messages 中占位符已被替换
    const calledMessages = JSON.parse(mockFetch.mock.calls[0][1].body).messages;
    const content = calledMessages[0].content;
    expect(content).toContain('表格:<table_data>\n表格数据\n</table_data>');
    expect(content).toContain('消息数据');
    expect(content).toContain('世界书数据');
    expect(content).toContain('上轮剧情');
    expect(content).toContain('额外提示');
    // [边界包裹] $9 与 $1/$4 同类，替换值带 <worldbook_data> 边界标签
    expect(content).toContain('内部已排除世界书:<worldbook_data>\n仅保留非内部条目\n</worldbook_data>/<worldbook_data>\n仅保留非内部条目\n</worldbook_data>');
    expect(content).toContain('用户设定');
    expect(content).toContain('角色描述');
    expect(content).not.toContain('$0');
    expect(content).not.toContain('$U');
  });

  it('R8-13：占位符后紧跟数字/字母时不当占位符（$100、$Cx 原样保留），后跟中文照常替换', async () => {
    mockSettings.charCardPrompt = [{ role: 'USER', content: '价格$100 代号$Cx 消息:$1。角色:$C级' }];
    await callCustomOpenAI_ACU({ messagesText: '消息数据' });
    const content = JSON.parse(mockFetch.mock.calls[0][1].body).messages[0].content;
    expect(content).toContain('价格$100');
    expect(content).toContain('代号$Cx');
    expect(content).toContain('消息:消息数据。');
    expect(content).toContain('角色:角色描述级');
  });

  it('填表原生工具开关开 + 非流式：请求挂载 table_sql 工具并合成工具调用结果', async () => {
    mockSettings.tableFillNativeToolsEnabled = true;
    mockSettings.streamingEnabled = false;
    mockSettings.charCardPrompt = [
      { role: 'USER', content: '## 输出格式（严格执行）\n\n<thought>\n[分析步骤]\n</thought>\n\n<content>\nX\n</content>\n\n## 关键规则\n1. 守规\n\n现在开始按此格式执行填表任务。', mainSlot: 'A', isMain: true },
    ];
    const firstSql = 'UPDATE t SET a = 1;';
    const remainingSql = 'INSERT INTO notes (text) VALUES (\'补写纪要\');';
    const reply = (id: string, sql?: string, finishInSameTurn = false) => ({
      ok: true,
      json: async () => ({ choices: [{ message: {
        content: '',
        tool_calls: [{ id, type: 'function', function: {
          name: sql === undefined ? 'table_fill_done' : 'table_sql',
          arguments: JSON.stringify(sql === undefined ? { confirmed: true } : { sql }),
        } }, ...(finishInSameTurn ? [{
          id: 'call_done_early', type: 'function', function: { name: 'table_fill_done', arguments: '{"confirmed":true}' },
        }] : [])],
      } }] }),
    });
    mockFetch.mockResolvedValueOnce(reply('call_first', firstSql, true))
      .mockResolvedValueOnce(reply('call_remaining', remainingSql))
      .mockResolvedValueOnce(reply('call_done'));
    const stageTableFillSql = vi.fn(async (sql: string) => ({ accepted: [sql.slice(0, -1)] }));

    const result = await callCustomOpenAI_ACU({ tableDataText: '数据' }, null, { stageTableFillSql });

    const overrides = mockBuildCustomBody.mock.calls[0][2];
    expect(overrides.tools.map((tool: any) => tool.function.name)).toEqual(['table_sql', 'table_fill_done']);
    expect(overrides.toolChoice).toBe('auto');
    // 开关开则主段整体切换为工具版（要求调用工具、正文不再写 SQL）。
    const sentMessages = mockBuildCustomBody.mock.calls[0][0];
    const sentText = sentMessages.map((message: any) => String(message.content)).join('\n');
    expect(sentText).toContain('必须调用 table_sql');
    expect(sentText).toContain('正文中不要再写任何 SQL');
    expect(result).toContain('<tableEdit>');
    expect(result).toContain(firstSql);
    expect(result).toContain(remainingSql);
    expect(stageTableFillSql.mock.calls).toEqual([[firstSql, []], [remainingSql, [firstSql.slice(0, -1)]]]);
    const secondMessages = mockBuildCustomBody.mock.calls[1][0];
    expect(secondMessages.at(-3)).toMatchObject({ role: 'assistant', tool_calls: [{ id: 'call_first' }, { id: 'call_done_early' }] });
    expect(secondMessages.at(-2)).toMatchObject({
      role: 'tool', tool_call_id: 'call_first', content: expect.stringContaining('只提交'),
    });
    expect(secondMessages.at(-1)).toMatchObject({
      role: 'tool', tool_call_id: 'call_done_early', content: expect.stringContaining('"status":"pending"'),
    });
    expect(mockBuildCustomBody.mock.calls[2][0].at(-1).tool_call_id).toBe('call_remaining');
  });

  it('整批无需填表时，首轮结束工具直接确认没有修改', async () => {
    mockSettings.tableFillNativeToolsEnabled = true;
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: {
        content: '所有表均允许保留原样。',
        tool_calls: [{ id: 'call_done', function: { name: 'table_fill_done', arguments: '{"confirmed":true}' } }],
      } }] }),
    });
    const stageTableFillSql = vi.fn();
    const onTableFillResponse = vi.fn();

    const result = await callCustomOpenAI_ACU({}, null, { stageTableFillSql, onTableFillResponse });

    expect(result).toContain('<tableEdit>\n\n</tableEdit>');
    expect(mockFetch).toHaveBeenCalledOnce();
    expect(stageTableFillSql).not.toHaveBeenCalled();
    expect(onTableFillResponse).toHaveBeenLastCalledWith(expect.stringContaining('table_fill_done({"confirmed":true})'), '');
  });

  it('只合并同一条回复内完全相同的工具调用', async () => {
    mockSettings.tableFillNativeToolsEnabled = true;
    const sql = "INSERT INTO notes (text) VALUES ('补写纪要')";
    const calls = [
      { id: 'call_1', function: { name: 'table_sql', arguments: JSON.stringify({ sql }) } },
      { id: 'call_2', function: { name: 'table_sql', arguments: JSON.stringify({ sql }) } },
    ];
    const reply = (...tool_calls: Array<{ id: string; function: { name: string; arguments: string } }>) => ({
      ok: true,
      json: async () => ({ choices: [{ message: { tool_calls } }] }),
    });
    mockFetch.mockResolvedValueOnce(reply(calls[0], calls[0], calls[1]))
      .mockResolvedValueOnce(reply(calls[0]))
      .mockResolvedValueOnce(reply({ id: 'done', function: { name: 'table_fill_done', arguments: '{"confirmed":true}' } }));
    const stageTableFillSql = vi.fn(async (statement: string) => ({ accepted: [statement] }));

    await callCustomOpenAI_ACU({}, null, { stageTableFillSql });

    expect(stageTableFillSql.mock.calls).toEqual([[sql, []], [sql, [sql]], [sql, [sql, sql]]]);
    expect(mockBuildCustomBody.mock.calls[1][0].at(-3)).toMatchObject({
      role: 'assistant', tool_calls: [{ id: 'call_1' }, { id: 'call_2' }],
    });
  });

  it('结束工具未明确确认时回执错误，等待下一轮确认', async () => {
    mockSettings.tableFillNativeToolsEnabled = true;
    const reply = (confirmed: boolean) => ({
      ok: true,
      json: async () => ({ choices: [{ message: {
        tool_calls: [{ function: { name: 'table_fill_done', arguments: JSON.stringify({ confirmed }) } }],
      } }] }),
    });
    mockFetch.mockResolvedValueOnce(reply(false)).mockResolvedValueOnce(reply(true));

    await expect(callCustomOpenAI_ACU({})).resolves.toBe('<tableEdit>\n\n</tableEdit>');

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockBuildCustomBody.mock.calls[1][0].at(-1).content).toContain('需要明确确认');
  });

  it('填表原生工具开关关：请求不挂工具，走旧正文路径（零变化）', async () => {
    mockSettings.tableFillNativeToolsEnabled = false;
    mockSettings.charCardPrompt = [{ role: 'USER', content: '## 输出格式（严格执行）\n\n正文' }];
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'AI回复' } }] }),
    });

    const result = await callCustomOpenAI_ACU({ tableDataText: '数据' });

    const overrides = mockBuildCustomBody.mock.calls[0][2];
    expect(overrides.tools).toBeUndefined();
    expect(result).toBe('AI回复');
    delete mockSettings.tableFillNativeToolsEnabled;
  });

  it('if seed 优先使用 prepare 阶段冻结的填表上下文范围', async () => {
    mockSettings.charCardPrompt = [{ role: 'USER', content: '<if seed="批次关键词">命中</if>' }];
    mockGetLatestAIMessageContent.mockReturnValue('聊天最新层，不应参与本批次判断');
    mockParseIfBlocksInContent.mockImplementation((text: string) => text);

    await callCustomOpenAI_ACU({
      tableDataText: '',
      messagesText: '当前最新对话内容:\n角色: 批次关键词',
      conditionalSeedContent: '批次关键词',
    });

    expect(mockParseIfBlocksInContent).toHaveBeenCalledWith(
      '<if seed="批次关键词">命中</if>',
      expect.objectContaining({ seedContent: '批次关键词' }),
      0,
    );
    expect(mockGetLatestAIMessageContent).not.toHaveBeenCalled();
  });

  it('conditionalSeedContent 为空字符串时也不回退聊天最新层', async () => {
    mockSettings.charCardPrompt = [{ role: 'USER', content: '<if seed="批次关键词">命中</if>' }];
    mockGetLatestAIMessageContent.mockReturnValue('聊天最新层，空范围时不得读取');
    mockParseIfBlocksInContent.mockImplementation((text: string) => text);

    await callCustomOpenAI_ACU({
      tableDataText: '',
      messagesText: '当前最新对话内容:\n(无最新对话内容)',
      // 新调用方明确传入空字符串：表示本次填表范围内没有可用的 AI 内容，
      // 必须使用空 seedContent，而不是回退读取聊天最新层。
      conditionalSeedContent: '',
    });

    expect(mockParseIfBlocksInContent).toHaveBeenCalledWith(
      '<if seed="批次关键词">命中</if>',
      expect.objectContaining({ seedContent: '' }),
      0,
    );
    expect(mockGetLatestAIMessageContent).not.toHaveBeenCalled();
  });


  it('charCardPrompt 为字符串时转为单段落', async () => {
    mockSettings.charCardPrompt = '纯字符串提示词 $0';

    await callCustomOpenAI_ACU({ tableDataText: '数据' });

    const calledMessages = JSON.parse(mockFetch.mock.calls[0][1].body).messages;
    expect(calledMessages).toHaveLength(1);
    expect(calledMessages[0].role).toBe('user');
    expect(calledMessages[0].content).toContain('数据');
  });

  it('getPersonaDescription 抛错时 $U 替换为空字符串', async () => {
    mockSettings.charCardPrompt = [{ role: 'USER', content: '用户:$U' }];
    mockGetPersonaDescription.mockImplementation(() => { throw new Error('获取失败'); });

    await callCustomOpenAI_ACU({});

    const content = JSON.parse(mockFetch.mock.calls[0][1].body).messages[0].content;
    expect(content).toBe('用户:');
  });

  it('在 EJS 之前替换已确认的表名 token，并将未知 token 原样保留', async () => {
    mockSettings.charCardPrompt = [{ role: 'USER', content: '表:{{人物关系表}} 未知:{{不存在的表}}' }];
    const ejsEvaluate = vi.fn(async (content: string) => content);
    (globalThis as any).EjsTemplate = { evalTemplate: ejsEvaluate };
    const resolveTableWorldbookContent = vi.fn(async (tableName: string) => (
      tableName.trim() === '人物关系表' ? '<worldbook_context>\n关系正文\n</worldbook_context>' : null
    ));

    await callCustomOpenAI_ACU({ resolveTableWorldbookContent });

    expect(resolveTableWorldbookContent).toHaveBeenCalledWith('人物关系表');
    expect(resolveTableWorldbookContent).toHaveBeenCalledWith('不存在的表');
    expect(ejsEvaluate).toHaveBeenCalledTimes(1);
    expect(ejsEvaluate.mock.calls[0][0]).not.toContain('<worldbook_context>\n关系正文\n</worldbook_context>');
    expect(ejsEvaluate.mock.calls[0][0]).toContain('未知:{{不存在的表}}');
    const content = JSON.parse(mockFetch.mock.calls[0][1].body).messages[0].content;
    expect(content).toContain('<worldbook_context>\n关系正文\n</worldbook_context>');
    expect(content).toContain('{{不存在的表}}');
  });

  it('$9 按填表上下文排除规则过滤（带 <worldbook_data> 边界包裹）', async () => {
    mockSettings.charCardPrompt = [{ role: 'USER', content: '$9' }];
    mockSettings.tableContextExcludeRules = ['已排除'];
    mockApplyExcludeRulesToText.mockImplementation((text: string) =>
      text.includes('已排除的世界书正文') ? '<worldbook_data>\n过滤后的世界书\n</worldbook_data>' : text);

    await callCustomOpenAI_ACU({ worldbookDatabaseExcludedContent: '已排除的世界书正文' });

    expect(mockApplyExcludeRulesToText).toHaveBeenCalledWith(expect.stringContaining('已排除的世界书正文'), expect.any(Object));
    expect(JSON.parse(mockFetch.mock.calls[0][1].body).messages[0].content).toBe('<worldbook_data>\n过滤后的世界书\n</worldbook_data>');
  });
});

describe('callCustomOpenAI_ACU — 填表纠错回灌', () => {
  beforeEach(() => {
    mockGetApiConfigByPreset.mockReturnValue({
      apiMode: 'custom',
      apiConfig: { url: 'https://api.example.com', model: 'gpt-4', max_tokens: 4096, temperature: 1.0 },
    });
    mockSettings.charCardPrompt = [
      { role: 'SYSTEM', content: '系统 $0' },
      { role: 'USER', content: '用户 $1' },
    ];
  });

  it('带纠错历史时，上次回复与纠错说明追加在原任务之后；本次原始回复回报给调用方', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ choices: [{ message: { content: '新回复' } }] }) });
    const onTableFillResponse = vi.fn();

    const result = await callCustomOpenAI_ACU({ tableDataText: '数据', messagesText: '聊天' }, null, {
      tableFillRetryHistory: [{ response: '<tableEdit>INSERT INTO missing (v) VALUES (1);</tableEdit>', error: '无法识别的目标表「missing」' }],
      onTableFillResponse,
    });

    const sent = mockBuildCustomBody.mock.calls[0][0];
    expect(sent.map((message: any) => message.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(sent[2].content).toBe('<tableEdit>INSERT INTO missing (v) VALUES (1);</tableEdit>');
    expect(sent[3].content).toContain('无法识别的目标表「missing」');
    // 纠错说明不进表格数据边界：表格数据里不该出现报错。
    expect(sent[0].content).not.toContain('missing');
    expect(result).toBe('新回复');
    expect(onTableFillResponse).toHaveBeenCalledWith('新回复');
  });

  it('回灌内容不经过模板处理：上次回复里的 $1、{{表名}} 原样保留', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ choices: [{ message: { content: 'ok' } }] }) });
    const resolveTableWorldbookContent = vi.fn(async () => '被解析');

    await callCustomOpenAI_ACU({ tableDataText: '数据', messagesText: '聊天', resolveTableWorldbookContent }, null, {
      tableFillRetryHistory: [{ response: '回复里有 $1 和 {{人物表}}', error: '报错 $0' }],
    });

    const sent = mockBuildCustomBody.mock.calls[0][0];
    expect(sent[2].content).toBe('回复里有 $1 和 {{人物表}}');
    expect(sent[3].content).toContain('报错 $0');
    expect(resolveTableWorldbookContent).not.toHaveBeenCalled();
  });

  it('并行调用中有无效参数时回执成功项和错误项，下一轮只补错误项', async () => {
    mockSettings.tableFillNativeToolsEnabled = true;
    const reply = (...args: string[]) => ({
      ok: true,
      json: async () => ({ choices: [{ message: {
        content: '分析完毕',
        tool_calls: args.map(arguments_ => ({ type: 'function', function: { name: 'table_sql', arguments: arguments_ } })),
      } }] }),
    });
    const firstSql = 'UPDATE t SET a = 1';
    const correctedSql = 'UPDATE n SET a = 2';
    mockFetch.mockResolvedValueOnce(reply(JSON.stringify({ sql: firstSql }), '{"sql": UPDATE'))
      .mockResolvedValueOnce(reply(JSON.stringify({ sql: correctedSql })))
      .mockResolvedValueOnce(reply('{"sql":""}'));
    const stageTableFillSql = vi.fn(async (sql: string) => ({ accepted: [sql] }));

    const result = await callCustomOpenAI_ACU({}, null, { stageTableFillSql });

    const receipt = mockBuildCustomBody.mock.calls[1][0].at(-1);
    expect(receipt).toMatchObject({ role: 'user', content: expect.stringContaining('工具参数不是合法 JSON') });
    expect(receipt.content).toContain('"status":"accepted"');
    expect(receipt.content).toContain('"status":"rejected"');
    expect(stageTableFillSql.mock.calls).toEqual([[firstSql, []], [correctedSql, [firstSql]]]);
    expect(result).toContain(firstSql + ';\n' + correctedSql + ';');
  });

  it('模型一直不确认完成时终止本轮，且不返回未完成的 SQL', async () => {
    mockSettings.tableFillNativeToolsEnabled = true;
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ choices: [{ message: {
        tool_calls: [{ function: { name: 'table_sql', arguments: '{"sql":"UPDATE t SET a = 1;"}' } }],
      } }] }),
    }).mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: '完成了' } }] }),
    });
    const report = vi.fn();
    const request = callCustomOpenAI_ACU({}, null, {
      onTableFillResponse: report,
      stageTableFillSql: vi.fn(async () => ({ accepted: ['UPDATE t SET a = 1'] })),
    });

    await expect(request).rejects.toBeInstanceOf(RetryableAiResponseError_ACU);
    await expect(request).rejects.toMatchObject({ continuationExhausted: true, message: expect.stringContaining('1 条操作未保存') });
    expect(mockFetch).toHaveBeenCalledTimes(8);
    expect(report.mock.calls.every(call => call.length === 1)).toBe(true);
  });

  it('暂存过程中停止填表时，不会发送下一轮请求', async () => {
    mockSettings.tableFillNativeToolsEnabled = true;
    const controller = new AbortController();
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ choices: [{ message: {
        tool_calls: [{ id: 'call_first', function: { name: 'table_sql', arguments: '{"sql":"UPDATE t SET a = 1;"}' } }],
      } }] }),
    });
    const report = vi.fn();
    const request = callCustomOpenAI_ACU({}, controller, {
      onTableFillResponse: report,
      stageTableFillSql: async () => {
        controller.abort();
        return { accepted: ['UPDATE t SET a = 1'] };
      },
    });

    await expect(request).rejects.toMatchObject({ name: 'AbortError' });
    expect(mockFetch).toHaveBeenCalledOnce();
    expect(report.mock.calls.every(call => call.length === 1)).toBe(true);
  });

  it('挂工具时纠错说明要求重新调用 table_sql', async () => {
    mockSettings.tableFillNativeToolsEnabled = true;
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ choices: [{ message: { content: '<tableEdit>UPDATE t SET a = 1;</tableEdit>' } }] }) });

    await callCustomOpenAI_ACU({ tableDataText: '数据' }, null, {
      tableFillRetryHistory: [{ response: '', error: 'table_sql 工具参数不是合法 JSON' }],
    });

    const sent = mockBuildCustomBody.mock.calls[0][0];
    expect(sent[sent.length - 1].content).toContain('重新调用 table_sql');
    delete mockSettings.tableFillNativeToolsEnabled;
  });

  it('空回时可重试错误的原始回复为空', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ choices: [{ message: { content: '' } }] }) });

    const error = await callCustomOpenAI_ACU({ tableDataText: '数据' }).catch(e => e);

    expect(error).toBeInstanceOf(RetryableAiResponseError_ACU);
    expect(error.rawResponse).toBe('');
  });
});

describe('callCustomOpenAI_ACU — 不可信内容模板隔离', () => {
  const UNTRUSTED_ATTACK = [
    '<%= "UNTRUSTED_EJS" %>',
    '<random min="1" max="1" />',
    '$random:untrusted',
    '{[sql "SELECT \'UNTRUSTED_SQL\'"]}',
    '{[db.untrusted.all()]}',
    '<if seed="UNTRUSTED_IF">UNTRUSTED_IF_BRANCH</if>',
    '{{untrusted.worldbook.token}}',
  ].join('|');
  const EXECUTED_MARKERS = [
    'EJS_EXECUTED', 'RANDOM_EXECUTED', 'RANDOM_VAR_EXECUTED',
    'SQL_EXECUTED', 'ORM_EXECUTED', 'IF_EXECUTED',
  ];

  const replaceLiteral = (text: string, needle: string, replacement: string): string => text.split(needle).join(replacement);

  function installActiveTemplateMocks(): void {
    (globalThis as any).EjsTemplate = {
      evalTemplate: vi.fn(async (content: string) => content
        .replace(/<%=\s*["']UNTRUSTED_EJS["']\s*%>/g, 'EJS_EXECUTED')
        .replace(/<%=\s*["']TRUSTED_EJS["']\s*%>/g, 'EJS_TRUSTED_RAN')),
    };
    mockParseRandomTags.mockImplementation((text: string) => text
      .replace(/<random min="1" max="1" \/>/g, 'RANDOM_EXECUTED')
      .replace(/<random min="7" max="7" \/>/g, '7'));
    mockReplaceRandomVariables.mockImplementation((text: string) => text.replace(/\$random:untrusted/g, 'RANDOM_VAR_EXECUTED'));
    mockReplaceDbSqlVariables.mockImplementation((text: string) => {
      let rendered = replaceLiteral(text, '{[sql "SELECT \'UNTRUSTED_SQL\'"]}', 'SQL_EXECUTED');
      rendered = replaceLiteral(rendered, '{[sql "SELECT TRUSTED_SQL"]}', 'SQL_TRUSTED_RAN');
      rendered = replaceLiteral(rendered, '{[db.untrusted.all()]}', 'ORM_EXECUTED');
      return replaceLiteral(rendered, '{[db.trusted.all()]}', 'ORM_TRUSTED_RAN');
    });
    mockParseIfBlocksInContent.mockImplementation((text: string) => {
      const rendered = replaceLiteral(text, '<if seed="TRUSTED_IF">TRUSTED_IF_BRANCH</if>', 'IF_TRUSTED_RAN');
      return replaceLiteral(rendered, '<if seed="UNTRUSTED_IF">UNTRUSTED_IF_BRANCH</if>', 'IF_EXECUTED');
    });
  }

  beforeEach(() => {
    mockGetApiConfigByPreset.mockReturnValue({
      apiMode: 'custom',
      apiConfig: { url: 'https://api.example.com', model: 'gpt-4', max_tokens: 4096 },
    });
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'AI回复' } }] }),
    });
    installActiveTemplateMocks();
  });

  it.each([
    {
      source: '$0 表格文本',
      prompt: '$0',
      dynamic: { tableDataText: UNTRUSTED_ATTACK },
      configure: () => {},
    },
    {
      source: '$1 聊天文本',
      prompt: '$1',
      dynamic: { messagesText: UNTRUSTED_ATTACK },
      configure: () => {},
    },
    {
      source: '$4 世界书文本',
      prompt: '$4',
      dynamic: { worldbookContent: UNTRUSTED_ATTACK },
      configure: () => {},
    },
    {
      source: '$6 上轮规划文本',
      prompt: '$6',
      dynamic: {},
      configure: () => mockGetPlotFromHistory.mockReturnValue(UNTRUSTED_ATTACK),
    },
    {
      source: '$8 手工提示文本',
      prompt: '$8',
      dynamic: { manualExtraHint: UNTRUSTED_ATTACK },
      configure: () => {},
    },
    {
      source: '$9 世界书排除文本',
      prompt: '$9',
      dynamic: { worldbookDatabaseExcludedContent: UNTRUSTED_ATTACK },
      configure: () => {},
    },
    {
      source: '$U 用户设定',
      prompt: '$U',
      dynamic: {},
      configure: () => mockGetPersonaDescription.mockReturnValue(UNTRUSTED_ATTACK),
    },
    {
      source: '$C 角色设定',
      prompt: '$C',
      dynamic: {},
      configure: () => mockGetCharDescription.mockReturnValue(UNTRUSTED_ATTACK),
    },
  ])('$source 在所有模板处理器执行时不可见，出站时仍完整保留', async ({ prompt, dynamic, configure }) => {
    configure();
    mockSettings.charCardPrompt = [{ role: 'USER', content: prompt }];
    const resolveTableWorldbookContent = vi.fn(async () => UNTRUSTED_ATTACK);

    await callCustomOpenAI_ACU({ ...dynamic, resolveTableWorldbookContent });

    for (const processor of [
      (globalThis as any).EjsTemplate.evalTemplate,
      mockParseRandomTags,
      mockReplaceRandomVariables,
      mockReplaceDbSqlVariables,
      mockParseIfBlocksInContent,
    ]) {
      expect(processor).toHaveBeenCalled();
      for (const call of processor.mock.calls) expect(call[0]).not.toContain(UNTRUSTED_ATTACK);
    }
    expect(resolveTableWorldbookContent).not.toHaveBeenCalled();
    const content = JSON.parse(mockFetch.mock.calls[0][1].body).messages[0].content;
    expect(content).toContain(UNTRUSTED_ATTACK);
    for (const marker of EXECUTED_MARKERS) expect(content).not.toContain(marker);
  });

  it('resolveTableWorldbookContent 的返回内容同样在所有模板处理器执行时不可见', async () => {
    mockSettings.charCardPrompt = [{ role: 'USER', content: '表世界书:{{trusted.worldbook}}' }];
    const resolveTableWorldbookContent = vi.fn(async () => UNTRUSTED_ATTACK);

    await callCustomOpenAI_ACU({ resolveTableWorldbookContent });

    expect(resolveTableWorldbookContent).toHaveBeenCalledWith('trusted.worldbook');
    const content = JSON.parse(mockFetch.mock.calls[0][1].body).messages[0].content;
    expect(content).toContain(UNTRUSTED_ATTACK);
    for (const marker of EXECUTED_MARKERS) expect(content).not.toContain(marker);
  });

  it('随机源重复且不可信值猜中首个 nonce 时仍选择无碰撞 token 并完整恢复', async () => {
    const fixedUuid = '11111111-1111-4111-8111-111111111111';
    const predictedToken = `__ACU_TABLE_FILL_UNTRUSTED_${fixedUuid}_0__`;
    const tablePayload = `${predictedToken}|TABLE_PAYLOAD_SENTINEL`;
    const chatPayload = 'CHAT_PAYLOAD_SENTINEL';
    const randomUuidSpy = vi.spyOn(globalThis.crypto, 'randomUUID').mockReturnValue(fixedUuid as `${string}-${string}-${string}-${string}-${string}`);
    mockSettings.charCardPrompt = [{ role: 'USER', content: '$0|$1' }];

    try {
      await callCustomOpenAI_ACU({ tableDataText: tablePayload, messagesText: chatPayload });
    } finally {
      randomUuidSpy.mockRestore();
    }

    const content = JSON.parse(mockFetch.mock.calls[0][1].body).messages[0].content;
    expect(content).toContain(tablePayload);
    expect(content).toContain(chatPayload);
  });

  it('可信 charCardPrompt 自身的 EJS/random/SQL/ORM/if 模板仍会执行', async () => {
    mockSettings.charCardPrompt = [{
      role: 'USER',
      content: [
        '<%= "TRUSTED_EJS" %>',
        '<random min="7" max="7" />',
        '{[sql "SELECT TRUSTED_SQL"]}',
        '{[db.trusted.all()]}',
        '<if seed="TRUSTED_IF">TRUSTED_IF_BRANCH</if>',
      ].join('|'),
    }];

    await callCustomOpenAI_ACU({});

    const content = JSON.parse(mockFetch.mock.calls[0][1].body).messages[0].content;
    expect(content).toContain('EJS_TRUSTED_RAN');
    expect(content).toContain('7');
    expect(content).toContain('SQL_TRUSTED_RAN');
    expect(content).toContain('ORM_TRUSTED_RAN');
    expect(content).toContain('IF_TRUSTED_RAN');
  });
});

// ═══ callCustomOpenAI_ACU — custom fetch 模式 ═══
describe('callCustomOpenAI_ACU — custom fetch 模式', () => {
  beforeEach(() => {
    mockGetApiConfigByPreset.mockReturnValue({
      apiMode: 'custom',
      apiConfig: { useMainApi: false, url: 'https://api.example.com', model: 'gpt-4', apiKey: 'sk-test', max_tokens: 4096 },
      tavernProfile: '',
    });
  });

  it('fetch 返回非 ok 时抛错', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      text: async () => 'Internal Server Error',
    });
    await expect(callCustomOpenAI_ACU({})).rejects.toThrow('500');
  });

  it('handleApiResponse 返回 null 时抛出可重试的模型响应错误', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ unknownFormat: true }),
    });
    const request = callCustomOpenAI_ACU({});
    await expect(request).rejects.toMatchObject({
      name: 'RetryableAiResponseError',
      code: 'empty_or_invalid_api_response',
    });
    await expect(request).rejects.toBeInstanceOf(RetryableAiResponseError_ACU);
  });

  it('custom fetch overrides 不含 temperature/topP/maxTokens', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'fetch回复' } }] }),
    });
    await callCustomOpenAI_ACU({});
    expect(mockBuildCustomBody).toHaveBeenCalled();
    const overrides = mockBuildCustomBody.mock.calls[mockBuildCustomBody.mock.calls.length - 1][2];
    expect(overrides).not.toHaveProperty('temperature');
    expect(overrides).not.toHaveProperty('topP');
    expect(overrides).not.toHaveProperty('maxTokens');
    expect(overrides.stripModelPrefix).toBe(false);
  });

});

// ═══ callCustomOpenAI_ACU — AbortController 管理 ═══
describe('callCustomOpenAI_ACU — AbortController 管理', () => {
  it('finally 块中 untrack 并重置 currentAbortController', async () => {
    mockGetApiConfigByPreset.mockReturnValue({
      apiMode: 'custom',
      apiConfig: { url: 'https://api.example.com', model: 'gpt-4', max_tokens: 4096 },
    });
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'AI回复' } }] }),
    });

    await callCustomOpenAI_ACU({});

    expect(mockTrackAbortController).toHaveBeenCalledTimes(1);
    expect(mockUntrackAbortController).toHaveBeenCalledTimes(1);
    // 传入的 AbortController 应该被 track 和 untrack
    const trackedController = mockTrackAbortController.mock.calls[0][0];
    const untrackedController = mockUntrackAbortController.mock.calls[0][0];
    expect(trackedController).toBe(untrackedController);
  });

  it('使用外部传入的 AbortController', async () => {
    mockGetApiConfigByPreset.mockReturnValue({
      apiMode: 'custom',
      apiConfig: { url: 'https://api.example.com', model: 'gpt-4', max_tokens: 4096 },
    });
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'AI回复' } }] }),
    });
    const externalController = new AbortController();

    await callCustomOpenAI_ACU({}, externalController);

    expect(mockSetCurrentAbortController).toHaveBeenCalledWith(externalController);
    expect(mockTrackAbortController).toHaveBeenCalledWith(externalController);
    expect(mockUntrackAbortController).toHaveBeenCalledWith(externalController);
  });

  it('API 调用失败后仍然执行 untrack', async () => {
    mockGetApiConfigByPreset.mockReturnValue({
      apiMode: 'custom',
      apiConfig: { url: 'https://api.example.com', model: 'gpt-4' },
    });
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      text: async () => 'boom',
    });

    await expect(callCustomOpenAI_ACU({})).rejects.toThrow();
    expect(mockUntrackAbortController).toHaveBeenCalledTimes(1);
  });

  // ═══════════════════════════════════════════════════════════════
  // options.tableApiPreset 覆盖
  // ═══════════════════════════════════════════════════════════════
  it('options.tableApiPreset 覆盖全局 tableApiPreset', async () => {
    mockSettings.tableApiPreset = 'global-preset';
    mockGetApiConfigByPreset.mockReturnValue({
      apiMode: 'custom',
      apiConfig: { url: 'https://api.example.com', model: 'gpt-4', max_tokens: 4096, temperature: 1.0 },
    });
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'AI回复内容' } }] }),
    });

    const dynamicContent = {
      tableDataText: '表格数据',
      messagesText: '消息',
      worldbookContent: '世界书',
      manualExtraHint: '',
    };

    await callCustomOpenAI_ACU(dynamicContent, null, { tableApiPreset: 'override-preset' });

    // getApiConfigByPreset 应被调用时传入 override-preset，而非 global-preset
    expect(mockGetApiConfigByPreset).toHaveBeenCalledWith('override-preset');
  });

  it('options 无 tableApiPreset 时使用全局 tableApiPreset', async () => {
    mockSettings.tableApiPreset = 'global-preset';
    mockGetApiConfigByPreset.mockReturnValue({
      apiMode: 'custom',
      apiConfig: { url: 'https://api.example.com', model: 'gpt-4', max_tokens: 4096, temperature: 1.0 },
    });
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'AI回复内容' } }] }),
    });

    const dynamicContent = {
      tableDataText: '表格数据',
      messagesText: '消息',
      worldbookContent: '世界书',
      manualExtraHint: '',
    };

    await callCustomOpenAI_ACU(dynamicContent, null, {});

    expect(mockGetApiConfigByPreset).toHaveBeenCalledWith('global-preset');
  });

  it('options 为 null 时使用全局 tableApiPreset', async () => {
    mockSettings.tableApiPreset = 'global-preset';
    mockGetApiConfigByPreset.mockReturnValue({
      apiMode: 'custom',
      apiConfig: { url: 'https://api.example.com', model: 'gpt-4', max_tokens: 4096, temperature: 1.0 },
    });
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'AI回复内容' } }] }),
    });

    const dynamicContent = {
      tableDataText: '表格数据',
      messagesText: '消息',
      worldbookContent: '世界书',
      manualExtraHint: '',
    };

    await callCustomOpenAI_ACU(dynamicContent, null, null);

    expect(mockGetApiConfigByPreset).toHaveBeenCalledWith('global-preset');
  });
});

// ═══ handleApiResponse_ACU — 流式/非流式响应解析 ═══
describe('handleApiResponse_ACU 响应解析', () => {
  it.each([false, true])('拒绝已达模型输出上限的内容（流式=%s）', async stream => {
    const content = '<plan>恰好闭合的第一段</plan>';
    const response = stream
      ? { text: async () => 'data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'length' }] }) + '\n\ndata: [DONE]\n' }
      : { json: async () => ({ choices: [{ message: { content }, finish_reason: 'length' }] }) };
    await expect(handleApiResponse_ACU(response, stream)).resolves.toBeNull();
  });
  beforeEach(() => {
    mockGetApiConfigByPreset.mockReturnValue({
      apiMode: 'custom',
      apiConfig: { url: 'https://api.example.com', model: 'gpt-4' },
    });
  });

  it('streamingEnabled 开启时解析 SSE 流式响应并拼接 delta 内容', async () => {
    mockSettings.streamingEnabled = true;
    const result = await handleApiResponse_ACU({
      text: async () =>
        [
          'data: {"choices":[{"delta":{"content":"你好"}}]}',
          'data: {"choices":[{"delta":{"content":"，世界"}}]}',
          'data: [DONE]',
          '',
        ].join('\n'),
    });
    expect(result).toBe('你好，世界');
  });

  it('streamingEnabled 开启且流中无内容时返回 null', async () => {
    mockSettings.streamingEnabled = true;
    const result = await handleApiResponse_ACU({
      text: async () => 'data: {"choices":[{"delta":{}}]}\ndata: [DONE]\n',
    });
    expect(result).toBeNull();
  });

  it('R8-02：给了进度回调时逐块读取响应体，每块到达回调一次（含跨块切开的多字节字符）', async () => {
    const encoder = new TextEncoder();
    const full = encoder.encode(['data: {"choices":[{"delta":{"content":"你好"}}]}', 'data: [DONE]', ''].join('\n'));
    const cut = full.indexOf(0xe4) + 1; // 切在「你」的 UTF-8 中间
    const chunks = [full.slice(0, cut), full.slice(cut)];
    const text = vi.fn();
    const onProgress = vi.fn();
    const result = await handleApiResponse_ACU({
      text,
      body: { getReader: () => ({ read: async () => (chunks.length ? { done: false, value: chunks.shift() } : { done: true, value: undefined }) }) },
    }, true, undefined, { onProgress });
    expect(result).toBe('你好');
    expect(onProgress).toHaveBeenCalledTimes(2);
    expect(text).not.toHaveBeenCalled();
  });

  it('逐块读取成功后释放 reader 锁且不取消流', async () => {
    const chunks = [new TextEncoder().encode('data: {"choices":[{"delta":{"content":"好"}}]}\ndata: [DONE]\n')];
    const cancel = vi.fn(async () => {});
    const releaseLock = vi.fn();
    const result = await handleApiResponse_ACU({
      text: vi.fn(),
      body: { getReader: () => ({ read: async () => (chunks.length ? { done: false, value: chunks.shift() } : { done: true, value: undefined }), cancel, releaseLock }) },
    }, true, undefined, { onProgress: vi.fn() });
    expect(result).toBe('好');
    expect(cancel).not.toHaveBeenCalled();
    expect(releaseLock).toHaveBeenCalledTimes(1);
  });

  it('逐块读取出错时取消 reader 并释放锁，错误原样抛出', async () => {
    const cancel = vi.fn(async () => { throw new Error('cancel 失败应被吞掉'); });
    const releaseLock = vi.fn(() => { throw new Error('releaseLock 失败应被吞掉'); });
    const readError = Object.assign(new Error('流中断'), { name: 'AbortError' });
    await expect(handleApiResponse_ACU({
      text: vi.fn(),
      body: { getReader: () => ({ read: async () => { throw readError; }, cancel, releaseLock }) },
    }, true, undefined, { onProgress: vi.fn() })).rejects.toBe(readError);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(releaseLock).toHaveBeenCalledTimes(1);
  });

  it('R8-07：不发 [DONE] 但有 finish_reason 的 OpenAI 兼容流按完整处理', async () => {
    const result = await handleApiResponse_ACU({
      text: async () => ['data: {"choices":[{"delta":{"content":"甲"}}]}', 'data: {"choices":[{"delta":{"content":"乙"},"finish_reason":"stop"}]}', ''].join('\n'),
    }, true);
    expect(result).toBe('甲乙');
  });

  it('R8-07：Responses 流（output_text.delta + response.completed）可解析', async () => {
    const result = await handleApiResponse_ACU({
      text: async () => [
        'data: {"type":"response.output_text.delta","delta":"你"}',
        'data: {"type":"response.output_text.delta","delta":"好"}',
        'data: {"type":"response.completed","response":{}}',
        '',
      ].join('\n'),
    }, true);
    expect(result).toBe('你好');
  });

  it('数据库直接发送的 Gemini Interactions 流（step.start/step.delta + interaction.completed）可解析，思考摘要不进正文', async () => {
    const result = await handleApiResponse_ACU({
      text: async () => [
        'data: {"event_type":"interaction.created","interaction":{}}',
        'data: {"event_type":"step.start","index":0,"step":{"type":"thought","summary":[]}}',
        'data: {"event_type":"step.delta","index":0,"delta":{"type":"thought_summary","content":{"type":"text","text":"想"}}}',
        'data: {"event_type":"step.stop","index":0}',
        'data: {"event_type":"step.start","index":1,"step":{"type":"model_output","content":[{"type":"text","text":"开"}]}}',
        'data: {"event_type":"step.delta","index":1,"delta":{"type":"text","text":"头"}}',
        'data: {"event_type":"step.stop","index":1}',
        'data: {"event_type":"interaction.completed","interaction":{"usage":{"total_input_tokens":3,"total_output_tokens":2}}}',
        '',
      ].join('\n'),
    }, true);
    expect(result).toBe('开头');
  });

  it('R8-07：Gemini 流（candidates.parts.text + finishReason）可解析', async () => {
    const result = await handleApiResponse_ACU({
      text: async () => [
        'data: {"candidates":[{"content":{"parts":[{"text":"一"}]}}]}',
        'data: {"candidates":[{"content":{"parts":[{"text":"二"}]},"finishReason":"STOP"}]}',
        '',
      ].join('\n'),
    }, true);
    expect(result).toBe('一二');
  });

  it('R8-07：既无 [DONE] 也无任何结束信号的流仍按截断处理', async () => {
    const result = await handleApiResponse_ACU({
      text: async () => 'data: {"choices":[{"delta":{"content":"半截"}}]}\n',
    }, true);
    expect(result).toBeNull();
  });

  it('流式模式：响应体读取 AbortError 必须原样重抛', async () => {
    const abortError = new DOMException('stream body read aborted', 'AbortError');

    await expect(handleApiResponse_ACU({ text: vi.fn().mockRejectedValue(abortError) }, true)).rejects.toBe(abortError);
  });
});

describe('usage 提取与合并（上游 bb20a45f 移植）', () => {
  it('非流式模式：usage 与 usageMetadata 按已报告字段合并，usageMetadata 后覆盖', async () => {
    mockSettings.streamingEnabled = false;
    const onUsage = vi.fn();
    const result = await handleApiResponse_ACU({
      json: async () => ({
        choices: [{ message: { content: '回复' } }],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 4,
          prompt_tokens_details: { cached_tokens: 3 },
          cache_creation_input_tokens: 6,
        },
        usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 5, cachedContentTokenCount: 0 },
      }),
    }, null, onUsage);

    expect(result).toBe('回复');
    expect(onUsage).toHaveBeenCalledOnce();
    expect(onUsage).toHaveBeenCalledWith({ promptTokens: 12, completionTokens: 5, cachedTokens: 0, cacheWriteTokens: 6 });
  });

  it('流式模式：多个 usage 片段只覆盖后续已定义字段，结束后仅回调一次', async () => {
    mockSettings.streamingEnabled = true;
    const onUsage = vi.fn();
    // 本库流式为 text() 整读形态（上游为 body.getReader 增量），SSE 片段拼接为整段文本验证同一 usage 合并语义。
    // 第二参传 undefined（非 null）才能落回 settings 判定流式开关；本库语义 null=明确非流式。
    const result = await handleApiResponse_ACU({
      text: async () =>
        [
          'data: {"choices":[{"delta":{"content":"你"}}],"usage":{"prompt_tokens":100,"prompt_tokens_details":{"cached_tokens":80}}}',
          'data: {"choices":[{"delta":{"content":"好"}}],"usageMetadata":{"candidatesTokenCount":8}}',
          'data: {"choices":[],"usage":{"prompt_tokens_details":{"cached_tokens":0},"cache_creation_input_tokens":12}}',
          'data: [DONE]',
          '',
        ].join('\n'),
    }, undefined, onUsage);

    expect(result).toBe('你好');
    expect(onUsage).toHaveBeenCalledOnce();
    expect(onUsage).toHaveBeenCalledWith({
      promptTokens: 100,
      completionTokens: 8,
      cachedTokens: 0,
      cacheWriteTokens: 12,
    });
  });

  it('字段缺失保持 undefined，明确报告 0 保持 0', () => {
    expect(extractAiUsageMetadata_ACU({ prompt_tokens: 10, completion_tokens: 5 })).toEqual({ promptTokens: 10, completionTokens: 5 });
    expect(extractAiUsageMetadata_ACU({
      prompt_tokens: 0,
      completion_tokens: 0,
      prompt_tokens_details: { cached_tokens: 0 },
      cache_creation_input_tokens: 0,
    })).toEqual({ promptTokens: 0, completionTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 });
  });

  it('按优先级选择首个合法整数，首选明确 0 不被后备非零值覆盖', () => {
    expect(extractAiUsageMetadata_ACU({
      prompt_tokens: 0,
      input_tokens: 99,
      completion_tokens: -1,
      output_tokens: 2.5,
      candidatesTokenCount: 4,
      prompt_tokens_details: { cached_tokens: 'invalid' },
      input_tokens_details: { cached_tokens: 6 },
      cache_creation_input_tokens: 3,
    })).toEqual({ promptTokens: 0, completionTokens: 4, cachedTokens: 6, cacheWriteTokens: 3 });
  });

  it('兼容 Anthropic、DeepSeek 与 Gemini usage 字段', () => {
    expect(extractAiUsageMetadata_ACU({
      input_tokens: 12,
      output_tokens: 5,
      cache_read_input_tokens: 8,
      cache_creation_input_tokens: 2,
    })).toEqual({ promptTokens: 12, completionTokens: 5, cachedTokens: 8, cacheWriteTokens: 2 });
    expect(extractAiUsageMetadata_ACU({
      prompt_tokens: 20,
      completion_tokens: 7,
      prompt_cache_hit_tokens: 16,
      cache_write_input_tokens: 4,
    })).toEqual({ promptTokens: 20, completionTokens: 7, cachedTokens: 16, cacheWriteTokens: 4 });
    expect(extractAiUsageMetadata_ACU({
      promptTokenCount: 9,
      candidatesTokenCount: 3,
      cachedContentTokenCount: 5,
      cache_write_tokens: 1,
    })).toEqual({ promptTokens: 9, completionTokens: 3, cachedTokens: 5, cacheWriteTokens: 1 });
  });
});

describe('callCustomOpenAI_ACU 上下文上限世界书裁剪', () => {
  afterEach(() => {
    resetUiSurfaceRegistryForTests_ACU();
  });

  it('首轮预算内保留条目，后续工具轮计入回执、调用参数与工具定义后再削减', async () => {
    mockSettings.tableFillNativeToolsEnabled = true;
    mockSettings.charCardPrompt = [{ role: 'USER', content: '任务：$4' }];
    const toolTokens = estimateTextTokens_ACU(JSON.stringify(buildTableFillNativeTools_ACU()));
    mockGetApiConfigByPreset.mockReturnValue({
      apiMode: 'custom',
      apiConfig: { url: 'https://api.example.com/v1', model: 'm', contextLimitTokens: toolTokens + 870 },
    });
    const entry = { bookName: '附加书', uid: 1, type: 'keyword', content: 'KEEP_IN_FIRST'.repeat(90) };
    const sql = `INSERT INTO notes (text) VALUES ('${'新'.repeat(420)}');`;
    const reply = (name: string, args: object) => ({
      ok: true,
      json: async () => ({ choices: [{ message: {
        tool_calls: [{ id: name, function: { name, arguments: JSON.stringify(args) } }],
      } }] }),
    });
    mockFetch.mockResolvedValueOnce(reply('table_sql', { sql }))
      .mockResolvedValueOnce(reply('table_fill_done', { confirmed: true }));
    const result = await callCustomOpenAI_ACU({
      worldbookContent: entry.content,
      worldbookCollected: { entries: [entry], primaryBookName: '主书', agentGreenlightKeys: [] },
    }, null, { stageTableFillSql: async (statement: string) => ({ accepted: [statement] }) });
    const [first, followup] = mockBuildCustomBody.mock.calls;
    expect(first[0][0].content).toContain('KEEP_IN_FIRST');
    expect(followup[0][0].content).not.toContain('KEEP_IN_FIRST');
    expect(followup[0].at(-2).tool_calls[0].function.arguments).toContain(sql);
    expect(followup[0].at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'table_sql' });
    expect(result).toContain(sql);
  });

  it('预设配置 contextLimitTokens 且超限时按优先级削减 $4 世界书条目并弹出提醒', async () => {
    const showToast = vi.fn();
    registerUiSurface_ACU({
      openSettings: async () => true,
      openVisualizer: async () => true,
      refreshVisualizer: async () => {},
      showToast,
    });
    mockGetApiConfigByPreset.mockReturnValue({
      apiMode: 'custom',
      apiConfig: {
        url: 'https://api.example.com/v1',
        model: 'gpt-4',
        contextLimitTokens: 120,
      },
      tavernProfile: '',
    });
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: '<tableEdit></tableEdit>' } }] }),
    });
    const entries = [
      { bookName: '附加书', uid: 1, type: 'keyword', comment: '可裁剪绿灯', content: 'EXTRA_GREEN_'.repeat(30) },
      { bookName: '主书', uid: 2, type: 'constant', comment: '主书蓝灯', content: 'KEEP_BLUE' },
    ];
    await callCustomOpenAI_ACU({
      tableDataText: '表数据',
      messagesText: '对话',
      worldbookContent: `${entries[0].content}\n\n${entries[1].content}`,
      worldbookDatabaseExcludedContent: '',
      worldbookCollected: {
        entries,
        primaryBookName: '主书',
        agentGreenlightKeys: [],
      },
      manualExtraHint: '',
    });

    const sentMessages = mockBuildCustomBody.mock.calls[0][0];
    expect(sentMessages[0].content).not.toContain('EXTRA_GREEN_');
    expect(sentMessages[0].content).toContain('KEEP_BLUE');
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'warning',
      text: expect.stringContaining('【填表】上下文触发上限'),
    }));
  });

  it('预设配置 maxConcurrency 时按并发上限排队（标准填表与原生工具调用路径）', async () => {
    const createDeferred = <T = void>() => {
      let resolve!: (value: T | PromiseLike<T>) => void;
      const promise = new Promise<T>((res) => { resolve = res; });
      return { promise, resolve };
    };

    mockSettings.tableApiPreset = '限流填表预设';
    mockGetApiConfigByPreset.mockReturnValue({
      apiMode: 'custom',
      apiConfig: {
        url: 'https://api.example.com/v1',
        model: 'gpt-4',
        maxConcurrency: 1,
      },
      tavernProfile: '',
      resolvedPresetName: '限流填表预设',
    });

    const gate1 = createDeferred<any>();
    const gate2 = createDeferred<any>();
    mockFetch
      .mockImplementationOnce(() => gate1.promise)
      .mockImplementationOnce(() => gate2.promise);

    const p1 = callCustomOpenAI_ACU({ tableDataText: '表1', messagesText: '对话1' });
    const p2 = callCustomOpenAI_ACU({ tableDataText: '表2', messagesText: '对话2' });

    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(mockFetch).toHaveBeenCalledTimes(1);

    gate1.resolve({ ok: true, json: async () => ({ choices: [{ message: { content: 'res1' } }] }) });
    expect(await p1).toBe('res1');
    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));

    gate2.resolve({ ok: true, json: async () => ({ choices: [{ message: { content: 'res2' } }] }) });
    expect(await p2).toBe('res2');

    // 原生工具调用路径同样受 maxConcurrency 约束，且轮次间释放后同一串行链可推进下一轮
    const prevNativeTools = mockSettings.tableFillNativeToolsEnabled;
    mockSettings.tableFillNativeToolsEnabled = true;
    try {
      const toolGate1 = createDeferred<any>();
      const toolGate2 = createDeferred<any>();
      const toolGate3 = createDeferred<any>();
      mockFetch
        .mockImplementationOnce(() => toolGate1.promise)
        .mockImplementationOnce(() => toolGate2.promise)
        .mockImplementationOnce(() => toolGate3.promise);

      const toolOpts = { stageTableFillSql: async (statement: string) => ({ accepted: [statement] }) };
      const tp1 = callCustomOpenAI_ACU({ tableDataText: '工具表1', messagesText: '对话1' }, null, toolOpts);
      const tp2 = callCustomOpenAI_ACU({ tableDataText: '工具表2', messagesText: '对话2' }, null, toolOpts);

      await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(3));
      toolGate1.resolve({
        ok: true,
        json: async () => ({ choices: [{ message: { tool_calls: [{ id: 'c1', function: { name: 'table_sql', arguments: JSON.stringify({ sql: 'INSERT INTO t VALUES (1);' }) } }] } }] }),
      });
      // tp1 第 2 轮进入排队时，tp2 先拿到先排到的槽位，整个过程始终最多 1 个在途 fetch
      await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(4));
      toolGate2.resolve({
        ok: true,
        json: async () => ({ choices: [{ message: { tool_calls: [{ id: 'c2', function: { name: 'table_fill_done', arguments: JSON.stringify({ confirmed: true }) } }] } }] }),
      });
      await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(5));
      toolGate3.resolve({
        ok: true,
        json: async () => ({ choices: [{ message: { tool_calls: [{ id: 'c3', function: { name: 'table_fill_done', arguments: JSON.stringify({ confirmed: true }) } }] } }] }),
      });

      const [tr1, tr2] = await Promise.all([tp1, tp2]);
      expect(tr1).toContain('INSERT INTO t VALUES (1);');
      expect(tr2).toBe('<tableEdit>\n\n</tableEdit>');
    } finally {
      mockSettings.tableFillNativeToolsEnabled = prevNativeTools;
    }
  });

  it('填表按分组与目标表列表生成稳定的 sessionSubScope 并传给 buildCustomApiRequestBody_ACU', async () => {
    expect(buildTableFillSessionSubScope_ACU(1, ['sheet_b', 'sheet_a', 'sheet_a'])).toBe('group:1:sheets:sheet_a,sheet_b');
    expect(buildTableFillSessionSubScope_ACU(2, undefined)).toBe('group:2');
    expect(buildTableFillSessionSubScope_ACU(undefined, ['sheet_x'])).toBe('sheets:sheet_x');

    mockGetApiConfigByPreset.mockReturnValue({
      apiMode: 'custom',
      apiConfig: { url: 'https://api.example.com/v1', model: 'gpt-4', max_tokens: 4096 },
      tavernProfile: '',
    });
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ choices: [{ message: { content: '<tableEdit></tableEdit>' } }] }) });

    await callCustomOpenAI_ACU(
      { tableDataText: '表1', messagesText: '对话1' },
      null,
      { groupId: 3, targetSheetKeys: ['sheet_2', 'sheet_1'] },
    );

    const lastCallOverrides = mockBuildCustomBody.mock.calls.at(-1)?.[2];
    expect(lastCallOverrides?.sessionNamespace).toBe('table-fill');
    expect(lastCallOverrides?.sessionSubScope).toBe('group:3:sheets:sheet_1,sheet_2');
  });
});
