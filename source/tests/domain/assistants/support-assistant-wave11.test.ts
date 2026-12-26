/**
 * W11-D regressions (AI-30/AI-14/AI-31/AI-32): native `read_support_kb` tool
 * calling with 400 fallback, multi-turn usage accumulation, 20-message /
 * 4000-char history truncation, `<kb_lookup>` JSON/Chinese-separator parsing,
 * legacy 14-topic aliases, and the Chinese system prompt with diagnostics
 * and UI-mode context in the system message.
 */
import { describe, expect, it } from 'vitest';
import type {
  AiCompletionRequest,
  AiCompletionResult,
  AiToolCall,
  IAiGateway,
} from '@domain/contracts';
import {
  buildSupportSystemPrompt,
  createDefaultSupportAssistantSettings,
  mergeSupportUsage,
  parseLookupTopicsFromResponse,
  parseSupportKbLookupTag,
  parseSupportKbToolArgs,
  sanitizeSupportHistory,
  SUPPORT_JPL_SPEC_DIRECTIVE,
  SupportAssistantService,
  type SupportAccumulatedUsage,
} from '@domain/assistants/support-assistant';
import {
  getSupportKbArticle,
  listSupportKbTopics,
  resolveSupportKbTopicId,
  SUPPORT_LEGACY_TOPIC_IDS,
} from '@domain/assistants/support-knowledge-base';

type ScriptStep =
  | {
      readonly kind: 'reply';
      readonly content?: string;
      readonly toolCalls?: readonly AiToolCall[];
      readonly usage?: SupportAccumulatedUsage;
    }
  | { readonly kind: 'throwOnTools'; readonly error: Error }
  | { readonly kind: 'throw'; readonly error: Error };

function createScriptedGateway(steps: readonly ScriptStep[]): {
  gateway: IAiGateway;
  requests: AiCompletionRequest[];
} {
  const requests: AiCompletionRequest[] = [];
  let cursor = 0;
  const gateway: IAiGateway = {
    complete: async (request: AiCompletionRequest): Promise<AiCompletionResult> => {
      requests.push({
        ...request,
        messages: request.messages.map(m => ({ ...m })),
        ...(request.tools ? { tools: [...request.tools] } : {}),
      });
      const step = steps[cursor];
      if (!step) throw new Error('scripted gateway exhausted');
      if (step.kind === 'throwOnTools' && request.tools && request.tools.length > 0) {
        cursor += 1;
        throw step.error;
      }
      cursor += 1;
      if (step.kind === 'throw') throw step.error;
      if (step.kind === 'throwOnTools') throw step.error;
      return {
        content: step.content ?? '',
        ...(step.toolCalls ? { toolCalls: step.toolCalls } : {}),
        model: 'support-mock',
        protocol: 'openai',
        durationMs: 10,
        logId: `support_log_${cursor}`,
        ...(step.usage ? { usage: step.usage } : {}),
      };
    },
    testConnection: async () => ({ ok: true, latencyMs: 5, model: 'support-mock' }),
    fetchOpencodeGoUsage: async () => null,
    getCallLogs: () => [],
    clearCallLogs: () => {},
    dispose: () => {},
  };
  return { gateway, requests };
}

function kbToolCall(id: string, args: unknown): AiToolCall {
  const serialized = JSON.stringify(args);
  return {
    id,
    type: 'function',
    name: 'read_support_kb',
    arguments: serialized,
    function: { name: 'read_support_kb', arguments: serialized },
  };
}

