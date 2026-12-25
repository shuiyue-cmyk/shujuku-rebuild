import { describe, expect, it } from 'vitest';
import {
  LEGACY_STORAGE_KEY_TEMPLATE_PRESETS,
  LegacySettingsMigrator,
  decodeLegacyProfileKey,
  getLegacyProfileSettingsKey,
  getLegacyProfileTemplateKey,
} from '@infra/migration';
import {
  GOLDEN_MULTI_PROFILE_SETTINGS_NAMESPACE,
  GOLDEN_SINGLE_STORE_SETTINGS_NAMESPACE,
  deepFreeze,
} from './fixtures/legacy-golden-fixtures';

describe('LegacySettingsMigrator', () => {
  it('returns found=false cleanly for null or empty namespaces', () => {
    const migrator = new LegacySettingsMigrator();
    expect(migrator.migrateFromRawNamespace(null)).toMatchObject({
      found: false,
      profiles: {},
      templatePresets: null,
      standalonePlotSettings: null,
      sourceKeysRead: [],
      warnings: [],
    });

    const empty = migrator.migrateFromRawNamespace(deepFreeze({ unrelated_key: 'abc' }));
    expect(empty.found).toBe(false);
    expect(empty.profiles).toEqual({});
    expect(empty.warnings).toEqual([]);
  });

  it('decodes legacy profile keys including default sentinel and URI-encoded slots', () => {
    expect(decodeLegacyProfileKey(getLegacyProfileSettingsKey(''))).toEqual({
      isolationKey: '',
      rawSlot: '__default__',
      kind: 'settings',
    });
    expect(decodeLegacyProfileKey(getLegacyProfileTemplateKey('novel A'))).toEqual({
      isolationKey: 'novel A',
      rawSlot: 'novel%20A',
      kind: 'template',
    });
    expect(decodeLegacyProfileKey('shujuku_v120_profile_v1__%E0%A4%A__settings')?.decodeWarning).toBeTruthy();
    expect(decodeLegacyProfileKey('unrelated_key')).toBeNull();
  });

  it('migrates multi-profile frozen namespace losslessly including double-encoded JSON and corrupt slots', () => {
    const migrator = new LegacySettingsMigrator();
    const bundle = migrator.migrateFromRawNamespace(GOLDEN_MULTI_PROFILE_SETTINGS_NAMESPACE);

    expect(bundle.found).toBe(true);
    expect(bundle.globalMeta.activeIsolationCode).toBe('仙侠主线');
    // Deduplicated and blank entries removed
    expect(bundle.globalMeta.isolationCodeList).toEqual(['仙侠主线', 'novel A', '赛博分支']);
    expect(bundle.globalMeta.summaryVectorIndexModeGlobal).toBe(true);
    expect(bundle.globalMeta.vectorMemoryConfigGlobal).toMatchObject({
      provider: 'openai',
      model: 'text-embedding-3-small',
      dimension: 1536,
    });
    expect(bundle.globalMeta.extra['customGlobalFlag']).toBe('preserved-value');

    // Default slot preserves all user fields & merges standalone plotSettings
    const defaultProfile = bundle.profiles[''];
    expect(defaultProfile).toBeDefined();
    expect(defaultProfile!.usedSingleStoreFallback).toBe(false);
    expect(defaultProfile!.mergedStandalonePlotSettings).toBe(true);
    expect(defaultProfile!.settings).toMatchObject({
      autoUpdateThreshold: 2,
      decisionRecall: { enabled: true, topK: 6, threshold: 0.65 },
      supportAssistant: { enabled: true, prompt: 'Keep lore consistent.' },
      scopeGuard: { blockGlobalWriteInChat: true, strictIsolation: true },
      contentReplaceRules: [{ from: '旧称', to: '新称', regex: false }],
      continuationSettings: { enabled: true, minChars: 200 },
      developerOptions: { debugLog: true, showPerfBadge: false },
      plotSettings: { enabled: true },
    });
    expect(defaultProfile!.template).toContain('默认角色表');

    // Double-encoded CJK slot decoded cleanly
    const xianxia = bundle.profiles['仙侠主线'];
    expect(xianxia).toBeDefined();
    expect(xianxia!.settings).toMatchObject({
      autoUpdateThreshold: 3,
      apiPresets: [{ id: 'preset_xianxia', name: '修仙专用', model: 'claude-sonnet-4', temperature: 0.5 }],
      plotPresets: [{ id: 'plot_1', name: '飞升线', enabled: true }],
      vectorConfig: { enabled: true, backend: 'st-files' },
    });
    expect(xianxia!.template).toBe('{"mate":{"type":"chatSheets","version":2}}');

    // Space-containing plain-object slot keeps its own plotSettings (not overwritten by standalone)
    const novelA = bundle.profiles['novel A'];
    expect(novelA).toBeDefined();
    expect(novelA!.mergedStandalonePlotSettings).toBe(false);
    expect(novelA!.settings?.['plotSettings']).toEqual({ enabled: false, customNote: 'embedded plot settings' });

    // Unlisted profile discovered from namespace scan (and merges standalone plotSettings)
    expect(bundle.profiles['隐藏分支']?.mergedStandalonePlotSettings).toBe(true);
    expect(bundle.profiles['隐藏分支']?.settings).toMatchObject({
      secretBranchFlag: true,
      plotSettings: { enabled: true },
    });

    // Template presets preserved
    expect(bundle.templatePresets).toMatchObject({ defaultPresetName: '默认模板' });

    // Corrupt slot recorded as non-fatal warning
    expect(bundle.warnings.some(w => w.includes(encodeURIComponent('赛博分支')))).toBe(true);

    // Output is detached from frozen input (mutating output does not throw)
    defaultProfile!.settings!['autoUpdateThreshold'] = 99;
    expect(defaultProfile!.settings!['autoUpdateThreshold']).toBe(99);
  });

  it('falls back to legacy single-store keys for the default slot when profile keys are absent', () => {
    const migrator = new LegacySettingsMigrator();
    const bundle = migrator.migrateFromRawNamespace(GOLDEN_SINGLE_STORE_SETTINGS_NAMESPACE);

    expect(bundle.found).toBe(true);
    expect(bundle.warnings).toEqual([]);
    const defaultProfile = bundle.profiles[''];
    expect(defaultProfile).toBeDefined();
    expect(defaultProfile!.usedSingleStoreFallback).toBe(true);
    expect(defaultProfile!.mergedStandalonePlotSettings).toBe(true);
    expect(defaultProfile!.settings).toMatchObject({
      apiPresets: [{ id: 'legacy_1', name: '旧单库预设', model: 'gpt-4o' }],
      decisionRecallEnabled: true,
      scopeGuardEnabled: true,
      plotSettings: { enabled: true, maxTokens: 1200 },
    });
    expect(defaultProfile!.template).toContain('旧表');
  });

  it('unwraps legacy { version: 1, presets: { ... } } templatePresets with double-encoded templateStr', () => {
    const inner = JSON.stringify({ mate: { type: 'chatSheets', version: 2 } });
    const migrator = new LegacySettingsMigrator();
    const bundle = migrator.migrateFromRawNamespace(
      deepFreeze({
        [LEGACY_STORAGE_KEY_TEMPLATE_PRESETS]: JSON.stringify({
          version: 1,
          presets: {
            LegacyPreset: {
              templateStr: JSON.stringify(inner),
              updatedAt: 1700001234000,
            },
          },
        }),
      }),
    );

    expect(bundle.found).toBe(true);
    expect(bundle.templatePresets).toEqual({
      version: 1,
      presets: {
        LegacyPreset: {
          templateStr: inner,
          updatedAt: 1700001234000,
        },
      },
    });
  });
});
