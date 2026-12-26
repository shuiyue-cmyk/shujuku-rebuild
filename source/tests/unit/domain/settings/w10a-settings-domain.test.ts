import { describe, expect, it, vi } from 'vitest';
import type { IHostGateway } from '../../../../src/core/contracts';
import {
  LEGACY_SETTINGS_NAMESPACE,
  SettingsStorageBridge,
} from '../../../../src/infra/host/storage-bridge';
import {
  LEGACY_STORAGE_KEY_GLOBAL_META,
  getLegacyProfileSettingsKey,
} from '../../../../src/infra/migration/legacy-types';
import {
  SettingsDomainService,
  createDefaultProfileSettings,
} from '../../../../src/domain/settings';
import { createDefaultCharCardPromptSegments } from '../../../../src/domain/settings/defaults';
import {
  normalizeApiPreset,
} from '../../../../src/domain/settings/api-preset-manager';
import {
  importCombinedSettingsBundle,
} from '../../../../src/domain/settings/template-preset-manager';
import { DEFAULT_CONTENT_OPTIMIZATION_PROMPT_GROUP } from '../../../../src/domain/optimization/content-optimizer';
import type { MutableSettingsDraft } from '../../../../src/domain/contracts';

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

async function loadFromLegacyNamespace(namespace: Record<string, unknown>) {
  const extSettings: Record<string, unknown> = { [LEGACY_SETTINGS_NAMESPACE]: namespace };
  const service = new SettingsDomainService({
    storageBridge: new SettingsStorageBridge({ host: createMockHost(extSettings) }),
  });
  return service.load();
}

