import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AGENT_MODULE_FIELD_ACU, AGENT_MODULE_FRAME_SCHEMA_VERSION_ACU, type AgentModuleSnapshot_ACU } from '../../../../src/service/continuation/agent/agent-model';
import {
  buildEmptyAgentModuleSnapshot_ACU,
  agentModuleFrameDeps_ACU,
  readAgentModuleSnapshot_ACU,
  readAgentModuleFieldSnapshot_ACU,
  readAgentModuleSnapshotDiagnostics_ACU,
  writeAgentModuleSnapshot_ACU,
} from '../../../../src/service/continuation/agent/agent-module-store';
import { assertSingleActiveContinuationCheckpoint_ACU, graftContinuationCheckpoint_ACU, relocateContinuationCheckpoint_ACU } from '../../../../src/service/continuation/agent/agent-module-frame';
import { notifyMaterialCheckpointFloor_ACU } from '../../../../src/service/chat/material-checkpoint-sync';
import { installMaterialCheckpointScheduler_ACU, readTableCheckpointCadence_ACU } from '../../../../src/service/continuation/agent/agent-checkpoint-scheduler';
import { _set_SillyTavern_API_ACU } from '../../../../src/shared/host-api';

function snapshotAt(settledThroughIndex: number, patch: Partial<AgentModuleSnapshot_ACU> = {}): AgentModuleSnapshot_ACU {
  return { ...buildEmptyAgentModuleSnapshot_ACU(), settledThroughIndex, ...patch };
}

function hook(id: string) {
  return { id, summary: `伏笔 ${id}`, status: 'planted', importance: 'mid', plantedIndex: 1, updatedIndex: 1, plannedPayoff: '', retired: false, retiredReason: '' };
}

beforeEach(() => {
  _set_SillyTavern_API_ACU(null as any);
  installMaterialCheckpointScheduler_ACU();
});

