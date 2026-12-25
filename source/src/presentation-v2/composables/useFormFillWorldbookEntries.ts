/**
 * useFormFillWorldbookEntries — 填表"附加世界书条目"启用/禁用（Component B，§4.2）
 *
 * 操作 worldbookConfig.enabledEntries（每张书 → uid[] 列表）。
 * Backed by `src/` (`services.host` + `comment-meta`).
 * Zero legacy imports.
 */
import { ref, shallowRef } from 'vue';
import {
  getUiLogger,
  readSectionFromSettings,
  writeSectionToSettings,
} from '../../ui-bridge/runtime-context';
import {
  saveDecisionRecallWorldbookConfig,
  type DecisionRecallWorldbookConfig,
} from '../../ui-bridge/v3-extra-facades';
import {
  buildWorldbookEntryDisplayView_ACU,
  buildWorldbookSnapshotEntryIndexByBook_ACU,
  getDisplayLabel,
  getWorldbookSnapshotEntryForDisplay_ACU,
  isWorldbookEntryBlockedByDefault_ACU,
  isWorldbookEntryVisibleForPageUI_ACU,
  loadWorldbookEntriesByNames,
  parseUiSkillMetaFromComment,
  readAgentSnapshotFromSettings,
  resolveWorldbookEntryTakeoverState_ACU,
  toNumericWorldbookUid,
  WORLDBOOK_BLOCKED_ENTRY_LABEL_SUFFIX_ACU,
  type WorldbookEntryDisplayGroup_ACU,
  type WorldbookEntryDisplayItem_ACU,
} from './worldbook-entry-display';
import { createWorldbookEntryScopePredicate_ACU, type WorldbookEntryScope_ACU } from './worldbook-entry-scope';

export type FormFillWorldbookEntryItem = WorldbookEntryDisplayItem_ACU & {
  _isDefaultActive?: boolean;
};

export type FormFillWorldbookEntryGroup = WorldbookEntryDisplayGroup_ACU;

export type FormFillEntryLoadStatus = 'idle' | 'loading' | 'success' | 'error';

/** 来源与条目勾选所在的配置对象（原地读写后保存设置）。 */
export type WorldbookEntriesConfigReader = () => Record<string, unknown>;

const WORLDBOOK_CONFIG_SECTION_KEY = 'worldbookConfig';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readDefaultConfig(): Record<string, unknown> {
  const raw = readSectionFromSettings<unknown>(WORLDBOOK_CONFIG_SECTION_KEY, null);
  return isPlainRecord(raw) ? { ...raw } : { source: 'character', manualSelection: [], enabledEntries: {} };
}

function ensureEnabledEntriesMap(cfg: Record<string, unknown>): Record<string, number[]> {
  if (!isPlainRecord(cfg.enabledEntries)) {
    cfg.enabledEntries = {};
  }
  return cfg.enabledEntries as Record<string, number[]>;
}

function persistEnabledEntries(
  getConfig: WorldbookEntriesConfigReader | undefined,
  bookMapUpdates: Record<string, number[]>,
): void {
  if (getConfig) {
    const cfg = getConfig();
    const map = ensureEnabledEntriesMap(cfg);
    for (const [bookName, uids] of Object.entries(bookMapUpdates)) {
      map[bookName] = uids.slice();
    }
    void saveDecisionRecallWorldbookConfig(cfg as unknown as DecisionRecallWorldbookConfig);
    return;
  }
  void writeSectionToSettings<Record<string, unknown>>(
    WORLDBOOK_CONFIG_SECTION_KEY,
    (current) => {
      const next = isPlainRecord(current) ? { ...current } : {};
      const existing = isPlainRecord(next.enabledEntries) ? { ...next.enabledEntries } : {};
      for (const [bookName, uids] of Object.entries(bookMapUpdates)) {
        existing[bookName] = uids.slice();
      }
      next.enabledEntries = existing;
      return next;
    },
    { source: 'character', manualSelection: [], enabledEntries: {} },
  );
}

