import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  chat: [] as any[],
  saveChat: vi.fn().mockResolvedValue(undefined),
  saveChatStrict: vi.fn().mockResolvedValue(undefined),
  chatIdentifier: 'template-switch-matrix-chat',
  isolationKey: '',
  scopeContainer: null as any,
  guideContainer: null as any,
  globalTemplateStr: '{}',
  configStore: {} as Record<string, string>,
}));

vi.mock('../../src/data/gateways/chat-gateway', () => ({
  getChatArray_ACU: vi.fn(() => mocks.chat),
  saveChatToHost_ACU: mocks.saveChat,
  saveChatToHostStrict_ACU: mocks.saveChatStrict,
}));

vi.mock('../../src/data/repositories/chat-message-data-repo', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/data/repositories/chat-message-data-repo')>()),
  cloneIsolatedData_ACU: vi.fn((message: any) => {
    const raw = message?.TavernDB_ACU_IsolatedData;
    if (typeof raw === 'string') {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    }
    return JSON.parse(JSON.stringify(raw || {}));
  }),
  writeMessageIdentity_ACU: vi.fn((message: any, isolationConfig: any) => {
    if (isolationConfig.enabled) message.TavernDB_ACU_Identity = isolationConfig.code;
    else delete message.TavernDB_ACU_Identity;
  }),
}));

vi.mock('../../src/shared/utils', async () => {
  const actual = await vi.importActual<any>('../../src/shared/utils');
  return {
    ...actual,
    logDebug_ACU: vi.fn(),
    logWarn_ACU: vi.fn(),
    logError_ACU: vi.fn(),
  };
});


vi.mock('../../src/data/storage/chat-history', async importOriginal => {
  const readScope = () => (mocks.scopeContainer ? JSON.parse(JSON.stringify(mocks.scopeContainer)) : null);
  const readGuide = () => (mocks.guideContainer ? JSON.parse(JSON.stringify(mocks.guideContainer)) : null);
  return {
    ...(await importOriginal<typeof import('../../src/data/storage/chat-history')>()),
    getActiveChatStorageIdentity_ACU: vi.fn(() => mocks.chatIdentifier),
    getChatScopedConfigContainer_ACU: vi.fn(readScope),
    peekChatScopedConfigContainer_ACU: vi.fn(readScope),
    getChatSheetGuideContainer_ACU: vi.fn(readGuide),
    peekChatSheetGuideContainer_ACU: vi.fn(readGuide),
    setChatScopedConfigContainer_ACU: vi.fn((_chat: any[], value: any) => {
      mocks.scopeContainer = value ? JSON.parse(JSON.stringify(value)) : null;
    }),
    setChatSheetGuideContainer_ACU: vi.fn((_chat: any[], value: any) => {
      mocks.guideContainer = value ? JSON.parse(JSON.stringify(value)) : null;
    }),
  };
});

vi.mock('../../src/data/repositories/profile-repo', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/data/repositories/profile-repo')>()),
  readProfileTemplateFromStorage_ACU: vi.fn(() => mocks.globalTemplateStr),
  saveCurrentProfileTemplate_ACU: vi.fn(),
}));

vi.mock('../../src/service/settings/settings-service', () => ({
  loadSettings_ACU: vi.fn(),
  saveSettings_ACU: vi.fn(),
  persistCurrentTemplatePresetName_ACU: vi.fn(),
  applyTemplateScopeForCurrentChat_ACU: vi.fn(),
  persistTavernSettings_ACU: vi.fn(),
  getConfigStorage_ACU: vi.fn(() => ({
    getItem: (key: string) => mocks.configStore[key] ?? null,
    setItem: (key: string, value: string) => { mocks.configStore[key] = value; },
  })),
  setGlobalPlotEnabled_ACU: vi.fn(),
  applyCombinedSettingsImport_ACU: vi.fn(),
  setSummaryVectorIndexMode_ACU: vi.fn(),
}));

