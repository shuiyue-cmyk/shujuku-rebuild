import { describe, expect, it, vi } from 'vitest';
import type {
  AiCompletionRequest,
  AiCompletionResult,
  IAiGateway,
  ISettingsDomain,
  ProfileSettingsState,
} from '@domain/contracts';
import { OptimizationDomainService } from '@domain/optimization';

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
    load: vi.fn(async () => {
      throw new Error('not needed');
    }),
    getSnapshot: vi.fn(() => {
      throw new Error('not needed');
    }),
    getActiveProfile: vi.fn(() => profile),
    getActiveIsolationCode: vi.fn(() => 'default'),
    withWrite: vi.fn(async () => {
      throw new Error('not needed');
    }),
    resolveApiPreset: vi.fn(() => null),
    listApiPresets: vi.fn(() => []),
    upsertApiPreset: vi.fn(async () => {
      throw new Error('not needed');
    }),
    deleteApiPreset: vi.fn(async () => {
      throw new Error('not needed');
    }),
    switchIsolationCode: vi.fn(async () => {
      throw new Error('not needed');
    }),
    listTemplatePresets: vi.fn(() => []),
    upsertTemplatePreset: vi.fn(async () => {
      throw new Error('not needed');
    }),
    deleteTemplatePreset: vi.fn(async () => {
      throw new Error('not needed');
    }),
    getActiveTemplateJson: vi.fn(() => '{}'),
    subscribe: vi.fn(() => () => {}),
    dispose: vi.fn(),
  };
}

