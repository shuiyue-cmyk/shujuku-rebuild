/**
 * useFormFillWorldbookEntries — 填表"附加世界书条目"启用/禁用（Component B，§4.2）
 *
 * 操作 worldbookConfig.enabledEntries（每张书 → uid[] 列表）。
 * Backed by `src/` (`services.host` + `comment-meta`).
 * Zero legacy imports.
 */
import { ref, shallowRef } from 'vue';
import {
  getUiBridge,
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
const CHARACTER_SETTINGS_SECTION_KEY = 'characterSettings';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface CharacterIdentity {
  readonly candidates: readonly string[];
  readonly reliableCandidates: readonly string[];
  readonly canonicalKey: string;
  readonly chatId: string;
  readonly hasReliable: boolean;
}

/** See `useFormFillWorldbookConfig` — same candidate-key resolution. */
function resolveCharacterIdentity(): CharacterIdentity {
  const bridge = getUiBridge();
  const host = bridge?.runtime.services.host;
  let avatar = '';
  let characterName = '';
  let charId = '';
  let chatId = '';
  if (host) {
    try {
      avatar = typeof host.getCharacterAvatar === 'function'
        ? String(host.getCharacterAvatar() ?? '').trim()
        : '';
    } catch { /* identity is best-effort */ }
    try {
      const character = typeof host.getCurrentCharacter === 'function' ? host.getCurrentCharacter() : null;
      characterName = String(character?.name ?? '').trim();
      if (!avatar) {
        const rawAvatar = character?.raw?.['avatar'];
        avatar = typeof rawAvatar === 'string' ? rawAvatar.trim() : '';
      }
    } catch { /* identity is best-effort */ }
    try {
      charId = typeof host.getCharacterId === 'function' ? String(host.getCharacterId() ?? '').trim() : '';
    } catch { /* identity is best-effort */ }
    try {
      chatId = typeof host.getChatId === 'function' ? String(host.getChatId() ?? '').trim() : '';
    } catch { /* identity is best-effort */ }
  }

  const reliable: string[] = [];
  const pushReliable = (key: string): void => {
    if (key && !reliable.includes(key)) reliable.push(key);
  };
  if (avatar) pushReliable(`char:${avatar}`);
  if (avatar) pushReliable(avatar);
  if (characterName) pushReliable(`charname:${characterName}`);
  if (charId) pushReliable(charId);
  if (charId) pushReliable(`group:${charId}`);

  const candidates = [...reliable];
  const pushCandidate = (key: string): void => {
    if (key && !candidates.includes(key)) candidates.push(key);
  };
  if (chatId) pushCandidate(chatId);
  pushCandidate('__default__');
  pushCandidate('default');

  const canonicalKey = avatar
    ? `char:${avatar}`
    : characterName
      ? `charname:${characterName}`
      : charId || chatId || '__default__';
  return {
    candidates,
    reliableCandidates: reliable,
    canonicalKey,
    chatId,
    hasReliable: reliable.length > 0,
  };
}

function readCharacterSettingsRecord(): Record<string, unknown> {
  const raw = readSectionFromSettings<unknown>(CHARACTER_SETTINGS_SECTION_KEY, undefined);
  return isPlainRecord(raw) ? raw : {};
}

function readProfileWideWorldbookConfig(): Record<string, unknown> | undefined {
  const raw = readSectionFromSettings<unknown>(WORLDBOOK_CONFIG_SECTION_KEY, null);
  return isPlainRecord(raw) ? { ...raw } : undefined;
}

function pickPerCharacterWorldbookConfig(
  charSettings: Readonly<Record<string, unknown>>,
  identity: CharacterIdentity,
): Record<string, unknown> | undefined {
  for (const candidate of identity.candidates) {
    const entry = charSettings[candidate];
    if (!isPlainRecord(entry)) continue;
    const cfg = entry['worldbookConfig'];
    if (isPlainRecord(cfg)) return { ...cfg };
  }
  return undefined;
}

function resolveWriteKey(
  charSettings: Readonly<Record<string, unknown>>,
  identity: CharacterIdentity,
): { readonly key: string; readonly moveFrom?: string } {
  for (const candidate of identity.reliableCandidates) {
    if (isPlainRecord(charSettings[candidate])) return { key: candidate };
  }
  if (
    identity.hasReliable
    && identity.chatId
    && identity.chatId !== identity.canonicalKey
    && isPlainRecord(charSettings[identity.chatId])
  ) {
    return { key: identity.canonicalKey, moveFrom: identity.chatId };
  }
  for (const candidate of identity.candidates) {
    if (isPlainRecord(charSettings[candidate])) return { key: candidate };
  }
  return { key: identity.canonicalKey };
}

function cloneEnabledEntriesMap(value: unknown): Record<string, unknown> {
  if (!isPlainRecord(value)) return {};
  const out: Record<string, unknown> = {};
  for (const [bookName, uids] of Object.entries(value)) {
    out[bookName] = Array.isArray(uids) ? [...uids] : uids;
  }
  return out;
}

function readDefaultConfig(): Record<string, unknown> {
  // Per-character config wins; profile-wide config is only a fallback.
  const identity = resolveCharacterIdentity();
  const raw = pickPerCharacterWorldbookConfig(readCharacterSettingsRecord(), identity)
    ?? readProfileWideWorldbookConfig();
  if (!raw) return { source: 'character', manualSelection: [], enabledEntries: {} };
  return {
    ...raw,
    manualSelection: Array.isArray(raw['manualSelection']) ? [...raw['manualSelection']] : raw['manualSelection'],
    enabledEntries: cloneEnabledEntriesMap(raw['enabledEntries']),
  };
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
  const identity = resolveCharacterIdentity();
  const fallbackCfg = readProfileWideWorldbookConfig()
    ?? { source: 'character', manualSelection: [], enabledEntries: {} };
  void writeSectionToSettings<Record<string, unknown>>(
    CHARACTER_SETTINGS_SECTION_KEY,
    (current) => {
      const base: Record<string, unknown> = isPlainRecord(current) ? { ...current } : {};
      const { key, moveFrom } = resolveWriteKey(base, identity);
      const sourceEntry = moveFrom && isPlainRecord(base[moveFrom])
        ? (base[moveFrom] as Record<string, unknown>)
        : base[key];
      const entry: Record<string, unknown> = isPlainRecord(sourceEntry) ? { ...sourceEntry } : {};
      if (moveFrom) delete base[moveFrom];
      const currentCfg = isPlainRecord(entry['worldbookConfig'])
        ? { ...(entry['worldbookConfig'] as Record<string, unknown>) }
        : { ...fallbackCfg };
      const existing = isPlainRecord(currentCfg.enabledEntries)
        ? { ...(currentCfg.enabledEntries as Record<string, unknown>) }
        : {};
      for (const [bookName, uids] of Object.entries(bookMapUpdates)) {
        existing[bookName] = uids.slice();
      }
      entry['worldbookConfig'] = { ...currentCfg, enabledEntries: existing };
      base[key] = entry;
      return base;
    },
    {},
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
