import { describe, expect, it, vi } from 'vitest';
import type { IHostGateway } from '../../../../src/core/contracts';
import {
  LEGACY_SETTINGS_NAMESPACE,
  SettingsStorageBridge,
  VNEXT_SETTINGS_NAMESPACE,
} from '../../../../src/infra/host/storage-bridge';
import {
  LEGACY_STORAGE_KEY_TEMPLATE_PRESETS,
  getLegacyProfileSettingsKey,
} from '../../../../src/infra/migration/legacy-types';
import {
  LEGACY_AUTO_HEAL_MARKER_KEY,
  SettingsDomainService,
  createDefaultApiPreset,
  createDefaultProfileSettings,
  createDefaultSettingsSnapshot,
  deleteApiPresetInProfile,
  exportCombinedSettingsBundle,
  generateApiPresetIdFromName,
  importCombinedSettingsBundle,
  isDiscardUnauthorizedTableEditsEnabled,
  normalizeApiPreset,
  normalizePromptPostProcessing,
  readChatBoundPresetRef,
  renameApiPresetInProfile,
  resolveChatBoundApiPreset,
  resolveEffectiveApiPreset,
  resolveEffectiveApiPresetForChat,
  type MutableProfileDraft,
} from '../../../../src/domain/settings';
import type { MutableSettingsDraft, ProfileSettingsState, SettingsSnapshot } from '../../../../src/domain/contracts';
import {
  isBodyFieldKey,
  isLegacyCombinedSettingsBundle,
  parseLegacyCombinedSettingsBundle,
  redactSecretsDeep,
  scrubBodyText,
} from '../../../../src/domain/settings/template-preset-manager';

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

function asRec(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}

function makeMutableProfile(): MutableProfileDraft {
  const base = createDefaultProfileSettings();
  return {
    version: base.version,
    apiPresets: [],
    activeApiPresetId: '',
    featurePresetIds: {},
    autoFill: { ...base.autoFill },
    activeTemplatePresetName: '',
    tableUpdateLocks: {},
    specialIndexLocks: {},
    sections: {},
  };
}

function makeDraftFromSnapshot(snapshot: SettingsSnapshot): MutableSettingsDraft {
  const profile = snapshot.profile;
  return {
    globalMeta: {
      ...snapshot.globalMeta,
      isolationCodeList: [...snapshot.globalMeta.isolationCodeList],
      vectorMemoryConfigGlobal: snapshot.globalMeta.vectorMemoryConfigGlobal
        ? (JSON.parse(JSON.stringify(snapshot.globalMeta.vectorMemoryConfigGlobal)) as Record<string, unknown>)
        : null,
    },
    profiles: {
      '': {
        version: profile.version,
        apiPresets: profile.apiPresets.map(p => ({
          ...p,
          customHeaders: { ...p.customHeaders },
          extraPrompts: {
            scopeGuardTargets: [...p.extraPrompts.scopeGuardTargets],
            safetyReviewTargets: [...p.extraPrompts.safetyReviewTargets],
          },
        })),
        activeApiPresetId: profile.activeApiPresetId,
        featurePresetIds: { ...profile.featurePresetIds },
        autoFill: { ...profile.autoFill },
        activeTemplatePresetName: profile.activeTemplatePresetName,
        tableUpdateLocks: {},
        specialIndexLocks: { ...profile.specialIndexLocks },
        sections: JSON.parse(JSON.stringify(profile.sections)) as Record<string, unknown>,
      },
    },
    customTemplates: { ...snapshot.customTemplates },
    templatePresets: { ...snapshot.templatePresets },
  };
}

describe('W1-D P0-B1 Chinese preset IDs', () => {
  it('never collides distinct Chinese names to preset_default', () => {
    const a = normalizeApiPreset({ name: '酒馆转接', endpoint: 'https://a.example.com' });
    const b = normalizeApiPreset({ name: '直连DeepSeek', endpoint: 'https://b.example.com' });
    const c = normalizeApiPreset({ name: 'DeepSeek', endpoint: 'https://c.example.com' });
    expect(a.id).not.toBe('preset_default');
    expect(new Set([a.id, b.id, c.id]).size).toBe(3);
    expect(generateApiPresetIdFromName('酒馆转接')).toBe(a.id);
    expect(generateApiPresetIdFromName('TT Claude')).toBe('preset_tt_claude');
  });

  it('migrates two Chinese-named legacy presets without losing either', async () => {
    const legacyNamespace: Record<string, unknown> = {
      [getLegacyProfileSettingsKey('')]: JSON.stringify({
        apiPresets: [
          { name: '酒馆转接', apiConfig: { url: 'https://t.example.com/v1', apiKey: 'sk-t', model: 'm1' } },
          { name: '直连DeepSeek', apiConfig: { url: 'https://d.example.com/v1', apiKey: 'sk-d', model: 'm2' } },
        ],
        defaultApiPresetName: '酒馆转接',
        tableApiPreset: '直连DeepSeek',
      }),
    };
    const extSettings: Record<string, unknown> = { [LEGACY_SETTINGS_NAMESPACE]: legacyNamespace };
    const service = new SettingsDomainService({
      storageBridge: new SettingsStorageBridge({ host: createMockHost(extSettings) }),
    });
    const snapshot = await service.load();
    expect(snapshot.profile.apiPresets).toHaveLength(2);
    expect(snapshot.profile.apiPresets.map(p => p.name)).toEqual(['酒馆转接', '直连DeepSeek']);
    expect(new Set(snapshot.profile.apiPresets.map(p => p.id)).size).toBe(2);
    expect(snapshot.profile.activeApiPresetId).toBe(snapshot.profile.apiPresets[0]!.id);
    expect(snapshot.profile.featurePresetIds.table).toBe(snapshot.profile.apiPresets[1]!.id);
  });
});

