import { describe, expect, it, vi } from 'vitest';
import type {
  AiCompletionRequest,
  AiCompletionResult,
  IAiGateway,
  ISettingsDomain,
  ProfileSettingsState,
} from '@domain/contracts';
import {
  normalizeContentOptimizationSettings,
  OptimizationCache,
  runContentOptimization,
} from '@domain/optimization/content-optimizer';
import {
  decisionGateFailureDetail,
  isDecisionGateFailureOutcome,
  isDecisionGateQualitySkipOutcome,
} from '@domain/optimization/decision-gate';
import {
  buildPersistedOptimizationExtra,
  findLastOptimizedMessageIndexInChat,
  OptimizationDomainService,
  readPersistedOriginalContent,
} from '@domain/optimization/optimization-domain';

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

function createMockSettingsDomain(sections: Record<string, unknown>): ISettingsDomain {
  const profile: ProfileSettingsState = {
    version: 1,
    apiPresets: [],
    activeApiPresetId: '',
    featurePresetIds: {},
    autoFill: {
      enabled: false,
      updateFrequency: 1,
      floorThreshold: 0,
      tokenThreshold: 0,
      minResponseLength: 0,
      skipFloors: 0,
      batchSize: 1,
    },
    activeTemplatePresetName: '',
    tableUpdateLocks: {},
    specialIndexLocks: {},
    sections,
  };
  return {
    load: vi.fn(async () => { throw new Error('not needed'); }),
    getSnapshot: vi.fn(() => { throw new Error('not needed'); }),
    getActiveProfile: vi.fn(() => profile),
    getActiveIsolationCode: vi.fn(() => 'default'),
    withWrite: vi.fn(async () => { throw new Error('not needed'); }),
    resolveApiPreset: vi.fn(() => null),
    listApiPresets: vi.fn(() => []),
    upsertApiPreset: vi.fn(async () => { throw new Error('not needed'); }),
    deleteApiPreset: vi.fn(async () => { throw new Error('not needed'); }),
    switchIsolationCode: vi.fn(async () => { throw new Error('not needed'); }),
    listTemplatePresets: vi.fn(() => []),
    upsertTemplatePreset: vi.fn(async () => { throw new Error('not needed'); }),
    deleteTemplatePreset: vi.fn(async () => { throw new Error('not needed'); }),
    getActiveTemplateJson: vi.fn(() => '{}'),
    subscribe: vi.fn(() => () => {}),
    dispose: vi.fn(),
  } as unknown as ISettingsDomain;
}

const LONG_TEXT = '林风抵达青云山，准备闭关突破境界，以求长生之道稳固根基。';

describe('W11-E TB-09 maxOptimizations ceiling', () => {
  it('clamps to 100 (not 50) matching UI/store', () => {
    expect(normalizeContentOptimizationSettings({ maxOptimizations: 60 }).maxOptimizations).toBe(60);
    expect(normalizeContentOptimizationSettings({ maxOptimizations: 100 }).maxOptimizations).toBe(100);
    expect(normalizeContentOptimizationSettings({ maxOptimizations: 150 }).maxOptimizations).toBe(100);
    expect(normalizeContentOptimizationSettings({ maxOptimizations: 0 }).maxOptimizations).toBe(1);
  });
});

describe('W11-E TB-06 decision-gate outcome helpers', () => {
  it('classifies error/timeout/parse failures, not silent skips', () => {
    expect(isDecisionGateFailureOutcome({ shouldOptimize: true, reason: 'error: boom', skipped: false, durationMs: 1 })).toBe(true);
    expect(isDecisionGateFailureOutcome({ shouldOptimize: true, reason: 'timeout: exceeded 20000ms', skipped: false, durationMs: 1 })).toBe(true);
    expect(isDecisionGateFailureOutcome({ shouldOptimize: true, reason: 'parse_error: unable', skipped: false, durationMs: 1 })).toBe(true);
    expect(isDecisionGateFailureOutcome({ shouldOptimize: true, reason: 'missing_api_key', skipped: true, durationMs: 0 })).toBe(false);
    expect(isDecisionGateFailureOutcome({ shouldOptimize: true, reason: 'gate_disabled', skipped: true, durationMs: 0 })).toBe(false);
    expect(isDecisionGateFailureOutcome(undefined)).toBe(false);
    expect(decisionGateFailureDetail({ shouldOptimize: true, reason: 'error: boom', skipped: false, durationMs: 1 })).toBe('boom');
  });

  it('classifies quality skips, excluding local skips', () => {
    expect(isDecisionGateQualitySkipOutcome({ shouldOptimize: false, reason: '不好（好=10.0%，阈值=50%）', skipped: false, durationMs: 1 })).toBe(true);
    expect(isDecisionGateQualitySkipOutcome({ shouldOptimize: false, reason: 'below_min_length', skipped: true, durationMs: 0 })).toBe(false);
    expect(isDecisionGateQualitySkipOutcome({ shouldOptimize: false, reason: 'duplicate_auto_optimization', skipped: true, durationMs: 0 })).toBe(false);
    expect(isDecisionGateQualitySkipOutcome({ shouldOptimize: true, reason: 'error: boom', skipped: false, durationMs: 1 })).toBe(false);
  });
});

