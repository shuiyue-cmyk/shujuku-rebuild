/**
 * worldbook-entry-display.ts — Shared display-layer types & pure helpers for
 * worldbook entry lists, backed by `src/`.
 *
 * Zero legacy imports. Safe when `getUiBridge() === null`.
 */
import type { WorldbookEntryRecord } from '../../core/contracts';
import type { AgentSkillMeta } from '../../domain/m4-contracts';
import {
  buildWorldbookEntryDisplayLabel,
  createSkillMetaPattern,
  isDatabaseGeneratedEntry,
  isProtectedAgentEntry,
  isWorldbookEntryBlockedByDefault,
  parseSkillMeta,
  parseTakeoverMeta,
  stripTakeoverMetaLoose,
} from '../../domain/worldbook/comment-meta';
import { getUiBridge, readSectionFromSettings } from '../../ui-bridge/runtime-context';

export type WorldbookEntryTakeoverState_ACU =
  | 'native'
  | 'skill_ready'
  | 'taken_over'
  | 'final_greenlight'
  | 'initial_disabled';

export interface WorldbookSkillMeta_ACU {
  description: string;
  triggerWhen: string;
  updatedAt: number;
  updatedBy: 'manual' | 'ai' | 'import';
  version?: 1;
  skillName?: string;
  summary?: string;
  triggers?: readonly string[];
}

export interface AgentWorldbookControlSnapshotEntry_ACU {
  uid: number | string;
  previousEnabled: boolean;
  previousType: string;
  previousKeys: string[];
  takeoverStatus?: 'active' | 'pending' | string;
  [key: string]: unknown;
}

export interface AgentWorldbookControlSnapshot_ACU {
  active: boolean;
  selectionSignature: string;
  books: Record<string, AgentWorldbookControlSnapshotEntry_ACU[]>;
  updatedAt?: number;
}

export interface WorldbookEntryDisplayItem_ACU {
  uid: number;
  bookName: string;
  label: string;
  comment: string;
  skillMeta: WorldbookSkillMeta_ACU | null;
  hasSkill: boolean;
  agentTakeoverState: WorldbookEntryTakeoverState_ACU;
  checked: boolean;
  skillifySelected: boolean;
  skillifySelectable: boolean;
  isConstant?: boolean;
  disabled: boolean;
  /** 命中屏蔽词：默认不发送，只能逐条显式勾选（全选不连带勾上）。 */
  blockedByDefault?: boolean;
}

export interface WorldbookEntryDisplayGroup_ACU {
  bookName: string;
  entries: WorldbookEntryDisplayItem_ACU[];
  expanded: boolean;
}

export interface WorldbookSkillifySelectedEntry_ACU {
  bookName: string;
  uid: number;
}

export interface WorldbookEntryDisplayView_ACU {
  enabled: boolean;
  type: string;
  keys: string[];
  isConstant: boolean;
  disabled: boolean;
}

export const AGENT_SNAPSHOT_SECTION_KEY = 'agentWorldbookControlSnapshot';
/** Mirrors `AGENT_WORLDBOOK_SKILL_METAS_SECTION_KEY` in the domain engine. */
export const AGENT_SKILL_METAS_SECTION_KEY = 'agentWorldbookSkillMetas';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getEntryCommentText(entry: unknown): string {
  if (!isPlainRecord(entry)) return '';
  return String(entry.comment ?? entry.name ?? '');
}

function getEntryKeys(entry: unknown): string[] {
  if (!isPlainRecord(entry)) return [];
  if (Array.isArray(entry.keys)) {
    return entry.keys.map(k => String(k ?? '')).filter(Boolean);
  }
  if (typeof entry.key === 'string' && entry.key.trim()) {
    return [entry.key.trim()];
  }
  return [];
}

function getEntryTypeString(entry: unknown): string {
  if (!isPlainRecord(entry)) return '';
  if (typeof entry.type === 'string' && entry.type.trim()) {
    return entry.type.trim();
  }
  if (entry.constant === true) {
    return 'constant';
  }
  const raw = isPlainRecord(entry.raw) ? entry.raw : null;
  if (raw && typeof raw.type === 'string' && raw.type.trim()) {
    return raw.type.trim();
  }
  return '';
}

export function isWorldbookEntryConstant(entry: unknown): boolean {
  return getEntryTypeString(entry).toLowerCase() === 'constant';
}

