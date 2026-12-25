import { describe, expect, it, vi } from 'vitest';
import type { AiCompletionRequest, AiCompletionResult, IAiGateway } from '@domain/contracts';
import {
  ChronicleCompressor,
  DEFAULT_TOKEN_SAVINGS_CONCURRENCY,
  createDefaultTokenSavingsSettings,
  normalizeTokenSavingsSettings,
  parseAuditVerdict,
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
    expect(
      normalizeTokenSavingsSettings({
        enabled: true,
        autoChronicle: true,
        concurrency: 4,
        compressionPreset: '  compress-p  ',
        auditPreset: '  audit-p  ',
      }),
    ).toEqual({
      enabled: true,
      autoChronicle: true,
      concurrency: 4,
      compressionPreset: 'compress-p',
      auditPreset: 'audit-p',
    });
  });

  it('parses JSON and token audit verdicts conservatively', () => {
    expect(parseAuditVerdict('{"passed": true}')).toBe(true);
    expect(parseAuditVerdict('{"pass": false}')).toBe(false);
    expect(parseAuditVerdict('```json\n{"ok": true}\n```')).toBe(true);
    expect(parseAuditVerdict('PASS: all facts preserved')).toBe(true);
    expect(parseAuditVerdict('FAIL - missing date')).toBe(false);
    expect(parseAuditVerdict('unclear output')).toBe(false);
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
    expect(empty).toEqual({
      status: 'ok',
      compressedCount: 0,
      auditedCount: 0,
      savedChars: 0,
      outputs: [],
    });
  });

  it('compresses entries concurrently and computes exact savedChars without audit pass', async () => {
    let inFlight = 0;
    let peakInFlight = 0;

    const aiGateway = createMockAiGateway(async (request) => {
      expect(request.namespace).toBe('token-savings');
      expect(request.role).toBe('optimization');
      expect(request.presetId).toBe('compress-fast');

      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight -= 1;

      const text = request.messages[1]?.content ?? '';
      return makeCompletionResult(text.slice(0, 10));
    });

    const compressor = new ChronicleCompressor({ aiGateway });
    const entries = [
      { rowId: 'r1', text: '1234567890abcdefghij' }, // 20 -> 10 (saved 10)
      { rowId: 'r2', text: '1234567890abcdefghijklmno' }, // 25 -> 10 (saved 15)
      { rowId: 'r3', text: '1234567890abcde' }, // 15 -> 10 (saved 5)
    ];

    const result = await compressor.compressEntries(entries, {
      enabled: true,
      autoChronicle: true,
      concurrency: 2,
      compressionPreset: 'compress-fast',
      auditPreset: '',
    });

    expect(result.status).toBe('ok');
    expect(peakInFlight).toBe(2);
    expect(result.compressedCount).toBe(3);
    expect(result.auditedCount).toBe(0);
    expect(result.savedChars).toBe(30);
    expect(result.outputs.every((o) => o.auditPassed)).toBe(true);
    expect(result.outputs.map((o) => o.rowId)).toEqual(['r1', 'r2', 'r3']);
  });

  it('runs optional secondary audit pass and reports pass/fail verdicts', async () => {
    const aiGateway = createMockAiGateway(async (request) => {
      if (request.presetId === 'compress-p') {
        const text = request.messages[1]?.content ?? '';
        return makeCompletionResult(text.includes('keep') ? 'short keep' : 'lost facts');
      }
      if (request.presetId === 'audit-p') {
        const userText = request.messages[1]?.content ?? '';
        return makeCompletionResult(
          userText.includes('short keep')
            ? '{"passed": true, "reason": "ok"}'
            : '{"passed": false, "reason": "facts missing"}',
        );
      }
      throw new Error(`Unexpected presetId: ${String(request.presetId)}`);
    });

    const compressor = new ChronicleCompressor({ aiGateway });
    const entries = [
      { rowId: 'r1', text: 'very long entry with keep fact inside here' }, // 42 -> 10 (saved 32)
      { rowId: 'r2', text: 'another long entry without keyword' }, // 34 -> 10 (saved 24)
    ];

    const result = await compressor.compressEntries(entries, {
      enabled: true,
      autoChronicle: false,
      concurrency: 2,
      compressionPreset: 'compress-p',
      auditPreset: 'audit-p',
    });

    expect(result.status).toBe('ok');
    expect(result.compressedCount).toBe(2);
    expect(result.auditedCount).toBe(2);
    expect(result.savedChars).toBe(56);
    expect(result.outputs).toEqual([
      { rowId: 'r1', compressedText: 'short keep', auditPassed: true },
      { rowId: 'r2', compressedText: 'lost facts', auditPassed: false },
    ]);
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
