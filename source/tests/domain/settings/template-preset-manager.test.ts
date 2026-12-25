import { describe, expect, it } from 'vitest';
import {
  COMBINED_SETTINGS_BUNDLE_FORMAT,
  DEFAULT_TABLE_TEMPLATE_JSON,
  DEFAULT_TABLE_TEMPLATE_OBJECT,
  createDefaultApiPreset,
  createDefaultSettingsSnapshot,
  exportCombinedSettingsBundle,
  getDefaultTableTemplateJson,
  importCombinedSettingsBundle,
  normalizeTemplatePreset,
  resolveActiveTemplateJson,
  unwrapTemplateJsonString,
} from '../../../src/domain/settings';
import type { MutableSettingsDraft, SettingsSnapshot } from '../../../src/domain/contracts';

function makeSnapshot(): SettingsSnapshot {
  const base = createDefaultSettingsSnapshot();
  const preset = createDefaultApiPreset({
    id: 'p_main',
    name: 'Main',
    apiKey: 'sk-super-secret',
    endpoint: 'https://api.example.com/v1',
  });
  const profile = {
    ...base.profile,
    apiPresets: [preset],
    activeApiPresetId: 'p_main',
    featurePresetIds: { table: 'p_main' as const },
    activeTemplatePresetName: 'tpl_active',
  };
  return {
    ...base,
    profile,
    profiles: { '': profile },
    customTemplates: { '': '{"sheets":["custom_default"]}' },
    templatePresets: {
      tpl_active: {
        name: 'tpl_active',
        templateJson: '{"sheets":["preset_active"]}',
        updatedAt: 1700000000000,
        description: 'Active preset',
      },
    },
  };
}

function makeDraftFromSnapshot(snapshot: SettingsSnapshot): MutableSettingsDraft {
  return {
    globalMeta: {
      ...snapshot.globalMeta,
      isolationCodeList: [...snapshot.globalMeta.isolationCodeList],
      vectorMemoryConfigGlobal: null,
    },
    profiles: {
      '': {
        ...snapshot.profile,
        apiPresets: snapshot.profile.apiPresets.map(p => ({
          ...p,
          customHeaders: { ...p.customHeaders },
          extraPrompts: {
            scopeGuardTargets: [...p.extraPrompts.scopeGuardTargets],
            safetyReviewTargets: [...p.extraPrompts.safetyReviewTargets],
          },
        })),
        featurePresetIds: { ...snapshot.profile.featurePresetIds },
        autoFill: { ...snapshot.profile.autoFill },
        tableUpdateLocks: {},
        specialIndexLocks: { ...snapshot.profile.specialIndexLocks },
        sections: { ...snapshot.profile.sections },
      },
    },
    customTemplates: { ...snapshot.customTemplates },
    templatePresets: { ...snapshot.templatePresets },
  };
}

