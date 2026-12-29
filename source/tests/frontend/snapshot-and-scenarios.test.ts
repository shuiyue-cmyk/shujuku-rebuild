import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  settings: {
    apiConfig: { url: 'https://api.example.com/v1', model: 'gpt-test', apiKey: '' },
    autoUpdateFrequency: 2,
    skipUpdateFloors: 1,
    decisionRecallSettings: { enabled: false, mode: 'standalone' },
  } as any,
  chatId: 'chat-a.jsonl',
  isolationKey: '',
  coreReady: true,
  hasRuntime: true,
  chat: [{ is_user: false, mes: 'a1' }, { is_user: false, mes: 'a2' }, { is_user: false, mes: 'a3' }, { is_user: false, mes: 'a4' }] as any[],
  displayData: {
    sheet_1: {
      name: '角色表',
      content: [['姓名', '状态'], ['林音', '正常']],
      updateConfig: { updateFrequency: 1, skipFloors: 1 },
    },
  } as Record<string, any>,
  history: {
    sheet_1: { lastTrackedUpdateAiFloor: 1 },
  } as Record<string, any>,
  session: null as any,
  throwOnRead: false,
}));

vi.mock('../../src/service/runtime/state-manager', () => ({
  get settings_ACU() {
    if (mockState.throwOnRead) throw new Error('settings store offline');
    return mockState.settings;
  },
  get currentChatFileIdentifier_ACU() { return mockState.chatId; },
  get coreApisAreReady_ACU() { return mockState.coreReady; },
  getCurrentIsolationKey_ACU: () => mockState.isolationKey,
}));
vi.mock('../../src/service/chat/chat-service', () => ({
  getChatArray_ACU: () => mockState.chat,
}));
vi.mock('../../src/service/settings/settings-readers', () => ({
  getCurrentTableDisplayData_ACU: () => mockState.displayData,
  hasRuntimeTableData_ACU: () => mockState.hasRuntime,
}));
vi.mock('../../src/service/settings/api-preset-service', () => ({
  resolveDisplayedActiveApiPresetName_ACU: () => '主预设',
}));
vi.mock('../../src/service/table/table-history', () => ({
  resolveTableHistoryStatesFromChat_ACU: () => new Map(Object.entries(mockState.history)),
}));
vi.mock('../../src/service/table/manual-refill-session', () => ({
  readManualRefillSession_ACU: () => mockState.session,
}));
vi.mock('../../src/service/template/chat-scope', () => ({
  getSortedSheetKeys_ACU: (obj: Record<string, any>) => Object.keys(obj || {}),
}));

import {
  clearFrontendSnapshotCacheForTests,
  readHomeSnapshot,
  setFrontendSyncPending,
} from '../../src/frontend/runtime/snapshot';

describe('当前聊天首页场景判定', () => {
  beforeEach(() => {
    clearFrontendSnapshotCacheForTests();
    mockState.throwOnRead = false;
    mockState.settings = {
      apiConfig: { url: 'https://api.example.com/v1', model: 'gpt-test', apiKey: '' },
      autoUpdateFrequency: 2,
      skipUpdateFloors: 1,
      decisionRecallSettings: { enabled: false, mode: 'standalone' },
    };
    mockState.chatId = 'chat-a.jsonl';
    mockState.hasRuntime = true;
    mockState.chat = [{ is_user: false, mes: '1' }, { is_user: false, mes: '2' }, { is_user: false, mes: '3' }, { is_user: false, mes: '4' }];
    mockState.history = { sheet_1: { lastTrackedUpdateAiFloor: 1 } };
    mockState.session = null;
  });

  it('无可用模型时返回 no_model', () => {
    mockState.settings.apiConfig = { url: '', model: '', apiKey: '' };
    const snap = readHomeSnapshot();
    expect(snap.scenario).toBe('no_model');
  });

  it('没有聊天时返回 no_chat', () => {
    mockState.chatId = '';
    const snap = readHomeSnapshot();
    expect(snap.scenario).toBe('no_chat');
  });

  it('存在未记录内容时单列延后楼层并返回 unrecorded', () => {
    const snap = readHomeSnapshot();
    expect(snap.scenario).toBe('unrecorded');
    expect(snap.unrecordedTables).toHaveLength(1);
    expect(snap.unrecordedTables[0].effectiveUnrecorded).toBe(2);
    expect(snap.deferredSummary).toContain('1 条 AI 回复');
  });

  it('同步挂起优先于未记录内容', () => {
    setFrontendSyncPending('世界书写入超时');
    const snap = readHomeSnapshot();
    expect(snap.scenario).toBe('sync_pending');
    expect(snap.syncPendingDetail).toContain('世界书写入超时');
  });

  it('设置读取失败时保留上次已知快照并标注 stale', () => {
    const good = readHomeSnapshot();
    expect(good.chatId).toBe('chat-a.jsonl');

    mockState.throwOnRead = true;
    const failed = readHomeSnapshot();
    expect(failed.scenario).toBe('settings_error');
    expect(failed.stale).toBe(true);
    expect(failed.chatId).toBe('chat-a.jsonl');
    expect(failed.readErrorScope).toBe('设置读取');
  });

  it('所有表已追平时返回 healthy', () => {
    mockState.history = { sheet_1: { lastTrackedUpdateAiFloor: 4 } };
    const snap = readHomeSnapshot();
    expect(snap.scenario).toBe('healthy');
  });
});
