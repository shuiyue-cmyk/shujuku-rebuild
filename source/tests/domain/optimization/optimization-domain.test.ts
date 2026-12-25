import { describe, expect, it, vi } from 'vitest';
import type {
  AiCompletionRequest,
  AiCompletionResult,
  ApiPresetConfig,
  IAiGateway,
  ISettingsDomain,
  ProfileSettingsState,
} from '@domain/contracts';
import {
  OptimizationDomainService,
  computeAutoOptimizationContentHash,
  type OptimizationIdbDatabaseLike,
  type OptimizationIdbObjectStoreLike,
  type OptimizationIdbRequestLike,
  type OptimizationIndexedDbFactoryLike,
} from '@domain/optimization';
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

function createMockSettingsDomain(
  sections: Record<string, unknown>,
  presets: readonly { readonly id: string; readonly name: string }[] = [],
): ISettingsDomain {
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
    listApiPresets: vi.fn(() => presets as unknown as ApiPresetConfig[]),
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
          content: JSON.stringify({
            optimizations: [
              {
                type: 'replace',
                original: 'a draft message that needs polishing.',
                plan: 'tighten',
                optimized: 'a polished message.',
              },
            ],
            summary: 'tighten',
          }),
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
    expect(optResult.appliedCount).toBe(1);
    expect(optResult.selectedContent).toBe('This is a polished message.');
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
      content: JSON.stringify({
        optimizations: [
          { type: 'replace', original: 'definitely long enough', plan: 'tighten', optimized: 'polished' },
        ],
        summary: 'tighten',
      }),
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

  it('isolates cached originals by chatId across chat switches (W2-E P0-5)', async () => {
    const aiGateway = createMockAiGateway(async (request) => {
      const allText = request.messages.map(m => m.content).join('\n');
      const patch = allText.includes('draft')
        ? { original: 'draft', optimized: 'polished' }
        : { original: 'polished', optimized: 'shiny' };
      return {
        content: JSON.stringify({ optimizations: [{ type: 'replace', ...patch, plan: 'x' }] }),
        model: 'opt-m',
        protocol: 'openai',
        durationMs: 1,
        logId: 'chat-iso',
      };
    });
    const settings = createMockSettingsDomain({
      contentOptimizationSettings: { enabled: true, minContentLength: 5, retryCount: 1 },
    });
    const service = new OptimizationDomainService({ aiGateway, settings });

    const originalA = 'Alpha draft text that needs polish.';
    const resA = await service.optimizeContent({ messageId: '0', chatId: 'chatA', content: originalA, bypassGate: true });
    expect(resA.status).toBe('ok');
    expect(service.getLastOptimizedChatId()).toBe('chatA');
    expect(service.getCachedOriginal('0', 'chatA')).toBe(originalA);
    // Chat B must NEVER see Chat A's original at the same floor.
    expect(service.getCachedOriginal('0', 'chatB')).toBeNull();

    // Optimizing the already-optimized text must not overwrite chat A's base (P1-1).
    const resA2 = await service.optimizeContent({
      messageId: '0',
      chatId: 'chatA',
      content: resA.selectedContent ?? '',
      bypassGate: true,
    });
    expect(resA2.status).toBe('ok');
    expect(service.getCachedOriginal('0', 'chatA')).toBe(originalA);

    // Bare-floor lookups follow the current chat after a switch.
    service.handleChatChanged('chatB');
    expect(service.getCachedOriginal('0')).toBeNull();
    service.handleChatChanged('chatA');
    expect(service.getCachedOriginal('0')).toBe(originalA);
    service.dispose();
  });

  it('canonicalizes preset NAME refs to ids before gateway calls (W2-E P0-8)', async () => {
    const seenPresetIds: Array<string | undefined> = [];
    const aiGateway = createMockAiGateway(async (request) => {
      seenPresetIds.push(request.presetId);
      return {
        content: JSON.stringify({
          optimizations: [{ type: 'replace', original: 'draft', plan: 'x', optimized: 'polished' }],
        }),
        model: 'opt-m',
        protocol: 'openai',
        durationMs: 1,
        logId: 'preset-name',
      };
    });
    const settings = createMockSettingsDomain(
      {
        contentOptimizationSettings: {
          enabled: true,
          minContentLength: 5,
          retryCount: 1,
          apiPreset: 'Polish Preset', // UI stores the NAME
        },
      },
      [
        { id: 'preset_other', name: 'Other Preset' },
        { id: 'preset_polish_1', name: 'Polish Preset' },
      ],
    );
    const service = new OptimizationDomainService({ aiGateway, settings });
    const res = await service.optimizeContent({
      messageId: 'm1',
      chatId: 'chatA',
      content: 'A draft needing polish.',
      bypassGate: true,
    });
    expect(res.status).toBe('ok');
    expect(seenPresetIds).toContain('preset_polish_1');
    expect(seenPresetIds).not.toContain('Polish Preset');
    service.dispose();
  });

  it('testMode optimizes even while the feature toggle is disabled (P1-8)', async () => {
    const aiGateway = createMockAiGateway(async () => ({
      content: JSON.stringify({
        optimizations: [{ type: 'replace', original: 'draft', plan: 'x', optimized: 'polished' }],
      }),
      model: 'opt-m',
      protocol: 'openai',
      durationMs: 1,
      logId: 'test-mode',
    }));
    const settings = createMockSettingsDomain({
      contentOptimizationSettings: { enabled: false, minContentLength: 100 },
    });
    const service = new OptimizationDomainService({ aiGateway, settings });
    const res = await service.optimizeContent({
      messageId: '__test__',
      content: 'short draft text',
      testMode: true,
    });
    expect(res.status).toBe('ok');
    expect(res.selectedContent).toBe('short polished text');
    expect(service.getCachedOriginal('__test__')).toBeNull();
    service.dispose();
  });

  it('compressChronicleEntries compresses only changed rows and fires the sync hook (P1-2/P1-3)', async () => {
    const compressionCalls: string[] = [];
    const aiGateway = createMockAiGateway(async (request) => {
      if (request.messages[0]?.content.includes('独立的文本保真复核员')) {
        return {
          content: '{"equivalent": true}',
          model: 'audit-m',
          protocol: 'openai',
          durationMs: 1,
          logId: 'a1',
        };
      }
      compressionCalls.push(request.messages[1]?.content ?? '');
      return {
        content: JSON.stringify({ text: 'Brief.' }),
        model: 'comp-m',
        protocol: 'openai',
        durationMs: 1,
        logId: 'c1',
      };
    });
    const settings = createMockSettingsDomain({
      tokenSavings: { enabled: true, autoChronicle: true, concurrency: 1, compressionPreset: 'comp-p', auditPreset: 'audit-p' },
    });
    const hookCalls: number[] = [];
    const service = new OptimizationDomainService({
      aiGateway,
      settings,
      onChronicleCompressed: info => {
        hookCalls.push(info.outputs.length);
      },
    });

    const result = await service.compressChronicleEntries({
      entries: [
        { rowId: 'r1', text: 'unchanged history row text' },
        { rowId: 'r2', text: 'freshly written long row text' },
      ],
      changedFrom: [
        { rowId: 'r1', text: 'unchanged history row text' },
        { rowId: 'r2', text: 'previous short version' },
      ],
      currentTextByRowId: { r2: 'freshly written long row text' },
    });

    expect(result.status).toBe('ok');
    expect(result.processedCount).toBe(1);
    expect(result.outputs).toEqual([{ rowId: 'r2', compressedText: 'Brief.', auditPassed: true }]);
    expect(compressionCalls).toHaveLength(1);
    expect(compressionCalls[0]).toContain('freshly written');
    expect(hookCalls).toEqual([1]);
    service.dispose();
  });
});

