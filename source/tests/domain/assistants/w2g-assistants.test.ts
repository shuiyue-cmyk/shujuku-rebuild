import { describe, expect, it } from 'vitest';
import { createEmptySheet, deepCloneTableCatalog, type TableCatalog } from '../../../src/core/table-model';
import type {
  AiCompletionRequest,
  AiCompletionResult,
  IAiGateway,
  ITableDomain,
  ProfileSettingsState,
  SettingsSnapshot,
} from '../../../src/domain/contracts';
import {
  buildSupportSystemPrompt,
  computeCatalogFingerprint,
  listSupportKbTopics,
  mapSupportOfflineError,
  resolveSupportApiTarget,
  stripLookupTags,
  SupportAssistantService,
  TemplateAssistantService,
  VisualizerDomainService,
} from '../../../src/domain/assistants';

function sequenceGateway(replies: readonly string[]): { gateway: IAiGateway; requests: AiCompletionRequest[] } {
  const requests: AiCompletionRequest[] = [];
  let cursor = 0;
  const gateway: IAiGateway = {
    complete: async (request: AiCompletionRequest): Promise<AiCompletionResult> => {
      requests.push({ ...request, messages: request.messages.map((m) => ({ ...m })) });
      const content = replies[cursor] ?? replies[replies.length - 1] ?? '';
      cursor += 1;
      return {
        content, model: 'sup-model', protocol: 'openai', durationMs: 10, logId: `l${cursor}`,
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      };
    },
    testConnection: async () => ({ ok: true, latencyMs: 42, model: 'sup-model', reply: 'PONG-REPLY' }),
    fetchOpencodeGoUsage: async () => null,
    getCallLogs: () => [],
    clearCallLogs: () => {},
    dispose: () => {},
  };
  return { gateway, requests };
}

function fakeSettings(sections: Record<string, unknown>, apiPresets: ProfileSettingsState['apiPresets'] = []) {
  const profile: ProfileSettingsState = {
    version: 1,
    apiPresets,
    activeApiPresetId: '',
    featurePresetIds: {},
    autoFill: {
      enabled: true, updateFrequency: 1, floorThreshold: 0, tokenThreshold: 0,
      minResponseLength: 0, skipFloors: 0, batchSize: 5,
    },
    activeTemplatePresetName: '',
    tableUpdateLocks: {},
    specialIndexLocks: {},
    sections,
  };
  const snapshot: SettingsSnapshot = {
    version: 1,
    globalMeta: {
      version: 1, activeIsolationCode: '', isolationCodeList: [],
      summaryVectorIndexModeGlobal: false, plotEnabledGlobal: false, vectorMemoryConfigGlobal: null,
    },
    activeIsolationCode: '',
    profile,
    profiles: { default: profile },
    customTemplates: {},
    templatePresets: {},
    apiPresetRevision: 1,
    migratedFromLegacy: false,
  };
  return {
    load: async () => snapshot,
    getSnapshot: () => snapshot,
    getActiveProfile: () => profile,
    getActiveIsolationCode: () => '',
    withWrite: async () => ({ ok: true, persisted: true, snapshot }),
    resolveApiPreset: () => null,
    listApiPresets: () => apiPresets,
    upsertApiPreset: async () => ({ ok: true, persisted: true, snapshot }),
    deleteApiPreset: async () => ({ ok: true, persisted: true, snapshot }),
    switchIsolationCode: async () => ({ ok: true, persisted: true, snapshot }),
    listTemplatePresets: () => [],
    upsertTemplatePreset: async () => ({ ok: true, persisted: true, snapshot }),
    deleteTemplatePreset: async () => ({ ok: true, persisted: true, snapshot }),
    getActiveTemplateJson: () => '{}',
    subscribe: () => () => {},
    dispose: () => {},
  };
}

