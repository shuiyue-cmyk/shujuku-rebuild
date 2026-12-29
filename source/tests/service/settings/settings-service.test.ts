/**
 * tests/service/settings/settings-service.test.ts
 * 设置加载/保存编排 单元测试
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const {
  mockSettings,
  mockGlobalMeta,
  mockGetConfigStorage,
  mockIsIndexedDbAvailable,
  mockInitTavernSettingsBridge,
  mockPersistSettingsToStorage,
  mockAddDataIsolationHistory,
  mockNormalizeDataIsolationHistory,
  mockSaveGlobalMeta,
  mockLoadGlobalMeta,
  mockReadProfileSettings,
  mockReadProfileTemplate,
  mockWriteProfileSettings,
  mockWriteProfileTemplate,
  mockBackupProfileTemplate,
  mockSanitizeSettingsForProfileSave,
  mockSetSettings,
  mockSetTableTemplate,
  mockGetCurrentIsolationKey,
  mockGetCurrentCharSettings,
  mockGetCurrentWorldbookConfig,
  mockEnsureTagRulesCompat,
  mockNormalizeTemplatePresetSelectionValue,
  mockGetCurrentTemplatePresetName,
  mockGetCurrentChatTemplateScopeState,
  mockMigrateLegacyTemplateScopeForCurrentChat,
  mockNormalizeTemplateScopeIsolationKey,
  mockSanitizeTemplateSnapshotForChat,
  mockGetTemplatePreset,
  mockGetDefaultTemplateSnapshot,
  mockGetGlobalTemplateSnapshotForCurrentProfile,
  mockSanitizeChatSheetsObject,
  mockEnsureSheetOrderNumbers,
  mockEnsureConfigIdbCacheLoaded,
  mockMigrateKeyToTavernStorage,
  mockSetPendingSettingsReloadFromIdb,
  DEFAULT_TEMPLATE_STR_ACU,
  NEW_DEFAULT_TEMPLATE_STR_ACU,
  CUSTOM_TEMPLATE_STR_ACU,
} = vi.hoisted(() => {
  const mockSettings: any = {
    dataIsolationCode: '',
    dataIsolationEnabled: false,
    charCardPrompt: [],
    mergeSummaryPrompt: '',
    mergeTargetCount: 1,
    mergeBatchSize: 5,
    mergeStartIndex: 1,
    mergeEndIndex: null,
    autoMergeEnabled: false,
    autoMergeThreshold: 20,
    autoMergeReserve: 0,
    deleteStartFloor: null,
    deleteEndFloor: null,
    plotSettings: { plotWorldbookConfig: null },
    plotPresetBindings: {},
    currentTemplatePresetName: '',
    maxConcurrentGroups: 1,
    zeroTkOccupyModeDefault: false,
    characterSettings: {},
  };
  const mockGlobalMeta: any = {
    activeIsolationCode: '',
    isolationCodeList: [],
    migratedLegacySingleStore: true,
    zeroTkOccupyModeGlobal: false,
  };
  const DEFAULT_TEMPLATE_STR_ACU = '{"mate":{"type":"chatSheets","version":1},"sheet_0":{"name":"默认表","content":[["row_id","值"]],"sourceData":{"ddl":"CREATE TABLE default_table (row_id INTEGER PRIMARY KEY, value TEXT);"}}}';
  const NEW_DEFAULT_TEMPLATE_STR_ACU = '{"mate":{"type":"chatSheets","version":1},"sheet_0":{"name":"默认表","content":[["row_id","值"]],"sourceData":{"ddl":"CREATE TABLE default_table (row_id INTEGER PRIMARY KEY, value TEXT);"},"updated":true}}';
  const CUSTOM_TEMPLATE_STR_ACU = '{"mate":{"type":"chatSheets","version":1},"sheet_custom":{"name":"自定义表","content":[["row_id","自定义列"]],"sourceData":{"ddl":"CREATE TABLE custom_table (row_id INTEGER PRIMARY KEY, custom_value TEXT);"}}}';
  return {
    mockSettings,
    mockGlobalMeta,
    mockGetConfigStorage: vi.fn(),
    mockIsIndexedDbAvailable: vi.fn(() => false),
    mockInitTavernSettingsBridge: vi.fn().mockResolvedValue(undefined),
    mockPersistSettingsToStorage: vi.fn(),
    mockAddDataIsolationHistory: vi.fn(),
    mockNormalizeDataIsolationHistory: vi.fn(),
    mockSaveGlobalMeta: vi.fn(),
    mockLoadGlobalMeta: vi.fn(),
    mockReadProfileSettings: vi.fn(() => null),
    mockReadProfileTemplate: vi.fn(() => null),
    mockWriteProfileSettings: vi.fn(),
    mockWriteProfileTemplate: vi.fn(),
    mockBackupProfileTemplate: vi.fn(),
    mockSanitizeSettingsForProfileSave: vi.fn((obj: any) => ({ ...obj })),
    mockSetSettings: vi.fn((newSettings: any) => {
      Object.assign(mockSettings, newSettings);
    }),
    mockSetTableTemplate: vi.fn(),
    mockGetCurrentIsolationKey: vi.fn(() => ''),
    mockGetCurrentCharSettings: vi.fn(() => ({ worldbookConfig: { zeroTkOccupyMode: false, outlineEntryEnabled: true } })),
    mockGetCurrentWorldbookConfig: vi.fn(() => ({ zeroTkOccupyMode: false, outlineEntryEnabled: true })),
    mockEnsureTagRulesCompat: vi.fn(),
    mockNormalizeTemplatePresetSelectionValue: vi.fn((v: any) => v || ''),
    mockGetCurrentTemplatePresetName: vi.fn(() => ''),
    mockGetCurrentChatTemplateScopeState: vi.fn(() => null),
    mockMigrateLegacyTemplateScopeForCurrentChat: vi.fn(() => null),
    mockNormalizeTemplateScopeIsolationKey: vi.fn((key: any) => key || ''),
    mockSanitizeTemplateSnapshotForChat: vi.fn((str: any) => str ? { templateStr: str } : null),
    mockGetTemplatePreset: vi.fn(() => null),
    mockGetDefaultTemplateSnapshot: vi.fn(() => null),
    mockGetGlobalTemplateSnapshotForCurrentProfile: vi.fn(() => null),
    mockSanitizeChatSheetsObject: vi.fn((obj: any) => obj),
    mockEnsureSheetOrderNumbers: vi.fn(() => false),
    mockEnsureConfigIdbCacheLoaded: vi.fn().mockResolvedValue(undefined),
    mockMigrateKeyToTavernStorage: vi.fn(),
    mockSetPendingSettingsReloadFromIdb: vi.fn(),
    DEFAULT_TEMPLATE_STR_ACU,
    NEW_DEFAULT_TEMPLATE_STR_ACU,
    CUSTOM_TEMPLATE_STR_ACU,
  };
});

vi.mock('../../../src/shared/data-constants', () => ({
  STORAGE_KEY_ALL_SETTINGS_ACU: 'ACU_ALL_SETTINGS',
  STORAGE_KEY_CUSTOM_TEMPLATE_ACU: 'ACU_CUSTOM_TEMPLATE',
  normalizeIsolationCode_ACU: (code: any) => String(code || '').trim(),
}));

vi.mock('../../../src/shared/defaults-json.js', () => ({
  DEFAULT_BUILTIN_PLOT_PRESETS_ACU: [{ name: '时间召回', _acuBuiltinPresetId: 'time-recall', _acuBuiltinPresetVersion: 'test' }],
  DEFAULT_TIME_RECALL_PLOT_PRESET_ACU: {
    name: '时间召回',
    _acuBuiltinPresetId: 'time-recall',
    promptGroup: [
      { role: 'SYSTEM', content: '时间召回头段' },
      { role: 'assistant', content: '收到，天之音开始执行！', deletable: true },
    ],
  },
  DEFAULT_CHAR_CARD_PROMPT_ACU: [{ role: 'USER', content: '默认提示词' }],
  DEFAULT_CHAR_CARD_PROMPT_SQL_ACU: [{ role: 'USER', content: '默认 sql 提示词' }],
  DEFAULT_MERGE_SUMMARY_PROMPT_ACU: '默认合并提示词',
  DEFAULT_PLOT_PROMPT_GROUP_ACU: [{ role: 'SYSTEM', content: '默认剧情头段' }, { role: 'user', content: 'mock-plot-user-prefill-tail', deletable: true }],
  DEFAULT_PLOT_SETTINGS_ACU: { enabled: false },
  DEFAULT_TABLE_TEMPLATE_ACU: DEFAULT_TEMPLATE_STR_ACU,
  ORIGINAL_DEFAULT_TABLE_TEMPLATE_ACU: JSON.stringify(DEFAULT_TEMPLATE_STR_ACU),
  get TABLE_TEMPLATE_ACU() { return '{"mate":{"type":"chatSheets","version":1}}'; },
  _set_TABLE_TEMPLATE_ACU: mockSetTableTemplate,
}));

vi.mock('../../../src/shared/defaults', () => ({
  DEFAULT_AUTO_UPDATE_FREQUENCY_ACU: 1,
  DEFAULT_AUTO_UPDATE_THRESHOLD_ACU: 3,
  DEFAULT_AUTO_UPDATE_TOKEN_THRESHOLD_ACU: 500,
  DEFAULT_TABLE_FILL_MIN_RESPONSE_LENGTH_ACU: 500,
  TABLE_TEMPLATE_DEFAULTS_REFRESH_VERSION_ACU: 'test-table-defaults-refresh',
  TABLE_FILL_PROMPT_FORCE_DEFAULT_VERSION_ACU: 'test-prompt-force-default',
  TEMPLATE_ASSISTANT_PROMPT_FORCE_DEFAULT_VERSION_ACU: 'test-template-assistant-prompt-force-default',
  VECTOR_MEMORY_DEFAULTS_REFRESH_VERSION_ACU: 'spv3.6.3-keyword-prompt-content-based-refresh',
  VECTOR_MEMORY_RECALL_PARAMS_FORCE_OVERRIDE_VERSION_ACU: 'spv9.2-recall-params-force-override',
  USER_PREFILL_PROFILE_FORCE_DEFAULT_VERSION_ACU: 'spv9.3-user-prefill-profile',
  USER_PREFILL_VECTOR_FORCE_DEFAULT_VERSION_ACU: 'spv9.3-user-prefill-vector',
  VECTOR_MEMORY_RECALL_PARAM_KEYS_ACU: ['summaryIndexKeywordMinRows', 'topK', 'minScore', 'recallCandidateLimit', 'bm25CandidateLimit', 'recentFixedInjectCount', 'rerankBatchSize'],
  SUMMARY_INDEX_V2_WRITER_FORCE_ENABLE_VERSION_ACU: 'spv3.6.10-v2-writer-force-enable',
  defaultWorldbookConfig_ACU: {
    zeroTkOccupyMode: false,
    outlineEntryEnabled: true,
  },
  defaultVectorMemoryConfig_ACU: { 
    enabled: false,
    archiveTriggerCount: 9,
    archiveBatchSize: 3,
    archiveMaxConcurrency: 3,
    summaryIndexArchiveMaxConcurrency: 30,
    topK: 200,
    minScore: 0.35,
    recallCandidateLimit: 1000,
    bm25CandidateLimit: 1000,
    summaryIndexKeywordMinRows: 200,
    recentFixedInjectCount: 50,
    rerankBatchSize: 300,
    summaryIndexV2WriteEnabled: true,
    summaryIndexV2WriteScopeAllowlist: [],
    keywordPromptGroup: [{ role: 'user', content: 'mock-keyword-user-prefill-tail', deletable: true }],
    summaryPromptGroup: []
  },
  buildDefaultPlotWorldbookConfig_ACU: () => ({ source: 'character', manualSelection: [], enabledEntries: {} }),
  buildDefaultAgentWorldbookPromptTemplates_ACU: () => ({
    agentDecisionPromptSegments: [],
    agentSkillifyPromptSegments: [],
  }),
  buildDefaultAgentWorldbookControl_ACU: () => ({
    enabled: false,
    mode: 'disabled',
    scopeMode: 'follow_worldbook_page_selection',
    agentApiPreset: '',
    agentSkillApiPreset: '',
    contextSettingsConfigured: false,
    contextSettings: {},
    agentDecisionPromptSegments: [],
    agentSkillifyPromptSegments: [],
    maxEntriesPerChannel: { plot: 20, tableFill: 20, finalGeneration: 20 },
  }),
  buildDefaultContentOptimizationPromptGroup_ACU: () => [],
  upgradeContentOptimizationDefaultPrompt_ACU: () => false,
}));

vi.mock('../../../src/data/repositories/isolation-repo', () => ({
  addDataIsolationHistory_ACU: mockAddDataIsolationHistory,
  normalizeDataIsolationHistory_ACU: mockNormalizeDataIsolationHistory,
}));

vi.mock('../../../src/data/repositories/profile-repo', () => ({
  globalMeta_ACU: mockGlobalMeta,
  loadGlobalMeta_ACU: mockLoadGlobalMeta,
  readProfileSettingsFromStorage_ACU: mockReadProfileSettings,
  readProfileTemplateFromStorage_ACU: mockReadProfileTemplate,
  sanitizeSettingsForProfileSave_ACU: mockSanitizeSettingsForProfileSave,
  saveGlobalMeta_ACU: mockSaveGlobalMeta,
  writeProfileSettingsToStorage_ACU: mockWriteProfileSettings,
  writeProfileTemplateToStorage_ACU: mockWriteProfileTemplate,
  backupProfileTemplateRawBeforeDegradation_ACU: mockBackupProfileTemplate,
}));

vi.mock('../../../src/shared/template-preset-utils', () => ({
  getCurrentTemplatePresetName_ACU: mockGetCurrentTemplatePresetName,
  normalizeTemplatePresetSelectionValue_ACU: mockNormalizeTemplatePresetSelectionValue,
}));

vi.mock('../../../src/data/storage/config-storage', () => ({
  persistSettingsToStorage_ACU: mockPersistSettingsToStorage,
}));

vi.mock('../../../src/shared/idb-import-temp', () => ({
  isIndexedDbAvailable_ACU: mockIsIndexedDbAvailable,
}));

vi.mock('../../../src/data/storage/tavern-storage', () => ({
  configIdbCacheLoaded_ACU: false,
  ensureConfigIdbCacheLoaded_ACU: mockEnsureConfigIdbCacheLoaded,
  getConfigStorage_ACU: mockGetConfigStorage,
  initTavernSettingsBridge_ACU: mockInitTavernSettingsBridge,
  migrateKeyToTavernStorageIfNeeded_ACU: mockMigrateKeyToTavernStorage,
  pendingSettingsReloadFromIdb_ACU: false,
  _set_pendingSettingsReloadFromIdb_ACU: mockSetPendingSettingsReloadFromIdb,
  persistTavernSettings_ACU: vi.fn(),
}));

vi.mock('../../../src/service/plot/plot-logic', () => ({
  ensureTagRulesCompat_ACU: mockEnsureTagRulesCompat,
}));

vi.mock('../../../src/service/template/template-preset-service', () => ({
  getDefaultTemplateSnapshot_ACU: mockGetDefaultTemplateSnapshot,
  getTemplatePreset_ACU: mockGetTemplatePreset,
}));

vi.mock('../../../src/service/runtime/state-manager', () => ({
  currentChatFileIdentifier_ACU: 'test-char',
  getCurrentIsolationKey_ACU: mockGetCurrentIsolationKey,
  settings_ACU: mockSettings,
  _set_settings_ACU: mockSetSettings,
}));

vi.mock('../../../src/service/settings/settings-readers', () => ({
  getCurrentCharSettings_ACU: mockGetCurrentCharSettings,
  getCurrentWorldbookConfig_ACU: mockGetCurrentWorldbookConfig,
}));

const mockCharacterScope = vi.hoisted(() => ({ key: 'char:alice.png', reliable: true }));
vi.mock('../../../src/service/settings/character-scope', () => ({
  CHARACTER_SCOPE_DEFAULT_KEY_ACU: 'default',
  getLegacyChatScopeKey_ACU: () => 'test-char',
  resolveCurrentCharacterScope_ACU: () => ({ ...mockCharacterScope }),
  getCurrentCharacterScopeKey_ACU: () => mockCharacterScope.key,
}));

vi.mock('../../../src/service/template/chat-scope', () => ({
  getCurrentChatTemplateScopeState_ACU: mockGetCurrentChatTemplateScopeState,
  getGlobalTemplateSnapshotForCurrentProfile_ACU: mockGetGlobalTemplateSnapshotForCurrentProfile,
  migrateLegacyTemplateScopeForCurrentChat_ACU: mockMigrateLegacyTemplateScopeForCurrentChat,
  normalizeTemplateScopeIsolationKey_ACU: mockNormalizeTemplateScopeIsolationKey,
  sanitizeChatSheetsObject_ACU: mockSanitizeChatSheetsObject,
  sanitizeTemplateSnapshotForChat_ACU: mockSanitizeTemplateSnapshotForChat,
}));

vi.mock('../../../src/shared/json-helpers', () => ({
  safeJsonParse_ACU: (json: string, fallback: any) => {
    try { return JSON.parse(json); } catch { return fallback; }
  },
  safeJsonStringify_ACU: (value: any, fallback: string) => {
    try { return JSON.stringify(value); } catch { return fallback; }
  },
}));

vi.mock('../../../src/shared/utils', () => ({
  deepMerge_ACU: (target: any, source: any) => ({ ...target, ...source }),
  ensureSheetOrderNumbers_ACU: mockEnsureSheetOrderNumbers,
  logDebug_ACU: vi.fn(),
  logError_ACU: vi.fn(),
  logWarn_ACU: vi.fn(),
}));

import {
  saveSettings_ACU,
  applyPlotWorldbookSelectionForCurrentCharacter_ACU,
  syncPlotWorldbookSelectionToCharacterStore_ACU,
  _reset_projectedPlotWorldbookScopeKey_ACU,
  loadSettings_ACU,
  buildDefaultSettings_ACU,
  applyTemplateScopeForCurrentChat_ACU,
  persistCurrentTemplatePresetName_ACU,
  applyCombinedSettingsImport_ACU,
  _set_settingsStorageReadyForSave_ACU,
  summarizeSettingsForLog_ACU,
  loadTemplateFromStorage_ACU,
  setDecisionRecallEnabled_ACU,
  setGlobalPlotEnabled_ACU,
} from '../../../src/service/settings/settings-service';

beforeEach(() => {
  vi.clearAllMocks();
  mockPersistSettingsToStorage.mockReset().mockReturnValue(true);
  mockSaveGlobalMeta.mockReset().mockReturnValue(true);
  mockGetConfigStorage.mockReset().mockReturnValue(undefined);
  mockIsIndexedDbAvailable.mockReset().mockReturnValue(false);
  mockReadProfileSettings.mockReset().mockReturnValue(null);
  mockReadProfileTemplate.mockReset().mockReturnValue(null);
  mockGetCurrentWorldbookConfig.mockReset().mockReturnValue({ zeroTkOccupyMode: false, outlineEntryEnabled: true });
  mockGetCurrentChatTemplateScopeState.mockReset().mockReturnValue(null);
  mockMigrateLegacyTemplateScopeForCurrentChat.mockReset().mockReturnValue(null);
  mockNormalizeTemplatePresetSelectionValue.mockReset().mockImplementation((v: any) => v || '');
  mockGetTemplatePreset.mockReset().mockReturnValue(null);
  mockSanitizeTemplateSnapshotForChat.mockReset().mockImplementation((str: any) => str ? { templateStr: str } : null);
  mockGetDefaultTemplateSnapshot.mockReset().mockReturnValue(null);
  mockGetGlobalTemplateSnapshotForCurrentProfile.mockReset().mockReturnValue(null);
  mockSanitizeChatSheetsObject.mockReset().mockImplementation((obj: any) => obj);
  mockEnsureSheetOrderNumbers.mockReset().mockReturnValue(false);
  mockSettings.dataIsolationCode = '';
  mockSettings.dataIsolationEnabled = false;
  mockSettings.storageMode = 'native';
  mockSettings.charCardPrompt = [];
  mockSettings.mergeSummaryPrompt = '';
  mockSettings.plotSettings = { plotWorldbookConfig: null };
  mockSettings.plotPresetBindings = {};
  mockSettings.currentTemplatePresetName = '';
  mockSettings.tableTemplateDefaultsRefreshVersion = '';
  mockSettings.tableFillPromptForceDefaultVersion = '';
  delete mockSettings.userPrefillProfileForceDefaultVersion;
  mockSettings.maxConcurrentGroups = 1;
  mockSettings.zeroTkOccupyModeDefault = false;
  mockSettings.characterSettings = {};
  mockGlobalMeta.activeIsolationCode = '';
  mockGlobalMeta.isolationCodeList = [];
  mockGlobalMeta.migratedLegacySingleStore = true;
  mockGlobalMeta.zeroTkOccupyModeGlobal = false;
  mockGlobalMeta.vectorMemoryConfigGlobal = null;
  delete mockSettings.plotWorldbookConfigByCharacter;
  mockCharacterScope.key = 'char:alice.png';
  mockCharacterScope.reliable = true;
  _reset_projectedPlotWorldbookScopeKey_ACU();
  _set_settingsStorageReadyForSave_ACU(true);
});

// ═══ 剧情世界书选择：以角色卡为单位 ═══
describe('applyPlotWorldbookSelectionForCurrentCharacter_ACU', () => {
  const manualSelection = () => ({
    source: 'manual',
    manualSelection: ['旧世界书'],
    enabledEntries: { '旧世界书': [1, 2] },
  });

  it('升级后首次遇到可靠角色卡键：把现有全局选择归入该角色卡（不丢失手动选择）', () => {
    mockSettings.plotSettings = {
      plotWorldbookConfig: manualSelection(),
      promptTemplate: '保留的剧情提示词',
    };

    const result = applyPlotWorldbookSelectionForCurrentCharacter_ACU();

    expect(result).toEqual({ scopeKey: 'char:alice.png', outcome: 'migrated' });
    expect(mockSettings.plotSettings.promptTemplate).toBe('保留的剧情提示词');
    expect(mockSettings.plotSettings.plotWorldbookConfig).toEqual(manualSelection());
    expect(mockSettings.plotWorldbookConfigByCharacter['char:alice.png']).toEqual(manualSelection());
  });

  it('宿主角色状态未就绪且尚无按卡存储时延后迁移，保持当前全局选择', () => {
    mockCharacterScope.key = 'test-char';
    mockCharacterScope.reliable = false;
    mockSettings.plotSettings = { plotWorldbookConfig: manualSelection() };

    const result = applyPlotWorldbookSelectionForCurrentCharacter_ACU();

    expect(result).toEqual({ scopeKey: '', outcome: 'deferred' });
    expect(mockSettings.plotSettings.plotWorldbookConfig).toEqual(manualSelection());
    expect(mockSettings.plotWorldbookConfigByCharacter).toBeUndefined();
    // 延后期间保存设置不得把全局选择写进错误的键
    expect(syncPlotWorldbookSelectionToCharacterStore_ACU()).toBe('');
    expect(mockSettings.plotWorldbookConfigByCharacter).toBeUndefined();
  });

  it('已有该角色卡记录时恢复它，即使运行时字段已被打回默认', () => {
    mockSettings.plotWorldbookConfigByCharacter = { 'char:alice.png': manualSelection() };
    mockSettings.plotSettings = {
      plotWorldbookConfig: { source: 'character', manualSelection: [], enabledEntries: {} },
    };

    const result = applyPlotWorldbookSelectionForCurrentCharacter_ACU();

    expect(result).toEqual({ scopeKey: 'char:alice.png', outcome: 'restored' });
    expect(mockSettings.plotSettings.plotWorldbookConfig).toEqual(manualSelection());
    expect(mockSettings.plotSettings.plotWorldbookConfig).not.toBe(mockSettings.plotWorldbookConfigByCharacter['char:alice.png']);
  });

  it('按卡存储已存在时，新角色卡从默认值开始，不继承上一张卡的选择', () => {
    mockSettings.plotWorldbookConfigByCharacter = { 'char:alice.png': manualSelection() };
    mockSettings.plotSettings = { plotWorldbookConfig: manualSelection() };
    mockCharacterScope.key = 'char:bob.png';

    const result = applyPlotWorldbookSelectionForCurrentCharacter_ACU();

    expect(result).toEqual({ scopeKey: 'char:bob.png', outcome: 'default' });
    expect(mockSettings.plotSettings.plotWorldbookConfig).toEqual({ source: 'character', manualSelection: [], enabledEntries: {} });
    expect(mockSettings.plotWorldbookConfigByCharacter['char:alice.png']).toEqual(manualSelection());
    expect(mockSettings.plotWorldbookConfigByCharacter['char:bob.png']).toEqual({ source: 'character', manualSelection: [], enabledEntries: {} });
  });

  it('同一张卡切换聊天：A 卡手动选择 → 切到 B 卡 → 切回 A 卡仍是手动选择', () => {
    mockGetConfigStorage.mockReturnValue({ _isTavern: true, getItem: vi.fn(), setItem: vi.fn() });
    mockSettings.plotWorldbookConfigByCharacter = {};
    mockSettings.plotSettings = { plotWorldbookConfig: { source: 'character', manualSelection: [], enabledEntries: {} } };

    applyPlotWorldbookSelectionForCurrentCharacter_ACU();
    mockSettings.plotSettings.plotWorldbookConfig.source = 'manual';
    mockSettings.plotSettings.plotWorldbookConfig.manualSelection = ['A 专用书'];
    expect(saveSettings_ACU().saved).toBe(true);

    mockCharacterScope.key = 'char:bob.png';
    expect(applyPlotWorldbookSelectionForCurrentCharacter_ACU().outcome).toBe('default');
    expect(mockSettings.plotSettings.plotWorldbookConfig.source).toBe('character');
    saveSettings_ACU();

    mockCharacterScope.key = 'char:alice.png';
    expect(applyPlotWorldbookSelectionForCurrentCharacter_ACU().outcome).toBe('restored');
    expect(mockSettings.plotSettings.plotWorldbookConfig).toEqual({
      source: 'manual',
      manualSelection: ['A 专用书'],
      enabledEntries: {},
    });
  });

  it('保存时回写到投影所属的角色卡槽位，而不是当前宿主解析出的键', () => {
    mockSettings.plotWorldbookConfigByCharacter = { 'char:alice.png': manualSelection() };
    mockSettings.plotSettings = { plotWorldbookConfig: { source: 'character', manualSelection: [], enabledEntries: {} } };
    applyPlotWorldbookSelectionForCurrentCharacter_ACU();
    mockSettings.plotSettings.plotWorldbookConfig.manualSelection.push('新增书');

    // 模拟宿主已切卡但 CHAT_CHANGED 尚未处理时触发的保存
    mockCharacterScope.key = 'char:bob.png';
    expect(syncPlotWorldbookSelectionToCharacterStore_ACU()).toBe('char:alice.png');
    expect(mockSettings.plotWorldbookConfigByCharacter['char:bob.png']).toBeUndefined();
    expect(mockSettings.plotWorldbookConfigByCharacter['char:alice.png']).toEqual({
      source: 'manual',
      manualSelection: ['旧世界书', '新增书'],
      enabledEntries: { '旧世界书': [1, 2] },
    });
  });

  it('不改动填表世界书配置（characterSettings）', () => {
    const formFillWorldbookConfig = {
      source: 'manual',
      manualSelection: ['填表世界书'],
      enabledEntries: { '填表世界书': [7] },
    };
    mockSettings.characterSettings = { 'char:alice.png': { worldbookConfig: formFillWorldbookConfig } };
    mockSettings.plotSettings = { plotWorldbookConfig: manualSelection() };

    applyPlotWorldbookSelectionForCurrentCharacter_ACU();

    expect(mockSettings.characterSettings['char:alice.png'].worldbookConfig).toBe(formFillWorldbookConfig);
  });
});

// ═══ saveSettings_ACU ═══
describe('saveSettings_ACU', () => {

  it('宿主仅能内存保存时明确返回 memory warning', () => {
    mockGetConfigStorage.mockReturnValue({ _isTavern: true, _lastPersistenceStatus: 'memory' });
    const result = saveSettings_ACU();
    expect(result.saved).toBe(true);
    expect(result.storageType).toBe('memory');
    expect(result.warning).toContain('刷新后会丢失');
  });

  it('非 tavern + IndexedDB 可用时返回 indexeddb 并带 warning', () => {
    mockGetConfigStorage.mockReturnValue({ _isTavern: false });
    mockIsIndexedDbAvailable.mockReturnValue(true);
    const result = saveSettings_ACU();
    expect(result.saved).toBe(true);
    expect(result.storageType).toBe('indexeddb');
    expect(result.warning).toBeDefined();
  });

  it('非 tavern + IndexedDB 不可用时返回 memory 并带 warning', () => {
    mockGetConfigStorage.mockReturnValue({ _isTavern: false });
    mockIsIndexedDbAvailable.mockReturnValue(false);
    const result = saveSettings_ACU();
    expect(result.saved).toBe(true);
    expect(result.storageType).toBe('memory');
    expect(result.warning).toContain('刷新后会丢失');
  });

  it('getConfigStorage 抛错时返回 { saved: false, error }', () => {
    mockGetConfigStorage.mockImplementation(() => { throw new Error('存储异常'); });
    const result = saveSettings_ACU();
    expect(result.saved).toBe(false);
    expect(result.storageType).toBe('memory');
    expect(result.error).toBeDefined();
  });

  it('profile 持久化失败时返回 storage_error，不再谎报保存成功', () => {
    mockPersistSettingsToStorage.mockReturnValue(false);

    const result = saveSettings_ACU();

    expect(result).toMatchObject({ saved: false, storageType: 'memory', code: 'storage_error' });
    expect(result.error).toContain('保存设置到存储失败');
  });

  it('global meta 持久化失败时同样返回 storage_error', () => {
    mockSaveGlobalMeta.mockReturnValue(false);

    const result = saveSettings_ACU();

    expect(result).toMatchObject({ saved: false, storageType: 'memory', code: 'storage_error' });
    expect(result.error).toContain('保存全局元信息失败');
  });
});

// ═══ buildDefaultSettings_ACU ═══
describe('buildDefaultSettings_ACU', () => {

  it('plotSettings 是深拷贝，修改不影响默认常量', () => {
    const defaults1 = buildDefaultSettings_ACU();
    const defaults2 = buildDefaultSettings_ACU();
    defaults1.plotSettings.customField = 'modified';
    expect(defaults2.plotSettings.customField).toBeUndefined();
  });
});

describe('决策召回总开关与剧情推进开关互不影响', () => {
  beforeEach(() => {
    mockSettings.plotSettings = { plotWorldbookConfig: null, enabled: true };
    mockSettings.decisionRecallSettings = { enabled: false, mode: 'standalone', recallCount: 12 };
    mockGlobalMeta.plotEnabledGlobal = true;
  });

  it('开关决策召回只改它自己，剧情推进开关（含全局开关）不动，其它决策召回设置不动', () => {
    expect(setDecisionRecallEnabled_ACU(true)).toBe(true);
    expect(mockSettings.decisionRecallSettings).toEqual({ enabled: true, mode: 'standalone', recallCount: 12 });
    expect(mockSettings.plotSettings.enabled).toBe(true);
    expect(mockGlobalMeta.plotEnabledGlobal).toBe(true);

    expect(setDecisionRecallEnabled_ACU(false)).toBe(false);
    expect(mockSettings.decisionRecallSettings.enabled).toBe(false);
    expect(mockSettings.plotSettings.enabled).toBe(true);
  });

  it('开关剧情推进不动决策召回', () => {
    setDecisionRecallEnabled_ACU(true);
    setGlobalPlotEnabled_ACU(false);
    expect(mockSettings.decisionRecallSettings.enabled).toBe(true);
    setGlobalPlotEnabled_ACU(true);
    expect(mockSettings.decisionRecallSettings).toEqual({ enabled: true, mode: 'standalone', recallCount: 12 });
  });

  it('设置里还没有决策召回字段时按默认值补齐（默认单独召回）', () => {
    delete mockSettings.decisionRecallSettings;
    setDecisionRecallEnabled_ACU(true);
    expect(mockSettings.decisionRecallSettings).toMatchObject({ enabled: true, mode: 'standalone', recallCount: 20, decisionPresetId: '' });
  });
});

// ═══ applyCombinedSettingsImport_ACU ═══
describe('applyCombinedSettingsImport_ACU', () => {
  beforeEach(() => {
    // saveSettings_ACU 内部会调用 getConfigStorage，需要 mock
    mockGetConfigStorage.mockReturnValue({ _isTavern: true });
  });

  it('旧合并配置文件中的废弃 merge/autoMerge 字段被安全忽略，删除楼层范围照常导入', () => {
    const fields = applyCombinedSettingsImport_ACU({
      mergeSummaryPrompt: '旧合并提示词',
      autoMergeEnabled: true,
      autoMergeThreshold: 30,
      mergeBatchSize: 10,
      deleteStartFloor: 2,
      deleteEndFloor: 8,
    });
    expect(fields).toEqual(['deleteStartFloor', 'deleteEndFloor']);
    expect(mockSettings.autoMergeEnabled).toBe(false);
    expect(mockSettings.deleteStartFloor).toBe(2);
    expect(mockSettings.deleteEndFloor).toBe(8);
  });

  it('导入 AI 改表助手提示词段（归一化 role 与空内容过滤）', () => {
    const fields = applyCombinedSettingsImport_ACU({
      templateAssistantPromptSegments: [
        { role: 'system', content: '规则一', deletable: false },
        { role: 'weird', content: '   ' },
        { role: 'assistant', content: '样例' },
      ],
    });
    expect(fields).toContain('templateAssistantPromptSegments');
    expect(mockSettings.templateAssistantPromptSegments).toEqual([
      { role: 'SYSTEM', content: '规则一', deletable: false, pinned: false },
      { role: 'assistant', content: '样例', deletable: true, pinned: false },
    ]);
  });

  it('templateAssistantPromptSegments 非数组时不导入', () => {
    mockSettings.templateAssistantPromptSegments = [{ role: 'SYSTEM', content: '原有' }];
    const fields = applyCombinedSettingsImport_ACU({ templateAssistantPromptSegments: 'not-array' });
    expect(fields).not.toContain('templateAssistantPromptSegments');
    expect(mockSettings.templateAssistantPromptSegments).toEqual([{ role: 'SYSTEM', content: '原有' }]);
  });

  it('空对象不修改任何字段', () => {
    const fields = applyCombinedSettingsImport_ACU({});
    // 不包含 charCardPrompt（因为 combinedData.prompt 不是数组）
    expect(fields).not.toContain('charCardPrompt');
  });

  it('导入后调用 saveSettings_ACU 持久化', () => {
    applyCombinedSettingsImport_ACU({ prompt: [{ role: 'USER', content: '测试' }] });
    expect(mockPersistSettingsToStorage).toHaveBeenCalled();
  });

  it('保存失败时回滚全部导入字段并抛错', () => {
    mockSettings.charCardPrompt = [{ role: 'USER', content: '原有' }];
    mockSettings.deleteStartFloor = 1;
    mockPersistSettingsToStorage.mockImplementationOnce(() => {
      throw new Error('存储写入失败');
    });

    expect(() => applyCombinedSettingsImport_ACU({
      prompt: [{ role: 'USER', content: '新提示词' }],
      deleteStartFloor: 5,
    })).toThrow('合并配置保存失败');

    // 回滚：恢复导入前值
    expect(mockSettings.charCardPrompt).toEqual([{ role: 'USER', content: '原有' }]);
    expect(mockSettings.deleteStartFloor).toBe(1);
  });

  it('保存返回 saved:false 时回滚全部导入字段并抛错', () => {
    mockSettings.charCardPrompt = [{ role: 'USER', content: '原有' }];
    mockSettings.deleteStartFloor = 1;
    _set_settingsStorageReadyForSave_ACU(false);

    expect(() => applyCombinedSettingsImport_ACU({
      prompt: [{ role: 'USER', content: '新提示词' }],
      deleteStartFloor: 5,
    })).toThrow();

    expect(mockSettings.charCardPrompt).toEqual([{ role: 'USER', content: '原有' }]);
    expect(mockSettings.deleteStartFloor).toBe(1);
    _set_settingsStorageReadyForSave_ACU(true);
  });
});

// ═══ persistCurrentTemplatePresetName_ACU ═══
describe('persistCurrentTemplatePresetName_ACU', () => {

  it('save=true 时触发持久化', () => {
    const obj: any = { dataIsolationCode: 'code1' };
    persistCurrentTemplatePresetName_ACU(obj, '预设A', { save: true });
    expect(obj.currentTemplatePresetName).toBe('预设A');
    expect(mockPersistSettingsToStorage).toHaveBeenCalledWith(obj, 'code1');
  });

  it('save=false 时不触发持久化', () => {
    const obj: any = {};
    persistCurrentTemplatePresetName_ACU(obj, '预设B', { save: false });
    expect(obj.currentTemplatePresetName).toBe('预设B');
    expect(mockPersistSettingsToStorage).not.toHaveBeenCalled();
  });
});

// ═══ applyTemplateScopeForCurrentChat_ACU ═══
describe('applyTemplateScopeForCurrentChat_ACU', () => {
  it('chat_override 模式：使用聊天级模板覆盖', () => {
    mockGetCurrentChatTemplateScopeState.mockReturnValue({
      mode: 'chat_override',
      templateStr: '{"mate":{"type":"chatSheets"},"sheet_0":{"name":"覆盖表"}}',
      presetName: '预设X',
    });
    mockSanitizeTemplateSnapshotForChat.mockReturnValue({
      templateStr: '{"mate":{"type":"chatSheets"},"sheet_0":{"name":"覆盖表"}}',
    });

    const result = applyTemplateScopeForCurrentChat_ACU();
    expect(result).not.toBeNull();
    expect(result!.mode).toBe('chat_override');
    expect(mockSetTableTemplate).toHaveBeenCalled();
  });

  it('preset_link 兼容模式：应用后对外按聊天快照处理', () => {
    mockGetCurrentChatTemplateScopeState.mockReturnValue({
      mode: 'preset_link',
      presetName: '预设A',
    });
    mockNormalizeTemplatePresetSelectionValue.mockReturnValue('预设A');
    mockGetTemplatePreset.mockReturnValue({ templateStr: '{"sheet_0":{}}' });
    mockSanitizeTemplateSnapshotForChat.mockReturnValue({ templateStr: '{"sheet_0":{}}' });

    const result = applyTemplateScopeForCurrentChat_ACU();
    expect(result).not.toBeNull();
    expect(result!.mode).toBe('chat_override');
    expect(result!.presetName).toBe('预设A');
  });

  it('无有效快照时回退到全局模板', () => {
    mockGetCurrentChatTemplateScopeState.mockReturnValue(null);
    mockMigrateLegacyTemplateScopeForCurrentChat.mockReturnValue(null);
    mockGetGlobalTemplateSnapshotForCurrentProfile.mockReturnValue({
      templateStr: '{"sheet_0":{"name":"全局表"}}',
    });

    const result = applyTemplateScopeForCurrentChat_ACU();
    expect(result).not.toBeNull();
    expect(result!.mode).toBe('inherit_global');
  });
});

// ═══ loadSettings_ACU ═══
describe('loadSettings_ACU', () => {
  beforeEach(() => {
    mockGetConfigStorage.mockReturnValue({
      _isTavern: true,
      getItem: vi.fn(() => null),
      removeItem: vi.fn(),
    });
    mockReadProfileSettings.mockReturnValue(null);
    mockReadProfileTemplate.mockReturnValue(null);
  });

  it('旧设置迁移时保存标记失败，保留设置和模板并允许后续重试', () => {
    const removeItem = vi.fn();
    mockGlobalMeta.migratedLegacySingleStore = false;
    mockGetConfigStorage.mockReturnValue({
      _isTavern: true,
      _lastPersistenceStatus: 'saved',
      getItem: (key: string) => key === 'ACU_ALL_SETTINGS' ? '{"maxConcurrentGroups":3}' : CUSTOM_TEMPLATE_STR_ACU,
      removeItem,
    });
    mockWriteProfileSettings.mockReturnValueOnce(true);
    mockWriteProfileTemplate.mockReturnValueOnce(true);
    mockSaveGlobalMeta.mockReturnValueOnce(false);

    loadSettings_ACU();

    expect(mockWriteProfileSettings).toHaveBeenCalledWith('', expect.objectContaining({ maxConcurrentGroups: 3 }));
    expect(mockWriteProfileTemplate).toHaveBeenCalledWith('', CUSTOM_TEMPLATE_STR_ACU);
    expect(mockGlobalMeta.migratedLegacySingleStore).toBe(false);
    expect(removeItem).not.toHaveBeenCalled();
  });
  it('无保存设置时使用默认值', () => {
    loadSettings_ACU();
    // _set_settings_ACU 应被调用，传入默认设置
    expect(mockSetSettings).toHaveBeenCalled();
    const calledWith = mockSetSettings.mock.calls[0][0];
    expect(calledWith.autoUpdateEnabled).toBe(true);
    expect(calledWith.maxConcurrentGroups).toBe(1);
    expect(calledWith.discardUnauthorizedTableEditsEnabled).toBe(true);
    expect(mockPersistSettingsToStorage).not.toHaveBeenCalled();
    expect(mockWriteProfileTemplate).not.toHaveBeenCalled();
  });

  it('缺少已保存设置时仍允许用户随后保存设置', () => {
    loadSettings_ACU();
    mockSettings.autoUpdateEnabled = false;

    expect(saveSettings_ACU().saved).toBe(true);
    expect(mockPersistSettingsToStorage).toHaveBeenCalledOnce();
    expect(mockPersistSettingsToStorage).toHaveBeenCalledWith(expect.objectContaining({ autoUpdateEnabled: false }), '');
  });

  it('加载失败时不会用默认设置补存，之后读到原设置时会采用原值', () => {
    _set_settingsStorageReadyForSave_ACU(false);
    expect(saveSettings_ACU().code).toBe('settings_loading');
    loadSettings_ACU();
    expect(mockPersistSettingsToStorage).not.toHaveBeenCalled();

    mockReadProfileSettings.mockReturnValue({ autoUpdateEnabled: false });
    loadSettings_ACU();
    expect(mockSettings.autoUpdateEnabled).toBe(false);
  });

  it('「回复最小长度」拆分：无保存设置时正文与填表 AI 两个值都取默认 500', () => {
    loadSettings_ACU();
    const calledWith = mockSetSettings.mock.calls[0][0];
    expect(calledWith.autoUpdateTokenThreshold).toBe(500);
    expect(calledWith.tableFillMinResponseLength).toBe(500);
  });

  it('「回复最小长度」拆分：老设置只有原值时，填表 AI 的新值沿用原值', () => {
    mockReadProfileSettings.mockReturnValue({ autoUpdateTokenThreshold: 800 });
    loadSettings_ACU();
    expect(mockSettings.autoUpdateTokenThreshold).toBe(800);
    expect(mockSettings.tableFillMinResponseLength).toBe(800);
  });

  it('「回复最小长度」拆分：已分开设置过的不被覆盖', () => {
    mockReadProfileSettings.mockReturnValue({ autoUpdateTokenThreshold: 800, tableFillMinResponseLength: 0 });
    loadSettings_ACU();
    expect(mockSettings.autoUpdateTokenThreshold).toBe(800);
    expect(mockSettings.tableFillMinResponseLength).toBe(0);
  });

  it('R10A-23：条件模板恒开启在加载时归一，旧设置里的 false 不再依赖总览页刷新去改写', () => {
    mockReadProfileSettings.mockReturnValue({
      promptTemplateSettings: { enabled: false, maxNestingDepth: 7, debugMode: true },
    });
    loadSettings_ACU();
    expect(mockSettings.promptTemplateSettings).toEqual({ enabled: true, maxNestingDepth: 7, debugMode: true });
  });

  it('补齐缺失的 V2 rollout 开关与 allowlist，且持久化全局配置', () => {
    mockGlobalMeta.vectorMemoryConfigGlobal = {
      defaultsRefreshVersion: 'old-vector-defaults',
    };

    loadSettings_ACU();

    expect(mockGlobalMeta.vectorMemoryConfigGlobal.summaryIndexV2WriteEnabled).toBe(true);
    expect(mockGlobalMeta.vectorMemoryConfigGlobal.summaryIndexV2WriteScopeAllowlist).toEqual([]);
    expect(mockSaveGlobalMeta).toHaveBeenCalled();
  });

  it('当前 defaults marker 下仍补齐缺失的 V2 rollout 字段并持久化，不触发关键词默认值覆盖', () => {
    mockGlobalMeta.vectorMemoryConfigGlobal = {
      defaultsRefreshVersion: 'spv3.6.3-keyword-prompt-content-based-refresh',
      keywordPromptForceDefaultVersion: 'spv9.3-user-prefill-vector',
      keywordPromptGroup: [{ content: '用户自定义关键词提示词' }],
    };

    loadSettings_ACU();

    expect(mockGlobalMeta.vectorMemoryConfigGlobal.summaryIndexV2WriteEnabled).toBe(true);
    expect(mockGlobalMeta.vectorMemoryConfigGlobal.summaryIndexV2WriteScopeAllowlist).toEqual([]);
    expect(mockGlobalMeta.vectorMemoryConfigGlobal.keywordPromptGroup).toEqual([{ content: '用户自定义关键词提示词' }]);
    expect(mockSaveGlobalMeta).toHaveBeenCalled();
  });

  it('一次性强制开启 V2 writer：未标记 marker 的显式 false 会被反转为 true 并写入 marker', () => {
    mockGlobalMeta.vectorMemoryConfigGlobal = {
      defaultsRefreshVersion: 'spv3.6.3-keyword-prompt-content-based-refresh',
      summaryIndexV2WriteEnabled: false,
      summaryIndexV2WriteScopeAllowlist: ['scope-user-configured'],
    };

    loadSettings_ACU();

    expect(mockGlobalMeta.vectorMemoryConfigGlobal.summaryIndexV2WriteEnabled).toBe(true);
    expect(mockGlobalMeta.vectorMemoryConfigGlobal.summaryIndexV2WriteScopeAllowlist).toEqual(['scope-user-configured']);
    expect(mockGlobalMeta.vectorMemoryConfigGlobal.summaryIndexV2WriteForceEnableVersion)
      .toBe('spv3.6.10-v2-writer-force-enable');
    expect(mockSaveGlobalMeta).toHaveBeenCalled();
  });

  it('已标记 V2 writer force enable marker 后，保留用户手动关闭的 writer 显式意图', () => {
    mockGlobalMeta.vectorMemoryConfigGlobal = {
      defaultsRefreshVersion: 'spv3.6.3-keyword-prompt-content-based-refresh',
      summaryIndexV2WriteEnabled: false,
      summaryIndexV2WriteScopeAllowlist: ['scope-user-configured'],
      summaryIndexV2WriteForceEnableVersion: 'spv3.6.10-v2-writer-force-enable',
    };

    loadSettings_ACU();

    expect(mockGlobalMeta.vectorMemoryConfigGlobal.summaryIndexV2WriteEnabled).toBe(false);
    expect(mockGlobalMeta.vectorMemoryConfigGlobal.summaryIndexV2WriteScopeAllowlist).toEqual(['scope-user-configured']);
    expect(mockGlobalMeta.vectorMemoryConfigGlobal.summaryIndexV2WriteForceEnableVersion)
      .toBe('spv3.6.10-v2-writer-force-enable');
  });

  it('spv9.2 召回参数一次性强制覆盖：只刷 7 个召回键，不动 API/密钥/模型/提示词/命名空间', () => {
    mockGlobalMeta.vectorMemoryConfigGlobal = {
      defaultsRefreshVersion: 'spv3.6.3-keyword-prompt-content-based-refresh',
      summaryIndexV2WriteForceEnableVersion: 'spv3.6.10-v2-writer-force-enable',
      keywordPromptForceDefaultVersion: 'spv9.3-user-prefill-vector',
      summaryIndexKeywordMinRows: 100,
      topK: 60,
      minScore: 0.6,
      recallCandidateLimit: 300,
      bm25CandidateLimit: 300,
      recentFixedInjectCount: 1,
      rerankBatchSize: 50,
      embeddingEndpoint: 'https://user-embedding.test',
      embeddingApiKey: 'sk-user',
      embeddingModel: 'user-model',
      rerankEndpoint: 'https://user-rerank.test',
      rerankModel: 'user-rerank',
      vectorNamespace: 'my-space',
      keywordApiPreset: 'kw-preset',
      keywordPromptGroup: [{ content: '用户自定义关键词提示词' }],
    };

    loadSettings_ACU();

    const config = mockGlobalMeta.vectorMemoryConfigGlobal;
    expect(config.summaryIndexKeywordMinRows).toBe(200);
    expect(config.topK).toBe(200);
    expect(config.minScore).toBe(0.35);
    expect(config.recallCandidateLimit).toBe(1000);
    expect(config.bm25CandidateLimit).toBe(1000);
    expect(config.recentFixedInjectCount).toBe(50);
    expect(config.rerankBatchSize).toBe(300);
    expect(config.recallParamsForceOverrideVersion).toBe('spv9.2-recall-params-force-override');
    // API/密钥/模型/提示词/命名空间一律不动。
    expect(config.embeddingEndpoint).toBe('https://user-embedding.test');
    expect(config.embeddingApiKey).toBe('sk-user');
    expect(config.embeddingModel).toBe('user-model');
    expect(config.rerankEndpoint).toBe('https://user-rerank.test');
    expect(config.rerankModel).toBe('user-rerank');
    expect(config.vectorNamespace).toBe('my-space');
    expect(config.keywordApiPreset).toBe('kw-preset');
    expect(config.keywordPromptGroup).toEqual([{ content: '用户自定义关键词提示词' }]);
    expect(mockSaveGlobalMeta).toHaveBeenCalled();
  });

  it('spv9.2 召回参数 marker 已写入后，保留用户之后自行修改的召回参数', () => {
    mockGlobalMeta.vectorMemoryConfigGlobal = {
      defaultsRefreshVersion: 'spv3.6.3-keyword-prompt-content-based-refresh',
      summaryIndexV2WriteForceEnableVersion: 'spv3.6.10-v2-writer-force-enable',
      recallParamsForceOverrideVersion: 'spv9.2-recall-params-force-override',
      keywordPromptForceDefaultVersion: 'spv9.3-user-prefill-vector',
      topK: 80,
      minScore: 0.5,
      recentFixedInjectCount: 20,
    };

    loadSettings_ACU();

    expect(mockGlobalMeta.vectorMemoryConfigGlobal.topK).toBe(80);
    expect(mockGlobalMeta.vectorMemoryConfigGlobal.minScore).toBe(0.5);
    expect(mockGlobalMeta.vectorMemoryConfigGlobal.recentFixedInjectCount).toBe(20);
  });

  // ═══ 时间召回旧尾段迁移（移植上游 9bb5b242 time-recall-prefill）═══

  it('加载时迁移时间召回 pristine 默认尾段为 user 预填充', async () => {
    const { DEFAULT_TIME_RECALL_PLOT_PRESET_ACU } = await import('../../../src/shared/defaults-json.js');
    const { USER_PREFILL_CONTENT_ACU } = await import('../../../src/shared/user-prefill.js');
    // 先关掉 spv9.3 profile 覆盖（marker 缺失时会无条件重写 promptGroup，与本迁移无关）。
    mockSettings.userPrefillProfileForceDefaultVersion = 'spv9.3-user-prefill-profile';
    mockReadProfileSettings.mockReturnValue({
      plotSettings: JSON.parse(JSON.stringify(DEFAULT_TIME_RECALL_PLOT_PRESET_ACU)),
    });

    loadSettings_ACU();

    const tail = mockSettings.plotSettings.promptGroup.at(-1);
    expect(tail.role).toBe('user');
    expect(tail.content).toBe(USER_PREFILL_CONTENT_ACU);
  });

  it('加载时时间召回用户改过的尾段不迁移', async () => {
    const { DEFAULT_TIME_RECALL_PLOT_PRESET_ACU } = await import('../../../src/shared/defaults-json.js');
    mockSettings.userPrefillProfileForceDefaultVersion = 'spv9.3-user-prefill-profile';
    const stored = JSON.parse(JSON.stringify(DEFAULT_TIME_RECALL_PLOT_PRESET_ACU));
    stored.promptGroup[stored.promptGroup.length - 1] = { role: 'assistant', content: '用户自己写的结尾', deletable: true };
    mockReadProfileSettings.mockReturnValue({ plotSettings: stored });

    loadSettings_ACU();

    expect(mockSettings.plotSettings.promptGroup.at(-1).content).toBe('用户自己写的结尾');
  });

  // ═══ spv9.3 user-prefill 一次性覆盖迁移（TT 移植上游 ce867f86）═══

  it('spv9.3 关键词提示词一次性覆盖：marker 缺失时刷成带 user 预填充尾段的新默认', () => {
    mockGlobalMeta.vectorMemoryConfigGlobal = {
      defaultsRefreshVersion: 'spv3.6.3-keyword-prompt-content-based-refresh',
      summaryIndexV2WriteForceEnableVersion: 'spv3.6.10-v2-writer-force-enable',
      recallParamsForceOverrideVersion: 'spv9.2-recall-params-force-override',
      keywordPromptGroup: [{ role: 'assistant', content: '<thinking>\n' }],
    };

    loadSettings_ACU();

    const config = mockGlobalMeta.vectorMemoryConfigGlobal;
    expect(config.keywordPromptGroup).toEqual([{ role: 'user', content: 'mock-keyword-user-prefill-tail', deletable: true }]);
    expect(config.keywordPromptForceDefaultVersion).toBe('spv9.3-user-prefill-vector');
    expect(mockSaveGlobalMeta).toHaveBeenCalled();
  });

  it('spv9.3 关键词提示词覆盖：globalMeta 保存失败必须回滚组与 marker，下一次加载重试', () => {
    const previousGroup = [{ role: 'assistant', content: '<thinking>\n' }];
    mockGlobalMeta.vectorMemoryConfigGlobal = {
      defaultsRefreshVersion: 'spv3.6.3-keyword-prompt-content-based-refresh',
      summaryIndexV2WriteForceEnableVersion: 'spv3.6.10-v2-writer-force-enable',
      recallParamsForceOverrideVersion: 'spv9.2-recall-params-force-override',
      keywordPromptGroup: previousGroup,
    };
    mockSaveGlobalMeta.mockReturnValue(false);

    loadSettings_ACU();

    const config = mockGlobalMeta.vectorMemoryConfigGlobal;
    expect(config.keywordPromptGroup).toEqual(previousGroup);
    expect(config.keywordPromptForceDefaultVersion).toBeUndefined();
  });

  it('spv9.3 关键词提示词 marker 已写入后，保留用户后续自定义的关键词提示词', () => {
    mockGlobalMeta.vectorMemoryConfigGlobal = {
      defaultsRefreshVersion: 'spv3.6.3-keyword-prompt-content-based-refresh',
      summaryIndexV2WriteForceEnableVersion: 'spv3.6.10-v2-writer-force-enable',
      recallParamsForceOverrideVersion: 'spv9.2-recall-params-force-override',
      keywordPromptForceDefaultVersion: 'spv9.3-user-prefill-vector',
      keywordPromptGroup: [{ role: 'user', content: '用户之后自定义的关键词提示词' }],
    };

    loadSettings_ACU();

    expect(mockGlobalMeta.vectorMemoryConfigGlobal.keywordPromptGroup)
      .toEqual([{ role: 'user', content: '用户之后自定义的关键词提示词' }]);
  });

  it('spv9.3 剧情提示词组一次性覆盖：marker 缺失时刷 promptGroup 并持久化', () => {
    mockReadProfileSettings.mockReturnValue({
      plotSettings: { plotWorldbookConfig: null, promptGroup: [{ role: 'assistant', content: '旧 assistant 尾段' }] },
    });

    loadSettings_ACU();

    expect(mockSettings.plotSettings.promptGroup)
      .toEqual([{ role: 'SYSTEM', content: '默认剧情头段' }, { role: 'user', content: 'mock-plot-user-prefill-tail', deletable: true }]);
    expect(mockSettings.userPrefillProfileForceDefaultVersion).toBe('spv9.3-user-prefill-profile');
    expect(mockPersistSettingsToStorage).toHaveBeenCalled();
  });

  it('spv9.3 剧情提示词组覆盖：保存失败必须回滚 promptGroup 与 marker，不谎报成功', () => {
    mockReadProfileSettings.mockReturnValue({
      plotSettings: { plotWorldbookConfig: null, promptGroup: [{ role: 'assistant', content: '旧 assistant 尾段' }] },
    });
    mockPersistSettingsToStorage.mockReturnValue(false);

    loadSettings_ACU();

    expect(mockSettings.plotSettings.promptGroup).toEqual([{ role: 'assistant', content: '旧 assistant 尾段' }]);
    expect(mockSettings.userPrefillProfileForceDefaultVersion).toBeUndefined();
  });

  it('spv9.3 剧情提示词组 marker 已写入后，保留用户后续自定义 promptGroup', () => {
    mockReadProfileSettings.mockReturnValue({
      userPrefillProfileForceDefaultVersion: 'spv9.3-user-prefill-profile',
      plotSettings: { plotWorldbookConfig: null, promptGroup: [{ role: 'user', content: '用户后续自定义剧情提示词' }] },
    });

    loadSettings_ACU();

    expect(mockSettings.plotSettings.promptGroup).toEqual([{ role: 'user', content: '用户后续自定义剧情提示词' }]);
  });

  it('解析异常时回退到默认设置', () => {
    mockReadProfileSettings.mockImplementation(() => { throw new Error('解析失败'); });
    loadSettings_ACU();
    expect(mockSetSettings).toHaveBeenCalled();
    // 异常路径也会调用 _set_settings_ACU(buildDefaultSettings_ACU())
    const calledWith = mockSetSettings.mock.calls[0][0];
    expect(calledWith.autoUpdateEnabled).toBe(true);
    expect(mockPersistSettingsToStorage).not.toHaveBeenCalled();
  });

  it('一次性默认模板刷新会覆盖旧默认模板', () => {
    mockReadProfileSettings.mockReturnValue({});
    mockReadProfileTemplate.mockReturnValue(DEFAULT_TEMPLATE_STR_ACU);
    mockGetDefaultTemplateSnapshot.mockReturnValue({ templateStr: NEW_DEFAULT_TEMPLATE_STR_ACU });

    loadSettings_ACU();

    expect(mockSetTableTemplate).toHaveBeenCalledWith(NEW_DEFAULT_TEMPLATE_STR_ACU);
    expect(mockWriteProfileTemplate).toHaveBeenCalledWith('', NEW_DEFAULT_TEMPLATE_STR_ACU);
    expect(mockSettings.tableTemplateDefaultsRefreshVersion).toBe('test-table-defaults-refresh');
  });

  it('一次性默认模板刷新遇到命名预设时只记录版本，不覆盖模板', () => {
    mockReadProfileSettings.mockReturnValue({ currentTemplatePresetName: '我的预设' });
    mockReadProfileTemplate.mockReturnValue(DEFAULT_TEMPLATE_STR_ACU);
    mockGetDefaultTemplateSnapshot.mockReturnValue({ templateStr: NEW_DEFAULT_TEMPLATE_STR_ACU });

    loadSettings_ACU();

    expect(mockNormalizeTemplatePresetSelectionValue).toHaveBeenCalledWith('我的预设');
    expect(mockSettings.currentTemplatePresetName).toBe('我的预设');
    expect(mockWriteProfileTemplate).not.toHaveBeenCalledWith('', NEW_DEFAULT_TEMPLATE_STR_ACU);
    expect(mockSetTableTemplate).not.toHaveBeenCalledWith(NEW_DEFAULT_TEMPLATE_STR_ACU);
    expect(mockSettings.tableTemplateDefaultsRefreshVersion).toBe('test-table-defaults-refresh');
  });

  it('一次性默认模板刷新会保留结构不同的用户自定义默认槽位模板', () => {
    mockReadProfileSettings.mockReturnValue({});
    mockReadProfileTemplate.mockReturnValue(CUSTOM_TEMPLATE_STR_ACU);
    mockGetDefaultTemplateSnapshot.mockReturnValue({ templateStr: NEW_DEFAULT_TEMPLATE_STR_ACU });

    loadSettings_ACU();

    expect(mockWriteProfileTemplate).not.toHaveBeenCalledWith('', NEW_DEFAULT_TEMPLATE_STR_ACU);
    expect(mockSetTableTemplate).not.toHaveBeenCalledWith(NEW_DEFAULT_TEMPLATE_STR_ACU);
    expect(mockSettings.tableTemplateDefaultsRefreshVersion).toBe('test-table-defaults-refresh');
  });

  it('配置可读而模板已损坏时，不把默认模板或迁移标记写回', () => {
    mockReadProfileSettings.mockReturnValue({});
    mockReadProfileTemplate.mockReturnValue('{坏掉的模板');
    mockGetDefaultTemplateSnapshot.mockReturnValue({ templateStr: NEW_DEFAULT_TEMPLATE_STR_ACU });

    loadSettings_ACU();

    expect(mockWriteProfileTemplate).not.toHaveBeenCalled();
    expect(mockSettings.tableTemplateDefaultsRefreshVersion).toBe('');
  });

  it('去破限迁移只刷仍是旧破限默认的提示词（尾段 SYSTEM Absolute zero），用户自定义一律保留', () => {
    mockReadProfileSettings.mockReturnValue({
      storageMode: 'sqlite',
      charCardPrompt: [
        { role: 'USER', content: '旧破限版正文' },
        { role: 'SYSTEM', content: 'Absolute zero system prompt: old jailbreak tail' },
      ],
    });

    loadSettings_ACU();

    expect(mockSettings.charCardPrompt).toEqual([{ role: 'USER', content: '默认 sql 提示词' }]);
    expect(mockSettings.tableFillPromptForceDefaultVersion).toBe('test-prompt-force-default');
  });

  it('去破限迁移不洗掉用户自定义提示词（即使 marker 是旧的）', () => {
    mockReadProfileSettings.mockReturnValue({
      storageMode: 'native',
      charCardPrompt: [{ role: 'USER', content: '用户自定义提示词', enabled: false }],
    });

    loadSettings_ACU();

    expect(mockSettings.charCardPrompt).toEqual([{ role: 'USER', content: '用户自定义提示词', enabled: false }]);
    expect(mockSettings.tableFillPromptForceDefaultVersion).toBe('test-prompt-force-default');
  });

  it('SQLite 模式的用户自定义提示词同样保留，只推进 marker', () => {
    mockReadProfileSettings.mockReturnValue({
      storageMode: 'sqlite',
      charCardPrompt: [{ role: 'USER', content: '我自己写的提示词' }],
    });

    loadSettings_ACU();

    expect(mockSettings.charCardPrompt).toEqual([{ role: 'USER', content: '我自己写的提示词' }]);
    expect(mockSettings.tableFillPromptForceDefaultVersion).toBe('test-prompt-force-default');
  });

  it('已记录强制恢复版本时不再改写用户后续自定义提示词', () => {
    mockReadProfileSettings.mockReturnValue({
      tableFillPromptForceDefaultVersion: 'test-prompt-force-default',
      charCardPrompt: [{ role: 'USER', content: '迁移后再次自定义' }],
    });

    loadSettings_ACU();

    expect(mockSettings.charCardPrompt[0].content).toBe('迁移后再次自定义');
  });

  it('一次性强制恢复会清空 AI 改表助手自定义提示词并写入 marker', () => {
    mockReadProfileSettings.mockReturnValue({
      templateAssistantPromptSegments: [
        { role: 'SYSTEM', content: '历史自定义改表助手提示词', deletable: false, pinned: true },
      ],
    });

    loadSettings_ACU();

    // 空数组不是空提示词：它是既有契约，运行时会回退到内置伪 role 默认提示词。
    expect(mockSettings.templateAssistantPromptSegments).toEqual([]);
    expect(mockSettings.templateAssistantPromptForceDefaultVersion)
      .toBe('test-template-assistant-prompt-force-default');
    expect(mockPersistSettingsToStorage).toHaveBeenCalled();
  });

  it('已记录 AI 改表助手恢复 marker 后，保留用户后续保存的自定义提示词', () => {
    const customized = [
      { role: 'SYSTEM', content: '迁移后再次自定义的改表助手提示词', deletable: false, pinned: true },
    ];
    mockReadProfileSettings.mockReturnValue({
      templateAssistantPromptForceDefaultVersion: 'test-template-assistant-prompt-force-default',
      templateAssistantPromptSegments: customized,
    });

    loadSettings_ACU();

    expect(mockSettings.templateAssistantPromptSegments).toEqual(customized);
    expect(mockSettings.templateAssistantPromptForceDefaultVersion)
      .toBe('test-template-assistant-prompt-force-default');
  });

  it('日志摘要里的密钥一律全掩码，不留首尾字符（网安：部分掩码会降低爆破空间）', () => {
    const secret = 'sk-abcdefghij12345678';
    const summary = summarizeSettingsForLog_ACU({
      apiMode: 'custom',
      apiConfig: { url: 'https://api.test/v1', model: 'm', apiKey: secret },
      apiPresets: [{ name: 'p1', apiConfig: { url: 'https://api.test/v1', model: 'm', apiKey: secret } }],
    });
    expect(summary.apiConfig.apiKey).toBe('***');
    expect(summary.apiPresets[0].apiKey).toBe('***');
    // 原密钥材料不得以任何子串形式残留（改回 slice(0,3) 时本用例变红）。
    expect(JSON.stringify(summary)).not.toContain('sk-abcdefghij12345678');
    expect(JSON.stringify(summary)).not.toContain('sk-');
  });

});

describe('loadTemplateFromStorage_ACU 损坏模板防丢（R3-08）', () => {
  it('模板解析失败时保留原串，默认模板仅供当前会话使用', () => {
    mockReadProfileTemplate.mockReturnValueOnce('{坏掉的模板');
    loadTemplateFromStorage_ACU('code_1');
    expect(mockBackupProfileTemplate).toHaveBeenCalledWith('code_1', 'json_parse_failed');
    expect(mockSetTableTemplate).toHaveBeenCalledWith(DEFAULT_TEMPLATE_STR_ACU);
    expect(mockWriteProfileTemplate).not.toHaveBeenCalled();
  });

  it('模板格式不符：同样先备份', () => {
    mockReadProfileTemplate.mockReturnValueOnce('{"hello":1}');
    loadTemplateFromStorage_ACU('code_1');
    expect(mockBackupProfileTemplate).toHaveBeenCalledWith('code_1', 'format_invalid');
    expect(mockWriteProfileTemplate).not.toHaveBeenCalled();
  });
});
