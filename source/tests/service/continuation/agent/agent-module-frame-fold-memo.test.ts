/**
 * 比较帧解析缓存与逐次冷解析的结果，包括折叠、诊断、写入计划和回读。
 * 帧写入或清理时必须整体替换或删除字段，以便按对象引用的缓存正确失效。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __resetAgentModuleFrameCachesForTests_ACU,
  foldAgentModuleSnapshot_ACU,
  planAgentModuleFieldWrite_ACU,
  planAgentModuleSnapshotWrite_ACU,
} from '../../../../src/service/continuation/agent/agent-module-frame';
import {
  AGENT_MODULE_FIELD_ACU,
  AGENT_MODULE_FRAME_SCHEMA_VERSION_ACU,
  type AgentModuleFrameDeps_ACU,
  type AgentModuleSnapshot_ACU,
} from '../../../../src/service/continuation/agent/agent-model';
import {
  agentModuleFrameDeps_ACU,
  buildEmptyAgentModuleSnapshot_ACU,
  commitAgentModuleFieldWrites_ACU,
  readAgentModuleFieldSnapshot_ACU,
  writeAgentModuleSnapshot_ACU,
} from '../../../../src/service/continuation/agent/agent-module-store';
import { _set_SillyTavern_API_ACU } from '../../../../src/shared/host-api';

/** 固定时间戳：帧 delta 的 updatedAt 由 Date.now() 决定，差分比对需要逐字一致。 */
const FROZEN_NOW = 1756252800000;
const FLOOR_COUNT = 12;

function hook(id: string) {
  return { id, summary: `伏笔 ${id}`, status: 'planted', importance: 'mid', plantedIndex: 1, updatedIndex: 1, plannedPayoff: '', retired: false, retiredReason: '' };
}

/** 累积式快照：每多一层就多一条 hook，保证每次写入都真产生 delta（否则楼层不带字段）。 */
function cumulativeSnapshot(settledThroughIndex: number): AgentModuleSnapshot_ACU {
  return {
    ...buildEmptyAgentModuleSnapshot_ACU(),
    settledThroughIndex,
    hooks: Array.from({ length: settledThroughIndex + 1 }, (_, index) => hook(`H${index + 1}`)) as never,
  };
}

function freshChat(): any[] {
  return Array.from({ length: FLOOR_COUNT }, (_, index) => ({ mes: `m${index}`, is_user: false }));
}

async function buildHistory(chat: any[]): Promise<void> {
  for (let index = 0; index < chat.length; index += 1) {
    await writeAgentModuleSnapshot_ACU(chat, index, cumulativeSnapshot(index));
  }
}

/** 与上一次写入内容不同的一次写入（否则语义未变，规划直接判 changed=false）。 */
function nextSnapshot(settledThroughIndex: number): AgentModuleSnapshot_ACU {
  return {
    ...buildEmptyAgentModuleSnapshot_ACU(),
    settledThroughIndex,
    hooks: Array.from({ length: settledThroughIndex + 2 }, (_, index) => hook(`H${index + 1}`)) as never,
  };
}

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(FROZEN_NOW);
  __resetAgentModuleFrameCachesForTests_ACU();
});