function baseCatalog(): TableCatalog {
  const chars = createEmptySheet({
    uid: 'sheet_characters', name: 'Characters', headers: ['row_id', 'Name', 'Role'], orderNo: 0,
    ddl: 'CREATE TABLE characters (row_id INTEGER PRIMARY KEY, name TEXT, role TEXT);',
  });
  chars.content.push(['1', 'Alice', 'Hero']);
  return {
    mate: {
      type: 'chatSheets',
      version: 1,
      updateConfigUiSentinel: -1,
      globalInjectionConfig: {
        readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
        wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
      },
    },
    sheet_characters: chars,
  } as TableCatalog;
}

function catalogWithSheets(sheets: Record<string, ReturnType<typeof createEmptySheet>>): TableCatalog {
  return {
    mate: {
      type: 'chatSheets',
      version: 1,
      updateConfigUiSentinel: -1,
      globalInjectionConfig: {
        readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
        wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
      },
    },
    ...sheets,
  } as unknown as TableCatalog;
}

describe('W2-G support assistant (P2-3, P2-4, P1-9/10/12 domain side)', () => {
  it('system prompt preserves intentional d681465c JPL technical clarity directive', () => {
    const prompt = buildSupportSystemPrompt(listSupportKbTopics());
    expect(prompt).toContain('回复遵循 JPL Publication 95-9(NASA-CR-198884)');
    expect(prompt).toContain('Knowledge base topic index:');
  });

  it('stripLookupTags removes bare and fenced JSON lookup blocks', () => {
    expect(stripLookupTags('{"lookup_topics": ["decision-recall"]}')).toBe('');
    expect(stripLookupTags('```json\n{"lookup_topics": ["x"]}\n```')).toBe('');
    expect(stripLookupTags('真实回答 <kb_lookup>decision-recall</kb_lookup>')).toBe('真实回答');
  });

  it('max lookup rounds forces a summary instead of returning raw lookup JSON', async () => {
    const { gateway } = sequenceGateway([
      '<kb_lookup>decision-recall</kb_lookup>',
      '{"lookup_topics": ["vector-crossfire"]}',
      '基于已查阅资料的最终总结回答。',
    ]);
    const service = new SupportAssistantService({ aiGateway: gateway, maxToolRounds: 1 });
    const result = await service.ask({ question: '如何配合 recall 与 vector？' });
    expect(result.ok).toBe(true);
    expect(result.reply).toContain('最终总结');
    expect(result.reply).not.toContain('lookup_topics');
    expect(result.consultedTopics).toContain('decision-recall');
    expect(result.rounds).toBeGreaterThanOrEqual(2);
    expect(result.apiLabel).toBeTruthy();
    expect(result.model).toBe('sup-model');
    service.dispose();
  });

  it('settingsOverride wins over a stale settings-domain snapshot (fresh-after-save)', async () => {
    const { gateway, requests } = sequenceGateway(['已查看诊断。']);
    const settings = fakeSettings({ support: { includeDiagnostics: false } });
    const service = new SupportAssistantService({ aiGateway: gateway, settings: settings as never });
    const result = await service.ask({
      question: '看下我的配置',
      diagnosticsProvider: () => ({ activeTables: 2, apiKey: 'sk-secret' }),
      settingsOverride: {
        apiSource: 'preset',
        apiPresetName: '',
        customApiConfig: {
          url: '', apiKey: '', model: '', customApiFormat: 'openai_compat', maxTokens: 4096, temperature: 0.3,
        },
        includeDiagnostics: true,
      },
    });
    expect(result.diagnosticsAttached).toBe(true);
    const userMsg = requests[0]?.messages.map((m) => m.content).join('\n') ?? '';
    expect(userMsg).toContain('"activeTables": 2');
    expect(userMsg).not.toContain('sk-secret');
    service.dispose();
  });

  it('testConnection returns aligned reply/note shapes without duplicated latency', async () => {
    const preset = {
      id: 'p1', name: 'Preset One', protocol: 'openai' as const, endpoint: 'https://api.example.com',
      apiKey: 'k', model: 'sup-model', stream: false, reasoningEffort: 'auto' as const,
      temperature: 0.3, maxTokens: 1000, contextLimitTokens: 0, maxConcurrency: 0, rateLimitRpm: 0,
      customHeaders: {}, extraPrompts: { scopeGuardTargets: [], safetyReviewTargets: [] },
    };
    const { gateway } = sequenceGateway(['unused']);
    const settings = fakeSettings(
      { support: { apiSource: 'preset', apiPresetName: 'Preset One' } },
      [preset],
    );
    const service = new SupportAssistantService({ aiGateway: gateway, settings: settings as never });
    const ok = await service.testConnection();
    expect(ok.ok).toBe(true);
    expect(ok.reply).toBe('PONG-REPLY');
    expect(ok.note).toBe('连接正常');
    expect(ok.elapsedMs).toBe(42);
    expect(ok.model).toBe('sup-model');

    const deadSettings = fakeSettings({ support: { apiSource: 'preset', apiPresetName: 'ghost' } }, [preset]);
    const deadService = new SupportAssistantService({ aiGateway: gateway, settings: deadSettings as never });
    const dead = await deadService.testConnection();
    expect(dead.ok).toBe(false);
    expect(dead.error).toContain('不存在');
    service.dispose();
    deadService.dispose();
  });

  it('resolveSupportApiTarget: dead preset name is not ready; offline error carries a tag', () => {
    const settings = {
      apiSource: 'preset' as const,
      apiPresetName: 'ghost',
      customApiConfig: {
        url: '', apiKey: '', model: '', customApiFormat: 'openai_compat' as const, maxTokens: 1, temperature: 0,
      },
      includeDiagnostics: false,
    };
    const dead = resolveSupportApiTarget(settings, () => null);
    expect(dead.ok).toBe(false);
    const live = resolveSupportApiTarget(
      { ...settings, apiPresetName: 'p1' },
      () => ({ name: 'Preset One', model: 'm1', endpoint: 'https://x' }),
    );
    expect(live.ok).toBe(true);

    const item = mapSupportOfflineError({ id: 7, timestamp: 100, message: 'boom' });
    expect(item.tag).toBe('运行日志');
  });
});

