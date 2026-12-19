/**
 * AI 客服 Agent 问答服务：
 * - 首轮仅向模型提供「产品概览」与「知识库专题目录」
 * - 模型自主判断是否需要调用 read_support_kb（或文本 <kb_lookup> 兜底）按需调阅专题详文
 * - 兼容原生工具调用与不支持 tools 的中转接口（400 自动降级为无 tools 文本调阅）
 */
import { throwIfAborted_ACU } from '../../shared/abort-signal';
import { assertSafeHttpEndpoint_ACU } from '../../shared/utils';
import {
  AgentApiHttpError_ACU,
  buildCustomApiRequestBody_ACU,
  postChatCompletionTurn_ACU,
  testApiConnection_ACU,
  type AiUsageMetadata_ACU,
  type ApiConnectionTestResult_ACU,
  type ChatCompletionTurn_ACU,
} from '../ai/api-call';
import { fetchAvailableModels_ACU, type FetchModelsResult } from '../ai/ai-service';
import { withPresetConcurrencyLimit_ACU } from '../ai/preset-concurrency-limiter';
import { acquirePresetRateLimitSlot_ACU } from '../ai/preset-rate-limiter';
import {
  resolveApiConfigByPreset_ACU,
  resolvePresetConcurrencyKey_ACU,
} from '../settings/api-preset-service';
import {
  formatSupportKbCatalog_ACU,
  formatSupportKbTopicDoc_ACU,
  getSupportDetailTopicIds_ACU,
  getSupportKbTopicById_ACU,
  getSupportOverviewTopic_ACU,
  type SupportKbTopic_ACU,
} from './knowledge-base';
import {
  buildSupportDiagnostics_ACU,
  type SupportDiagnosticsOptions_ACU,
} from './support-diagnostics';
import {
  normalizeSupportAssistantSettings_ACU,
  type SupportAssistantSettings_ACU,
  type SupportCustomApiConfig_ACU,
} from './support-settings';

export interface SupportChatTurn_ACU {
  role: 'user' | 'assistant';
  content: string;
}

export interface SupportApiResolution_ACU {
  ok: boolean;
  label: string;
  model: string;
  error?: string;
  resolved?: {
    apiMode: string;
    apiConfig: Record<string, any>;
    tavernProfile: string;
    presetName: string;
    nonPrefillSupport?: boolean;
    publicServiceMode?: boolean;
    jsonFormatOutput?: boolean;
  };
}

export interface SupportAgentProgress_ACU {
  phase: 'analyzing' | 'reading_kb' | 'answering';
  message: string;
  topicTitles?: string[];
}

export interface AskSupportAssistantOptions_ACU {
  question: string;
  history: readonly SupportChatTurn_ACU[];
  settings: SupportAssistantSettings_ACU;
  uiModeLabel?: string;
  diagnosticsOptions?: SupportDiagnosticsOptions_ACU;
  signal?: AbortSignal | null;
  onProgress?: (progress: SupportAgentProgress_ACU) => void;
}

export interface AskSupportAssistantResult_ACU {
  reply: string;
  matchedTopics: Pick<SupportKbTopic_ACU, 'id' | 'title'>[];
  lookupRounds: number;
  usedDiagnostics: boolean;
  apiLabel: string;
  model: string;
  usage?: AiUsageMetadata_ACU;
}

const MAX_HISTORY_MESSAGES_ACU = 20;
const MAX_HISTORY_MESSAGE_CHARS_ACU = 4000;
const MAX_AGENT_ROUNDS_ACU = 4;
const MAX_TOPICS_PER_LOOKUP_ACU = 4;

export const SUPPORT_KB_TOOL_NAME_ACU = 'read_support_kb';
export const SUPPORT_JPL_SPEC_DIRECTIVE_ACU = '回复遵循 JPL Publication 95-9(NASA-CR-198884)';

const KB_LOOKUP_TAG_RE = /<kb_lookup>([\s\S]*?)<\/kb_lookup>/i;

