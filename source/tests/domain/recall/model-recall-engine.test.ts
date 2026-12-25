import { describe, expect, it, vi } from 'vitest';
import type { AiCompletionRequest, AiCompletionResult, IAiGateway } from '@domain/contracts';
import type { ChronicleRecallRow } from '@domain/m4-contracts';
import {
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

  describe('runModelChronicleRecall', () => {
    it('batches rows and respects bounded concurrency', async () => {
      const rows = makeRows(8);
      const settings = normalizeRecallSettings({
        enabled: true,
        engine: 'model',
        localFixedCount: 2, // AM0007, AM0008 pinned
        batchSize: 2, // 3 batches: [1,2], [3,4], [5,6]
        concurrency: 2,
        judgeRuns: 1,
        maxRetries: 0,
        maxRecallCount: 10,
        presetId: 'recall-preset-1',
      });

      let active = 0;
      let peak = 0;
      const gateway = makeAiGateway(async req => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise(resolve => setTimeout(resolve, 10));
        active -= 1;

        expect(req.namespace).toBe('decision-recall');
        expect(req.role).toBe('recall');
        expect(req.presetId).toBe('recall-preset-1');

        const userText = req.messages[1]?.content ?? '';
        if (userText.includes('AM0001')) return '<recall>AM0001</recall>';
        if (userText.includes('AM0003')) return '<recall>AM0004</recall>';
        return '<recall></recall>';
      });

      const res = await runModelChronicleRecall({
        userInput: '继续调查',
        recentMessages: ['上一轮剧情'],
        rows,
        settings,
        aiGateway: gateway,
      });

      expect(res.error).toBeUndefined();
      expect(peak).toBeLessThanOrEqual(2);
      expect(peak).toBe(2);
      expect(gateway.complete).toHaveBeenCalledTimes(3);
      expect(res.hits.map(h => h.row.indexCode)).toEqual(['AM0001', 'AM0004', 'AM0007', 'AM0008']);
      expect(res.hits.filter(h => h.pinned).map(h => h.row.indexCode)).toEqual(['AM0007', 'AM0008']);
    });

    it('aggregates multi-run votes and selects top maxRecallCount rows', async () => {
      const rows = makeRows(4);
      const settings = normalizeRecallSettings({
        enabled: true,
        engine: 'model',
        localFixedCount: 0,
        batchSize: 10,
        concurrency: 1,
        judgeRuns: 3,
        maxRetries: 0,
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
      expect(res.hits.map(h => h.row.indexCode)).toEqual(['AM0001', 'AM0002']);

      const hit1 = res.hits.find(h => h.row.indexCode === 'AM0001')!;
      const hit2 = res.hits.find(h => h.row.indexCode === 'AM0002')!;
      expect(hit1.score).toBeCloseTo(1, 5);
      expect(hit1.reasons).toEqual(['模型投票 3/3']);
      expect(hit2.score).toBeCloseTo(2 / 3, 5);
      expect(hit2.reasons).toEqual(['模型投票 2/3']);
    });

    it('retries failing batches up to maxRetries and succeeds on recovery', async () => {
      const rows = makeRows(2);
      const settings = normalizeRecallSettings({
        enabled: true,
        engine: 'model',
        localFixedCount: 0,
        batchSize: 10,
        concurrency: 1,
        judgeRuns: 1,
        maxRetries: 2,
      });

      let attempts = 0;
      const gateway = makeAiGateway(async () => {
        attempts += 1;
        if (attempts < 2) {
          throw new Error('temporary 429');
        }
        return '["AM0002"]';
      });

      const res = await runModelChronicleRecall({
        userInput: '重试测试',
        rows,
        settings,
        aiGateway: gateway,
      });

      expect(attempts).toBe(2);
      expect(res.error).toBeUndefined();
      expect(res.hits.map(h => h.row.indexCode)).toEqual(['AM0002']);
    });

    it('returns pinned rows with error when all batch attempts fail', async () => {
      const rows = makeRows(4);
      const settings = normalizeRecallSettings({
        enabled: true,
        engine: 'model',
        localFixedCount: 2,
        batchSize: 10,
        concurrency: 1,
        judgeRuns: 1,
        maxRetries: 1,
      });

      const gateway = makeAiGateway(async () => {
        throw new Error('gateway down');
      });

      const res = await runModelChronicleRecall({
        userInput: '失败测试',
        rows,
        settings,
        aiGateway: gateway,
      });

      expect(gateway.complete).toHaveBeenCalledTimes(2); // 1 initial + 1 retry
      expect(res.error).toContain('gateway down');
      expect(res.hits.map(h => h.row.indexCode)).toEqual(['AM0003', 'AM0004']);
      expect(res.hits.every(h => h.pinned)).toBe(true);
    });

    it('aborts cleanly when AbortSignal fires', async () => {
      const rows = makeRows(6);
      const settings = normalizeRecallSettings({
        enabled: true,
        engine: 'model',
        localFixedCount: 0,
        batchSize: 2,
        concurrency: 1,
        judgeRuns: 1,
        maxRetries: 2,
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