vi.mock('../../src/data/storage/tavern-storage', () => ({
  getConfigStorage_ACU: vi.fn(() => ({
    getItem: (key: string) => mocks.configStore[key] ?? null,
    setItem: (key: string, value: string) => { mocks.configStore[key] = value; },
    removeItem: (key: string) => { delete mocks.configStore[key]; },
  })),
}));

vi.mock('../../src/service/worldbook/pipeline', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/service/worldbook/pipeline')>()),
  refreshMergedDataAndNotify_ACU: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/service/table/table-storage-strategy', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/service/table/table-storage-strategy')>()),
  reloadStorageProvider: vi.fn().mockResolvedValue(undefined),
  didSqliteFallbackAfterReload_ACU: vi.fn(() => false),
}));

import * as stateManager from '../../src/service/runtime/state-manager';
import { applyChatTemplateSnapshotWithReconciliation_ACU } from '../../src/service/template/template-preset-service';
import { collectV2FullCheckpointIndices_ACU, persistTableMutationLogV2_ACU } from '../../src/service/table/storage-frame-v2-persist';
import { loadTableStateFromFramesV2Detailed_ACU } from '../../src/service/table/storage-frame-v2-replay';


function mate() {
  return { type: 'chatSheets', version: 1 };
}

function sheetFixture(key: string, name: string, columns: string[], orderNo: number, extraSourceData: Record<string, any> = {}) {
  return {
    uid: key,
    name,
    content: [['row_id', ...columns]],
    updateConfig: {},
    exportConfig: {},
    sourceData: { ...extraSourceData },
    orderNo,
  } as any;
}

function templateA() {
  return {
    mate: mate(),
    sheet_role: sheetFixture('sheet_role', '角色表', ['名字', '状态'], 0),
    sheet_note: sheetFixture('sheet_note', '备注表', ['内容'], 1),
  };
}

function templateA2() {
  return {
    mate: mate(),
    sheet_role: sheetFixture('sheet_role', '角色表', ['名字', '状态', '心情'], 0),
    sheet_note: sheetFixture('sheet_note', '备注表', ['内容'], 1),
  };
}

function templateB() {
  return {
    mate: mate(),
    sheet_role: sheetFixture('sheet_role', '角色表', ['名字', '状态'], 0),
    sheet_task: sheetFixture('sheet_task', '任务表', ['标题', '进度'], 1),
  };
}

function templateB2() {
  return {
    mate: mate(),
    sheet_role: sheetFixture('sheet_role', '角色表', ['名字', '状态'], 0),
    sheet_task: sheetFixture('sheet_task', '任务表', ['标题', '进度', '优先级'], 1),
  };
}


function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function buildChat(aiFloorCount: number): any[] {
  const chat: any[] = [];
  for (let i = 0; i < aiFloorCount; i++) {
    if (i > 0) chat.push({ is_user: true, mes: `用户${i}` });
    chat.push({ is_user: false, mes: `AI 楼层 ${i}` });
  }
  return chat;
}

function lastAiIndex(chat: any[]): number {
  for (let i = chat.length - 1; i >= 0; i--) {
    if (chat[i] && !chat[i].is_user) return i;
  }
  throw new Error('聊天中没有 AI 楼层');
}

async function replayData(): Promise<any> {
  const replay = await loadTableStateFromFramesV2Detailed_ACU(undefined, mocks.isolationKey, { updateRuntimeState: false });
  return replay?.data ?? null;
}

function findSheetKeyByName(data: any, name: string): string {
  const entry = Object.entries(data || {}).find(([key, sheet]: [string, any]) =>
    key.startsWith('sheet_') && sheet && typeof sheet === 'object' && sheet.name === name);
  if (!entry) throw new Error(`表「${name}」不存在于数据集，实际有：${Object.keys(data || {}).filter(k => k.startsWith('sheet_')).map(k => (data as any)[k]?.name).join('、')}`);
  return entry[0];
}

function sheetByName(data: any, name: string): any {
  return data[findSheetKeyByName(data, name)];
}

