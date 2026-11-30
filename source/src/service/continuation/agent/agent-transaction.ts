
import { ContinuationValidationError_ACU, createContinuationError_ACU } from '../model';
import {
  isAgentWritableModule_ACU,
  type AgentChronologyDeltaItem_ACU,
  type AgentChronologyEntry_ACU,
  type AgentChronologyPatch_ACU,
  type AgentConstraintEntry_ACU,
  type AgentHookDeltaItem_ACU,
  type AgentHookEntry_ACU,
  type AgentHookPatch_ACU,
  type AgentInfoGapDeltaItem_ACU,
  type AgentInfoGapEntry_ACU,
  type AgentInfoGapPatch_ACU,
  type AgentModuleDelta_ACU,
  type AgentModuleRevisions_ACU,
  type AgentModuleSnapshot_ACU,
  type AgentPendingFix_ACU,
  type AgentResearcherOutput_ACU,
  type AgentStoryArcDeltaItem_ACU,
  type AgentStoryArcEntry_ACU,
  type AgentStoryArcPatch_ACU,
  type AgentWebRefEntry_ACU,
  type AgentWritableModule_ACU,
} from './agent-model';
import { normalizeEvidenceIndexes_ACU, normalizeStageNumbers_ACU } from './agent-module-store';

function reject_ACU(message: string, details?: Record<string, unknown>): never {
  throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_AGENT_WRITE_REJECTED', 'agent_delegate', message, false, details));
}

function collectTouchedModules_ACU(delta: AgentModuleDelta_ACU): AgentWritableModule_ACU[] {
  const touched: AgentWritableModule_ACU[] = [];
  if (delta.hooks.length || delta.hookPatches.length) touched.push('hooks');
  if (delta.infoGap.length || delta.infoGapPatches.length) touched.push('infoGap');
  if (delta.storyArc.length || delta.storyArcPatches.length) touched.push('storyArc');
  if (delta.chronology.length || (delta.chronologyPatches ?? []).length) touched.push('chronology');
  return touched;
}

function assertWritePermission_ACU(delta: AgentModuleDelta_ACU, allowedWrites: readonly string[]): void {
  for (const module of collectTouchedModules_ACU(delta)) {
    if (!allowedWrites.includes(module)) {
      reject_ACU(`子代理试图写入未授权模块：${module}`, { module, allowedWrites: [...allowedWrites] });
    }
  }
  for (const key of Object.keys(delta.expectedRevisions)) {
    if (!isAgentWritableModule_ACU(key)) reject_ACU(`expectedRevisions 含非法模块名：${key}`, { key });
  }
}

export interface AgentModuleApplyOptions_ACU {
  onViolation?: (message: string, details?: Record<string, unknown>) => void;
  agentName?: string;
  settlementRange?: { start: number; end: number };
}

export interface AgentModuleApplyResult_ACU {
  snapshot: AgentModuleSnapshot_ACU;
  pendingFixes: AgentPendingFix_ACU[];
  appliedModules: AgentPendingFix_ACU['module'][];
}

function violationOf_ACU(error: unknown): { message: string; details?: Record<string, unknown> } {
  if (error instanceof ContinuationValidationError_ACU) return { message: error.error.message, details: error.error.details };
  return { message: error instanceof Error ? error.message : String(error) };
}

function clonePendingFixes_ACU(pending: readonly AgentPendingFix_ACU[]): AgentPendingFix_ACU[] {
  return pending.map(item => ({ ...item, violations: item.violations.map(violation => ({ ...violation })), acceptedKeys: [...(item.acceptedKeys ?? [])] }));
}

function recordPendingFix_ACU(
  pending: AgentPendingFix_ACU[],
  module: AgentPendingFix_ACU['module'],
  agentName: string,
  message: string,
  details: Record<string, unknown> | undefined,
  index: number,
): void {
  const path = typeof details?.path === 'string' && details.path ? details.path : module;
  const violation = { path, message };
  const now = Date.now();
  const found = pending.findIndex(item => item.module === module);
  if (found >= 0) {
    const previous = pending[found];
    const prevAccepted = [...(previous.acceptedKeys ?? [])];
    const prevRangeStart = typeof previous.rangeStartIndex === 'number' ? previous.rangeStartIndex : previous.firstFailedAtIndex;
    const prevRangeEnd = typeof previous.rangeEndIndex === 'number' ? previous.rangeEndIndex : previous.firstFailedAtIndex;
    const prevCreated = typeof previous.createdAt === 'number' ? previous.createdAt : now;
    pending[found] = {
      module,
      agentName: agentName || previous.agentName,
      violations: [violation],
      attempts: previous.attempts + 1,
      firstFailedAtIndex: previous.firstFailedAtIndex,
      lastError: message,
      source: 'transaction_rejected',
      completion: prevAccepted.length ? 'partial' : 'failed',
      rangeStartIndex: prevRangeStart,
      rangeEndIndex: Math.max(prevRangeEnd, index),
      acceptedKeys: prevAccepted,
      createdAt: prevCreated,
      updatedAt: now,
    };
    return;
  }
  pending.push({ module, agentName, violations: [violation], attempts: 1, firstFailedAtIndex: index, lastError: message,
    source: 'transaction_rejected', completion: 'failed', rangeStartIndex: index, rangeEndIndex: index,
    acceptedKeys: [], createdAt: now, updatedAt: now });
}

function clearPendingModule_ACU(pending: AgentPendingFix_ACU[], module: AgentPendingFix_ACU['module'], range?: { start: number; end: number }): void {
  for (let index = pending.length - 1; index >= 0; index -= 1) {
    if (pending[index].module !== module) continue;
    if (range) {
      const item = pending[index];
      const itemStart = item.rangeStartIndex ?? range.start;
      const itemEnd = item.rangeEndIndex ?? range.end;
      if (!(range.start <= range.end && itemStart >= range.start && itemEnd <= range.end)) continue;
    }
    pending.splice(index, 1);
  }
}

function assertModuleRevision_ACU(module: keyof AgentModuleRevisions_ACU, delta: AgentModuleDelta_ACU, snapshot: AgentModuleSnapshot_ACU): void {
  const expected = delta.expectedRevisions[module];
  if (expected === undefined) return;
  if (expected !== snapshot.revisions[module]) {
    reject_ACU(`${module} 的 revision 已变化，写入被拒绝`, { module, expected, actual: snapshot.revisions[module], path: module });
  }
}