export function buildSupportKbNativeTool_ACU() {
  return {
    type: 'function',
    function: {
      name: SUPPORT_KB_TOOL_NAME_ACU,
      description: '按专题 ID 调阅 UnbirthDB 产品知识库的详细文档。可一次调阅 1～4 个相关专题；拿到详文后再整理回答。',
      parameters: {
        type: 'object',
        properties: {
          topic_ids: {
            type: 'array',
            items: {
              type: 'string',
              enum: getSupportDetailTopicIds_ACU(),
            },
            description: '需要查阅的专题 ID 列表，例如 ["api", "troubleshooting"]。',
          },
          reason: {
            type: 'string',
            description: '简述为什么需要查阅这些专题（可选）。',
          },
        },
        required: ['topic_ids'],
        additionalProperties: false,
      },
    },
  };
}

export function resolveSupportApiTarget_ACU(rawSettings: unknown): SupportApiResolution_ACU {
  const settings = normalizeSupportAssistantSettings_ACU(rawSettings);

  if (settings.apiSource === 'custom') {
    const custom = settings.customApiConfig;
    if (!custom.url) {
      return { ok: false, label: '独立 API', model: '', error: '请先在 AI 客服中填写独立 API 的端点地址（基础 URL）。' };
    }
    try {
      assertSafeHttpEndpoint_ACU(custom.url);
    } catch (error: any) {
      return { ok: false, label: '独立 API', model: '', error: String(error?.message || '独立 API 端点地址无效，请检查后重试。') };
    }
    if (!custom.model) {
      return { ok: false, label: '独立 API', model: '', error: '请先在 AI 客服中填写或拉取选择独立 API 的模型名。' };
    }
    return {
      ok: true,
      label: '独立 API',
      model: custom.model,
      resolved: {
        apiMode: 'custom',
        apiConfig: {
          url: custom.url,
          apiKey: custom.apiKey,
          model: custom.model,
          customApiFormat: custom.customApiFormat,
          sendChannel: custom.sendChannel,
          max_tokens: custom.maxTokens,
          temperature: custom.temperature,
          streamingEnabled: false,
        },
        tavernProfile: '',
        presetName: 'AI 客服独立 API',
        nonPrefillSupport: false,
        publicServiceMode: false,
        jsonFormatOutput: false,
      },
    };
  }

  const presetName = settings.apiPresetName;
  const resolved = resolveApiConfigByPreset_ACU(presetName);
  if (presetName && !resolved.resolved) {
    return {
      ok: false,
      label: presetName,
      model: '',
      error: `所选 API 预设「${presetName}」已不存在，请在上方重新选择预设或改用独立 API。`,
    };
  }
  const apiConfig: Record<string, any> = resolved.apiConfig || {};
  const url = String(apiConfig.url || '').trim();
  const model = String(apiConfig.model || '').trim();
  if (!url || !model) {
    return {
      ok: false,
      label: presetName || '当前活动 API',
      model: '',
      error: '当前 API 预设未填写端点地址或模型名，请先到「API」页完善配置，或切换到「单独配置 API」。',
    };
  }
  const effectiveLabel = presetName || '当前活动 API';
  return {
    ok: true,
    label: effectiveLabel,
    model,
    resolved: {
      apiMode: resolved.apiMode,
      apiConfig,
      tavernProfile: resolved.tavernProfile,
      presetName: effectiveLabel,
      nonPrefillSupport: resolved.nonPrefillSupport,
      publicServiceMode: resolved.publicServiceMode,
      jsonFormatOutput: false,
    },
  };
}