function hasSheetNamed(data: any, name: string): boolean {
  return Object.entries(data || {}).some(([key, sheet]: [string, any]) =>
    key.startsWith('sheet_') && sheet && typeof sheet === 'object' && sheet.name === name);
}

async function switchTemplate(templateObj: any, options: Record<string, any> = {}): Promise<any> {
  const result: any = await applyChatTemplateSnapshotWithReconciliation_ACU(templateObj, { source: 'matrix_test', ...options });
  if (!result?.saved) {
    throw new Error(`切模板失败：${result?.error || JSON.stringify(result?.blockers || result)}`);
  }
  return result;
}

async function fillSheet(sheetName: string, mutateSheet: (sheet: any) => void): Promise<void> {
  const replayed = await replayData();
  const base = replayed ? clone(replayed) : clone(stateManager.currentJsonTableData_ACU);
  if (!base) throw new Error('没有可用的填数基底');
  const sheetKey = findSheetKeyByName(base, sheetName);
  mutateSheet(base[sheetKey]);
  const hasCheckpoint = collectV2FullCheckpointIndices_ACU(mocks.chat, mocks.isolationKey).length > 0;
  const transactionContext = {
    baseRevision: null,
    writeSet: [{ kind: 'all' as const }],
    assertFresh: vi.fn(),
    runCommit: vi.fn(async (task: () => any) => task()),
  };
  const result = await persistTableMutationLogV2_ACU({
    source: 'manual_fill',
    afterData: base,
    operations: hasCheckpoint
      ? [{ kind: 'sheet_replace' as const, sheetKey, sheet: clone(base[sheetKey]), reason: 'manual_crud' as const }]
      : [],
    filledSheetKeys: [sheetKey],
    candidateChangedSheetKeys: [sheetKey],
    groupKeys: [],
    targetMessageIndex: lastAiIndex(mocks.chat),
    isolationKey: mocks.isolationKey,
    transactionContext: transactionContext as any,
    strictSave: true,
  });
  if (!result.saved) throw new Error(`填数失败（${sheetName}）：${result.error}`);
}

function appendRow(sheet: any, rowId: string, visibleCells: string[]): void {
  const width = sheet.content[0].length;
  const row = [rowId, ...visibleCells];
  if (row.length > width) throw new Error(`行宽 ${row.length} 超过表头 ${width}`);
  while (row.length < width) row.push(null);
  sheet.content.push(row);
}

function dataRows(sheet: any): any[][] {
  return sheet.content.slice(1);
}

function headerIndex(sheet: any, columnName: string): number {
  return sheet.content[0].indexOf(columnName);
}