describe('W1-D P0-B3 deep secret scrub on export', () => {
  it('scrubs sections, vector config, custom headers and raw headers when includeApiKeys is false', () => {
    const preset = {
      ...createDefaultApiPreset({
        id: 'p1',
        name: 'Main',
        apiKey: 'sk-preset-secret',
        endpoint: 'https://api.example.com/v1',
        customHeaders: {
          Authorization: 'Bearer header-secret',
          'X-Api-Key': 'xapi-secret',
          'X-Normal': 'keep-me',
        },
      }),
      requestHeadersRaw: 'Authorization: Bearer raw-secret\nX-Ok: visible',
    };
    const base = createDefaultSettingsSnapshot();
    const profile: ProfileSettingsState = {
      ...base.profile,
      apiPresets: [preset],
      activeApiPresetId: 'p1',
      sections: {
        apiConfig: { url: 'https://x.example.com', apiKey: 'sk-legacy-main' },
        apiPresets: [{ name: 'Legacy', apiConfig: { apiKey: 'sk-legacy-listed' } }],
        decisionRecall: { apiKey: 'sk-recall-secret', accessToken: 'tok-recall-secret', threshold: 3 },
        supportAssistantSettings: { apiPresetName: 'Main', apiKey: 'sk-support-secret' },
        tokenSavingsSettings: { tokenThreshold: 500 },
        customIncludeHeaders: 'x-api-key: include-secret\nX-Plain: shown',
      },
    };
    const snapshot: SettingsSnapshot = {
      ...base,
      profile,
      profiles: { '': profile },
      globalMeta: {
        ...base.globalMeta,
        vectorMemoryConfigGlobal: {
          embeddingApiKey: 'sk-embed-secret',
          rerankApiKey: 'sk-rerank-secret',
          embeddingModel: 'embed-model',
        },
      },
    };

    const redacted = exportCombinedSettingsBundle(snapshot, { includeApiKeys: false });
    const text = JSON.stringify(redacted);
    for (const secret of [
      'sk-preset-secret',
      'header-secret',
      'xapi-secret',
      'raw-secret',
      'sk-legacy-main',
      'sk-legacy-listed',
      'sk-recall-secret',
      'tok-recall-secret',
      'sk-support-secret',
      'include-secret',
      'sk-embed-secret',
      'sk-rerank-secret',
    ]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain('keep-me');
    expect(text).toContain('visible');
    expect(text).toContain('embed-model');
    // Numeric tokenThreshold must survive scrubbing.
    const profiles = asRec(redacted['profiles']);
    expect(asRec(asRec(profiles[''])['sections'])['tokenSavingsSettings']).toMatchObject({
      tokenThreshold: 500,
    });
    // Original snapshot untouched.
    expect(snapshot.profile.sections['apiConfig']).toEqual({
      url: 'https://x.example.com',
      apiKey: 'sk-legacy-main',
    });

    const withKeys = exportCombinedSettingsBundle(snapshot, { includeApiKeys: true });
    expect(JSON.stringify(withKeys)).toContain('sk-embed-secret');
    expect(JSON.stringify(withKeys)).toContain('sk-preset-secret');
  });
});

describe('W5-B P1-8 export body redaction', () => {
  it('recognizes request-body field keys', () => {
    for (const key of ['custom_include_body', 'bodyParams', 'extraBody', 'requestBody', 'customBodyParams']) {
      expect(isBodyFieldKey(key)).toBe(true);
    }
    for (const key of ['apiKey', 'model', 'temperature', 'endpoint']) {
      expect(isBodyFieldKey(key)).toBe(false);
    }
  });

  it('scrubs JSON bodies deeply and YAML-ish bodies via the regex fallback', () => {
    const jsonBody = JSON.stringify({
      temperature: 0.7,
      apiKey: 'sk-json-body-secret',
      nested: { accessToken: 'tok-json-secret', keep: 'yes' },
      tokenThreshold: 500,
    });
    const scrubbedJson = scrubBodyText(jsonBody);
    expect(scrubbedJson).not.toContain('sk-json-body-secret');
    expect(scrubbedJson).not.toContain('tok-json-secret');
    expect(JSON.parse(scrubbedJson)).toMatchObject({ temperature: 0.7, tokenThreshold: 500 });
    expect(JSON.parse(scrubbedJson).nested).toMatchObject({ keep: 'yes' });

    const yamlBody = 'top_k: 20\napiKey: sk-yaml-secret\nAuthorization: Bearer bearer-secret-123';
    const scrubbedYaml = scrubBodyText(yamlBody);
    expect(scrubbedYaml).not.toContain('sk-yaml-secret');
    expect(scrubbedYaml).not.toContain('bearer-secret-123');
    expect(scrubbedYaml).toContain('top_k: 20');

    // Malformed JSON still gets the quoted-key fallback.
    const broken = '{"apiKey": "sk-broken-secret", "temperature": 0.5';
    expect(scrubBodyText(broken)).not.toContain('sk-broken-secret');
    expect(scrubBodyText(broken)).toContain('0.5');

    // Deep redaction reaches body strings nested anywhere in sections.
    const deep = redactSecretsDeep({
      tavern: { custom_include_body: JSON.stringify({ proxy_password: 'pw-secret', model: 'm' }) },
    }) as { tavern: { custom_include_body: string } };
    expect(deep.tavern.custom_include_body).not.toContain('pw-secret');
    expect(deep.tavern.custom_include_body).toContain('"m"');
  });

  it('redacts preset bodyParams on export only when api keys are excluded', () => {
    const preset = {
      ...createDefaultApiPreset({ id: 'p1', name: 'Main', apiKey: 'sk-preset-secret' }),
      bodyParams: JSON.stringify({ apiKey: 'sk-body-secret', top_k: 40 }),
    };
    const base = createDefaultSettingsSnapshot();
    const profile: ProfileSettingsState = {
      ...base.profile,
      apiPresets: [preset],
      activeApiPresetId: 'p1',
      sections: {
        tavernProxy: { custom_include_body: 'apiKey: sk-section-body-secret' },
      },
    };
    const snapshot: SettingsSnapshot = { ...base, profile, profiles: { '': profile } };

    const redacted = exportCombinedSettingsBundle(snapshot, { includeApiKeys: false });
    const text = JSON.stringify(redacted);
    expect(text).not.toContain('sk-body-secret');
    expect(text).not.toContain('sk-section-body-secret');
    expect(text).toContain('top_k');
    const exportedPreset = asRec(asRec(asRec(redacted['profiles'])[''])['apiPresets'] as unknown[])[0] as Record<string, unknown>;
    expect(JSON.parse(String(exportedPreset['bodyParams']))).toMatchObject({ top_k: 40 });

    const withKeys = exportCombinedSettingsBundle(snapshot, { includeApiKeys: true });
    expect(JSON.stringify(withKeys)).toContain('sk-body-secret');
  });
});

describe('W1-D P0-C1 id+name resolution and chat binding', () => {
  function profileWithBindings(): ProfileSettingsState {
    const p1 = createDefaultApiPreset({ id: 'preset_alpha', name: 'Alpha预设' });
    const p2 = createDefaultApiPreset({ id: 'preset_beta', name: 'Beta预设' });
    const p3 = createDefaultApiPreset({ id: 'preset_gamma', name: 'Gamma预设' });
    const base = createDefaultProfileSettings();
    return {
      ...base,
      apiPresets: [p1, p2, p3],
      activeApiPresetId: 'Beta预设',
      featurePresetIds: { plot: 'Gamma预设' },
      sections: {
        defaultApiPresetName: 'Alpha预设',
        apiPresetBindingsByChat: {
          'chat-b': { presetName: 'Beta预设', updatedAt: 1 },
          'chat-c': 'Gamma预设',
          'chat-alpha': { presetId: 'preset_alpha' },
        },
      },
    };
  }

  it('matches explicit, role and active references by name as well as id', () => {
    const profile = profileWithBindings();
    expect(resolveEffectiveApiPreset(profile, 'plot', 'Alpha预设')?.id).toBe('preset_alpha');
    expect(resolveEffectiveApiPreset(profile, 'plot', 'preset_alpha')?.id).toBe('preset_alpha');
    expect(resolveEffectiveApiPreset(profile, 'plot')?.id).toBe('preset_gamma');
    expect(resolveEffectiveApiPreset(profile)?.id).toBe('preset_beta');
  });

  it('projects chat-bound presets with precedence below explicit/role', () => {
    const profile = profileWithBindings();
    expect(resolveEffectiveApiPresetForChat(profile, 'chat-b')?.id).toBe('preset_beta');
    expect(resolveEffectiveApiPresetForChat(profile, 'chat-c')?.id).toBe('preset_gamma');
    expect(resolveEffectiveApiPresetForChat(profile, 'chat-alpha')?.id).toBe('preset_alpha');
    expect(resolveEffectiveApiPresetForChat(profile, 'chat-b', 'plot')?.id).toBe('preset_gamma');
    expect(resolveEffectiveApiPresetForChat(profile, 'chat-b', undefined, 'preset_alpha')?.id).toBe('preset_alpha');
    expect(readChatBoundPresetRef(profile.sections, 'chat-b')).toBe('Beta预设');
    expect(resolveChatBoundApiPreset(profile, 'chat-missing')).toBeNull();
  });

  it('service projects chat binding onto active preset and apiConfig mirror', async () => {
    const extSettings: Record<string, unknown> = {};
    const service = new SettingsDomainService({
      storageBridge: new SettingsStorageBridge({ host: createMockHost(extSettings) }),
    });
    await service.load();
    await service.upsertApiPreset(
      createDefaultApiPreset({ id: 'pa', name: '预设A', endpoint: 'https://a.example.com', model: 'ma' }),
    );
    await service.upsertApiPreset(
      createDefaultApiPreset({ id: 'pb', name: '预设B', endpoint: 'https://b.example.com', model: 'mb' }),
    );
    expect(service.getActiveProfile().activeApiPresetId).toBe('pa');

    const bind = await service.setActiveApiPresetForChat('chat-9', '预设B');
    expect(bind.ok).toBe(true);
    expect(service.getActiveProfile().activeApiPresetId).toBe('pb');
    expect(service.getActiveProfile().sections['apiConfig']).toMatchObject({
      url: 'https://b.example.com',
      model: 'mb',
    });

    // Simulate switching back to a chat bound to A without touching active first.
    await service.setActiveApiPresetForChat('chat-8', 'pa');
    expect(service.resolveApiPresetForChat('chat-9')?.id).toBe('pb');
    const projected = await service.projectChatBoundApiPreset('chat-9');
    expect(projected.ok).toBe(true);
    expect(service.getActiveProfile().activeApiPresetId).toBe('pb');
  });

  it('setDefault does not clobber the active preset', async () => {
    const extSettings: Record<string, unknown> = {};
    const service = new SettingsDomainService({
      storageBridge: new SettingsStorageBridge({ host: createMockHost(extSettings) }),
    });
    await service.load();
    await service.upsertApiPreset(createDefaultApiPreset({ id: 'pa', name: 'A预设' }));
    await service.upsertApiPreset(createDefaultApiPreset({ id: 'pb', name: 'B预设' }));
    expect(service.getActiveProfile().activeApiPresetId).toBe('pa');

    const res = await service.setDefaultApiPreset('B预设');
    expect(res.ok).toBe(true);
    expect(service.getActiveProfile().activeApiPresetId).toBe('pa');
    expect(service.getActiveProfile().sections['defaultApiPresetName']).toBe('B预设');
    expect(service.resolveDefaultApiPreset()?.id).toBe('pb');

    const missing = await service.setDefaultApiPreset('不存在');
    expect(missing.ok).toBe(false);
  });
});

describe('W1-D rename/delete cascade', () => {
  function draftWithRefs(): MutableProfileDraft {
    const draft = makeMutableProfile();
    draft.apiPresets = [
      createDefaultApiPreset({ id: 'preset_old', name: '旧预设', endpoint: 'https://old.example.com' }),
      createDefaultApiPreset({ id: 'preset_keep', name: '保留预设', endpoint: 'https://keep.example.com' }),
    ];
    draft.activeApiPresetId = 'preset_old';
    draft.featurePresetIds = { table: 'preset_old', plot: '旧预设', recall: 'preset_keep' };
    draft.sections = {
      tableApiPreset: '旧预设',
      plotApiPreset: 'preset_old',
      defaultApiPresetName: '旧预设',
      contentOptimizationSettings: { apiPreset: '旧预设' },
      tokenSavings: { compressionPreset: '旧预设', auditPreset: 'preset_keep' },
      supportAssistantSettings: { apiPresetName: '旧预设' },
      plotSettings: { agentWorldbookControl: { agentApiPreset: '旧预设', agentSkillApiPreset: 'preset_keep' } },
      tableApiPresetOverridesByName: { 表一: '旧预设', 表二: 'preset_keep' },
      plotTaskApiPresetOverridesById: { task1: 'preset_old' },
      apiPresetBindingsByChat: {
        'chat-1': { presetName: '旧预设', updatedAt: 1 },
        'chat-2': { presetName: '保留预设', updatedAt: 2 },
      },
    };
    return draft;
  }

  it('rename cascades feature, section, binding, override and vector references', () => {
    const draft = draftWithRefs();
    const vector: Record<string, unknown> = { keywordApiPreset: '旧预设' };
    const result = renameApiPresetInProfile(draft, 'preset_old', '新预设', {
      now: 999,
      vectorMemoryConfig: vector,
    });
    expect(result.renamed).toBe(true);
    expect(draft.apiPresets[0]?.name).toBe('新预设');
    expect(draft.activeApiPresetId).toBe('preset_old');
    expect(draft.featurePresetIds.table).toBe('preset_old');
    expect(draft.featurePresetIds.plot).toBe('新预设');
    expect(draft.featurePresetIds.recall).toBe('preset_keep');
    const sections = draft.sections;
    expect(sections['tableApiPreset']).toBe('新预设');
    expect(sections['plotApiPreset']).toBe('preset_old');
    expect(sections['defaultApiPresetName']).toBe('新预设');
    expect(asRec(sections['contentOptimizationSettings'])['apiPreset']).toBe('新预设');
    expect(asRec(sections['tokenSavings'])['compressionPreset']).toBe('新预设');
    expect(asRec(sections['supportAssistantSettings'])['apiPresetName']).toBe('新预设');
    expect(
      asRec(asRec(sections['plotSettings'])['agentWorldbookControl'])['agentApiPreset'],
    ).toBe('新预设');
    expect(asRec(sections['tableApiPresetOverridesByName'])['表一']).toBe('新预设');
    expect(asRec(sections['plotTaskApiPresetOverridesById'])['task1']).toBe('preset_old');
    expect(asRec(asRec(sections['apiPresetBindingsByChat'])['chat-1'])['presetName']).toBe('新预设');
    expect(asRec(asRec(sections['apiPresetBindingsByChat'])['chat-1'])['updatedAt']).toBe(999);
    expect(vector['keywordApiPreset']).toBe('新预设');
  });

  it('delete by name clears references and preserves active when deleting non-active', () => {
    const draft = draftWithRefs();
    draft.activeApiPresetId = 'preset_keep';
    const vector: Record<string, unknown> = { keywordApiPreset: '旧预设' };
    const result = deleteApiPresetInProfile(draft, '旧预设', { vectorMemoryConfig: vector });
    expect(result.deleted).toBe(true);
    expect(result.clearedRoles).toEqual(expect.arrayContaining(['table', 'plot']));
    expect(draft.activeApiPresetId).toBe('preset_keep');
    expect(draft.apiPresets.map(p => p.id)).toEqual(['preset_keep']);
    const sections = draft.sections;
    expect(sections['tableApiPreset']).toBe('');
    expect(sections['defaultApiPresetName']).toBe('保留预设');
    expect(sections['tableApiPresetOverridesByName']).toEqual({ 表二: 'preset_keep' });
    expect(asRec(sections['apiPresetBindingsByChat'])['chat-1']).toBeUndefined();
    expect(vector['keywordApiPreset']).toBe('');
  });

  it('delete of the active preset falls back to the default/first remaining preset', () => {
    const draft = draftWithRefs();
    const result = deleteApiPresetInProfile(draft, 'preset_old');
    expect(result.deleted).toBe(true);
    expect(result.wasActive).toBe(true);
    expect(draft.activeApiPresetId).toBe('preset_keep');
    const sections = draft.sections;
    expect(sections['apiConfig']).toMatchObject({ url: 'https://keep.example.com' });
  });

  it('rename cascades to the legacy singular chatApiPresetBinding (P2-11)', () => {
    const draft = draftWithRefs();
    draft.sections['chatApiPresetBinding'] = { chatKey: 'chat-1', presetName: '旧预设', updatedAt: 1 };
    const result = renameApiPresetInProfile(draft, 'preset_old', '新预设', { now: 4242 });
    expect(result.renamed).toBe(true);
    expect(draft.sections['chatApiPresetBinding']).toEqual({
      chatKey: 'chat-1',
      presetName: '新预设',
      updatedAt: 4242,
    });
  });

  it('delete clears the legacy singular chatApiPresetBinding (P2-11)', () => {
    const draft = draftWithRefs();
    draft.sections['chatApiPresetBinding'] = { chatKey: 'chat-1', presetId: 'preset_old', updatedAt: 1 };
    const result = deleteApiPresetInProfile(draft, '旧预设');
    expect(result.deleted).toBe(true);
    expect('chatApiPresetBinding' in draft.sections).toBe(false);

    // A singular binding pointing at a surviving preset is left untouched.
    const draft2 = draftWithRefs();
    draft2.sections['chatApiPresetBinding'] = { chatKey: 'chat-2', presetName: '保留预设', updatedAt: 7 };
    deleteApiPresetInProfile(draft2, '旧预设');
    expect(draft2.sections['chatApiPresetBinding']).toEqual({
      chatKey: 'chat-2',
      presetName: '保留预设',
      updatedAt: 7,
    });
  });
});

describe('W1-D one-shot self-heal', () => {
  it('heals feature/template bindings once and never resurrects deleted entries', async () => {
    const innerTpl = JSON.stringify({ mate: { type: 'chatSheets', version: 2 } });
    const legacyNamespace: Record<string, unknown> = {
      [LEGACY_STORAGE_KEY_TEMPLATE_PRESETS]: JSON.stringify({
        愈合模板: { name: '愈合模板', templateJson: innerTpl, updatedAt: 1700000900000 },
      }),
      [getLegacyProfileSettingsKey('')]: JSON.stringify({
        apiPresets: [
          {
            name: '愈合预设',
            apiConfig: { url: 'https://heal.example.com/v1', apiKey: 'sk-heal', model: 'mh' },
          },
        ],
        tableApiPreset: '愈合预设',
        activeTemplatePresetName: '愈合模板',
        specialIndexLocks: { 'chat-9::': { sheet_x: true } },
      }),
    };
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
              id: 'preset_broken',
              name: '愈合预设',
              protocol: 'openai',
              endpoint: '',
              apiKey: '',
              model: '',
              stream: false,
              reasoningEffort: 'auto',
              temperature: 1,
              maxTokens: 60000,
              contextLimitTokens: 0,
              maxConcurrency: 0,
              rateLimitRpm: 0,
              customHeaders: {},
              extraPrompts: { scopeGuardTargets: [], safetyReviewTargets: [] },
            },
          ],
          activeApiPresetId: '',
          featurePresetIds: {},
          autoFill: {
            enabled: true,
            updateFrequency: 1,
            floorThreshold: 3,
            tokenThreshold: 500,
            minResponseLength: 500,
            skipFloors: 0,
            batchSize: 3,
          },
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

    const first = new SettingsDomainService({
      storageBridge: new SettingsStorageBridge({ host: createMockHost(extSettings) }),
    });
    const healed = await first.load();
    expect(healed.profile.apiPresets[0]?.endpoint).toBe('https://heal.example.com/v1');
    expect(healed.profile.featurePresetIds.table).toBe(healed.profile.apiPresets[0]!.id);
    expect(healed.templatePresets['愈合模板']?.templateJson).toBe(innerTpl);
    expect(healed.profile.activeTemplatePresetName).toBe('愈合模板');
    const persisted = extSettings[VNEXT_SETTINGS_NAMESPACE] as {
      profiles: Record<string, { sections: Record<string, unknown> }>;
    };
    expect(persisted.profiles['']!.sections[LEGACY_AUTO_HEAL_MARKER_KEY]).toMatchObject({ done: true });

    // User intentionally deletes both; a restart must not resurrect them.
    await first.deleteApiPreset(healed.profile.apiPresets[0]!.id);
    await first.deleteTemplatePreset('愈合模板');
    expect(first.listApiPresets()).toEqual([]);
    expect(first.listTemplatePresets()).toEqual([]);

    const second = new SettingsDomainService({
      storageBridge: new SettingsStorageBridge({ host: createMockHost(extSettings) }),
    });
    const reloaded = await second.load();
    expect(reloaded.profile.apiPresets).toEqual([]);
    expect(second.listTemplatePresets()).toEqual([]);
  });
});