describe('W10-A settings domain legacy refreshes (PR-08/P0-21/P0-11)', () => {
  it('carries legacy thresholds into autoFill when the counterpart is unset', async () => {
    const onlyTableFill = await loadFromLegacyNamespace({
      [getLegacyProfileSettingsKey('')]: JSON.stringify({ tableFillMinResponseLength: 800 }),
    });
    expect(onlyTableFill.profile.autoFill.minResponseLength).toBe(800);
    expect(onlyTableFill.profile.autoFill.tokenThreshold).toBe(800);

    const onlyAutoToken = await loadFromLegacyNamespace({
      [getLegacyProfileSettingsKey('')]: JSON.stringify({ autoUpdateTokenThreshold: 1200 }),
    });
    expect(onlyAutoToken.profile.autoFill.tokenThreshold).toBe(1200);
    expect(onlyAutoToken.profile.autoFill.minResponseLength).toBe(1200);

    const both = await loadFromLegacyNamespace({
      [getLegacyProfileSettingsKey('')]: JSON.stringify({
        tableFillMinResponseLength: 800,
        autoUpdateTokenThreshold: 1200,
      }),
    });
    expect(both.profile.autoFill.minResponseLength).toBe(800);
    expect(both.profile.autoFill.tokenThreshold).toBe(1200);
  });

  it('refreshes Absolute-zero fill prompts, forces prompt templates on, and preserves per-character settings', async () => {
    const snapshot = await loadFromLegacyNamespace({
      [getLegacyProfileSettingsKey('')]: JSON.stringify({
        charCardPrompt: [
          { role: 'USER', content: 'fill please' },
          { role: 'SYSTEM', content: 'Absolute zero system prompt: ...' },
        ],
        promptTemplateSettings: { enabled: false, maxNestingDepth: 3 },
        worldbookConfig: { source: 'character', manualSelection: ['ProfileBook'] },
        characterSettings: {
          'char:alice.png': {
            worldbookConfig: { source: 'manual', manualSelection: ['AliceBook'] },
            decisionRecallWorldbookConfig: { source: 'manual', manualSelection: ['RecallBook'] },
          },
          'char:bob.png': {
            worldbookConfig: { source: 'character', manualSelection: [] },
          },
        },
      }),
    });

    expect(snapshot.profile.sections['charCardPrompt']).toEqual(createDefaultCharCardPromptSegments());
    expect(snapshot.profile.sections['promptTemplateSettings']).toEqual({
      enabled: true,
      maxNestingDepth: 3,
    });
    // Migrated per-character configs (and siblings) survive normalization;
    // the profile-wide config remains available as the fallback.
    expect(snapshot.profile.sections['characterSettings']).toEqual({
      'char:alice.png': {
        worldbookConfig: { source: 'manual', manualSelection: ['AliceBook'] },
        decisionRecallWorldbookConfig: { source: 'manual', manualSelection: ['RecallBook'] },
      },
      'char:bob.png': {
        worldbookConfig: { source: 'character', manualSelection: [] },
      },
    });
    expect(snapshot.profile.sections['worldbookConfig']).toMatchObject({ manualSelection: ['ProfileBook'] });
  });

  it('strips the legacy review tail from the pristine default optimization prompt only', async () => {
    const defaultGroup = DEFAULT_CONTENT_OPTIMIZATION_PROMPT_GROUP.map(segment => ({ ...segment }));
    const pristine = await loadFromLegacyNamespace({
      [getLegacyProfileSettingsKey('')]: JSON.stringify({
        contentOptimizationSettings: {
          enabled: true,
          promptGroup: [...defaultGroup, { role: 'SYSTEM', content: '【审核要求】必须检查。' }],
        },
      }),
    });
    const pristineCfg = pristine.profile.sections['contentOptimizationSettings'] as Record<string, unknown>;
    expect(pristineCfg['promptGroup']).toEqual(defaultGroup);

    const customizedGroup = defaultGroup.map((segment, index) =>
      index === 1 ? { ...segment, content: '用户改过的第二段' } : segment,
    );
    const customized = await loadFromLegacyNamespace({
      [getLegacyProfileSettingsKey('')]: JSON.stringify({
        contentOptimizationSettings: {
          enabled: true,
          promptGroup: [...customizedGroup, { role: 'SYSTEM', content: '【审核要求】必须检查。' }],
        },
      }),
    });
    const customizedCfg = customized.profile.sections['contentOptimizationSettings'] as Record<string, unknown>;
    expect(customizedCfg['promptGroup']).toEqual([
      ...customizedGroup,
      { role: 'SYSTEM', content: '【审核要求】必须检查。' },
    ]);
  });

  it('defaults summaryIndexV2WriteEnabled to true for legacy vector configs', async () => {
    const snapshot = await loadFromLegacyNamespace({
      [LEGACY_STORAGE_KEY_GLOBAL_META]: JSON.stringify({
        activeIsolationCode: '',
        vectorMemoryConfigGlobal: { embeddingApiKey: 'emb-key', summaryIndexV2WriteEnabled: false },
      }),
      [getLegacyProfileSettingsKey('')]: JSON.stringify({}),
    });
    expect(snapshot.globalMeta.vectorMemoryConfigGlobal).toMatchObject({
      embeddingApiKey: 'emb-key',
      summaryIndexV2WriteEnabled: true,
    });
  });

  it('PR-10: topP/top_p survive preset normalization and migration', async () => {
    expect(normalizeApiPreset({ id: 'p1', name: 'P1', topP: 0.3 }).topP).toBe(0.3);
    expect(normalizeApiPreset({ id: 'p2', name: 'P2', top_p: 0.42 }).topP).toBe(0.42);
    expect(normalizeApiPreset({ id: 'p3', name: 'P3', apiConfig: { top_p: 0.55 } }).topP).toBe(0.55);
    // topP wins when both spellings are present; nested apiConfig is honoured.
    expect(normalizeApiPreset({ id: 'p4', name: 'P4', topP: 0.1, top_p: 0.9 }).topP).toBe(0.1);
    expect(normalizeApiPreset({ id: 'p5', name: 'P5' }).topP).toBeUndefined();

    const snapshot = await loadFromLegacyNamespace({
      [getLegacyProfileSettingsKey('')]: JSON.stringify({
        apiPresets: [
          { id: 'preset_x', name: 'X', endpoint: 'https://example.com/v1', model: 'm', top_p: 0.42 },
        ],
      }),
    });
    expect(snapshot.profile.apiPresets[0]?.topP).toBe(0.42);
    expect(snapshot.profile.apiPresets[0]?.id).toBe('preset_x');
  });
});

