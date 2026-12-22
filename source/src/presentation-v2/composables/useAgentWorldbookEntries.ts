import { ref, shallowRef } from 'vue';
import { getLorebookEntriesByNames_ACU } from '../../services/ui-bridge/worldbook-bridge';
import { getLorebookEntries_ACU, setLorebookEntries_ACU } from '../../services/ui-bridge/worldbook-bridge';
import {
  refreshPlotAgentWorldbookSnapshotFromWorldbooks_ACU,
  takeoverWorldbookGreenlights_ACU,
} from '../../services/ui-bridge/agent-support-bridge';
import {
  buildWorldbookSnapshotEntryIndexByBook_ACU,
  getWorldbookSnapshotEntryForDisplay_ACU,
  resolveWorldbookEntryTakeoverState_ACU,
} from './worldbook-entry-display';
import {
  deleteWorldbookEntrySkillMeta_ACU,
  parseWorldbookSkillMetaFromComment_ACU,
  saveWorldbookEntrySkillMeta_ACU,
  type WorldbookSkillMeta_ACU,
  type WorldbookSkillMetaUpdatedBy_ACU,
} from '../../services/ui-bridge/agent-support-bridge';
import { isWorldbookEntrySkillifyCandidate_ACU } from '../../services/ui-bridge/agent-support-bridge';
import { resolveAgentWorldbookScopeBookNames_ACU } from '../../services/ui-bridge/agent-support-bridge';
import { logError_ACU } from '../../services/ui-bridge/core-bridge';
import { buildWorldbookEntryDisplayLabel_ACU } from '../../services/ui-bridge/worldbook-bridge';
import type {
  WorldbookEntryDisplayGroup_ACU,
  WorldbookEntryDisplayItem_ACU,
  WorldbookEntryTakeoverState_ACU,
  WorldbookSkillifySelectedEntry_ACU,
} from './worldbook-entry-display';
import { createWorldbookEntryScopePredicate_ACU, type WorldbookEntryScope_ACU } from './worldbook-entry-scope';

export type AgentWorldbookEntryTakeoverState = WorldbookEntryTakeoverState_ACU;
export type AgentWorldbookEntryLoadStatus = 'idle' | 'loading' | 'success' | 'error';

export type AgentWorldbookEntryItem = WorldbookEntryDisplayItem_ACU;
export type AgentWorldbookEntryGroup = WorldbookEntryDisplayGroup_ACU;
export type AgentWorldbookSkillifySelectedEntry = WorldbookSkillifySelectedEntry_ACU;

function getEntryLabel_ACU(entry: any): string {
  return buildWorldbookEntryDisplayLabel_ACU(String(entry?.comment || entry?.name || ''), entry?.uid);
}

function selectionKey_ACU(bookName: string, uid: number): string {
  return `${bookName}\u0000${String(uid)}`;
}

function isAgentWorldbookEntryVisible_ACU(
  bookName: string,
  entry: any,
  skillMeta: WorldbookSkillMeta_ACU | null,
  snapshotEntry: unknown,
): boolean {
  return isWorldbookEntrySkillifyCandidate_ACU(entry)
    || skillMeta !== null
    || !!snapshotEntry;
}

export interface UseAgentWorldbookEntriesOptions {
  onSkillMetaChanged?: () => Promise<unknown> | unknown;
}