describe('W2-G template assistant concurrency & DDL strictness (P1-13, P2-9)', () => {
  it('add_sheet without row_id and DDL mismatches are hard errors', () => {
    const service = new TemplateAssistantService();
    const catalog = baseCatalog();

    const noRowId = service.compileProposal(catalog, [{
      kind: 'add_sheet', sheetKey: 'sheet_bad', sheetName: 'Bad', headers: ['id', 'Col'],
    }]);
    expect(noRowId.valid).toBe(false);
    expect(noRowId.errors.join(' ')).toContain('row_id');

    const wrongTable = service.compileProposal(catalog, [{
      kind: 'update_ddl', sheetKey: 'sheet_characters',
      ddl: 'CREATE TABLE something_else (row_id INTEGER PRIMARY KEY, name TEXT, role TEXT);',
    }]);
    expect(wrongTable.valid).toBe(false);
    expect(wrongTable.errors.join(' ')).toContain('physical table');

    const wrongCols = service.compileProposal(catalog, [{
      kind: 'update_ddl', sheetKey: 'sheet_characters',
      ddl: 'CREATE TABLE characters (row_id INTEGER PRIMARY KEY, name TEXT);',
    }]);
    expect(wrongCols.valid).toBe(false);
    expect(wrongCols.errors.join(' ')).toContain('columns');

    const wrongFirst = service.compileProposal(catalog, [{
      kind: 'update_ddl', sheetKey: 'sheet_characters',
      ddl: 'CREATE TABLE characters (id INTEGER PRIMARY KEY, name TEXT, role TEXT);',
    }]);
    expect(wrongFirst.valid).toBe(false);
    service.dispose();
  });

  it('applyCompiledProposal rejects stale previews after schema drift, accepts fresh ones', async () => {
    const catalog = baseCatalog();
    let current = deepCloneTableCatalog(catalog);
    const upserted: string[] = [];
    const tableDomain = {
      getCatalog: () => deepCloneTableCatalog(current),
      upsertSheet: async (sheetKey: string, sheet: never) => {
        upserted.push(sheetKey);
        current[sheetKey] = sheet as never;
        return { written: true, kind: 'delta', seq: 1, messageIndex: 0, serializedBytes: 1 };
      },
      dropSheet: async (sheetKey: string) => {
        delete current[sheetKey];
        return { written: true, kind: 'delta', seq: 1, messageIndex: 0, serializedBytes: 1 };
      },
      onTableUpdated: () => () => {},
    } as unknown as ITableDomain;

    const service = new TemplateAssistantService({ tableDomain });
    const compiled = service.compileProposal(catalog, [
      { kind: 'add_column', sheetKey: 'sheet_characters', columnName: 'Mood' },
    ]);
    expect(compiled.valid).toBe(true);
    expect(compiled.baseCatalogFingerprint).toBe(computeCatalogFingerprint(catalog));

    // Schema drifts after compile (auto-fill/other edit renames the sheet).
    const drifted = deepCloneTableCatalog(current);
    (drifted['sheet_characters'] as { name: string }).name = 'Renamed Elsewhere';
    current = drifted;

    const stale = await service.applyCompiledProposal(compiled);
    expect(stale.ok).toBe(false);
    expect(stale.error).toContain('changed');
    expect(upserted).toEqual([]);

    const fresh = service.compileProposal(current, [
      { kind: 'add_column', sheetKey: 'sheet_characters', columnName: 'Mood' },
    ]);
    const applied = await service.applyCompiledProposal(fresh);
    expect(applied.ok).toBe(true);
    expect(upserted).toContain('sheet_characters');
    service.dispose();
  });
});

