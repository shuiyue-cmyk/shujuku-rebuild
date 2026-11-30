import { ref, shallowRef } from 'vue';
import { getLorebookEntriesByNames_ACU } from '../../service/worldbook/pipeline';
import { getCurrentWorldbookConfig_ACU } from '../../service/settings/settings-readers';
import { saveSettings_ACU } from '../../service/settings/settings-service';
import { refreshPlotAgentWorldbookSnapshotFromWorldbooks_ACU } from '../../service/agent/agent-worldbook-takeover';
import {
  parseWorldbookSkillMetaFromComment_ACU,
} from '../../service/agent/agent-worldbook-skill-meta';
import { logError_ACU } from '../../shared/utils';
import { buildWorldbookEntryDisplayLabel_ACU } from '../../shared/agent-worldbook-comment';
import {
  buildWorldbookEntryDisplayView_ACU,
  buildWorldbookSnapshotEntryIndexByBook_ACU,
  getWorldbookSnapshotEntryForDisplay_ACU,
  isWorldbookEntryBlockedByDefault_ACU,
  isWorldbookEntryVisibleForPageUI_ACU,
  resolveWorldbookEntryTakeoverState_ACU,
  WORLDBOOK_BLOCKED_ENTRY_LABEL_SUFFIX_ACU,
  type
  WorldbookEntryDisplayGroup_ACU,
  WorldbookEntryDisplayItem_ACU,
} from './worldbook-entry-display';
import { createWorldbookEntryScopePredicate_ACU, type WorldbookEntryScope_ACU } from './worldbook-entry-scope';

export type FormFillWorldbookEntryItem = WorldbookEntryDisplayItem_ACU;

export type FormFillWorldbookEntryGroup = WorldbookEntryDisplayGroup_ACU;

export type FormFillEntryLoadStatus = 'idle' | 'loading' | 'success' | 'error';

export type WorldbookEntriesConfigReader = () => Record<string, any>;

function ensureEnabledEntries(getConfig: WorldbookEntriesConfigReader): Record<string, number[]> {
  const cfg = getConfig() as any;
  if (!cfg.enabledEntries || typeof cfg.enabledEntries !== 'object') {
    cfg.enabledEntries = {};
  }
  return cfg.enabledEntries;
}