function isolateModule_ACU<T>(
  module: AgentPendingFix_ACU['module'],
  current: T,
  run: () => T,
  pending: AgentPendingFix_ACU[],
  applied: AgentModuleApplyResult_ACU['appliedModules'],
  options: AgentModuleApplyOptions_ACU | undefined,
  settledIndex: number,
): T {
  try {
    const value = run();
    clearPendingModule_ACU(pending, module, options?.settlementRange);
    applied.push(module);
    return value;
  } catch (error) {
    if (!options?.onViolation) throw error;
    const parsed = violationOf_ACU(error);
    options.onViolation(parsed.message, parsed.details);
    recordPendingFix_ACU(pending, module, options.agentName ?? '', parsed.message, parsed.details, settledIndex);
    return current;
  }
}

function unchangedApply_ACU(snapshot: AgentModuleSnapshot_ACU): AgentModuleApplyResult_ACU {
  return { snapshot, pendingFixes: snapshot.pendingFixes, appliedModules: [] };
}

function normalizeModuleApplyTail_ACU(
  sixth: ReadonlySet<number> | AgentModuleApplyOptions_ACU | undefined,
  seventh: AgentModuleApplyOptions_ACU | undefined,
): { allowedEvidenceIndexes: ReadonlySet<number> | undefined; options: AgentModuleApplyOptions_ACU | undefined } {
  if (sixth instanceof Set) return { allowedEvidenceIndexes: sixth, options: seventh };
  if (sixth && typeof sixth === 'object') return { allowedEvidenceIndexes: undefined, options: sixth as AgentModuleApplyOptions_ACU };
  return { allowedEvidenceIndexes: undefined, options: seventh };
}

export function mergeAgentDeltaRevisions_ACU(delta: AgentModuleDelta_ACU, readRevisions: AgentModuleRevisions_ACU): AgentModuleDelta_ACU {
  const merged: AgentModuleDelta_ACU['expectedRevisions'] = { ...delta.expectedRevisions };
  for (const module of collectTouchedModules_ACU(delta)) {
    merged[module] = readRevisions[module];
  }
  return { ...delta, expectedRevisions: merged };
}

function applyHookDelta_ACU(existing: AgentHookEntry_ACU[], items: AgentHookDeltaItem_ACU[], settledIndex: number): AgentHookEntry_ACU[] {
  const byId = new Map(existing.map(entry => [entry.id, entry]));
  for (const item of items) {
    if (!item.id.trim()) reject_ACU('伏笔条目缺少 id');
    if (item.action === 'retire') {
      const current = byId.get(item.id);
      if (!current) reject_ACU(`retire 的伏笔不存在：${item.id}`, { id: item.id });
      if (!item.reason.trim()) reject_ACU(`retire 伏笔 ${item.id} 必须给出理由`, { id: item.id });
      byId.set(item.id, { ...current!, retired: true, retiredReason: item.reason.trim(), updatedIndex: settledIndex });
      continue;
    }
    if (!item.summary.trim()) reject_ACU(`伏笔 ${item.id} 的 summary 不能为空`, { id: item.id });
    const previous = byId.get(item.id);
    byId.set(item.id, {
      id: item.id,
      summary: item.summary.trim(),
      status: item.status,
      importance: item.importance,
      plantedIndex: previous ? previous.plantedIndex : item.plantedIndex,
      updatedIndex: settledIndex,
      plannedPayoff: item.plannedPayoff,
      retired: false,
      retiredReason: '',
    });
  }
  return [...byId.values()];
}

function applyHookPatches_ACU(entries: AgentHookEntry_ACU[], patches: AgentHookPatch_ACU[], settledIndex: number): AgentHookEntry_ACU[] {
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  for (const patch of patches) {
    const current = byId.get(patch.id);
    if (!current) reject_ACU(`patch 的伏笔不存在：${patch.id}`, { id: patch.id });
    if (current.retired) reject_ACU(`伏笔 ${patch.id} 已退役，不可 patch；需要恢复请用 upsert 重新登记`, { id: patch.id });
    byId.set(patch.id, {
      ...current,
      summary: patch.summary ?? current.summary,
      status: patch.status ?? current.status,
      importance: patch.importance ?? current.importance,
      plannedPayoff: patch.plannedPayoff ?? current.plannedPayoff,
      updatedIndex: settledIndex,
    });
  }
  return [...byId.values()];
}

function applyInfoGapDelta_ACU(existing: AgentInfoGapEntry_ACU[], items: AgentInfoGapDeltaItem_ACU[], settledIndex: number): AgentInfoGapEntry_ACU[] {
  const byId = new Map(existing.map(entry => [entry.id, entry]));
  for (const item of items) {
    if (!item.id.trim()) reject_ACU('信息差条目缺少 id');
    if (item.action === 'retire') {
      const current = byId.get(item.id);
      if (!current) reject_ACU(`retire 的信息差条目不存在：${item.id}`, { id: item.id });
      if (!item.reason.trim()) reject_ACU(`retire 信息差条目 ${item.id} 必须给出理由`, { id: item.id });
      byId.set(item.id, { ...current!, retired: true, retiredReason: item.reason.trim() });
      continue;
    }
    if (!item.topic.trim()) reject_ACU(`信息差条目 ${item.id} 的 topic 不能为空`, { id: item.id });
    const current = byId.get(item.id);
    let revealIndex = item.revealIndex;
    if (item.revealStatus === 'unrevealed' && item.revealIndex !== null) {
      if (current?.revealStatus === 'unrevealed' && (current.revealIndex === item.revealIndex || current.revealIndex === null)) revealIndex = null;
      else reject_ACU(`信息差条目 ${item.id} 标记为未揭示，揭示楼层必须为空`, { id: item.id, revealIndex: item.revealIndex });
    }
    if (item.revealStatus !== 'unrevealed' && revealIndex === null) {
      reject_ACU(`信息差条目 ${item.id} 已揭示，必须给出揭示楼层`, { id: item.id });
    }
    byId.set(item.id, {
      id: item.id,
      topic: item.topic.trim(),
      objectiveFact: item.objectiveFact,
      readerKnown: item.readerKnown,
      characterKnowledge: item.characterKnowledge,
      revealStatus: item.revealStatus,
      revealIndex,
      retired: false,
      retiredReason: '',
    });
  }
  void settledIndex;
  return [...byId.values()];
}