describe('W11-E TB-06 domain gate behavior', () => {
  it('gate quality skip records fingerprint: duplicate call never re-runs the decision model', async () => {
    const gateway = createMockAiGateway(async (request) => {
      if (request.temperature === 0) {
        return { content: 'NO', model: 'gate-m', protocol: 'openai', durationMs: 1, logId: 'g' };
      }
      return {
        content: JSON.stringify({
          optimizations: [{ type: 'replace', original: '林风抵达青云山', plan: 'x', optimized: '林风抵达青云山巅' }],
          summary: 'x',
        }),
        model: 'opt-m', protocol: 'openai', durationMs: 1, logId: 'o',
      };
    });
    const settings = createMockSettingsDomain({
      contentOptimizationSettings: {
        enabled: true,
        minContentLength: 10,
        decisionGate: { enabled: true, provider: 'default_preset', timeoutMs: 2000 },
      },
    });
    const service = new OptimizationDomainService({ aiGateway: gateway, settings, indexedDB: null });
    const first = await service.optimizeContent({ messageId: '1', content: LONG_TEXT, chatId: 'chat-w11e' });
    expect(first.status).toBe('skipped_by_gate');
    expect(first.gateOutcome?.shouldOptimize).toBe(false);
    const callsAfterFirst = vi.mocked(gateway.complete).mock.calls.length;
    expect(callsAfterFirst).toBe(1);

    const second = await service.optimizeContent({ messageId: '1', content: LONG_TEXT, chatId: 'chat-w11e' });
    expect(second.status).toBe('skipped_by_gate');
    expect(second.gateOutcome?.reason).toBe('duplicate_auto_optimization');
    // Decision model NOT re-run for the duplicate event.
    expect(vi.mocked(gateway.complete).mock.calls.length).toBe(callsAfterFirst);
    service.dispose();
  });

  it('gate failure proceeds fail-safe with an error gateOutcome (router toasts)', async () => {
    const gateway = createMockAiGateway(async () => ({
      content: JSON.stringify({
        optimizations: [{ type: 'replace', original: '林风抵达青云山', plan: 'x', optimized: '林风抵达青云山巅' }],
        summary: 'x',
      }),
      model: 'opt-m', protocol: 'openai', durationMs: 1, logId: 'o',
    }));
    const settings = createMockSettingsDomain({
      contentOptimizationSettings: {
        enabled: true,
        minContentLength: 10,
        decisionGate: { enabled: true, provider: 'openrouter', apiKey: 'sk-test', timeoutMs: 2000 },
      },
    });
    const decisionClient = {
      postDecisionJson: vi.fn(async () => ({ ok: false, fatal: false, aborted: false, error: 'decision exploded' })),
    };
    const service = new OptimizationDomainService({
      aiGateway: gateway,
      settings,
      indexedDB: null,
      decisionClient: decisionClient as never,
    });
    const result = await service.optimizeContent({ messageId: '1', content: LONG_TEXT, chatId: 'chat-w11e' });
    expect(result.status).toBe('ok');
    expect(result.selectedContent).toContain('青云山巅');
    expect(result.gateOutcome?.reason).toBe('error: decision exploded');
    expect(isDecisionGateFailureOutcome(result.gateOutcome)).toBe(true);
    service.dispose();
  });
});

describe('W11-E TB-07 loopCount override (single manual pass)', () => {
  it('runs exactly one pass when loopCount override is 1 despite settings loopCount=3', async () => {
    const gateway = createMockAiGateway(async () => ({
      content: JSON.stringify({
        optimizations: [{ type: 'replace', original: '林风抵达青云山', plan: 'x', optimized: '林风抵达青云山巅' }],
        summary: 'x',
      }),
      model: 'opt-m', protocol: 'openai', durationMs: 1, logId: 'o',
    }));
    const settings = normalizeContentOptimizationSettings({
      enabled: true,
      minContentLength: 1,
      loopCount: 3,
      retryCount: 1,
    });
    const result = await runContentOptimization({
      messageId: '1',
      content: LONG_TEXT,
      settings,
      aiGateway: gateway,
      cache: new OptimizationCache(),
      loopCount: 1,
      retryDelayMs: 0,
    });
    expect(result.status).toBe('ok');
    expect(vi.mocked(gateway.complete).mock.calls.length).toBe(1);
  });
});

describe('W11-E TB-08 persisted extra helpers', () => {
  it('writes original + timestamp + message id on first optimization', () => {
    const extra = buildPersistedOptimizationExtra({ keep: 1 }, '原始正文', 1234, 'msg-9');
    expect(extra).toMatchObject({
      keep: 1,
      _acu_original_content: '原始正文',
      _acu_last_optimized_at: 1234,
      _acu_last_optimized_message_id: 'msg-9',
    });
  });

  it('never overwrites the first original on re-optimization', () => {
    const first = buildPersistedOptimizationExtra(undefined, '最初原文', 100, 'm1');
    const second = buildPersistedOptimizationExtra(first, '已优化正文', 200, 'm1');
    expect(second['_acu_original_content']).toBe('最初原文');
    expect(second['_acu_last_optimized_at']).toBe(200);
    expect(readPersistedOriginalContent(second)).toBe('最初原文');
  });

  it('discovers the last optimized floor in a chat (post-reload)', () => {
    const chat = [
      { extra: {} },
      { extra: buildPersistedOptimizationExtra(undefined, '原文二楼', 1) },
      { extra: {} },
      { extra: buildPersistedOptimizationExtra(undefined, '原文四楼', 2) },
    ];
    expect(findLastOptimizedMessageIndexInChat(chat)).toBe(3);
    expect(findLastOptimizedMessageIndexInChat([{ extra: {} }])).toBe(-1);
    expect(readPersistedOriginalContent(undefined)).toBeNull();
    expect(readPersistedOriginalContent({ _acu_original_content: '' })).toBeNull();
  });
});