describe('续写资料楼层增量折叠（TT-only 帧架构）', () => {
  it('多条 delta 按楼层顺序叠加后等于依次全量写入的结果', async () => {
    const chat: any[] = [{ mes: 'a', is_user: false }];
    _set_SillyTavern_API_ACU({ chat, saveChat: vi.fn().mockResolvedValue(undefined) } as any);

    await writeAgentModuleSnapshot_ACU(chat, 0, snapshotAt(0, { hooks: [hook('H1') as any] }));
    chat.push({ mes: 'b', is_user: false });
    await writeAgentModuleSnapshot_ACU(chat, 1, snapshotAt(1, { hooks: [hook('H1') as any, hook('H2') as any] }));
    chat.push({ mes: 'c', is_user: false });
    await writeAgentModuleSnapshot_ACU(chat, 2, snapshotAt(2, { hooks: [hook('H2') as any] }));

    expect(readAgentModuleSnapshot_ACU(chat).hooks.map(item => item.id)).toEqual(['H2']);
    expect(readAgentModuleSnapshot_ACU(chat).settledThroughIndex).toBe(2);
    expect(chat[0][AGENT_MODULE_FIELD_ACU].schemaVersion).toBe(AGENT_MODULE_FRAME_SCHEMA_VERSION_ACU);
  });

  it('删掉中间楼或末楼后，该楼 delta 不再进入折叠', async () => {
    const chat: any[] = [{ mes: 'a', is_user: false }];
    _set_SillyTavern_API_ACU({ chat, saveChat: vi.fn().mockResolvedValue(undefined) } as any);
    await writeAgentModuleSnapshot_ACU(chat, 0, snapshotAt(0, { hooks: [hook('H1') as any] }));
    chat.push({ mes: 'b', is_user: false });
    await writeAgentModuleSnapshot_ACU(chat, 1, snapshotAt(1, { hooks: [hook('H1') as any, hook('MID') as any] }));
    chat.push({ mes: 'c', is_user: false });
    await writeAgentModuleSnapshot_ACU(chat, 2, snapshotAt(2, { hooks: [hook('H1') as any, hook('MID') as any, hook('END') as any] }));

    const withoutEnd = chat.slice(0, 2);
    expect(readAgentModuleSnapshot_ACU(withoutEnd).hooks.map(item => item.id)).toEqual(['H1', 'MID']);

    const withoutMiddle = [chat[0], chat[2]];
    expect(readAgentModuleSnapshot_ACU(withoutMiddle).hooks.map(item => item.id)).toEqual(['H1', 'END']);
  });

  it('swipe 切走后不读取原 swipe 的基线和 delta，切回后恢复', async () => {
    const chat: any[] = [{ mes: 'a', is_user: false, swipe_id: 0 }];
    _set_SillyTavern_API_ACU({ chat, saveChat: vi.fn().mockResolvedValue(undefined) } as any);
    await writeAgentModuleSnapshot_ACU(chat, 0, snapshotAt(0, { hooks: [hook('SWIPE0') as any] }));

    chat[0].swipe_id = 1;
    expect(readAgentModuleSnapshot_ACU(chat).hooks).toEqual([]);
    expect(readAgentModuleSnapshot_ACU(chat).settledThroughIndex).toBe(-1);

    chat[0].swipe_id = 0;
    expect(readAgentModuleSnapshot_ACU(chat).hooks.map(item => item.id)).toEqual(['SWIPE0']);
  });

  it('旧全量快照读取时归一成基线，磁盘 schema 保持不变', () => {
    const legacy = snapshotAt(3, { hooks: [hook('OLD') as any] });
    const chat = [{ mes: 'a', is_user: false, [AGENT_MODULE_FIELD_ACU]: legacy }];
    expect(readAgentModuleSnapshot_ACU(chat).hooks.map(item => item.id)).toEqual(['OLD']);
    expect(chat[0][AGENT_MODULE_FIELD_ACU].schemaVersion).toBe(legacy.schemaVersion);
    expect(chat[0][AGENT_MODULE_FIELD_ACU].deltas).toBeUndefined();
  });

  it('表格 checkpoint 落层时续写基线搬到同一楼，之后的 delta 仍叠加', async () => {
    const chat: any[] = [
      { mes: 'root', is_user: false, TavernDB_ACU_IsolatedData: { '': { storageFrame: { version: 2, checkpoint: { kind: 'full', reason: 'init', data: {} }, logEntries: [] }, _acu_storage_version: 2 } } },
      { mes: 'mid', is_user: false },
      { mes: 'tail', is_user: false },
    ];
    _set_SillyTavern_API_ACU({ chat, saveChat: vi.fn().mockResolvedValue(undefined) } as any);
    await writeAgentModuleSnapshot_ACU(chat, 2, snapshotAt(2, { hooks: [hook('LATE') as any] }));
    expect(readAgentModuleSnapshot_ACU(chat).hooks.map(item => item.id)).toEqual(['LATE']);

    chat[0].TavernDB_ACU_IsolatedData[''].storageFrame.checkpoint = undefined;
    chat[2].TavernDB_ACU_IsolatedData = { '': { storageFrame: { version: 2, checkpoint: { kind: 'full', reason: 'periodic', data: {} }, logEntries: [] }, _acu_storage_version: 2 } };
    notifyMaterialCheckpointFloor_ACU(chat, 2);

    expect(chat[2][AGENT_MODULE_FIELD_ACU].checkpoint.snapshot.hooks.map((item: { id: string }) => item.id)).toEqual(['LATE']);
    expect(readAgentModuleSnapshot_ACU(chat).hooks.map(item => item.id)).toEqual(['LATE']);
    expect(readTableCheckpointCadence_ACU().bufferLayers).toBe(20);
    expect(readTableCheckpointCadence_ACU().periodicStepLayers).toBe(20);
  });

  it('P1：水位前删楼导致前缀指纹失配时折叠拒绝复用旧基线', async () => {
    const chat: any[] = [{ mes: 'a' }, { mes: 'b' }, { mes: 'c' }, { mes: 'd' }];
    const saveChat = vi.fn().mockResolvedValue(undefined);
    _set_SillyTavern_API_ACU({ chat, saveChat } as any);
    await writeAgentModuleSnapshot_ACU(chat, 3, snapshotAt(3, { hooks: [hook('H1') as any] }));

    chat.splice(1, 1);

    expect(readAgentModuleSnapshot_ACU(chat).hooks).toEqual([]);
  });

  it('P1：水位前删楼后，尾楼损坏快照的宽容抢救也不得复活（salvage 指纹门控）', async () => {
    const chat: any[] = [
      { mes: 'a', is_user: false },
      { mes: 'b', is_user: false },
      { mes: 'c', is_user: false },
      { mes: 'd', is_user: false },
    ];
    _set_SillyTavern_API_ACU({ chat, saveChat: vi.fn().mockResolvedValue(undefined) } as any);
    await writeAgentModuleSnapshot_ACU(chat, 3, snapshotAt(3, { hooks: [hook('H1') as any] }));

    chat.splice(1, 1);
    chat.push({
      mes: 'e',
      is_user: false,
      [AGENT_MODULE_FIELD_ACU]: {
        schemaVersion: 99,
        settledThroughIndex: 1,
        revisions: {},
        hooks: [hook('SALVAGED')],
      },
    });

    const snapshot = readAgentModuleSnapshot_ACU(chat);
    expect(snapshot.hooks).toEqual([]);
    expect(snapshot.settledThroughIndex).toBe(-1);
    const diagnostics = readAgentModuleSnapshotDiagnostics_ACU();
    expect(diagnostics.salvaged).toBe(false);
    expect(diagnostics.adoptedIndex).toBeNull();
  });

  it('P1：水位前正文被替换后，尾楼损坏快照的宽容抢救也不得复活', async () => {
    const chat: any[] = [
      { mes: 'a', is_user: false },
      { mes: 'b', is_user: false },
      { mes: 'c', is_user: false },
      { mes: 'd', is_user: false },
    ];
    _set_SillyTavern_API_ACU({ chat, saveChat: vi.fn().mockResolvedValue(undefined) } as any);
    await writeAgentModuleSnapshot_ACU(chat, 3, snapshotAt(3, { hooks: [hook('H1') as any] }));

    chat[0].mes = 'TAMPERED';
    chat.push({
      mes: 'e',
      is_user: false,
      [AGENT_MODULE_FIELD_ACU]: {
        schemaVersion: 99,
        settledThroughIndex: 1,
        revisions: {},
        hooks: [hook('SALVAGED')],
      },
    });

    const snapshot = readAgentModuleSnapshot_ACU(chat);
    expect(snapshot.hooks).toEqual([]);
    expect(snapshot.settledThroughIndex).toBe(-1);
    expect(readAgentModuleSnapshotDiagnostics_ACU().salvaged).toBe(false);
  });

  it('旧 schema3 基线失配后写入自愈：建新 checkpoint 而不是在空基线上追 delta', async () => {
    const chat: any[] = [
      { mes: 'a', is_user: false },
      { mes: 'b', is_user: false },
      { mes: 'c', is_user: false },
    ];
    _set_SillyTavern_API_ACU({ chat, saveChat: vi.fn().mockResolvedValue(undefined) } as any);
    await writeAgentModuleSnapshot_ACU(chat, 2, snapshotAt(1, { hooks: [hook('H1') as any] }));
    await writeAgentModuleSnapshot_ACU(chat, 2, snapshotAt(2, { hooks: [hook('H1') as any, hook('H2') as any] }));
    expect(readAgentModuleSnapshot_ACU(chat).hooks.map(item => item.id)).toEqual(['H1', 'H2']);

    chat[0].mes = 'TAMPERED';
    expect(readAgentModuleSnapshot_ACU(chat).hooks.map(item => item.id)).toEqual(['H2']);

    await writeAgentModuleSnapshot_ACU(
      chat,
      2,
      snapshotAt(2, { hooks: [hook('H1') as any, hook('H2') as any, hook('H3') as any] }),
    );

    const frame = chat[2][AGENT_MODULE_FIELD_ACU];
    expect(frame.checkpoint.snapshot.hooks.map((item: { id: string }) => item.id)).toEqual(['H1', 'H2', 'H3']);
    expect(frame.deltas).toEqual([]);
    expect(readAgentModuleSnapshot_ACU(chat).hooks.map(item => item.id)).toEqual(['H1', 'H2', 'H3']);
  });

  it('strip 只清本次折进去的基线：他 swipe 的旧基线在搬运后仍保留，切回即恢复', () => {
    const deps = agentModuleFrameDeps_ACU();
    const chat: any[] = [
      { mes: 'a', is_user: false, [AGENT_MODULE_FIELD_ACU]: snapshotAt(0, { hooks: [hook('H0') as any] }) },
      {
        mes: 'b', is_user: false, swipe_id: 0,
        [AGENT_MODULE_FIELD_ACU]: {
          schemaVersion: AGENT_MODULE_FRAME_SCHEMA_VERSION_ACU,
          checkpoint: { swipeId: '1', snapshot: snapshotAt(0, { hooks: [hook('H1') as any] }) },
          deltas: [],
        },
      },
    ];

    expect(relocateContinuationCheckpoint_ACU(chat, 0, deps)).toBe(true);

    expect(chat[1][AGENT_MODULE_FIELD_ACU]?.checkpoint?.swipeId).toBe('1');
    chat[1].swipe_id = 1;
    expect(readAgentModuleSnapshot_ACU(chat).hooks.map(item => item.id)).toEqual(['H1']);
  });

  it('strip 不碰锚点之后的基线：基线与其依赖 delta 必须互洽，不能只删基线留 delta', () => {
    const deps = agentModuleFrameDeps_ACU();
    const h3 = hook('H3');
    const chat: any[] = [
      { mes: 'a', is_user: false, [AGENT_MODULE_FIELD_ACU]: snapshotAt(0, { hooks: [hook('H0') as any] }) },
      { mes: 'b', is_user: false },
      {
        mes: 'c', is_user: false,
        [AGENT_MODULE_FIELD_ACU]: {
          schemaVersion: AGENT_MODULE_FRAME_SCHEMA_VERSION_ACU,
          checkpoint: { swipeId: '0', snapshot: snapshotAt(2, { hooks: [hook('H2') as any] }) },
          deltas: [{ seq: 1, swipeId: '0', writes: { hooks: [h3] }, revisions: {}, updatedAt: 1 }],
        },
      },
    ];

    expect(relocateContinuationCheckpoint_ACU(chat, 1, deps)).toBe(true);

    expect(chat[2][AGENT_MODULE_FIELD_ACU]?.checkpoint?.snapshot.hooks.map((item: { id: string }) => item.id)).toEqual(['H2']);
    expect(readAgentModuleSnapshot_ACU(chat).hooks.map(item => item.id)).toEqual(['H2', 'H3']);
  });

  it('模板重置形状：锚点恒为首个 AI 楼时尾部基线不被删除', () => {
    const deps = agentModuleFrameDeps_ACU();
    const h3 = hook('H3');
    const chat: any[] = [
      { mes: 'a', is_user: false, [AGENT_MODULE_FIELD_ACU]: snapshotAt(0, { hooks: [hook('H0') as any] }) },
      { mes: 'b', is_user: false },
      {
        mes: 'c', is_user: false,
        [AGENT_MODULE_FIELD_ACU]: {
          schemaVersion: AGENT_MODULE_FRAME_SCHEMA_VERSION_ACU,
          checkpoint: { swipeId: '0', snapshot: snapshotAt(2, { hooks: [hook('H2') as any] }) },
          deltas: [{ seq: 1, swipeId: '0', writes: { hooks: [h3] }, revisions: {}, updatedAt: 1 }],
        },
      },
    ];

    expect(relocateContinuationCheckpoint_ACU(chat, 0, deps)).toBe(true);
    expect(chat[2][AGENT_MODULE_FIELD_ACU]?.checkpoint?.snapshot.hooks.map((item: { id: string }) => item.id)).toEqual(['H2']);
    expect(chat[2][AGENT_MODULE_FIELD_ACU]?.deltas).toHaveLength(1);
    expect(readAgentModuleSnapshot_ACU(chat).hooks.map(item => item.id)).toEqual(['H2', 'H3']);
  });

  it('尾楼是工具楼时，checkpoint 落在最近的 AI 楼而不是工具楼', async () => {
    const chat: any[] = [
      { mes: 'a', is_user: false },
      { mes: 'b', is_user: false },
      { role: 'tool', name: 'exa_search', is_system: true, is_user: false, mes: '{"tool":"result"}', tool_call_id: 'call_1', error: false },
    ];
    _set_SillyTavern_API_ACU({ chat, saveChat: vi.fn().mockResolvedValue(undefined) } as any);

    await writeAgentModuleSnapshot_ACU(chat, 1, snapshotAt(1, { hooks: [hook('H1') as any] }));

    expect(chat[2][AGENT_MODULE_FIELD_ACU]).toBeUndefined();
    expect(chat[1][AGENT_MODULE_FIELD_ACU]?.checkpoint?.snapshot.hooks.map((item: { id: string }) => item.id)).toEqual(['H1']);
    expect(readAgentModuleSnapshot_ACU(chat).hooks.map(item => item.id)).toEqual(['H1']);
  });

  it('尾楼是工具楼时，delta 落在最近的 AI 楼而不是工具楼（已有基线的追加分支）', async () => {
    const chat: any[] = [
      { mes: 'a', is_user: false },
      { mes: 'b', is_user: false },
    ];
    _set_SillyTavern_API_ACU({ chat, saveChat: vi.fn().mockResolvedValue(undefined) } as any);
    await writeAgentModuleSnapshot_ACU(chat, 1, snapshotAt(1, { hooks: [hook('H1') as any] }));
    expect(chat[1][AGENT_MODULE_FIELD_ACU]?.checkpoint).toBeDefined();

    chat.push({ role: 'tool', name: 'exa_search', is_system: true, is_user: false, mes: '{"result":"x"}', tool_call_id: 'c1', error: false });
    await writeAgentModuleSnapshot_ACU(chat, 2, snapshotAt(2, { hooks: [hook('H1') as any, hook('H2') as any] }));

    expect(chat[2][AGENT_MODULE_FIELD_ACU], '工具楼不得承载 delta').toBeUndefined();
    expect(chat[1][AGENT_MODULE_FIELD_ACU]?.deltas).toHaveLength(1);
    expect(readAgentModuleSnapshot_ACU(chat).hooks.map(item => item.id)).toEqual(['H1', 'H2']);
    expect(readAgentModuleSnapshot_ACU(chat).settledThroughIndex).toBe(1);
  });

  it('bootstrap + 工具楼尾：删掉工具楼后资料必须还在', async () => {
    const chat: any[] = [
      { mes: 'AI 正文', is_user: false },
      { role: 'tool', name: 'exa_search', is_system: true, is_user: false, mes: '{"result":"x"}', tool_call_id: 'c1' },
    ];
    _set_SillyTavern_API_ACU({ chat, saveChat: vi.fn().mockResolvedValue(undefined) } as any);

    await writeAgentModuleSnapshot_ACU(chat, chat.length - 1, snapshotAt(chat.length - 1, { hooks: [hook('H1') as any] }));

    expect(chat[1][AGENT_MODULE_FIELD_ACU], '工具楼不得承载帧').toBeUndefined();
    expect(readAgentModuleSnapshot_ACU(chat).hooks.map(item => item.id)).toEqual(['H1']);

    chat.splice(1, 1);
    expect(readAgentModuleSnapshot_ACU(chat).hooks.map(item => item.id), '删掉工具楼不得让基线失效').toEqual(['H1']);
  });

  it('工具楼上的遗留帧：整条写入吸收其内容并摘掉，新值不被旧值覆盖', async () => {
    const chat: any[] = [
      { mes: 'AI 正文', is_user: false },
      {
        role: 'tool', name: 'exa_search', is_system: true, is_user: false, mes: '{"result":"x"}', tool_call_id: 'c1',
        [AGENT_MODULE_FIELD_ACU]: {
          schemaVersion: AGENT_MODULE_FRAME_SCHEMA_VERSION_ACU,
          deltas: [{
            seq: 1, swipeId: '0',
            writes: { hooks: [{ ...hook('OLD'), summary: '旧摘要' }] },
            revisions: { hooks: 1 },
            settledThroughIndex: 1,
            updatedAt: 1,
          }],
        },
      },
    ];
    _set_SillyTavern_API_ACU({ chat, saveChat: vi.fn().mockResolvedValue(undefined) } as any);

    expect(readAgentModuleSnapshot_ACU(chat).hooks.map(item => item.summary)).toEqual(['旧摘要']);

    const next = snapshotAt(1, { hooks: [{ ...hook('OLD'), summary: '新摘要' }, hook('NEW')] as any });
    next.revisions = { ...next.revisions, hooks: 1 };
    await writeAgentModuleSnapshot_ACU(chat, 1, next);

    expect(chat[1][AGENT_MODULE_FIELD_ACU], '遗留帧必须被摘掉，否则折叠序倒挂').toBeUndefined();
    expect(readAgentModuleSnapshot_ACU(chat).hooks.map(item => item.summary)).toEqual(['新摘要', '伏笔 NEW']);
  });

  it('嫁接基线拒绝非 AI 楼：与 relocate 同款门（否则基线会在折叠里吞掉更晚楼层的新增量）', () => {
    const deps = agentModuleFrameDeps_ACU();
    const artifact = { swipeId: '0', snapshot: snapshotAt(0, { hooks: [hook('H1') as any] }) };

    const toolFloor: any = { role: 'tool', is_system: true, is_user: false, mes: '{"result":"x"}', tool_call_id: 'c1' };
    expect(graftContinuationCheckpoint_ACU(toolFloor, artifact, deps)).toBe(false);
    expect(toolFloor[AGENT_MODULE_FIELD_ACU]).toBeUndefined();

    const hiddenFloor: any = { mes: '（已隐藏）', is_user: false, is_system: true };
    expect(graftContinuationCheckpoint_ACU(hiddenFloor, artifact, deps)).toBe(false);

    const aiFloor: any = { mes: 'AI 正文', is_user: false };
    expect(graftContinuationCheckpoint_ACU(aiFloor, artifact, deps)).toBe(true);
  });

  it('基线跟随表格楼层搬迁后，资料必须原样可读且仍只有一个活跃基线', async () => {
    const chat: any[] = [
      { mes: 'a', is_user: false },
      { mes: 'b', is_user: false },
    ];
    _set_SillyTavern_API_ACU({ chat, saveChat: vi.fn().mockResolvedValue(undefined) } as any);
    await writeAgentModuleSnapshot_ACU(chat, 1, snapshotAt(1, { hooks: [hook('H1') as any] }));
    expect(chat[1][AGENT_MODULE_FIELD_ACU]?.checkpoint?.snapshot.settledPrefixFingerprint, '夹具必须带真实落盘指纹').toBeTruthy();

    chat.push({ mes: 'c', is_user: false }, { mes: 'd', is_user: false });
    const second = snapshotAt(2, { hooks: [hook('H1') as any, hook('H2') as any] });
    second.revisions = { ...second.revisions, hooks: 2 };
    await writeAgentModuleSnapshot_ACU(chat, 2, second);
    expect(readAgentModuleSnapshot_ACU(chat).hooks.map(item => item.id)).toEqual(['H1', 'H2']);

    const deps = agentModuleFrameDeps_ACU();
    expect(relocateContinuationCheckpoint_ACU(chat, chat.length - 1, deps)).toBe(true);
    expect(readAgentModuleSnapshot_ACU(chat).hooks.map(item => item.id), '搬迁不得让基线被折叠拒绝').toEqual(['H1', 'H2']);
    expect(assertSingleActiveContinuationCheckpoint_ACU(chat, deps)).toBeNull();
  });

  it('遗留帧自愈后仍只有一个活跃基线（旧基线必须一并清掉）', async () => {
    const chat: any[] = [
      { mes: 'a', is_user: false },
      { mes: 'b', is_user: false },
    ];
    _set_SillyTavern_API_ACU({ chat, saveChat: vi.fn().mockResolvedValue(undefined) } as any);
    await writeAgentModuleSnapshot_ACU(chat, 1, snapshotAt(1, { hooks: [hook('H1') as any] }));

    chat.push({ mes: 'c', is_user: false });
    chat.push({
      role: 'tool', name: 'exa_search', is_system: true, is_user: false, mes: '{"result":"x"}', tool_call_id: 'c1',
      [AGENT_MODULE_FIELD_ACU]: {
        schemaVersion: AGENT_MODULE_FRAME_SCHEMA_VERSION_ACU,
        deltas: [{ seq: 1, swipeId: '0', writes: {}, revisions: {}, fieldUpserts: { hooks: { LEGACY: { summary: { value: '遗留草稿' } } } }, updatedAt: 1 }],
      },
    });

    const next = snapshotAt(3, { hooks: [hook('H1') as any, hook('H2') as any] });
    next.revisions = { ...next.revisions, hooks: 1 };
    await writeAgentModuleSnapshot_ACU(chat, 3, next);

    expect(chat[3][AGENT_MODULE_FIELD_ACU], '遗留帧已被摘除').toBeUndefined();
    expect(readAgentModuleSnapshot_ACU(chat).hooks.map(item => item.id)).toEqual(['H1', 'H2']);
    expect(assertSingleActiveContinuationCheckpoint_ACU(chat, agentModuleFrameDeps_ACU())).toBeNull();
  });

  it('非 AI 楼上他 swipe 的遗留帧不得被摘除（切回 swipe 仍能恢复）', async () => {
    const hiddenFloor: any = {
      mes: '（用户已隐藏的楼）', is_user: false, is_system: true, swipe_id: 0,
      [AGENT_MODULE_FIELD_ACU]: {
        schemaVersion: AGENT_MODULE_FRAME_SCHEMA_VERSION_ACU,
        deltas: [{ seq: 1, swipeId: '1', writes: {}, revisions: {}, fieldUpserts: { hooks: { LEGACY: { summary: { value: '另一 swipe 的草稿' } } } }, updatedAt: 1 }],
      },
    };
    const chat: any[] = [{ mes: 'a', is_user: false }, hiddenFloor];
    _set_SillyTavern_API_ACU({ chat, saveChat: vi.fn().mockResolvedValue(undefined) } as any);

    await writeAgentModuleSnapshot_ACU(chat, 1, snapshotAt(1, { hooks: [hook('H1') as any] }));

    expect(chat[1][AGENT_MODULE_FIELD_ACU]?.deltas).toHaveLength(1);
    expect(chat[1][AGENT_MODULE_FIELD_ACU]?.deltas?.[0]?.swipeId).toBe('1');
    chat[1].swipe_id = 1;
    expect(readAgentModuleFieldSnapshot_ACU(chat).records.hooks?.LEGACY?.fields.summary.value)
      .toBe('另一 swipe 的草稿');
  });

  it('隐藏楼（is_system）尾同样不得承载 delta：落在它前面最近的 AI 楼', async () => {
    const chat: any[] = [
      { mes: 'a', is_user: false },
      { mes: 'b', is_user: false },
    ];
    _set_SillyTavern_API_ACU({ chat, saveChat: vi.fn().mockResolvedValue(undefined) } as any);
    await writeAgentModuleSnapshot_ACU(chat, 1, snapshotAt(1, { hooks: [hook('H1') as any] }));

    chat.push({ mes: '（用户已隐藏的楼）', is_user: false, is_system: true });
    await writeAgentModuleSnapshot_ACU(chat, 2, snapshotAt(2, { hooks: [hook('H1') as any, hook('H2') as any] }));

    expect(chat[2][AGENT_MODULE_FIELD_ACU]).toBeUndefined();
    expect(readAgentModuleSnapshot_ACU(chat).hooks.map(item => item.id)).toEqual(['H1', 'H2']);
  });

  it('整条聊天没有 AI 楼时 fail-closed：一帧都不写，也不抛', async () => {
    const chat: any[] = [
      { mes: '用户输入', is_user: true },
      { role: 'tool', is_system: true, is_user: false, mes: '{"result":"x"}', tool_call_id: 'c1' },
    ];
    const saveChat = vi.fn().mockResolvedValue(undefined);
    _set_SillyTavern_API_ACU({ chat, saveChat } as any);

    await writeAgentModuleSnapshot_ACU(chat, 1, snapshotAt(1, { hooks: [hook('H1') as any] }));

    expect(chat[0][AGENT_MODULE_FIELD_ACU]).toBeUndefined();
    expect(chat[1][AGENT_MODULE_FIELD_ACU]).toBeUndefined();
  });
});