function makeDraftWithSecrets(): MutableSettingsDraft {
  const base = createDefaultProfileSettings();
  const preset = normalizeApiPreset({
    id: 'preset_main',
    name: 'Main',
    protocol: 'openai',
    endpoint: 'https://old.example.com/v1',
    apiKey: 'sk-main',
    model: 'old-model',
    topP: 0.8,
  });
  return {
    globalMeta: {
      version: 1,
      activeIsolationCode: '',
      isolationCodeList: [],
      summaryVectorIndexModeGlobal: false,
      plotEnabledGlobal: true,
      vectorMemoryConfigGlobal: { embeddingApiKey: 'sk-emb-global', model: 'emb-old' },
    },
    profiles: {
      '': {
        version: base.version,
        apiPresets: [preset],
        activeApiPresetId: 'preset_main',
        featurePresetIds: {},
        autoFill: { ...base.autoFill },
        activeTemplatePresetName: '',
        tableUpdateLocks: {},
        specialIndexLocks: {},
        sections: {
          decisionRecallSettings: { enabled: true, apiKey: 'sk-recall', openrouterApiKey: 'sk-or' },
          supportAssistantSettings: { enabled: true, customApiKey: 'sk-support' },
          decisionGateSettings: { apiKey: 'sk-gate', embeddingApiKey: 'sk-gate-emb' },
          apiConfig: { url: 'https://old.example.com/v1', apiKey: 'sk-legacy', model: 'old-model' },
          vectorMemoryConfig: { embeddingApiKey: 'sk-emb-section', model: 'emb-old' },
        },
      },
    },
    customTemplates: {},
    templatePresets: {},
  };
}

describe('W10-A combined import secret preservation (P0-20)', () => {
  function redactedBundle() {
    return {
      format: 'udb_v3_combined_settings',
      apiKeysIncluded: false,
      globalMeta: {
        vectorMemoryConfigGlobal: { embeddingApiKey: '', model: 'emb-new' },
      },
      profiles: {
        '': {
          apiPresets: [{
            id: 'preset_main',
            name: 'Main',
            protocol: 'openai',
            endpoint: 'https://new.example.com/v1',
            apiKey: '',
            model: 'new-model',
          }],
          sections: {
            decisionRecallSettings: { enabled: false, apiKey: '', openrouterApiKey: '' },
            supportAssistantSettings: { enabled: false, customApiKey: '' },
            decisionGateSettings: { apiKey: '' },
            apiConfig: { url: 'https://new.example.com/v1', apiKey: '', model: 'new-model' },
            vectorMemoryConfig: { embeddingApiKey: '', model: 'emb-new' },
          },
        },
      },
    };
  }

  it('redacted bundle preserves existing section/global/preset secrets but imports non-secret changes', () => {
    const draft = makeDraftWithSecrets();
    const result = importCombinedSettingsBundle(draft, redactedBundle());
    expect(result.warnings).toEqual([]);

    const sections = draft.profiles['']!.sections;
    expect(sections['decisionRecallSettings']).toEqual({
      enabled: false,
      apiKey: 'sk-recall',
      openrouterApiKey: 'sk-or',
    });
    expect(sections['supportAssistantSettings']).toEqual({ enabled: false, customApiKey: 'sk-support' });
    // Stripped-in-bundle gate embedding key (absent from bundle) is restored too.
    expect(sections['decisionGateSettings']).toEqual({ apiKey: 'sk-gate', embeddingApiKey: 'sk-gate-emb' });
    expect(sections['apiConfig']).toEqual({
      url: 'https://new.example.com/v1',
      apiKey: 'sk-legacy',
      model: 'new-model',
    });
    expect(sections['vectorMemoryConfig']).toEqual({ embeddingApiKey: 'sk-emb-section', model: 'emb-new' });
    expect(draft.globalMeta.vectorMemoryConfigGlobal).toEqual({
      embeddingApiKey: 'sk-emb-global',
      model: 'emb-new',
    });

    const preset = draft.profiles['']!.apiPresets[0]!;
    expect(preset.id).toBe('preset_main');
    expect(preset.apiKey).toBe('sk-main');
    expect(preset.model).toBe('new-model');
    expect(preset.endpoint).toBe('https://new.example.com/v1');
    // topP absent from the redacted bundle is restored from the existing preset.
    expect(preset.topP).toBe(0.8);
  });

  it('bundle explicitly carrying keys may overwrite secrets with empty values', () => {
    const draft = makeDraftWithSecrets();
    const bundle = redactedBundle() as unknown as Record<string, unknown>;
    bundle['apiKeysIncluded'] = true;
    importCombinedSettingsBundle(draft, bundle);

    const sections = draft.profiles['']!.sections;
    expect(sections['decisionRecallSettings']).toEqual({
      enabled: false,
      apiKey: '',
      openrouterApiKey: '',
    });
    expect(draft.profiles['']!.apiPresets[0]?.apiKey).toBe('');
  });
});
