import { describe, expect, it, vi } from 'vitest';
import { createEmptySheet, type TableCatalog, type TableRow } from '@core/table-model';
import type { AiCompletionRequest, AiCompletionResult, IAiGateway, ISettingsDomain, ProfileSettingsState } from '@domain/contracts';
import type { CollectedWorldbookEntry, IWorldbookDomain, WorldbookReadConfig } from '@domain/m4-contracts';
import {
  DecisionApiClient,
  OPENROUTER_DECISION_URL,
  RECALL_SETTINGS_SECTION_KEY,
  RecallDomainService,
  SILICONFLOW_DECISION_URL,
  buildContentQualityDecisionBody,
  buildDecisionRecallFinalMessage,
  buildRecallWorldbookReadConfig,
  collectCrossfireCandidateKeys,
  collectRecentAiFloors,
  createCrossfireCandidatePoolProvider,
  normalizeRecallSettings,
  parseCrossfireIndexCodes,
  resolveRecallAiFloors,
  resolveRecallDecisionEndpoint,
  readCharacterRecallWorldbookConfig,
  resolveCurrentRecallCharacterKey,
  resolveRecallCharacterIdentity,
  runLocalChronicleRecall,
  runModelChronicleRecall,
  sanitizeDecisionApiKey,
  shouldPauseVectorAutoRecall,
} from '@domain/recall';

function makeCatalog(rows: TableRow[]): TableCatalog {
  const sheet = createEmptySheet({ uid: 'sheet_summary', name: '纪要表', orderNo: 0 });
  sheet.content = rows;
  return {
    mate: {
      type: 'chatSheets',
      version: 1,
      updateConfigUiSentinel: -1,
      globalInjectionConfig: {
        readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
        wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
      },
    },
    sheet_summary: sheet,
  };
}

function manyRowsCatalog(count: number): TableCatalog {
  const rows: TableRow[] = [['row_id', '编码索引', '概要', '纪要', '召回标签']];
  for (let i = 1; i <= count; i += 1) {
    rows.push([`r${i}`, `AM${String(i).padStart(4, '0')}`, `事件概要 ${i}`, `事件正文 ${i}`, `标签${i}`]);
  }
  return makeCatalog(rows);
}

function makeSettingsDomain(
  recallSection: Record<string, unknown>,
  extraSections: Record<string, unknown> = {},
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
      batchSize: 2,
    },
    activeTemplatePresetName: '',
    tableUpdateLocks: {},
    specialIndexLocks: {},
    sections: {
      [RECALL_SETTINGS_SECTION_KEY]: recallSection,
      ...extraSections,
    },
  };
  return {
    load: vi.fn(),
    getSnapshot: vi.fn(),
    getActiveProfile: () => profile,
    getActiveIsolationCode: () => '',
    withWrite: vi.fn(),
    resolveApiPreset: () => null,
    listApiPresets: () => [],
    upsertApiPreset: vi.fn(),
    deleteApiPreset: vi.fn(),
    switchIsolationCode: vi.fn(),
    listTemplatePresets: () => [],
    upsertTemplatePreset: vi.fn(),
    deleteTemplatePreset: vi.fn(),
    getActiveTemplateJson: () => '',
    subscribe: () => () => {},
    dispose: () => {},
  };
}

function makeWorldbookDomain(formattedText = '【世界书】港城设定'): {
  domain: IWorldbookDomain;
  calls: Array<{ config: WorldbookReadConfig; matchText: string }>;
} {
  const calls: Array<{ config: WorldbookReadConfig; matchText: string }> = [];
  const domain: IWorldbookDomain = {
    resolveTargetBooks: vi.fn(async () => []),
    collectWorldbookContext: vi.fn(async (config: WorldbookReadConfig, matchText?: string) => {
      calls.push({ config, matchText: matchText ?? '' });
      const entries: CollectedWorldbookEntry[] = [];
      return { entries, formattedText };
    }),
    syncCatalogToWorldbook: vi.fn(),
    deleteAllGeneratedEntries: vi.fn(async () => 0),
    getAgentControlMode: vi.fn(() => 'disabled' as const),
    setAgentControlMode: vi.fn(),
    resolveInjectionTarget: vi.fn(async () => null),
    saveSkillMeta: vi.fn(async () => true),
    deleteSkillMeta: vi.fn(async () => true),
    skillifyEntries: vi.fn(async () => ({ updated: 0, failed: 0, errors: [] })),
    evaluateAgentDecision: vi.fn(),
    dispose: () => {},
  };
  return { domain, calls };
}