function applyInfoGapPatches_ACU(entries: AgentInfoGapEntry_ACU[], patches: AgentInfoGapPatch_ACU[]): AgentInfoGapEntry_ACU[] {
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  for (const patch of patches) {
    const current = byId.get(patch.id);
    if (!current) reject_ACU(`patch 的信息差条目不存在：${patch.id}`, { id: patch.id });
    if (current.retired) reject_ACU(`信息差条目 ${patch.id} 已退役，不可 patch`, { id: patch.id });
    const merged: AgentInfoGapEntry_ACU = {
      ...current,
      topic: patch.topic ?? current.topic,
      objectiveFact: patch.objectiveFact ?? current.objectiveFact,
      readerKnown: patch.readerKnown ?? current.readerKnown,
      characterKnowledge: patch.characterKnowledge ?? current.characterKnowledge,
      revealStatus: patch.revealStatus ?? current.revealStatus,
      revealIndex: 'revealIndex' in patch ? patch.revealIndex! : current.revealIndex,
    };
    if (merged.revealStatus === 'unrevealed' && merged.revealIndex !== null
      && patch.revealStatus === 'unrevealed'
      && !Object.prototype.hasOwnProperty.call(patch, 'revealIndex')
      && Object.keys(patch).length === 2) {
      merged.revealIndex = null;
    }
    if (merged.revealStatus === 'unrevealed' && merged.revealIndex !== null) {
      reject_ACU(`信息差条目 ${patch.id} patch 后标记为未揭示，揭示楼层必须同时清空（revealIndex 传 null）`, { id: patch.id, revealIndex: merged.revealIndex });
    }
    if (merged.revealStatus !== 'unrevealed' && merged.revealIndex === null) {
      reject_ACU(`信息差条目 ${patch.id} patch 后已揭示，必须给出揭示楼层`, { id: patch.id });
    }
    byId.set(patch.id, merged);
  }
  return [...byId.values()];
}

function assertSingleActiveStoryScope_ACU(entries: readonly AgentStoryArcEntry_ACU[]): void {
  const active = entries.filter(entry => entry.scope === 'story' && !entry.retired);
  if (active.length > 1) {
    reject_ACU(
      `全书方向（scope=story）只能有一条活跃条目，当前会变成 ${active.length} 条：${active.map(entry => entry.id).join('、')}。修订全书方向请 patch 既有条目，或在同一份写集里先 retire 旧条目`,
      { ids: active.map(entry => entry.id) },
    );
  }
}

function hasVolumeContractField_ACU(entry: AgentStoryArcEntry_ACU): boolean {
  return entry.narrativeRole !== undefined
    || entry.targetStageRange !== undefined
    || entry.targetTimeSpan !== undefined
    || entry.progressCeiling !== undefined
    || entry.sustainingThreads !== undefined
    || entry.payoffTargets !== undefined
    || entry.completionRationale !== undefined;
}

function assertCompleteVolumeContract_ACU(volume: AgentStoryArcEntry_ACU, context: 'new' | 'done'): void {
  if (!volume.narrativeRole) reject_ACU(`卷台阶 ${volume.id} 缺少 narrativeRole`, { id: volume.id, context });
  if (!volume.targetStageRange) reject_ACU(`卷台阶 ${volume.id} 缺少 targetStageRange`, { id: volume.id, context });
  if (!Number.isInteger(volume.targetStageRange.min) || !Number.isInteger(volume.targetStageRange.max)
    || volume.targetStageRange.min < 1 || volume.targetStageRange.max < volume.targetStageRange.min) {
    reject_ACU(`卷台阶 ${volume.id} 的 targetStageRange 必须是 min≥1 且 max≥min 的整数范围`, { id: volume.id, context, targetStageRange: volume.targetStageRange });
  }
  if (!volume.targetTimeSpan?.trim()) reject_ACU(`卷台阶 ${volume.id} 缺少 targetTimeSpan`, { id: volume.id, context });
  if (!volume.progressCeiling?.trim()) reject_ACU(`卷台阶 ${volume.id} 缺少 progressCeiling`, { id: volume.id, context });
  if (!volume.sustainingThreads?.length) reject_ACU(`卷台阶 ${volume.id} 至少需要一条 sustainingThreads`, { id: volume.id, context });
  if (volume.sustainingThreads.some(thread => !thread.trim())) reject_ACU(`卷台阶 ${volume.id} 的 sustainingThreads 不得包含空项`, { id: volume.id, context });
  if (!volume.payoffTargets?.length) reject_ACU(`卷台阶 ${volume.id} 至少需要一条 payoffTargets`, { id: volume.id, context });
  if (volume.payoffTargets.some(target => !target.trim())) reject_ACU(`卷台阶 ${volume.id} 的 payoffTargets 不得包含空项`, { id: volume.id, context });
}

function assertVolumeCompletionContract_ACU(volume: AgentStoryArcEntry_ACU): void {
  if (!volume.targetStageRange) return;
  assertCompleteVolumeContract_ACU(volume, 'done');
  const stageCount = volume.stageNumbers.length;
  const withinTarget = stageCount >= volume.targetStageRange.min && stageCount <= volume.targetStageRange.max;
  if (!withinTarget && !volume.completionRationale?.trim()) {
    reject_ACU(`卷台阶 ${volume.id} 实际承载 ${stageCount} 个阶段，偏离目标 ${volume.targetStageRange.min}–${volume.targetStageRange.max} 时必须给出 completionRationale`, { id: volume.id, stageCount, targetStageRange: volume.targetStageRange });
  }
  for (const target of volume.payoffTargets ?? []) {
    if (!volume.completionState.includes(target)) {
      reject_ACU(`卷台阶 ${volume.id} 的 completionState 必须逐项说明 payoffTargets 的兑现证据：${target}`, { id: volume.id, target });
    }
  }
  for (const thread of volume.sustainingThreads ?? []) {
    if (!volume.completionState.includes(thread)) {
      reject_ACU(`卷台阶 ${volume.id} 的 completionState 必须逐项说明 sustainingThreads 的完成、转入后续卷或 retire 去向：${thread}`, { id: volume.id, thread });
    }
  }
}

