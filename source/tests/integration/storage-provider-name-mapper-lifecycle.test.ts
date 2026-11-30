import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../src/shared/utils', () => ({
  logDebug_ACU: vi.fn(),
  logWarn_ACU: vi.fn(),
  logError_ACU: vi.fn(),
  hashUserInput_ACU: vi.fn((text: string) => (text ? 'mock-ddl-digest' : '')),
  isSummaryOrOutlineTable_ACU: vi.fn(() => false),
  parseTableTemplateJson_ACU: vi.fn(() => null),
  stripSeedRowsFromTemplate_ACU: vi.fn((obj: any) => obj),
}));

let mockCurrentJsonTableData: any = null;
vi.mock('../../src/service/runtime/state-manager', () => ({
  get currentJsonTableData_ACU() { return mockCurrentJsonTableData; },
  _set_currentJsonTableData_ACU: vi.fn((v: any) => { mockCurrentJsonTableData = v; }),
}));

vi.mock('../../src/service/table/table-service', () => ({
  saveIndependentTableToChatHistory_ACU: vi.fn().mockResolvedValue({ saved: true }),
}));

vi.mock('../../src/service/runtime/helpers-data-merge', () => ({
  mergeAllIndependentTables_ACU: vi.fn().mockResolvedValue(null),
  seedGreetingLocalDataFromTemplate_ACU: vi.fn().mockResolvedValue(false),
}));

vi.mock('../../src/service/template/chat-scope', () => ({
  getEffectiveSeedRowsForSheet_ACU: vi.fn(() => []),
  getCurrentChatTemplateScopeState_ACU: vi.fn(() => null),
  shouldUseInitialSeedRows_ACU: vi.fn(() => false),
  ensureStableRowIdsForSheetContent_ACU: vi.fn((content: any) => content),
  sanitizeTemplateSnapshotForChat_ACU: vi.fn(() => null),
}));

vi.mock('../../src/service/template/template-preset-service', () => ({
  getTemplatePreset_ACU: vi.fn(() => null),
}));

import { SqlTableService } from '../../src/service/table/sql-table-service';
import {
  disposeGlobalNameMapper,
  getGlobalNameMapperOwnershipSnapshot_ACU,
  getGlobalNameMapperStatus_ACU,
  getNameMapper,
} from '../../src/service/runtime/template-vars/name-mapper';

const INVENTORY_DDL = `CREATE TABLE inventory ( -- 背包物品表
  row_id INTEGER PRIMARY KEY, -- 行号
  item_name TEXT NOT NULL, -- 物品名称
  quantity INTEGER DEFAULT 1 -- 数量
);`;

function buildTableData_ACU(rows: string[][]): any {
  return {
    mate: {
      type: 'acu',
      version: 1,
      updateConfigUiSentinel: 0,
      globalInjectionConfig: {
        readableEntryPlacement: { position: '', depth: 0, order: 0 },
        wrapperPlacement: { position: '', depth: 0, order: 0 },
      },
    },
    sheet_0: {
      uid: 'inventory',
      name: 'inventory',
      sourceData: { note: '', initNode: '', deleteNode: '', updateNode: '', insertNode: '', ddl: INVENTORY_DDL },
      content: [['row_id', 'item_name', 'quantity'], ...rows],
      updateConfig: { uiSentinel: 0, contextDepth: 0, updateFrequency: 0, batchSize: 0, skipFloors: 0 },
      exportConfig: {},
      orderNo: 0,
    },
  };
}