export function buildSupportSystemPrompt_ACU(params: {
  uiModeLabel?: string;
  diagnosticsText?: string;
}): string {
  const overview = getSupportOverviewTopic_ACU();
  const catalog = formatSupportKbCatalog_ACU();
  const modeHint = params.uiModeLabel ? `用户当前界面模式：${params.uiModeLabel}。` : '';

  const sections: string[] = [
    '你是 UnbirthDB（TauriTavern 专用数据库扩展）的内置智能客服与故障排查助手。',
    SUPPORT_JPL_SPEC_DIRECTIVE_ACU,
    '',
    '【Agent 查证流程】',
    '1. 先阅读下方「产品概览」与「知识库专题目录」，结合用户输入判断需要哪部分详细知识。',
    '2. 若仅凭「产品概览」即可完整准确回答简单问题，直接回复用户即可。',
    `3. 若问题涉及具体配置项、联动规则、操作步骤或报错排查，优先调用工具 \`${SUPPORT_KB_TOOL_NAME_ACU}\`（传入 1～4 个专题 ID）调阅详细文档后再作答；如果当前接口不支持原生工具，则只输出 \`<kb_lookup>["专题ID1","专题ID2"]</kb_lookup>\` 触发调阅。`,
    '4. 收到调阅返回的专题详文后，若仍有缺口可继续调阅其他专题；资料充分后直接输出最终回复（最终回复中不要再出现 `<kb_lookup>` 标签）。',
    '',
    '【答疑准则】',
    '1. 严格以「产品概览」、已调阅的知识库专题以及「脱敏诊断信息（如提供）」为事实依据；知识库未覆盖的内容直接说明资料未覆盖，并建议通过「高级工具 → Debug 问题上报」导出报告排查，严禁编造不存在的菜单、按钮、开关或参数。',
    '2. 你只提供排查思路与操作步骤，绝不宣称自己已经帮用户修改了设置、世界书或表格数据。',
    '3. 指引界面路径时，结合用户当前所处模式给出清晰的页面名、区块名和开关名（若功能在基础模式不可见，先提醒如何切换到高手模式）。',
    '4. 当附带了脱敏诊断信息时，优先结合近期报错日志与开关状态定位最可能原因，再按优先级给出可立即验证的排查步骤。',
    '5. 严禁暴露或猜测任何内部源码文件名、函数名或行号，只使用用户界面可见的术语。',
    ...(modeHint ? ['', modeHint] : []),
    '',
    '【产品概览】',
    formatSupportKbTopicDoc_ACU(overview),
    '',
    '【知识库专题目录（按需调用 read_support_kb 调阅详文）】',
    catalog,
  ];

  if (params.diagnosticsText) {
    sections.push('', '【用户授权附带的脱敏诊断信息（不含 API Key 与聊天正文）】', params.diagnosticsText);
  }

  return sections.join('\n');
}

function sanitizeHistoryTurns_ACU(history: readonly SupportChatTurn_ACU[]): SupportChatTurn_ACU[] {
  return history
    .filter(item => (item.role === 'user' || item.role === 'assistant') && String(item.content || '').trim().length > 0)
    .slice(-MAX_HISTORY_MESSAGES_ACU)
    .map(item => {
      const content = String(item.content).trim();
      return {
        role: item.role,
        content: content.length > MAX_HISTORY_MESSAGE_CHARS_ACU
          ? `${content.slice(0, MAX_HISTORY_MESSAGE_CHARS_ACU)}…`
          : content,
      };
    });
}

