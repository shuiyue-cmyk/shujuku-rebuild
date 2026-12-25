import { describe, expect, it, vi } from 'vitest';
import type { AiCompletionRequest, AiCompletionResult, IAiGateway } from '@domain/contracts';
import type { ChronicleRecallRow } from '@domain/m4-contracts';
import {
  DecisionApiClient,
  OPENROUTER_DECISION_URL,
  normalizeRecallSettings,
  parseRecalledIndexCodes,
  runModelChronicleRecall,
} from '@domain/recall';

function makeRows(count: number): ChronicleRecallRow[] {
  const rows: ChronicleRecallRow[] = [];
  for (let i = 1; i <= count; i += 1) {
    const code = `AM${String(i).padStart(4, '0')}`;
    rows.push({
      rowIndex: i - 1,
      rowId: `r${i}`,
      indexCode: code,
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

function makeAiGateway(
  handler: (request: AiCompletionRequest) => Promise<string>,
): IAiGateway {
  let seq = 0;
  return {
    complete: vi.fn(async (request: AiCompletionRequest): Promise<AiCompletionResult> => {
      seq += 1;
      const content = await handler(request);
      return {
        content,
        model: 'test-model',
        protocol: 'openai',
        durationMs: 1,
        logId: `log-${seq}`,
      };
    }),
    testConnection: vi.fn(),
    fetchOpencodeGoUsage: vi.fn(),
    getCallLogs: () => [],
    clearCallLogs: () => {},
    dispose: () => {},
  };
}

describe('model-recall-engine', () => {
  describe('parseRecalledIndexCodes', () => {
    const known = makeRows(5);

    it('extracts codes from <recall> tags, JSON arrays, and explicit mentions', () => {
      expect(parseRecalledIndexCodes('<recall>am0001, AM0004, FAKE9999</recall>', known)).toEqual([
        'AM0001',
        'AM0004',
      ]);
      expect(parseRecalledIndexCodes('<recall></recall>', known)).toEqual([]);
      expect(parseRecalledIndexCodes('["AM0002", "am0005", "NOPE"]', known)).toEqual([
        'AM0002',
        'AM0005',
      ]);
      expect(parseRecalledIndexCodes('```json\n["AM0003"]\n```', known)).toEqual(['AM0003']);
      expect(parseRecalledIndexCodes('Relevant memories are AM0002 and AM0004.', known)).toEqual([
        'AM0002',
        'AM0004',
      ]);
    });
  });

  describe('DecisionApiClient recall path', () => {
    it('POSTs raw decision URL (never /chat/completions), pins latest 5 independent of localFixedCount, and computes 1-5 weighted average', async () => {
      const rows = makeRows(10); // pool: AM0001..AM0005, fixed: AM0006..AM0010
      const capturedCalls: Array<{ url: string; init: RequestInit; body: Record<string, unknown> }> = [];

      const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        capturedCalls.push({ url, init: init ?? {}, body });
        return new Response(
          JSON.stringify({
            answers: {
              r1: { choice: '强相关', probabilities: { 无关: 0, 弱相关: 0, 一般相关: 0, 较相关: 0.2, 强相关: 0.8 } }, // 4.8
              r2: { choice: '无关', probabilities: { 无关: 1, 弱相关: 0, 一般相关: 0, 较相关: 0, 强相关: 0 } }, // 1.0
              r3: { choice: '一般相关', probabilities: { 无关: 0, 弱相关: 0.5, 一般相关: 0.5, 较相关: 0, 强相关: 0 } }, // 2.5
              r4: { choice: '较相关', probabilities: { 无关: 0, 弱相关: 0, 一般相关: 0, 较相关: 1, 强相关: 0 } }, // 4.0
              r5: { choice: '弱相关', probabilities: { 无关: 0, 弱相关: 1, 一般相关: 0, 较相关: 0, 强相关: 0 } }, // 2.0
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      });

      const settings = normalizeRecallSettings({
        enabled: true,
        engine: 'model',
        provider: 'openrouter',
        openrouterApiKey: 'sk-or-test-key',
        openrouterModel: '~typesafe/jev-latest',
        localFixedCount: 0, // must NOT affect model recall fixed 5!
        maxRecallCount: 2,
        batchSize: 20,
        concurrency: 2,
      });

      const res = await runModelChronicleRecall({
        userInput: '继续调查码头',
        recentMessages: ['<thinking>秘密思考</thinking>AI正文'],
        worldbookText: '港口背景',
        rows,
        settings,
        decisionClient: new DecisionApiClient({ fetchFn: fetchMock }),
      });

      expect(res.error).toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(capturedCalls[0]?.url).toBe(OPENROUTER_DECISION_URL);
      expect(capturedCalls[0]?.url).not.toContain('/chat/completions');
      expect(capturedCalls[0]?.init.credentials).toBe('omit');
      expect(capturedCalls[0]?.init.redirect).toBe('error');

      const state = String(capturedCalls[0]?.body['state'] ?? '');
      expect(state).toContain('港口背景');
      expect(state).toContain('AI正文');
      expect(state).not.toContain('秘密思考');

      // Selected top 2 (AM0001: 4.8, AM0004: 4.0) + latest 5 fixed (AM0006..AM0010)
      expect(res.hits.map(h => h.row.indexCode)).toEqual([
        'AM0001',
        'AM0004',
        'AM0006',
        'AM0007',
        'AM0008',
        'AM0009',
        'AM0010',
      ]);
      expect(res.hits.filter(h => h.pinned).map(h => h.row.indexCode)).toEqual([
        'AM0006',
        'AM0007',
        'AM0008',
        'AM0009',
        'AM0010',
      ]);
      expect(res.hits.find(h => h.row.indexCode === 'AM0001')?.score).toBeCloseTo(4.8, 5);
    });

    it('short-circuits scoring when candidate pool <= maxRecallCount', async () => {
      const rows = makeRows(7); // pool=2, fixed=5
      const fetchMock = vi.fn<typeof fetch>();
      const settings = normalizeRecallSettings({
        enabled: true,
        engine: 'model',
        provider: 'siliconflow',
        siliconflowApiKey: 'sk-sf-123',
        maxRecallCount: 5,
      });

      const res = await runModelChronicleRecall({
        userInput: '测试短路',
        rows,
        settings,
        fetchFn: fetchMock,
      });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(res.hits).toHaveLength(7);
      expect(res.error).toBeUndefined();
    });

    it('stops early on fatal HTTP status (401/403/404) and gracefully returns latest 5 fixed rows', async () => {
      const rows = makeRows(12); // pool=7, fixed=5
      const fetchMock = vi.fn<typeof fetch>(async () =>
        new Response(JSON.stringify({ error: { message: 'Invalid key sk-or-secret123' } }), { status: 401 }),
      );
      const settings = normalizeRecallSettings({
        enabled: true,
        engine: 'model',
        provider: 'openrouter',
        openrouterApiKey: 'sk-or-secret123',
        maxRecallCount: 2,
        batchSize: 2, // 4 batches, must early stop after fatal 401
        concurrency: 1,
        maxRetries: 3,
      });

      const res = await runModelChronicleRecall({
        userInput: '测试401早停',
        rows,
        settings,
        fetchFn: fetchMock,
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(res.error).toContain('401');
      expect(res.error).not.toContain('sk-or-secret123');
      expect(res.hits.map(h => h.row.indexCode)).toEqual([
        'AM0008',
        'AM0009',
        'AM0010',
        'AM0011',
        'AM0012',
      ]);
    });

    it('gracefully returns latest 5 fixed rows when API key is missing', async () => {
      const rows = makeRows(10);
      const settings = normalizeRecallSettings({
        enabled: true,
        engine: 'model',
        provider: 'openrouter',
        maxRecallCount: 2,
      });

      const res = await runModelChronicleRecall({
        userInput: '无Key降级',
        rows,
        settings,
      });

      expect(res.error).toContain('API Key');
      expect(res.hits.map(h => h.row.indexCode)).toEqual([
        'AM0006',
        'AM0007',
        'AM0008',
        'AM0009',
        'AM0010',
      ]);
    });

    it('narrows candidate pool using candidateRowKeys before scoring', async () => {
      const rows = makeRows(10); // pool=5, fixed=5
      const fetchMock = vi.fn<typeof fetch>();
      const settings = normalizeRecallSettings({
        enabled: true,
        engine: 'model',
        provider: 'openrouter',
        openrouterApiKey: 'sk-or-test',
        maxRecallCount: 2,
      });

      const res = await runModelChronicleRecall({
        userInput: '交火缩池',
        rows,
        candidateRowKeys: new Set(['r1', 'r3']), // narrowed to 2 <= maxRecallCount (2) -> short-circuit
        settings,
        fetchFn: fetchMock,
      });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(res.hits.map(h => h.row.indexCode)).toEqual([
        'AM0001',
        'AM0003',
        'AM0006',
        'AM0007',
        'AM0008',
        'AM0009',
        'AM0010',
      ]);
    });
  });

  describe('default_preset chat-gateway fallback', () => {
    it('supports multi-run voting and retry via IAiGateway when provider is default_preset', async () => {
      const rows = makeRows(9); // pool=4 (AM0001..AM0004), fixed=5 (AM0005..AM0009)
      const settings = normalizeRecallSettings({
        enabled: true,
        engine: 'model',
        provider: 'default_preset',
        batchSize: 10,
        concurrency: 1,
        judgeRuns: 3,
        maxRetries: 1,
        maxRecallCount: 2,
      });

      let call = 0;
      const responses = [
        '<recall>AM0001, AM0002</recall>',
        '<recall>AM0001, AM0003</recall>',
        '<recall>AM0001, AM0002</recall>',
      ];
      const gateway = makeAiGateway(async () => {
        const text = responses[call] ?? '<recall></recall>';
        call += 1;
        return text;
      });

      const res = await runModelChronicleRecall({
        userInput: '谁最相关',
        rows,
        settings,
        aiGateway: gateway,
      });

      expect(res.error).toBeUndefined();
      expect(gateway.complete).toHaveBeenCalledTimes(3);
      expect(res.hits.filter(h => !h.pinned).map(h => h.row.indexCode)).toEqual(['AM0001', 'AM0002']);
      expect(res.hits.filter(h => h.pinned)).toHaveLength(5);
    });

    it('aborts cleanly when AbortSignal fires', async () => {
      const rows = makeRows(10);
      const settings = normalizeRecallSettings({
        enabled: true,
        engine: 'model',
        provider: 'default_preset',
        batchSize: 2,
        concurrency: 1,
        maxRecallCount: 2,
      });

      const controller = new AbortController();
      const gateway = makeAiGateway(async () => {
        controller.abort();
        const err = new Error('aborted by user');
        err.name = 'AbortError';
        throw err;
      });

      await expect(
        runModelChronicleRecall({
          userInput: '中止测试',
          rows,
          settings,
          aiGateway: gateway,
          signal: controller.signal,
        }),
      ).rejects.toThrow(/abort/i);
    });
  });
});