describe('template-preset-manager', () => {
  it('normalizes template presets from object and string forms', () => {
    const objPreset = normalizeTemplatePreset({
      name: 'My Template',
      templateJson: '{"mate":{"type":"chatSheets"}}',
      updatedAt: 12345.9,
      description: 'desc',
    });
    expect(objPreset).toEqual({
      name: 'My Template',
      templateJson: '{"mate":{"type":"chatSheets"}}',
      updatedAt: 12345,
      description: 'desc',
    });

    const legacyPreset = normalizeTemplatePreset(
      { template: { mate: { version: 1 } } },
      'Legacy Key',
    );
    expect(legacyPreset).toEqual({
      name: 'Legacy Key',
      templateJson: JSON.stringify({ mate: { version: 1 } }),
      updatedAt: 0,
    });

    const rawStringPreset = normalizeTemplatePreset('{"a":1}', 'String Preset');
    expect(rawStringPreset).toEqual({
      name: 'String Preset',
      templateJson: '{"a":1}',
      updatedAt: 0,
    });

    expect(normalizeTemplatePreset('', 'Empty')).toBeNull();
    expect(normalizeTemplatePreset({ name: 'NoJson' })).toBeNull();
    expect(normalizeTemplatePreset({ templateJson: '{"a":1}' })).toBeNull();
    expect(normalizeTemplatePreset(null, 'Bad')).toBeNull();
  });

  it('resolves active template JSON with strict priority order', () => {
    const snapshot = makeSnapshot();

    // 1. chat-scoped override wins
    expect(resolveActiveTemplateJson(snapshot, '{"sheets":["chat_override"]}')).toBe(
      '{"sheets":["chat_override"]}',
    );

    // 2. active preset wins when no chat-scoped override
    expect(resolveActiveTemplateJson(snapshot, '')).toBe('{"sheets":["preset_active"]}');
    expect(resolveActiveTemplateJson(snapshot, null)).toBe('{"sheets":["preset_active"]}');
    expect(resolveActiveTemplateJson(snapshot)).toBe('{"sheets":["preset_active"]}');

    // 3. profile customTemplate wins when active preset missing
    const noActivePreset: SettingsSnapshot = {
      ...snapshot,
      profile: { ...snapshot.profile, activeTemplatePresetName: 'missing' },
    };
    expect(resolveActiveTemplateJson(noActivePreset)).toBe('{"sheets":["custom_default"]}');

    // 4. built-in 8-sheet default template JSON when nothing present
    const emptySnapshot = createDefaultSettingsSnapshot();
    const fallbackJson = resolveActiveTemplateJson(emptySnapshot);
    expect(fallbackJson).toBe(DEFAULT_TABLE_TEMPLATE_JSON);
    expect(getDefaultTableTemplateJson()).toBe(DEFAULT_TABLE_TEMPLATE_JSON);
    const parsedDefault = JSON.parse(fallbackJson) as Record<string, unknown>;
    const sheetKeys = Object.keys(parsedDefault).filter(k => k !== 'mate');
    expect(sheetKeys).toHaveLength(8);
    expect(Object.keys(DEFAULT_TABLE_TEMPLATE_OBJECT).filter(k => k !== 'mate')).toHaveLength(8);
  });

  it('unwraps up to 2 layers of JSON string encoding on templateStr and resolves cleanly', () => {
    const inner = JSON.stringify({ mate: { type: 'chatSheets', version: 2 }, sheet_a: { uid: 'sheet_a' } });
    const doubleEncoded = JSON.stringify(inner);
    expect(unwrapTemplateJsonString(doubleEncoded)).toBe(inner);

    const normalized = normalizeTemplatePreset(
      { templateStr: doubleEncoded, updatedAt: 12345 },
      'Legacy Double',
    );
    expect(normalized).toEqual({
      name: 'Legacy Double',
      templateJson: inner,
      updatedAt: 12345,
    });

    const snapshot = createDefaultSettingsSnapshot();
    expect(resolveActiveTemplateJson(snapshot, doubleEncoded)).toBe(inner);
  });

  it('preserves two-level specialIndexLocks across export/import combined bundles', () => {
    const snapshot = makeSnapshot();
    const withLocks: SettingsSnapshot = {
      ...snapshot,
      profile: {
        ...snapshot.profile,
        specialIndexLocks: {
          'chat-1::': { sheet_3NoMc1wI: true },
        },
      },
      profiles: {
        '': {
          ...snapshot.profile,
          specialIndexLocks: {
            'chat-1::': { sheet_3NoMc1wI: true },
          },
        },
      },
    };
    const exported = exportCombinedSettingsBundle(withLocks);
    const draft = makeDraftFromSnapshot(createDefaultSettingsSnapshot());
    importCombinedSettingsBundle(draft, exported);
    expect(draft.profiles['']!.specialIndexLocks).toEqual({
      'chat-1::': { sheet_3NoMc1wI: true },
    });
  });

  it('exports combined settings bundle with API key redaction by default', () => {
    const snapshot = makeSnapshot();

    const redacted = exportCombinedSettingsBundle(snapshot);
    expect(redacted['format']).toBe(COMBINED_SETTINGS_BUNDLE_FORMAT);
    expect(redacted['apiKeysIncluded']).toBe(false);
    const redactedProfiles = redacted['profiles'] as Record<string, { apiPresets: Array<{ apiKey: string }> }>;
    expect(redactedProfiles['']?.apiPresets[0]?.apiKey).toBe('');
    // Original snapshot must remain intact
    expect(snapshot.profile.apiPresets[0]?.apiKey).toBe('sk-super-secret');

    const withKeys = exportCombinedSettingsBundle(snapshot, { includeApiKeys: true });
    expect(withKeys['apiKeysIncluded']).toBe(true);
    const fullProfiles = withKeys['profiles'] as Record<string, { apiPresets: Array<{ apiKey: string }> }>;
    expect(fullProfiles['']?.apiPresets[0]?.apiKey).toBe('sk-super-secret');
  });

  it('imports combined bundles, preserves saved keys on redacted import, and reports warnings', () => {
    const snapshot = makeSnapshot();
    const redactedBundle = exportCombinedSettingsBundle(snapshot, { includeApiKeys: false });

    // Modify redacted bundle to add a new preset, new template, and reserved slot
    const profiles = redactedBundle['profiles'] as Record<string, Record<string, unknown>>;
    profiles['']!['apiPresets'] = [
      {
        id: 'p_main',
        name: 'Main Renamed',
        apiKey: '',
        endpoint: 'https://api.example.com/v1',
      },
      {
        id: 'p_new',
        name: 'New Preset',
        apiKey: 'sk-new-key',
        endpoint: 'https://new.example.com/v1',
      },
    ];
    profiles['default'] = { apiPresets: [] };
    const templates = redactedBundle['templatePresets'] as Record<string, unknown>;
    templates['tpl_extra'] = { name: 'tpl_extra', templateJson: '{"ok":true}', updatedAt: 500 };
    templates['tpl_bad'] = { name: 'tpl_bad', templateJson: '   ' };

    const draft = makeDraftFromSnapshot(snapshot);
    const result = importCombinedSettingsBundle(draft, redactedBundle);

    expect(result.importedPresets).toBe(2);
    expect(result.importedTemplates).toBe(2);
    expect(result.warnings.some(w => w.includes('default'))).toBe(true);
    expect(result.warnings.some(w => w.includes('tpl_bad'))).toBe(true);

    // Existing saved API key preserved when importing redacted bundle
    const mainPreset = draft.profiles['']!.apiPresets.find(p => p.id === 'p_main');
    expect(mainPreset?.name).toBe('Main Renamed');
    expect(mainPreset?.apiKey).toBe('sk-super-secret');
    expect(draft.profiles['']!.apiPresets.find(p => p.id === 'p_new')?.apiKey).toBe('sk-new-key');
    expect(draft.profiles['default']).toBeUndefined();
    expect(draft.templatePresets['tpl_extra']?.templateJson).toBe('{"ok":true}');
  });

  it('returns warning for non-object bundle and supports root-level apiPresets', () => {
    const draft = makeDraftFromSnapshot(createDefaultSettingsSnapshot());
    const bad = importCombinedSettingsBundle(draft, 'not-an-object');
    expect(bad.importedPresets).toBe(0);
    expect(bad.importedTemplates).toBe(0);
    expect(bad.warnings.length).toBeGreaterThan(0);

    const partial = importCombinedSettingsBundle(draft, {
      apiPresets: [{ id: 'p_root', name: 'Root', apiUrl: 'https://root.example.com' }],
      tableUpdateLocks: {
        'chat-x::': {
          sheet_0: { rows: [0], cols: [2], cells: ['1:1'] },
        },
      },
    });
    expect(partial.importedPresets).toBe(1);
    expect(draft.profiles['']!.apiPresets[0]?.endpoint).toBe('https://root.example.com');
    expect(draft.profiles['']!.tableUpdateLocks['chat-x::']?.['sheet_0']).toEqual({
      v: 2,
      rowIds: [],
      colNames: [],
      cells: [],
      legacy: { rows: [0], cols: [2], cells: ['1:1'] },
    });
  });
});