function normalizeTopicIdList_ACU(raw: unknown): string[] {
  const list: string[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const id = String(item ?? '').trim().toLowerCase();
      if (id && !list.includes(id)) list.push(id);
    }
  } else if (typeof raw === 'string') {
    for (const token of raw.split(/[\s,，、;；]+/)) {
      const id = token.replace(/^["'`]+|["'`]+$/g, '').trim().toLowerCase();
      if (id && !list.includes(id)) list.push(id);
    }
  }
  return list.slice(0, MAX_TOPICS_PER_LOOKUP_ACU);
}

export function parseSupportKbToolArgs_ACU(rawArgs: string): string[] {
  try {
    const parsed = JSON.parse(rawArgs);
    if (parsed && typeof parsed === 'object') {
      return normalizeTopicIdList_ACU((parsed as any).topic_ids ?? (parsed as any).topicIds ?? (parsed as any).topics);
    }
  } catch {
    return normalizeTopicIdList_ACU(rawArgs);
  }
  return [];
}

export function parseSupportKbLookupTag_ACU(content: string): string[] {
  const match = KB_LOOKUP_TAG_RE.exec(String(content || ''));
  if (!match) return [];
  const inner = match[1].trim();
  if (!inner) return [];
  try {
    const parsed = JSON.parse(inner);
    if (Array.isArray(parsed)) return normalizeTopicIdList_ACU(parsed);
    if (parsed && typeof parsed === 'object') {
      return normalizeTopicIdList_ACU((parsed as any).topic_ids ?? (parsed as any).topics);
    }
  } catch {
    // 非 JSON 时按逗号/空白切分兼容
  }
  return normalizeTopicIdList_ACU(inner.replace(/^\[|\]$/g, ''));
}

function stripLookupTags_ACU(content: string): string {
  return String(content || '').replace(/<kb_lookup>[\s\S]*?<\/kb_lookup>/gi, '').trim();
}

function executeSupportKbLookup_ACU(
  requestedIds: readonly string[],
  loadedTopicMap: Map<string, SupportKbTopic_ACU>,
): { receiptText: string; newlyLoaded: SupportKbTopic_ACU[] } {
  const newlyLoaded: SupportKbTopic_ACU[] = [];
  const parts: string[] = [];
  const invalidIds: string[] = [];

  for (const id of requestedIds) {
    if (id === 'overview') {
      parts.push('专题 overview 已包含在系统提示词「产品概览」中，无需重复调阅。');
      continue;
    }
    const topic = getSupportKbTopicById_ACU(id);
    if (!topic) {
      invalidIds.push(id);
      continue;
    }
    if (loadedTopicMap.has(topic.id)) {
      parts.push(`专题「${topic.title}」（${topic.id}）此前已调阅并位于上下文中，请直接参考已有内容或改查其他未读专题。`);
      continue;
    }
    loadedTopicMap.set(topic.id, topic);
    newlyLoaded.push(topic);
    parts.push(formatSupportKbTopicDoc_ACU(topic));
  }

  if (invalidIds.length > 0) {
    parts.push(`未找到专题 ID：${invalidIds.join(', ')}。有效专题 ID 为：${getSupportDetailTopicIds_ACU().join(', ')}。`);
  }

  if (parts.length === 0) {
    parts.push(`未指定有效专题 ID。有效专题 ID 为：${getSupportDetailTopicIds_ACU().join(', ')}。`);
  }

  return {
    receiptText: parts.join('\n\n'),
    newlyLoaded,
  };
}

function mergeUsage_ACU(
  base: AiUsageMetadata_ACU | undefined,
  next: AiUsageMetadata_ACU | undefined,
): AiUsageMetadata_ACU | undefined {
  if (!next) return base;
  if (!base) return { ...next };
  const addOpt = (a?: number, b?: number) => (a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0));
  return {
    promptTokens: addOpt(base.promptTokens, next.promptTokens),
    completionTokens: addOpt(base.completionTokens, next.completionTokens),
    cachedTokens: addOpt(base.cachedTokens, next.cachedTokens),
    cacheWriteTokens: addOpt(base.cacheWriteTokens, next.cacheWriteTokens),
  };
}

async function requestSupportAgentTurn_ACU(params: {
  messages: any[];
  target: NonNullable<SupportApiResolution_ACU['resolved']>;
  tools?: unknown[];
  signal?: AbortSignal | null;
  onUsage: (usage: AiUsageMetadata_ACU) => void;
}): Promise<ChatCompletionTurn_ACU | null> {
  // 客服 Agent 需要解析原生 tool_calls，请求副本强制走非流式（不修改用户保存的预设）
  const apiConfig: Record<string, any> = {
    ...params.target.apiConfig,
    streamingEnabled: false,
  };
  const maxTokens = Number(apiConfig.max_tokens ?? apiConfig.maxTokens) || 4096;
  const body = buildCustomApiRequestBody_ACU(params.messages, apiConfig, {
    maxTokens,
    stripModelPrefix: false,
    nonPrefillSupport: params.target.nonPrefillSupport,
    presetName: params.target.presetName || 'AI 客服',
    sessionNamespace: 'support_assistant',
    callSource: 'AI 客服',
    ...(params.tools?.length ? { tools: params.tools, toolChoice: 'auto' } : {}),
  });

  const presetLimitKey = resolvePresetConcurrencyKey_ACU(params.target.presetName);
  return await withPresetConcurrencyLimit_ACU(
    presetLimitKey,
    apiConfig.maxConcurrency,
    params.signal,
    async () => {
      if (params.target.publicServiceMode) {
        await acquirePresetRateLimitSlot_ACU(presetLimitKey, { signal: params.signal ?? undefined });
      }
      throwIfAborted_ACU(params.signal ?? undefined);
      return await postChatCompletionTurn_ACU(body, params.signal ?? null, params.onUsage);
    },
  );
}