function assertStoryArcContractShape_ACU(entries: readonly AgentStoryArcEntry_ACU[]): void {
  for (const entry of entries) {
    if (entry.retired || !hasVolumeContractField_ACU(entry)) continue;
    if (entry.scope !== 'volume') {
      reject_ACU(`全书方向 ${entry.id} 不得携带卷级容量字段`, { id: entry.id, scope: entry.scope });
    }
    assertCompleteVolumeContract_ACU(entry, 'new');
  }
}

function assertVolumeLifecycle_ACU(
  previous: readonly AgentStoryArcEntry_ACU[],
  next: readonly AgentStoryArcEntry_ACU[],
  completedStageNumbers: ReadonlySet<number>,
): void {
  const volumes = next.filter(entry => entry.scope === 'volume' && !entry.retired);
  if (!volumes.length) return;

  const previousById = new Map(previous.filter(entry => entry.scope === 'volume' && !entry.retired).map(entry => [entry.id, entry]));
  const previouslyActive = previous.filter(entry => entry.scope === 'volume' && !entry.retired && entry.status === 'active');
  for (const volume of volumes) {
    const prior = previousById.get(volume.id);
    if (!prior) continue;
    const newlyRegistered = volume.stageNumbers.filter(stageNumber => !prior.stageNumbers.includes(stageNumber));
    if (newlyRegistered.length && prior.status !== 'active') {
      reject_ACU(`阶段进度只能登记到当前 active 卷，卷 ${volume.id} 在改写前状态为 ${prior.status}`, { id: volume.id, priorStatus: prior.status, stageNumbers: newlyRegistered });
    }
    for (const stageNumber of newlyRegistered) {
      if (!completedStageNumbers.has(stageNumber)) {
        reject_ACU(`卷台阶 ${volume.id} 只能登记真实完成的阶段`, { id: volume.id, stageNumber });
      }
    }
    if (prior.status === 'done' && volume.status !== 'done') {
      reject_ACU(`已完成卷 ${volume.id} 不可重新激活`, { id: volume.id, from: prior.status, to: volume.status });
    }
    const order: Record<AgentStoryArcEntry_ACU['status'], number> = { planned: 0, active: 1, done: 2 };
    if (order[volume.status] < order[prior.status]) {
      reject_ACU(`卷台阶 ${volume.id} 状态只能 planned → active → done 单向推进`, { id: volume.id, from: prior.status, to: volume.status });
    }
    if (order[volume.status] > order[prior.status] + 1) {
      reject_ACU(`卷台阶 ${volume.id} 不可跳过 active 直接从 ${prior.status} 变为 ${volume.status}`, { id: volume.id, from: prior.status, to: volume.status });
    }
  }

  for (const volume of volumes) {
    if (previousById.has(volume.id)) continue;
    assertCompleteVolumeContract_ACU(volume, 'new');
    if (volume.status === 'done') {
      reject_ACU(`新卷 ${volume.id} 不可直接登记为 done`, { id: volume.id });
    }
    for (const stageNumber of volume.stageNumbers) {
      if (!completedStageNumbers.has(stageNumber)) {
        reject_ACU(`新卷 ${volume.id} 只能登记真实完成的阶段`, { id: volume.id, stageNumber });
      }
    }
  }

  for (const volume of volumes) {
    const prior = previous.find(entry => entry.id === volume.id);
    if (volume.status !== 'done') continue;
    if (volume.completionStageNumber === null) {
      reject_ACU(`卷台阶 ${volume.id} 标记 done 时必须提供 completionStageNumber`, { id: volume.id });
    }
    if (!volume.stageNumbers.includes(volume.completionStageNumber)) {
      reject_ACU(`卷台阶 ${volume.id} 的完成阶段必须已登记进 stageNumbers`, { id: volume.id, completionStageNumber: volume.completionStageNumber });
    }
    if (!completedStageNumbers.has(volume.completionStageNumber)) {
      reject_ACU(`卷台阶 ${volume.id} 的完成阶段尚未真实完成`, { id: volume.id, completionStageNumber: volume.completionStageNumber });
    }
    if (!volume.completionState.trim()) {
      reject_ACU(`卷台阶 ${volume.id} 标记 done 时必须说明已达到的卷末状态`, { id: volume.id });
    }
    assertVolumeCompletionContract_ACU(volume);
  }

  const unfinished = volumes.filter(volume => volume.status !== 'done');
  const active = volumes.filter(volume => volume.status === 'active');
  if (unfinished.length && active.length !== 1) {
    reject_ACU(`存在未完成卷时必须恰有一个 active 卷，当前为 ${active.length} 个`, { activeIds: active.map(volume => volume.id) });
  }

  const previousVolumes = previous.filter(entry => entry.scope === 'volume' && !entry.retired);
  if (previousVolumes.length && previousVolumes.every(volume => volume.status === 'done')) {
    for (const volume of active) {
      if (!volume.continuationRationale.trim()) {
        reject_ACU(`在既有卷全部完成后追加或激活卷 ${volume.id} 时必须说明续卷依据`, { id: volume.id });
      }
    }
  }
}

