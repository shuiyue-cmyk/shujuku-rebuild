import { describe, expect, it, vi } from 'vitest';
import type { AiCompletionRequest, AiCompletionResult, IAiGateway } from '@domain/contracts';
import {
  ChronicleCompressor,
  DEFAULT_TOKEN_SAVINGS_CONCURRENCY,
  createDefaultTokenSavingsSettings,
  findChronicleCompressionColumnIndex,
  getWorldbookCompressionBlock,
  isStrictAuditPassed,
  normalizeTokenSavingsSettings,
  parseAuditVerdict,
  parseCompressionResponseText,
  previewTokenSavingsItem,
  preservesCompressionAnchors,
  selectChangedChronicleEntries,
  selectVerifiedCompressionOutputs,
  validateCompressedCandidate,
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
    expect(result.processedCount).toBe(2);
    expect(result.compressedChangedCount).toBe(2);
    expect(result.auditPassedCount).toBe(2);
    expect(result.compressedCount).toBe(2);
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

describe('strict {text} unwrapping & guards (W2-E P0-2/P0-G2)', () => {
  it('unwraps only a JSON {text} string; plain/malformed/empty/missing-text all fail', () => {
    expect(parseCompressionResponseText('{"text":"short version"}')).toBe('short version');
    expect(parseCompressionResponseText('```json\n{"text":" fenced "}\n```')).toBe(' fenced');
    expect(parseCompressionResponseText('plain compressed text')).toBeNull();
    expect(parseCompressionResponseText('{"wrong":"field"}')).toBeNull();
    expect(parseCompressionResponseText('{"text":123}')).toBeNull();
    expect(parseCompressionResponseText('{"text":"   "}')).toBeNull();
    expect(parseCompressionResponseText('{"text":')).toBeNull();
  });

  it('validateCompressedCandidate enforces non-empty + shorter + anchors + worldbook block', () => {
    expect(validateCompressedCandidate('a long original text here', 'short')).toEqual({ ok: true });
    expect(validateCompressedCandidate('short', 'short')).toEqual({ ok: false, reason: 'not_shorter' });
    expect(validateCompressedCandidate('HP=100 long text', 'HP=90')).toEqual({ ok: false, reason: 'anchors' });
    expect(
      validateCompressedCandidate('some long worldbook entry text', 'has {{template}} short', 'worldbook'),
    ).toEqual({ ok: false, reason: 'blocked' });
    expect(getWorldbookCompressionBlock('[initvar] 状态', 'anything')).toBeDefined();
    expect(getWorldbookCompressionBlock('normal', 'plain prose')).toBeUndefined();
  });

  it('strict audit accepts only single-key {equivalent:true}', () => {
    expect(isStrictAuditPassed('{"equivalent":true}')).toBe(true);
    expect(isStrictAuditPassed('{"equivalent":true,"x":1}')).toBe(false);
    expect(isStrictAuditPassed('PASS')).toBe(false);
    expect(parseAuditVerdict('PASS')).toBe(true); // legacy loose parser unchanged
  });

  it('compressor rejects a non-JSON compression reply and keeps the original (never the raw shell)', async () => {
    const aiGateway = createMockAiGateway(async (request) => {
      expect(request.expectJson).toBe(true);
      return makeCompletionResult('这根本不是 JSON 的压缩文本');
    });
    const compressor = new ChronicleCompressor({ aiGateway });
    const original = '这是一条比较长的纪要原文需要压缩处理一下。';
    const result = await compressor.compressEntries([{ rowId: 'r1', text: original }], {
      enabled: true,
      autoChronicle: false,
      concurrency: 1,
      compressionPreset: 'p1',
      auditPreset: 'p2',
    });
    expect(result.status).toBe('ok');
    expect(result.outputs[0]?.compressedText).toBe(original);
    expect(result.outputs[0]?.auditPassed).toBe(false);
    expect(result.compressedCount).toBe(0);
    expect(result.auditPassedCount).toBe(0);
    // Two conservative rounds, audit never reached.
    expect(aiGateway.complete).toHaveBeenCalledTimes(2);
  });

  it('canonicalizes preset NAME refs via the resolver hook (id-or-name)', async () => {
    const seenPresetIds: Array<string | undefined> = [];
    const aiGateway = createMockAiGateway(async (request) => {
      seenPresetIds.push(request.presetId);
      if (request.messages[0]?.content.includes('独立的文本保真复核员')) {
        return makeCompletionResult('{"equivalent": true}');
      }
      return makeCompletionResult(JSON.stringify({ text: 'Brief.' }));
    });
    const compressor = new ChronicleCompressor({
      aiGateway,
      resolvePresetId: ref => (ref === 'My Preset Name' ? 'preset_my' : ref),
    });
    await compressor.compressEntries([{ rowId: 'r1', text: 'Long chronicle entry text here.' }], {
      enabled: true,
      autoChronicle: false,
      concurrency: 1,
      compressionPreset: 'My Preset Name',
      auditPreset: 'My Preset Name',
    });
    expect(seenPresetIds.length).toBeGreaterThan(0);
    expect(seenPresetIds.every(id => id === 'preset_my')).toBe(true);
  });
});

describe('preview helpers (Wave 3 manual batch path)', () => {
  it('returns the unwrapped clean candidate text (never the JSON shell)', async () => {
    const aiGateway = createMockAiGateway(async (request) => {
      if (request.messages[0]?.content.includes('独立的文本保真复核员')) {
        const body = JSON.parse(request.messages[1]?.content ?? '{}') as { original: string; candidate: string };
        expect(body.original).toContain('long');
        expect(body.candidate).toBe('Brief.');
        return makeCompletionResult('{"equivalent":true}');
      }
      const body = JSON.parse(request.messages[1]?.content ?? '{}') as { original: string };
      expect(body.original).toContain('long');
      return makeCompletionResult(JSON.stringify({ text: 'Brief.' }));
    });
    const preview = await previewTokenSavingsItem({
      item: { id: 'r1', label: 'row 1', original: 'a very long chronicle entry that needs compression' },
      source: 'chronicle',
      aiGateway,
      compressionPreset: 'comp',
      auditPreset: 'audit',
    });
    expect(preview.skipped).toBeUndefined();
    expect(preview.candidate?.text).toBe('Brief.');
    expect(preview.candidate?.before).toBeGreaterThan(preview.candidate?.after ?? 0);
  });

  it('skips (never candidates) a malformed compression reply', async () => {
    const aiGateway = createMockAiGateway(async () => makeCompletionResult('{"text":"unclosed'));
    const preview = await previewTokenSavingsItem({
      item: { id: 'r1', original: 'a very long chronicle entry that needs compression' },
      source: 'chronicle',
      aiGateway,
    });
    expect(preview.candidate).toBeUndefined();
    expect(preview.skipped).toBeTruthy();
  });

  it('skips blocked items without calling the AI', async () => {
    const aiGateway = createMockAiGateway(async () => makeCompletionResult('{"text":"x"}'));
    const preview = await previewTokenSavingsItem({
      item: { id: 'r1', original: 'protected content', blocked: '含脚本，已保护' },
      source: 'worldbook',
      aiGateway,
    });
    expect(preview.skipped).toBe('含脚本，已保护');
    expect(aiGateway.complete).not.toHaveBeenCalled();
  });
});

describe('incremental selection & write-back guards (P1-2/P1-3/P1-4)', () => {
  it('selectChangedChronicleEntries returns only new/changed non-empty rows', () => {
    const before = [
      { rowId: 'r1', text: 'unchanged' },
      { rowId: 'r2', text: 'old text' },
      { rowId: 'r3', text: 'removed row' },
    ];
    const after = [
      { rowId: 'r1', text: 'unchanged' },
      { rowId: 'r2', text: 'new text' },
      { rowId: 'r4', text: 'brand new' },
      { rowId: 'r5', text: '   ' },
    ];
    expect(selectChangedChronicleEntries(before, after)).toEqual([
      { rowId: 'r2', text: 'new text' },
      { rowId: 'r4', text: 'brand new' },
    ]);
  });

  it('selectVerifiedCompressionOutputs drops stale outputs whose original changed underneath', () => {
    const verified = selectVerifiedCompressionOutputs({
      entries: [
        { rowId: 'r1', text: 'original one long text' },
        { rowId: 'r2', text: 'original two long text' },
      ],
      outputs: [
        { rowId: 'r1', compressedText: 'short one', auditPassed: true },
        { rowId: 'r2', compressedText: 'short two', auditPassed: true },
        { rowId: 'r3', compressedText: 'short three', auditPassed: false },
      ],
      currentTextByRowId: { r1: 'original one long text', r2: 'EDITED concurrently' },
    });
    expect(verified).toEqual([{ rowId: 'r1', compressedText: 'short one', auditPassed: true }]);
  });

  it('findChronicleCompressionColumnIndex requires a unique alias and excludes 总体大纲', () => {
    expect(findChronicleCompressionColumnIndex(['编码', '纪要正文', '时间'], '纪要表')).toBe(1);
    expect(findChronicleCompressionColumnIndex(['编码', '纪要正文'], '总体大纲')).toBe(-1);
    expect(findChronicleCompressionColumnIndex(['编码', '纪要', '纪要'], '纪要表')).toBe(-1);
    expect(findChronicleCompressionColumnIndex(['编码', '其他列'], '纪要表')).toBe(-1);
    expect(findChronicleCompressionColumnIndex(['纪要'], '纪要表')).toBe(-1);
  });
});
