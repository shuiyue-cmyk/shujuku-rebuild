import { describe, expect, it, vi } from 'vitest';
import type { IHostGateway } from '../../../src/core/contracts';
import {
  LEGACY_SETTINGS_NAMESPACE,
  SettingsStorageBridge,
  VNEXT_SETTINGS_NAMESPACE,
} from '../../../src/infra/host/storage-bridge';
import {
  LEGACY_STORAGE_KEY_GLOBAL_META,
  LEGACY_STORAGE_KEY_TEMPLATE_PRESETS,
  getLegacyProfileSettingsKey,
  getLegacyProfileTemplateKey,
} from '../../../src/infra/migration/legacy-types';
import {
  DEFAULT_TABLE_TEMPLATE_JSON,
  SettingsDomainService,
  createDefaultApiPreset,
  createDefaultAutoFillSettings,
} from '../../../src/domain/settings';
import { normalizeLockBucket } from '../../../src/domain/table';
import { createEmptySheet } from '../../../src/core/table-model';

function createMockHost(extensionSettings: Record<string, unknown> | null): IHostGateway {
  return {
    isHostReady: () => true,
    getChat: () => [],
    getChatLength: () => 0,
    getChatId: () => 'chat-1',
    getCharacterId: () => 'char-1',
    getUserName: () => 'User',
    getPersonaDescription: () => '',
    getCurrentCharacter: () => null,
    getExtensionSettings: () => extensionSettings,
    saveSettingsDebounced: vi.fn(),
    saveChat: async () => true,
    beginCoalescedSaveWindow: () => async () => {},
    onPostChatSave: () => () => {},
    setChatMessages: async () => true,
    deleteLastMessage: async () => true,
    stopGeneration: () => {},
    getRequestHeaders: () => ({}),
    onHostEvent: () => () => {},
    emitHostEvent: () => {},
    isWorldbookAvailable: () => false,
    listWorldbooks: async () => [],
    resolveRawWorldbookName: async () => null,
    getCharacterWorldbookBinding: async () => ({ primary: null, additional: [] }),
    getWorldbookEntries: async () => [],
    setWorldbookEntries: async () => true,
    createWorldbookEntries: async () => true,
    deleteWorldbookEntries: async () => true,
    dispose: () => {},
  };
}