describe('W11-D native read_support_kb tool calling (AI-30)', () => {
  it('attaches the native tool and consumes native tool calls, resolving legacy aliases', async () => {
    const ai = createScriptedGateway([
      { kind: 'reply', content: '', toolCalls: [kbToolCall('call-1', { topic_ids: ['api'] })] },
      { kind: 'reply', content: 'API 预设在「配置 → API」页面管理。' },
    ]);
    const service = new SupportAssistantService({ aiGateway: ai.gateway });

    const result = await service.ask({ question: 'API 预设怎么配？' });

    expect(result.ok).toBe(true);
    expect(result.reply).toContain('API 预设');
    expect(result.consultedTopics).toEqual(['api-presets-opencode']);

    const firstTools = ai.requests[0]?.tools ?? [];
    expect(firstTools).toHaveLength(1);
    expect(firstTools[0]?.function?.name).toBe('read_support_kb');
    expect(ai.requests[0]?.toolChoice).toBe('auto');
    expect(JSON.stringify(firstTools)).toContain('api-presets-opencode');
    expect(JSON.stringify(firstTools)).toContain('troubleshooting');

    // Structured continuation: assistant toolCalls + tool result (toolCallId) carrying the article.
    const secondMessages = ai.requests[1]?.messages ?? [];
    const assistantTurn = secondMessages.find(m => m.toolCalls && m.toolCalls.length > 0);
    expect(assistantTurn?.toolCalls?.[0]?.id).toBe('call-1');
    const toolResult = secondMessages.find(m => m.toolCallId === 'call-1');
    expect(toolResult?.content).toContain(getSupportKbArticle('api-presets-opencode')?.content ?? '');
    service.dispose();
  });

  it('falls back to the <kb_lookup> text protocol when the endpoint rejects tools with HTTP 400', async () => {
    const ai = createScriptedGateway([
      { kind: 'throwOnTools', error: new Error('HTTP 400: tools field is not supported by this endpoint') },
      { kind: 'reply', content: '<kb_lookup>troubleshooting</kb_lookup>' },
      { kind: 'reply', content: '先看报错状态码再逐项排查。' },
    ]);
    const service = new SupportAssistantService({ aiGateway: ai.gateway });

    const result = await service.ask({ question: '401 报错怎么办？' });

    expect(result.ok).toBe(true);
    expect(result.reply).toContain('先看报错状态码');
    expect(result.consultedTopics).toEqual(['tauritavern-troubleshooting']);
    expect(ai.requests[0]?.tools).toBeDefined();
    expect(ai.requests[1]?.tools).toBeUndefined();
    expect(ai.requests[2]?.tools).toBeUndefined();
    service.dispose();
  });

  it('does not retry without tools on non-400 failures', async () => {
    const ai = createScriptedGateway([
      { kind: 'throw', error: new Error('HTTP 500 upstream unavailable') },
    ]);
    const service = new SupportAssistantService({ aiGateway: ai.gateway });

    const result = await service.ask({ question: '随便问问' });

    expect(result.ok).toBe(false);
    expect(result.error).toContain('500');
    expect(ai.requests).toHaveLength(1);
    service.dispose();
  });
});

describe('W11-D multi-turn usage accumulation (AI-14)', () => {
  it('sums usage across ALL lookup rounds instead of returning only the last round', async () => {
    const ai = createScriptedGateway([
      {
        kind: 'reply',
        content: '<kb_lookup>decision-recall</kb_lookup>',
        usage: { promptTokens: 100, completionTokens: 10, totalTokens: 110, reasoningTokens: 3, cachedPromptTokens: 40, cacheReadTokens: 40, cacheWriteTokens: 5 },
      },
      {
        kind: 'reply',
        content: '<kb_lookup>vector-crossfire</kb_lookup>',
        usage: { promptTokens: 200, completionTokens: 20, totalTokens: 220, reasoningTokens: 4, cacheReadTokens: 10, cacheWriteTokens: 7 },
      },
      {
        kind: 'reply',
        content: '最终答案',
        usage: { promptTokens: 300, completionTokens: 30, totalTokens: 330, reasoningTokens: 5, cachedPromptTokens: 60, cacheReadTokens: 60, cacheWriteTokens: 9 },
      },
    ]);
    const service = new SupportAssistantService({ aiGateway: ai.gateway });

    const result = await service.ask({ question: '召回和交火如何配合？' });

    expect(result.ok).toBe(true);
    expect(result.usage).toMatchObject({
      promptTokens: 600,
      completionTokens: 60,
      totalTokens: 660,
      reasoningTokens: 12,
      cachedPromptTokens: 100,
      cacheReadTokens: 110,
      cacheWriteTokens: 21,
    });
    service.dispose();
  });

  it('mergeSupportUsage keeps undefined fields undefined and sums present ones', () => {
    expect(mergeSupportUsage(undefined, undefined)).toBeUndefined();
    expect(mergeSupportUsage(undefined, { promptTokens: 5 })).toEqual({ promptTokens: 5 });
    expect(mergeSupportUsage({ promptTokens: 5 }, { completionTokens: 2 })).toEqual({
      promptTokens: 5,
      completionTokens: 2,
    });
    expect(mergeSupportUsage({ cacheWriteTokens: 3 }, { cacheWriteTokens: 4 })).toEqual({
      cacheWriteTokens: 7,
    });
  });
});