export function toNumericWorldbookUid(uid: number | string): number {
  if (typeof uid === 'number' && Number.isFinite(uid)) return uid;
  const parsed = Number(uid);
  if (Number.isFinite(parsed)) return parsed;
  // Non-numeric (string) uids must not all collapse to 0, which would make
  // several distinct entries share one selection identity. Map them to a
  // stable non-zero FNV-1a hash so UI selection stays per-entry.
  const text = String(uid ?? '');
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
  }
  const stable = Math.abs(hash % 2147483647);
  return stable === 0 ? 1 : stable;
}

export function getDisplayLabel(comment: unknown, uid: number | string): string {
  const safeComment = stripTakeoverMetaLoose(comment);
  return buildWorldbookEntryDisplayLabel({
    comment: safeComment,
    uid,
  });
}

export function toWorldbookSkillMeta_ACU(parsed: AgentSkillMeta): WorldbookSkillMeta_ACU {
  return {
    version: 1,
    skillName: parsed.skillName,
    summary: parsed.summary,
    triggers: parsed.triggers.slice(),
    description: parsed.summary,
    triggerWhen: parsed.triggers.join('、'),
    updatedAt: parsed.updatedAt,
    updatedBy: parsed.updatedBy,
  };
}

function parseStoredUiSkillMeta(value: unknown): AgentSkillMeta | null {
  if (!isPlainRecord(value) || value.version !== 1) return null;
  const updatedAt = value.updatedAt;
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) return null;
  const updatedByRaw = value.updatedBy;
  const updatedBy: AgentSkillMeta['updatedBy'] | null =
    updatedByRaw === 'manual' || updatedByRaw === 'ai' || updatedByRaw === 'import'
      ? updatedByRaw
      : updatedByRaw === 'agent-skillify'
        ? 'ai'
        : null;
  if (!updatedBy) return null;
  const summary = typeof value.summary === 'string'
    ? value.summary
    : typeof value.description === 'string'
      ? value.description
      : null;
  if (summary === null) return null;
  let triggers: string[] = [];
  if (Array.isArray(value.triggers)) {
    triggers = value.triggers.map(t => String(t ?? '').trim()).filter(Boolean);
  } else if (typeof value.triggerWhen === 'string') {
    triggers = value.triggerWhen.split(/[,，;；\n]/).map(t => t.trim()).filter(Boolean);
  }
  return {
    version: 1,
    skillName: typeof value.skillName === 'string' && value.skillName.trim()
      ? value.skillName.trim()
      : summary.trim().slice(0, 48),
    summary: summary.trim(),
    triggers,
    updatedAt,
    updatedBy,
  };
}

/**
 * Reads the sidecar Skill-meta map (`agentWorldbookSkillMetas`) from
 * settings: `{ [bookName]: { [uid]: meta } }`, validated and converted to
 * the UI meta shape. Returns `{}` when no bridge/settings are available.
 */
export function readSidecarSkillMetasFromSettings(): Record<string, Record<string, WorldbookSkillMeta_ACU>> {
  const raw = readSectionFromSettings<unknown>(AGENT_SKILL_METAS_SECTION_KEY, null);
  const result: Record<string, Record<string, WorldbookSkillMeta_ACU>> = {};
  if (!isPlainRecord(raw)) return result;
  for (const [bookName, byUid] of Object.entries(raw)) {
    if (!isPlainRecord(byUid)) continue;
    const bucket: Record<string, WorldbookSkillMeta_ACU> = {};
    for (const [uid, metaRaw] of Object.entries(byUid)) {
      const parsed = parseStoredUiSkillMeta(metaRaw);
      if (parsed) bucket[uid] = toWorldbookSkillMeta_ACU(parsed);
    }
    if (Object.keys(bucket).length > 0) result[bookName] = bucket;
  }
  return result;
}

/**
 * Sidecar Skill meta for `(bookName, uid)`, matching the raw and trimmed
 * book name and `String(uid)`. Legacy comment blocks are not consulted.
 */
export function getStoredUiSkillMeta(
  bookName: string,
  uid: number | string,
): WorldbookSkillMeta_ACU | null {
  const map = readSidecarSkillMetasFromSettings();
  const uidKey = String(uid);
  const exact = map[bookName]?.[uidKey];
  if (exact) return exact;
  const trimmedBook = String(bookName ?? '').trim();
  for (const key of Object.keys(map)) {
    if (key.trim() !== trimmedBook) continue;
    const hit = map[key]?.[uidKey];
    if (hit) return hit;
  }
  return null;
}