describe('SettingsDomainService', () => {
  it('migrates legacy settings on first boot without modifying legacy namespace', async () => {
    const legacyNamespace: Record<string, unknown> = {
      [LEGACY_STORAGE_KEY_GLOBAL_META]: JSON.stringify({
        version: 1,
        activeIsolationCode: 'story-a',
        isolationCodeList: ['story-a', 'story-b'],
        plotEnabledGlobal: false,
        summaryVectorIndexModeGlobal: true,
        vectorMemoryConfigGlobal: { provider: 'local' },
      }),
      [getLegacyProfileSettingsKey('')]: JSON.stringify({
        apiPresets: [
          {
            id: 'legacy_default',
            name: 'Legacy Default',
            apiUrl: 'https://legacy-default.example.com/v1',
            apiKey: 'sk-def',
            model: 'gpt-4o-mini',
            max_tokens: 1024,
          },
        ],
        activeApiPresetId: 'legacy_default',
        worldbookConfig: { enabled: true, depth: 4 },
      }),
      [getLegacyProfileSettingsKey('story-a')]: JSON.stringify({
        apiPresets: [
          {
            id: 'legacy_a',
            name: 'Story A Model',
            apiUrl: 'https://story-a.example.com/v1',
            apiKey: 'sk-a',
            model: 'claude-sonnet-4',
            provider: 'claude',
            scopeGuardPrompt: { fill: true, plot: true },
          },
        ],
        activeApiPresetId: 'legacy_a',
        featurePresetIds: { plot: 'legacy_a' },
        autoUpdateEnabled: false,
        autoUpdateThreshold: 5,
        tableUpdateLocks: {
          'chat-1': {
            sheet_0: { v: 2, rowIds: ['r1'], colNames: ['name'], cells: [['r1', 'name']] },
          },
        },
        specialIndexLocks: { sheet_0: true },
        plotSettings: { autoRun: true },
        continuationConfig: { maxTurns: 3 },
      }),
      [getLegacyProfileTemplateKey('story-a')]: '{"sheets":["legacy_tpl_a"]}',
      [LEGACY_STORAGE_KEY_TEMPLATE_PRESETS]: JSON.stringify({
        PresetOne: {
          name: 'PresetOne',
          templateJson: '{"sheets":["preset_one"]}',
          updatedAt: 1700000100000,
        },
      }),
    };

    const legacySnapshotBefore = JSON.stringify(legacyNamespace);
    const extSettings: Record<string, unknown> = {
      [LEGACY_SETTINGS_NAMESPACE]: legacyNamespace,
    };

    const bridge = new SettingsStorageBridge({ host: createMockHost(extSettings) });
    const service = new SettingsDomainService({ storageBridge: bridge });

    const snapshot = await service.load();

    expect(snapshot.migratedFromLegacy).toBe(true);
    expect(snapshot.activeIsolationCode).toBe('story-a');
    expect(snapshot.globalMeta.plotEnabledGlobal).toBe(false);
    expect(snapshot.globalMeta.summaryVectorIndexModeGlobal).toBe(true);
    expect(snapshot.globalMeta.isolationCodeList).toEqual(['story-a', 'story-b']);
    expect(snapshot.globalMeta.vectorMemoryConfigGlobal).toEqual({
      provider: 'local',
      summaryIndexV2WriteEnabled: true,
    });

    // Migrated API presets & locks & autoFill
    expect(snapshot.profile.apiPresets).toHaveLength(1);
    expect(snapshot.profile.apiPresets[0]?.endpoint).toBe('https://story-a.example.com/v1');
    expect(snapshot.profile.apiPresets[0]?.protocol).toBe('anthropic');
    expect(snapshot.profile.apiPresets[0]?.extraPrompts.scopeGuardTargets).toEqual(['fill', 'plot']);
    expect(snapshot.profile.autoFill.enabled).toBe(false);
    expect(snapshot.profile.autoFill.floorThreshold).toBe(5);
    expect(snapshot.profile.tableUpdateLocks['chat-1']?.['sheet_0']).toEqual({
      v: 2,
      rowIds: ['r1'],
      colNames: ['name'],
      cells: [['r1', 'name']],
    });
    expect(snapshot.profile.specialIndexLocks['sheet_0']).toBe(true);

    // Unknown domain sections preserved losslessly
    expect(snapshot.profile.sections['plotSettings']).toEqual({ autoRun: true });
    expect(snapshot.profile.sections['continuationConfig']).toEqual({ maxTurns: 3 });
    expect(snapshot.profiles['']?.sections['worldbookConfig']).toEqual({ enabled: true, depth: 4 });

    // Templates migrated
    expect(snapshot.customTemplates['story-a']).toBe('{"sheets":["legacy_tpl_a"]}');
    expect(snapshot.templatePresets['PresetOne']?.templateJson).toBe('{"sheets":["preset_one"]}');
    expect(service.getActiveTemplateJson()).toBe('{"sheets":["legacy_tpl_a"]}');

    // Written under vnext namespace
    expect(extSettings[VNEXT_SETTINGS_NAMESPACE]).toBeDefined();

    // Legacy namespace strictly untouched
    expect(JSON.stringify(extSettings[LEGACY_SETTINGS_NAMESPACE])).toBe(legacySnapshotBefore);
  });

  it('returns fresh defaults when neither vnext nor legacy settings exist', async () => {
    const extSettings: Record<string, unknown> = {};
    const bridge = new SettingsStorageBridge({ host: createMockHost(extSettings) });
    const service = new SettingsDomainService({ storageBridge: bridge });

    const snapshot = await service.load();
    expect(snapshot.migratedFromLegacy).toBe(false);
    expect(snapshot.activeIsolationCode).toBe('');
    expect(snapshot.profile.apiPresets).toEqual([]);
    expect(extSettings[VNEXT_SETTINGS_NAMESPACE]).toBeUndefined();
  });

  it('serializes concurrent withWrite calls without lost updates', async () => {
    const extSettings: Record<string, unknown> = {};
    const realBridge = new SettingsStorageBridge({ host: createMockHost(extSettings) });
    const writeSpy = vi.spyOn(realBridge, 'writeVnextSettings').mockImplementation(async data => {
      await new Promise(resolve => setTimeout(resolve, Math.random() * 8));
      extSettings[VNEXT_SETTINGS_NAMESPACE] = data;
      return true;
    });

    const service = new SettingsDomainService({ storageBridge: realBridge });
    await service.load();

    const results = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        service.withWrite(draft => {
          draft.profiles['']!.sections[`key_${idx}`] = idx;
          draft.customTemplates[`slot_${idx}`] = `tpl_${idx}`;
        }),
      ),
    );

    expect(results.every(r => r.ok && r.persisted)).toBe(true);
    expect(writeSpy).toHaveBeenCalledTimes(10);

    const finalSnapshot = service.getSnapshot();
    for (let i = 0; i < 10; i += 1) {
      expect(finalSnapshot.profile.sections[`key_${i}`]).toBe(i);
      expect(finalSnapshot.customTemplates[`slot_${i}`]).toBe(`tpl_${i}`);
    }
    // Non-preset writes must NOT bump apiPresetRevision
    expect(finalSnapshot.apiPresetRevision).toBe(0);
  });

  it('rolls back in-memory snapshot and skips notifications when persistence fails', async () => {
    const extSettings: Record<string, unknown> = {};
    const bridge = new SettingsStorageBridge({ host: createMockHost(extSettings) });
    const service = new SettingsDomainService({ storageBridge: bridge });
    await service.load();

    const listener = vi.fn();
    service.subscribe(listener);

    // Seed valid preset first
    const okRes = await service.upsertApiPreset(
      createDefaultApiPreset({ id: 'p1', name: 'Initial', endpoint: 'https://initial.example.com' }),
    );
    expect(okRes.ok).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    const revBefore = service.getSnapshot().apiPresetRevision;
    expect(revBefore).toBe(1);

    // Simulate writeVnextSettings returning false
    vi.spyOn(bridge, 'writeVnextSettings').mockResolvedValueOnce(false);
    const failFalse = await service.upsertApiPreset(
      createDefaultApiPreset({ id: 'p2', name: 'ShouldRollback' }),
    );
    expect(failFalse.ok).toBe(false);
    expect(failFalse.persisted).toBe(false);
    expect(service.listApiPresets().map(p => p.id)).toEqual(['p1']);
    expect(service.getSnapshot().apiPresetRevision).toBe(revBefore);
    expect(listener).toHaveBeenCalledTimes(1);

    // Simulate writeVnextSettings throwing
    vi.spyOn(bridge, 'writeVnextSettings').mockRejectedValueOnce(new Error('disk full'));
    const failThrow = await service.upsertApiPreset(
      createDefaultApiPreset({ id: 'p3', name: 'ShouldRollbackToo' }),
    );
    expect(failThrow.ok).toBe(false);
    expect(failThrow.persisted).toBe(false);
    expect(failThrow.error).toContain('disk full');
    expect(service.listApiPresets().map(p => p.id)).toEqual(['p1']);
    expect(service.getSnapshot().apiPresetRevision).toBe(revBefore);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('rejects reserved isolation codes and deduplicates/caps history at 20', async () => {
    const extSettings: Record<string, unknown> = {};
    const bridge = new SettingsStorageBridge({ host: createMockHost(extSettings) });
    const service = new SettingsDomainService({ storageBridge: bridge });
    await service.load();

    const r1 = await service.switchIsolationCode('default');
    expect(r1.ok).toBe(false);
    const r2 = await service.switchIsolationCode('DEFAULT');
    expect(r2.ok).toBe(false);
    const r3 = await service.switchIsolationCode('__default__');
    expect(r3.ok).toBe(false);
    expect(service.getActiveIsolationCode()).toBe('');

    for (let i = 1; i <= 25; i += 1) {
      const res = await service.switchIsolationCode(`iso_${i}`);
      expect(res.ok).toBe(true);
    }

    const history = service.getSnapshot().globalMeta.isolationCodeList;
    expect(history).toHaveLength(20);
    expect(history[0]).toBe('iso_25');
    expect(history).not.toContain('iso_1');

    // Re-switching to existing entry moves it to front without duplicates
    await service.switchIsolationCode('iso_10');
    const deduped = service.getSnapshot().globalMeta.isolationCodeList;
    expect(deduped).toHaveLength(20);
    expect(deduped[0]).toBe('iso_10');
    expect(deduped.filter(x => x === 'iso_10')).toHaveLength(1);

    // Switching back to '' is allowed
    const back = await service.switchIsolationCode('');
    expect(back.ok).toBe(true);
    expect(service.getActiveIsolationCode()).toBe('');
  });

  it('manages template presets, API presets, subscribers, unsubscribe, and dispose', async () => {
    let nowMs = 1700000000000;
    const extSettings: Record<string, unknown> = {};
    const bridge = new SettingsStorageBridge({ host: createMockHost(extSettings) });
    const service = new SettingsDomainService({
      storageBridge: bridge,
      clock: { now: () => nowMs },
    });
    await service.load();

    const received: number[] = [];
    const unsubscribe = service.subscribe(snap => received.push(snap.apiPresetRevision));
    service.subscribe(() => {
      throw new Error('noisy listener');
    });

    await service.upsertApiPreset(createDefaultApiPreset({ id: 'p1', name: 'One' }));
    expect(service.resolveApiPreset()?.id).toBe('p1');
    expect(received).toEqual([1]);

    nowMs = 1700000005000;
    const tplRes = await service.upsertTemplatePreset({
      name: 'MainTpl',
      templateJson: '{"sheets":["main"]}',
      updatedAt: 0,
    });
    expect(tplRes.ok).toBe(true);
    expect(service.listTemplatePresets()).toHaveLength(1);
    expect(service.listTemplatePresets()[0]?.updatedAt).toBe(1700000005000);

    await service.withWrite(draft => {
      draft.profiles['']!.activeTemplatePresetName = 'MainTpl';
    });
    expect(service.getActiveTemplateJson()).toBe('{"sheets":["main"]}');
    expect(service.getActiveTemplateJson('{"sheets":["chat"]}')).toBe('{"sheets":["chat"]}');

    await service.deleteTemplatePreset('MainTpl');
    expect(service.listTemplatePresets()).toHaveLength(0);
    expect(service.getActiveProfile().activeTemplatePresetName).toBe('');
    expect(service.getActiveTemplateJson()).toBe(DEFAULT_TABLE_TEMPLATE_JSON);

    unsubscribe();
    const countBefore = received.length;
    await service.deleteApiPreset('p1');
    expect(service.listApiPresets()).toEqual([]);
    expect(received.length).toBe(countBefore);

    service.dispose();
    const afterDispose = await service.withWrite(draft => {
      draft.customTemplates[''] = 'blocked';
    });
    expect(afterDispose.ok).toBe(false);
  });

  it('migrates nested legacy apiConfig presets and maps defaultApiPresetName to activeApiPresetId', async () => {
    const legacyNamespace: Record<string, unknown> = {
      [getLegacyProfileSettingsKey('')]: JSON.stringify({
        apiPresets: [
          {
            name: 'TT Claude',
            apiMode: 'custom',
            apiConfig: {
              url: 'https://tt-relay.example.com/v1',
              apiKey: 'sk-tt-123',
              model: 'claude-sonnet-4-5',
              customApiFormat: 'claude_messages',
              sendChannel: 'tavern',
              bodyParams: 'top_k: 20',
              requestHeaders: 'X-Relay: yes',
            },
          },
        ],
        defaultApiPresetName: 'TT Claude',
        apiPresetBindingsByChat: { 'chat-1': { presetName: 'TT Claude', updatedAt: 42 } },
        apiConfig: { url: 'https://tt-relay.example.com/v1', apiKey: 'sk-tt-123', model: 'claude-sonnet-4-5' },
      }),
    };
    const extSettings: Record<string, unknown> = {
      [LEGACY_SETTINGS_NAMESPACE]: legacyNamespace,
    };

    const bridge = new SettingsStorageBridge({ host: createMockHost(extSettings) });
    const service = new SettingsDomainService({ storageBridge: bridge });
    const snapshot = await service.load();

    expect(snapshot.profile.apiPresets).toHaveLength(1);
    const migrated = snapshot.profile.apiPresets[0]!;
    expect(migrated.endpoint).toBe('https://tt-relay.example.com/v1');
    expect(migrated.apiKey).toBe('sk-tt-123');
    expect(migrated.model).toBe('claude-sonnet-4-5');
    expect(migrated.protocol).toBe('anthropic');
    expect(migrated.customApiFormat).toBe('claude_messages');
    expect(migrated.sendChannel).toBe('tavern');
    expect(migrated.bodyParams).toBe('top_k: 20');
    expect(migrated.customHeaders).toEqual({ 'X-Relay': 'yes' });
    expect(snapshot.profile.activeApiPresetId).toBe(migrated.id);
    expect(snapshot.profile.sections['defaultApiPresetName']).toBe('TT Claude');
    expect(snapshot.profile.sections['apiPresetBindingsByChat']).toEqual({
      'chat-1': { presetName: 'TT Claude', updatedAt: 42 },
    });
    expect(Array.isArray(snapshot.profile.sections['apiPresets'])).toBe(true);
  });

  it('auto-heals already-migrated vnext settings with blank preset endpoints from read-only legacy namespace', async () => {
    const legacyNamespace: Record<string, unknown> = {
      [getLegacyProfileSettingsKey('')]: JSON.stringify({
        apiPresets: [
          {
            name: 'Recovered Preset',
            apiMode: 'custom',
            apiConfig: {
              url: 'https://recovered.example.com/v1',
              apiKey: 'sk-recovered',
              model: 'gpt-5',
              customApiFormat: 'openai_compat',
              sendChannel: 'tavern',
            },
          },
        ],
        defaultApiPresetName: 'Recovered Preset',
        apiPresetBindingsByChat: { 'chat-9': { presetName: 'Recovered Preset', updatedAt: 100 } },
        apiConfig: { url: 'https://recovered.example.com/v1', apiKey: 'sk-recovered', model: 'gpt-5' },
      }),
    };
    const legacyBefore = JSON.stringify(legacyNamespace);

    // Simulate a broken vnext snapshot migrated by the previous build (blank endpoint & apiKey).
    const brokenVnextSnapshot = {
      version: 1,
      globalMeta: {
        version: 1,
        activeIsolationCode: '',
        isolationCodeList: [],
        summaryVectorIndexModeGlobal: false,
        plotEnabledGlobal: true,
        vectorMemoryConfigGlobal: null,
      },
      activeIsolationCode: '',
      profiles: {
        '': {
          version: 1,
          apiPresets: [
            {
              id: 'preset_recovered_preset',
              name: 'Recovered Preset',
              protocol: 'openai',
              endpoint: '',
              apiKey: '',
              model: '',
              stream: true,
              reasoningEffort: 'auto',
              temperature: 0.7,
              maxTokens: 4096,
              contextLimitTokens: 0,
              maxConcurrency: 4,
              rateLimitRpm: 0,
              customHeaders: {},
              extraPrompts: { scopeGuardTargets: [], safetyReviewTargets: [] },
            },
          ],
          activeApiPresetId: '',
          featurePresetIds: {},
          autoFill: { enabled: true, updateFrequency: 1, floorThreshold: 0, tokenThreshold: 0, minResponseLength: 0, skipFloors: 0, batchSize: 1 },
          activeTemplatePresetName: '',
          tableUpdateLocks: {},
          specialIndexLocks: {},
          sections: {},
        },
      },
      customTemplates: {},
      templatePresets: {},
      apiPresetRevision: 0,
      migratedFromLegacy: true,
    };

    const extSettings: Record<string, unknown> = {
      [LEGACY_SETTINGS_NAMESPACE]: legacyNamespace,
      [VNEXT_SETTINGS_NAMESPACE]: brokenVnextSnapshot,
    };

    const bridge = new SettingsStorageBridge({ host: createMockHost(extSettings) });
    const service = new SettingsDomainService({ storageBridge: bridge });
    const healed = await service.load();

    expect(healed.profile.apiPresets).toHaveLength(1);
    expect(healed.profile.apiPresets[0]?.endpoint).toBe('https://recovered.example.com/v1');
    expect(healed.profile.apiPresets[0]?.apiKey).toBe('sk-recovered');
    expect(healed.profile.apiPresets[0]?.model).toBe('gpt-5');
    expect(healed.profile.apiPresets[0]?.sendChannel).toBe('tavern');
    expect(healed.profile.activeApiPresetId).toBe(healed.profile.apiPresets[0]?.id);
    expect(healed.profile.sections['defaultApiPresetName']).toBe('Recovered Preset');
    expect(healed.apiPresetRevision).toBe(1);

    // Persisted back to vnext namespace
    const persisted = extSettings[VNEXT_SETTINGS_NAMESPACE] as { profiles: Record<string, { apiPresets: Array<{ endpoint: string }> }> };
    expect(persisted.profiles['']?.apiPresets[0]?.endpoint).toBe('https://recovered.example.com/v1');

    // Legacy namespace strictly untouched
    expect(JSON.stringify(extSettings[LEGACY_SETTINGS_NAMESPACE])).toBe(legacyBefore);
  });

  it('uses legacy production defaults for autoFill and migrates all 7 flat legacy keys', async () => {
    expect(createDefaultAutoFillSettings()).toEqual({
      enabled: true,
      updateFrequency: 1,
      floorThreshold: 3,
      tokenThreshold: 500,
      minResponseLength: 500,
      skipFloors: 0,
      batchSize: 3,
    });

    const legacyNamespace: Record<string, unknown> = {
      [getLegacyProfileSettingsKey('')]: JSON.stringify({
        autoUpdateEnabled: false,
        autoUpdateFrequency: 2,
        autoUpdateThreshold: 6,
        autoUpdateTokenThreshold: 1200,
        updateBatchSize: 5,
        skipUpdateFloors: 1,
        tableFillMinResponseLength: 800,
      }),
    };
    const extSettings: Record<string, unknown> = { [LEGACY_SETTINGS_NAMESPACE]: legacyNamespace };
    const bridge = new SettingsStorageBridge({ host: createMockHost(extSettings) });
    const service = new SettingsDomainService({ storageBridge: bridge });
    const snapshot = await service.load();

    expect(snapshot.profile.autoFill).toEqual({
      enabled: false,
      updateFrequency: 2,
      floorThreshold: 6,
      tokenThreshold: 1200,
      batchSize: 5,
      skipFloors: 1,
      minResponseLength: 800,
    });
  });

  it('preserves legacy positional tableUpdateLocks across migration and writes for lazy sheet migration', async () => {
    const legacyNamespace: Record<string, unknown> = {
      [getLegacyProfileSettingsKey('')]: JSON.stringify({
        tableUpdateLocks: {
          'chat-1::': {
            sheet_chars: { rows: [0, 2], cols: [1], cells: ['1:0', 'bad'] },
          },
        },
      }),
    };
    const extSettings: Record<string, unknown> = { [LEGACY_SETTINGS_NAMESPACE]: legacyNamespace };
    const bridge = new SettingsStorageBridge({ host: createMockHost(extSettings) });
    const service = new SettingsDomainService({ storageBridge: bridge });
    const snapshot = await service.load();

    const stored = snapshot.profile.tableUpdateLocks['chat-1::']?.['sheet_chars'];
    expect(stored).toEqual({
      v: 2,
      rowIds: [],
      colNames: [],
      cells: [],
      legacy: { rows: [0, 2], cols: [1], cells: ['1:0'] },
    });

    // Survives subsequent unrelated write
    await service.withWrite(draft => {
      draft.profiles['']!.sections['unrelated'] = true;
    });
    const afterWrite = service.getActiveProfile().tableUpdateLocks['chat-1::']?.['sheet_chars'];
    expect(afterWrite).toEqual(stored);

    // Lazily migrates once TableSheet is loaded
    const sheet = createEmptySheet({
      uid: 'sheet_chars',
      name: '角色表',
      headers: ['row_id', '姓名', '境界'],
      orderNo: 0,
    });
    sheet.content.push(['r1', '林风', '筑基']);
    sheet.content.push(['r2', '苏璃', '金丹']);
    sheet.content.push(['r3', '陈默', '练气']);
    expect(normalizeLockBucket(afterWrite, sheet)).toEqual({
      v: 2,
      rowIds: ['r1', 'r3'],
      colNames: ['境界'],
      cells: [['r2', '姓名']],
    });
  });

  it('falls back to default profile vectorMemoryConfig and preserves globalMeta.extra during legacy migration', async () => {
    const legacyNamespace: Record<string, unknown> = {
      [LEGACY_STORAGE_KEY_GLOBAL_META]: JSON.stringify({
        version: 1,
        activeIsolationCode: '',
        isolationCodeList: [],
        vectorMemoryConfigGlobal: null,
        customGlobalFlag: 'kept',
      }),
      [getLegacyProfileSettingsKey('')]: JSON.stringify({
        vectorMemoryConfig: {
          embeddingEndpoint: 'https://embed.example.com/v1',
          embeddingModel: 'text-embedding-3-small',
        },
      }),
    };
    const extSettings: Record<string, unknown> = { [LEGACY_SETTINGS_NAMESPACE]: legacyNamespace };
    const bridge = new SettingsStorageBridge({ host: createMockHost(extSettings) });
    const service = new SettingsDomainService({ storageBridge: bridge });
    const snapshot = await service.load();

    expect(snapshot.globalMeta.vectorMemoryConfigGlobal).toEqual({
      embeddingEndpoint: 'https://embed.example.com/v1',
      embeddingModel: 'text-embedding-3-small',
      summaryIndexV2WriteEnabled: true,
    });
    expect(snapshot.profiles['']?.sections['legacyGlobalMetaExtra']).toEqual({
      customGlobalFlag: 'kept',
    });
  });

  it('migrates legacy { version: 1, presets: { ... } } templatePresets with double-encoded templateStr and two-level specialIndexLocks', async () => {
    const innerTpl = JSON.stringify({ mate: { type: 'chatSheets', version: 2 }, sheet_x: { uid: 'sheet_x' } });
    const doubleEncodedTpl = JSON.stringify(innerTpl);
    const legacyNamespace: Record<string, unknown> = {
      [LEGACY_STORAGE_KEY_TEMPLATE_PRESETS]: JSON.stringify({
        version: 1,
        presets: {
          双层模板: {
            templateStr: doubleEncodedTpl,
            updatedAt: 1700000500000,
          },
        },
      }),
      [getLegacyProfileSettingsKey('')]: JSON.stringify({
        specialIndexLocks: {
          'chat-1::': { sheet_3NoMc1wI: true, sheet_other: false },
        },
      }),
    };
    const extSettings: Record<string, unknown> = { [LEGACY_SETTINGS_NAMESPACE]: legacyNamespace };
    const bridge = new SettingsStorageBridge({ host: createMockHost(extSettings) });
    const service = new SettingsDomainService({ storageBridge: bridge });
    const snapshot = await service.load();

    expect(snapshot.globalMeta.plotEnabledGlobal).toBe(true);
    expect(snapshot.templatePresets['双层模板']).toEqual({
      name: '双层模板',
      templateJson: innerTpl,
      updatedAt: 1700000500000,
    });
    expect(snapshot.profile.specialIndexLocks).toEqual({
      'chat-1::': { sheet_3NoMc1wI: true, sheet_other: false },
    });
  });

  it('auto-heals empty templatePresets and specialIndexLocks from read-only legacy namespace', async () => {
    const innerTpl = JSON.stringify({ mate: { type: 'chatSheets', version: 2 } });
    const legacyNamespace: Record<string, unknown> = {
      [LEGACY_STORAGE_KEY_TEMPLATE_PRESETS]: JSON.stringify({
        version: 1,
        presets: {
          HealedTpl: {
            templateStr: JSON.stringify(innerTpl),
            updatedAt: 1700000900000,
          },
        },
      }),
      [getLegacyProfileSettingsKey('')]: JSON.stringify({
        specialIndexLocks: {
          'chat-9::': { sheet_3NoMc1wI: true },
        },
      }),
    };
    const legacyBefore = JSON.stringify(legacyNamespace);
    const brokenVnextSnapshot = {
      version: 1,
      globalMeta: {
        version: 1,
        activeIsolationCode: '',
        isolationCodeList: [],
        summaryVectorIndexModeGlobal: false,
        plotEnabledGlobal: true,
        vectorMemoryConfigGlobal: null,
      },
      activeIsolationCode: '',
      profiles: {
        '': {
          version: 1,
          apiPresets: [],
          activeApiPresetId: '',
          featurePresetIds: {},
          autoFill: createDefaultAutoFillSettings(),
          activeTemplatePresetName: '',
          tableUpdateLocks: {},
          specialIndexLocks: {},
          sections: {},
        },
      },
      customTemplates: {},
      templatePresets: {},
      apiPresetRevision: 0,
      migratedFromLegacy: true,
    };
    const extSettings: Record<string, unknown> = {
      [LEGACY_SETTINGS_NAMESPACE]: legacyNamespace,
      [VNEXT_SETTINGS_NAMESPACE]: brokenVnextSnapshot,
    };

    const bridge = new SettingsStorageBridge({ host: createMockHost(extSettings) });
    const service = new SettingsDomainService({ storageBridge: bridge });
    const healed = await service.load();

    expect(healed.templatePresets['HealedTpl']?.templateJson).toBe(innerTpl);
    expect(healed.profile.specialIndexLocks).toEqual({
      'chat-9::': { sheet_3NoMc1wI: true },
    });
    expect(healed.apiPresetRevision).toBe(0);
    expect(JSON.stringify(extSettings[LEGACY_SETTINGS_NAMESPACE])).toBe(legacyBefore);
  });

  it('migrates legacy named feature preset references to featurePresetIds without overriding explicit bindings', async () => {
    const legacyNamespace: Record<string, unknown> = {
      [getLegacyProfileSettingsKey('')]: JSON.stringify({
        apiPresets: [
          { id: 'p_table', name: '填表预设', apiUrl: 'https://t.example.com' },
          { id: 'p_plot', name: '剧情预设', apiUrl: 'https://p.example.com' },
          { id: 'p_opt', name: '优化预设', apiUrl: 'https://o.example.com' },
          { id: 'p_agent', name: 'Agent预设', apiUrl: 'https://a.example.com' },
          { id: 'p_skill', name: 'Skill预设', apiUrl: 'https://s.example.com' },
          { id: 'p_support', name: '助手预设', apiUrl: 'https://sup.example.com' },
          { id: 'p_override', name: '显式覆盖', apiUrl: 'https://ov.example.com' },
        ],
        featurePresetIds: {
          plot: 'p_override',
        },
        tableApiPreset: '填表预设',
        plotApiPreset: '剧情预设',
        contentOptimizationSettings: { apiPreset: '优化预设' },
        plotSettings: {
          agentWorldbookControl: {
            agentApiPreset: 'Agent预设',
            agentSkillApiPreset: 'Skill预设',
          },
        },
        supportAssistantSettings: { apiPresetName: '助手预设' },
      }),
    };
    const extSettings: Record<string, unknown> = { [LEGACY_SETTINGS_NAMESPACE]: legacyNamespace };
    const bridge = new SettingsStorageBridge({ host: createMockHost(extSettings) });
    const service = new SettingsDomainService({ storageBridge: bridge });
    const snapshot = await service.load();

    expect(snapshot.profile.featurePresetIds).toEqual({
      table: 'p_table',
      plot: 'p_override',
      optimization: 'p_opt',
      agent: 'p_agent',
      agentSkill: 'p_skill',
      supportAssistant: 'p_support',
    });
  });
});