describe.each(['native', 'sqlite'] as const)('端到端切模板矩阵（storageMode=%s）', storageMode => {
  beforeEach(() => {
    mocks.chat.length = 0;
    mocks.chat.push(...buildChat(6));
    Object.assign(stateManager.settings_ACU, {
      storageMode,
      dataIsolationEnabled: false,
      dataIsolationCode: '',
    });
    stateManager._set_currentJsonTableData_ACU(null);
    stateManager._set_currentChatFileIdentifier_ACU(mocks.chatIdentifier);
    mocks.scopeContainer = null;
    mocks.guideContainer = null;
    mocks.configStore = {};
    mocks.globalTemplateStr = JSON.stringify(templateA());
    mocks.saveChat.mockClear();
    mocks.saveChatStrict.mockClear();
  });

  it('①-⑥ 完整往返：建表→填数→加列→填数→切B→填数→切回A→再切B', async () => {
    await switchTemplate(templateA());
    expect(collectV2FullCheckpointIndices_ACU(mocks.chat, mocks.isolationKey).length).toBe(0);
    expect(stateManager.currentJsonTableData_ACU).not.toBeNull();

    await fillSheet('角色表', sheet => appendRow(sheet, '1', ['爱丽丝', '健康']));
    await fillSheet('备注表', sheet => appendRow(sheet, '1', ['第一条备注']));
    expect(collectV2FullCheckpointIndices_ACU(mocks.chat, mocks.isolationKey).length).toBeGreaterThan(0);
    let data = await replayData();
    expect(dataRows(sheetByName(data, '角色表'))).toHaveLength(1);
    expect(dataRows(sheetByName(data, '备注表'))).toHaveLength(1);

    await switchTemplate(templateA2());
    data = await replayData();
    const roleAfterAddColumn = sheetByName(data, '角色表');
    expect(headerIndex(roleAfterAddColumn, '心情')).toBeGreaterThan(0);
    expect(dataRows(roleAfterAddColumn)).toHaveLength(1);
    expect(dataRows(roleAfterAddColumn)[0][headerIndex(roleAfterAddColumn, '名字')]).toBe('爱丽丝');

    await fillSheet('角色表', sheet => {
      sheet.content[1][headerIndex(sheet, '心情')] = '开心';
    });
    data = await replayData();
    expect(dataRows(sheetByName(data, '角色表'))[0][headerIndex(sheetByName(data, '角色表'), '心情')]).toBe('开心');

    await switchTemplate(templateB());
    data = await replayData();
    expect(hasSheetNamed(data, '备注表')).toBe(false);
    const taskIntroduced = sheetByName(data, '任务表');
    expect(dataRows(taskIntroduced)).toHaveLength(0);
    const roleUnderB = sheetByName(data, '角色表');
    expect(dataRows(roleUnderB)[0][headerIndex(roleUnderB, '名字')]).toBe('爱丽丝');
    const hidden = roleUnderB.sourceData?.hiddenPhysicalColumns;
    expect(Array.isArray(hidden) && hidden.length === 1).toBe(true);
    expect(headerIndex(roleUnderB, '心情')).toBeGreaterThan(0);
    expect(dataRows(roleUnderB)[0][headerIndex(roleUnderB, '心情')]).toBe('开心');

    await fillSheet('任务表', sheet => appendRow(sheet, '1', ['找线索', '进行中']));
    data = await replayData();
    expect(dataRows(sheetByName(data, '任务表'))).toHaveLength(1);

    await switchTemplate(templateA2());
    data = await replayData();
    expect(hasSheetNamed(data, '任务表')).toBe(false);
    const noteRevealed = sheetByName(data, '备注表');
    expect(dataRows(noteRevealed)).toHaveLength(1);
    expect(dataRows(noteRevealed)[0][headerIndex(noteRevealed, '内容')]).toBe('第一条备注');
    const roleBack = sheetByName(data, '角色表');
    expect(headerIndex(roleBack, '心情')).toBeGreaterThan(0);
    expect(dataRows(roleBack)[0][headerIndex(roleBack, '心情')]).toBe('开心');
    expect(roleBack.sourceData?.hiddenPhysicalColumns ?? []).toHaveLength(0);

    await switchTemplate(templateB());
    data = await replayData();
    const taskRevealed = sheetByName(data, '任务表');
    expect(dataRows(taskRevealed)).toHaveLength(1);
    expect(dataRows(taskRevealed)[0][headerIndex(taskRevealed, '标题')]).toBe('找线索');
    expect(hasSheetNamed(data, '备注表')).toBe(false);
  }, 60000);

  it('② 休眠期模板演进：任务表隐藏期间模板加列，reveal 后的列集', async () => {
    await switchTemplate(templateB());
    await fillSheet('角色表', sheet => appendRow(sheet, '1', ['爱丽丝', '健康']));
    await fillSheet('任务表', sheet => appendRow(sheet, '1', ['找线索', '进行中']));
    await switchTemplate(templateA());
    let data = await replayData();
    expect(hasSheetNamed(data, '任务表')).toBe(false);
    await switchTemplate(templateB2());
    data = await replayData();
    const taskRevealed = sheetByName(data, '任务表');
    expect(dataRows(taskRevealed)).toHaveLength(1);
    expect(dataRows(taskRevealed)[0][headerIndex(taskRevealed, '标题')]).toBe('找线索');
    expect(headerIndex(taskRevealed, '优先级')).toBeGreaterThan(0);
    expect(dataRows(taskRevealed)[0][headerIndex(taskRevealed, '优先级')] ?? null).toBeNull();
    expect(dataRows(taskRevealed)[0][headerIndex(taskRevealed, '进度')]).toBe('进行中');
    expect(taskRevealed.sourceData?.hiddenPhysicalColumns ?? []).toHaveLength(0);
  }, 60000);

  it('③a 重命名表（无别名）：当前行为是 hide 旧表 + introduce 新空表，数据认不回', async () => {
    await switchTemplate(templateA());
    await fillSheet('角色表', sheet => appendRow(sheet, '1', ['爱丽丝', '健康']));
    const renamed = templateA();
    (renamed.sheet_role as any).name = '主角表';
    await switchTemplate(renamed);
    const data = await replayData();
    expect(hasSheetNamed(data, '角色表')).toBe(false);
    const introduced = sheetByName(data, '主角表');
    expect(dataRows(introduced)).toHaveLength(0);
  }, 60000);

  it('③b 重命名表（声明 tableAliases）：按别名认回，数据保留', async () => {
    await switchTemplate(templateA());
    await fillSheet('角色表', sheet => appendRow(sheet, '1', ['爱丽丝', '健康']));
    const renamed = templateA();
    (renamed.sheet_role as any).name = '人物表';
    (renamed.sheet_role as any).sourceData = { tableAliases: ['角色表'] };
    await switchTemplate(renamed);
    let data = await replayData();
    const matched = sheetByName(data, '人物表');
    expect(dataRows(matched)).toHaveLength(1);
    expect(dataRows(matched)[0][headerIndex(matched, '名字')]).toBe('爱丽丝');
    expect(hasSheetNamed(data, '角色表')).toBe(false);

    await switchTemplate(templateA());
    data = await replayData();
    const restored = sheetByName(data, '角色表');
    expect(dataRows(restored)).toHaveLength(1);
    expect(dataRows(restored)[0][headerIndex(restored, '名字')]).toBe('爱丽丝');
    expect(hasSheetNamed(data, '人物表')).toBe(false);
  }, 60000);

  it('④ 中途删楼：删除携带唯一 full checkpoint 的楼层后数据不可恢复', async () => {
    await switchTemplate(templateA());
    await fillSheet('角色表', sheet => appendRow(sheet, '1', ['爱丽丝', '健康']));
    const checkpointIndices = collectV2FullCheckpointIndices_ACU(mocks.chat, mocks.isolationKey);
    expect(checkpointIndices.length).toBeGreaterThan(0);
    mocks.chat.splice(checkpointIndices[checkpointIndices.length - 1], 1);
    const data = await replayData();
    expect(data).toBeNull();
  }, 60000);

  it('⑤ 零数据表切模板保护（S1-6）：自定义列进列级休眠并可唤醒', async () => {
    await switchTemplate(templateA());
    await fillSheet('角色表', sheet => appendRow(sheet, '1', ['爱丽丝', '健康']));
    const customized = templateA();
    (customized.sheet_note as any).content = [['row_id', '内容', '备注人']];
    await switchTemplate(customized);
    let data = await replayData();
    expect(headerIndex(sheetByName(data, '备注表'), '备注人')).toBeGreaterThan(0);
    await switchTemplate(templateA());
    data = await replayData();
    const noteAfter = sheetByName(data, '备注表');
    expect(headerIndex(noteAfter, '备注人')).toBeGreaterThan(0);
    expect(noteAfter.sourceData?.hiddenPhysicalColumns ?? []).toHaveLength(1);
    await switchTemplate(customized);
    data = await replayData();
    const revived = sheetByName(data, '备注表');
    expect(headerIndex(revived, '备注人')).toBeGreaterThan(0);
    expect(revived.sourceData?.hiddenPhysicalColumns ?? []).toHaveLength(0);
  }, 60000);
});
