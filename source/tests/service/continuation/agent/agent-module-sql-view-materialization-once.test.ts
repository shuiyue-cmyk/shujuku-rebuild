import { beforeEach, describe, expect, it, vi } from 'vitest';

import { buildEmptyAgentModuleSnapshot_ACU, readAgentModuleFieldSnapshot_ACU } from '../../../../src/service/continuation/agent/agent-module-store';
import { AGENT_MODULE_FIELD_ACU, type AgentModuleSnapshot_ACU } from '../../../../src/service/continuation/agent/agent-model';
import { _set_SillyTavern_API_ACU } from '../../../../src/shared/host-api';

const harness = vi.hoisted(() => ({
  apply: null as null | ((view: any) => void),
  sqlViewErrors: [] as Array<{ name: string; message: string; module?: string; expected?: number; actual?: number }>,
}));

vi.mock('../../../../src/service/continuation/agent/agent-module-sql-view', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../../src/service/continuation/agent/agent-module-sql-view')>();
  class RecordingSqlViewError extends actual.AgentModuleSqlViewError_ACU {
    constructor(message: string, detail?: { module?: string; expected?: number; actual?: number }) {
      super(message, detail);
      harness.sqlViewErrors.push({ name: this.name, message, module: detail?.module, expected: detail?.expected, actual: detail?.actual });
    }
  }
  return {
    ...actual,
    AgentModuleSqlViewError_ACU: RecordingSqlViewError,
    materializeAgentModuleSqlView_ACU: async (...args: unknown[]) => {
      const view = await (actual.materializeAgentModuleSqlView_ACU as any)(...args);
      if (harness.apply) harness.apply(view);
      return view;
    },
  };
});

import {
  __readAgentModuleSqlViewCountersForTests_ACU,
  __resetAgentModuleSqlViewCountersForTests_ACU,
} from '../../../../src/service/continuation/agent/agent-module-sql-view';
import {
  applyAgentConstraintRegistrationViaSql_ACU,
  applyAgentModuleDelta_ACU,
  applyAgentModuleDeltaViaSql_ACU,
  applyAgentWebRefsDeltaViaSql_ACU,
} from '../../../../src/service/continuation/agent/agent-transaction';
import { runContinuationMaterialRepair_ACU } from '../../../../src/service/continuation/agent/agent-workflow';
import { buildDefaultContinuationSettings_ACU } from '../../../../src/service/continuation/defaults';

function snapshot_ACU(patch: Partial<AgentModuleSnapshot_ACU> = {}): AgentModuleSnapshot_ACU {
  return { ...buildEmptyAgentModuleSnapshot_ACU(), settledThroughIndex: 4, ...patch };
}

function hookDelta_ACU(id: string): Record<string, unknown> {
  return {
    expectedRevisions: {},
    hooks: [{ action: 'upsert', id, summary: '断裂的封印', status: 'planted', importance: 'mid', plantedIndex: 2, plannedPayoff: '后文回收', reason: '' }],
    hookPatches: [], infoGap: [], infoGapPatches: [], storyArc: [], storyArcPatches: [],
    chronology: [], chronologyPatches: [], constraintProposals: [],
  };
}

function existingHook_ACU(id: string): Record<string, unknown> {
  return {
    id, summary: `旧伏笔 ${id}`, status: 'planted', importance: 'mid',
    plantedIndex: 1, updatedIndex: 1, plannedPayoff: '待回收', retired: false, retiredReason: '',
  };
}

function webRefsOutput_ACU(): Record<string, unknown> {  return {
    summary: '考据完成',
    expectedRevision: 0,
    items: [{ action: 'upsert', id: 'W1', title: '旧王朝', source: 'web', url: 'https://example.invalid/1', query: 'q', tags: [], brief: '简介', summary: '', sourceStatus: 'ok', reason: '' }],
    patches: [],
  };
}

beforeEach(() => {
  harness.apply = null;
  harness.sqlViewErrors = [];
  __resetAgentModuleSqlViewCountersForTests_ACU();
  _set_SillyTavern_API_ACU(null as any);
});