export function useAgentWorldbookEntries(options: UseAgentWorldbookEntriesOptions = {}) {
  const groups = shallowRef<AgentWorldbookEntryGroup[]>([]);
  const status = ref<AgentWorldbookEntryLoadStatus>('idle');
  const error = ref('');
  const selected = ref(new Map<string, AgentWorldbookSkillifySelectedEntry>());
  const batchBusy = ref(false);
  /** 最近一次批量编辑中写入失败的书（单本失败不能被成功计数掩盖）。 */
  const lastBatchFailedBooks = ref<string[]>([]);
  /** loadEntries 代际 guard：并发调用时旧响应不覆盖新数据 */
  let loadGeneration = 0;

  /**
   * 加载条目列表。返回 null 表示本次调用已被更新的调用取代（不写任何状态），
   * 调用方应忽略结果；返回 string[] 为解析到的世界书名列表（失败时为 []，status='error'）。
   */
  async function loadEntries(): Promise<string[] | null> {
    const generation = ++loadGeneration;
    const isStale = () => generation !== loadGeneration;
    status.value = 'loading';
    error.value = '';
    try {
      const bookNames = await resolveAgentWorldbookScopeBookNames_ACU();
      if (isStale()) return null;
      const uniqueBookNames = [...new Set(bookNames.map(name => String(name || '').trim()).filter(Boolean))];
      if (uniqueBookNames.length === 0) {
        groups.value = [];
        selected.value = new Map();
        status.value = 'success';
        return [];
      }
      const snapshot = await refreshPlotAgentWorldbookSnapshotFromWorldbooks_ACU();
      if (isStale()) return null;
      const snapshotEntryIndexByBook = buildWorldbookSnapshotEntryIndexByBook_ACU(snapshot);
      const entriesByBook = await getLorebookEntriesByNames_ACU(uniqueBookNames) as Record<string, any[]>;
      if (isStale()) return null;
      const nextGroups: AgentWorldbookEntryGroup[] = [];
      const visibleSelections = new Set<string>();
      // 刷新后保留用户已展开的分组，避免每次保存/删除 Skill 都把列表全部收起。
      const previousExpandedByBook = new Map(groups.value.map(group => [group.bookName, group.expanded]));
      for (const bookName of uniqueBookNames) {
        const entries = Array.isArray(entriesByBook[bookName]) ? entriesByBook[bookName] : [];
        const items = entries.flatMap((entry: any): AgentWorldbookEntryItem[] => {
          const comment = String(entry?.comment || entry?.name || '');
          const skillMeta = parseWorldbookSkillMetaFromComment_ACU(comment);
          const snapshotEntry = getWorldbookSnapshotEntryForDisplay_ACU(snapshotEntryIndexByBook, bookName, entry);
          if (!isAgentWorldbookEntryVisible_ACU(bookName, entry, skillMeta, snapshotEntry)) {
            return [];
          }
          const key = selectionKey_ACU(bookName, entry.uid);
          visibleSelections.add(key);
          const isConstant = String((entry as any)?.type || '').trim().toLowerCase() === 'constant';
          return [{
            uid: entry.uid,
            bookName,
            label: getEntryLabel_ACU(entry),
            comment,
            skillMeta,
            hasSkill: !!skillMeta,
            agentTakeoverState: resolveWorldbookEntryTakeoverState_ACU(entry, !!skillMeta, snapshotEntry),
            checked: false,
            skillifySelected: selected.value.has(key),
            skillifySelectable: isWorldbookEntrySkillifyCandidate_ACU(entry),
            isConstant,
            disabled: false,
          }];
        });
        if (items.length > 0) nextGroups.push({ bookName, entries: items, expanded: previousExpandedByBook.get(bookName) ?? false });
      }
      selected.value = new Map([...selected.value].filter(([key]) => visibleSelections.has(key)));
      groups.value = nextGroups;
      status.value = 'success';
      return uniqueBookNames;
    } catch (cause: any) {
      logError_ACU('[ACU-V2] useAgentWorldbookEntries loadEntries failed', cause);
      if (isStale()) return null;
      error.value = cause?.message || '加载 Agent 世界书条目失败';
      status.value = 'error';
      return [];
    }
  }

  function syncSelection(): void {
    groups.value = groups.value.map(group => ({
      ...group,
      entries: group.entries.map(entry => ({ ...entry, skillifySelected: selected.value.has(selectionKey_ACU(entry.bookName, entry.uid)) })),
    }));
  }

  function toggleSkillifyEntry(bookName: string, uid: number, checked: boolean): void {
    const key = selectionKey_ACU(bookName, uid);
    const next = new Map(selected.value);
    const entry = groups.value.find(group => group.bookName === bookName)?.entries.find(item => item.uid === uid);
    if (checked && entry?.skillifySelectable) {
      next.set(key, { bookName, uid });
    } else {
      next.delete(key);
    }
    selected.value = next;
    syncSelection();
  }

  function selectAllForSkillify(scope?: WorldbookEntryScope_ACU): void {
    // 有筛选范围时只追加范围内条目，范围外的已选保持不变
    const inScope = createWorldbookEntryScopePredicate_ACU(scope);
    const next = scope ? new Map(selected.value) : new Map<string, AgentWorldbookSkillifySelectedEntry>();
    for (const group of groups.value) {
      for (const entry of group.entries) {
        if (!entry.skillifySelectable || !inScope(entry.bookName, entry.uid)) continue;
        next.set(selectionKey_ACU(entry.bookName, entry.uid), { bookName: entry.bookName, uid: entry.uid });
      }
    }
    selected.value = next;
    syncSelection();
  }

  function deselectAllForSkillify(scope?: WorldbookEntryScope_ACU): void {
    if (!scope) {
      selected.value = new Map();
    } else {
      const inScope = createWorldbookEntryScopePredicate_ACU(scope);
      selected.value = new Map([...selected.value].filter(([, item]) => !inScope(item.bookName, item.uid)));
    }
    syncSelection();
  }

  function getSelectedSkillifyEntries(): AgentWorldbookSkillifySelectedEntry[] {
    return Array.from(selected.value.values());
  }

  function updateEntrySkillMetaLocal(bookName: string, uid: number, comment: string): void {
    const skillMeta = parseWorldbookSkillMetaFromComment_ACU(comment);
    groups.value = groups.value.map(group => {
      if (group.bookName !== bookName) return group;
      return {
        ...group,
        entries: group.entries.map(entry => {
          if (entry.uid !== uid) return entry;
          return {
            ...entry,
            comment,
            label: buildWorldbookEntryDisplayLabel_ACU(comment, uid),
            skillMeta,
            hasSkill: !!skillMeta,
          };
        }),
      };
    });
  }

  async function notifySkillMetaChanged(): Promise<void> {
    if (!options.onSkillMetaChanged) return;
    try {
      await options.onSkillMetaChanged();
    } catch (cause) {
      logError_ACU('[ACU-V2] sync Agent worldbook takeover after Skill meta change failed', cause);
    }
  }

  /** 与 agent-worldbook-skill-meta 的 noop 返回语义对齐：内容未变化/本就没有元数据不算失败。 */
  const SKILL_META_NOOP_REASONS = new Set(['世界书 Skill 元数据未变化', '世界书条目没有 Skill 元数据']);

  function throwIfSkillMetaWriteFailed(result: { updated: boolean; reason?: string }): void {
    if (!result.updated && result.reason && !SKILL_META_NOOP_REASONS.has(result.reason)) {
      throw new Error(result.reason);
    }
  }

  async function saveEntrySkillMeta(
    bookName: string,
    uid: number,
    draft: Partial<WorldbookSkillMeta_ACU>,
    updatedBy: WorldbookSkillMetaUpdatedBy_ACU = 'manual',
  ): Promise<void> {
    const result = await saveWorldbookEntrySkillMeta_ACU(bookName, uid, draft, updatedBy);
    throwIfSkillMetaWriteFailed(result);
    if (result.entry && typeof result.entry.comment === 'string') {
      updateEntrySkillMetaLocal(bookName, uid, result.entry.comment);
    }
    if (result.updated) await notifySkillMetaChanged();
  }

  async function deleteEntrySkillMeta(bookName: string, uid: number): Promise<void> {
    const result = await deleteWorldbookEntrySkillMeta_ACU(bookName, uid);
    throwIfSkillMetaWriteFailed(result);
    if (result.entry && typeof result.entry.comment === 'string') {
      updateEntrySkillMetaLocal(bookName, uid, result.entry.comment);
    }
    if (result.updated) {
      if (options.onSkillMetaChanged) {
        try {
          const syncResult = await options.onSkillMetaChanged();
          if (syncResult === false) throw new Error('active snapshot 对账返回失败');
        } catch (cause: any) {
          logError_ACU('[ACU-V2] Skill meta 删除后接管同步失败', cause);
          throw new Error(`Skill 元数据已删除，但 active snapshot 对账失败：${cause?.message || 'unknown'}`);
        }
      } else {
        const takeover = await takeoverWorldbookGreenlights_ACU();
        if (takeover.failed > 0) {
          throw new Error(`Skill 元数据已删除，但 active snapshot 对账失败：${takeover.reason || 'unknown'}`);
        }
      }
    }
  }

  function toggleGroupExpanded(bookName: string): void {
    groups.value = groups.value.map(group => group.bookName === bookName ? { ...group, expanded: !group.expanded } : group);
  }

  /**
   * 收集目标条目（按书分组 uid 列表）。
   * predicate 逐条判定是否命中；命中条目 uid 按 bookName 归组，供批量读改写回。
   */
  function collectTargetUidsByBook(predicate: (entry: AgentWorldbookEntryItem) => boolean): Map<string, number[]> {
    const byBook = new Map<string, number[]>();
    for (const group of groups.value) {
      for (const entry of group.entries) {
        if (!predicate(entry)) continue;
        const bookName = String(entry.bookName || '').trim();
        if (!bookName) continue;
        const list = byBook.get(bookName) ?? [];
        list.push(entry.uid);
        byBook.set(bookName, list);
      }
    }
    return byBook;
  }

  /** 世界书编辑①：把「skill 化且当前关闭（enabled=false，initial_disabled）」的条目一键启用 */
  async function batchEnableDisabledSkillEntries(): Promise<number> {
    if (batchBusy.value) return 0;
    const byBook = collectTargetUidsByBook(entry => entry.hasSkill === true && entry.agentTakeoverState === 'initial_disabled');
    batchBusy.value = true;
    lastBatchFailedBooks.value = [];
    let changed = 0;
    try {
      for (const [bookName, uids] of byBook) {
        const uidSet = new Set(uids.map(uid => String(uid)));
        try {
          const all = await getLorebookEntries_ACU(bookName);
          // 只写回改动条目的改动字段（宿主按 uid 合并）；整本写回会用读时快照覆盖并发修改。
          const patches = (Array.isArray(all) ? all : [])
            .filter(entry => uidSet.has(String(entry.uid)) && entry.enabled === false)
            .map(entry => ({ uid: entry.uid, enabled: true }));
          if (patches.length === 0) continue;
          await setLorebookEntries_ACU(bookName, patches);
          changed += patches.length;
        } catch (cause: any) {
          logError_ACU(`[ACU-V2] 启用 skill 世界书失败（${bookName}）`, cause);
          lastBatchFailedBooks.value = [...lastBatchFailedBooks.value, bookName];
        }
      }
    } finally {
      batchBusy.value = false;
    }
    if (changed > 0) {
      try { await loadEntries(); } catch {}
      try { await notifySkillMetaChanged(); } catch {}
    }
    return changed;
  }

  /** 世界书编辑②：把「skill 化且当前为蓝灯（type=constant，恒常注入）」的条目转为绿灯（去掉 constant，改由 agent 放行） */
  async function batchConvertBlueToGreenEntries(): Promise<number> {
    if (batchBusy.value) return 0;
    const byBook = collectTargetUidsByBook(entry => entry.hasSkill === true && entry.isConstant === true);
    batchBusy.value = true;
    lastBatchFailedBooks.value = [];
    let changed = 0;
    try {
      for (const [bookName, uids] of byBook) {
        const uidSet = new Set(uids.map(uid => String(uid)));
        try {
          const all = await getLorebookEntries_ACU(bookName);
          const patches = (Array.isArray(all) ? all : [])
            .filter(entry => uidSet.has(String(entry.uid)) && String(entry.type || '').trim().toLowerCase() === 'constant')
            .map(entry => ({ uid: entry.uid, type: '' }));
          if (patches.length === 0) continue;
          await setLorebookEntries_ACU(bookName, patches);
          changed += patches.length;
        } catch (cause: any) {
          logError_ACU(`[ACU-V2] 蓝灯转绿灯失败（${bookName}）`, cause);
          lastBatchFailedBooks.value = [...lastBatchFailedBooks.value, bookName];
        }
      }
    } finally {
      batchBusy.value = false;
    }
    if (changed > 0) {
      try { await loadEntries(); } catch {}
      try { await notifySkillMetaChanged(); } catch {}
    }
    return changed;
  }

  /** 世界书编辑③二合一：skill 化蓝灯变绿灯，然后绿灯全开启（两步合并为一次遍历） */
  async function batchCombinedBlueToGreenAndEnable(): Promise<{ converted: number; enabled: number }> {
    if (batchBusy.value) return { converted: 0, enabled: 0 };
    const blueByBook = collectTargetUidsByBook(entry => entry.hasSkill === true && entry.isConstant === true);
    const disabledByBook = collectTargetUidsByBook(entry => entry.hasSkill === true && entry.agentTakeoverState === 'initial_disabled');
    batchBusy.value = true;
    lastBatchFailedBooks.value = [];
    const allBooks = new Set<string>([...blueByBook.keys(), ...disabledByBook.keys()]);
    let converted = 0;
    let enabled = 0;
    try {
      for (const bookName of allBooks) {
        const blueSet = new Set((blueByBook.get(bookName) || []).map(uid => String(uid)));
        const disabledSet = new Set((disabledByBook.get(bookName) || []).map(uid => String(uid)));
        try {
          const all = await getLorebookEntries_ACU(bookName);
          let convertedInBook = 0;
          let enabledInBook = 0;
          const patches: Array<{ uid: any; type?: string; enabled?: boolean }> = [];
          for (const entry of Array.isArray(all) ? all : []) {
            const uidStr = String(entry.uid);
            const patch: { uid: any; type?: string; enabled?: boolean } = { uid: entry.uid };
            if (blueSet.has(uidStr) && String(entry.type || '').trim().toLowerCase() === 'constant') {
              patch.type = '';
              convertedInBook++;
            }
            if (disabledSet.has(uidStr) && (entry as any).enabled === false) {
              patch.enabled = true;
              enabledInBook++;
            }
            if (Object.keys(patch).length > 1) patches.push(patch);
          }
          if (patches.length > 0) {
            await setLorebookEntries_ACU(bookName, patches);
            converted += convertedInBook;
            enabled += enabledInBook;
          }
        } catch (cause: any) {
          logError_ACU(`[ACU-V2] 二合一失败（${bookName}）`, cause);
          lastBatchFailedBooks.value = [...lastBatchFailedBooks.value, bookName];
        }
      }
      if (converted > 0 || enabled > 0) {
        try { await loadEntries(); } catch {}
        try { await notifySkillMetaChanged(); } catch {}
      }
    } finally {
      batchBusy.value = false;
    }
    return { converted, enabled };
  }

  return {
    groups,
    status,
    error,
    batchBusy,
    lastBatchFailedBooks,
    loadEntries,
    toggleSkillifyEntry,
    selectAllForSkillify,
    deselectAllForSkillify,
    getSelectedSkillifyEntries,
    saveEntrySkillMeta,
    deleteEntrySkillMeta,
    toggleGroupExpanded,
    batchEnableDisabledSkillEntries,
    batchConvertBlueToGreenEntries,
    batchCombinedBlueToGreenAndEnable,
  };
}
