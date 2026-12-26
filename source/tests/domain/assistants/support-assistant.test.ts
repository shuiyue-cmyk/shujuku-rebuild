import { describe, expect, it } from 'vitest';
import type {
  AiCompletionRequest,
  AiCompletionResult,
  IAiGateway,
  ISettingsDomain,
  ProfileSettingsState,
  SettingsSnapshot,
} from '@domain/contracts';
import {
  createDefaultSupportAssistantSettings,
  normalizeSupportAssistantSettings,
  redactDiagnosticsForSupport,
  SupportAssistantService,
} from '@domain/assistants/support-assistant';
import {
  getSupportKbArticle,
  listSupportKbTopics,
  searchSupportKbTopics,
  SUPPORT_KB_ARTICLES,
} from '@domain/assistants/support-knowledge-base';

function createSequenceAiGateway(replies: readonly string[]): {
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
      });
      const content = replies[cursor] ?? replies[replies.length - 1] ?? '';
      cursor += 1;
      return {
        content,
        model: 'support-mock',
        protocol: 'openai',
        durationMs: 10,
        logId: `support_log_${cursor}`,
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

function createFakeSettingsDomain(
  supportSection: Record<string, unknown>,
  extraSections?: Record<string, unknown>,
): ISettingsDomain {
  const profile: ProfileSettingsState = {
    version: 1,
    apiPresets: [],
    activeApiPresetId: '',
    featurePresetIds: {},
    autoFill: {
      enabled: true,
      updateFrequency: 1,
      floorThreshold: 0,
      tokenThreshold: 0,
      minResponseLength: 0,
      skipFloors: 0,
      batchSize: 5,
    },
    activeTemplatePresetName: '',
    tableUpdateLocks: {},
    specialIndexLocks: {},
    sections: { support: supportSection, ...extraSections },
  };
  const snapshot: SettingsSnapshot = {
    version: 1,
    globalMeta: {
      version: 1,
      activeIsolationCode: '',
      isolationCodeList: [],
      summaryVectorIndexModeGlobal: false,
      plotEnabledGlobal: false,
      vectorMemoryConfigGlobal: null,
    },
    activeIsolationCode: '',
    profile,
    profiles: { default: profile },
    customTemplates: {},
    templatePresets: {},
    apiPresetRevision: 1,
    migratedFromLegacy: false,
  };

  return {
    load: async () => snapshot,
    getSnapshot: () => snapshot,
    getActiveProfile: () => profile,
    getActiveIsolationCode: () => '',
    withWrite: async () => ({ ok: true, persisted: true, snapshot }),
    resolveApiPreset: () => null,
    listApiPresets: () => [],
    upsertApiPreset: async () => ({ ok: true, persisted: true, snapshot }),
    deleteApiPreset: async () => ({ ok: true, persisted: true, snapshot }),
    switchIsolationCode: async () => ({ ok: true, persisted: true, snapshot }),
    listTemplatePresets: () => [],
    upsertTemplatePreset: async () => ({ ok: true, persisted: true, snapshot }),
    deleteTemplatePreset: async () => ({ ok: true, persisted: true, snapshot }),
    getActiveTemplateJson: () => '{}',
    subscribe: () => () => {},
    dispose: () => {},
  };
}

describe('Support Knowledge Base', () => {
  it('covers all 3 categories and returns compact index metadata without article bodies', () => {
    const categories = new Set(SUPPORT_KB_ARTICLES.map(a => a.category));
    expect(categories).toEqual(new Set(['core', 'features', 'tools']));

    const index = listSupportKbTopics();
    expect(index.length).toBe(SUPPORT_KB_ARTICLES.length);
    for (const meta of index) {
      expect('content' in meta).toBe(false);
    }
  });

  it('looks up full articles case-insensitively and searches relevant topics', () => {
    const recallArticle = getSupportKbArticle('DECISION-RECALL');
    expect(recallArticle).not.toBeNull();
    expect(recallArticle?.content).toContain('recall');

    expect(getSupportKbArticle('nonexistent-topic')).toBeNull();

    const hits = searchSupportKbTopics('crossfire rerank', 3);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]?.id).toBe('vector-crossfire');
  });
});