describe('P1-m 同一次提交只物化一次视图（结构不变量）', () => {
  it('R4-09：整行事务提交不再物化视图，结果与 JSON 事务链逐字相同', async () => {
    const base = snapshot_ACU();
    const applied = await applyAgentModuleDeltaViaSql_ACU(base, hookDelta_ACU('H1') as never, ['hooks'], 4, []);

    expect(applied.snapshot.revisions.hooks).toBe(1);
    expect(applied).toEqual(applyAgentModuleDelta_ACU(base, hookDelta_ACU('H1') as never, ['hooks'], 4, []));
    expect(__readAgentModuleSqlViewCountersForTests_ACU()).toEqual({ materializations: 0, disposed: 0 });
  });

  it('R4-09：webRefs 事务提交与约束登记提交不再物化视图', async () => {
    await applyAgentWebRefsDeltaViaSql_ACU(snapshot_ACU(), webRefsOutput_ACU() as never, 0);
    expect(__readAgentModuleSqlViewCountersForTests_ACU()).toEqual({ materializations: 0, disposed: 0 });

    const registered = await applyAgentConstraintRegistrationViaSql_ACU(snapshot_ACU(), ['禁止 OOC'], [], 4);
    expect(registered.snapshot.constraints).toHaveLength(1);
    expect(__readAgentModuleSqlViewCountersForTests_ACU()).toEqual({ materializations: 0, disposed: 0 });
  });

  it('逐栏提交：一条 write_sql 里 3 条语句仍只物化 1 次（语句数不放大门禁成本）', async () => {
    const chat: any[] = [{ mes: 'a', is_user: false }];
    _set_SillyTavern_API_ACU({ chat, saveChat: vi.fn().mockResolvedValue(undefined) } as any);
    const store = await import('../../../../src/service/continuation/agent/agent-module-store');
    await store.writeAgentModuleSnapshot_ACU(chat, 0, snapshot_ACU());
    chat.push({ mes: '正文', is_user: false });
    __resetAgentModuleSqlViewCountersForTests_ACU();

    const receipt = await store.commitAgentModuleFieldWrites_ACU({
      chat,
      targetIndex: 1,
      sql: [
        "INSERT INTO hooks (id, expected_revision, summary) VALUES ('HF1', 0, '融合提交')",
        "INSERT INTO hooks (id, expected_revision, summary) VALUES ('HF2', 0, '融合提交2')",
        "UPDATE hooks SET summary = '改写' WHERE id = 'HF1'",
      ].join('; '),
      role: 'hook-cognition-maintainer',
    });

    expect(receipt.status).toBe('committed');
    expect(__readAgentModuleSqlViewCountersForTests_ACU()).toEqual({ materializations: 1, disposed: 1 });
  });

  it('固定工作流的一次整行派工结算：不物化视图（R4-09）', async () => {
    const result = await runContinuationMaterialRepair_ACU({
      settings: buildDefaultContinuationSettings_ACU(),
      snapshot: {
        ...snapshot_ACU(),
        pendingFixes: [{ module: 'webRefs', path: 'webRefs', message: '缺考据', source: 'auto', rangeStartIndex: 0, rangeEndIndex: 4, attempts: 0, violations: [], lastError: '' }],
      } as never,
      targetModules: ['webRefs'],
      settledIndex: 6,
      completedStageNumbers: [],
      runAgent: async () => ({
        ok: true,
        summary: '考据完成',
        researcher: webRefsOutput_ACU(),
        writes: ['webRefs'],
        readRevisions: buildEmptyAgentModuleSnapshot_ACU().revisions,
      }),
    } as never);

    expect(result.snapshot.revisions.webRefs).toBe(1);
    expect(__readAgentModuleSqlViewCountersForTests_ACU()).toEqual({ materializations: 0, disposed: 0 });
  });

  it('同一派工不会既走逐栏提交又走整行复算：usedFieldWrites 派工的结算段零物化', async () => {
    const result = await runContinuationMaterialRepair_ACU({
      settings: buildDefaultContinuationSettings_ACU(),
      snapshot: {
        ...snapshot_ACU(),
        pendingFixes: [{ module: 'webRefs', path: 'webRefs', message: '缺考据', source: 'auto', rangeStartIndex: 0, rangeEndIndex: 4, attempts: 0, violations: [], lastError: '' }],
      } as never,
      targetModules: ['webRefs'],
      settledIndex: 6,
      completedStageNumbers: [],
      readCommittedSnapshot: () => ({ ...snapshot_ACU(), revisions: { ...buildEmptyAgentModuleSnapshot_ACU().revisions, webRefs: 1 } }),
      runAgent: async () => ({
        ok: true,
        summary: '已逐栏保存',
        usedFieldWrites: true,
        writes: ['webRefs'],
        readRevisions: buildEmptyAgentModuleSnapshot_ACU().revisions,
      }),
    } as never);

    expect(result.snapshot.revisions.webRefs).toBe(1);
    expect(__readAgentModuleSqlViewCountersForTests_ACU()).toEqual({ materializations: 0, disposed: 0 });
  });

  it('物化失败（引擎装载报错）也照旧释放：释放次数与物化次数仍然相等', async () => {
    const broken = { ...snapshot_ACU(), hooks: [{ noId: true }] } as unknown as AgentModuleSnapshot_ACU;
    await expect(applyAgentModuleDeltaViaSql_ACU(snapshot_ACU(), hookDelta_ACU('H1') as never, ['hooks'], 4, [])).resolves.toBeTruthy();
    const beforeFailure = __readAgentModuleSqlViewCountersForTests_ACU();
    const view = await import('../../../../src/service/continuation/agent/agent-module-sql-view');
    await expect(view.materializeAgentModuleSqlView_ACU(broken)).rejects.toThrow(/无法物化/);
    const counters = __readAgentModuleSqlViewCountersForTests_ACU();
    expect(counters.materializations).toBe(beforeFailure.materializations + 1);
    expect(counters.disposed).toBe(counters.materializations);
  });
});