/**
 * Entry Skill meta for display: sidecar storage first, then the legacy
 * embedded-comment fallback (`parseUiSkillMetaFromComment`).
 */
export function resolveUiSkillMetaForEntry(
  bookName: string,
  entry: unknown,
): WorldbookSkillMeta_ACU | null {
  const uid = isPlainRecord(entry) ? entry.uid : undefined;
  if (typeof uid === 'number' || typeof uid === 'string') {
    const stored = getStoredUiSkillMeta(bookName, uid);
    if (stored) return stored;
  }
  return parseUiSkillMetaFromComment(getEntryCommentText(entry));
}

export function parseUiSkillMetaFromComment(comment: unknown): WorldbookSkillMeta_ACU | null {
  const parsed: AgentSkillMeta | null = parseSkillMeta(comment);
  if (parsed) {
    return toWorldbookSkillMeta_ACU(parsed);
  }

  // Fallback for legacy skill meta JSON blocks using { description, triggerWhen }.
  const text = typeof comment === 'string' ? comment : '';
  if (!text) return null;
  const pattern = createSkillMetaPattern();
  let match = pattern.exec(text);
  while (match !== null) {
    const rawMeta = (match[1] ?? '').trim();
    try {
      const obj: unknown = JSON.parse(rawMeta);
      if (isPlainRecord(obj)) {
        const description = typeof obj.description === 'string'
          ? obj.description
          : (typeof obj.summary === 'string' ? obj.summary : '');
        const triggerWhen = typeof obj.triggerWhen === 'string'
          ? obj.triggerWhen
          : (Array.isArray(obj.triggers) ? obj.triggers.map(t => String(t ?? '').trim()).filter(Boolean).join('、') : '');
        const updatedAt = typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : 0;
        const updatedBy = obj.updatedBy === 'manual' || obj.updatedBy === 'ai' || obj.updatedBy === 'import'
          ? obj.updatedBy
          : 'manual';
        if (description || triggerWhen) {
          return {
            description,
            triggerWhen,
            updatedAt,
            updatedBy,
            version: 1,
            skillName: typeof obj.skillName === 'string' ? obj.skillName : '',
            summary: description,
            triggers: triggerWhen ? triggerWhen.split(/[、,，;；]+/).map(s => s.trim()).filter(Boolean) : [],
          };
        }
      }
    } catch {
      // Ignore malformed skill meta block.
    }
    match = pattern.exec(text);
  }

  return null;
}

export function createEmptyAgentSnapshot(): AgentWorldbookControlSnapshot_ACU {
  return {
    active: false,
    selectionSignature: '',
    books: {},
  };
}

export function readAgentSnapshotFromSettings(): AgentWorldbookControlSnapshot_ACU {
  let raw = readSectionFromSettings<unknown>(AGENT_SNAPSHOT_SECTION_KEY, null);
  if (!isPlainRecord(raw)) {
    // Legacy upgrade path: pre-rewrite builds nested the snapshot under
    // `plotSettings.agentWorldbookControlSnapshot`. Mirror the engine's
    // fallback so taken-over entries from old versions stay recognisable.
    const plotSettings = readSectionFromSettings<unknown>('plotSettings', null);
    const legacy = isPlainRecord(plotSettings) ? plotSettings['agentWorldbookControlSnapshot'] : undefined;
    raw = isPlainRecord(legacy) ? legacy : raw;
  }
  if (!isPlainRecord(raw)) {
    return createEmptyAgentSnapshot();
  }
  const books: Record<string, AgentWorldbookControlSnapshotEntry_ACU[]> = {};
  if (isPlainRecord(raw.books)) {
    for (const [bookName, entries] of Object.entries(raw.books)) {
      if (!Array.isArray(entries)) continue;
      books[bookName] = entries.filter(
        (entry): entry is AgentWorldbookControlSnapshotEntry_ACU => isPlainRecord(entry) && entry.uid !== undefined,
      ) as AgentWorldbookControlSnapshotEntry_ACU[];
    }
  }
  return {
    active: raw.active === true,
    selectionSignature: typeof raw.selectionSignature === 'string' ? raw.selectionSignature : '',
    books,
    ...(typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? { updatedAt: raw.updatedAt } : {}),
  };
}