describe('W1-D defaults alignment', () => {
  it('defaults discardUnauthorizedTableEditsEnabled to true with !== false semantics', () => {
    expect(createDefaultProfileSettings().sections['discardUnauthorizedTableEditsEnabled']).toBe(true);
    expect(isDiscardUnauthorizedTableEditsEnabled({})).toBe(true);
    expect(isDiscardUnauthorizedTableEditsEnabled({ discardUnauthorizedTableEditsEnabled: false })).toBe(false);
    expect(isDiscardUnauthorizedTableEditsEnabled({ discardUnauthorizedTableEditsEnabled: true })).toBe(true);
    expect(isDiscardUnauthorizedTableEditsEnabled(undefined)).toBe(true);
  });

  it('harvests legacy tableFillMinResponseLength into autoFill and removes the shadow section key', async () => {
    const legacyNamespace: Record<string, unknown> = {
      [getLegacyProfileSettingsKey('')]: JSON.stringify({ tableFillMinResponseLength: 800 }),
    };
    const extSettings: Record<string, unknown> = { [LEGACY_SETTINGS_NAMESPACE]: legacyNamespace };
    const service = new SettingsDomainService({
      storageBridge: new SettingsStorageBridge({ host: createMockHost(extSettings) }),
    });
    const snapshot = await service.load();
    expect(snapshot.profile.autoFill.minResponseLength).toBe(800);
    expect('tableFillMinResponseLength' in snapshot.profile.sections).toBe(false);
  });

  it('mirrors retainRecentLayers between top-level and dataManagement sections', async () => {
    const legacyNamespace: Record<string, unknown> = {
      [getLegacyProfileSettingsKey('')]: JSON.stringify({ retainRecentLayers: 7 }),
    };
    const extSettings: Record<string, unknown> = { [LEGACY_SETTINGS_NAMESPACE]: legacyNamespace };
    const service = new SettingsDomainService({
      storageBridge: new SettingsStorageBridge({ host: createMockHost(extSettings) }),
    });
    const snapshot = await service.load();
    expect(snapshot.profile.sections['retainRecentLayers']).toBe(7);
    expect(snapshot.profile.sections['dataManagement']).toMatchObject({ retainRecentLayers: 7 });
  });

  it('inherits legacy global streaming/reasoning only when the preset does not set them', async () => {
    const legacyNamespace: Record<string, unknown> = {
      [getLegacyProfileSettingsKey('')]: JSON.stringify({
        streamingEnabled: true,
        reasoningEffort: 'high',
        apiPresets: [
          { name: '继承预设', apiUrl: 'https://i.example.com' },
          { name: '显式预设', apiUrl: 'https://e.example.com', streamingEnabled: false, reasoningEffort: 'low' },
        ],
      }),
    };
    const extSettings: Record<string, unknown> = { [LEGACY_SETTINGS_NAMESPACE]: legacyNamespace };
    const service = new SettingsDomainService({
      storageBridge: new SettingsStorageBridge({ host: createMockHost(extSettings) }),
    });
    const snapshot = await service.load();
    expect(snapshot.profile.apiPresets[0]).toMatchObject({ stream: true, reasoningEffort: 'high' });
    expect(snapshot.profile.apiPresets[1]).toMatchObject({ stream: false, reasoningEffort: 'low' });
  });

  it('whitelists promptPostProcessing with explicit empty-string passthrough', () => {
    expect(normalizePromptPostProcessing('')).toBe('');
    expect(normalizePromptPostProcessing('merge_tools')).toBe('merge_tools');
    expect(normalizePromptPostProcessing('bogus')).toBe('strict');
    expect(normalizePromptPostProcessing(123)).toBe('strict');
    expect(normalizePromptPostProcessing(undefined)).toBe('strict');
    expect(normalizeApiPreset({ name: 'X', promptPostProcessing: 'evil-value' }).promptPostProcessing).toBe('strict');
    expect(normalizeApiPreset({ name: 'X', promptPostProcessing: '' }).promptPostProcessing).toBe('');
    expect(createDefaultApiPreset({ promptPostProcessing: 'bogus' }).promptPostProcessing).toBe('strict');
    expect(createDefaultApiPreset({ promptPostProcessing: '' }).promptPostProcessing).toBe('');
  });
});