describe('W11-D history truncation (AI-31)', () => {
  it('passes only the latest 20 history messages, each capped at 4000 chars, to the model', async () => {
    const ai = createScriptedGateway([{ kind: 'reply', content: '好的' }]);
    const history = Array.from({ length: 25 }, (_, index) => ({
      role: index % 2 === 0 ? 'user' as const : 'assistant' as const,
      content: `msg-${index}`,
    }));
    history[24] = { role: 'user', content: 'x'.repeat(5000) };
    const service = new SupportAssistantService({ aiGateway: ai.gateway });

    const result = await service.ask({ question: '继续', history });

    expect(result.ok).toBe(true);
    const messages = ai.requests[0]?.messages ?? [];
    // system + last 20 history + current user question
    expect(messages).toHaveLength(22);
    expect(messages[1]?.content).toBe('msg-5');
    const longMessage = messages[20]?.content ?? '';
    expect(longMessage).toHaveLength(4001);
    expect(longMessage.endsWith('…')).toBe(true);
    expect(longMessage.startsWith('xxxxx')).toBe(true);
    service.dispose();
  });

  it('sanitizeSupportHistory drops blanks and caps length', () => {
    const sanitized = sanitizeSupportHistory([
      { role: 'user', content: '  ' },
      { role: 'assistant', content: 'y'.repeat(4500) },
    ]);
    expect(sanitized).toHaveLength(1);
    expect(sanitized[0]?.content).toHaveLength(4001);
    expect(sanitized[0]?.content.endsWith('…')).toBe(true);
  });
});

describe('W11-D <kb_lookup> parsing (AI-32)', () => {
  it('parses JSON arrays, topic_ids/topics objects, and Chinese separators', () => {
    expect(parseLookupTopicsFromResponse('<kb_lookup>["api","troubleshooting"]</kb_lookup>'))
      .toEqual(['api', 'troubleshooting']);
    expect(parseLookupTopicsFromResponse('<kb_lookup>{"topic_ids":["api","plot"]}</kb_lookup>'))
      .toEqual(['api', 'plot']);
    expect(parseLookupTopicsFromResponse('<kb_lookup>{"topics":["vector-index"]}</kb_lookup>'))
      .toEqual(['vector-index']);
    expect(parseLookupTopicsFromResponse('<kb_lookup>api，troubleshooting、plot;decision-recall</kb_lookup>'))
      .toEqual(['api', 'troubleshooting', 'plot', 'decision-recall']);
    expect(parseLookupTopicsFromResponse('<kb_lookup>API, api</kb_lookup>')).toEqual(['api']);
    expect(parseSupportKbLookupTag('前言 <kb_lookup>{"topic_ids":["api"]}</kb_lookup> 后续')).toEqual(['api']);
  });

  it('parses native tool arguments in all supported shapes', () => {
    expect(parseSupportKbToolArgs('{"topic_ids":["api","plot"]}')).toEqual(['api', 'plot']);
    expect(parseSupportKbToolArgs('{"topicIds":["api"]}')).toEqual(['api']);
    expect(parseSupportKbToolArgs('{"topics":"api，plot"}')).toEqual(['api', 'plot']);
    expect(parseSupportKbToolArgs('["api","plot"]')).toEqual(['api', 'plot']);
    expect(parseSupportKbToolArgs('api、plot')).toEqual(['api', 'plot']);
  });

  it('resolves a Chinese-comma separated lookup through the service to canonical topics', async () => {
    const ai = createScriptedGateway([
      { kind: 'reply', content: '<kb_lookup>["api"， "troubleshooting"]</kb_lookup>' },
      { kind: 'reply', content: '综合答案' },
    ]);
    const service = new SupportAssistantService({ aiGateway: ai.gateway });

    const result = await service.ask({ question: 'API 报错怎么查？' });

    expect(result.ok).toBe(true);
    expect(result.consultedTopics).toEqual(['api-presets-opencode', 'tauritavern-troubleshooting']);
    service.dispose();
  });
});