function applyChronologyDelta_ACU(
  existing: AgentChronologyEntry_ACU[],
  items: AgentChronologyDeltaItem_ACU[],
  settledIndex: number,
  allowedEvidenceIndexes?: ReadonlySet<number>,
): AgentChronologyEntry_ACU[] {
  const byId = new Map(existing.map(entry => [entry.id, entry]));
  for (const item of items) {
    if (!item.id.trim()) reject_ACU('年代学条目缺少 id');
    if (item.action === 'retire') {
      const current = byId.get(item.id);
      if (!current) reject_ACU(`retire 的年代学条目不存在：${item.id}`, { id: item.id });
      if (!item.reason.trim()) reject_ACU(`retire 年代学条目 ${item.id} 必须给出理由`, { id: item.id });
      byId.set(item.id, { ...current!, retired: true, retiredReason: item.reason.trim(), updatedIndex: settledIndex });
      continue;
    }
    if (!item.anchor.trim()) reject_ACU(`年代学条目 ${item.id} 的 anchor 不能为空`, { id: item.id });
    if (!item.elapsed.trim()) reject_ACU(`年代学条目 ${item.id} 的 elapsed 不能为空；无法可靠量化就明确写「未知」或「约……」`, { id: item.id });
    if (!item.transition.trim()) reject_ACU(`年代学条目 ${item.id} 的 transition 不能为空`, { id: item.id });
    const evidenceIndexes = normalizeEvidenceIndexes_ACU(item.evidenceIndexes);
    if (!evidenceIndexes || !evidenceIndexes.length) {
      reject_ACU(`年代学条目 ${item.id} 的 evidenceIndexes 必须是非空的非负整数楼层数组`, { id: item.id, evidenceIndexes: item.evidenceIndexes });
    }
    if (allowedEvidenceIndexes) {
      const nonAi = evidenceIndexes.filter(index => !allowedEvidenceIndexes.has(index));
      if (nonAi.length) {
        reject_ACU(`年代学条目 ${item.id} 的 evidenceIndexes 只能引用 AI 正文楼层，不能引用用户、system 或 tool 楼：${nonAi.join('、')}`, { id: item.id, nonAi });
      }
    }
    const future = evidenceIndexes.filter(index => index > settledIndex);
    if (future.length) {
      reject_ACU(`年代学条目 ${item.id} 引用了尚未结算的未来楼层：${future.join('、')}（本次结算水位=${settledIndex}）。时间事实只能引用已发生的真实正文`, { id: item.id, future, settledIndex });
    }
    byId.set(item.id, {
      id: item.id,
      anchor: item.anchor.trim(),
      elapsed: item.elapsed.trim(),
      precision: item.precision,
      transition: item.transition.trim(),
      evidenceIndexes,
      updatedIndex: settledIndex,
      retired: false,
      retiredReason: '',
    });
  }
  return [...byId.values()];
}

function applyChronologyPatches_ACU(
  existing: AgentChronologyEntry_ACU[],
  patches: AgentChronologyPatch_ACU[],
  settledIndex: number,
  allowedEvidenceIndexes?: ReadonlySet<number>,
): AgentChronologyEntry_ACU[] {
  const byId = new Map(existing.map(entry => [entry.id, entry]));
  for (const patch of patches) {
    const current = byId.get(patch.id);
    if (!current) reject_ACU(`patch 的年代学条目不存在：${patch.id}`, { id: patch.id });
    if (current!.retired) reject_ACU(`年代学条目 ${patch.id} 已废止，不可 patch；需要恢复请用 upsert 重新登记`, { id: patch.id });
    let evidenceIndexes = current!.evidenceIndexes;
    if (patch.evidenceIndexes !== undefined) {
      const normalized = normalizeEvidenceIndexes_ACU(patch.evidenceIndexes);
      if (!normalized || !normalized.length) {
        reject_ACU(`年代学条目 ${patch.id} 的 patch.evidenceIndexes 必须是非空的非负整数楼层数组`, { id: patch.id, evidenceIndexes: patch.evidenceIndexes });
      }
      if (allowedEvidenceIndexes) {
        const nonAi = normalized!.filter(index => !allowedEvidenceIndexes.has(index));
        if (nonAi.length) {
          reject_ACU(`年代学条目 ${patch.id} 的 patch.evidenceIndexes 只能引用 AI 正文楼层：${nonAi.join('、')}`, { id: patch.id, nonAi });
        }
      }
      const future = normalized!.filter(index => index > settledIndex);
      if (future.length) {
        reject_ACU(`年代学条目 ${patch.id} 引用了尚未结算的未来楼层：${future.join('、')}（本次结算水位=${settledIndex}）。时间事实只能引用已发生的真实正文`, { id: patch.id, future, settledIndex });
      }
      evidenceIndexes = normalized!;
    }
    const anchor = patch.anchor?.trim() || current!.anchor;
    const elapsed = patch.elapsed?.trim() || current!.elapsed;
    const transition = patch.transition?.trim() || current!.transition;
    if (!anchor || !elapsed || !transition) {
      reject_ACU(`年代学条目 ${patch.id} 的 anchor / elapsed / transition 不能为空`, { id: patch.id });
    }
    byId.set(patch.id, {
      ...current!,
      anchor,
      elapsed,
      precision: patch.precision ?? current!.precision,
      transition,
      evidenceIndexes,
      updatedIndex: settledIndex,
    });
  }
  return [...byId.values()];
}

function applyStoryArcDelta_ACU(existing: AgentStoryArcEntry_ACU[], items: AgentStoryArcDeltaItem_ACU[]): AgentStoryArcEntry_ACU[] {
  const byId = new Map(existing.map(entry => [entry.id, entry]));
  for (const item of items) {
    if (!item.id.trim()) reject_ACU('总纲条目缺少 id');
    if (item.action === 'retire') {
      const current = byId.get(item.id);
      if (!current) reject_ACU(`retire 的总纲条目不存在：${item.id}`, { id: item.id });
      if (!item.reason.trim()) reject_ACU(`retire 总纲条目 ${item.id} 必须给出理由`, { id: item.id });
      byId.set(item.id, { ...current!, retired: true, retiredReason: item.reason.trim() });
      continue;
    }
    const previous = byId.get(item.id);
    const title = item.title.trim() || previous?.title || '';
    const direction = item.direction.trim() || previous?.direction || '';
    const escalation = item.escalation.trim() || previous?.escalation || '';
    const withheld = item.withheld.trim() || previous?.withheld || '';
    const status = item.statusProvided || !previous ? item.status : previous.status;
    if (!title) reject_ACU(`总纲条目 ${item.id} 的 title 不能为空`, { id: item.id });
    if (!direction) reject_ACU(`总纲条目 ${item.id} 的 direction 不能为空，必须写清谁追求什么、对抗什么`, { id: item.id });
    if (item.scope === 'volume' && !escalation) {
      reject_ACU(`卷台阶 ${item.id} 必须写 escalation：本卷冲突抬到什么高度、收在哪`, { id: item.id });
    }
    byId.set(item.id, {
      id: item.id,
      scope: item.scope,
      title,
      direction,
      escalation,
      withheld,
      status,
      stageNumbers: item.stageNumbers.length ? normalizeStageNumbers_ACU(item.stageNumbers) : (previous ? previous.stageNumbers : []),
      completionStageNumber: item.completionStageNumber ?? (previous?.completionStageNumber ?? null),
      completionState: item.completionState || previous?.completionState || '',
      continuationRationale: item.continuationRationale || previous?.continuationRationale || '',
      narrativeRole: item.narrativeRole ?? previous?.narrativeRole,
      targetStageRange: item.targetStageRange ?? previous?.targetStageRange,
      targetTimeSpan: item.targetTimeSpan ?? previous?.targetTimeSpan,
      progressCeiling: item.progressCeiling ?? previous?.progressCeiling,
      sustainingThreads: item.sustainingThreads ?? previous?.sustainingThreads,
      payoffTargets: item.payoffTargets ?? previous?.payoffTargets,
      completionRationale: item.completionRationale ?? previous?.completionRationale,
      retired: false,
      retiredReason: '',
    });
  }
  const next = [...byId.values()];
  assertSingleActiveStoryScope_ACU(next);
  assertStoryArcContractShape_ACU(next);
  return next;
}