function makeAiGateway(handler: (request: AiCompletionRequest) => Promise<string>): IAiGateway {
  let seq = 0;
  return {
    complete: vi.fn(async (request: AiCompletionRequest): Promise<AiCompletionResult> => {
      seq += 1;
      const content = await handler(request);
      return { content, model: 'test-model', protocol: 'openai', durationMs: 1, logId: `log-${seq}` };
    }),
    testConnection: vi.fn(),
    fetchOpencodeGoUsage: vi.fn(),
    getCallLogs: () => [],
    clearCallLogs: () => {},
    dispose: () => {},
  };
}

function decisionFetchMock(scoreByQuestion: (index: number) => number = () => 5) {
  const calls: Array<{ url: string; init: RequestInit; body: Record<string, unknown> }> = [];
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push({ url: String(input), init: init ?? {}, body });
    const questions = (body['questions'] ?? {}) as Record<string, unknown>;
    const answers: Record<string, unknown> = {};
    Object.keys(questions).forEach((key, index) => {
      const score = scoreByQuestion(index);
      const label = score >= 4.5 ? '强相关' : score >= 3.5 ? '较相关' : score >= 2.5 ? '一般相关' : score >= 1.5 ? '弱相关' : '无关';
      answers[key] = { choice: label, probabilities: { [label]: 1 } };
    });
    return new Response(JSON.stringify({ answers }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  return { fetchMock, calls };
}

const MODEL_SECTION = {
  enabled: true,
  engine: 'model',
  mode: 'standalone',
  provider: 'openrouter',
  openrouterApiKey: 'sk-or-test',
  maxRecallCount: 2,
  batchSize: 20,
  concurrency: 1,
  judgeRuns: 1,
  maxRetries: 0,
  contextAiFloors: 2,
};

describe('W2-D recall regressions', () => {
  describe('P0-F7 graceful skip on missing/empty chronicle table', () => {
    it('model engine also skips gracefully instead of error', async () => {
      const service = new RecallDomainService({
        settings: makeSettingsDomain(MODEL_SECTION),
      });
      const res = await service.runRecallDetailed({ userInput: '继续', catalog: null });
      expect(res.status).toBe('skipped');
      expect(res.skipReason).toBe('table_unavailable');
      const legacy = await service.runRecall({ userInput: '继续', catalog: null });
      expect(legacy.status).not.toBe('error');
      expect(legacy.formattedBlock).toBe('');
    });
  });

  describe('P0-F6 character-scoped worldbook config is fed into scoring', () => {
    it('uses the injected character config provider (active source keeps blue lights)', async () => {
      const { domain, calls } = makeWorldbookDomain('港城的世界书设定');
      const gateway = makeAiGateway(async () => '<recall>AM0001</recall>');
      const service = new RecallDomainService({
        settings: makeSettingsDomain({ ...MODEL_SECTION, provider: 'default_preset' }),
        worldbookDomain: domain,
        aiGateway: gateway,
        characterWorldbookConfigProvider: () => ({
          source: 'active',
          manualSelection: ['手选附加书'],
          enabledEntries: { '某本书': [] },
        }),
      });

      const res = await service.runRecall({
        userInput: '去码头',
        recentAiMessages: ['<thinking>秘密</thinking>AI 回复提到码头'],
        catalog: manyRowsCatalog(10),
      });

      expect(res.status).toBe('ok');
      expect(res.worldbookChars).toBeGreaterThan(0);
      expect(calls).toHaveLength(1);
      // 'active' maps to chat-bound books + manual extras, without whitelist filtering.
      expect(calls[0]?.config.sourceMode).toBe('chat');
      expect(calls[0]?.config.manualBookNames).toEqual(['手选附加书']);
      expect(calls[0]?.config.enabledEntriesByBook).toBeUndefined();
      // Keyword matching text is cleaned (no thinking-block leakage).
      expect(calls[0]?.matchText).toContain('去码头');
      expect(calls[0]?.matchText).not.toContain('秘密');
      const sent = (gateway.complete as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as AiCompletionRequest;
      expect(JSON.stringify(sent.messages)).toContain('港城的世界书设定');
    });

    it('reads characterSettings[charKey] from settings sections (legacy char: key)', async () => {
      const { domain, calls } = makeWorldbookDomain();
      const gateway = makeAiGateway(async () => '<recall>AM0002</recall>');
      const service = new RecallDomainService({
        settings: makeSettingsDomain(
          { ...MODEL_SECTION, provider: 'default_preset' },
          {
            characterSettings: {
              'char:alice.png': {
                decisionRecallWorldbookConfig: {
                  source: 'manual',
                  manualSelection: ['仅手动书'],
                  enabledEntries: {},
                },
              },
            },
          },
        ),
        worldbookDomain: domain,
        aiGateway: gateway,
        resolveCharacterKey: () => 'alice.png',
      });

      expect(service.getSettings().decisionRecallWorldbookConfig?.source).toBe('manual');
      const res = await service.runRecall({ userInput: '茶馆', catalog: manyRowsCatalog(10) });
      expect(res.status).toBe('ok');
      expect(calls[0]?.config.sourceMode).toBe('manual');
      expect(calls[0]?.config.manualBookNames).toEqual(['仅手动书']);
    });

    it('does not read worldbook when scoring is short-circuited; manual empty selection skips the read', async () => {
      const { domain, calls } = makeWorldbookDomain();
      const gateway = makeAiGateway(async () => '<recall>AM0001</recall>');
      const service = new RecallDomainService({
        settings: makeSettingsDomain({ ...MODEL_SECTION, provider: 'default_preset' }),
        worldbookDomain: domain,
        aiGateway: gateway,
        characterWorldbookConfigProvider: () => ({ source: 'manual', manualSelection: [], enabledEntries: {} }),
      });

      // 7 rows -> pool 2 <= maxRecallCount, no scoring, no worldbook read.
      const short = await service.runRecall({ userInput: 'x', catalog: manyRowsCatalog(7) });
      expect(short.status).toBe('ok');
      expect(calls).toHaveLength(0);

      // 10 rows -> scoring happens, but manual+empty selection means no read.
      const scored = await service.runRecall({ userInput: 'x', catalog: manyRowsCatalog(10) });
      expect(scored.status).toBe('ok');
      expect(calls).toHaveLength(0);
      expect(scored.worldbookChars).toBe(0);
    });

    it('worldbook read config builder follows legacy checked-list rules', () => {
      const active = buildRecallWorldbookReadConfig({
        source: 'active',
        manualSelection: ['M'],
        enabledEntries: { B: [] },
      });
      expect(active.sourceMode).toBe('chat');
      expect(active.enabledEntriesByBook).toBeUndefined();

      const characterEmpty = buildRecallWorldbookReadConfig({
        source: 'character',
        enabledEntries: { B: [] },
      });
      expect(characterEmpty.enabledEntriesByBook).toBeUndefined();

      const characterChecked = buildRecallWorldbookReadConfig({
        source: 'character',
        enabledEntries: { B: [3, 5], C: [] },
      });
      expect(characterChecked.enabledEntriesByBook).toEqual({ B: [3, 5] });
    });
  });

  describe('standalone final message: user input exactly once', () => {
    it('prepends input when the directive has no placeholder token', () => {
      const msg = buildDecisionRecallFinalMessage('请参考以下纪要：{{recall}}', '推开木门去看看', ['AM0001']);
      expect(msg.split('推开木门去看看')).toHaveLength(2);
      expect(msg.startsWith('推开木门去看看')).toBe(true);
    });

    it('does not expand placeholder-like text inside the user input', () => {
      const msg = buildDecisionRecallFinalMessage('输入：$8\n{{recall}}', 'literal {{recall}} text', ['AM0001']);
      expect(msg).toContain('literal {{recall}} text');
      expect(msg).toContain('<recall>\nAM0001\n</recall>');
    });

    it('returns bare user input when there are no codes', () => {
      expect(buildDecisionRecallFinalMessage('$8 {{recall}}', 'hello', [])).toBe('hello');
    });
  });

  describe('contextAiFloors selects AI replies only', () => {
    it('collectRecentAiFloors skips user/system/tool floors and counts AI only', () => {
      const chat = [
        { mes: 'user one', is_user: true },
        { mes: 'AI one', is_user: false },
        { mes: 'tool result', is_user: false, role: 'tool' },
        { mes: 'hidden AI', is_user: false, is_system: true },
        { mes: '<thinking>x</thinking>AI two', is_user: false },
        { mes: 'current user', is_user: true },
      ];
      expect(collectRecentAiFloors(chat, 1)).toEqual(['AI two']);
      expect(collectRecentAiFloors(chat, 2)).toEqual(['AI one', 'AI two']);
      expect(collectRecentAiFloors(chat, 0)).toEqual([]);
    });

    it('resolveRecallAiFloors honours structured floors, recentAiMessages precedence', () => {
      expect(resolveRecallAiFloors({
        recentMessageFloors: [
          { text: 'user', isUser: true },
          { text: 'ai1', isAi: true },
          { text: 'tool', isAi: true, role: 'tool' },
          { text: 'ai2', isAi: true },
        ],
      }, 1)).toEqual(['ai2']);
      expect(resolveRecallAiFloors({ recentAiMessages: ['a', 'b', 'c'], recentMessages: ['x'] }, 2)).toEqual(['b', 'c']);
    });

    it('domain passes only AI floors from raw chat into scoring', async () => {
      const gateway = makeAiGateway(async () => '<recall>AM0001</recall>');
      const service = new RecallDomainService({
        settings: makeSettingsDomain({ ...MODEL_SECTION, provider: 'default_preset', contextAiFloors: 1 }),
        aiGateway: gateway,
      });
      const res = await service.runRecall({
        userInput: '继续',
        chat: [
          { mes: 'USERSECRET old user', is_user: true },
          { mes: 'AIOLD earlier reply', is_user: false },
          { mes: 'AINEW latest reply', is_user: false },
          { mes: 'TOOLSECRET tool', is_user: false, role: 'tool' },
          { mes: 'USERSECRET current', is_user: true },
        ],
        catalog: manyRowsCatalog(10),
      });
      expect(res.status).toBe('ok');
      const sent = (gateway.complete as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as AiCompletionRequest;
      const promptText = JSON.stringify(sent.messages);
      expect(promptText).toContain('AINEW latest reply');
      expect(promptText).not.toContain('AIOLD earlier reply');
      expect(promptText).not.toContain('USERSECRET');
      expect(promptText).not.toContain('TOOLSECRET');
    });
  });

  describe('OpenRouter test-recall routing & providerRaw', () => {
    it('normalizeRecallSettings honours explicit providerRaw over provider', () => {
      const normalized = normalizeRecallSettings({
        enabled: true,
        provider: 'default_preset',
        providerRaw: 'openrouter',
        openrouterApiKey: 'sk-or-live',
      });
      expect(normalized.provider).toBe('openrouter');
      expect(normalized.providerRaw).toBe('openrouter');
      const endpoint = resolveRecallDecisionEndpoint(normalized);
      expect(endpoint?.provider).toBe('openrouter');
      expect(endpoint?.url).toBe(OPENROUTER_DECISION_URL);
      expect(endpoint?.apiKey).toBe('sk-or-live');
    });

    it('domain test path with providerRaw=openrouter hits the decision endpoint, not the chat gateway', async () => {
      const { fetchMock, calls } = decisionFetchMock();
      const gateway = makeAiGateway(async () => { throw new Error('gateway must not be used'); });
      const service = new RecallDomainService({
        settings: makeSettingsDomain(MODEL_SECTION),
        aiGateway: gateway,
        fetchFn: fetchMock,
      });
      const res = await service.runRecall({
        userInput: '继续调查',
        catalog: manyRowsCatalog(10),
        dryRun: true,
        settingsOverride: {
          provider: 'default_preset',
          providerRaw: 'openrouter',
          openrouterApiKey: 'sk-or-live',
        },
      });
      expect(res.status).toBe('ok');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(calls[0]?.url).toBe(OPENROUTER_DECISION_URL);
      expect(gateway.complete).not.toHaveBeenCalled();
    });
  });

  describe('decision client protocol & key hygiene (track 14 cross-refs)', () => {
    it('siliconflow resolution never falls back to the generic/OpenRouter key', () => {
      const endpoint = resolveRecallDecisionEndpoint(normalizeRecallSettings({
        enabled: true,
        provider: 'siliconflow',
        apiKey: 'sk-or-secret',
        openrouterApiKey: 'sk-or-secret',
      }));
      expect(endpoint?.url).toBe(SILICONFLOW_DECISION_URL);
      expect(endpoint?.apiKey).toBe('');
      expect(endpoint?.missing).toBe('Key');
    });

    it('content-quality body uses legacy state/instructions/criteria protocol', () => {
      expect(buildContentQualityDecisionBody('model-x', '正文')).toEqual({
        model: 'model-x',
        state: '正文',
        questions: {
          quality: {
            type: 'choice',
            instructions: '这篇文章写得好不好？',
            criteria: { 好: '这篇文章写得好', 不好: '这篇文章写得不好' },
          },
        },
      });
    });

    it('custom endpoint may omit the key (no Authorization header); builtin requires it', async () => {
      const { fetchMock, calls } = decisionFetchMock();
      void fetchMock;
      const seenHeaders: Array<Record<string, string>> = [];
      const captureFetch = vi.fn<typeof fetch>(async (input, init) => {
        seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
        return decisionFetchMock().fetchMock(input, init);
      });
      const client = new DecisionApiClient({ fetchFn: captureFetch });
      const custom = await client.postDecisionJson(
        { url: 'http://localhost:9999/decide', apiKey: '', model: 'm', provider: 'custom' },
        { ping: 1 },
      );
      expect(custom.ok).toBe(true);
      expect(seenHeaders[0]?.['Authorization']).toBeUndefined();

      const builtin = await client.postDecisionJson(
        { url: OPENROUTER_DECISION_URL, apiKey: '  ', model: 'm', provider: 'openrouter' },
        { ping: 1 },
      );
      expect(builtin.ok).toBe(false);
      expect(builtin.fatal).toBe(true);
      expect(builtin.error).toContain('API Key');
    });

    it('rejects cloud-metadata/userinfo URLs without calling fetch, allows LAN relays, and sanitizes keys', async () => {
      const fetchMock = vi.fn<typeof fetch>();
      const client = new DecisionApiClient({ fetchFn: fetchMock });
      const metadataUrl = await client.postDecisionJson(
        { url: 'http://169.254.169.254/latest/meta-data', apiKey: 'k', model: 'm', provider: 'custom' },
        {},
      );
      expect(metadataUrl.ok).toBe(false);
      expect(metadataUrl.error).toMatch(/metadata|Link-local|Cloud|169\.254/i);
      const userinfo = await client.postDecisionJson(
        { url: 'https://user:pass@example.com/decide', apiKey: 'k', model: 'm', provider: 'custom' },
        {},
      );
      expect(userinfo.error).toContain('Key 栏');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(sanitizeDecisionApiKey('sk-ab\r\ncd\0ef ')).toBe('sk-abcdef');

      // LAN self-hosted relays (e.g. TauriTavern local OneAPI/Ollama) are allowed.
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ answers: {} }), { status: 200 }));
      const lanUrl = await client.postDecisionJson(
        { url: 'http://192.168.1.10:3000/decide', apiKey: 'k', model: 'm', provider: 'custom' },
        {},
      );
      expect(lanUrl.ok).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('OpenRouter model list keeps only decision models and marks free pricing', async () => {
      const modelsFetch = vi.fn<typeof fetch>(async () =>
        new Response(JSON.stringify({
          data: [
            { id: 'free-model', name: 'Free', architecture: { output_modalities: ['decisions'] }, pricing: { prompt: '0', completion: '0' } },
            { id: 'paid-model', name: 'Paid', architecture: { output_modalities: ['decisions'] }, pricing: { prompt: '0.001', completion: '0.002' } },
            { id: 'chat-model', name: 'Chat', architecture: { output_modalities: ['text'] }, pricing: { prompt: '0', completion: '0' } },
          ],
        }), { status: 200 }),
      );
      const client = new DecisionApiClient({ fetchFn: modelsFetch });
      const models = await client.fetchOpenRouterDecisionModels();
      expect(models).toEqual([
        { id: 'free-model', name: 'Free', free: true },
        { id: 'paid-model', name: 'Paid', free: false },
      ]);
    });

    it('per-request timeout reports timedOut=true and retryable=false', async () => {
      const slowFetch = vi.fn<typeof fetch>(async (_input, init) => {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 200);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new Error('AbortError'));
          }, { once: true });
        });
        return new Response('{}', { status: 200 });
      });
      const client = new DecisionApiClient({ fetchFn: slowFetch });
      const res = await client.postDecisionJson(
        { url: OPENROUTER_DECISION_URL, apiKey: 'sk-x', model: 'm', timeoutMs: 20, provider: 'openrouter' },
        {},
      );
      expect(res.ok).toBe(false);
      expect(res.timedOut).toBe(true);
      expect(res.retryable).toBe(false);
    });
  });

  describe('retry / backoff / total-deadline semantics', () => {
    const rowsCatalog = manyRowsCatalog(10);

    it('does not retry timeouts', async () => {
      const settings = normalizeRecallSettings({ ...MODEL_SECTION, maxRetries: 3 });
      const spy = vi.spyOn(DecisionApiClient.prototype, 'scoreRecallBatch').mockResolvedValue({
        ok: false,
        fatal: false,
        aborted: false,
        timedOut: true,
        retryable: false,
        scores: new Map<string, number>(),
        error: '决策模型超时未响应（60000ms）',
      });
      const sleep = vi.fn(async () => {});
      const res = await runModelChronicleRecall({
        userInput: 'x',
        rows: (rowsCatalog as unknown as { sheet_summary: { content: TableRow[] } }).sheet_summary.content.slice(1).map((row, index) => ({
          rowIndex: index,
          rowId: String(row[0]),
          indexCode: String(row[1]),
          summary: String(row[2]),
          chronicle: String(row[3]),
          dialogue: '',
          recallTags: String(row[4]),
          timeSpan: '',
          location: '',
        })),
        settings,
        sleep,
      });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
      expect(res.hits.every(hit => hit.pinned)).toBe(true);
      spy.mockRestore();
    });

    it('retries 429 with rate-limited backoff honoring the injected sleep', async () => {
      const settings = normalizeRecallSettings({ ...MODEL_SECTION, maxRetries: 2 });
      const poolScores = new Map([['r1', 5], ['r2', 4], ['r3', 1], ['r4', 2], ['r5', 3]]);
      let call = 0;
      const spy = vi.spyOn(DecisionApiClient.prototype, 'scoreRecallBatch').mockImplementation(async () => {
        call += 1;
        if (call === 1) {
          return {
            ok: false, fatal: false, aborted: false, retryable: true, rateLimited: true,
            status: 429, scores: new Map<string, number>(), error: 'HTTP 429',
          };
        }
        return { ok: true, fatal: false, aborted: false, scores: poolScores };
      });
      const sleep = vi.fn(async () => {});
      const rows = (rowsCatalog as unknown as { sheet_summary: { content: TableRow[] } }).sheet_summary.content.slice(1).map((row, index) => ({
        rowIndex: index,
        rowId: String(row[0]),
        indexCode: String(row[1]),
        summary: String(row[2]),
        chronicle: String(row[3]),
        dialogue: '',
        recallTags: String(row[4]),
        timeSpan: '',
        location: '',
      }));
      const res = await runModelChronicleRecall({ userInput: 'x', rows, settings, sleep });
      expect(call).toBe(2);
      expect(sleep).toHaveBeenCalledWith(4000, expect.anything());
      expect(res.error).toBeUndefined();
      expect(res.scored?.[0]?.row.indexCode).toBe('AM0001');
      spy.mockRestore();
    });

    it('total deadline aborts unfinished batches but keeps completed scores', async () => {
      const settings = normalizeRecallSettings({ ...MODEL_SECTION, batchSize: 2, maxRetries: 0, maxRecallCount: 2 });
      const rows = (rowsCatalog as unknown as { sheet_summary: { content: TableRow[] } }).sheet_summary.content.slice(1).map((row, index) => ({
        rowIndex: index,
        rowId: String(row[0]),
        indexCode: String(row[1]),
        summary: String(row[2]),
        chronicle: String(row[3]),
        dialogue: '',
        recallTags: String(row[4]),
        timeSpan: '',
        location: '',
      }));
      let call = 0;
      const spy = vi.spyOn(DecisionApiClient.prototype, 'scoreRecallBatch').mockImplementation(async (config, _state, batchRows) => {
        call += 1;
        if (call === 1) {
          return {
            ok: true, fatal: false, aborted: false,
            scores: new Map(batchRows.map(row => [row.rowId, 5])),
          };
        }
        // Hang until the run controller aborts us (total deadline).
        await new Promise<void>((resolve) => {
          config.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return { ok: false, fatal: false, aborted: true, scores: new Map<string, number>(), error: '已取消' };
      });
      const res = await runModelChronicleRecall({
        userInput: 'x',
        rows,
        settings,
        totalTimeoutMs: 30,
        sleep: vi.fn(async () => {}),
      });
      expect(res.error).toContain('总时长超过时限');
      expect(res.scored?.length).toBe(2);
      expect(res.failedBatchCount).toBeGreaterThan(0);
      spy.mockRestore();
    });

    it('fatal status retains already-scored batches', async () => {
      const settings = normalizeRecallSettings({ ...MODEL_SECTION, batchSize: 2, maxRetries: 0, maxRecallCount: 2 });
      const rows = (rowsCatalog as unknown as { sheet_summary: { content: TableRow[] } }).sheet_summary.content.slice(1).map((row, index) => ({
        rowIndex: index,
        rowId: String(row[0]),
        indexCode: String(row[1]),
        summary: String(row[2]),
        chronicle: String(row[3]),
        dialogue: '',
        recallTags: String(row[4]),
        timeSpan: '',
        location: '',
      }));
      let call = 0;
      const spy = vi.spyOn(DecisionApiClient.prototype, 'scoreRecallBatch').mockImplementation(async (_config, _state, batchRows) => {
        call += 1;
        if (call === 1) {
          return { ok: true, fatal: false, aborted: false, scores: new Map(batchRows.map(row => [row.rowId, 4])) };
        }
        return {
          ok: false, fatal: true, aborted: false, retryable: false, status: 401,
          scores: new Map<string, number>(), error: 'HTTP 401',
        };
      });
      const res = await runModelChronicleRecall({ userInput: 'x', rows, settings, sleep: vi.fn(async () => {}) });
      expect(res.error).toContain('401');
      expect(res.scored?.length).toBe(2);
      expect(res.hits.filter(hit => !hit.pinned)).toHaveLength(2);
      spy.mockRestore();
    });
  });

  describe('warnings, stats, progress, abort', () => {
    it('missing key degrades to fixed rows with a user-facing warning and no fetch', async () => {
      const fetchMock = vi.fn<typeof fetch>();
      const service = new RecallDomainService({
        settings: makeSettingsDomain({ ...MODEL_SECTION, openrouterApiKey: '' }),
        fetchFn: fetchMock,
      });
      const res = await service.runRecall({ userInput: 'x', catalog: manyRowsCatalog(10) });
      expect(res.status).toBe('ok');
      expect(res.missingKey).toBe(true);
      expect(res.missingField).toBe('Key');
      expect(res.warning).toContain('还没填 OpenRouter Key');
      expect(res.warning).toContain('只带上最新 5 条');
      expect(res.codes).toEqual(['AM0006', 'AM0007', 'AM0008', 'AM0009', 'AM0010']);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('emits progress events and reports batch stats', async () => {
      const { fetchMock } = decisionFetchMock();
      const events: string[] = [];
      const service = new RecallDomainService({
        settings: makeSettingsDomain(MODEL_SECTION),
        fetchFn: fetchMock,
      });
      const res = await service.runRecall({
        userInput: 'x',
        catalog: manyRowsCatalog(10),
        onProgress: event => { events.push(event.phase); },
      });
      expect(res.status).toBe('ok');
      expect(events).toContain('start');
      expect(events).toContain('batch_done');
      expect(events).toContain('done');
      expect(res.batchCount).toBe(1);
      expect(res.candidateCount).toBe(5);
      expect(res.candidateSource).toBe('all');
      expect(res.fixed).toHaveLength(5);
      expect(res.scored.length).toBeGreaterThan(0);
      expect(res.warning).toBeUndefined();
    });

    it('pre-aborted signal returns aborted, never error', async () => {
      const service = new RecallDomainService({ settings: makeSettingsDomain(MODEL_SECTION) });
      const controller = new AbortController();
      controller.abort();
      const res = await service.runRecall({ userInput: 'x', catalog: manyRowsCatalog(10), signal: controller.signal });
      expect(res.status).toBe('aborted');
    });
  });

  describe('crossfire candidate pool narrowing', () => {
    it('parses index codes and maps them to row keys', () => {
      const content = '| Day 1 | AM0001 |\n| Day 2 | AM0003, AM0004 |\nnot a table row\n| only-one-cell |';
      const codes = parseCrossfireIndexCodes(content);
      // Two-cell rows also split comma lists; the raw last-cell string is kept too.
      expect(codes.has('AM0001')).toBe(true);
      expect(codes.has('AM0003')).toBe(true);
      expect(codes.has('AM0004')).toBe(true);
      const rows = [
        { rowId: 'r1', indexCode: 'AM0001' },
        { rowId: 'r2', indexCode: 'AM0002' },
        { rowId: 'r3', indexCode: 'AM0003' },
      ];
      const keys = collectCrossfireCandidateKeys(content, rows);
      expect(keys).toEqual(new Set(['AM0001', 'r1', 'AM0003', 'r3']));
      expect(collectCrossfireCandidateKeys('| x | NOPE |', rows)).toBeNull();
      expect(collectCrossfireCandidateKeys(null, rows)).toBeNull();
    });

    it('provider factory falls back to undefined when disabled or failing', async () => {
      const disabled = createCrossfireCandidatePoolProvider({
        isEnabled: () => false,
        loadIndexContent: async () => '| a | AM0001 |',
      });
      expect(await disabled('x')).toBeUndefined();
      const failing = createCrossfireCandidatePoolProvider({
        isEnabled: () => true,
        loadIndexContent: async () => { throw new Error('boom'); },
      });
      expect(await failing('x')).toBeUndefined();
    });

    it('domain narrows via provider and survives a throwing provider', async () => {
      const { fetchMock } = decisionFetchMock();
      const narrowing = new RecallDomainService({
        settings: makeSettingsDomain(MODEL_SECTION),
        fetchFn: fetchMock,
        candidatePoolProvider: () => new Set(['AM0001']),
      });
      const narrowed = await narrowing.runRecall({ userInput: 'x', catalog: manyRowsCatalog(10) });
      expect(narrowed.status).toBe('ok');
      expect(narrowed.candidateSource).toBe('crossfire_index');
      expect(narrowed.candidateCount).toBe(1);
      expect(narrowed.codes).toContain('AM0001');

      const throwing = new RecallDomainService({
        settings: makeSettingsDomain(MODEL_SECTION),
        fetchFn: decisionFetchMock().fetchMock,
        candidatePoolProvider: () => { throw new Error('index exploded'); },
      });
      const fellBack = await throwing.runRecall({ userInput: 'x', catalog: manyRowsCatalog(10) });
      expect(fellBack.status).toBe('ok');
      expect(fellBack.candidateSource).toBe('all');
      expect(fellBack.candidateCount).toBe(5);
    });
  });

  describe('local engine stats & vector pause predicate', () => {
    it('local candidateCount excludes fixed rows', () => {
      const res = runLocalChronicleRecall({
        userInput: '码头约定',
        catalog: makeCatalog([
          ['row_id', '编码索引', '概要', '纪要', '召回标签'],
          ['r1', 'AM0001', '码头密约', '两人在深夜码头立下约定', '码头'],
          ['r2', 'AM0002', '茶馆闲聊', '喝茶看雨', '茶馆'],
          ['r3', 'AM0003', '最新事件', '刚抵达北境关口', '北境'],
        ]),
        fixedCount: 1,
        maxRecallCount: 5,
      });
      expect(res.candidateCount).toBe(2);
      expect(res.fixed).toHaveLength(1);
      expect(res.fixed?.[0]?.reasons).toEqual(['近期固定']);
    });

    it('shouldPauseVectorAutoRecall follows isLocalRecallActive', () => {
      const inactive = normalizeRecallSettings({
        enabled: true, engine: 'local', mode: 'plot_replace', replacePlotRecallTasks: false,
      });
      expect(shouldPauseVectorAutoRecall(inactive)).toBe(false);
      const active = normalizeRecallSettings({
        enabled: true, engine: 'local', mode: 'plot_replace', replacePlotRecallTasks: true,
      });
      expect(shouldPauseVectorAutoRecall(active)).toBe(true);
      const standalone = normalizeRecallSettings({ enabled: true, engine: 'local', mode: 'standalone' });
      expect(shouldPauseVectorAutoRecall(standalone)).toBe(true);
    });
  });

  describe('W5-A character identity resolvers (P1-1)', () => {
    const hostLike = {
      getCharacterAvatar: () => 'hero.png',
      getCharacterId: () => 'char_42',
      getCurrentCharacter: () => ({ name: '林风' }),
    };

    it('canonical key is the bare avatar; candidates bridge legacy formats', () => {
      expect(resolveCurrentRecallCharacterKey(hostLike)).toBe('hero.png');
      const identity = resolveRecallCharacterIdentity(hostLike);
      expect(identity.canonicalKey).toBe('hero.png');
      expect(identity.candidateKeys).toContain('hero.png');
      expect(identity.candidateKeys).toContain('char:hero.png');
      expect(identity.candidateKeys).toContain('charname:林风');
      expect(identity.candidateKeys).toContain('char_42');
      expect(identity.candidateKeys).toContain('char:char_42');
      expect(identity.candidateKeys[identity.candidateKeys.length - 1]).toBe('__default__');
    });

    it('falls back to char id, then __default__, when avatar/name are absent', () => {
      expect(resolveCurrentRecallCharacterKey({
        getCharacterId: () => 'char_42',
        getCurrentCharacter: () => null,
      })).toBe('char_42');
      expect(resolveCurrentRecallCharacterKey({
        getCharacterId: () => null,
        getCurrentCharacter: () => null,
      })).toBe('__default__');
    });

    it('reads the per-character config via any candidate key (incl. charname:)', () => {
      const sections = {
        characterSettings: {
          'charname:林风': {
            decisionRecallWorldbookConfig: { source: 'manual', manualSelection: ['BookHero'] },
          },
        },
      };
      expect(readCharacterRecallWorldbookConfig(hostLike, sections)).toEqual({
        source: 'manual',
        manualSelection: ['BookHero'],
      });
      expect(readCharacterRecallWorldbookConfig(hostLike, { characterSettings: {} })).toBeUndefined();
      expect(readCharacterRecallWorldbookConfig(hostLike, null)).toBeUndefined();
    });
  });

  describe('W5-A local recall tool-role normalization (P2-18)', () => {
    it('collectRecentAiFloors skips tool floors regardless of role casing/whitespace', () => {
      const chat = [
        { is_user: false, is_system: false, role: 'assistant', mes: '第一段 AI 回复内容' },
        { is_user: false, is_system: false, role: ' TOOL ', mes: '工具结果不应计入' },
        { is_user: false, is_system: false, role: 'Tool', mes: '另一条工具结果' },
        { is_user: false, is_system: false, role: 'assistant', mes: '第二段 AI 回复内容' },
      ];
      expect(collectRecentAiFloors(chat, 10)).toEqual([
        '第一段 AI 回复内容',
        '第二段 AI 回复内容',
      ]);
      // AI-floor counting must not let tool floors consume the budget.
      expect(collectRecentAiFloors(chat, 1)).toEqual(['第二段 AI 回复内容']);
    });
  });
});