// ─── W7-A #30 IndexedDB persistence + SHA-256 dedup ─────────────────────────

function createFakeIdbRequest<T>(result: T, fireUpgrade = false): OptimizationIdbRequestLike<T> {
  const request: OptimizationIdbRequestLike<T> = {
    result,
    error: null,
    onsuccess: null,
    onerror: null,
  };
  queueMicrotask((): void => {
    if (fireUpgrade) request.onupgradeneeded?.();
    request.onsuccess?.();
  });
  return request;
}

function createFakeIndexedDb(): OptimizationIndexedDbFactoryLike {
  const databases = new Map<string, Map<string, Map<string, unknown>>>();

  const storesFor = (dbName: string): Map<string, Map<string, unknown>> => {
    let stores = databases.get(dbName);
    if (!stores) {
      stores = new Map<string, Map<string, unknown>>();
      databases.set(dbName, stores);
    }
    return stores;
  };
  const storeFor = (dbName: string, storeName: string): Map<string, unknown> => {
    const stores = storesFor(dbName);
    let store = stores.get(storeName);
    if (!store) {
      store = new Map<string, unknown>();
      stores.set(storeName, store);
    }
    return store;
  };

  return {
    open: (name: string): OptimizationIdbRequestLike<OptimizationIdbDatabaseLike> => {
      const dbName = name;
      storesFor(dbName);
      const db: OptimizationIdbDatabaseLike = {
        createObjectStore: (storeName: string): unknown => {
          storeFor(dbName, storeName);
          return {};
        },
        transaction: (storeName: string): { objectStore: (name: string) => OptimizationIdbObjectStoreLike } => ({
          objectStore: (): OptimizationIdbObjectStoreLike => {
            const backing = storeFor(dbName, storeName);
            return {
              put: (value: unknown): OptimizationIdbRequestLike<unknown> => {
                const key = (value as { readonly key: string }).key;
                backing.set(key, value);
                return createFakeIdbRequest<unknown>(value);
              },
              get: (key: string): OptimizationIdbRequestLike<unknown> =>
                createFakeIdbRequest<unknown>(backing.get(key) ?? null),
              delete: (key: string): OptimizationIdbRequestLike<unknown> => {
                backing.delete(key);
                return createFakeIdbRequest<unknown>(undefined);
              },
              getAllKeys: (): OptimizationIdbRequestLike<readonly string[]> =>
                createFakeIdbRequest<readonly string[]>(Array.from(backing.keys())),
            };
          },
        }),
      };
      return createFakeIdbRequest<OptimizationIdbDatabaseLike>(db, true);
    },
  };
}