export function useFormFillWorldbookEntries(getConfig: WorldbookEntriesConfigReader = getCurrentWorldbookConfig_ACU) {
  const groups = shallowRef<FormFillWorldbookEntryGroup[]>([]);
  const status = ref<FormFillEntryLoadStatus>('idle');
  const error = ref('');

  let loadSeq = 0;

  async function loadEntries(bookNames: string[]): Promise<void> {
    const seq = ++loadSeq;
    const unique = [...new Set(bookNames.filter(Boolean))];
    if (unique.length === 0) {
      groups.value = [];
      status.value = 'success';
      return;
    }

    status.value = 'loading';
    error.value = '';

    try {
      const enabledEntries = ensureEnabledEntries(getConfig);
      const snapshot = await refreshPlotAgentWorldbookSnapshotFromWorldbooks_ACU();
      const failedBooks = new Set<string>();
      const entriesMap = await getLorebookEntriesByNames_ACU(unique, { failedBooks }) as Record<string, any[]>;
      if (seq !== loadSeq) return;
      const snapshotEntryIndexByBook = buildWorldbookSnapshotEntryIndexByBook_ACU(snapshot);
      let settingsChanged = false;
      const result: FormFillWorldbookEntryGroup[] = [];

      for (const bookName of unique) {
        const bookEntries = Array.isArray(entriesMap[bookName]) ? entriesMap[bookName] : [];
        const visibleBookEntries = bookEntries.filter((entry: any) => isWorldbookEntryVisibleForPageUI_ACU(bookName, entry, snapshotEntryIndexByBook));
        const visibleUidSet = new Set(visibleBookEntries.map((entry: any) => String(entry?.uid)));

        const readUnreliable = failedBooks.has(bookName) || bookEntries.length === 0;
        if (readUnreliable) {
        } else if (typeof enabledEntries[bookName] === 'undefined') {
          enabledEntries[bookName] = [];
          settingsChanged = true;
        } else if (Array.isArray(enabledEntries[bookName])) {
          const cleanedEnabledEntries = enabledEntries[bookName]
            .filter((uid: any) => visibleUidSet.has(String(uid)));
          if (cleanedEnabledEntries.length !== enabledEntries[bookName].length) {
            enabledEntries[bookName] = cleanedEnabledEntries;
            settingsChanged = true;
          }
        }

        const enabledList: number[] = Array.isArray(enabledEntries[bookName])
          ? enabledEntries[bookName]
          : [];
        const cfgSource = (getConfig() as any)?.source;

        const visible: FormFillWorldbookEntryItem[] = visibleBookEntries.map((entry: any) => {
          const comment = String(entry?.comment || entry?.name || '');
          const skillMeta = parseWorldbookSkillMetaFromComment_ACU(comment);
          const snapshotEntry = getWorldbookSnapshotEntryForDisplay_ACU(snapshotEntryIndexByBook, bookName, entry);
          const displayView = buildWorldbookEntryDisplayView_ACU(entry, snapshotEntry);
          const agentState = resolveWorldbookEntryTakeoverState_ACU(entry, !!skillMeta, snapshotEntry);
          const blockedByDefault = isWorldbookEntryBlockedByDefault_ACU(entry);
          const isDefaultActive = cfgSource === 'active'
            && !blockedByDefault
            && !displayView.disabled
            && (
              (displayView.isConstant && !skillMeta)
              || agentState === 'final_greenlight'
            );
          const checked = isDefaultActive ? true : enabledList.includes(entry.uid);
          const disabled = displayView.disabled || isDefaultActive;
          return {
            uid: entry.uid,
            bookName,
            label: `${buildWorldbookEntryDisplayLabel_ACU(comment, entry.uid)}${blockedByDefault ? WORLDBOOK_BLOCKED_ENTRY_LABEL_SUFFIX_ACU : ''}`,
            comment,
            skillMeta,
            hasSkill: !!skillMeta,
            agentTakeoverState: agentState,
            checked,
            skillifySelected: false,
            skillifySelectable: false,
            isConstant: displayView.isConstant,
            disabled,
            blockedByDefault,
            // @ts-ignore
            _isDefaultActive: isDefaultActive,
          } as any;
        });

        if (visible.length > 0) {
          result.push({ bookName, entries: visible, expanded: false });
        }
      }

      if (settingsChanged) saveSettings_ACU();
      groups.value = result;
      status.value = 'success';
    } catch (e: any) {
      if (seq !== loadSeq) return;
      logError_ACU('[ACU-V2] useFormFillWorldbookEntries loadEntries failed', e);
      error.value = e?.message ?? '加载条目失败';
      status.value = 'error';
    }
  }

  function toggleEntry(bookName: string, uid: number, checked: boolean): void {
    const targetGroup = groups.value.find(g => g.bookName === bookName);
    const targetEntry: any = targetGroup?.entries.find((e: any) => e.uid === uid);
    if ((targetEntry as any)?._isDefaultActive) return;
    const enabledEntries = ensureEnabledEntries(getConfig);
    if (!Array.isArray(enabledEntries[bookName])) {
      enabledEntries[bookName] = [];
    }
    const list: number[] = enabledEntries[bookName];
    const idx = list.indexOf(uid);
    if (checked && idx === -1) list.push(uid);
    else if (!checked && idx !== -1) list.splice(idx, 1);
    saveSettings_ACU();

    groups.value = groups.value.map(g => {
      if (g.bookName !== bookName) return g;
      return {
        ...g,
        entries: g.entries.map(e =>
          e.uid === uid ? { ...e, checked } : e,
        ),
      };
    });
  }

  function applyBulkSelection(scope: WorldbookEntryScope_ACU, nextChecked: (e: any) => boolean): void {
    const inScope = createWorldbookEntryScopePredicate_ACU(scope);
    const touchedBooks = new Set<string>();
    groups.value = groups.value.map(g => ({
      ...g,
      entries: g.entries.map((e: any) => {
        if (!inScope(g.bookName, e.uid)) return e;
        touchedBooks.add(g.bookName);
        return { ...e, checked: nextChecked(e) };
      }),
    }));
    const enabledEntries = ensureEnabledEntries(getConfig);
    for (const group of groups.value) {
      if (!touchedBooks.has(group.bookName)) continue;
      enabledEntries[group.bookName] = group.entries
        .filter((e: any) => e.checked && !e.disabled && !e._isDefaultActive)
        .map(e => e.uid);
    }
    saveSettings_ACU();
  }

  function selectAll(scope?: WorldbookEntryScope_ACU): void {
    applyBulkSelection(scope, (e: any) => {
      if (e._isDefaultActive) return true;
      if (e.disabled) return false;
      if (e.blockedByDefault) return !!e.checked;
      return true;
    });
  }

  function deselectAll(scope?: WorldbookEntryScope_ACU): void {
    applyBulkSelection(scope, (e: any) => !!e._isDefaultActive);
  }

  function toggleGroupExpanded(bookName: string): void {
    groups.value = groups.value.map(g => {
      if (g.bookName !== bookName) return g;
      return { ...g, expanded: !g.expanded };
    });
  }

  return {
    groups,
    status,
    error,
    loadEntries,
    toggleEntry,
    selectAll,
    deselectAll,
    toggleGroupExpanded,
  };
}
