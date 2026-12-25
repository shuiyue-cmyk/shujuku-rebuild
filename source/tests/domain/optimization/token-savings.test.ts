import { describe, expect, it, vi } from 'vitest';
import type { AiCompletionRequest, AiCompletionResult, IAiGateway } from '@domain/contracts';
import {
  ChronicleCompressor,
  DEFAULT_TOKEN_SAVINGS_CONCURRENCY,
  createDefaultTokenSavingsSettings,
  normalizeTokenSavingsSettings,
  parseAuditVerdict,
  preservesCompressionAnchors,
} from '@domain/optimization/token-savings';

function createMockAiGateway(
  completeImpl: (request: AiCompletionRequest) => Promise<AiCompletionResult>,
): IAiGateway {
  return {
    complete: vi.fn(completeImpl),
    testConnection: vi.fn(async () => ({ ok: true, latencyMs: 1, model: 'test-model' })),
    fetchOpencodeGoUsage: vi.fn(async () => null),
    getCallLogs: vi.fn(() => []),
    clearCallLogs: vi.fn(),
    dispose: vi.fn(),
  };
}

function makeCompletionResult(content: string): AiCompletionResult {
  return {
    content,
    model: 'savings-model',
    protocol: 'openai',
    durationMs: 10,
    logId: 'log-ts',
  };
}

describe('token savings settings & audit parser', () => {
  it('normalizes fields and clamps concurrency >= 1', () => {
    const defaults = createDefaultTokenSavingsSettings();
    expect(defaults).toEqual({
      enabled: false,
      autoChronicle: false,
      concurrency: DEFAULT_TOKEN_SAVINGS_CONCURRENCY,
      compressionPreset: '',
      auditPreset: '',
    });

    expect(normalizeTokenSavingsSettings({ concurrency: 0 }).concurrency).toBe(1);
    expect(normalizeTokenSavingsSettings({ concurrency: -8 }).concurrency).toBe(1);
  });

  it('parses BabelTele { equivalent } JSON and fallback audit verdicts conservatively', () => {
    expect(parseAuditVerdict('{"equivalent": true}')).toBe(true);
    expect(parseAuditVerdict('{"equivalent": false}')).toBe(false);
    expect(parseAuditVerdict('{"equivalent": true, "extra": 1}')).toBe(false);
    expect(parseAuditVerdict('{"passed": true}')).toBe(true);
    expect(parseAuditVerdict('PASS: all facts preserved')).toBe(true);
    expect(parseAuditVerdict('FAIL - missing date')).toBe(false);
    expect(parseAuditVerdict('unclear output')).toBe(false);
  });

  it('verifies anchor preservation (tags, numbers, identifiers)', () => {
    expect(preservesCompressionAnchors('HP=100 <tag>ok</tag> user_id', 'HP 100 <tag>ok</tag> user_id')).toBe(true);
    expect(preservesCompressionAnchors('HP=100', 'HP=90')).toBe(false);
    expect(preservesCompressionAnchors('<tag>ok</tag>', 'ok')).toBe(false);
  });
});