function applyStoryArcPatches_ACU(entries: AgentStoryArcEntry_ACU[], patches: AgentStoryArcPatch_ACU[]): AgentStoryArcEntry_ACU[] {
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  for (const patch of patches) {
    const current = byId.get(patch.id);
    if (!current) reject_ACU(`patch 的总纲条目不存在：${patch.id}`, { id: patch.id });
    if (current.retired) reject_ACU(`总纲条目 ${patch.id} 已废止，不可 patch；需要恢复请用 upsert 重新登记`, { id: patch.id });
    const merged: AgentStoryArcEntry_ACU = {
      ...current,
      title: patch.title ?? current.title,
      direction: patch.direction ?? current.direction,
      escalation: patch.escalation ?? current.escalation,
      withheld: patch.withheld ?? current.withheld,
      status: patch.status ?? current.status,
      stageNumbers: patch.stageNumbers ? normalizeStageNumbers_ACU(patch.stageNumbers) : current.stageNumbers,
      completionStageNumber: Object.prototype.hasOwnProperty.call(patch, 'completionStageNumber') ? patch.completionStageNumber! : current.completionStageNumber,
      completionState: patch.completionState ?? current.completionState,
      continuationRationale: patch.continuationRationale ?? current.continuationRationale,
      narrativeRole: patch.narrativeRole ?? current.narrativeRole,
      targetStageRange: patch.targetStageRange ?? current.targetStageRange,
      targetTimeSpan: patch.targetTimeSpan ?? current.targetTimeSpan,
      progressCeiling: patch.progressCeiling ?? current.progressCeiling,
      sustainingThreads: patch.sustainingThreads ?? current.sustainingThreads,
      payoffTargets: patch.payoffTargets ?? current.payoffTargets,
      completionRationale: patch.completionRationale ?? current.completionRationale,
    };
    if (!merged.title.trim()) reject_ACU(`总纲条目 ${patch.id} patch 后 title 为空`, { id: patch.id });
    if (!merged.direction.trim()) reject_ACU(`总纲条目 ${patch.id} patch 后 direction 为空`, { id: patch.id });
    byId.set(patch.id, merged);
  }
  const next = [...byId.values()];
  assertStoryArcContractShape_ACU(next);
  return next;
}

export function applyAgentModuleDelta_ACU(
  snapshot: AgentModuleSnapshot_ACU,
  delta: AgentModuleDelta_ACU,
  allowedWrites: readonly string[],
  settledIndex: number,
  completedStageNumbers: readonly number[] = [],
  sixth?: ReadonlySet<number> | AgentModuleApplyOptions_ACU,
  seventh?: AgentModuleApplyOptions_ACU,
): AgentModuleApplyResult_ACU {
  assertWritePermission_ACU(delta, allowedWrites);
  const { allowedEvidenceIndexes, options } = normalizeModuleApplyTail_ACU(sixth, seventh);
  const touched = collectTouchedModules_ACU(delta);
  if (!touched.length) return unchangedApply_ACU(snapshot);
  const pending = clonePendingFixes_ACU(snapshot.pendingFixes);
  const applied: AgentModuleApplyResult_ACU['appliedModules'] = [];
  const hooksTouched = delta.hooks.length > 0 || delta.hookPatches.length > 0;
  const infoGapTouched = delta.infoGap.length > 0 || delta.infoGapPatches.length > 0;
  const storyArcTouched = delta.storyArc.length > 0 || delta.storyArcPatches.length > 0;
  const chronologyTouched = delta.chronology.length > 0 || (delta.chronologyPatches ?? []).length > 0;
  const hooks = hooksTouched
    ? isolateModule_ACU('hooks', snapshot.hooks, () => {
      assertModuleRevision_ACU('hooks', delta, snapshot);
      let next = delta.hooks.length ? applyHookDelta_ACU(snapshot.hooks, delta.hooks, settledIndex) : snapshot.hooks;
      if (delta.hookPatches.length) next = applyHookPatches_ACU(next, delta.hookPatches, settledIndex);
      return next;
    }, pending, applied, options, settledIndex)
    : snapshot.hooks;
  const infoGap = infoGapTouched
    ? isolateModule_ACU('infoGap', snapshot.infoGap, () => {
      assertModuleRevision_ACU('infoGap', delta, snapshot);
      let next = delta.infoGap.length ? applyInfoGapDelta_ACU(snapshot.infoGap, delta.infoGap, settledIndex) : snapshot.infoGap;
      if (delta.infoGapPatches.length) next = applyInfoGapPatches_ACU(next, delta.infoGapPatches);
      return next;
    }, pending, applied, options, settledIndex)
    : snapshot.infoGap;
  const storyArc = storyArcTouched
    ? isolateModule_ACU('storyArc', snapshot.storyArc, () => {
      assertModuleRevision_ACU('storyArc', delta, snapshot);
      let next = delta.storyArc.length ? applyStoryArcDelta_ACU(snapshot.storyArc, delta.storyArc) : snapshot.storyArc;
      if (delta.storyArcPatches.length) {
        next = applyStoryArcPatches_ACU(next, delta.storyArcPatches);
        assertSingleActiveStoryScope_ACU(next);
      }
      assertVolumeLifecycle_ACU(snapshot.storyArc, next, new Set(completedStageNumbers));
      return next;
    }, pending, applied, options, settledIndex)
    : snapshot.storyArc;
  const chronology = chronologyTouched
    ? isolateModule_ACU('chronology', snapshot.chronology, () => {
      assertModuleRevision_ACU('chronology', delta, snapshot);
      let next = delta.chronology.length ? applyChronologyDelta_ACU(snapshot.chronology, delta.chronology, settledIndex, allowedEvidenceIndexes) : snapshot.chronology;
      if ((delta.chronologyPatches ?? []).length) next = applyChronologyPatches_ACU(next, delta.chronologyPatches ?? [], settledIndex, allowedEvidenceIndexes);
      return next;
    }, pending, applied, options, settledIndex)
    : snapshot.chronology;
  const next: AgentModuleSnapshot_ACU = {
    ...snapshot,
    hooks,
    infoGap,
    storyArc,
    chronology,
    pendingFixes: pending,
    revisions: {
      hooks: snapshot.revisions.hooks + (applied.includes('hooks') ? 1 : 0),
      infoGap: snapshot.revisions.infoGap + (applied.includes('infoGap') ? 1 : 0),
      constraints: snapshot.revisions.constraints,
      storyArc: snapshot.revisions.storyArc + (applied.includes('storyArc') ? 1 : 0),
      chronology: snapshot.revisions.chronology + (applied.includes('chronology') ? 1 : 0),
      webRefs: snapshot.revisions.webRefs,
      userRequirements: snapshot.revisions.userRequirements,
    },
  };
  return { snapshot: next, pendingFixes: pending, appliedModules: applied };
}

