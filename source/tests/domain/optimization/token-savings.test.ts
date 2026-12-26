import { describe, expect, it, vi } from 'vitest';
import type { AiCompletionRequest, AiCompletionResult, IAiGateway } from '@domain/contracts';
import {
  CHRONICLE_LOCKED_BLOCKED_REASON,
  ChronicleCompressor,
  type ChronicleCompressionOutput,
  DEFAULT_TOKEN_SAVINGS_CONCURRENCY,
  isChronicleRowLocked,
  pickSummarySheetKeyByPriority,
  resolveChronicleCompressionLocks,
  countCompressionTokens,
  createDefaultTokenSavingsSettings,
  estimateCompressionTokenCount,
  findChronicleCompressionColumnIndex,
  getWorldbookCompressionBlock,
  isStrictAuditPassed,
  measureCompressionTokens,
  normalizeTokenSavingsSettings,
  parseAuditVerdict,
  parseCompressionResponseText,
  previewTokenSavingsBatch,
  previewTokenSavingsItem,
  preservesCompressionAnchors,
  selectChangedChronicleEntries,
  selectVerifiedCompressionOutputs,
  selectVerifiedCompressionOutputsAsync,
  validateCompressedCandidate,
  validateCompressedCandidateAsync,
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

    // Master (TB-02): safe integer >= 1 kept verbatim with NO ceiling
    // (TokenSavingsPage allows any >= 1); invalid values fall back to 2.
    expect(normalizeTokenSavingsSettings({ concurrency: 0 }).concurrency).toBe(2);
    expect(normalizeTokenSavingsSettings({ concurrency: -8 }).concurrency).toBe(2);
    expect(normalizeTokenSavingsSettings({ concurrency: 20 }).concurrency).toBe(20);
    expect(normalizeTokenSavingsSettings({ concurrency: 100 }).concurrency).toBe(100);
    expect(normalizeTokenSavingsSettings({ concurrency: 2.5 }).concurrency).toBe(2);
    expect(normalizeTokenSavingsSettings({ concurrency: '3' }).concurrency).toBe(3);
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

describe('token-count validation instead of char length (#32)', () => {
  const original = 'abcdefghijklmnopqrst'; // 20 chars
  const shorterHeavy = 'abc'; // 3 chars, but counter says MORE tokens
  const longerLight = 'abcdefghijklmnopqrstuvwxy'; // 25 chars, counter says FEWER tokens

  it('sync validator rejects a shorter-char candidate when precomputed tokens say otherwise', () => {
    expect(validateCompressedCandidate(original, shorterHeavy, 'chronicle', {
      beforeTokens: 5,
      afterTokens: 50,
    })).toEqual({ ok: false, reason: 'not_shorter', beforeTokens: 5, afterTokens: 50, estimatedTokens: false });
  });

  it('sync validator accepts a longer-char candidate when precomputed tokens are fewer', () => {
    expect(validateCompressedCandidate(original, longerLight, 'chronicle', {
      beforeTokens: 50,
      afterTokens: 5,
    })).toEqual({ ok: true, beforeTokens: 50, afterTokens: 5, estimatedTokens: false });
  });

  it('sync validator rejects equal token counts even with fewer chars', () => {
    expect(validateCompressedCandidate(original, shorterHeavy, 'chronicle', {
      beforeTokens: 10,
      afterTokens: 10,
    }).ok).toBe(false);
  });

  it('sync validator uses a synchronous injected counter function (4th-arg form)', () => {
    const countTokens = (text: string): number => (text === original ? 100 : 1);
    expect(validateCompressedCandidate(original, longerLight, 'chronicle', countTokens).ok).toBe(true);
    const heavyCounter = (text: string): number => (text === original ? 1 : 100);
    expect(validateCompressedCandidate(original, shorterHeavy, 'chronicle', heavyCounter)).toEqual({
      ok: false,
      reason: 'not_shorter',
      beforeTokens: 1,
      afterTokens: 100,
      estimatedTokens: false,
    });
  });

  it('sync validator with an async counter falls back cleanly to the length check', () => {
    // Sync API cannot await: shorter-by-chars is accepted with NO token fields,
    // longer-by-chars is rejected — exactly the conservative legacy fallback.
    const asyncCounter = async (text: string): Promise<number> => (text === original ? 1 : 999);
    expect(validateCompressedCandidate(original, shorterHeavy, 'chronicle', { countTokens: asyncCounter }))
      .toEqual({ ok: true });
    expect(validateCompressedCandidate(original, longerLight, 'chronicle', { countTokens: asyncCounter }))
      .toEqual({ ok: false, reason: 'not_shorter' });
  });

  it('async validator awaits host.getTokenCountAsync and compares tokens, not chars', async () => {
    const host = {
      getTokenCountAsync: async (text: string): Promise<number> => (text === original ? 100 : 1),
    };
    await expect(validateCompressedCandidateAsync(original, longerLight, 'chronicle', { host }))
      .resolves.toEqual({ ok: true, beforeTokens: 100, afterTokens: 1, estimatedTokens: false });
    const heavyHost = {
      getTokenCountAsync: async (text: string): Promise<number> => (text === original ? 1 : 100),
    };
    await expect(validateCompressedCandidateAsync(original, shorterHeavy, 'chronicle', { host: heavyHost }))
      .resolves.toEqual({ ok: false, reason: 'not_shorter', beforeTokens: 1, afterTokens: 100, estimatedTokens: false });
  });

  it('async validator preserves the host receiver (`this`-dependent hosts)', async () => {
    interface TokenHostShape {
      readonly factor: number;
      getTokenCountAsync(this: TokenHostShape, text: string): Promise<number>;
    }
    const host: TokenHostShape = {
      factor: 10,
      getTokenCountAsync(this: TokenHostShape, text: string): Promise<number> {
        // Only correct when `this` survives the call; an unbound call throws
        // and the estimator fallback would REJECT the longer candidate.
        return Promise.resolve(text === original ? this.factor * 10 : this.factor);
      },
    };
    const result = await validateCompressedCandidateAsync(original, longerLight, 'chronicle', { host });
    expect(result).toEqual({ ok: true, beforeTokens: 100, afterTokens: 10, estimatedTokens: false });
  });

  it('async validator degrades to the legacy estimator when the counter throws or returns NaN', async () => {
    const throwing = async (): Promise<number> => {
      throw new Error('tokenizer unavailable');
    };
    await expect(validateCompressedCandidateAsync(original, shorterHeavy, 'chronicle', { countTokens: throwing }))
      .resolves.toEqual({
        ok: true,
        beforeTokens: estimateCompressionTokenCount(original),
        afterTokens: estimateCompressionTokenCount(shorterHeavy),
        estimatedTokens: true,
      });
    const nanCounter = async (): Promise<number> => Number.NaN;
    const rejected = await validateCompressedCandidateAsync(original, longerLight, 'chronicle', {
      countTokens: nanCounter,
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.reason).toBe('not_shorter');
    expect(rejected.estimatedTokens).toBe(true);
    // Estimator agrees with the length fallback for these shapes.
    expect(estimateCompressionTokenCount(longerLight)).toBeGreaterThan(estimateCompressionTokenCount(original));
  });

  it('measure/count helpers mirror legacy measureTextTokens_ACU semantics', async () => {
    await expect(measureCompressionTokens('hello world', async (text: string): Promise<number> => text.length))
      .resolves.toEqual({ count: 11, estimated: false });
    await expect(countCompressionTokens('hello world', {
      getTokenCountAsync: async (): Promise<number> => 42,
    })).resolves.toBe(42);
    await expect(measureCompressionTokens('hello world')).resolves.toEqual({
      count: estimateCompressionTokenCount('hello world'),
      estimated: true,
    });
  });

  it('compressor (host counter) accepts a longer-char/fewer-token candidate and carries token counts', async () => {
    const tokenOriginal = '1234567890 abcdefghij';
    const tokenCandidate = '1234567890 abcdefghij with several extra descriptive words appended here';
    expect(tokenCandidate.length).toBeGreaterThan(tokenOriginal.length);
    const aiGateway = createMockAiGateway(async (request) => {
      if (request.messages[0]?.content.includes('独立的文本保真复核员')) {
        return makeCompletionResult('{"equivalent": true}');
      }
      return makeCompletionResult(JSON.stringify({ text: tokenCandidate }));
    });
    const compressor = new ChronicleCompressor({
      aiGateway,
      host: {
        getTokenCountAsync: async (text: string): Promise<number> =>
          (text === tokenOriginal ? 100 : text === tokenCandidate ? 7 : text.length),
      },
    });
    const result = await compressor.compressEntries([{ rowId: 'r1', text: tokenOriginal }], {
      enabled: true,
      autoChronicle: false,
      concurrency: 1,
      compressionPreset: 'comp',
      auditPreset: 'audit',
    });
    expect(result.status).toBe('ok');
    expect(result.outputs[0]).toEqual(expect.objectContaining({
      rowId: 'r1',
      compressedText: tokenCandidate,
      auditPassed: true,
      beforeTokens: 100,
      afterTokens: 7,
      estimatedTokens: false,
    }));
    expect(result.compressedCount).toBe(1);
    // Longer in chars: char savings clamp at 0, never negative.
    expect(result.savedChars).toBe(0);
  });

  it('compressor rejects a shorter-char/more-token candidate before audit (per-call counter)', async () => {
    let auditCalls = 0;
    const aiGateway = createMockAiGateway(async (request) => {
      if (request.messages[0]?.content.includes('独立的文本保真复核员')) {
        auditCalls += 1;
        return makeCompletionResult('{"equivalent": true}');
      }
      return makeCompletionResult(JSON.stringify({ text: 'abc' }));
    });
    const compressor = new ChronicleCompressor({ aiGateway });
    const result = await compressor.compressEntries(
      [{ rowId: 'r1', text: original }],
      {
        enabled: true,
        autoChronicle: false,
        concurrency: 1,
        compressionPreset: 'comp',
        auditPreset: 'audit',
      },
      undefined,
      'chronicle',
      { countTokens: (text: string): number => (text === original ? 5 : 50) },
    );
    expect(result.status).toBe('ok');
    const rejectedOutput: ChronicleCompressionOutput | undefined = result.outputs[0];
    expect(rejectedOutput?.compressedText).toBe(original);
    expect(rejectedOutput?.auditPassed).toBe(false);
    expect(rejectedOutput?.skipReason).toBe('未节省 Token');
    expect(auditCalls).toBe(0);
    expect(result.compressedCount).toBe(0);
    expect(aiGateway.complete).toHaveBeenCalledTimes(2);
  });

  it('compressor falls back to the estimator when its token counter throws', async () => {
    const aiGateway = createMockAiGateway(async (request) => {
      if (request.messages[0]?.content.includes('独立的文本保真复核员')) {
        return makeCompletionResult('{"equivalent": true}');
      }
      return makeCompletionResult(JSON.stringify({ text: 'short candidate' }));
    });
    const compressor = new ChronicleCompressor({
      aiGateway,
      countTokens: async (): Promise<number> => {
        throw new Error('tokenizer exploded');
      },
    });
    const result = await compressor.compressEntries(
      [{ rowId: 'r1', text: 'a very long chronicle entry that needs compression' }],
      {
        enabled: true,
        autoChronicle: false,
        concurrency: 1,
        compressionPreset: 'comp',
        auditPreset: 'audit',
      },
    );
    expect(result.status).toBe('ok');
    const estimatedOutput: ChronicleCompressionOutput | undefined = result.outputs[0];
    expect(estimatedOutput?.auditPassed).toBe(true);
    expect(estimatedOutput?.estimatedTokens).toBe(true);
    expect(estimatedOutput?.beforeTokens).toBe(
      estimateCompressionTokenCount('a very long chronicle entry that needs compression'),
    );
  });

  it('selectVerifiedCompressionOutputs honors token counts over char length', () => {
    const entries = [{ rowId: 'r1', text: original }];
    // Longer chars but fewer tokens (carried on the output): KEPT.
    const kept = selectVerifiedCompressionOutputs({
      entries,
      outputs: [{
        rowId: 'r1',
        compressedText: longerLight,
        auditPassed: true,
        beforeTokens: 40,
        afterTokens: 4,
      }],
      currentTextByRowId: { r1: original },
    });
    expect(kept).toHaveLength(1);
    // Shorter chars but MORE tokens: DROPPED.
    const dropped = selectVerifiedCompressionOutputs({
      entries,
      outputs: [{
        rowId: 'r1',
        compressedText: shorterHeavy,
        auditPassed: true,
        beforeTokens: 4,
        afterTokens: 40,
      }],
      currentTextByRowId: { r1: original },
    });
    expect(dropped).toEqual([]);
    // Explicit per-row token counts override the length guard too.
    const explicit = selectVerifiedCompressionOutputs({
      entries,
      outputs: [{ rowId: 'r1', compressedText: longerLight, auditPassed: true }],
      currentTextByRowId: { r1: original },
      tokenCountsByRowId: { r1: { beforeTokens: 9, afterTokens: 1 } },
    });
    expect(explicit).toHaveLength(1);
    // Skipped outputs are never verified, even if auditPassed was set.
    const skipped = selectVerifiedCompressionOutputs({
      entries,
      outputs: [{
        rowId: 'r1',
        compressedText: shorterHeavy,
        auditPassed: true,
        skipped: true,
        error: 'boom',
        beforeTokens: 40,
        afterTokens: 4,
      }],
      currentTextByRowId: { r1: original },
    });
    expect(skipped).toEqual([]);
  });

  it('selectVerifiedCompressionOutputsAsync measures with an async host counter', async () => {
    const entries = [
      { rowId: 'r1', text: original },
      { rowId: 'r2', text: original },
    ];
    const verified = await selectVerifiedCompressionOutputsAsync({
      entries,
      outputs: [
        { rowId: 'r1', compressedText: shorterHeavy, auditPassed: true },
        { rowId: 'r2', compressedText: longerLight, auditPassed: true },
      ],
      currentTextByRowId: { r1: original, r2: original },
      host: {
        getTokenCountAsync: async (text: string): Promise<number> =>
          (text === original ? 100 : text === shorterHeavy ? 200 : 3),
      },
    });
    expect(verified.map(output => output.rowId)).toEqual(['r2']);
  });

  it('preview returns a longer-char/fewer-token candidate with token counts', async () => {
    const tokenOriginal = '1234567890 abcdefghij';
    const tokenCandidate = '1234567890 abcdefghij with several extra descriptive words appended here';
    const aiGateway = createMockAiGateway(async (request) => {
      if (request.messages[0]?.content.includes('独立的文本保真复核员')) {
        return makeCompletionResult('{"equivalent": true}');
      }
      return makeCompletionResult(JSON.stringify({ text: tokenCandidate }));
    });
    const preview = await previewTokenSavingsItem({
      item: { id: 'r1', original: tokenOriginal },
      source: 'chronicle',
      aiGateway,
      countTokens: async (text: string): Promise<number> =>
        (text === tokenOriginal ? 100 : text === tokenCandidate ? 7 : text.length),
    });
    expect(preview.skipped).toBeUndefined();
    expect(preview.candidate?.text).toBe(tokenCandidate);
    expect(preview.candidate?.beforeTokens).toBe(100);
    expect(preview.candidate?.afterTokens).toBe(7);
    expect(preview.candidate?.estimatedTokens).toBe(false);
    // Char counts stay available for compatibility.
    expect(preview.candidate?.before).toBe(tokenOriginal.length);
    expect(preview.candidate?.after).toBe(tokenCandidate.length);
  });

  it('preview rejects a shorter-char/more-token candidate as 未节省 Token', async () => {
    const aiGateway = createMockAiGateway(async (request) => {
      if (request.messages[0]?.content.includes('独立的文本保真复核员')) {
        return makeCompletionResult('{"equivalent": true}');
      }
      return makeCompletionResult(JSON.stringify({ text: 'abc' }));
    });
    const preview = await previewTokenSavingsItem({
      item: { id: 'r1', original },
      source: 'chronicle',
      aiGateway,
      countTokens: (text: string): number => (text === original ? 5 : 50),
    });
    expect(preview.candidate).toBeUndefined();
    expect(preview.skipped).toBe('未节省 Token');
  });
});

describe('per-entry failure tolerance (#33)', () => {
  function entryGateway(
    failOriginalMarker: string,
    failError: string,
  ): IAiGateway {
    return createMockAiGateway(async (request) => {
      const body = JSON.parse(request.messages[1]?.content ?? '{}') as { original: string };
      if (request.messages[0]?.content.includes('独立的文本保真复核员')) {
        return makeCompletionResult('{"equivalent": true}');
      }
      if (body.original.includes(failOriginalMarker)) {
        throw new Error(failError);
      }
      return makeCompletionResult(JSON.stringify({ text: 'short' }));
    });
  }

  const enabledSettings = {
    enabled: true,
    autoChronicle: false,
    concurrency: 2,
    compressionPreset: 'comp',
    auditPreset: 'audit',
  };

  it('1 failed entry out of 3 is skipped with error detail while the other 2 still commit', async () => {
    const aiGateway = entryGateway('FAILME', 'network 429: rate limited');
    const compressor = new ChronicleCompressor({ aiGateway });
    const entries = [
      { rowId: 'r1', text: 'alpha long chronicle entry text' },
      { rowId: 'r2', text: 'FAILME bravo long chronicle entry' },
      { rowId: 'r3', text: 'charlie long chronicle entry text' },
    ];
    const result = await compressor.compressEntries(entries, enabledSettings);

    expect(result.status).toBe('ok');
    expect(result.processedCount).toBe(3);
    expect(result.compressedCount).toBe(2);
    expect(result.compressedChangedCount).toBe(2);
    expect(result.auditPassedCount).toBe(2);
    expect(result.auditedCount).toBe(2);
    expect(result.skippedCount).toBe(1);
    expect(result.failures).toEqual([{ rowId: 'r2', error: 'network 429: rate limited' }]);
    expect(result.outputs[0]).toEqual({ rowId: 'r1', compressedText: 'short', auditPassed: true });
    expect(result.outputs[1]).toEqual(expect.objectContaining({
      rowId: 'r2',
      compressedText: 'FAILME bravo long chronicle entry',
      auditPassed: false,
      skipped: true,
      error: 'network 429: rate limited',
    }));
    expect(result.outputs[2]).toEqual({ rowId: 'r3', compressedText: 'short', auditPassed: true });
    expect(result.savedChars).toBeGreaterThan(0);
    expect(result.error).toBeUndefined();
  });

  it('an audit-side failure skips only that entry', async () => {
    const aiGateway = createMockAiGateway(async (request) => {
      const body = JSON.parse(request.messages[1]?.content ?? '{}') as { original: string };
      if (request.messages[0]?.content.includes('独立的文本保真复核员')) {
        if (body.original.includes('AUDITFAIL')) {
          throw new Error('audit 503 unavailable');
        }
        return makeCompletionResult('{"equivalent": true}');
      }
      return makeCompletionResult(JSON.stringify({ text: 'short' }));
    });
    const compressor = new ChronicleCompressor({ aiGateway });
    const result = await compressor.compressEntries(
      [
        { rowId: 'r1', text: 'AUDITFAIL entry with long text here' },
        { rowId: 'r2', text: 'healthy entry with long text here' },
      ],
      enabledSettings,
    );
    expect(result.status).toBe('ok');
    expect(result.compressedCount).toBe(1);
    expect(result.skippedCount).toBe(1);
    expect(result.outputs[0]).toEqual(expect.objectContaining({
      rowId: 'r1',
      compressedText: 'AUDITFAIL entry with long text here',
      auditPassed: false,
      skipped: true,
      error: 'audit 503 unavailable',
    }));
    expect(result.outputs[1]).toEqual({ rowId: 'r2', compressedText: 'short', auditPassed: true });
  });

  it('returns batch-level error only when zero entries succeeded (all failed)', async () => {
    const aiGateway = createMockAiGateway(async () => {
      throw new Error('preset unavailable: bad config');
    });
    const compressor = new ChronicleCompressor({ aiGateway });
    const result = await compressor.compressEntries(
      [
        { rowId: 'r1', text: 'first long chronicle entry text' },
        { rowId: 'r2', text: 'second long chronicle entry text' },
      ],
      enabledSettings,
    );
    expect(result.status).toBe('error');
    expect(result.error).toBe('preset unavailable: bad config');
    expect(result.compressedCount).toBe(0);
    expect(result.skippedCount).toBe(2);
    expect(result.failures).toEqual([
      { rowId: 'r1', error: 'preset unavailable: bad config' },
      { rowId: 'r2', error: 'preset unavailable: bad config' },
    ]);
    // Skipped outputs (originals kept) are still inspectable per entry.
    expect(result.outputs).toHaveLength(2);
    expect(result.outputs.every((output: ChronicleCompressionOutput): boolean =>
      output.skipped === true && !output.auditPassed)).toBe(true);
  });

  it('preview surfaces the per-entry error detail as skipped instead of throwing', async () => {
    const aiGateway = createMockAiGateway(async () => {
      throw new Error('gateway down 500');
    });
    const preview = await previewTokenSavingsItem({
      item: { id: 'r1', original: 'a very long chronicle entry that needs compression' },
      source: 'chronicle',
      aiGateway,
    });
    expect(preview.candidate).toBeUndefined();
    expect(preview.skipped).toBe('gateway down 500');
  });

  it('preview batch tolerates 1 failed item out of 3', async () => {
    const aiGateway = entryGateway('FAILME', 'network 429: rate limited');
    const compressor = new ChronicleCompressor({ aiGateway });
    const items = [
      { id: 'r1', original: 'alpha long chronicle entry text' },
      { id: 'r2', original: 'FAILME bravo long chronicle entry' },
      { id: 'r3', original: 'charlie long chronicle entry text' },
    ];
    const results = await previewTokenSavingsBatch({
      items,
      source: 'chronicle',
      compressor,
      concurrency: 2,
    });
    expect(results).toHaveLength(3);
    expect(results[0]?.candidate?.text).toBe('short');
    expect(results[1]?.candidate).toBeUndefined();
    expect(results[1]?.skipped).toBe('network 429: rate limited');
    expect(results[2]?.candidate?.text).toBe('short');
  });
});

describe('W9-D P0-25 universal compression protection for chronicle source', () => {
  it('validateCompressedCandidate blocks script/template/fence/JSON candidates for chronicle too', () => {
    const original = '这是一条很长的纪要原文内容需要被压缩处理。';
    for (const candidate of [
      '含 {{变量}} 的短文本',
      '含 ${变量} 的短文本',
      '```json\n{"a":1}\n```',
      '<script>alert(1)</script> 短文本',
      '{"structured":true}',
      '短文本 <% 模板 %>',
    ]) {
      const result = validateCompressedCandidate(original, candidate, 'chronicle');
      expect(result.ok, candidate).toBe(false);
      expect(result.reason, candidate).toBe('blocked');
    }
  });

  it('compressor refuses a script-bearing chronicle candidate without auditing it', async () => {
    let auditCalls = 0;
    const aiGateway = createMockAiGateway(async (request) => {
      if (request.messages[0]?.content.includes('独立的文本保真复核员')) {
        auditCalls += 1;
        return makeCompletionResult('{"equivalent": true}');
      }
      return makeCompletionResult(JSON.stringify({ text: '{{危险模板}} 短' }));
    });
    const compressor = new ChronicleCompressor({ aiGateway });
    const original = '这是一条很长的纪要原文内容需要被压缩处理。';
    const result = await compressor.compressEntries([{ rowId: 'r1', text: original }], {
      enabled: true,
      autoChronicle: false,
      concurrency: 1,
      compressionPreset: 'comp',
      auditPreset: 'audit',
    });
    expect(result.outputs[0]?.compressedText).toBe(original);
    expect(result.outputs[0]?.auditPassed).toBe(false);
    expect(auditCalls).toBe(0);
    expect(result.compressedCount).toBe(0);
  });

  it('preview skips a chronicle original carrying script/template content for every source', async () => {
    const aiGateway = createMockAiGateway(async () => makeCompletionResult('{"text":"short"}'));
    const preview = await previewTokenSavingsItem({
      item: { id: 'r1', original: '纪要正文 {{user}} 模板变量与很长的说明文字。' },
      source: 'chronicle',
      aiGateway,
    });
    expect(preview.candidate).toBeUndefined();
    expect(preview.skipped).toBe('含脚本、变量或固定输出格式，已保护');
    expect(aiGateway.complete).not.toHaveBeenCalled();
  });
});

describe('W9-D P0-12 chronicle lock refusals in the compressor', () => {
  const enabled = {
    enabled: true,
    autoChronicle: false,
    concurrency: 1,
    compressionPreset: 'comp',
    auditPreset: 'audit',
  };

  it('compressEntries never calls AI for entries marked blocked/locked and keeps originals', async () => {
    const aiGateway = createMockAiGateway(async (request) => {
      if (request.messages[0]?.content.includes('独立的文本保真复核员')) {
        return makeCompletionResult('{"equivalent": true}');
      }
      return makeCompletionResult(JSON.stringify({ text: 'Brief.' }));
    });
    const compressor = new ChronicleCompressor({ aiGateway });
    const result = await compressor.compressEntries([
      { rowId: 'r1', text: 'locked row with a fairly long chronicle text', blocked: CHRONICLE_LOCKED_BLOCKED_REASON },
      { rowId: 'r2', text: 'another locked row with long chronicle text', locked: true },
      { rowId: 'r3', text: 'free row with a fairly long chronicle text' },
    ], enabled);
    expect(result.status).toBe('ok');
    expect(result.outputs[0]).toEqual({
      rowId: 'r1',
      compressedText: 'locked row with a fairly long chronicle text',
      auditPassed: false,
      skipReason: '纪要已锁定',
    });
    const secondLocked: ChronicleCompressionOutput | undefined = result.outputs[1];
    expect(secondLocked?.skipReason).toBe('纪要已锁定');
    expect(result.outputs[1]?.compressedText).toBe('another locked row with long chronicle text');
    expect(result.outputs[2]?.auditPassed).toBe(true);
    expect(result.compressedCount).toBe(1);
    // Exactly one compression + one audit call (for the free row only).
    expect(aiGateway.complete).toHaveBeenCalledTimes(2);
  });

  it('compressEntries honours lockedRowIds and lock buckets (row/col/cell)', async () => {
    const aiGateway = createMockAiGateway(async (request) => {
      if (request.messages[0]?.content.includes('独立的文本保真复核员')) {
        return makeCompletionResult('{"equivalent": true}');
      }
      return makeCompletionResult(JSON.stringify({ text: 'Brief.' }));
    });
    const compressor = new ChronicleCompressor({ aiGateway });
    const byIds = await compressor.compressEntries([
      { rowId: 'r1', text: 'first row with a fairly long chronicle text' },
    ], enabled, undefined, 'chronicle', { lockedRowIds: ['r1'] });
    const byIdsOut: ChronicleCompressionOutput | undefined = byIds.outputs[0];
    expect(byIdsOut?.skipReason).toBe('纪要已锁定');
    expect(byIds.compressedCount).toBe(0);

    const byBucket = await compressor.compressEntries([
      { rowId: 'r1', text: 'first row with a fairly long chronicle text' },
      { rowId: 'r2', text: 'second row with a fairly long chronicle text' },
    ], enabled, undefined, 'chronicle', {
      lockBucket: { v: 2, rowIds: [], colNames: [], cells: [['r2', '纪要']] },
      columnName: '纪要',
    });
    expect(byIds.compressedCount).toBe(0);
    expect(byBucket.outputs[0]?.auditPassed).toBe(true);
    const byBucketOut: ChronicleCompressionOutput | undefined = byBucket.outputs[1];
    expect(byBucketOut?.skipReason).toBe('纪要已锁定');

    const byColumn = await compressor.compressEntries([
      { rowId: 'r9', text: 'ninth row with a fairly long chronicle text' },
    ], enabled, undefined, 'chronicle', {
      lockBucket: { v: 2, rowIds: [], colNames: ['纪要'], cells: [] },
      columnName: '纪要',
    });
    const byColumnOut: ChronicleCompressionOutput | undefined = byColumn.outputs[0];
    expect(byColumnOut?.skipReason).toBe('纪要已锁定');
    expect(byColumn.compressedCount).toBe(0);
  });

  it('previewTokenSavingsItem refuses locked items before any AI call', async () => {
    const aiGateway = createMockAiGateway(async () => makeCompletionResult('{"text":"x"}'));
    const byFlag = await previewTokenSavingsItem({
      item: { id: 'r1', original: 'locked chronicle text that is long enough', locked: true },
      source: 'chronicle',
      aiGateway,
    });
    expect(byFlag.skipped).toBe('纪要已锁定');
    const bySet = await previewTokenSavingsItem({
      item: { id: 'r2', original: 'locked chronicle text that is long enough' },
      source: 'chronicle',
      aiGateway,
      lockedRowIds: new Set(['r2']),
    });
    expect(bySet.skipped).toBe('纪要已锁定');
    expect(aiGateway.complete).not.toHaveBeenCalled();
  });

  it('selectVerifiedCompressionOutputs drops locked outputs at write-back', () => {
    const verified = selectVerifiedCompressionOutputs({
      entries: [
        { rowId: 'r1', text: 'original one long text here' },
        { rowId: 'r2', text: 'original two long text here' },
      ],
      outputs: [
        { rowId: 'r1', compressedText: 'short one', auditPassed: true },
        { rowId: 'r2', compressedText: 'short two', auditPassed: true },
      ],
      currentTextByRowId: { r1: 'original one long text here', r2: 'original two long text here' },
      lockedRowIds: ['r2'],
    });
    expect(verified).toEqual([{ rowId: 'r1', compressedText: 'short one', auditPassed: true }]);
  });
});

describe('W9-D TB-03 sheet priority & lock resolution helpers', () => {
  it('pickSummarySheetKeyByPriority follows 纪要表 > 总结表 > 总体大纲 regardless of key order', () => {
    const names: Record<string, string> = {
      sheet_outline: '总体大纲',
      sheet_summary: '总结表',
      sheet_chronicle: '纪要表',
    };
    expect(pickSummarySheetKeyByPriority(Object.keys(names), key => names[key])).toBe('sheet_chronicle');
    const reversed: Record<string, string> = {
      sheet_chronicle: '纪要表',
      sheet_outline: '总体大纲',
    };
    expect(pickSummarySheetKeyByPriority(Object.keys(reversed), key => reversed[key])).toBe('sheet_chronicle');
    expect(pickSummarySheetKeyByPriority(['sheet_a'], () => '其他表')).toBeNull();
  });

  it('resolveChronicleCompressionLocks handles v2 row/col/cell locks', () => {
    const content = [
      ['row_id', '编码', '纪要'],
      ['r1', 'AM1', 'one'],
      ['r2', 'AM2', 'two'],
      ['r3', 'AM3', 'three'],
    ];
    const byRow = resolveChronicleCompressionLocks({ v: 2, rowIds: ['r2'], colNames: [], cells: [] }, '纪要', content);
    expect([...byRow.lockedRowIds]).toEqual(['r2']);
    const byCell = resolveChronicleCompressionLocks({ v: 2, rowIds: [], colNames: [], cells: [['r3', '纪要'], ['r1', '编码']] }, '纪要', content);
    expect([...byCell.lockedRowIds]).toEqual(['r3']);
    const byCol = resolveChronicleCompressionLocks({ v: 2, rowIds: [], colNames: ['纪要'], cells: [] }, '纪要', content);
    expect(byCol.columnLocked).toBe(true);
    expect(isChronicleRowLocked('r1', '纪要', { v: 2, rowIds: [], colNames: ['纪要'], cells: [] }, content)).toBe(true);
  });

  it('resolveChronicleCompressionLocks migrates legacy positional buckets via content', () => {
    const content = [
      ['row_id', '编码', '纪要'],
      ['r1', 'AM1', 'one'],
      ['r2', 'AM2', 'two'],
    ];
    // legacy: data row 1 (=r2) locked, data col 1 (=纪要, 0-based excl row_id) locked cell 0:1 (=r1/纪要)
    const state = resolveChronicleCompressionLocks({ rows: [1], cols: [], cells: ['0:1'] }, '纪要', content);
    expect(new Set(state.lockedRowIds)).toEqual(new Set(['r2', 'r1']));
    const colState = resolveChronicleCompressionLocks({ rows: [], cols: [1], cells: [] }, '纪要', content);
    expect(colState.columnLocked).toBe(true);
    const wrapped = resolveChronicleCompressionLocks(
      { v: 2, rowIds: [], colNames: [], cells: [], legacy: { rows: [0], cols: [], cells: [] } },
      '纪要',
      content,
    );
    expect([...wrapped.lockedRowIds]).toEqual(['r1']);
  });
});
