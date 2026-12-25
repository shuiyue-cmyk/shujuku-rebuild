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

const BLOCKED_CHINESE_KEYWORDS = [
  '规则',
  '思维链',
  '变量',
  '状态',
  '检定',
  '判断',
  '叙事',
  '文风',
  '格式',
] as const;

const BLOCKED_ENGLISH_PATTERN = /(?<![A-Za-z])(?:cot|mvu|status|rules?|initvar)(?![A-Za-z])/i;

export const AGENT_SNAPSHOT_SECTION_KEY = 'agentWorldbookControlSnapshot';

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
  return Number.isFinite(parsed) ? parsed : 0;
}

export function getDisplayLabel(comment: unknown, uid: number | string): string {
  const safeComment = stripTakeoverMetaLoose(comment);
  return buildWorldbookEntryDisplayLabel({
    comment: safeComment,
    uid,
  });
}

export function parseUiSkillMetaFromComment(comment: unknown): WorldbookSkillMeta_ACU | null {
  const parsed: AgentSkillMeta | null = parseSkillMeta(comment);
  if (parsed) {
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
  const raw = readSectionFromSettings<unknown>(AGENT_SNAPSHOT_SECTION_KEY, null);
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
  if (!bridge || unique.length === 0) {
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

export function getWorldbookSnapshotEntryForDisplay_ACU(
  snapshotEntryIndexByBook: Map<string, Map<string, AgentWorldbookControlSnapshotEntry_ACU>>,
  bookName: string,
  entry: unknown,
): AgentWorldbookControlSnapshotEntry_ACU | undefined {
  const uid = isPlainRecord(entry) ? entry.uid : undefined;
  return snapshotEntryIndexByBook.get(bookName)?.get(String(uid));
}

export function buildWorldbookEntryDisplayView_ACU(
  entry: unknown,
  snapshotEntry?: AgentWorldbookControlSnapshotEntry_ACU,
): WorldbookEntryDisplayView_ACU {
  const rec = isPlainRecord(entry) ? entry : {};
  const comment = getEntryCommentText(entry);
  const takeoverMeta = snapshotEntry ? null : parseTakeoverMeta(comment).meta;
  const enabled = snapshotEntry
    ? snapshotEntry.previousEnabled
    : takeoverMeta
      ? takeoverMeta.originalEnabled
      : rec.enabled !== false;
  const type = snapshotEntry?.previousType
    ?? (takeoverMeta ? (takeoverMeta.originalConstant ? 'constant' : 'selective') : getEntryTypeString(rec));
  const keys = snapshotEntry?.previousKeys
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
  const name = getEntryCommentText(entry);
  if (BLOCKED_CHINESE_KEYWORDS.some(keyword => name.includes(keyword))) return true;
  return BLOCKED_ENGLISH_PATTERN.test(name);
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
  if (snapshotEntry || takeoverMeta.meta !== null) {
    return rec.enabled !== false && isWorldbookEntryConstant(rec)
      ? 'final_greenlight'
      : 'taken_over';
  }
  if (rec.enabled === false) return 'initial_disabled';
  return hasSkill ? 'skill_ready' : 'native';
}