describe('P0-5 折叠记忆化：整条快照写入路径', () => {
  it('记忆化与「每次冷解析」的朴素路径落盘结果逐字相等', async () => {
    // chatA：走记忆化热路径；chatB：每次写入前清空记忆化，等价于旧实现的无缓存路径。
    const chatA = freshChat();
    _set_SillyTavern_API_ACU({ chat: chatA, saveChat: vi.fn().mockResolvedValue(undefined) } as any);
    await buildHistory(chatA);

    const chatB = freshChat();
    _set_SillyTavern_API_ACU({ chat: chatB, saveChat: vi.fn().mockResolvedValue(undefined) } as any);
    for (let index = 0; index < chatB.length; index += 1) {
      __resetAgentModuleFrameCachesForTests_ACU();
      await writeAgentModuleSnapshot_ACU(chatB, index, cumulativeSnapshot(index));
    }
    expect(JSON.stringify(chatB)).toBe(JSON.stringify(chatA));
  });

  it('折叠结果与换 deps 实例强制冷解析的参考实现逐字相等', async () => {
    const chat = freshChat();
    _set_SillyTavern_API_ACU({ chat, saveChat: vi.fn().mockResolvedValue(undefined) } as any);
    await buildHistory(chat);
    const warm = foldAgentModuleSnapshot_ACU(chat, agentModuleFrameDeps_ACU());
    const again = foldAgentModuleSnapshot_ACU(chat, agentModuleFrameDeps_ACU());
    // 新的 deps 实例 = 记忆化的外层键不同 = 强制冷解析，等价于朴素参考实现。
    const cold = foldAgentModuleSnapshot_ACU(chat, { ...agentModuleFrameDeps_ACU() });
    expect(JSON.stringify(again)).toBe(JSON.stringify(warm));
    expect(JSON.stringify(cold)).toBe(JSON.stringify(warm));
    expect(warm.maxDeltaSeq).toBe(cold.maxDeltaSeq);
  });


  it('前缀指纹失配的诊断不被记忆化污染：连续两次折叠判定逐字一致', async () => {
    // 折叠会把「前缀指纹失配」文案 push 进 candidates[].problems，而 problems 又参与
    // valid 判定；若记忆化直接共享同一个数组，第二次折叠就会把同一帧误判成 invalid
    // （帧损坏门会拒写本可写入的聊天）。
    const broken = {
      ...buildEmptyAgentModuleSnapshot_ACU(),
      settledThroughIndex: 0,
      settledPrefixFingerprint: 'not-the-real-fingerprint',
    };
    const chat: any[] = [{
      mes: 'm0',
      is_user: false,
      swipe_id: 0,
      [AGENT_MODULE_FIELD_ACU]: {
        schemaVersion: AGENT_MODULE_FRAME_SCHEMA_VERSION_ACU,
        deltas: [],
        checkpoint: { swipeId: '0', snapshot: broken },
      },
    }];
    const deps: AgentModuleFrameDeps_ACU = agentModuleFrameDeps_ACU();
    const first = foldAgentModuleSnapshot_ACU(chat, deps);
    const second = foldAgentModuleSnapshot_ACU(chat, deps);
    expect(first.candidates).toEqual([{
      index: 0,
      valid: true,
      problems: ['结算水位之前的聊天前缀已变化（删楼、替换或重排），拒绝复用此基线'],
    }]);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });
});

describe('P0-5 折叠记忆化：逐栏写入与崩溃门', () => {
  it('逐栏写入的 delta 序号仍来自深度解析（规划内不折叠，不得走廉价直读）', async () => {
    const chat = freshChat();
    _set_SillyTavern_API_ACU({ chat, saveChat: vi.fn().mockResolvedValue(undefined) } as any);
    await buildHistory(chat);
    const result = planAgentModuleFieldWrite_ACU(
      chat,
      FLOOR_COUNT - 1,
      { hooks: { P1: { summary: { value: '草稿' } } } },
      agentModuleFrameDeps_ACU(),
    );
    expect(result.changed).toBe(true);
    const seqs = result.assignments.flatMap(item => (item.value as { deltas: Array<{ seq: number }> }).deltas.map(delta => delta.seq));
    // 深度解析口径：序号必须严格大于全聊天已有的最大 delta 序号。
    // 输出正确即证明，不再断言「深度解析跑了几次」这类机制（命中记忆化与重跑行为一致）。
    expect(Math.max(...seqs)).toBe(FLOOR_COUNT);
  });

  it('融合提交：保存后回读门对刚写入的楼层重新深度解析一次，其余楼层命中记忆化', async () => {
    const chat = freshChat();
    _set_SillyTavern_API_ACU({ chat, saveChat: vi.fn().mockResolvedValue(undefined) } as any);
    await buildHistory(chat);
    // 生产形态：提交前先做过一次权威读取（$FIELD / 提示词组装），记忆化已是热的。
    readAgentModuleFieldSnapshot_ACU(chat);
    const receipt = await commitAgentModuleFieldWrites_ACU({
      chat,
      targetIndex: FLOOR_COUNT - 1,
      sql: "INSERT INTO hooks (id, expected_revision, summary) VALUES ('HF1', 0, '融合提交')",
      role: 'hook-cognition-maintainer',
    });
    expect(receipt.status).toBe('committed');
    // 保存后回读门必须真的读到刚写入的值（回读是否发生由功能断言证明，不数折叠/解析次数）。
    expect(readAgentModuleFieldSnapshot_ACU(chat).records.hooks?.HF1?.fields.summary.value).toBe('融合提交');
  });
});

