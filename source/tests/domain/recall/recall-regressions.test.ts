import { describe, expect, it, vi } from 'vitest';
import { createEmptySheet, type TableCatalog, type TableRow } from '@core/table-model';
import type { AiCompletionRequest, AiCompletionResult, IAiGateway, ISettingsDomain, ITableDomain, ProfileSettingsState } from '@domain/contracts';
import type { ChronicleRecallRow, CollectedWorldbookEntry, IWorldbookDomain, WorldbookReadConfig } from '@domain/m4-contracts';
import {
  DECISION_RECALL_EMPTY_SCORES_ERROR,
  DecisionApiClient,
  MAX_CONTEXT_AI_FLOORS,
  MAX_MAX_RECALL_COUNT,
  MAX_RECALL_BATCH_SIZE,
  OPENROUTER_DECISION_URL,
  RECALL_SETTINGS_SECTION_KEY,
  RecallDomainService,
  SILICONFLOW_DECISION_URL,
  buildContentQualityDecisionBody,
  buildDecisionRecallFinalMessage,
  buildEmptyRecallPlotTaskResponse,
  buildRecallWorldbookReadConfig,
  type RecallPlotTaskOutcomeEx,
  cleanFloorTextForRecall,
  collectCrossfireCandidateKeys,
  collectRecentAiFloors,
  createCrossfireCandidatePoolProvider,
  describeDecisionRecallWarning,
  extractCharacterRecallWorldbookConfig,
  mergeRecallContextExcludeRules,
  DEFAULT_RECALL_CONTEXT_EXCLUDE_RULES,
  normalizeRecallSettings,
  parseCrossfireIndexCodes,
  readChronicleRowsFromCatalog,
  resolveRecallAiFloors,
  resolveRecallDecisionEndpoint,
  readCharacterRecallWorldbookConfig,
  resolveCurrentRecallCharacterKey,
  resolveRecallCharacterIdentity,
  runLocalChronicleRecall,
  runModelChronicleRecall,
  sanitizeDecisionApiKey,
  shouldPauseVectorAutoRecall,
  splitEscapeAwarePipeCells,
  stripMvuUpdateBlocksForRecall,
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

function w7cRows(count: number): ChronicleRecallRow[] {
  const rows: ChronicleRecallRow[] = [];
  for (let i = 1; i <= count; i += 1) {
    rows.push({
      rowIndex: i - 1,
      rowId: `r${i}`,
      indexCode: `AM${String(i).padStart(4, '0')}`,
      summary: `事件概要 ${i}`,
      chronicle: `事件正文 ${i}`,
      dialogue: '',
      recallTags: `tag${i}`,
      timeSpan: `Day ${i}`,
      location: '港城',
    });
  }
  return rows;
}

describe('W7-C decision recall regressions (#36/#37/#38)', () => {
  describe('#36 default_preset totalTimeoutMs deadline', () => {
    it('a gateway that hangs ignoring its signal still resolves at the deadline with fixed rows + warning', async () => {
      const gateway = makeAiGateway(async () => {
        // Never settles, never listens to request.signal — the deadline race must save us.
        await new Promise<string>(() => {});
        return '<recall></recall>';
      });
      const service = new RecallDomainService({
        settings: makeSettingsDomain({ ...MODEL_SECTION, provider: 'default_preset', maxRetries: 0 }),
        aiGateway: gateway,
      });
      const startedAt = Date.now();
      const res = await service.runRecall({
        userInput: '继续调查',
        catalog: manyRowsCatalog(10),
        totalTimeoutMs: 40,
      });
      expect(Date.now() - startedAt).toBeLessThan(3000);
      expect(res.status).toBe('ok');
      expect(res.timedOut).toBe(true);
      expect(res.error).toContain('超过时限');
      expect(res.warning).toContain('超过时限');
      expect(res.warning).toContain('最新 5 条');
      // Degraded gracefully to the latest fixed chronicle rows only.
      expect(res.codes).toEqual(['AM0006', 'AM0007', 'AM0008', 'AM0009', 'AM0010']);
      expect(res.errors.some(message => message.includes('超过时限'))).toBe(true);
    });

    it('preserves already-voted batches when the deadline stops later batches', async () => {
      let calls = 0;
      const gateway = makeAiGateway(async () => {
        calls += 1;
        if (calls === 1) return '<recall>AM0001</recall>';
        await new Promise<string>(() => {});
        return '<recall></recall>';
      });
      const service = new RecallDomainService({
        settings: makeSettingsDomain({
          ...MODEL_SECTION,
          provider: 'default_preset',
          batchSize: 2,
          concurrency: 1,
          maxRetries: 0,
          maxRecallCount: 2,
        }),
        aiGateway: gateway,
      });
      const res = await service.runRecall({
        userInput: '继续调查',
        catalog: manyRowsCatalog(12),
        totalTimeoutMs: 60,
      });
      expect(res.status).toBe('ok');
      expect(res.timedOut).toBe(true);
      expect(res.warning).toContain('超过时限');
      expect(res.failedBatchCount).toBeGreaterThan(0);
      // Partial vote kept, plus the latest 5 fixed rows.
      expect(res.codes).toContain('AM0001');
      expect(res.codes).toContain('AM0012');
      expect(res.scored.map(hit => hit.row.indexCode)).toContain('AM0001');
    });

    it('external abort still aborts (not a timeout degradation)', async () => {
      const gateway = makeAiGateway(async () => {
        await new Promise<string>(() => {});
        return '<recall></recall>';
      });
      const service = new RecallDomainService({
        settings: makeSettingsDomain({ ...MODEL_SECTION, provider: 'default_preset', maxRetries: 0 }),
        aiGateway: gateway,
      });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20);
      try {
        const res = await service.runRecall({
          userInput: '继续调查',
          catalog: manyRowsCatalog(10),
          totalTimeoutMs: 60_000,
          signal: controller.signal,
        });
        expect(res.status).toBe('aborted');
        expect(res.timedOut).toBeFalsy();
      } finally {
        clearTimeout(timer);
      }
    });

    it('warning helper reports the timeout before generic batch failures', () => {
      expect(describeDecisionRecallWarning({
        timedOut: true,
        batchCount: 3,
        failedBatchCount: 3,
        fixedCount: 5,
      })).toContain('超过时限');
    });
  });

  describe('#37 empty-scores retry on HTTP 200', () => {
    const row = (index: number): ChronicleRecallRow => w7cRows(3)[index]!;

    it('client flags completely empty/missing answers as a retryable failure', async () => {
      for (const payload of [{ answers: {} }, {}, { answers: null }, { answers: { r1: { choice: '未知标签' } } }]) {
        const client = new DecisionApiClient({
          fetchFn: vi.fn<typeof fetch>(async () => new Response(JSON.stringify(payload), { status: 200 })),
        });
        const res = await client.scoreRecallBatch(
          { url: 'http://localhost:9999/decide', apiKey: '', model: 'm', provider: 'custom' },
          'state',
          [row(0), row(1)],
        );
        expect(res.ok).toBe(false);
        expect(res.retryable).toBe(true);
        expect(res.fatal).toBe(false);
        expect(res.error).toBe(DECISION_RECALL_EMPTY_SCORES_ERROR);
        expect(res.error).toContain('没有给出任何打分');
        expect(res.scores.size).toBe(0);
      }
    });

    it('engine retries empty HTTP 200 through the fetch client, then scores', async () => {
      const settings = normalizeRecallSettings({ ...MODEL_SECTION, maxRetries: 2 });
      let calls = 0;
      const fetchMock = vi.fn<typeof fetch>(async () => {
        calls += 1;
        if (calls === 1) {
          return new Response(JSON.stringify({ answers: {} }), { status: 200 });
        }
        const answers: Record<string, unknown> = {};
        for (let i = 1; i <= 5; i += 1) {
          answers[`r${i}`] = { choice: '强相关', probabilities: { '强相关': 1 } };
        }
        return new Response(JSON.stringify({ answers }), { status: 200 });
      });
      const res = await runModelChronicleRecall({
        userInput: 'x',
        rows: w7cRows(10),
        settings,
        fetchFn: fetchMock,
        sleep: vi.fn(async () => {}),
      });
      expect(calls).toBe(2);
      expect(res.error).toBeUndefined();
      expect(res.scored).toHaveLength(5);
      expect(res.hits.filter(hit => hit.pinned)).toHaveLength(5);
    });

    it('engine also retries when a client-shaped result is ok with empty scores', async () => {
      const settings = normalizeRecallSettings({ ...MODEL_SECTION, maxRetries: 2 });
      let call = 0;
      const spy = vi.spyOn(DecisionApiClient.prototype, 'scoreRecallBatch').mockImplementation(async () => {
        call += 1;
        if (call === 1) {
          return { ok: true, fatal: false, aborted: false, scores: new Map<string, number>() };
        }
        return {
          ok: true,
          fatal: false,
          aborted: false,
          scores: new Map([['r1', 5], ['r2', 4]]),
        };
      });
      try {
        const sleep = vi.fn(async () => {});
        const res = await runModelChronicleRecall({
          userInput: 'x',
          rows: w7cRows(10),
          settings,
          sleep,
        });
        expect(call).toBe(2);
        expect(sleep).toHaveBeenCalledTimes(1);
        expect(res.scored?.map(hit => hit.row.indexCode)).toEqual(['AM0001', 'AM0002']);
      } finally {
        spy.mockRestore();
      }
    });

    it('always-empty scores exhaust retries and degrade to fixed rows with the empty-scores error', async () => {
      const settings = normalizeRecallSettings({ ...MODEL_SECTION, maxRetries: 1 });
      let call = 0;
      const spy = vi.spyOn(DecisionApiClient.prototype, 'scoreRecallBatch').mockImplementation(async () => {
        call += 1;
        return { ok: true, fatal: false, aborted: false, scores: new Map<string, number>() };
      });
      try {
        const res = await runModelChronicleRecall({
          userInput: 'x',
          rows: w7cRows(10),
          settings,
          sleep: vi.fn(async () => {}),
        });
        expect(call).toBe(2); // first try + 1 retry
        expect(res.error).toContain('没有给出任何打分');
        expect(res.hits.every(hit => hit.pinned)).toBe(true);
        expect(res.failedBatchCount).toBe(1);
      } finally {
        spy.mockRestore();
      }
    });

    it('partial answers are accepted without retry (unscored rows reported)', async () => {
      const settings = normalizeRecallSettings({ ...MODEL_SECTION, maxRetries: 2 });
      const fetchMock = vi.fn<typeof fetch>(async () => new Response(
        JSON.stringify({ answers: { r1: { choice: '强相关', probabilities: { '强相关': 1 } } } }),
        { status: 200 },
      ));
      const res = await runModelChronicleRecall({
        userInput: 'x',
        rows: w7cRows(10),
        settings,
        fetchFn: fetchMock,
        sleep: vi.fn(async () => {}),
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(res.scored).toHaveLength(1);
      expect(res.unscoredCount).toBe(4);
    });
  });

  describe('#37 preset exclude rules + unclosed MVU strip', () => {
    it('strips unclosed MVU blocks to end of text (UpdateVariable/VariableUpdate/JSONPatch)', () => {
      expect(cleanFloorTextForRecall('正文开始<UpdateVariable>secret=1 尾巴不应出现')).toBe('正文开始');
      expect(cleanFloorTextForRecall('甲<VariableUpdate>{"x":1} 乙')).toBe('甲');
      expect(cleanFloorTextForRecall('开始<JSONPatch op="replace">秘密尾巴')).toBe('开始');
      expect(stripMvuUpdateBlocksForRecall('a<UpdateVariable>x=1')).toBe('a');
      // Closed blocks are stripped without eating following prose.
      const closed = cleanFloorTextForRecall('甲<VariableUpdate>x</VariableUpdate>乙');
      expect(closed).toContain('甲');
      expect(closed).toContain('乙');
      expect(closed).not.toContain('x');
      expect(cleanFloorTextForRecall('前文<UpdateVariable>gold=10</UpdateVariable>后文')).not.toContain('gold');
    });

    it('merges preset contextExcludeRules (array and JSON string) with built-in noise rules', () => {
      const viaArray = cleanFloorTextForRecall(
        '正文<secret_block>机密内容</secret_block>继续',
        { excludeRules: [{ start: '<secret_block', end: '</secret_block>' }] },
      );
      expect(viaArray).toContain('正文');
      expect(viaArray).toContain('继续');
      expect(viaArray).not.toContain('机密内容');

      const viaJson = cleanFloorTextForRecall(
        'A<custom>藏起来</custom>B',
        { excludeRules: JSON.stringify([{ start: '<custom', end: '</custom>' }]) },
      );
      expect(viaJson).not.toContain('藏起来');
      expect(viaJson).toContain('A');
      expect(viaJson).toContain('B');

      // Legacy tag list form.
      const viaTags = cleanFloorTextForRecall('A<hidden>藏</hidden>B', { excludeTags: 'hidden' });
      expect(viaTags).not.toContain('藏');

      // Built-ins still apply alongside caller rules.
      const merged = cleanFloorTextForRecall(
        '<thinking>内部思考</thinking><custom>藏</custom>正文',
        { excludeRules: [{ start: '<custom', end: '</custom>' }] },
      );
      expect(merged).toBe('正文');

      // Merge helper deduplicates against the built-in rules.
      const rules = mergeRecallContextExcludeRules([{ start: '<thinking', end: '</thinking>' }, { start: '<x', end: '</x>' }]);
      expect(rules).toHaveLength(DEFAULT_RECALL_CONTEXT_EXCLUDE_RULES.length + 1);
    });

    it('collectRecentAiFloors applies preset rules when cleaning chat floors', () => {
      const chat = [
        { is_user: false, mes: '正文<secret_block>CHATSECRET</secret_block>继续' },
      ];
      expect(collectRecentAiFloors(chat, 2, { excludeRules: [{ start: '<secret_block', end: '</secret_block>' }] }))
        .toEqual(['正文继续']);
      expect(collectRecentAiFloors(chat, 2)[0]).toContain('CHATSECRET');
    });

    it('normalizeRecallSettings preserves contextExcludeRules for later cleaning', () => {
      const rules = [{ start: '<secret', end: '</secret>' }];
      const settings = normalizeRecallSettings({ enabled: true, contextExcludeRules: rules });
      expect(settings.contextExcludeRules).toEqual(rules);
      const fromJson = normalizeRecallSettings({ enabled: true, contextExcludeRules: JSON.stringify(rules) });
      expect(fromJson.contextExcludeRules).toBe(JSON.stringify(rules));
    });

    it('gateway prompt never contains preset-excluded or unclosed-MVU content (per-call rules)', async () => {
      const gateway = makeAiGateway(async () => '<recall>AM0001</recall>');
      const service = new RecallDomainService({
        settings: makeSettingsDomain({ ...MODEL_SECTION, provider: 'default_preset' }),
        aiGateway: gateway,
      });
      const res = await service.runRecall({
        userInput: '继续调查',
        recentAiMessages: ['正文一<secret_block>PRESETSECRET</secret_block>正文二<UpdateVariable>unclosed-tail-secret'],
        catalog: manyRowsCatalog(10),
        contextExcludeRules: [{ start: '<secret_block', end: '</secret_block>' }],
      });
      expect(res.status).toBe('ok');
      const sent = (gateway.complete as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as AiCompletionRequest;
      const promptText = JSON.stringify(sent.messages);
      expect(promptText).toContain('正文一');
      expect(promptText).not.toContain('PRESETSECRET');
      expect(promptText).not.toContain('unclosed-tail-secret');
    });

    it('domain deps provider supplies active preset rules when no per-call/setting copy exists', async () => {
      const gateway = makeAiGateway(async () => '<recall>AM0001</recall>');
      const service = new RecallDomainService({
        settings: makeSettingsDomain({ ...MODEL_SECTION, provider: 'default_preset' }),
        aiGateway: gateway,
        contextExcludeRulesProvider: () => [{ start: '<prov', end: '</prov>' }],
      });
      const res = await service.runRecall({
        userInput: '继续调查',
        recentAiMessages: ['正文<prov>PROVSECRET</prov>继续'],
        catalog: manyRowsCatalog(10),
      });
      expect(res.status).toBe('ok');
      const sent = (gateway.complete as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as AiCompletionRequest;
      expect(JSON.stringify(sent.messages)).not.toContain('PROVSECRET');
    });
  });

  describe('#38 escaped pipe in crossfire index parsing', () => {
    it('splits only on unescaped pipes and unescapes \\| inside the code cell', () => {
      expect(splitEscapeAwarePipeCells('a\\|b|c')).toEqual(['a\\|b', 'c']);
      expect(splitEscapeAwarePipeCells('a|b|c')).toEqual(['a', 'b', 'c']);

      const codes = parseCrossfireIndexCodes('| Day 1 | AM\\|001 |\n| Day 2 | AM0002 |');
      expect(codes.has('AM|001')).toBe(true);
      expect(codes.has('AM0002')).toBe(true);
      expect(codes.has('001')).toBe(false);
      expect(codes.has('AM\\')).toBe(false);

      const summaryWithPipe = parseCrossfireIndexCodes('| 事件\\|概要 | AM\\|004 |');
      expect(summaryWithPipe).toEqual(new Set(['AM|004']));

      // Two-cell comma list whose first code contains an escaped pipe.
      const listCell = parseCrossfireIndexCodes('| x | AM\\|001, AM0002 |');
      expect(listCell.has('AM|001')).toBe(true);
      expect(listCell.has('AM0002')).toBe(true);
    });

    it('maps escaped-pipe codes back to their chronicle rows', () => {
      const rows = [
        { rowId: 'r1', indexCode: 'AM|001' },
        { rowId: 'r2', indexCode: 'AM0002' },
      ];
      const keys = collectCrossfireCandidateKeys('| Day | AM\\|001 |', rows);
      expect(keys).toEqual(new Set(['AM|001', 'r1']));
    });

    it('keeps ordinary rows working exactly as before', () => {
      const codes = parseCrossfireIndexCodes('| Day 1 | AM0001 |\n| Day 2 | AM0003, AM0004 |\nnot a row');
      expect(codes.has('AM0001')).toBe(true);
      expect(codes.has('AM0003')).toBe(true);
      expect(codes.has('AM0004')).toBe(true);
    });
  });
});

describe('W10-E Wave 10 recall remediation (PW-15..PW-23)', () => {
  describe('PW-15 default active worldbook on real send', () => {
    it('attaches the active worldbook when no config was ever saved', async () => {
      const { domain, calls } = makeWorldbookDomain('港城的世界书设定');
      const gateway = makeAiGateway(async () => '<recall>AM0001</recall>');
      const service = new RecallDomainService({
        settings: makeSettingsDomain({ ...MODEL_SECTION, provider: 'default_preset' }),
        worldbookDomain: domain,
        aiGateway: gateway,
      });
      expect(service.getSettings().decisionRecallWorldbookConfig).toEqual({
        source: 'active',
        enabledEntries: {},
      });
      const res = await service.runRecall({ userInput: '去码头', catalog: manyRowsCatalog(10) });
      expect(res.status).toBe('ok');
      expect(res.worldbookChars).toBeGreaterThan(0);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.config.sourceMode).toBe('chat');
    });
  });

  describe('PW-16 group / chat-filename / default scope keys', () => {
    const groupSections = {
      characterSettings: {
        'group:g1': { decisionRecallWorldbookConfig: { source: 'manual', manualSelection: ['GroupBook'] } },
        'group:g2': { decisionRecallWorldbookConfig: { source: 'manual', manualSelection: ['OtherGroupBook'] } },
        'alice.png': { decisionRecallWorldbookConfig: { source: 'manual', manualSelection: ['AliceBook'] } },
        mychatfile: { decisionRecallWorldbookConfig: { source: 'manual', manualSelection: ['ChatBook'] } },
        default: { decisionRecallWorldbookConfig: { source: 'manual', manualSelection: ['DefaultBook'] } },
      },
    };

    it('reads group:<id> configs isolated per group', () => {
      expect(extractCharacterRecallWorldbookConfig(groupSections, 'group:g1')).toEqual({
        source: 'manual',
        manualSelection: ['GroupBook'],
      });
      expect(extractCharacterRecallWorldbookConfig(groupSections, 'group:g2')).toEqual({
        source: 'manual',
        manualSelection: ['OtherGroupBook'],
      });
    });

    it('falls back to chat-filename then default keys', () => {
      expect(extractCharacterRecallWorldbookConfig(groupSections, 'mychatfile')).toEqual({
        source: 'manual',
        manualSelection: ['ChatBook'],
      });
      expect(extractCharacterRecallWorldbookConfig(groupSections, 'bob.png')).toEqual({
        source: 'manual',
        manualSelection: ['DefaultBook'],
      });
    });

    it('canonical write key is group:<id> for groups and chat filename when characterless', () => {
      const groupHost = {
        getCharacterId: () => 'char_1',
        getCharacterAvatar: () => 'hero.png',
        getCurrentCharacter: () => ({ name: '林风' }),
        getGroupId: () => 'g1',
        getChatId: () => 'mychatfile',
      };
      const identity = resolveRecallCharacterIdentity(groupHost);
      expect(identity.canonicalKey).toBe('group:g1');
      expect(identity.candidateKeys[0]).toBe('group:g1');
      expect(identity.candidateKeys).toContain('mychatfile');
      expect(identity.candidateKeys).toContain('default');
      expect(identity.candidateKeys[identity.candidateKeys.length - 1]).toBe('__default__');
      expect(resolveCurrentRecallCharacterKey(groupHost)).toBe('group:g1');
      expect(readCharacterRecallWorldbookConfig(groupHost, groupSections)).toEqual({
        source: 'manual',
        manualSelection: ['GroupBook'],
      });

      const characterless = {
        getCharacterId: () => null,
        getCurrentCharacter: () => null,
        getChatId: () => 'mychatfile',
      };
      expect(resolveCurrentRecallCharacterKey(characterless)).toBe('mychatfile');
      expect(readCharacterRecallWorldbookConfig(characterless, groupSections)).toEqual({
        source: 'manual',
        manualSelection: ['ChatBook'],
      });
    });
  });

  describe('PW-17 accurate endpoint errors (no 漏答 blame)', () => {
    it('warning helper reports missing endpoint/model before unscored rows', () => {
      const missingUrl = describeDecisionRecallWarning({
        missingKey: true,
        missingField: '接口地址',
        providerLabel: '自定义',
        unscoredCount: 5,
        fixedCount: 5,
      });
      expect(missingUrl).toContain('还没填');
      expect(missingUrl).toContain('接口地址');
      expect(missingUrl).not.toContain('漏答');
      expect(describeDecisionRecallWarning({
        missingField: '接口地址',
        unscoredCount: 5,
        fixedCount: 5,
      })).toContain('还没填');
      const invalid = describeDecisionRecallWarning({
        missingKey: true,
        missingField: '接口地址',
        endpointError: '请把密钥填写在 Key 栏，不要写进接口地址。',
        providerLabel: '自定义',
        unscoredCount: 5,
        fixedCount: 5,
      });
      expect(invalid).toContain('接口地址无效');
      expect(invalid).not.toContain('漏答');
    });

    it('custom provider with no url/model degrades with 还没填接口地址 warning', async () => {
      const fetchMock = vi.fn<typeof fetch>();
      const service = new RecallDomainService({
        settings: makeSettingsDomain({
          enabled: true,
          engine: 'model',
          mode: 'standalone',
          provider: 'custom',
          maxRecallCount: 2,
          batchSize: 20,
          concurrency: 1,
          judgeRuns: 1,
          maxRetries: 0,
        }),
        fetchFn: fetchMock,
      });
      const res = await service.runRecall({ userInput: 'x', catalog: manyRowsCatalog(10) });
      expect(res.status).toBe('ok');
      expect(res.missingField).toBe('接口地址');
      expect(res.warning).toContain('还没填');
      expect(res.warning).toContain('接口地址');
      expect(res.warning).not.toContain('漏答');
      expect(res.codes).toEqual(['AM0006', 'AM0007', 'AM0008', 'AM0009', 'AM0010']);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('custom provider with url but no model reports 还没填模型名', async () => {
      const service = new RecallDomainService({
        settings: makeSettingsDomain({
          enabled: true,
          engine: 'model',
          mode: 'standalone',
          provider: 'custom',
          customUrl: 'https://example.com/decide',
          customModel: '',
          maxRecallCount: 2,
          batchSize: 20,
          concurrency: 1,
          judgeRuns: 1,
          maxRetries: 0,
        }),
        fetchFn: vi.fn<typeof fetch>(),
      });
      const res = await service.runRecall({ userInput: 'x', catalog: manyRowsCatalog(10) });
      expect(res.missingField).toBe('模型名');
      expect(res.warning).toContain('模型名');
      expect(res.warning).not.toContain('漏答');
    });

    it('custom provider with invalid url reports 接口地址无效', async () => {
      const service = new RecallDomainService({
        settings: makeSettingsDomain({
          enabled: true,
          engine: 'model',
          mode: 'standalone',
          provider: 'custom',
          customUrl: 'https://user:pass@example.com/decide',
          customModel: 'some-model',
          maxRecallCount: 2,
          batchSize: 20,
          concurrency: 1,
          judgeRuns: 1,
          maxRetries: 0,
        }),
        fetchFn: vi.fn<typeof fetch>(),
      });
      const res = await service.runRecall({ userInput: 'x', catalog: manyRowsCatalog(10) });
      expect(res.missingField).toBe('接口地址');
      expect(res.endpointError).toContain('Key 栏');
      expect(res.warning).toContain('接口地址无效');
      expect(res.warning).not.toContain('漏答');
    });
  });

  describe('PW-19 plot-task warning forwarding & graceful empty block', () => {
    const plotTask = {
      id: 't1',
      name: '纪要检索',
      enabled: true,
      extractTags: 'Recall',
      allowEmptyTags: false,
    };

    it('empty-block helper always emits the task-tag block', () => {
      expect(buildEmptyRecallPlotTaskResponse(plotTask)).toBe('<Recall></Recall>');
      expect(buildEmptyRecallPlotTaskResponse({ extractTags: '' })).toBe('<recall></recall>');
    });

    it('forwards missing-key warnings to the reporter and result metadata', async () => {
      const service = new RecallDomainService({
        settings: makeSettingsDomain({ ...MODEL_SECTION, openrouterApiKey: '' }),
        fetchFn: vi.fn<typeof fetch>(),
      });
      const warnings: string[] = [];
      const outcome = await service.runForPlotTask(plotTask, {
        userInput: 'x',
        catalog: manyRowsCatalog(10),
        reportWarning: warning => { warnings.push(warning); },
      });
      expect(outcome.kind).toBe('done');
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('还没填 OpenRouter Key');
      if (outcome.kind === 'done') {
        expect((outcome as Extract<RecallPlotTaskOutcomeEx, { readonly kind: 'done' }>).result.warning).toContain('还没填 OpenRouter Key');
        expect(outcome.rawResponse).toContain('AM0010');
      }
    });

    it('thrown non-abort recall errors return a safe empty block instead of throwing', async () => {
      const throwingTable = {
        getCatalog: () => { throw new Error('catalog exploded'); },
      } as unknown as ITableDomain;
      const service = new RecallDomainService({
        settings: makeSettingsDomain({ enabled: true, engine: 'local', mode: 'plot_replace', replacePlotRecallTasks: true }),
        tableDomain: throwingTable,
      });
      const warnings: string[] = [];
      const outcome = await service.runForPlotTask(plotTask, {
        userInput: 'x',
        reportWarning: warning => { warnings.push(warning); },
      });
      expect(outcome.kind).toBe('done');
      if (outcome.kind === 'done') {
        expect(outcome.rawResponse).toBe('<Recall></Recall>');
        expect(outcome.result.status).toBe('error');
        expect((outcome as Extract<RecallPlotTaskOutcomeEx, { readonly kind: 'done' }>).warning).toContain('出错');
        expect((outcome as Extract<RecallPlotTaskOutcomeEx, { readonly kind: 'done' }>).warning).toContain('catalog exploded');
      }
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('catalog exploded');
    });
  });

  describe('PW-20 totalTimeoutMs covers candidate pool & worldbook loads', () => {
    it('hung candidate-pool provider is bounded by the run deadline', async () => {
      const service = new RecallDomainService({
        settings: makeSettingsDomain(MODEL_SECTION),
        fetchFn: decisionFetchMock().fetchMock,
        candidatePoolProvider: () => new Promise<ReadonlySet<string>>(() => {}),
      });
      const startedAt = Date.now();
      const res = await service.runRecall({
        userInput: 'x',
        catalog: manyRowsCatalog(10),
        totalTimeoutMs: 40,
      });
      expect(Date.now() - startedAt).toBeLessThan(3000);
      expect(res.status).toBe('ok');
      expect(res.timedOut).toBe(true);
      expect(res.warning).toContain('超过时限');
      expect(res.codes).toEqual(['AM0006', 'AM0007', 'AM0008', 'AM0009', 'AM0010']);
    });

    it('hung worldbook load is bounded by the run deadline', async () => {
      const gateway = makeAiGateway(async () => '<recall>AM0001</recall>');
      const hangingWorldbook = {
        collectWorldbookContext: () => new Promise(() => {}),
      } as unknown as IWorldbookDomain;
      const service = new RecallDomainService({
        settings: makeSettingsDomain({ ...MODEL_SECTION, provider: 'default_preset', maxRetries: 0 }),
        worldbookDomain: hangingWorldbook,
        aiGateway: gateway,
      });
      const startedAt = Date.now();
      const res = await service.runRecall({
        userInput: 'x',
        catalog: manyRowsCatalog(10),
        totalTimeoutMs: 50,
      });
      expect(Date.now() - startedAt).toBeLessThan(3000);
      expect(res.status).toBe('ok');
      expect(res.timedOut).toBe(true);
      expect(res.worldbookChars).toBe(0);
      // Fixed rows are always present; a batch voting just before the
      // deadline may legitimately add AM0001 (partial-result preservation).
      expect(res.codes).toContain('AM0010');
      expect(res.codes.slice(-5)).toEqual(['AM0006', 'AM0007', 'AM0008', 'AM0009', 'AM0010']);
    });
  });

  describe('PW-21 empty narrowed crossfire pool skips scoring', () => {
    it('index keeping only fixed rows yields fixed rows with no scoring calls', async () => {
      const { fetchMock, calls } = decisionFetchMock();
      const service = new RecallDomainService({
        settings: makeSettingsDomain(MODEL_SECTION),
        fetchFn: fetchMock,
        candidatePoolProvider: () => new Set(['AM0010']),
      });
      const res = await service.runRecall({ userInput: 'x', catalog: manyRowsCatalog(10) });
      expect(res.status).toBe('ok');
      expect(res.candidateSource).toBe('crossfire_index');
      expect(res.candidateCount).toBe(0);
      expect(res.codes).toEqual(['AM0006', 'AM0007', 'AM0008', 'AM0009', 'AM0010']);
      expect(calls).toHaveLength(0);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('explicit empty crossfire narrowing also skips scoring', async () => {
      const { fetchMock, calls } = decisionFetchMock();
      const service = new RecallDomainService({
        settings: makeSettingsDomain(MODEL_SECTION),
        fetchFn: fetchMock,
      });
      const res = await service.runRecall({
        userInput: 'x',
        catalog: manyRowsCatalog(10),
        candidateRowKeys: new Set<string>(),
        candidateSource: 'crossfire_index',
      });
      expect(res.candidateCount).toBe(0);
      expect(res.codes).toEqual(['AM0006', 'AM0007', 'AM0008', 'AM0009', 'AM0010']);
      expect(calls).toHaveLength(0);
    });
  });

  describe('PW-22 chronicle sheet priority & empty-summary model candidates', () => {
    function multiSheetCatalog(): TableCatalog {
      const outline = createEmptySheet({ uid: 'sheet_outline', name: '总体大纲', orderNo: 0 });
      outline.content = [
        ['row_id', '编码索引', '概要', '纪要'],
        ['o1', 'OUT0001', '大纲事件', '大纲正文'],
      ];
      const summary = createEmptySheet({ uid: 'sheet_zongjie', name: '总结表', orderNo: 1 });
      summary.content = [
        ['row_id', '编码索引', '概要', '纪要'],
        ['s1', 'SUM0001', '总结事件', '总结正文'],
      ];
      const chronicle = createEmptySheet({ uid: 'sheet_chronicle', name: '纪要表', orderNo: 2 });
      chronicle.content = [
        ['row_id', '编码索引', '概要', '纪要'],
        ['c1', 'AM0001', '纪要事件', '纪要正文'],
      ];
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
        sheet_outline: outline,
        sheet_zongjie: summary,
        sheet_chronicle: chronicle,
      };
    }

    it('picks 纪要表 over 总结表/总体大纲 regardless of order', () => {
      const res = readChronicleRowsFromCatalog(multiSheetCatalog());
      expect(res.error).toBeUndefined();
      expect(res.sheetKey).toBe('sheet_chronicle');
      expect(res.rows.map(row => row.indexCode)).toEqual(['AM0001']);
    });

    it('excludes empty-summary rows from model scoring candidates', async () => {
      const { fetchMock, calls } = decisionFetchMock();
      const rows: TableRow[] = [['row_id', '编码索引', '概要', '纪要', '召回标签']];
      for (let i = 1; i <= 10; i += 1) {
        rows.push([
          `r${i}`,
          `AM${String(i).padStart(4, '0')}`,
          i === 2 ? '' : `事件概要 ${i}`,
          `事件正文 ${i}`,
          `标签${i}`,
        ]);
      }
      const service = new RecallDomainService({
        settings: makeSettingsDomain(MODEL_SECTION),
        fetchFn: fetchMock,
      });
      const res = await service.runRecall({ userInput: 'x', catalog: makeCatalog(rows) });
      expect(res.status).toBe('ok');
      expect(res.candidateCount).toBe(4);
      expect(res.codes).not.toContain('AM0002');
      expect(calls).toHaveLength(1);
      const questions = (calls[0]?.body['questions'] ?? {}) as Record<string, unknown>;
      expect(Object.keys(questions)).toHaveLength(4);
    });
  });

  describe('PW-23 unified limits & strict OpenRouter decisions filter', () => {
    it('domain clamps match the UI/master bounds (45/10/50)', () => {
      expect(MAX_MAX_RECALL_COUNT).toBe(45);
      expect(MAX_CONTEXT_AI_FLOORS).toBe(10);
      expect(MAX_RECALL_BATCH_SIZE).toBe(50);
      const high = normalizeRecallSettings({
        maxRecallCount: 999,
        contextAiFloors: 999,
        batchSize: 999,
      });
      expect(high.maxRecallCount).toBe(45);
      expect(high.contextAiFloors).toBe(10);
      expect(high.batchSize).toBe(50);
    });

    it('fetchOpenRouterDecisionModels requires output_modalities decisions and all-zero pricing for free', async () => {
      const client = new DecisionApiClient({
        fetchFn: vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
          data: [
            { id: 'no-modalities', name: 'NoModalities', pricing: { prompt: '0', completion: '0' } },
            { id: 'empty-modalities', name: 'Empty', architecture: { output_modalities: [] }, pricing: { prompt: '0', completion: '0' } },
            { id: 'text-only', name: 'Text', architecture: { output_modalities: ['text'] }, pricing: { prompt: '0', completion: '0' } },
            { id: 'free-decision', name: 'FreeDecision', architecture: { output_modalities: ['decisions'] }, pricing: { prompt: '0', completion: '0' } },
            { id: 'request-fee', name: 'RequestFee', architecture: { output_modalities: ['decisions', 'text'] }, pricing: { prompt: '0', completion: '0', request: '0.001' } },
          ],
        }), { status: 200 })),
      });
      const models = await client.fetchOpenRouterDecisionModels();
      expect(models.map(model => model.id)).toEqual(['free-decision', 'request-fee']);
      expect(models[0]?.free).toBe(true);
      expect(models[1]?.free).toBe(false);
    });
  });
});