describe('P1-m 损坏必须仍然被拒（复用视图不许削弱门）', () => {
  it('逐栏提交：物化后分栏值被篡改 → 整批拒收，理由逐字不变，帧内零写入', async () => {
    const chat: any[] = [{ mes: 'a', is_user: false }];
    _set_SillyTavern_API_ACU({ chat, saveChat: vi.fn().mockResolvedValue(undefined) } as any);
    const store = await import('../../../../src/service/continuation/agent/agent-module-store');
    await store.writeAgentModuleSnapshot_ACU(chat, 0, snapshot_ACU());
    chat.push({ mes: '正文', is_user: false });
    const frameBefore = JSON.stringify(chat[0]![AGENT_MODULE_FIELD_ACU]);
    __resetAgentModuleSqlViewCountersForTests_ACU();
    harness.apply = view => {
      view.applyFieldBatch = () => 0;
    };

    const receipt = await store.commitAgentModuleFieldWrites_ACU({
      chat,
      targetIndex: 1,
      sql: "INSERT INTO hooks (id, expected_revision, summary) VALUES ('HF1', 0, '融合提交')",
      role: 'hook-cognition-maintainer',
    });

    expect(receipt.status).toBe('rejected');
    expect(receipt.rejected).toContainEqual({ path: 'sql', reason: '模块 hooks 的 SQL 分栏复算与计划写集不一致' });
    expect(receipt.sqlDiagnostics).toBe('模块 hooks 的 SQL 分栏复算与计划写集不一致');
    expect(JSON.stringify(chat[0]![AGENT_MODULE_FIELD_ACU])).toBe(frameBefore);
    expect(Object.prototype.hasOwnProperty.call(chat[1]!, AGENT_MODULE_FIELD_ACU)).toBe(false);
    expect(readAgentModuleFieldSnapshot_ACU(chat).records.hooks?.HF1).toBeUndefined();
    expect(__readAgentModuleSqlViewCountersForTests_ACU()).toEqual({ materializations: 1, disposed: 1 });
  });

});
