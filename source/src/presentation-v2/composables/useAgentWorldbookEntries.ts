/**
 * useAgentWorldbookEntries — Agent 世界书条目列表与批量操作
 *
 * Backed by `src/` (`services.host`, `services.worldbook`, `comment-meta`).
 * Zero legacy imports. Safe when `getUiBridge() === null`.
 */
import { ref, shallowRef } from 'vue';
import type { WorldbookEntryRecord } from '../../core/contracts';
import type { AgentSkillMeta } from '../../domain/m4-contracts';
import { isDatabaseGeneratedEntry, parseTakeoverMeta } from '../../domain/worldbook/comment-meta';
import {
  getUiBridge,
  getUiLogger,
  readSectionFromSettings,
} from '../../ui-bridge/runtime-context';
import {
  buildWorldbookSnapshotEntryIndexByBook_ACU,
  getDisplayLabel,
  getWorldbookSnapshotEntryForDisplay_ACU,
  isWorldbookEntryConstant,
  loadWorldbookEntriesByNames,
  parseUiSkillMetaFromComment,
  readAgentSnapshotFromSettings,
  resolveWorldbookEntryTakeoverState_ACU,
  toNumericWorldbookUid,
  type WorldbookEntryDisplayGroup_ACU,
  type WorldbookEntryDisplayItem_ACU,
  type WorldbookEntryTakeoverState_ACU,
  type WorldbookSkillifySelectedEntry_ACU,
  type WorldbookSkillMeta_ACU,
} from './worldbook-entry-display';
import { createWorldbookEntryScopePredicate_ACU, type WorldbookEntryScope_ACU } from './worldbook-entry-scope';

export type AgentWorldbookEntryTakeoverState = WorldbookEntryTakeoverState_ACU;
export type AgentWorldbookEntryLoadStatus = 'idle' | 'loading' | 'success' | 'error';

export type AgentWorldbookEntryItem = WorldbookEntryDisplayItem_ACU;
export type AgentWorldbookEntryGroup = WorldbookEntryDisplayGroup_ACU;
export type AgentWorldbookSkillifySelectedEntry = WorldbookSkillifySelectedEntry_ACU;

const AGENT_CONTROL_SECTION_KEY = 'agentWorldbookControl';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function selectionKey_ACU(bookName: string, uid: number): string {
  return `${bookName}\u0000${String(uid)}`;
}

function isSkillifyCandidate(entry: WorldbookEntryRecord): boolean {
  if (isDatabaseGeneratedEntry(entry)) return false;
  const content = String(entry.content ?? '').trim();
  return content.length > 0;
}

function isAgentWorldbookEntryVisible_ACU(
  entry: WorldbookEntryRecord,
  skillMeta: WorldbookSkillMeta_ACU | null,
  snapshotEntry: unknown,
): boolean {
  return isSkillifyCandidate(entry)
    || skillMeta !== null
    || !!snapshotEntry
    || parseTakeoverMeta(entry.comment).meta !== null;
}