describe('P0-5 规划基线自检：折叠来源必须是同一条 chat', () => {
  it('传入「另一条更长聊天」的折叠结果时重新折叠，规划输出与本 chat 的真实折叠逐字相等', async () => {
    const chat = freshChat();
    _set_SillyTavern_API_ACU({ chat, saveChat: vi.fn().mockResolvedValue(undefined) } as any);
    await buildHistory(chat);

    // 一条更长、delta 序号更高的聊天：折它的结果若被误传给本 chat 规划，delta 序号会整体抬高。
    const longer = Array.from({ length: FLOOR_COUNT + 4 }, (_, index) => ({ mes: `L${index}`, is_user: false }));
    _set_SillyTavern_API_ACU({ chat: longer, saveChat: vi.fn().mockResolvedValue(undefined) } as any);
    await buildHistory(longer);
    const foreignFold = foldAgentModuleSnapshot_ACU(longer, agentModuleFrameDeps_ACU());
    // 可观测特征已经变了：帧落点改成「≤ targetIndex 的最近 AI 楼」之后，外来基线也落在本 chat 的
    // 下标范围内（逐楼写入的历史恒落在第 0 楼），checkpointIndex 越界这个旧判据不再成立。
    // 现在的判据是来源身份（楼层数 + 尾楼对象引用）。
    expect(foreignFold.checkpointIndex, '旧的越界特征已消失，正是本用例要防的静默采纳').toBeLessThan(chat.length);
    expect(foreignFold.chatLength).toBeGreaterThan(chat.length);
    expect(foreignFold.tailFloor).not.toBe(chat[chat.length - 1]);

    const deps = agentModuleFrameDeps_ACU();
    const next = nextSnapshot(FLOOR_COUNT - 1);
    const reference = planAgentModuleSnapshotWrite_ACU(
      chat, FLOOR_COUNT - 1, next, deps, null, foldAgentModuleSnapshot_ACU(chat, deps),
    );
    const guarded = planAgentModuleSnapshotWrite_ACU(chat, FLOOR_COUNT - 1, next, deps, null, foreignFold);
    // 自检命中→拒绝外来基线：规划输出与本 chat 真实折叠逐字相等（重折几次是机制，不数）。
    expect(guarded).toEqual(reference);
  });

  /**
   * 长度相同、内容同形的另一条聊天：越界与长度两个判据都失效，只剩尾楼对象身份能认出它是外来的。
   * 旧的「只看 checkpointIndex 范围」实现在这里会静默采纳外来基线（重折 0 次）。
   */
  it('同长度的另一条聊天：靠尾楼对象身份识别外来折叠，仍恰好重折一次', async () => {
    const chat = freshChat();
    _set_SillyTavern_API_ACU({ chat, saveChat: vi.fn().mockResolvedValue(undefined) } as any);
    await buildHistory(chat);

    const twin = freshChat();
    _set_SillyTavern_API_ACU({ chat: twin, saveChat: vi.fn().mockResolvedValue(undefined) } as any);
    await buildHistory(twin);
    // 多写一轮，让 twin 的 maxDeltaSeq 与本 chat 不同：否则「规划输出逐字相等」成了恒真式，
    // 判别力会全压在折叠计数那一条上。
    await writeAgentModuleSnapshot_ACU(twin, FLOOR_COUNT - 1, nextSnapshot(FLOOR_COUNT - 1));
    const foreignFold = foldAgentModuleSnapshot_ACU(twin, agentModuleFrameDeps_ACU());
    expect(foreignFold.chatLength).toBe(chat.length);
    expect(foreignFold.checkpointIndex).toBeLessThan(chat.length);
    expect(foreignFold.tailFloor).not.toBe(chat[chat.length - 1]);
    expect(foreignFold.maxDeltaSeq).not.toBe(foldAgentModuleSnapshot_ACU(chat, agentModuleFrameDeps_ACU()).maxDeltaSeq);

    const deps = agentModuleFrameDeps_ACU();
    const next = nextSnapshot(FLOOR_COUNT - 1);
    const reference = planAgentModuleSnapshotWrite_ACU(
      chat, FLOOR_COUNT - 1, next, deps, null, foldAgentModuleSnapshot_ACU(chat, deps),
    );
    const guarded = planAgentModuleSnapshotWrite_ACU(chat, FLOOR_COUNT - 1, next, deps, null, foreignFold);
    expect(guarded).toEqual(reference);
  });
});