describe('W2-G visualizer reorder rollback (P1-13)', () => {
  it('restores original orderNo values when a mid-batch upsert fails', async () => {
    const sheetA = createEmptySheet({ uid: 'sheet_a', name: 'A', headers: ['row_id'], orderNo: 0 });
    const sheetB = createEmptySheet({ uid: 'sheet_b', name: 'B', headers: ['row_id'], orderNo: 1 });
    const sheetC = createEmptySheet({ uid: 'sheet_c', name: 'C', headers: ['row_id'], orderNo: 2 });
    const catalog = catalogWithSheets({ sheet_a: sheetA, sheet_b: sheetB, sheet_c: sheetC });
    let current = deepCloneTableCatalog(catalog);
    let failArmed = true;
    const tableDomain = {
      getCatalog: () => deepCloneTableCatalog(current),
      onTableUpdated: () => () => {},
      upsertSheet: async (sheetKey: string, sheet: never) => {
        if (failArmed && sheetKey === 'sheet_c') {
          failArmed = false;
          throw new Error('simulated write failure');
        }
        current[sheetKey] = sheet as never;
        return { written: true, kind: 'delta', seq: 1, messageIndex: 0, serializedBytes: 1 };
      },
    } as unknown as ITableDomain;

    const visualizer = new VisualizerDomainService({ tableDomain });
    const result = await visualizer.reorderSheets(['sheet_b', 'sheet_c', 'sheet_a']);
    expect(result.ok).toBe(false);
    const after = visualizer.getCatalog();
    expect((after?.['sheet_a'] as { orderNo: number }).orderNo).toBe(0);
    expect((after?.['sheet_b'] as { orderNo: number }).orderNo).toBe(1);
    expect((after?.['sheet_c'] as { orderNo: number }).orderNo).toBe(2);
    visualizer.dispose();
  });
});
