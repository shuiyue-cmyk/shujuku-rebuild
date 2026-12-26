/**
 * usePlotWorldbookEntries — 剧情推进世界书条目级启用/禁用
 *
 * Backed by `src/` (`services.host`, `services.settings`, `comment-meta`).
 * Zero legacy imports.
 */
import { ref, shallowRef } from 'vue';
import {
  getUiLogger,
  readSectionFromSettings,
  writeSectionToSettings,
} from '../../ui-bridge/runtime-context';
import {
  buildWorldbookEntryDisplayView_ACU,
  buildWorldbookSnapshotEntryIndexByBook_ACU,
  getDisplayLabel,
  getWorldbookSnapshotEntryForDisplay_ACU,
  isWorldbookEntryBlockedByDefault_ACU,
  isWorldbookEntryVisibleForPageUI_ACU,
  loadWorldbookEntriesByNames,
  readAgentSnapshotFromSettings,
  resolveUiSkillMetaForEntry,
  resolveWorldbookEntryTakeoverState_ACU,
  toNumericWorldbookUid,
  WORLDBOOK_BLOCKED_ENTRY_LABEL_SUFFIX_ACU,
  type WorldbookEntryDisplayGroup_ACU,
  type WorldbookEntryDisplayItem_ACU,
  type WorldbookEntryTakeoverState_ACU,
} from './worldbook-entry-display';
import { createWorldbookEntryScopePredicate_ACU, type WorldbookEntryScope_ACU } from './worldbook-entry-scope';

export type WorldbookEntryAgentTakeoverState = WorldbookEntryTakeoverState_ACU;
export type WorldbookEntryItem = WorldbookEntryDisplayItem_ACU;
export type WorldbookEntryGroup = WorldbookEntryDisplayGroup_ACU;

export type EntryLoadStatus = 'idle' | 'loading' | 'success' | 'error';

const PLOT_SETTINGS_SECTION_KEY = 'plotSettings';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readPlotEnabledEntries(): Record<string, number[]> {
  const plot = readSectionFromSettings<unknown>(PLOT_SETTINGS_SECTION_KEY, null);
  const cfg = isPlainRecord(plot) && isPlainRecord(plot.plotWorldbookConfig)
    ? plot.plotWorldbookConfig
    : null;
  const raw = cfg && isPlainRecord(cfg.enabledEntries) ? cfg.enabledEntries : {};
  const out: Record<string, number[]> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (Array.isArray(v)) {
      out[k] = v.map(uid => toNumericWorldbookUid(uid as number | string));
    }
  }
  return out;
}

function persistPlotEnabledEntries(updates: Record<string, number[]>): void {
  void writeSectionToSettings<Record<string, unknown>>(
    PLOT_SETTINGS_SECTION_KEY,
    (currentPlot) => {
      const plot = isPlainRecord(currentPlot) ? { ...currentPlot } : {};
      const cfg = isPlainRecord(plot.plotWorldbookConfig) ? { ...plot.plotWorldbookConfig } : {
        source: 'character',
        manualSelection: [] as string[],
        enabledEntries: {} as Record<string, unknown>,
      };
      const enabledEntries = isPlainRecord(cfg.enabledEntries) ? { ...cfg.enabledEntries } : {};
      for (const [bookName, uids] of Object.entries(updates)) {
        enabledEntries[bookName] = uids.slice();
      }
      cfg.enabledEntries = enabledEntries;
      plot.plotWorldbookConfig = cfg;
      return plot;
    },
    {},
  );
}