describe('W7-A #30 persistent originals (IndexedDB) + post-MVU-strip SHA-256 dedup', () => {
  it('computeAutoOptimizationContentHash is SHA-256 of MVU-stripped content', () => {
    expect(computeAutoOptimizationContentHash('abc'))
      .toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(computeAutoOptimizationContentHash('abc<UpdateVariable>x=1</UpdateVariable>'))
      .toBe(computeAutoOptimizationContentHash('abc'));
    expect(computeAutoOptimizationContentHash('abc<JSONPatch>未闭合尾巴'))
      .toBe(computeAutoOptimizationContentHash('abc'));
    expect(computeAutoOptimizationContentHash('abd'))
      .not.toBe(computeAutoOptimizationContentHash('abc'));
  });

  it('persists originals to IndexedDB so a fresh service (TT refresh) still finds the baseline', async () => {
    const fakeIdb = createFakeIndexedDb();
    const aiGateway = createMockAiGateway(async (request) => {
      const allText = request.messages.map(m => m.content).join('\n');
      const patch = allText.includes('draft')
        ? { original: 'draft', optimized: 'polished' }
        : { original: 'polished', optimized: 'shiny' };
      return {
        content: JSON.stringify({ optimizations: [{ type: 'replace', ...patch, plan: 'x' }] }),
        model: 'opt-m',
        protocol: 'openai',
        durationMs: 1,
        logId: 'persist-1',
      };
    });
    const settings = createMockSettingsDomain({
      contentOptimizationSettings: { enabled: true, minContentLength: 5, retryCount: 1 },
    });

    const first = new OptimizationDomainService({ aiGateway, settings, indexedDB: fakeIdb });
    const original = 'Alpha draft text needing polish.';
    const res = await first.optimizeContent({
      messageId: '0',
      chatId: 'chatA',
      content: original,
      bypassGate: true,
    });
    expect(res.status).toBe('ok');
    await first.whenPersistenceIdle();
    first.dispose();

    // Simulated refresh: brand-new service instance, empty memory LRU.
    const second = new OptimizationDomainService({ aiGateway, settings, indexedDB: fakeIdb });
    expect(second.getCachedOriginal('0', 'chatA')).toBeNull();
    expect(await second.getCachedOriginalAsync('0', 'chatA')).toBe(original);
    expect(second.getCachedOriginal('0', 'chatA')).toBe(original);
    expect(await second.getCachedOriginalAsync('0', 'chatB')).toBeNull();

    // Re-optimizing the already-optimized text must not overwrite the persisted baseline.
    const res2 = await second.optimizeContent({
      messageId: '0',
      chatId: 'chatA',
      content: res.selectedContent ?? '',
      bypassGate: true,
    });
    expect(res2.status).toBe('ok');
    expect(second.getCachedOriginal('0', 'chatA')).toBe(original);
    second.dispose();
  });

  it('falls back to the in-memory LRU when IndexedDB is unavailable (indexedDB: null)', async () => {
    const aiGateway = createMockAiGateway(async () => ({
      content: JSON.stringify({
        optimizations: [{ type: 'replace', original: 'draft', plan: 'x', optimized: 'polished' }],
      }),
      model: 'opt-m',
      protocol: 'openai',
      durationMs: 1,
      logId: 'persist-2',
    }));
    const settings = createMockSettingsDomain({
      contentOptimizationSettings: { enabled: true, minContentLength: 5, retryCount: 1 },
    });
    const service = new OptimizationDomainService({ aiGateway, settings, indexedDB: null });
    const res = await service.optimizeContent({
      messageId: 'm1',
      chatId: 'chatA',
      content: 'A draft needing polish.',
      bypassGate: true,
    });
    expect(res.status).toBe('ok');
    expect(service.getCachedOriginal('m1', 'chatA')).toBe('A draft needing polish.');
    expect(await service.getCachedOriginalAsync('m1', 'chatA')).toBe('A draft needing polish.');
    await service.whenPersistenceIdle();
    service.dispose();
  });

  it('auto dedup skips identical post-write content (incl. MVU-appended), manual re-optimize always runs', async () => {
    const fakeIdb = createFakeIndexedDb();
    let calls = 0;
    const aiGateway = createMockAiGateway(async (request) => {
      calls += 1;
      const allText = request.messages.map(m => m.content).join('\n');
      const patch = allText.includes('draft')
        ? { original: 'draft', optimized: 'polished' }
        : { original: 'polished', optimized: 'shiny' };
      return {
        content: JSON.stringify({ optimizations: [{ type: 'replace', ...patch, plan: 'x' }] }),
        model: 'opt-m',
        protocol: 'openai',
        durationMs: 1,
        logId: `dedup-${calls}`,
      };
    });
    const settings = createMockSettingsDomain({
      contentOptimizationSettings: { enabled: true, minContentLength: 5, retryCount: 1 },
    });
    const service = new OptimizationDomainService({ aiGateway, settings, indexedDB: fakeIdb });

    const first = await service.optimizeContent({
      messageId: '3',
      chatId: 'chatA',
      content: 'A draft needing polish.',
      automatic: true,
    });
    expect(first.status).toBe('ok');
    expect(first.selectedContent).toBe('A polished needing polish.');
    expect(calls).toBe(1);

    // Duplicate automatic event with the written-back content: skipped, no model call.
    const dup = await service.optimizeContent({
      messageId: '3',
      chatId: 'chatA',
      content: first.selectedContent ?? '',
      automatic: true,
    });
    expect(dup.status).toBe('skipped_by_gate');
    expect(dup.gateOutcome?.reason).toBe('duplicate_auto_optimization');
    expect(calls).toBe(1);

    // Same prose with an MVU block appended afterwards: fingerprint unchanged, still skipped.
    const dupMvu = await service.optimizeContent({
      messageId: '3',
      chatId: 'chatA',
      content: `${first.selectedContent ?? ''}\n<UpdateVariable>gold=5</UpdateVariable>`,
      automatic: true,
    });
    expect(dupMvu.status).toBe('skipped_by_gate');
    expect(calls).toBe(1);

    // Manual re-optimize always runs.
    const manual = await service.optimizeContent({
      messageId: '3',
      chatId: 'chatA',
      content: first.selectedContent ?? '',
      bypassGate: true,
    });
    expect(manual.status).toBe('ok');
    expect(manual.selectedContent).toBe('A shiny needing polish.');
    expect(calls).toBe(2);

    // Changed content runs again even in automatic mode.
    const changed = await service.optimizeContent({
      messageId: '3',
      chatId: 'chatA',
      content: 'Another draft appeared here.',
      automatic: true,
    });
    expect(changed.status).toBe('ok');
    expect(calls).toBe(3);

    await service.whenPersistenceIdle();
    service.dispose();

    // Dedup survives a restart via the persisted processed hash.
    const second = new OptimizationDomainService({ aiGateway, settings, indexedDB: fakeIdb });
    const afterRestart = await second.optimizeContent({
      messageId: '3',
      chatId: 'chatA',
      content: changed.selectedContent ?? '',
      automatic: true,
    });
    expect(afterRestart.status).toBe('skipped_by_gate');
    expect(calls).toBe(3);
    second.dispose();
  });

  it('wires constructor templateEval (seed <if>) into optimization prompts', async () => {
    const seen: string[] = [];
    const aiGateway = createMockAiGateway(async (request) => {
      seen.push(request.messages.map(m => m.content).join('\n'));
      return {
        content: JSON.stringify({
          optimizations: [{ type: 'replace', original: 'draft', plan: 'x', optimized: 'polished' }],
        }),
        model: 'opt-m',
        protocol: 'openai',
        durationMs: 1,
        logId: 'tpl-1',
      };
    });
    const settings = createMockSettingsDomain({
      contentOptimizationSettings: {
        enabled: true,
        minContentLength: 5,
        retryCount: 1,
        promptGroup: [
          { role: 'system', content: '助手' },
          { role: 'user', content: '状态=<if seed="战斗">FIGHT<else>PEACE</if> 正文：$CONTENT' },
        ],
      },
    });
    const service = new OptimizationDomainService({
      aiGateway,
      settings,
      indexedDB: null,
      templateEval: { seedContent: '主角进入战斗状态' },
    });
    const res = await service.optimizeContent({
      messageId: 'm1',
      content: 'A draft needing polish.',
      bypassGate: true,
    });
    expect(res.status).toBe('ok');
    expect(seen.join('\n')).toContain('状态=FIGHT');
    expect(seen.join('\n')).not.toContain('PEACE');
    service.dispose();
  });

  it('restores persisted originals asynchronously after refresh', async () => {
    const fakeIdb = createFakeIndexedDb();
    const gateway = createMockAiGateway(async () => ({
      content: JSON.stringify({
        optimizations: [{ type: 'replace', original: 'draft', plan: 'x', optimized: 'polished' }],
      }),
      model: 'opt-m',
      protocol: 'openai',
      durationMs: 1,
      logId: 'restore-idb',
    }));
    const settings = createMockSettingsDomain({
      contentOptimizationSettings: { enabled: true, minContentLength: 5, retryCount: 1 },
    });
    const original = 'Delta draft text needing polish.';

    const first = new OptimizationDomainService({ aiGateway: gateway, settings, indexedDB: fakeIdb });
    await first.optimizeContent({ messageId: '1', chatId: 'chatR', content: original, bypassGate: true });
    await first.whenPersistenceIdle();
    first.dispose();

    const second = new OptimizationDomainService({ aiGateway: gateway, settings, indexedDB: fakeIdb });
    expect(await second.restoreCachedOriginalAsync('1', 'chatR')).toBe(original);
    await second.whenPersistenceIdle();
    expect(await second.getCachedOriginalAsync('1', 'chatR')).toBeNull();
    second.dispose();
  });
});