describe('Support settings & diagnostics redaction', () => {
  it('normalizes support assistant settings with safe bounds and defaults', () => {
    const defaults = createDefaultSupportAssistantSettings();
    expect(defaults.apiSource).toBe('preset');
    expect(defaults.includeDiagnostics).toBe(false);
    expect(defaults.customApiConfig.maxTokens).toBe(4096);

    const normalized = normalizeSupportAssistantSettings({
      apiSource: 'custom',
      apiPresetName: '  fast-preset ',
      customApiConfig: {
        url: 'https://api.example.com',
        apiKey: 'sk-123',
        model: 'gpt-4o',
        customApiFormat: 'invalid_format',
        maxTokens: 999999,
        temperature: 5.5,
      },
      includeDiagnostics: true,
    });

    expect(normalized.apiSource).toBe('custom');
    expect(normalized.apiPresetName).toBe('fast-preset');
    expect(normalized.customApiConfig.customApiFormat).toBe('openai_compat');
    expect(normalized.customApiConfig.sendChannel).toBe('tavern');
    expect(normalized.customApiConfig.maxTokens).toBe(65536);
    expect(normalized.customApiConfig.temperature).toBe(2);
    expect(normalized.includeDiagnostics).toBe(true);

    const directNormalized = normalizeSupportAssistantSettings({
      apiSource: 'custom',
      customApiConfig: {
        url: 'https://api.anthropic.com',
        model: 'claude-sonnet-4-5',
        customApiFormat: 'claude_messages',
        sendChannel: 'direct',
      },
    });
    expect(directNormalized.customApiConfig.sendChannel).toBe('direct');
  });

  it('recursively strips apiKey, authorization, token, cookie, and secret fields while keeping harmless metrics', () => {
    const raw = {
      version: 'udb_v3',
      tokenSavings: { enabled: true, maxTokens: 2048 },
      apiKey: 'sk-top-secret',
      Authorization: 'Bearer abc',
      nested: {
        embeddingApiKey: 'sk-embed',
        session_token: 'tok-999',
        cookie: 'sid=xyz',
        deepList: [
          { label: 'presetA', clientSecret: 'sec-1', model: 'claude' },
          { label: 'presetB', authToken: 'tok-b', 'X-API-Key': 'xkey' },
        ],
      },
      errorSummary: 'HTTP 429',
    };

    const redacted = redactDiagnosticsForSupport(raw);
    const serialized = JSON.stringify(redacted);

    expect(serialized).not.toContain('sk-top-secret');
    expect(serialized).not.toContain('Bearer abc');
    expect(serialized).not.toContain('sk-embed');
    expect(serialized).not.toContain('tok-999');
    expect(serialized).not.toContain('sid=xyz');
    expect(serialized).not.toContain('sec-1');
    expect(serialized).not.toContain('tok-b');
    expect(serialized).not.toContain('xkey');

    // Harmless fields remain intact
    expect(redacted.version).toBe('udb_v3');
    expect(redacted.errorSummary).toBe('HTTP 429');
    expect(redacted.tokenSavings).toEqual({ enabled: true, maxTokens: 2048 });
  });
});