describe('OptimizationDomainService', () => {
  it('uses safe defaults when settings domain is not provided', () => {
    const aiGateway = createMockAiGateway(async () => ({
      content: 'ok',
      model: 'm',
      protocol: 'openai',
      durationMs: 1,
      logId: 'l',
    }));

    const service = new OptimizationDomainService({ aiGateway });
    expect(service.getOptimizationSettings().enabled).toBe(false);
    expect(service.getTokenSavingsSettings().enabled).toBe(false);
    expect(service.getCachedOriginal('missing')).toBeNull();
    expect(service.restoreCachedOriginal('missing')).toBeNull();
    service.dispose();
  });

  it('reads settings sections, optimizes content with caching & restore, and compresses entries', async () => {
    const aiGateway = createMockAiGateway(async (request) => {
      if (request.namespace === 'content-replace') {
        if (request.temperature === 0) {
          return {
            content: '{"optimize": true, "reason": "polish"}',
            model: 'gate-m',
            protocol: 'openai',
            durationMs: 5,
            logId: 'g1',
          };
        }
        return {
          content: 'Polished prose output.',
          model: 'opt-m',
          protocol: 'openai',
          durationMs: 12,
          logId: 'o1',
        };
      }

      if (request.namespace === 'token-savings') {
        if (request.presetId === 'audit-p') {
          return {
            content: 'PASS',
            model: 'audit-m',
            protocol: 'openai',
            durationMs: 4,
            logId: 'a1',
          };
        }
        return {
          content: 'Brief.',
          model: 'comp-m',
          protocol: 'openai',
          durationMs: 8,
          logId: 'c1',
        };
      }

      throw new Error(`Unexpected namespace: ${String(request.namespace)}`);
    });

    const settings = createMockSettingsDomain({
      contentOptimization: {
        enabled: true,
        parallelCount: 2,
        minContentLength: 10,
        presetId: 'opt-p',
        decisionGate: { enabled: true, timeoutMs: 2000 },
      },
      tokenSavings: {
        enabled: true,
        autoChronicle: true,
        concurrency: 2,
        compressionPreset: 'comp-p',
        auditPreset: 'audit-p',
      },
    });

    const service = new OptimizationDomainService({ aiGateway, settings, maxCacheSize: 5 });

    const original = 'This is a draft message that needs polishing.';
    const optResult = await service.optimizeContent({
      messageId: 'msg-42',
      content: original,
    });
    expect(optResult.status).toBe('ok');
    expect(optResult.candidates).toHaveLength(2);
    expect(optResult.selectedContent).toBe('Polished prose output.');
    expect(optResult.gateOutcome?.shouldOptimize).toBe(true);
    expect(service.getCachedOriginal('msg-42')).toBe(original);
    expect(service.restoreCachedOriginal('msg-42')).toBe(original);
    expect(service.getCachedOriginal('msg-42')).toBeNull();

    const compResult = await service.compressChronicleEntries({
      entries: [{ rowId: 'row-1', text: 'Long chronicle entry text here.' }], // 31 -> 6 (saved 25)
    });
    expect(compResult.status).toBe('ok');
    expect(compResult.compressedCount).toBe(1);
    expect(compResult.auditedCount).toBe(1);
    expect(compResult.savedChars).toBe(25);
    expect(compResult.outputs[0]).toEqual({
      rowId: 'row-1',
      compressedText: 'Brief.',
      auditPassed: true,
    });

    // dispose clears cache and marks service disposed
    await service.optimizeContent({ messageId: 'msg-99', content: original, bypassGate: true });
    expect(service.getCachedOriginal('msg-99')).toBe(original);
    service.dispose();
    expect(service.getCachedOriginal('msg-99')).toBeNull();

    const afterDisposeOpt = await service.optimizeContent({ messageId: 'm-after', content: original });
    expect(afterDisposeOpt.status).toBe('aborted');
    const afterDisposeComp = await service.compressChronicleEntries({
      entries: [{ rowId: 'r-after', text: 'text' }],
    });
    expect(afterDisposeComp.status).toBe('aborted');
  });

  it('supports stopAutoCompression() through the domain service', async () => {
    let startedResolve: (() => void) | null = null;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });

    const aiGateway = createMockAiGateway(
      (request) =>
        new Promise<AiCompletionResult>((_resolve, reject) => {
          startedResolve?.();
          request.signal?.addEventListener('abort', () => {
            const err = new Error('stopped');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );

    const settings = createMockSettingsDomain({
      tokenSavings: { enabled: true, concurrency: 1 },
    });
    const service = new OptimizationDomainService({ aiGateway, settings });

    const promise = service.compressChronicleEntries({
      entries: [{ rowId: 'r1', text: 'pending compression' }],
    });
    await started;
    service.stopAutoCompression();

    const result = await promise;
    expect(result.status).toBe('aborted');
  });

  it('reads UI contentOptimizationSettings aliases and builds decision gate presetOverride', async () => {
    const aiGateway = createMockAiGateway(async () => ({
      content: 'YES needs polish',
      model: 'jev-latest',
      protocol: 'openai',
      durationMs: 3,
      logId: 'g-ui',
    }));
    const settings = createMockSettingsDomain({
      contentOptimizationSettings: {
        enabled: true,
        autoApply: true,
        apiPreset: 'my-opt-preset',
        minLength: 15,
        parallelMode: true,
        promptGroup: [
          { role: 'SYSTEM', content: 'Custom system prompt' },
          { role: 'USER', content: 'Polish:\n$CONTENT' },
        ],
        decisionGate: {
          enabled: true,
          provider: 'openrouter',
          openrouterApiKey: 'sk-or-test',
          openrouterModel: '~typesafe/jev-latest',
          threshold: 70,
        },
      },
    });
    const service = new OptimizationDomainService({ aiGateway, settings });
    const cfg = service.getOptimizationSettings();

    expect(cfg.enabled).toBe(true);
    expect(cfg.autoApply).toBe(true);
    expect(cfg.presetId).toBe('my-opt-preset');
    expect(cfg.minContentLength).toBe(15);
    expect(cfg.parallelCount).toBe(2);
    expect(cfg.systemPrompt).toBe('Custom system prompt');
    expect(cfg.userPromptTemplate).toBe('Polish:\n{{content}}');
    expect(cfg.decisionGate.endpoint).toBe('https://openrouter.ai/api/alpha/decisions');
    expect(cfg.decisionGate.apiKey).toBe('sk-or-test');
    expect(cfg.decisionGate.model).toBe('~typesafe/jev-latest');

    const res = await service.optimizeContent({
      messageId: 'ui-1',
      content: 'This content is definitely long enough to optimize.',
    });
    expect(res.status).toBe('ok');
    expect(res.candidates).toHaveLength(2);
    expect(aiGateway.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        presetOverride: expect.objectContaining({
          endpoint: 'https://openrouter.ai/api/alpha/decisions',
          apiKey: 'sk-or-test',
          model: '~typesafe/jev-latest',
        }),
      }),
    );

    service.dispose();
  });
});