export async function askSupportAssistant_ACU(
  options: AskSupportAssistantOptions_ACU,
): Promise<AskSupportAssistantResult_ACU> {
  const question = String(options.question || '').trim();
  if (!question) {
    throw new Error('请输入你想咨询的问题。');
  }

  const normalizedSettings = normalizeSupportAssistantSettings_ACU(options.settings);
  const target = resolveSupportApiTarget_ACU(normalizedSettings);
  if (!target.ok || !target.resolved) {
    throw new Error(target.error || 'AI 客服 API 配置未就绪。');
  }

  const diagnostics = normalizedSettings.includeDiagnostics
    ? buildSupportDiagnostics_ACU({
        uiModeLabel: options.uiModeLabel,
        ...options.diagnosticsOptions,
      })
    : null;

  const systemPrompt = buildSupportSystemPrompt_ACU({
    uiModeLabel: options.uiModeLabel,
    diagnosticsText: diagnostics?.text,
  });

  const messages: any[] = [
    { role: 'system', content: systemPrompt },
    ...sanitizeHistoryTurns_ACU(options.history),
    { role: 'user', content: question },
  ];

  const kbTool = buildSupportKbNativeTool_ACU();
  const loadedTopicMap = new Map<string, SupportKbTopic_ACU>();
  const seenCallIds = new Set<string>();
  const structuredHistory = !target.resolved.apiConfig.customApiFormat
    || target.resolved.apiConfig.customApiFormat === 'openai_compat';

  let nativeToolsEnabled = true;
  let lookupRounds = 0;
  let totalUsage: AiUsageMetadata_ACU | undefined;

  const reportProgress = (progress: SupportAgentProgress_ACU) => {
    try {
      options.onProgress?.(progress);
    } catch {
      /* 进度回调异常不中断问答 */
    }
  };

  reportProgress({
    phase: 'analyzing',
    message: 'AI 客服正在分析问题并判断需要查阅的知识专题…',
  });

  for (let round = 0; round < MAX_AGENT_ROUNDS_ACU; round += 1) {
    throwIfAborted_ACU(options.signal ?? undefined);
    const isFinalRound = round === MAX_AGENT_ROUNDS_ACU - 1;
    const attachTools = nativeToolsEnabled && !isFinalRound;

    let turn: ChatCompletionTurn_ACU | null = null;
    try {
      turn = await requestSupportAgentTurn_ACU({
        messages,
        target: target.resolved,
        tools: attachTools ? [kbTool] : undefined,
        signal: options.signal ?? null,
        onUsage: usage => {
          totalUsage = mergeUsage_ACU(totalUsage, usage);
        },
      });
    } catch (error: any) {
      // 部分严格中转接口不支持 tools 字段而返回 400：自动关闭原生工具重试一次，回退到文本 <kb_lookup> 协议
      if (attachTools && error instanceof AgentApiHttpError_ACU && error.status === 400) {
        nativeToolsEnabled = false;
        turn = await requestSupportAgentTurn_ACU({
          messages,
          target: target.resolved,
          tools: undefined,
          signal: options.signal ?? null,
          onUsage: usage => {
            totalUsage = mergeUsage_ACU(totalUsage, usage);
          },
        });
      } else {
        throw error;
      }
    }

    throwIfAborted_ACU(options.signal ?? undefined);
    const content = String(turn?.content || '').trim();
    const nativeCalls = (turn?.toolCalls || []).filter(call => call.name === SUPPORT_KB_TOOL_NAME_ACU);

    // 最后一轮强制收口，或模型直接给出了最终回复（无原生工具调用且无 <kb_lookup> 标签）
    const tagLookupIds = !isFinalRound && nativeCalls.length === 0 ? parseSupportKbLookupTag_ACU(content) : [];

    if (isFinalRound || (nativeCalls.length === 0 && tagLookupIds.length === 0)) {
      const finalReply = stripLookupTags_ACU(content);
      if (!finalReply) {
        throw new Error('AI 客服未返回正文内容，请检查模型配置或稍后重试。');
      }
      const overview = getSupportOverviewTopic_ACU();
      return {
        reply: finalReply,
        matchedTopics: [
          { id: overview.id, title: overview.title },
          ...Array.from(loadedTopicMap.values()).map(t => ({ id: t.id, title: t.title })),
        ],
        lookupRounds,
        usedDiagnostics: Boolean(diagnostics),
        apiLabel: target.label,
        model: target.model,
        usage: totalUsage,
      };
    }

    lookupRounds += 1;

    if (nativeCalls.length > 0) {
      const receipts: string[] = [];
      const roundNewlyLoaded: SupportKbTopic_ACU[] = [];
      for (const call of nativeCalls) {
        const ids = parseSupportKbToolArgs_ACU(call.arguments);
        const result = executeSupportKbLookup_ACU(ids, loadedTopicMap);
        receipts.push(result.receiptText);
        roundNewlyLoaded.push(...result.newlyLoaded);
      }

      if (roundNewlyLoaded.length > 0) {
        const titles = roundNewlyLoaded.map(t => t.title);
        reportProgress({
          phase: 'reading_kb',
          message: `已查阅知识专题：${titles.join('、')}，正在整理回答…`,
          topicTitles: titles,
        });
      } else {
        reportProgress({
          phase: 'answering',
          message: '正在结合已查阅资料整理最终回复…',
        });
      }

      const callIds = nativeCalls.map(c => c.id);
      const canUseStructured = structuredHistory
        && callIds.every(id => !!id && !seenCallIds.has(id))
        && new Set(callIds).size === callIds.length;

      if (canUseStructured) {
        callIds.forEach(id => seenCallIds.add(id!));
        messages.push({
          role: 'assistant',
          content: turn?.content || '',
          tool_calls: nativeCalls.map(call => ({
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: call.arguments },
          })),
          ...(turn?.reasoningContent !== undefined ? { reasoning_content: turn.reasoningContent } : {}),
        });
        nativeCalls.forEach((call, idx) => {
          const suffix = round === MAX_AGENT_ROUNDS_ACU - 2 && idx === nativeCalls.length - 1
            ? '\n\n（请直接根据以上已调阅的全部资料向用户输出最终回答。）'
            : '';
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: `${receipts[idx]}${suffix}`,
          });
        });
      } else {
        messages.push({
          role: 'assistant',
          content: content || `调用 ${SUPPORT_KB_TOOL_NAME_ACU} 查阅知识库。`,
        });
        messages.push({
          role: 'user',
          content: [
            '【知识库调阅结果】',
            ...receipts,
            round === MAX_AGENT_ROUNDS_ACU - 2
              ? '请根据以上已调阅的全部资料直接向用户输出最终回答，不要再继续调阅。'
              : '请结合以上资料回答用户；若仍需补充其他专题可继续调阅，信息充分则直接回复用户。',
          ].join('\n\n'),
        });
      }
      continue;
    }

    // 文本 <kb_lookup> 协议兜底
    const result = executeSupportKbLookup_ACU(tagLookupIds, loadedTopicMap);
    if (result.newlyLoaded.length > 0) {
      const titles = result.newlyLoaded.map(t => t.title);
      reportProgress({
        phase: 'reading_kb',
        message: `已查阅知识专题：${titles.join('、')}，正在整理回答…`,
        topicTitles: titles,
      });
    } else {
      reportProgress({
        phase: 'answering',
        message: '正在结合已查阅资料整理最终回复…',
      });
    }

    messages.push({ role: 'assistant', content });
    messages.push({
      role: 'user',
      content: [
        '【知识库调阅结果】',
        result.receiptText,
        round === MAX_AGENT_ROUNDS_ACU - 2
          ? '请直接向用户输出最终回答，不要再输出 <kb_lookup> 标签。'
          : '请结合以上资料直接回答用户（最终回答不要包含 <kb_lookup> 标签）；如确有遗漏再继续调阅其他专题。',
      ].join('\n\n'),
    });
  }

  throw new Error('AI 客服查证轮次已达上限，请简化问题后重试。');
}

export async function testSupportApiConnection_ACU(
  rawSettings: unknown,
  signal?: AbortSignal,
): Promise<ApiConnectionTestResult_ACU> {
  const target = resolveSupportApiTarget_ACU(rawSettings);
  if (!target.ok || !target.resolved) {
    return { ok: false, elapsedMs: 0, error: target.error || 'AI 客服 API 配置未就绪。' };
  }
  return await testApiConnection_ACU(target.resolved.apiConfig, {
    nonPrefillSupport: target.resolved.nonPrefillSupport,
    signal,
  });
}

export async function fetchSupportCustomModels_ACU(
  customConfig: Pick<SupportCustomApiConfig_ACU, 'url' | 'apiKey' | 'customApiFormat' | 'sendChannel'>,
): Promise<FetchModelsResult> {
  return await fetchAvailableModels_ACU(
    String(customConfig.url || '').trim(),
    String(customConfig.apiKey || '').trim(),
    customConfig.customApiFormat,
    { force: true, sendChannel: customConfig.sendChannel },
  );
}