export function usePlotWorldbookEntries() {
  const groups = shallowRef<WorldbookEntryGroup[]>([]);
  const status = ref<EntryLoadStatus>('idle');
  const error = ref('');

  /** 只有最后一次加载能写结果，较慢的旧请求晚到时直接丢弃。 */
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
      const enabledEntries = readPlotEnabledEntries();
      const snapshot = readAgentSnapshotFromSettings();
      const failedBooks = new Set<string>();
      const entriesMap = await loadWorldbookEntriesByNames(unique, { failedBooks });
      if (seq !== loadSeq) return;
      const snapshotEntryIndexByBook = buildWorldbookSnapshotEntryIndexByBook_ACU(snapshot);
      const pendingUpdates: Record<string, number[]> = {};
      let settingsChanged = false;
      const result: WorldbookEntryGroup[] = [];

      for (const bookName of unique) {
        const bookEntries = Array.isArray(entriesMap[bookName]) ? entriesMap[bookName] : [];
        const visibleBookEntries = bookEntries.filter(entry =>
          isWorldbookEntryVisibleForPageUI_ACU(bookName, entry, snapshotEntryIndexByBook),
        );
        const visibleUidSet = new Set<string>();
        for (const entry of visibleBookEntries) {
          visibleUidSet.add(String(entry.uid));
          // Stored selections use the numeric UI uid; include that form too
          // so string-uid entries are not cleaned away on every load.
          visibleUidSet.add(String(toNumericWorldbookUid(entry.uid)));
        }

        // Only an actual read failure is unreliable — a legitimately empty
        // book (0 entries) must initialise/clean like any other book.
        const readUnreliable = failedBooks.has(bookName);
        if (readUnreliable) {
          // 保持原样
        } else if (typeof enabledEntries[bookName] === 'undefined') {
          const defaults = visibleBookEntries
            .filter(entry => !isWorldbookEntryBlockedByDefault_ACU(entry))
            .filter(entry => buildWorldbookEntryDisplayView_ACU(
              entry,
              getWorldbookSnapshotEntryForDisplay_ACU(snapshotEntryIndexByBook, bookName, entry),
            ).enabled)
            .map(entry => toNumericWorldbookUid(entry.uid));
          enabledEntries[bookName] = defaults;
          pendingUpdates[bookName] = defaults;
          settingsChanged = true;
        } else if (Array.isArray(enabledEntries[bookName])) {
          const cleaned = enabledEntries[bookName].filter(uid => visibleUidSet.has(String(uid)));
          if (cleaned.length !== enabledEntries[bookName].length) {
            enabledEntries[bookName] = cleaned;
            pendingUpdates[bookName] = cleaned;
            settingsChanged = true;
          }
        }

        const enabledList: number[] = Array.isArray(enabledEntries[bookName])
          ? enabledEntries[bookName]
          : [];

        const visible: WorldbookEntryItem[] = visibleBookEntries.map(entry => {
          const uid = toNumericWorldbookUid(entry.uid);
          const comment = String(entry.comment ?? '');
          // PW-34: sidecar Skill meta first, legacy comment block fallback —
          // comment-only parsing hid every new Skill badge/takeover marker.
          const skillMeta = resolveUiSkillMetaForEntry(bookName, entry);
          const snapshotEntry = getWorldbookSnapshotEntryForDisplay_ACU(snapshotEntryIndexByBook, bookName, entry);
          const displayView = buildWorldbookEntryDisplayView_ACU(entry, snapshotEntry);
          const blockedByDefault = isWorldbookEntryBlockedByDefault_ACU(entry);
          const label = getDisplayLabel(comment, entry.uid);
          return {
            uid,
            bookName,
            label: blockedByDefault ? `${label}${WORLDBOOK_BLOCKED_ENTRY_LABEL_SUFFIX_ACU}` : label,
            comment,
            skillMeta,
            hasSkill: !!skillMeta,
            agentTakeoverState: resolveWorldbookEntryTakeoverState_ACU(entry, !!skillMeta, snapshotEntry),
            checked: enabledList.includes(uid),
            skillifySelected: false,
            skillifySelectable: false,
            isConstant: displayView.isConstant,
            disabled: displayView.disabled,
            blockedByDefault,
          };
        });

        if (visible.length > 0) {
          result.push({ bookName, entries: visible, expanded: false });
        }
      }

      if (settingsChanged) {
        persistPlotEnabledEntries(pendingUpdates);
      }
      groups.value = result;
      status.value = 'success';
    } catch (e: unknown) {
      if (seq !== loadSeq) return;
      getUiLogger().error('[ACU-V2] usePlotWorldbookEntries loadEntries failed', e);
      // Clear stale groups so the previous book's entries cannot be
      // operated on while the panel shows an error.
      groups.value = [];
      error.value = e instanceof Error ? e.message : '加载条目失败';
      status.value = 'error';
    }
  }

  function reportLoadFailure(): void {
    error.value = '加载角色世界书失败';
    status.value = 'error';
  }

  function toggleEntry(bookName: string, uid: number, checked: boolean): void {
    const enabledEntries = readPlotEnabledEntries();
    const list = Array.isArray(enabledEntries[bookName]) ? enabledEntries[bookName].slice() : [];
    const idx = list.indexOf(uid);
    if (checked && idx === -1) list.push(uid);
    else if (!checked && idx !== -1) list.splice(idx, 1);
    persistPlotEnabledEntries({ [bookName]: list });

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

  function applyBulkSelection(
    scope: WorldbookEntryScope_ACU,
    nextChecked: (e: WorldbookEntryItem) => boolean,
  ): void {
    const inScope = createWorldbookEntryScopePredicate_ACU(scope);
    const touchedBooks = new Set<string>();
    groups.value = groups.value.map(g => ({
      ...g,
      entries: g.entries.map(e => {
        if (!inScope(g.bookName, e.uid)) return e;
        touchedBooks.add(g.bookName);
        return { ...e, checked: nextChecked(e) };
      }),
    }));
    const updates: Record<string, number[]> = {};
    for (const group of groups.value) {
      if (!touchedBooks.has(group.bookName)) continue;
      updates[group.bookName] = group.entries
        .filter(e => e.checked && !e.disabled)
        .map(e => e.uid);
    }
    persistPlotEnabledEntries(updates);
  }

  function selectAll(scope?: WorldbookEntryScope_ACU): void {
    applyBulkSelection(scope, e => !e.disabled && (!e.blockedByDefault || e.checked));
  }

  function deselectAll(scope?: WorldbookEntryScope_ACU): void {
    applyBulkSelection(scope, () => false);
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
    reportLoadFailure,
    toggleEntry,
    selectAll,
    deselectAll,
    toggleGroupExpanded,
  };
}