describe('W11-D legacy topic aliases & Chinese system prompt (AI-30)', () => {
  it('maps all 14 legacy topic IDs to KB articles', () => {
    expect(SUPPORT_LEGACY_TOPIC_IDS).toHaveLength(14);
    for (const legacyId of SUPPORT_LEGACY_TOPIC_IDS) {
      expect(getSupportKbArticle(legacyId), legacyId).not.toBeNull();
    }
    expect(getSupportKbArticle('api')?.id).toBe('api-presets-opencode');
    expect(getSupportKbArticle('form-fill')?.id).toBe('table-fill-modes');
    expect(getSupportKbArticle('troubleshooting')?.id).toBe('tauritavern-troubleshooting');
    expect(resolveSupportKbTopicId('API')).toBe('api-presets-opencode');
    expect(resolveSupportKbTopicId('unknown-topic')).toBe('unknown-topic');
    expect(getSupportKbArticle('unknown-topic')).toBeNull();
  });

  it('builds the rich Chinese prompt with overview, methodology, mode hint and diagnostics section', () => {
    const prompt = buildSupportSystemPrompt(listSupportKbTopics(), {
      uiModeLabel: '基础模式',
      diagnosticsText: '{"activeTables": 2}',
    });
    expect(prompt).toContain(SUPPORT_JPL_SPEC_DIRECTIVE);
    expect(prompt).toContain('你是 UnbirthDB（TauriTavern 专用数据库扩展）的内置智能客服与故障排查助手。');
    expect(prompt).toContain('【Agent 查证流程】');
    expect(prompt).toContain('read_support_kb');
    expect(prompt).toContain('【答疑准则】');
    expect(prompt).toContain('用户当前界面模式：基础模式。');
    expect(prompt).toContain('【产品概览】');
    expect(prompt).toContain(getSupportKbArticle('overview')?.content ?? '');
    expect(prompt).toContain('Knowledge base topic index:');
    expect(prompt).toContain('【用户授权附带的脱敏诊断信息（不含 API Key 与聊天正文）】');
    expect(prompt).toContain('{"activeTables": 2}');
  });

  it('carries diagnostics and UI mode in the system message, keeping the user turn bare', async () => {
    const ai = createScriptedGateway([{ kind: 'reply', content: '已查看脱敏诊断' }]);
    const service = new SupportAssistantService({ aiGateway: ai.gateway });
    const settingsOverride = {
      ...createDefaultSupportAssistantSettings(),
      includeDiagnostics: true,
    };

    const result = await service.ask({
      question: '为什么没自动填表？',
      uiModeLabel: '高手模式',
      settingsOverride,
      diagnosticsProvider: () => ({ activeTables: 2, apiKey: 'sk-must-not-leak' }),
    });

    expect(result.ok).toBe(true);
    expect(result.diagnosticsAttached).toBe(true);
    const messages = ai.requests[0]?.messages ?? [];
    expect(messages[0]?.content).toContain('用户当前界面模式：高手模式。');
    expect(messages[0]?.content).toContain('"activeTables": 2');
    expect(messages.map(m => m.content).join('\n')).not.toContain('sk-must-not-leak');
    expect(messages[1]?.content).toBe('为什么没自动填表？');
    service.dispose();
  });
});