describe('ChronicleCompressor', () => {
  it('returns disabled or ok for empty input without calling AI', async () => {
    const aiGateway = createMockAiGateway(async () => makeCompletionResult('short'));
    const compressor = new ChronicleCompressor({ aiGateway });

    const disabled = await compressor.compressEntries(
      [{ rowId: 'r1', text: 'Some long chronicle entry' }],
      createDefaultTokenSavingsSettings(),
    );
    expect(disabled.status).toBe('disabled');
    expect(aiGateway.complete).not.toHaveBeenCalled();

    const empty = await compressor.compressEntries([], {
      ...createDefaultTokenSavingsSettings(),
      enabled: true,
    });
    expect(empty.status).toBe('ok');
  });

  it('runs audit using active preset even when auditPreset is empty ("follow current API") with expectJson: true', async () => {
    const seenRequests: AiCompletionRequest[] = [];
    const aiGateway = createMockAiGateway(async (request) => {
      seenRequests.push(request);
      expect(request.expectJson).toBe(true);
      if (request.messages[0]?.content.includes('独立的文本保真复核员')) {
        expect(request.presetId).toBeUndefined(); // follows current active preset!
        return makeCompletionResult('{"equivalent": true}');
      }
      const payload = JSON.parse(request.messages[1]?.content ?? '{}') as { original: string };
      return makeCompletionResult(JSON.stringify({ text: payload.original.slice(0, 10) }));
    });

    const compressor = new ChronicleCompressor({ aiGateway });
    const result = await compressor.compressEntries(
      [
        { rowId: 'r1', text: '1234567890abcdefghij' }, // 20 -> 10 (saved 10)
        { rowId: 'r2', text: '1234567890abcdefghijklmno' }, // 25 -> 10 (saved 15)
      ],
      {
        enabled: true,
        autoChronicle: true,
        concurrency: 2,
        compressionPreset: 'compress-fast',
        auditPreset: '', // empty MUST still audit!
      },
    );

    expect(result.status).toBe('ok');
    expect(result.auditedCount).toBe(2);
    expect(result.outputs.every(o => o.auditPassed)).toBe(true);
    expect(seenRequests.some(r => r.messages[0]?.content.includes('独立的文本保真复核员'))).toBe(true);
  });

  it('retries conservatively on round 2 when round 1 fails semantic audit', async () => {
    let compRound = 0;
    const aiGateway = createMockAiGateway(async (request) => {
      if (request.messages[0]?.content.includes('独立的文本保真复核员')) {
        const body = JSON.parse(request.messages[1]?.content ?? '{}') as { candidate: string };
        return makeCompletionResult(
          body.candidate.includes('保守压缩') ? '{"equivalent": true}' : '{"equivalent": false}',
        );
      }
      compRound += 1;
      if (compRound === 1) {
        return makeCompletionResult(JSON.stringify({ text: '激进压缩结果' }));
      }
      expect(request.messages[0]?.content).toContain('上一轮未通过');
      return makeCompletionResult(JSON.stringify({ text: '保守压缩结果' }));
    });

    const compressor = new ChronicleCompressor({ aiGateway });
    const result = await compressor.compressEntries(
      [{ rowId: 'r1', text: '这是一条非常非常长且包含冗余描述的剧情纪要内容原文。' }],
      {
        enabled: true,
        autoChronicle: false,
        concurrency: 1,
        compressionPreset: 'compress-p',
        auditPreset: 'audit-p',
      },
    );

    expect(result.status).toBe('ok');
    expect(compRound).toBe(2);
    expect(result.outputs[0]).toEqual({
      rowId: 'r1',
      compressedText: '保守压缩结果',
      auditPassed: true,
    });
  });

  it('aborts in-flight compression cleanly when stopAutoCompression() is called', async () => {
    let signalAborted = false;
    let startedResolve: (() => void) | null = null;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });

    const aiGateway = createMockAiGateway(
      (request) =>
        new Promise<AiCompletionResult>((_resolve, reject) => {
          startedResolve?.();
          request.signal?.addEventListener('abort', () => {
            signalAborted = true;
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );

    const compressor = new ChronicleCompressor({ aiGateway });
    const runPromise = compressor.compressEntries(
      [{ rowId: 'r1', text: 'long chronicle entry' }],
      {
        enabled: true,
        autoChronicle: true,
        concurrency: 1,
        compressionPreset: 'p1',
        auditPreset: '',
      },
    );

    await started;
    expect(compressor.isRunning).toBe(true);
    compressor.stopAutoCompression();

    const result = await runPromise;
    expect(result.status).toBe('aborted');
    expect(result.compressedCount).toBe(0);
    expect(signalAborted).toBe(true);
    expect(compressor.isRunning).toBe(false);
  });
});