export async function loadWorldbookEntriesByNames(
  bookNames: readonly string[],
  options?: { failedBooks?: Set<string> },
): Promise<Record<string, WorldbookEntryRecord[]>> {
  const result: Record<string, WorldbookEntryRecord[]> = {};
  const bridge = getUiBridge();
  const unique = [...new Set(bookNames.map(name => String(name || '').trim()).filter(Boolean))];
  if (!bridge) {
    // No runtime bound: every requested book failed to load — report that
    // instead of masquerading as legitimately empty books.
    for (const name of unique) {
      result[name] = [];
      options?.failedBooks?.add(name);
    }
    return result;
  }
  if (unique.length === 0) {
    return result;
  }
  const host = bridge.runtime.services.host;
  if (!host.isWorldbookAvailable()) {
    for (const name of unique) {
      result[name] = [];
      options?.failedBooks?.add(name);
    }
    return result;
  }
  await Promise.all(unique.map(async (bookName) => {
    try {
      const entries = await host.getWorldbookEntries(bookName);
      result[bookName] = Array.isArray(entries) ? entries : [];
    } catch {
      result[bookName] = [];
      options?.failedBooks?.add(bookName);
    }
  }));
  return result;
}

export function buildWorldbookSnapshotEntryIndexByBook_ACU(
  snapshot: AgentWorldbookControlSnapshot_ACU,
): Map<string, Map<string, AgentWorldbookControlSnapshotEntry_ACU>> {
  const result = new Map<string, Map<string, AgentWorldbookControlSnapshotEntry_ACU>>();
  if (snapshot.active !== true) return result;
  for (const [bookName, entries] of Object.entries(snapshot.books || {})) {
    if (!Array.isArray(entries)) continue;
    const entriesByUid = new Map(
      entries
        .filter((entry): entry is AgentWorldbookControlSnapshotEntry_ACU => !!entry
          && entry.takeoverStatus !== 'pending'
          && String(entry.uid ?? '') !== '')
        .map(entry => [String(entry.uid), entry]),
    );
    if (entriesByUid.size > 0) result.set(bookName, entriesByUid);
  }
  return result;
}

function normalizeSnapshotBookKey(bookName: string): string {
  return String(bookName ?? '').trim().normalize('NFKC');
}

export function getWorldbookSnapshotEntryForDisplay_ACU(
  snapshotEntryIndexByBook: Map<string, Map<string, AgentWorldbookControlSnapshotEntry_ACU>>,
  bookName: string,
  entry: unknown,
): AgentWorldbookControlSnapshotEntry_ACU | undefined {
  const uid = isPlainRecord(entry) ? entry.uid : undefined;
  const exact = snapshotEntryIndexByBook.get(bookName)?.get(String(uid));
  if (exact) return exact;
  // The engine snapshots under the RESOLVED raw book name while callers may
  // look up by a request/alias name; fall back to trim/NFKC-insensitive key
  // matching so alias book names do not silently lose takeover badges.
  const target = normalizeSnapshotBookKey(bookName);
  for (const [key, byUid] of snapshotEntryIndexByBook) {
    if (normalizeSnapshotBookKey(key) !== target) continue;
    const hit = byUid.get(String(uid));
    if (hit) return hit;
  }
  return undefined;
}

export function buildWorldbookEntryDisplayView_ACU(
  entry: unknown,
  snapshotEntry?: AgentWorldbookControlSnapshotEntry_ACU,
): WorldbookEntryDisplayView_ACU {
  const rec = isPlainRecord(entry) ? entry : {};
  const comment = getEntryCommentText(entry);
  const parsedTakeover = parseTakeoverMeta(comment);
  const takeoverMeta = parsedTakeover.meta;
  // Snapshot originals only apply while the entry is actually taken over.
  // Legacy entries carry an embedded takeover meta block; sidecar takeover
  // stores the record ONLY in `agentWorldbookControlSnapshot` (clean
  // comment), so a snapshot record trusted by the same live-state rules as
  // `resolveWorldbookEntryTakeoverState_ACU` (disabled, or greenlit
  // enabled+constant) activates snapshot originals. A stale snapshot record
  // for an enabled non-constant entry must not override the live state —
  // the entry may have been restored externally.
  const useSnapshot = snapshotEntry !== undefined
    && (takeoverMeta !== null
      || parsedTakeover.unsupportedVersion
      || rec.enabled === false
      || (rec.enabled !== false && isWorldbookEntryConstant(rec)));
  const activeSnapshot = useSnapshot ? snapshotEntry : undefined;
  const enabled = activeSnapshot
    ? activeSnapshot.previousEnabled
    : takeoverMeta
      ? takeoverMeta.originalEnabled
      : rec.enabled !== false;
  const type = activeSnapshot?.previousType
    ?? (takeoverMeta
      ? (takeoverMeta.originalType?.trim()
        ? takeoverMeta.originalType.trim().toLowerCase()
        : (takeoverMeta.originalConstant ? 'constant' : 'selective'))
      : getEntryTypeString(rec));
  const keys = activeSnapshot?.previousKeys
    ?? (takeoverMeta ? takeoverMeta.originalKeys.slice() : getEntryKeys(rec));
  return {
    enabled,
    type,
    keys,
    isConstant: type.trim().toLowerCase() === 'constant',
    disabled: !enabled,
  };
}