describe('SupportAssistantService', () => {
  it('runs a 2-round on-demand KB lookup loading ONLY requested articles', async () => {
    const ai = createSequenceAiGateway([
      '<kb_lookup>decision-recall</kb_lookup>',
      '{"lookup_topics": ["vector-crossfire"]}',
      'Decision recall can replace plot tasks, and Vector/Crossfire pauses cleanly when recall requests it.',
    ]);

    const service = new SupportAssistantService({
      aiGateway: ai.gateway,
      maxToolRounds: 3,
    });

    const result = await service.ask({
      question: 'How does decision recall interact with plot tasks and vector mode?',
    });

    expect(result.ok).toBe(true);
    expect(result.consultedTopics).toEqual(['decision-recall', 'vector-crossfire']);
    expect(result.diagnosticsAttached).toBe(false);
    expect(result.reply).toContain('Decision recall can replace plot tasks');

    // Round 1 system prompt must include ONLY compact index, NOT full article bodies
    expect(ai.requests).toHaveLength(3);
    expect(ai.requests[0]?.namespace).toBe('support-assistant');
    expect(ai.requests[0]?.role).toBe('supportAssistant');
    const systemPrompt = ai.requests[0]?.messages[0]?.content ?? '';
    expect(systemPrompt).toContain('decision-recall');
    expect(systemPrompt).toContain('vector-crossfire');
    const unrequestedArticle = getSupportKbArticle('smart-continuation')!;
    expect(systemPrompt).not.toContain(unrequestedArticle.content);

    // Round 2 receives ONLY decision-recall body (not vector-crossfire or smart-continuation)
    const round2Text = (ai.requests[1]?.messages ?? []).map(m => m.content).join('\n');
    expect(round2Text).toContain(getSupportKbArticle('decision-recall')!.content);
    expect(round2Text).not.toContain(getSupportKbArticle('vector-crossfire')!.content);
    expect(round2Text).not.toContain(unrequestedArticle.content);

    // Round 3 receives vector-crossfire body as well, still not unrequested articles
    const round3Text = (ai.requests[2]?.messages ?? []).map(m => m.content).join('\n');
    expect(round3Text).toContain(getSupportKbArticle('vector-crossfire')!.content);
    expect(round3Text).not.toContain(unrequestedArticle.content);

    service.dispose();
  });

  it('omits diagnostics when includeDiagnostics is false even if diagnosticsProvider is supplied', async () => {
    const ai = createSequenceAiGateway(['Direct answer without diagnostics.']);
    const settings = createFakeSettingsDomain({ includeDiagnostics: false });
    const service = new SupportAssistantService({ aiGateway: ai.gateway, settings });

    let providerCalled = false;
    const result = await service.ask({
      question: 'Why is auto fill paused?',
      diagnosticsProvider: () => {
        providerCalled = true;
        return { apiKey: 'sk-should-not-leak', note: 'hello' };
      },
    });

    expect(result.ok).toBe(true);
    expect(result.diagnosticsAttached).toBe(false);
    expect(providerCalled).toBe(false);
    const allMessages = (ai.requests[0]?.messages ?? []).map(m => m.content).join('\n');
    expect(allMessages).not.toContain('sk-should-not-leak');
    expect(allMessages).not.toContain('用户授权附带的脱敏诊断信息');
    expect(allMessages).not.toContain('Attached redacted diagnostics snapshot');
  });

  it('attaches redacted diagnostics when includeDiagnostics is true', async () => {
    const ai = createSequenceAiGateway(['Checked your redacted diagnostics.']);
    const settings = createFakeSettingsDomain({ includeDiagnostics: true });
    const service = new SupportAssistantService({ aiGateway: ai.gateway, settings });

    const result = await service.ask({
      question: 'Check my config please.',
      diagnosticsProvider: () => ({
        apiKey: 'sk-live-secret',
        authorization: 'Bearer live-token',
        activeTables: 3,
      }),
    });

    expect(result.ok).toBe(true);
    expect(result.diagnosticsAttached).toBe(true);
    // Diagnostics ride in the SYSTEM message (d681465c parity); the user turn stays the bare question.
    const systemMsg = ai.requests[0]?.messages[0]?.content ?? '';
    const userMsg = ai.requests[0]?.messages[1]?.content ?? '';
    const allMessages = (ai.requests[0]?.messages ?? []).map(m => m.content).join('\n');
    expect(systemMsg).toContain('用户授权附带的脱敏诊断信息');
    expect(systemMsg).toContain('"activeTables": 3');
    expect(userMsg).toBe('Check my config please.');
    expect(allMessages).not.toContain('sk-live-secret');
    expect(allMessages).not.toContain('live-token');
  });

  it('prefers supportAssistantSettings over stale supportAssistant and support sections', () => {
    const ai = createSequenceAiGateway(['ok']);
    const settings = createFakeSettingsDomain(
      { includeDiagnostics: false },
      {
        supportAssistant: { includeDiagnostics: false, apiPresetName: 'stale-mid' },
        supportAssistantSettings: { includeDiagnostics: true, apiPresetName: 'ui-primary' },
      },
    );

    const service = new SupportAssistantService({ aiGateway: ai.gateway, settings });
    const resolved = service.getSettings();
    expect(resolved.includeDiagnostics).toBe(true);
    expect(resolved.apiPresetName).toBe('ui-primary');
    service.dispose();
  });

  it('passes presetId when apiSource is preset', async () => {
    const ai = createSequenceAiGateway(['Answer from preset.']);
    const settings = createFakeSettingsDomain({
      apiSource: 'preset',
      apiPresetName: 'my-support-preset',
    });
    const service = new SupportAssistantService({ aiGateway: ai.gateway, settings });

    const res = await service.ask({ question: 'How do locks work?' });
    expect(res.ok).toBe(true);
    expect(ai.requests[0]?.presetId).toBe('my-support-preset');
    expect(ai.requests[0]?.presetOverride).toBeUndefined();
    service.dispose();
  });

  it('passes full presetOverride derived from customApiConfig when apiSource is custom', async () => {
    const ai = createSequenceAiGateway(['Answer from custom endpoint.']);
    const settings = createFakeSettingsDomain({
      apiSource: 'custom',
      apiPresetName: 'ignored-preset-name',
      customApiConfig: {
        url: 'https://api.anthropic.com',
        apiKey: 'sk-custom-support',
        model: 'claude-sonnet-4-5',
        customApiFormat: 'claude_messages',
        sendChannel: 'direct',
        maxTokens: 2048,
        temperature: 0.4,
      },
    });
    const service = new SupportAssistantService({ aiGateway: ai.gateway, settings });

    const res = await service.ask({ question: 'Check custom API routing.' });
    expect(res.ok).toBe(true);
    expect(ai.requests[0]?.presetId).toBeUndefined();
    expect(ai.requests[0]?.presetOverride).toMatchObject({
      endpoint: 'https://api.anthropic.com',
      apiKey: 'sk-custom-support',
      model: 'claude-sonnet-4-5',
      protocol: 'anthropic',
      customApiFormat: 'claude_messages',
      sendChannel: 'direct',
      maxTokens: 2048,
      temperature: 0.4,
    });
    service.dispose();
  });
});
