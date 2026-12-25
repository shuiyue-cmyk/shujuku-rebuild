import { describe, expect, it, vi } from 'vitest';
import type {
  AiCompletionRequest,
  AiCompletionResult,
  IAiGateway,
  ISettingsDomain,
  ProfileSettingsState,
} from '@domain/contracts';
import { OptimizationDomainService } from '@domain/optimization';
import { OPENROUTER_DECISION_URL } from '@domain/recall/decision-api-client';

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
    expect(service.getOptimizationSettings().autoApply).toBe(true);
    expect(service.getOptimizationSettings().minContentLength).toBe(100);
    expect(service.getTokenSavingsSettings().enabled).toBe(false);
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
            content: '{"equivalent": true}',
            model: 'audit-m',
            protocol: 'openai',
            durationMs: 4,
            logId: 'a1',
          };
        }
        return {
          content: JSON.stringify({ text: 'Brief.' }),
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
        decisionGate: { enabled: true, provider: 'default_preset', timeoutMs: 2000 },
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
    expect(service.getCachedOriginal('msg-42')).toBe(original);
    expect(service.restoreCachedOriginal('msg-42')).toBe(original);

    const compResult = await service.compressChronicleEntries({
      entries: [{ rowId: 'row-1', text: 'Long chronicle entry text here.' }],
    });
    expect(compResult.status).toBe('ok');
    expect(compResult.compressedCount).toBe(1);
    expect(compResult.auditedCount).toBe(1);
    expect(compResult.savedChars).toBe(25);
    service.dispose();
  });

  it('cancelContentOptimization() cancels optimization WITHOUT calling stopAutoCompression()', async () => {
    let optStartedResolve: (() => void) | null = null;
    const optStarted = new Promise<void>((resolve) => {
      optStartedResolve = resolve;
    });

    const aiGateway = createMockAiGateway(
      (request) =>
        new Promise<AiCompletionResult>((_resolve, reject) => {
          if (request.namespace === 'content-replace') {
            optStartedResolve?.();
          }
          request.signal?.addEventListener('abort', () => {
            const err = new Error('stopped');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );

    const settings = createMockSettingsDomain({
      contentOptimizationSettings: { enabled: true, minLength: 5 },
      tokenSavings: { enabled: true, concurrency: 1 },
    });
    const service = new OptimizationDomainService({ aiGateway, settings });
    const stopCompSpy = vi.spyOn(service, 'stopAutoCompression');

    const optPromise = service.optimizeContent({
      messageId: 'cancel-1',
      content: 'Content long enough to optimize.',
      bypassGate: true,
    });
    await optStarted;
    service.cancelContentOptimization('user cancelled');

    const res = await optPromise;
    expect(res.status).toBe('aborted');
    expect(stopCompSpy).not.toHaveBeenCalled();
    service.dispose();
  });

  it('keeps parallelMode independent of parallelCount and calls openrouter DecisionApiClient directly', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          model: '~typesafe/jev-latest',
          answers: {
            quality: { choice: '好', probabilities: { 好: 0.85, 不好: 0.15 } },
          },
        }),
        { status: 200 },
      ),
    );
    const aiGateway = createMockAiGateway(async () => ({
      content: 'Polished via promptGroup.',
      model: 'opt-model',
      protocol: 'openai',
      durationMs: 3,
      logId: 'opt-ui',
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
          { role: 'assistant', content: 'Ready.' },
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
    const service = new OptimizationDomainService({ aiGateway, settings, fetchFn: fetchMock });
    const cfg = service.getOptimizationSettings();

    expect(cfg.parallelMode).toBe(true);
    expect(cfg.parallelCount).toBe(1); // MUST remain 1!
    expect(cfg.decisionGate.endpoint).toBe(OPENROUTER_DECISION_URL);

    const res = await service.optimizeContent({
      messageId: 'ui-1',
      content: 'This content is definitely long enough to optimize.',
    });
    expect(res.status).toBe('ok');
    expect(res.candidates).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(OPENROUTER_DECISION_URL);
    expect(aiGateway.complete).toHaveBeenCalledTimes(1);
    const optReq = vi.mocked(aiGateway.complete).mock.calls[0]?.[0];
    expect(optReq?.messages.some(m => m.role === 'assistant')).toBe(true);

    service.dispose();
  });
});