describe('W1-D import hardening', () => {
  it('preserves existing keys when apiKeysIncluded flag is missing, and clears feature bindings on empty import values', () => {
    const base = createDefaultSettingsSnapshot();
    const withPreset: SettingsSnapshot = {
      ...base,
      profile: {
        ...base.profile,
        apiPresets: [
          createDefaultApiPreset({
            id: 'p1',
            name: 'Main',
            apiKey: 'sk-keep-me',
            endpoint: 'https://api.example.com',
            customHeaders: { Authorization: 'Bearer keep-header' },
          }),
        ],
        activeApiPresetId: 'p1',
        featurePresetIds: { table: 'p1', plot: 'p1' },
      },
      profiles: {},
    };
    withPreset.profiles = { '': withPreset.profile };

    const draft = makeDraftFromSnapshot(withPreset);
    const result = importCombinedSettingsBundle(draft, {
      profiles: {
        '': {
          apiPresets: [
            { id: 'p1', name: 'Main', apiKey: '', endpoint: 'https://api.example.com/v2', customHeaders: {} },
          ],
          featurePresetIds: { table: '', plot: null },
        },
      },
    });
    expect(result.warnings).toEqual([]);
    const imported = draft.profiles['']!.apiPresets.find(p => p.id === 'p1')!;
    expect(imported.apiKey).toBe('sk-keep-me');
    expect(imported.customHeaders['Authorization']).toBe('Bearer keep-header');
    expect(imported.endpoint).toBe('https://api.example.com/v2');
    expect(draft.profiles['']!.featurePresetIds.table).toBeUndefined();
    expect(draft.profiles['']!.featurePresetIds.plot).toBeUndefined();
  });

  it('imports distinct Chinese-named presets without ID collision', () => {
    const draft = makeDraftFromSnapshot(createDefaultSettingsSnapshot());
    const result = importCombinedSettingsBundle(draft, {
      apiKeysIncluded: true,
      profiles: {
        '': {
          apiPresets: [
            { name: '酒馆转接', apiKey: 'sk-a', endpoint: 'https://a.example.com' },
            { name: '直连DeepSeek', apiKey: 'sk-b', endpoint: 'https://b.example.com' },
          ],
        },
      },
    });
    expect(result.importedPresets).toBe(2);
    const names = draft.profiles['']!.apiPresets.map(p => p.name);
    expect(names).toEqual(expect.arrayContaining(['酒馆转接', '直连DeepSeek']));
    expect(new Set(draft.profiles['']!.apiPresets.map(p => p.id)).size).toBe(2);
  });
});