async function resolveAgentScopeBookNames(): Promise<string[]> {
  const bridge = getUiBridge();
  if (!bridge) return [];
  const host = bridge.runtime.services.host;
  if (!host.isWorldbookAvailable()) return [];

  const control = readSectionFromSettings<unknown>(AGENT_CONTROL_SECTION_KEY, null);
  const scope = isPlainRecord(control) && isPlainRecord(control.worldbookScope)
    ? control.worldbookScope
    : null;
  if (scope && scope.source === 'manual' && Array.isArray(scope.manualSelection)) {
    return [...new Set(scope.manualSelection.map(name => String(name ?? '').trim()).filter(Boolean))];
  }

  const binding = await host.getCharacterWorldbookBinding();
  const names: string[] = [];
  if (binding.primary) names.push(binding.primary.trim());
  for (const extra of binding.additional) {
    const trimmed = extra.trim();
    if (trimmed && !names.includes(trimmed)) names.push(trimmed);
  }
  return names.filter(Boolean);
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

  async function loadEntries(): Promise<string[] | null> {
    const generation = ++loadGeneration;
    const isStale = () => generation !== loadGeneration;
    status.value = 'loading';
    error.value = '';
    try {
      const bookNames = await resolveAgentScopeBookNames();
      if (isStale()) return null;
      const uniqueBookNames = [...new Set(bookNames.map(name => String(name || '').trim()).filter(Boolean))];
      if (uniqueBookNames.length === 0) {
        groups.value = [];
        selected.value = new Map();
        status.value = 'success';
        return [];
      }
      const snapshot = readAgentSnapshotFromSettings();
      const snapshotEntryIndexByBook = buildWorldbookSnapshotEntryIndexByBook_ACU(snapshot);
      const entriesByBook = await loadWorldbookEntriesByNames(uniqueBookNames);
      if (isStale()) return null;

      const nextGroups: AgentWorldbookEntryGroup[] = [];
      const visibleSelections = new Set<string>();
      const previousExpandedByBook = new Map(groups.value.map(group => [group.bookName, group.expanded]));

      for (const bookName of uniqueBookNames) {
        const entries = Array.isArray(entriesByBook[bookName]) ? entriesByBook[bookName] : [];
        const items = entries.flatMap((entry): AgentWorldbookEntryItem[] => {
          const comment = String(entry.comment ?? '');
          const skillMeta = parseUiSkillMetaFromComment(comment);
          const snapshotEntry = getWorldbookSnapshotEntryForDisplay_ACU(snapshotEntryIndexByBook, bookName, entry);
          if (!isAgentWorldbookEntryVisible_ACU(entry, skillMeta, snapshotEntry)) {
            return [];
          }
          const uid = toNumericWorldbookUid(entry.uid);
          const key = selectionKey_ACU(bookName, uid);
          visibleSelections.add(key);
          const isConstant = isWorldbookEntryConstant(entry);
          return [{
            uid,
            bookName,
            label: getDisplayLabel(comment, entry.uid),
            comment,
            skillMeta,
            hasSkill: !!skillMeta,
            agentTakeoverState: resolveWorldbookEntryTakeoverState_ACU(entry, !!skillMeta, snapshotEntry),
            checked: false,
            skillifySelected: selected.value.has(key),
            skillifySelectable: isSkillifyCandidate(entry),
            isConstant,
            disabled: false,
          }];
        });
        if (items.length > 0) {
          nextGroups.push({
            bookName,
            entries: items,
            expanded: previousExpandedByBook.get(bookName) ?? false,
          });
        }
      }

      selected.value = new Map([...selected.value].filter(([key]) => visibleSelections.has(key)));
      groups.value = nextGroups;
      status.value = 'success';
      return uniqueBookNames;
    } catch (cause: unknown) {
      getUiLogger().error('[ACU-V2] useAgentWorldbookEntries loadEntries failed', cause);
      if (isStale()) return null;
      error.value = cause instanceof Error ? cause.message : '加载 Agent 世界书条目失败';
      status.value = 'error';
      return [];
    }
  }

  function syncSelection(): void {
    groups.value = groups.value.map(group => ({
      ...group,
      entries: group.entries.map(entry => ({
        ...entry,
        skillifySelected: selected.value.has(selectionKey_ACU(entry.bookName, entry.uid)),
      })),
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
    const skillMeta = parseUiSkillMetaFromComment(comment);
    groups.value = groups.value.map(group => {
      if (group.bookName !== bookName) return group;
      return {
        ...group,
        entries: group.entries.map(entry => {
          if (entry.uid !== uid) return entry;
          return {
            ...entry,
            comment,
            label: getDisplayLabel(comment, uid),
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
      getUiLogger().error('[ACU-V2] sync Agent worldbook takeover after Skill meta change failed', cause);
    }
  }

  async function saveEntrySkillMeta(
    bookName: string,
    uid: number,
    draft: Partial<WorldbookSkillMeta_ACU>,
    updatedBy: 'manual' | 'ai' | 'import' = 'manual',
  ): Promise<void> {
    const bridge = getUiBridge();
    if (!bridge) {
      throw new Error('运行时未绑定，无法保存 Skill 元数据');
    }
    const existingEntry = groups.value.find(g => g.bookName === bookName)?.entries.find(e => e.uid === uid);
    const summary = String(draft.description ?? draft.summary ?? existingEntry?.skillMeta?.description ?? '').trim();
    const triggerText = String(draft.triggerWhen ?? existingEntry?.skillMeta?.triggerWhen ?? '').trim();
    const triggers = Array.isArray(draft.triggers)
      ? draft.triggers.map(t => String(t ?? '').trim()).filter(Boolean)
      : (triggerText ? triggerText.split(/[、,，;；]+/).map(s => s.trim()).filter(Boolean) : []);
    const skillName = String(draft.skillName ?? existingEntry?.label ?? `条目 ${uid}`).trim();

    const meta: AgentSkillMeta = {
      version: 1,
      skillName,
      summary,
      triggers,
      updatedAt: Date.now(),
      updatedBy,
    };

    const ok = await bridge.runtime.services.worldbook.saveSkillMeta(bookName, uid, meta);
    if (!ok) {
      throw new Error('保存世界书 Skill 元数据失败');
    }

    try {
      const updatedEntries = await bridge.runtime.services.host.getWorldbookEntries(bookName);
      const matched = updatedEntries.find(e => String(e.uid) === String(uid));
      if (matched) {
        updateEntrySkillMetaLocal(bookName, uid, matched.comment);
      }
    } catch {
      // Refresh skipped gracefully
    }
    await notifySkillMetaChanged();
  }

  async function deleteEntrySkillMeta(bookName: string, uid: number): Promise<void> {
    const bridge = getUiBridge();
    if (!bridge) {
      throw new Error('运行时未绑定，无法删除 Skill 元数据');
    }
    const ok = await bridge.runtime.services.worldbook.deleteSkillMeta(bookName, uid);
    if (!ok) {
      throw new Error('删除世界书 Skill 元数据失败');
    }
    try {
      const updatedEntries = await bridge.runtime.services.host.getWorldbookEntries(bookName);
      const matched = updatedEntries.find(e => String(e.uid) === String(uid));
      if (matched) {
        updateEntrySkillMetaLocal(bookName, uid, matched.comment);
      }
    } catch {
      // Refresh skipped gracefully
    }
    if (options.onSkillMetaChanged) {
      try {
        const syncResult = await options.onSkillMetaChanged();
        if (syncResult === false) throw new Error('active snapshot 对账返回失败');
      } catch (cause: unknown) {
        const msg = cause instanceof Error ? cause.message : 'unknown';
        getUiLogger().error('[ACU-V2] Skill meta 删除后接管同步失败', cause);
        throw new Error(`Skill 元数据已删除，但 active snapshot 对账失败：${msg}`);
      }
    } else if (bridge.runtime.services.worldbook.getAgentControlMode() === 'agent') {
      const takeover = await bridge.runtime.services.worldbook.setAgentControlMode('agent', {
        runTakeover: true,
      });
      if (takeover.failed > 0) {
        throw new Error(`Skill 元数据已删除，但 active snapshot 对账失败：${takeover.errors.join('；') || 'unknown'}`);
      }
    }
  }

  function toggleGroupExpanded(bookName: string): void {
    groups.value = groups.value.map(group =>
      group.bookName === bookName ? { ...group, expanded: !group.expanded } : group,
    );
  }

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
    const bridge = getUiBridge();
    if (batchBusy.value || !bridge) return 0;
    const host = bridge.runtime.services.host;
    const byBook = collectTargetUidsByBook(entry => entry.hasSkill === true && entry.agentTakeoverState === 'initial_disabled');
    batchBusy.value = true;
    lastBatchFailedBooks.value = [];
    let changed = 0;
    try {
      for (const [bookName, uids] of byBook) {
        const uidSet = new Set(uids.map(uid => String(uid)));
        try {
          const all = await host.getWorldbookEntries(bookName);
          const nextEntries: WorldbookEntryRecord[] = [];
          let updatedInBook = 0;
          for (const entry of Array.isArray(all) ? all : []) {
            if (uidSet.has(String(entry.uid)) && entry.enabled === false) {
              nextEntries.push({ ...entry, enabled: true });
              updatedInBook += 1;
            } else {
              nextEntries.push(entry);
            }
          }
          if (updatedInBook === 0) continue;
          const ok = await host.setWorldbookEntries(bookName, nextEntries);
          if (!ok) throw new Error('写入世界书条目失败');
          changed += updatedInBook;
        } catch (cause: unknown) {
          getUiLogger().error(`[ACU-V2] 启用 skill 世界书失败（${bookName}）`, cause);
          lastBatchFailedBooks.value = [...lastBatchFailedBooks.value, bookName];
        }
      }
    } finally {
      batchBusy.value = false;
    }
    if (changed > 0) {
      try { await loadEntries(); } catch { /* ignore */ }
      try { await notifySkillMetaChanged(); } catch { /* ignore */ }
    }
    return changed;
  }

  /** 世界书编辑②：把「skill 化且当前为蓝灯（constant）」的条目转为绿灯 */
  async function batchConvertBlueToGreenEntries(): Promise<number> {
    const bridge = getUiBridge();
    if (batchBusy.value || !bridge) return 0;
    const host = bridge.runtime.services.host;
    const byBook = collectTargetUidsByBook(entry => entry.hasSkill === true && entry.isConstant === true);
    batchBusy.value = true;
    lastBatchFailedBooks.value = [];
    let changed = 0;
    try {
      for (const [bookName, uids] of byBook) {
        const uidSet = new Set(uids.map(uid => String(uid)));
        try {
          const all = await host.getWorldbookEntries(bookName);
          const nextEntries: WorldbookEntryRecord[] = [];
          let updatedInBook = 0;
          for (const entry of Array.isArray(all) ? all : []) {
            if (uidSet.has(String(entry.uid)) && isWorldbookEntryConstant(entry)) {
              const raw = entry.raw ? { ...entry.raw, type: '' } : undefined;
              nextEntries.push({ ...entry, constant: false, ...(raw ? { raw } : {}) });
              updatedInBook += 1;
            } else {
              nextEntries.push(entry);
            }
          }
          if (updatedInBook === 0) continue;
          const ok = await host.setWorldbookEntries(bookName, nextEntries);
          if (!ok) throw new Error('写入世界书条目失败');
          changed += updatedInBook;
        } catch (cause: unknown) {
          getUiLogger().error(`[ACU-V2] 蓝灯转绿灯失败（${bookName}）`, cause);
          lastBatchFailedBooks.value = [...lastBatchFailedBooks.value, bookName];
        }
      }
    } finally {
      batchBusy.value = false;
    }
    if (changed > 0) {
      try { await loadEntries(); } catch { /* ignore */ }
      try { await notifySkillMetaChanged(); } catch { /* ignore */ }
    }
    return changed;
  }

  /** 世界书编辑③二合一：skill 化蓝灯变绿灯，然后绿灯全开启 */
  async function batchCombinedBlueToGreenAndEnable(): Promise<{ converted: number; enabled: number }> {
    const bridge = getUiBridge();
    if (batchBusy.value || !bridge) return { converted: 0, enabled: 0 };
    const host = bridge.runtime.services.host;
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
          const all = await host.getWorldbookEntries(bookName);
          let convertedInBook = 0;
          let enabledInBook = 0;
          const nextEntries: WorldbookEntryRecord[] = [];
          for (const entry of Array.isArray(all) ? all : []) {
            const uidStr = String(entry.uid);
            let nextEntry: WorldbookEntryRecord = entry;
            let touched = false;
            if (blueSet.has(uidStr) && isWorldbookEntryConstant(entry)) {
              const raw = nextEntry.raw ? { ...nextEntry.raw, type: '' } : undefined;
              nextEntry = { ...nextEntry, constant: false, ...(raw ? { raw } : {}) };
              convertedInBook += 1;
              touched = true;
            }
            if (disabledSet.has(uidStr) && entry.enabled === false) {
              nextEntry = { ...nextEntry, enabled: true };
              enabledInBook += 1;
              touched = true;
            }
            nextEntries.push(touched ? nextEntry : entry);
          }
          if (convertedInBook > 0 || enabledInBook > 0) {
            const ok = await host.setWorldbookEntries(bookName, nextEntries);
            if (!ok) throw new Error('写入世界书条目失败');
            converted += convertedInBook;
            enabled += enabledInBook;
          }
        } catch (cause: unknown) {
          getUiLogger().error(`[ACU-V2] 二合一失败（${bookName}）`, cause);
          lastBatchFailedBooks.value = [...lastBatchFailedBooks.value, bookName];
        }
      }
      if (converted > 0 || enabled > 0) {
        try { await loadEntries(); } catch { /* ignore */ }
        try { await notifySkillMetaChanged(); } catch { /* ignore */ }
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