describe('Provider 置换期间的 NameMapper 所有权', () => {
  beforeEach(() => {
    mockCurrentJsonTableData = null;
    disposeGlobalNameMapper();
  });

  it('新 Provider 发布映射后，旧 Provider 的迟到 dispose 不得把映射清成 unbound', async () => {
    const providerA = new SqlTableService();
    const loadA = await providerA.loadFromData(buildTableData_ACU([['1', '铁剑', '3']]));
    expect(loadA.loaded).toBe(true);
    expect(getGlobalNameMapperStatus_ACU().binding).toBe('bound');

    const providerB = new SqlTableService();
    const loadB = await providerB.loadFromData(buildTableData_ACU([['1', '治疗药水', '5']]));
    expect(loadB.loaded).toBe(true);

    const boundStatusAfterB = getGlobalNameMapperStatus_ACU();
    const ownerAfterB = getGlobalNameMapperOwnershipSnapshot_ACU();
    expect(boundStatusAfterB.binding).toBe('bound');

    providerA.dispose();

    expect(getGlobalNameMapperStatus_ACU()).toEqual(boundStatusAfterB);
    expect(getGlobalNameMapperOwnershipSnapshot_ACU()).toEqual(ownerAfterB);
    expect(getNameMapper().resolveTableName('inventory')).toBe('inventory');
    expect(getNameMapper().resolveColumnName('inventory', '物品名称')).toBe('item_name');

    providerB.dispose();
    expect(getGlobalNameMapperStatus_ACU().binding).toBe('unbound');
  });

  it('陈旧候选在更新实例发布后完成 hydrate，不得夺取所有权，其 dispose 也不得清空映射', async () => {
    const staleCandidate = new SqlTableService();
    const winner = new SqlTableService();

    await winner.loadFromData(buildTableData_ACU([['1', '治疗药水', '5']]));
    const winnerOwner = getGlobalNameMapperOwnershipSnapshot_ACU();
    expect(winnerOwner.binding).toBe('bound');

    await staleCandidate.loadFromData(buildTableData_ACU([['1', '铁剑', '3']]));
    expect(getGlobalNameMapperOwnershipSnapshot_ACU()).toEqual(winnerOwner);

    staleCandidate.dispose();
    expect(getGlobalNameMapperOwnershipSnapshot_ACU()).toEqual(winnerOwner);
    expect(getGlobalNameMapperStatus_ACU().binding).toBe('bound');
  });

  it('空 runtime 由当前实例发布 empty_schema，旧实例 dispose 不得将其降级为 unbound', async () => {
    const providerA = new SqlTableService();
    await providerA.loadFromData(buildTableData_ACU([['1', '铁剑', '3']]));

    const providerB = new SqlTableService();
    const loadB = await providerB.loadFromData(null);
    expect(loadB.source).toBe('empty');
    expect(getGlobalNameMapperStatus_ACU().binding).toBe('empty_schema');

    providerA.dispose();

    expect(getGlobalNameMapperStatus_ACU().binding).toBe('empty_schema');
  });

  it('当前实例自行重载时仍按新 schema 重新发布映射', async () => {
    const provider = new SqlTableService();
    await provider.loadFromData(buildTableData_ACU([['1', '铁剑', '3']]));
    expect(getGlobalNameMapperStatus_ACU().binding).toBe('bound');

    await provider.loadFromData(null);
    expect(getGlobalNameMapperStatus_ACU().binding).toBe('empty_schema');

    await provider.loadFromData(buildTableData_ACU([['1', '治疗药水', '5']]));
    expect(getGlobalNameMapperStatus_ACU().binding).toBe('bound');
    expect(getNameMapper().resolveColumnName('inventory', '数量')).toBe('quantity');

    provider.dispose();
    expect(getGlobalNameMapperStatus_ACU().binding).toBe('unbound');
  });

  it('replaceAllData 成功后由本实例重新发布映射，失败时不留下 bound 假象', async () => {
    const provider = new SqlTableService();
    await provider.loadFromData(buildTableData_ACU([['1', '铁剑', '3']]));

    const replaced = await provider.replaceAllData(buildTableData_ACU([['1', '治疗药水', '5']]));
    expect(replaced.success).toBe(true);
    expect(getGlobalNameMapperStatus_ACU().binding).toBe('bound');
    expect(getNameMapper().resolveColumnName('inventory', '物品名称')).toBe('item_name');

    const brokenData = buildTableData_ACU([]);
    brokenData.sheet_0.content = [['row_id', 'item_name', 'quantity'], 'not-an-array'];
    const failed = await provider.replaceAllData(brokenData);

    expect(failed.success).toBe(false);
    expect(getGlobalNameMapperStatus_ACU().binding).toBe('unbound');
    expect(provider.isReady()).toBe(false);
  });

  it('restoreRuntimeSnapshot 恢复后重新发布映射，且旧实例无法清除', async () => {
    const provider = new SqlTableService();
    await provider.loadFromData(buildTableData_ACU([['1', '铁剑', '3']]));
    const snapshot = provider.createRuntimeSnapshot();
    expect(snapshot).toBeInstanceOf(Uint8Array);

    const stalePeer = new SqlTableService();

    await provider.restoreRuntimeSnapshot(snapshot as Uint8Array);
    expect(getGlobalNameMapperStatus_ACU().binding).toBe('bound');

    stalePeer.dispose();
    expect(getGlobalNameMapperStatus_ACU().binding).toBe('bound');
  });

  it('快照恢复时映射发布被更新 runtime 拒绝，不得宣称恢复成功', async () => {
    const provider = new SqlTableService();
    await provider.loadFromData(buildTableData_ACU([['1', '铁剑', '3']]));
    const snapshot = provider.createRuntimeSnapshot() as Uint8Array;

    const newer = new SqlTableService();
    await newer.loadFromData(buildTableData_ACU([['1', '治疗药水', '5']]));
    const ownerAfterNewer = getGlobalNameMapperOwnershipSnapshot_ACU();

    await expect(provider.restoreRuntimeSnapshot(snapshot)).rejects.toThrow('name_mapper_publish_rejected');
    expect(provider.isReady()).toBe(false);
    expect(getGlobalNameMapperOwnershipSnapshot_ACU()).toEqual(ownerAfterNewer);
  });

  it('快照恢复后无法导出 canonical 视图时失败，且不残留半成功状态', async () => {
    const provider = new SqlTableService();
    await provider.loadFromData(buildTableData_ACU([['1', '铁剑', '3']]));
    const snapshot = provider.createRuntimeSnapshot() as Uint8Array;
    const viewBefore = mockCurrentJsonTableData;

    const syncBridge = (provider as any).syncBridge;
    const exportSpy = vi.spyOn(syncBridge, 'exportToTableData').mockImplementation(() => {
      throw new Error('export failed');
    });

    await expect(provider.restoreRuntimeSnapshot(snapshot)).rejects.toThrow('sqlite_snapshot_restore_failed');

    expect(provider.isReady()).toBe(false);
    expect(mockCurrentJsonTableData).toBe(viewBefore);
    exportSpy.mockRestore();
  });

  it('恢复等待期间他人发布了新视图且本实例导出失败时，不得把该更新回退成旧值', async () => {
    const provider = new SqlTableService();
    await provider.loadFromData(buildTableData_ACU([['1', '铁剑', '3']]));
    const snapshot = provider.createRuntimeSnapshot() as Uint8Array;

    const thirdPartyView = buildTableData_ACU([['1', '第三方', '9']]);
    const engine = (provider as any).engine;
    const loadSpy = vi.spyOn(engine, 'loadFromBinary').mockImplementation(async () => {
      mockCurrentJsonTableData = thirdPartyView;
    });
    const exportSpy = vi.spyOn((provider as any).syncBridge, 'exportToTableData').mockImplementation(() => {
      throw new Error('export failed');
    });

    await expect(provider.restoreRuntimeSnapshot(snapshot)).rejects.toThrow('sqlite_snapshot_restore_failed');

    expect(mockCurrentJsonTableData).toBe(thirdPartyView);
    expect(provider.isReady()).toBe(false);
    loadSpy.mockRestore();
    exportSpy.mockRestore();
  });

  it('新实例 hydrate 失败时不得夺取所有权，活跃 runtime 的映射保持可用', async () => {
    const provider = new SqlTableService();
    await provider.loadFromData(buildTableData_ACU([['1', '铁剑', '3']]));
    const ownerBefore = getGlobalNameMapperOwnershipSnapshot_ACU();
    expect(ownerBefore.binding).toBe('bound');

    const failing = new SqlTableService();
    const brokenData = buildTableData_ACU([]);
    brokenData.sheet_0.content = [['row_id', 'item_name', 'quantity'], 'not-an-array'];
    const result = await failing.loadFromData(brokenData);

    expect(result.loaded).toBe(false);
    expect(result.error).toContain('sqlite_hydrate_failed');
    expect(getGlobalNameMapperOwnershipSnapshot_ACU()).toEqual(ownerBefore);
    expect(getNameMapper().resolveColumnName('inventory', '物品名称')).toBe('item_name');

    failing.dispose();
    expect(getGlobalNameMapperOwnershipSnapshot_ACU()).toEqual(ownerBefore);
  });
});