describe('W6-C #4 legacy d681465c combined settings import', () => {
  const legacyTemplate = {
    mate: { type: 'chatSheets', version: 2 },
    sheet_chars: {
      uid: 'sheet_chars',
      name: '角色表',
      content: [['row_id', '姓名']],
    },
  };

  it('imports the 4-field master bundle completely into the active profile', () => {
    const draft = makeDraftFromSnapshot(createDefaultSettingsSnapshot());
    draft.profiles['']!.sections['dataManagement'] = { keepMe: 1 };
    const bundle = {
      prompt: [
        { role: 'SYSTEM', content: '系统提示', deletable: true, pinned: false },
        { role: 'USER', content: '用户提示' },
      ],
      template: legacyTemplate,
      deleteStartFloor: 3,
      deleteEndFloor: 9,
    };
    const bundleBefore = JSON.parse(JSON.stringify(bundle)) as unknown;

    const result = importCombinedSettingsBundle(draft, bundle);

    expect(result.warnings).toEqual([]);
    expect(result.importedTemplates).toBe(1);
    expect(draft.profiles['']!.sections['charCardPrompt']).toEqual(bundle.prompt);
    expect(draft.profiles['']!.sections['deleteStartFloor']).toBe(3);
    expect(draft.profiles['']!.sections['deleteEndFloor']).toBe(9);
    expect(draft.profiles['']!.sections['dataManagement']).toMatchObject({
      keepMe: 1,
      deleteStartFloor: 3,
      deleteEndFloor: 9,
    });
    expect(JSON.parse(draft.customTemplates['']!)).toEqual(legacyTemplate);
    // Import must not mutate the source bundle.
    expect(bundle).toEqual(bundleBefore);
  });

  it('imports promptGroup/tableTemplate variants, assistant segments and retain settings', () => {
    const draft = makeDraftFromSnapshot(createDefaultSettingsSnapshot());
    const result = importCombinedSettingsBundle(draft, {
      promptGroup: [{ role: 'USER', content: '组提示词' }],
      tableTemplate: legacyTemplate,
      templateAssistantPromptSegments: [
        { role: 'assistant', content: '助手提示', deletable: false },
        { role: 'bogus', content: '   ' },
        { content: '无角色段' },
      ],
      retainRecentLayers: 7,
    });

    expect(result.warnings).toEqual([]);
    expect(result.importedTemplates).toBe(1);
    expect(draft.profiles['']!.sections['charCardPrompt']).toEqual([
      { role: 'USER', content: '组提示词' },
    ]);
    expect(draft.profiles['']!.sections['templateAssistantPromptSegments']).toEqual([
      { role: 'assistant', content: '助手提示', deletable: false, pinned: false },
      { role: 'SYSTEM', content: '无角色段', deletable: true, pinned: false },
    ]);
    expect(draft.profiles['']!.sections['retainRecentLayers']).toBe(7);
    expect(asRec(draft.profiles['']!.sections['dataManagement'])['retainRecentLayers']).toBe(7);
    expect(JSON.parse(draft.customTemplates['']!)).toEqual(legacyTemplate);
  });

  it('accepts a string prompt and a JSON-string template, and nulls a missing floor bound', () => {
    const draft = makeDraftFromSnapshot(createDefaultSettingsSnapshot());
    const result = importCombinedSettingsBundle(draft, {
      prompt: '纯文本提示词',
      template: JSON.stringify(legacyTemplate),
      deleteEndFloor: 5,
    });

    expect(result.warnings).toEqual([]);
    expect(draft.profiles['']!.sections['charCardPrompt']).toEqual([
      { role: 'USER', content: '纯文本提示词' },
    ]);
    expect(JSON.parse(draft.customTemplates['']!)).toEqual(legacyTemplate);
    expect(draft.profiles['']!.sections['deleteStartFloor']).toBeNull();
    expect(draft.profiles['']!.sections['deleteEndFloor']).toBe(5);
    expect(asRec(draft.profiles['']!.sections['dataManagement'])['deleteStartFloor']).toBeNull();
  });

  it('targets the active isolation profile and creates it when missing', () => {
    const draft = makeDraftFromSnapshot(createDefaultSettingsSnapshot());
    draft.globalMeta.activeIsolationCode = 'iso1';
    const result = importCombinedSettingsBundle(draft, {
      prompt: [{ role: 'USER', content: '隔离提示' }],
      template: legacyTemplate,
      deleteStartFloor: 2,
      deleteEndFloor: 4,
    });

    expect(result.warnings).toEqual([]);
    expect(draft.profiles['iso1']!.sections['charCardPrompt']).toEqual([
      { role: 'USER', content: '隔离提示' },
    ]);
    expect(JSON.parse(draft.customTemplates['iso1']!)).toEqual(legacyTemplate);
    // Default profile retains its built-in Chinese charCardPrompt (P0-10)
    // and must NOT be overwritten by the active isolation profile import.
    expect(draft.profiles['']!.sections['charCardPrompt']).not.toEqual([
      { role: 'USER', content: '隔离提示' },
    ]);
  });

  it('rolls back atomically with an explicit error for invalid legacy bundles', () => {
    const invalidBundles: unknown[] = [
      { prompt: [{ role: 'USER', content: 'x' }], template: null, deleteStartFloor: 2 },
      { prompt: [{ role: 'USER', content: 'x' }] },
      { prompt: 42, template: legacyTemplate },
      { prompt: [{ role: 'USER', content: 'x' }], template: {} },
      { prompt: [{ role: 'USER', content: 'x' }], template: legacyTemplate, deleteStartFloor: { bad: true } },
    ];
    for (const bundle of invalidBundles) {
      const draft = makeDraftFromSnapshot(createDefaultSettingsSnapshot());
      draft.profiles['']!.sections['charCardPrompt'] = [{ role: 'USER', content: '原提示' }];
      const draftBefore = JSON.parse(JSON.stringify(draft)) as unknown;

      const result = importCombinedSettingsBundle(draft, bundle);

      expect(result.importedPresets).toBe(0);
      expect(result.importedTemplates).toBe(0);
      expect(result.warnings.some(w => w.includes('Invalid legacy combined settings bundle'))).toBe(true);
      expect(JSON.parse(JSON.stringify(draft))).toEqual(draftBefore);
    }
  });

  it('rejects unrecognized and empty objects with an explicit warning instead of silent success', () => {
    for (const bundle of [{}, { foo: 1, bar: 2 }, { format: 'something-else' }]) {
      const draft = makeDraftFromSnapshot(createDefaultSettingsSnapshot());
      const draftBefore = JSON.parse(JSON.stringify(draft)) as unknown;
      const result = importCombinedSettingsBundle(draft, bundle);
      expect(result.importedPresets).toBe(0);
      expect(result.importedTemplates).toBe(0);
      expect(result.warnings.some(w => w.includes('Unrecognized settings bundle'))).toBe(true);
      expect(JSON.parse(JSON.stringify(draft))).toEqual(draftBefore);
    }
  });

  it('exposes a pure parser that detects legacy bundles without consuming modern ones', () => {
    const legacy = parseLegacyCombinedSettingsBundle({
      promptGroup: [{ role: 'USER', content: 'x' }],
      tableTemplate: legacyTemplate,
    });
    expect(legacy.detected).toBe(true);
    expect(legacy.error).toBeNull();
    expect(legacy.plan?.templateJson).toBe(JSON.stringify(legacyTemplate));
    expect(isLegacyCombinedSettingsBundle({ prompt: [], template: legacyTemplate })).toBe(true);
    expect(isLegacyCombinedSettingsBundle({ profiles: { '': {} } })).toBe(false);
    expect(isLegacyCombinedSettingsBundle('nope')).toBe(false);
  });
});
