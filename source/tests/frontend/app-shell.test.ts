// @vitest-environment jsdom
import { createApp, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockSettings = vi.hoisted(() => ({
  apiConfig: { url: 'https://api.example.com/v1', model: 'gpt-4o', apiKey: '' },
  autoUpdateFrequency: 2,
  skipUpdateFloors: 0,
  plotSettings: { enabled: true },
  decisionRecallSettings: { enabled: true, mode: 'standalone' },
  apiPresets: [],
  decisionApiPresets: [],
  contentOptimizationSettings: { enabled: false },
  tokenSavingsSettings: { enabled: false, autoChronicle: false },
  continuationSettings: { enabled: false },
}));

vi.mock('../../src/service/runtime/state-manager', () => ({
  settings_ACU: mockSettings,
  currentChatFileIdentifier_ACU: 'demo.jsonl',
  coreApisAreReady_ACU: true,
  currentJsonTableData_ACU: {
    sheet_1: { name: '人物表', content: [['姓名', '关系'], ['阿青', '同伴']], updateConfig: { updateFrequency: 1, skipFloors: 0 } },
  },
  getCurrentIsolationKey_ACU: () => '',
  requestTableFillStop_ACU: vi.fn(),
  onTableFillRunEnded_ACU: () => () => {},
  _set_manualExtraHint_ACU: vi.fn(),
  _set_wasStoppedByUser_ACU: vi.fn(),
}));
vi.mock('../../src/service/chat/chat-service', () => ({
  getChatArray_ACU: () => [{ is_user: false, mes: 'hello' }],
  restoreInterruptedManualRefill_ACU: vi.fn(),
}));
vi.mock('../../src/service/settings/settings-readers', () => ({
  getCurrentTableDisplayData_ACU: () => ({
    sheet_1: { name: '人物表', content: [['姓名', '关系'], ['阿青', '同伴']], updateConfig: { updateFrequency: 1, skipFloors: 0 } },
  }),
  getCurrentWorldbookConfig_ACU: () => ({ injectionTarget: 'character', enabledWorldbooks: [] }),
  hasRuntimeTableData_ACU: () => true,
}));
vi.mock('../../src/service/settings/settings-service', () => ({
  saveSettings_ACU: vi.fn(() => ({ saved: true, storageType: 'tavern' })),
  loadSettings_ACU: vi.fn(),
  applyTemplateScopeForCurrentChat_ACU: vi.fn(),
  setGlobalPlotEnabled_ACU: vi.fn((v: boolean) => { mockSettings.plotSettings.enabled = v; return v; }),
  setDecisionRecallEnabled_ACU: vi.fn((v: boolean) => { mockSettings.decisionRecallSettings.enabled = v; return v; }),
  setSummaryVectorIndexMode_ACU: vi.fn(),
  applyCombinedSettingsImport_ACU: vi.fn(() => []),
}));
vi.mock('../../src/service/table/table-history', () => ({
  resolveTableHistoryStatesFromChat_ACU: () => new Map([['sheet_1', { lastTrackedUpdateAiFloor: 1 }]]),
}));
vi.mock('../../src/service/table/manual-refill-session', () => ({
  readManualRefillSession_ACU: () => null,
}));
vi.mock('../../src/service/template/chat-scope', () => ({
  getSortedSheetKeys_ACU: (obj: Record<string, any>) => Object.keys(obj || {}),
  applyTemplateScopeForCurrentChat_ACU: vi.fn(),
}));
vi.mock('../../src/service/template/template-preset-service', () => ({
  listTemplatePresetNames_ACU: () => ['默认模板'],
  resolveActiveTemplatePresetName_ACU: () => '默认模板',
  applyTemplatePresetToCurrent_ACU: vi.fn(async () => ({ ok: true })),
  upsertTemplatePreset_ACU: vi.fn(() => ({ ok: true })),
  resolveTemplateForExport_ACU: vi.fn(() => ({})),
}));
vi.mock('../../src/service/worldbook/worldbook-service', () => ({
  listLorebooks_ACU: vi.fn(async () => []),
  getCurrentCharPrimaryLorebook_ACU: vi.fn(async () => null),
}));
vi.mock('../../src/service/table/table-storage-strategy', () => ({
  getActiveStorageProvider: () => null,
  getStorageRuntimeHealth_ACU: () => ({ status: 'ok' }),
  hydrateStorageProviderFromSnapshot_ACU: vi.fn(async () => ({ ok: true })),
  reloadStorageProvider: vi.fn(async () => ({ ok: true })),
}));
vi.mock('../../src/service/agent/agent-favorite-worldbooks', () => ({
  readFavoriteWorldbookNames_ACU: () => [],
  writeFavoriteWorldbookNames_ACU: (names: string[]) => ({ names, saved: true }),
}));
vi.mock('../../src/service/vector/vector-memory-config', () => ({
  getCurrentVectorMemoryConfig_ACU: () => ({}),
  updateGlobalVectorMemoryConfigFields_ACU: vi.fn(),
  validateSummaryVectorIndexConfig_ACU: () => ({ valid: true, errors: [] }),
}));
vi.mock('../../src/service/flight-mode/flight-mode-state', () => ({
  getCurrentFlightModeState_ACU: () => ({ enabled: false }),
}));
vi.mock('../../src/service/flight-mode/flight-mode-transition', () => ({
  enableFlightMode_ACU: vi.fn(async () => ({ ok: true })),
  disableFlightMode_ACU: vi.fn(async () => ({ ok: true })),
}));
vi.mock('../../src/service/worldbook/injection-engine-state', () => ({
  resetScriptStateForNewChat_ACU: vi.fn(async () => {}),
}));
vi.mock('../../src/service/worldbook/pipeline', () => ({
  loadAllChatMessages_ACU: vi.fn(async () => {}),
  refreshMergedDataAndNotify_ACU: vi.fn(async () => ({ degraded: false })),
}));

import AppShell from '../../src/frontend/shell/AppShell.vue';
import { resetFrontendStorageForTests } from '../../src/frontend/state/storage';
import { useFrontendUiStore } from '../../src/frontend/state/ui-store';

describe('AppShell 四入口与模式切换', () => {
  beforeEach(() => {
    resetFrontendStorageForTests();
    document.body.innerHTML = '';
    mockSettings.plotSettings.enabled = true;
    mockSettings.decisionRecallSettings = { enabled: true, mode: 'standalone' };
  });

  it('渲染四个文字入口，切换模式不启停任何业务功能', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const root = document.createElement('div');
    document.body.appendChild(root);
    const app = createApp(AppShell, { onClose: () => {} });
    app.use(pinia);
    app.mount(root);
    await nextTick();

    const text = root.textContent || '';
    expect(text).toContain('当前聊天');
    expect(text).toContain('表格');
    expect(text).toContain('剧情');
    expect(text).toContain('设置');
    expect(text).toContain('剧情推进已暂停');

    const ui = useFrontendUiStore(pinia);
    ui.setMode('advanced');
    await nextTick();
    expect(mockSettings.plotSettings.enabled).toBe(true);
    expect(mockSettings.decisionRecallSettings.enabled).toBe(true);

    // 点击「查看原因」直达剧情里的召回规则详情
    ui.navigate('plot', { kind: 'decision-recall', title: '纪要召回' });
    await nextTick();
    expect(root.textContent).toContain('纪要召回规则');
    expect(root.textContent).toContain('单独召回（暂停剧情推进）');

    app.unmount();
  });
});