export const AGENT_WEB_REF_ID_PREFIX_ACU = 'WR-';

export function nextAgentWebRefId_ACU(existing: readonly AgentWebRefEntry_ACU[], taken: ReadonlySet<string> = new Set()): string {
  let max = 0;
  for (const id of [...existing.map(entry => entry.id), ...taken]) {
    const matched = /^WR-(\d+)$/.exec(id);
    if (matched) max = Math.max(max, Number.parseInt(matched[1], 10));
  }
  return `${AGENT_WEB_REF_ID_PREFIX_ACU}${String(max + 1).padStart(3, '0')}`;
}

export function applyAgentWebRefsDelta_ACU(
  snapshot: AgentModuleSnapshot_ACU,
  output: AgentResearcherOutput_ACU,
  expectedRevision: number | undefined,
  nowOrOptions: number | AgentModuleApplyOptions_ACU = Date.now(),
  maybeOptions?: AgentModuleApplyOptions_ACU,
): AgentModuleApplyResult_ACU {
  const now = typeof nowOrOptions === 'number' ? nowOrOptions : Date.now();
  const options = typeof nowOrOptions === 'object' ? nowOrOptions : maybeOptions;
  const patches = output.patches ?? [];
  if (!output.items.length && !patches.length) return unchangedApply_ACU(snapshot);
  try {
    if (expectedRevision !== undefined && expectedRevision !== snapshot.revisions.webRefs) {
      reject_ACU('webRefs 的 revision 已变化，写入被拒绝', { module: 'webRefs', expected: expectedRevision, actual: snapshot.revisions.webRefs, path: 'webRefs' });
    }
  const byId = new Map(snapshot.webRefs.map(entry => [entry.id, entry]));
  const taken = new Set<string>();
  for (const item of output.items) {
    if (item.action === 'retire') {
      const current = byId.get(item.id);
      if (!current) reject_ACU(`retire 的百科条目不存在：${item.id}`, { id: item.id });
      if (!item.reason.trim()) reject_ACU(`retire 百科条目 ${item.id} 必须给出理由`, { id: item.id });
      byId.set(item.id, { ...current!, retired: true, retiredReason: item.reason.trim() });
      continue;
    }
    if (!item.title.trim()) reject_ACU(`百科条目 ${item.id || '(未命名)'} 的 title（名称）不能为空`, { id: item.id });
    if (!item.brief.trim()) reject_ACU(`百科条目「${item.title}」的 brief（一句话简介）不能为空`, { id: item.id });
    if (!item.url.trim()) reject_ACU(`百科条目 ${item.id || '(未命名)'} 缺少 url（pageRef 未能解析到已抓取页面）`, { id: item.id });
    const id = item.id.trim() || nextAgentWebRefId_ACU([...byId.values()], taken);
    taken.add(id);
    const previous = byId.get(id);
    byId.set(id, {
      id,
      title: item.title.trim(),
      source: item.source,
      url: item.url.trim(),
      query: item.query,
      tags: [...new Set(item.tags.map(tag => tag.trim()).filter(Boolean))],
      brief: item.brief.trim(),
      summary: item.summary.trim(),
      sourceStatus: item.sourceStatus,
      fetchedAt: previous?.fetchedAt || now,
      retired: false,
      retiredReason: '',
    });
  }
  for (const patch of patches) {
    const current = byId.get(patch.id);
    if (!current) reject_ACU(`patch 的百科条目不存在：${patch.id}`, { id: patch.id });
    if (current!.retired) reject_ACU(`百科条目 ${patch.id} 已废止，不可 patch；需要恢复请用 upsert 重新登记`, { id: patch.id });
    const title = patch.title?.trim() || current!.title;
    const brief = patch.brief?.trim() || current!.brief;
    if (!title) reject_ACU(`百科条目 ${patch.id} 的 title（名称）不能为空`, { id: patch.id });
    if (!brief) reject_ACU(`百科条目「${title}」的 brief（一句话简介）不能为空`, { id: patch.id });
    const refreshed = patch.url !== undefined;
    if (refreshed && !patch.url!.trim()) reject_ACU(`百科条目 ${patch.id} 缺少 url（pageRef 未能解析到已抓取页面）`, { id: patch.id });
    byId.set(patch.id, {
      ...current!,
      title,
      tags: patch.tags ? [...new Set(patch.tags.map(tag => tag.trim()).filter(Boolean))] : current!.tags,
      brief,
      summary: patch.summary !== undefined ? patch.summary.trim() : current!.summary,
      source: refreshed && patch.source ? patch.source : current!.source,
      url: refreshed ? patch.url!.trim() : current!.url,
      query: refreshed && patch.query !== undefined ? patch.query : current!.query,
      sourceStatus: refreshed && patch.sourceStatus ? patch.sourceStatus : current!.sourceStatus,
      fetchedAt: refreshed ? now : current!.fetchedAt,
    });
  }
  const pending = clonePendingFixes_ACU(snapshot.pendingFixes);
  clearPendingModule_ACU(pending, 'webRefs');
  const next: AgentModuleSnapshot_ACU = {
    ...snapshot,
    webRefs: [...byId.values()],
    pendingFixes: pending,
    revisions: { ...snapshot.revisions, webRefs: snapshot.revisions.webRefs + 1 },
  };
  return { snapshot: next, pendingFixes: pending, appliedModules: ['webRefs'] };
  } catch (error) {
    if (!options?.onViolation) throw error;
    const parsed = violationOf_ACU(error);
    options.onViolation(parsed.message, parsed.details);
    const pending = clonePendingFixes_ACU(snapshot.pendingFixes);
    recordPendingFix_ACU(pending, 'webRefs', options.agentName ?? '', parsed.message, parsed.details, snapshot.settledThroughIndex);
    const next = { ...snapshot, pendingFixes: pending };
    return { snapshot: next, pendingFixes: pending, appliedModules: [] };
  }
}