export function isWorldbookEntryVisibleForPageUI_ACU(
  bookName: string,
  entry: unknown,
  snapshotEntryIndexByBook: Map<string, Map<string, AgentWorldbookControlSnapshotEntry_ACU>>,
): boolean {
  if (getWorldbookSnapshotEntryForDisplay_ACU(snapshotEntryIndexByBook, bookName, entry)) return true;
  const comment = getEntryCommentText(entry);
  if (parseTakeoverMeta(comment).meta !== null) return true;
  // Internal Agent bookkeeping entries (config/snapshot/greenlights) are
  // never normal user-facing entries; only cleanup flows may touch them.
  if (isProtectedAgentEntry(comment)) return false;
  const keys = getEntryKeys(entry);
  const raw = isPlainRecord(entry) && isPlainRecord(entry.raw) ? entry.raw : undefined;
  if (isDatabaseGeneratedEntry({ comment, keys, ...(raw ? { raw } : {}) })) {
    const commentWithoutIsolationPrefix = comment.replace(/^ACU-\[[^\]]+\]-/, '');
    if (!commentWithoutIsolationPrefix.trim().startsWith('外部导入-')) {
      return false;
    }
  }
  const commentWithoutIsolationPrefix = comment.replace(/^ACU-\[[^\]]+\]-/, '');
  if (!commentWithoutIsolationPrefix.trim().startsWith('外部导入-')) {
    const normalized = commentWithoutIsolationPrefix.replace(/^外部导入-(?:[^-]+-)?/, '');
    if (normalized.startsWith('TavernDB-ACU-OutlineTable')
      || normalized.startsWith('TavernDB-ACU-')
      || normalized.startsWith('重要人物条目')
      || normalized.startsWith('总结条目')
      || normalized.startsWith('小总结条目')) {
      return false;
    }
  }
  // 命中屏蔽词的条目也要列出来：默认不发送，但用户能看到并勾选回来。
  return true;
}

/** 条目名命中屏蔽词：默认不发送，仅在用户显式勾选后参与。 */
export function isWorldbookEntryBlockedByDefault_ACU(entry: unknown): boolean {
  if (!entry) return false;
  // Delegate to the domain matcher so Skill/Takeover metadata blocks
  // (`<!-- ACU_SKILL_META_START ... -->`, takeover meta) are stripped
  // before matching — a Skillified entry whose meta merely mentions
  // e.g. "规则"/"状态" must not be falsely marked blocked.
  if (typeof entry === 'string') return isWorldbookEntryBlockedByDefault(entry);
  return isWorldbookEntryBlockedByDefault(getEntryCommentText(entry));
}

export const WORLDBOOK_BLOCKED_ENTRY_LABEL_SUFFIX_ACU = '（提示词类，默认不发送，勾选后发送）';

export function resolveWorldbookEntryTakeoverState_ACU(
  entry: unknown,
  hasSkill: boolean,
  snapshotEntry?: AgentWorldbookControlSnapshotEntry_ACU,
): WorldbookEntryTakeoverState_ACU {
  const rec = isPlainRecord(entry) ? entry : {};
  const comment = getEntryCommentText(entry);
  const takeoverMeta = parseTakeoverMeta(comment);
  if (takeoverMeta.meta !== null) {
    return rec.enabled !== false && isWorldbookEntryConstant(rec)
      ? 'final_greenlight'
      : 'taken_over';
  }
  if (snapshotEntry) {
    // Stale snapshot without takeover meta: only trust it while the entry
    // still looks taken over (disabled, or greenlit). An enabled
    // non-constant entry was restored externally — fall through so the
    // badge matches the live state instead of staying "Agent 接管".
    if (rec.enabled !== false && isWorldbookEntryConstant(rec)) return 'final_greenlight';
    if (rec.enabled === false) return 'taken_over';
  }
  if (rec.enabled === false) return 'initial_disabled';
  return hasSkill ? 'skill_ready' : 'native';
}