export function useFormFillWorldbookEntries(
  getConfig?: WorldbookEntriesConfigReader,
  includeAgentGreenlights = true,
) {
  const reader: WorldbookEntriesConfigReader = getConfig ?? readDefaultConfig;
  const groups = shallowRef<FormFillWorldbookEntryGroup[]>([]);
  const status = ref<FormFillEntryLoadStatus>('idle');
  const error = ref('');

  /** 只有最后一次加载能写结果，较慢的旧请求晚到时直接丢弃。 */
  let loadSeq = 0;

  function cancelPending(): void { loadSeq += 1; }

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
      const snapshot = readAgentSnapshotFromSettings();
      const failedBooks = new Set<string>();
      const entriesMap = await loadWorldbookEntriesByNames(unique, { failedBooks });
      if (seq !== loadSeq) return;
      const currentConfig = reader();
      const enabledEntries = ensureEnabledEntriesMap(currentConfig);
      const cfgSource = currentConfig.source;
      const snapshotEntryIndexByBook = buildWorldbookSnapshotEntryIndexByBook_ACU(snapshot);
      const pendingUpdates: Record<string, number[]> = {};
      let settingsChanged = false;
      const result: FormFillWorldbookEntryGroup[] = [];

      for (const bookName of unique) {
        const bookEntries = Array.isArray(entriesMap[bookName]) ? entriesMap[bookName] : [];
        const visibleBookEntries = bookEntries.filter(entry =>
          isWorldbookEntryVisibleForPageUI_ACU(bookName, entry, snapshotEntryIndexByBook),
        );
        const visibleUidSet = new Set(visibleBookEntries.map(entry => String(entry.uid)));

        const readUnreliable = failedBooks.has(bookName) || bookEntries.length === 0;
        if (readUnreliable) {
          // 保持原样
        } else if (typeof enabledEntries[bookName] === 'undefined') {
          enabledEntries[bookName] = [];
          pendingUpdates[bookName] = [];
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
          ? enabledEntries[bookName].map(uid => toNumericWorldbookUid(uid))
          : [];

        const visible: FormFillWorldbookEntryItem[] = visibleBookEntries.map(entry => {
          const uid = toNumericWorldbookUid(entry.uid);
          const comment = String(entry.comment ?? '');
          const skillMeta = parseUiSkillMetaFromComment(comment);
          const snapshotEntry = getWorldbookSnapshotEntryForDisplay_ACU(snapshotEntryIndexByBook, bookName, entry);
          const displayView = buildWorldbookEntryDisplayView_ACU(entry, snapshotEntry);
          const agentState = resolveWorldbookEntryTakeoverState_ACU(entry, !!skillMeta, snapshotEntry);
          const blockedByDefault = isWorldbookEntryBlockedByDefault_ACU(entry);
          const isDefaultActive = cfgSource === 'active'
            && !blockedByDefault
            && !displayView.disabled
            && (
              (displayView.isConstant && !skillMeta)
              || (includeAgentGreenlights && agentState === 'final_greenlight')
            );
          const checked = isDefaultActive ? true : enabledList.includes(uid);
          const disabled = displayView.disabled || isDefaultActive;
          return {
            uid,
            bookName,
            label: `${getDisplayLabel(comment, entry.uid)}${blockedByDefault ? WORLDBOOK_BLOCKED_ENTRY_LABEL_SUFFIX_ACU : ''}`,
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
            _isDefaultActive: isDefaultActive,
          };
        });

        if (visible.length > 0) {
          result.push({ bookName, entries: visible, expanded: false });
        }
      }

      if (settingsChanged) {
        persistEnabledEntries(getConfig, pendingUpdates);
      }
      groups.value = result;
      status.value = 'success';
    } catch (e: unknown) {
      if (seq !== loadSeq) return;
      getUiLogger().error('[ACU-V2] useFormFillWorldbookEntries loadEntries failed', e);
      error.value = e instanceof Error ? e.message : '加载条目失败';
      status.value = 'error';
    }
  }

  function toggleEntry(bookName: string, uid: number, checked: boolean): void {
    const targetGroup = groups.value.find(g => g.bookName === bookName);
    const targetEntry = targetGroup?.entries.find(e => e.uid === uid) as FormFillWorldbookEntryItem | undefined;
    if (targetEntry?._isDefaultActive) return;

    const currentConfig = reader();
    const enabledEntries = ensureEnabledEntriesMap(currentConfig);
    const list = Array.isArray(enabledEntries[bookName]) ? enabledEntries[bookName].slice() : [];
    const idx = list.indexOf(uid);
    if (checked && idx === -1) list.push(uid);
    else if (!checked && idx !== -1) list.splice(idx, 1);

    persistEnabledEntries(getConfig, { [bookName]: list });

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
    nextChecked: (e: FormFillWorldbookEntryItem) => boolean,
  ): void {
    const inScope = createWorldbookEntryScopePredicate_ACU(scope);
    const touchedBooks = new Set<string>();
    groups.value = groups.value.map(g => ({
      ...g,
      entries: g.entries.map((entry) => {
        const e = entry as FormFillWorldbookEntryItem;
        if (!inScope(g.bookName, e.uid)) return e;
        touchedBooks.add(g.bookName);
        return { ...e, checked: nextChecked(e) };
      }),
    }));

    const updates: Record<string, number[]> = {};
    for (const group of groups.value) {
      if (!touchedBooks.has(group.bookName)) continue;
      updates[group.bookName] = group.entries
        .filter((entry) => {
          const e = entry as FormFillWorldbookEntryItem;
          return e.checked && !e.disabled && !e._isDefaultActive;
        })
        .map(e => e.uid);
    }
    persistEnabledEntries(getConfig, updates);
  }

  function selectAll(scope?: WorldbookEntryScope_ACU): void {
    applyBulkSelection(scope, (e) => {
      if (e._isDefaultActive) return true;
      if (e.disabled) return false;
      if (e.blockedByDefault) return !!e.checked;
      return true;
    });
  }

  function deselectAll(scope?: WorldbookEntryScope_ACU): void {
    applyBulkSelection(scope, (e) => !!e._isDefaultActive);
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
    cancelPending,
    toggleEntry,
    selectAll,
    deselectAll,
    toggleGroupExpanded,
  };
}