function renderActiveConstraintList_ACU(snapshot: AgentModuleSnapshot_ACU): string {
  if (!snapshot.constraints.length) return '（当前没有任何活跃约束）';
  return snapshot.constraints.map(item => `${item.id}：${item.text}`).join('；');
}

export function applyAgentConstraintRegistration_ACU(
  snapshot: AgentModuleSnapshot_ACU,
  add: readonly string[],
  retire: readonly string[],
  settledIndex: number,
  options?: AgentModuleApplyOptions_ACU,
): AgentModuleApplyResult_ACU {
  try {
  const retireKeys = [...new Set(retire.map(text => text.trim()).filter(Boolean))];
  const retiredIds = new Set<string>();
  for (const key of retireKeys) {
    const matched = snapshot.constraints.find(item => item.id === key || item.text === key);
    if (!matched) {
      reject_ACU(
        `retire 的约束不存在：「${key}」。retire 必须精确引用活跃条目的 id 或原文。当前活跃约束：${renderActiveConstraintList_ACU(snapshot)}`,
        { retireKey: key, active: snapshot.constraints.map(item => ({ id: item.id, text: item.text })) },
      );
    }
    retiredIds.add(matched.id);
  }
  const remaining = snapshot.constraints.filter(item => !retiredIds.has(item.id));
  const existingTexts = new Set(remaining.map(item => item.text));
  const addTexts: string[] = [];
  for (const raw of add) {
    const text = raw.trim();
    if (!text || existingTexts.has(text)) continue;
    existingTexts.add(text);
    addTexts.push(text);
  }
  if (!retiredIds.size && !addTexts.length) return unchangedApply_ACU(snapshot);
  const nextRevision = snapshot.revisions.constraints + 1;
  const added: AgentConstraintEntry_ACU[] = addTexts.map((text, order) => ({
    id: `C${String(nextRevision).padStart(2, '0')}-${order + 1}`,
    text,
    reason: '主 Agent 本轮裁决登记',
    createdIndex: settledIndex,
  }));
  const pending = clonePendingFixes_ACU(snapshot.pendingFixes);
  clearPendingModule_ACU(pending, 'constraints');
  const next: AgentModuleSnapshot_ACU = {
    ...snapshot,
    constraints: [...remaining, ...added],
    pendingFixes: pending,
    revisions: { ...snapshot.revisions, constraints: nextRevision },
  };
  return { snapshot: next, pendingFixes: pending, appliedModules: ['constraints'] };
  } catch (error) {
    if (!options?.onViolation) throw error;
    const parsed = violationOf_ACU(error);
    options.onViolation(parsed.message, parsed.details);
    const pending = clonePendingFixes_ACU(snapshot.pendingFixes);
    recordPendingFix_ACU(pending, 'constraints', options.agentName ?? '', parsed.message, parsed.details, settledIndex);
    const next = { ...snapshot, pendingFixes: pending };
    return { snapshot: next, pendingFixes: pending, appliedModules: [] };
  }
}


export async function applyAgentModuleDeltaViaSql_ACU(
  snapshot: AgentModuleSnapshot_ACU,
  delta: AgentModuleDelta_ACU,
  allowedWrites: readonly string[],
  settledIndex: number,
  completedStageNumbers: readonly number[] = [],
  sixth?: ReadonlySet<number> | AgentModuleApplyOptions_ACU,
  seventh?: AgentModuleApplyOptions_ACU,
): Promise<AgentModuleApplyResult_ACU> {
  return applyAgentModuleDelta_ACU(snapshot, delta, allowedWrites, settledIndex, completedStageNumbers, sixth as ReadonlySet<number>, seventh);
}

export async function applyAgentWebRefsDeltaViaSql_ACU(
  snapshot: AgentModuleSnapshot_ACU,
  output: AgentResearcherOutput_ACU,
  expectedRevision: number | undefined,
  nowOrOptions: number | AgentModuleApplyOptions_ACU = Date.now(),
  maybeOptions?: AgentModuleApplyOptions_ACU,
): Promise<AgentModuleApplyResult_ACU> {
  return typeof nowOrOptions === 'object'
    ? applyAgentWebRefsDelta_ACU(snapshot, output, expectedRevision, nowOrOptions)
    : applyAgentWebRefsDelta_ACU(snapshot, output, expectedRevision, nowOrOptions, maybeOptions);
}

export async function applyAgentConstraintRegistrationViaSql_ACU(
  snapshot: AgentModuleSnapshot_ACU,
  add: readonly string[],
  retire: readonly string[],
  settledIndex: number,
  options?: AgentModuleApplyOptions_ACU,
): Promise<AgentModuleApplyResult_ACU> {
  return applyAgentConstraintRegistration_ACU(snapshot, add, retire, settledIndex, options);
}
