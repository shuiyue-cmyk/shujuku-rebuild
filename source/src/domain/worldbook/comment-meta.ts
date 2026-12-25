/**
 * domain/worldbook/comment-meta.ts — Worldbook entry comment metadata markers,
 * strict/loose stripping, embedding, display label derivation, and DB-generated
 * entry detection.
 *
 * Byte-for-byte compatible with legacy marker regex semantics.
 * Zero global mutable state, zero shared stateful /g RegExp instances, zero legacy imports.
 */

import type { WorldbookEntryRecord } from '../../core/contracts';
import type { AgentSkillMeta, AgentTakeoverMeta } from '../m4-contracts';

export const AGENT_TAKEOVER_META_START = 'ACU_AGENT_WORLDBOOK_TAKEOVER_META_START';
export const AGENT_TAKEOVER_META_END = 'ACU_AGENT_WORLDBOOK_TAKEOVER_META_END';
export const ACU_SKILL_META_START = 'ACU_SKILL_META_START';
export const ACU_SKILL_META_END = 'ACU_SKILL_META_END';

export const DB_GENERATED_ENTRY_PREFIXES = ['TavernDB-ACU-'] as const;
/**
 * Bare legacy DB-generated comment prefixes from `d681465c`
 * (`isDatabaseGeneratedLorebookEntry_ACU`): summary/person rows were created
 * with these comments and (on bare TT) carry no `raw` managed flag, so they
 * must be recognised purely by comment text.
 */
export const LEGACY_DB_GENERATED_COMMENT_PREFIXES = ['重要人物条目', '小总结条目', '总结条目'] as const;
export const UDB_GENERATED_KEY_PREFIX = 'udb-table-';
export const EXTERNAL_IMPORT_ENTRY_PREFIX = '外部导入-';
export const AGENT_META_ENTRY_PREFIX = 'TavernDB-ACU-Agent';
/** Legacy greenlight entries are the one Agent exception: NOT DB-generated. */
export const AGENT_GREENLIGHT_ENTRY_PREFIX = 'TavernDB-ACU-AgentGreenlight';
export const OUTLINE_TABLE_ENTRY_COMMENT = 'TavernDB-ACU-OutlineTable';
export const SUMMARY_INDEX_ENTRY_COMMENT = 'TavernDB-ACU-CustomExport-纪要索引';

/** Chinese blocked keywords (substring) and English blocked whole-words. */
export const BLOCKED_ENTRY_CHINESE_KEYWORDS = ['规则', '思维链', '变量', '状态', '检定', '判断', '叙事', '文风', '格式'] as const;
export const BLOCKED_ENTRY_ENGLISH_TOKENS = ['cot', 'mvu', 'status', 'rule', 'rules', 'initvar'] as const;

/**
 * Takeover meta with optional v2 fingerprint fields. `originalType` preserves
 * the entry type at takeover (`constant`/`keyword`/`selective`/`vectorized`),
 * `commentHash` is the FNV fingerprint of the comparable comment text so a
 * later user edit of the comment is not silently overwritten on restore.
 * The fields are additive: v1 payloads without them parse unchanged.
 */
export interface ExtendedAgentTakeoverMeta extends AgentTakeoverMeta {
  readonly originalType?: string;
  readonly commentHash?: string;
}

const CANONICAL_ISOLATION_PREFIX_PATTERN = /^ACU-\[([^\]]+)\]-(.*)$/;

/**
 * Factory returning a fresh RegExp instance each call so stateful `lastIndex`
 * on `/g` patterns can never leak across callers.
 */
export function createAgentTakeoverMetaPattern(): RegExp {
  return /\n?<!--\s*ACU_AGENT_WORLDBOOK_TAKEOVER_META_START\s*\n([\s\S]*?)\nACU_AGENT_WORLDBOOK_TAKEOVER_META_END\s*-->\n?/g;
}

/**
 * Factory returning a fresh RegExp instance each call for Skill metadata blocks.
 */
export function createSkillMetaPattern(): RegExp {
  return /\n?<!--\s*ACU_SKILL_META_START\s*\n([\s\S]*?)\nACU_SKILL_META_END\s*-->\n?/g;
}

function normalizeCommentText(comment: unknown): string {
  return typeof comment === 'string' ? comment : '';
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readOptionalFingerprintFields(value: Record<string, unknown>): {
  readonly originalType?: string;
  readonly commentHash?: string;
} {
  const originalType =
    typeof value['originalType'] === 'string' && value['originalType'].trim().length > 0
      ? value['originalType'].trim().toLowerCase()
      : undefined;
  const commentHash =
    typeof value['commentHash'] === 'string' && value['commentHash'].trim().length > 0
      ? value['commentHash'].trim()
      : undefined;
  return {
    ...(originalType !== undefined ? { originalType } : {}),
    ...(commentHash !== undefined ? { commentHash } : {}),
  };
}

function isValidTakeoverMeta(value: unknown): value is AgentTakeoverMeta {
  if (!isPlainRecord(value)) return false;
  if (value.version !== 1) return false;
  if (value.kind !== 'agent_worldbook_takeover') return false;
  if (typeof value.originalEnabled !== 'boolean') return false;
  if (typeof value.originalConstant !== 'boolean') return false;
  if (!Array.isArray(value.originalKeys)) return false;
  if (!value.originalKeys.every((k): k is string => typeof k === 'string')) return false;
  if (typeof value.takenOverAt !== 'number' || !Number.isFinite(value.takenOverAt)) return false;
  return true;
}

function normalizeLegacyTakeoverMeta(value: unknown): AgentTakeoverMeta | null {
  if (!isPlainRecord(value)) return null;
  if (value.version !== 1) return null;
  if (value.kind !== 'agent_worldbook_takeover') return null;
  if (typeof value.previousEnabled !== 'boolean') return null;
  if (!Array.isArray(value.previousKeys)) return null;
  if (!value.previousKeys.every((k): k is string => typeof k === 'string')) return null;
  const previousType = typeof value.previousType === 'string' ? value.previousType.trim().toLowerCase() : '';
  const createdAt = typeof value.createdAt === 'number' && Number.isFinite(value.createdAt) ? value.createdAt : 0;
  return {
    version: 1,
    kind: 'agent_worldbook_takeover',
    originalEnabled: value.previousEnabled,
    originalConstant: previousType === 'constant',
    originalKeys: value.previousKeys.slice(),
    takenOverAt: createdAt,
    ...readOptionalFingerprintFields(value),
    ...(previousType ? { originalType: previousType } : {}),
  };
}

function isValidSkillMeta(value: unknown): value is AgentSkillMeta {
  if (!isPlainRecord(value)) return false;
  if (value.version !== 1) return false;
  if (typeof value.skillName !== 'string') return false;
  if (typeof value.summary !== 'string') return false;
  if (!Array.isArray(value.triggers)) return false;
  if (!value.triggers.every((t): t is string => typeof t === 'string')) return false;
  if (typeof value.updatedAt !== 'number' || !Number.isFinite(value.updatedAt)) return false;
  if (value.updatedBy !== 'manual' && value.updatedBy !== 'ai' && value.updatedBy !== 'import') {
    return false;
  }
  return true;
}

function normalizeLegacySkillMeta(value: unknown): AgentSkillMeta | null {
  if (!isPlainRecord(value)) return null;
  if (value.version !== 1) return null;
  if (typeof value.description !== 'string') return null;
  if (typeof value.updatedAt !== 'number' || !Number.isFinite(value.updatedAt)) return null;
  const updatedByRaw = value.updatedBy;
  if (updatedByRaw !== 'manual' && updatedByRaw !== 'agent-skillify') return null;
  const description = value.description.trim();
  const triggerWhen = typeof value.triggerWhen === 'string' ? value.triggerWhen.trim() : '';
  const triggers = triggerWhen
    ? triggerWhen.split(/[,，;；\n]/).map(t => t.trim()).filter(Boolean)
    : [];
  const skillName =
    typeof value.skillName === 'string' && value.skillName.trim().length > 0
      ? value.skillName.trim()
      : description.slice(0, 48);
  return {
    version: 1,
    skillName,
    summary: description,
    triggers,
    updatedAt: value.updatedAt,
    updatedBy: updatedByRaw === 'agent-skillify' ? 'ai' : 'manual',
  };
}

export interface ParsedTakeoverMeta {
  readonly meta: ExtendedAgentTakeoverMeta | null;
  readonly unsupportedVersion: boolean;
}

/**
 * Parses an `AgentTakeoverMeta` block from a worldbook entry comment.
 * Reports `unsupportedVersion: true` when a takeover marker block is present
 * with an unknown version, unexpected kind, malformed payload, or invalid JSON.
 */
export function parseTakeoverMeta(comment: unknown): ParsedTakeoverMeta {
  const text = normalizeCommentText(comment);
  if (!text) return { meta: null, unsupportedVersion: false };

  const pattern = createAgentTakeoverMetaPattern();
  let sawBlock = false;
  let match = pattern.exec(text);

  while (match !== null) {
    sawBlock = true;
    const rawMeta = (match[1] ?? '').trim();
    try {
      const parsed: unknown = JSON.parse(rawMeta);
      if (isValidTakeoverMeta(parsed)) {
        return {
          meta: {
            version: 1,
            kind: 'agent_worldbook_takeover',
            originalEnabled: parsed.originalEnabled,
            originalConstant: parsed.originalConstant,
            originalKeys: parsed.originalKeys.slice(),
            takenOverAt: parsed.takenOverAt,
            ...readOptionalFingerprintFields(parsed as unknown as Record<string, unknown>),
          },
          unsupportedVersion: false,
        };
      }
      const legacy = normalizeLegacyTakeoverMeta(parsed);
      if (legacy) {
        return { meta: legacy, unsupportedVersion: false };
      }
    } catch {
      // Malformed JSON inside marker block -> fall through as unsupported.
    }
    match = pattern.exec(text);
  }

  return { meta: null, unsupportedVersion: sawBlock };
}

/**
 * Strict strip: removes only valid `version === 1 && kind === 'agent_worldbook_takeover'`
 * blocks. Unknown versions and non-JSON blocks are preserved verbatim.
 */
export function stripTakeoverMetaStrict(comment: unknown): string {
  return normalizeCommentText(comment)
    .replace(createAgentTakeoverMetaPattern(), (block, rawMeta: string) => {
      try {
        const parsed: unknown = JSON.parse(rawMeta.trim());
        return isPlainRecord(parsed) && parsed.version === 1 && parsed.kind === 'agent_worldbook_takeover'
          ? '\n'
          : block;
      } catch {
        return block;
      }
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Loose strip: removes any takeover metadata block regardless of version or validity.
 * Intended for display/cleanup only — never mix with strict restore logic.
 */
export function stripTakeoverMetaLoose(comment: unknown): string {
  return String(comment || '')
    .replace(createAgentTakeoverMetaPattern(), '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Embeds a v1 `AgentTakeoverMeta` block into a worldbook entry comment.
 * Replaces any existing valid v1 takeover block while preserving unknown-version blocks.
 */
export function embedTakeoverMeta(comment: unknown, meta: ExtendedAgentTakeoverMeta): string {
  const base = stripTakeoverMetaStrict(comment);
  const payload: Record<string, unknown> = {
    version: 1,
    kind: 'agent_worldbook_takeover',
    originalEnabled: Boolean(meta.originalEnabled),
    originalConstant: Boolean(meta.originalConstant),
    originalKeys: meta.originalKeys.map(k => String(k)),
    takenOverAt: Number.isFinite(meta.takenOverAt) ? meta.takenOverAt : 0,
  };
  if (typeof meta.originalType === 'string' && meta.originalType.trim().length > 0) {
    payload['originalType'] = meta.originalType.trim().toLowerCase();
  }
  if (typeof meta.commentHash === 'string' && meta.commentHash.trim().length > 0) {
    payload['commentHash'] = meta.commentHash.trim();
  }
  const block = `<!-- ${AGENT_TAKEOVER_META_START}\n${JSON.stringify(payload)}\n${AGENT_TAKEOVER_META_END} -->`;
  return base ? `${base}\n${block}` : block;
}

/**
 * Parses a v1 `AgentSkillMeta` block from a worldbook entry comment.
 */
export function parseSkillMeta(comment: unknown): AgentSkillMeta | null {
  const text = normalizeCommentText(comment);
  if (!text) return null;

  const pattern = createSkillMetaPattern();
  let match = pattern.exec(text);

  while (match !== null) {
    const rawMeta = (match[1] ?? '').trim();
    try {
      const parsed: unknown = JSON.parse(rawMeta);
      if (isValidSkillMeta(parsed)) {
        return {
          version: 1,
          skillName: parsed.skillName,
          summary: parsed.summary,
          triggers: parsed.triggers.map(t => t.trim()).filter(Boolean),
          updatedAt: parsed.updatedAt,
          updatedBy: parsed.updatedBy,
        };
      }
      const legacy = normalizeLegacySkillMeta(parsed);
      if (legacy) {
        return legacy;
      }
    } catch {
      // Ignore malformed skill metadata block.
    }
    match = pattern.exec(text);
  }

  return null;
}

/**
 * Strips any Skill metadata block from a worldbook entry comment.
 */
export function stripSkillMeta(comment: unknown): string {
  return normalizeCommentText(comment)
    .replace(createSkillMetaPattern(), '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Embeds a v1 `AgentSkillMeta` block into a worldbook entry comment, replacing
 * any previously embedded skill metadata block.
 */
export function embedSkillMeta(comment: unknown, meta: AgentSkillMeta): string {
  const base = stripSkillMeta(comment);
  const payload: AgentSkillMeta = {
    version: 1,
    skillName: meta.skillName.trim(),
    summary: meta.summary.trim(),
    triggers: meta.triggers.map(t => t.trim()).filter(Boolean),
    updatedAt: Number.isFinite(meta.updatedAt) ? meta.updatedAt : 0,
    updatedBy: meta.updatedBy,
  };
  const block = `<!-- ${ACU_SKILL_META_START}\n${JSON.stringify(payload)}\n${ACU_SKILL_META_END} -->`;
  return base ? `${base}\n${block}` : block;
}

/**
 * Display-only single-line label for a worldbook entry.
 * Strips takeover meta (strict) and skill meta, collapses whitespace, and falls
 * back to `条目 ${entry.uid}` when empty. Never feed this into hash paths.
 */
export function buildWorldbookEntryDisplayLabel(
  entry: Pick<WorldbookEntryRecord, 'comment' | 'uid'>,
): string {
  const cleaned = stripSkillMeta(stripTakeoverMetaStrict(entry.comment))
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || `条目 ${entry.uid}`;
}

/**
 * Strips an optional `ACU-[<iso>]-` isolation prefix from a worldbook entry comment.
 */
export function stripIsolationPrefix(comment: string): {
  readonly isolationKey: string | null;
  readonly baseComment: string;
} {
  const match = CANONICAL_ISOLATION_PREFIX_PATTERN.exec(comment);
  if (match && match[1] !== undefined && match[2] !== undefined) {
    return {
      isolationKey: match[1].trim(),
      baseComment: match[2],
    };
  }
  return {
    isolationKey: null,
    baseComment: comment,
  };
}

/**
 * Legacy FNV-1a variant fingerprint (`hashUserInput_ACU` in `d681465c`):
 * trim + CRLF normalisation, base-36 output. Empty input hashes to `''`.
 */
export function computeCommentHash(comment: unknown): string {
  const text = normalizeCommentText(comment);
  if (!text) return '';
  const normalized = text.trim().replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!normalized) return '';
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
  }
  return hash.toString(36);
}

/**
 * Compares a stored takeover `commentHash` against the current comment.
 * Both the takeover-stripped text and the takeover+skill-stripped text are
 * accepted (legacy snapshots hashed the skill-inclusive form). A missing
 * hash always matches — callers decide the missing-hash policy.
 */
export function doesTakeoverCommentHashMatch(expectedHash: string | undefined, currentComment: unknown): boolean {
  if (!expectedHash) return true;
  const stripped = stripTakeoverMetaStrict(currentComment);
  return (
    computeCommentHash(stripped) === expectedHash ||
    computeCommentHash(stripSkillMeta(stripped)) === expectedHash
  );
}

/**
 * Whether an entry is a protected Agent-internal entry (`TavernDB-ACU-Agent*`
 * after isolation stripping): config/snapshot/greenlight bookkeeping entries
 * that must never be shown as user entries, skillified, taken over, copied
 * into favorite-book copies, or read as normal context. Table sync must also
 * preserve them (see `WorldbookInjectionEngine.syncCatalogToWorldbook`).
 * Note the legacy asymmetry kept in `isDatabaseGeneratedEntry`: greenlight
 * entries are protected here but are NOT classified DB-generated there.
 */
export function isProtectedAgentEntry(
  entry: Pick<WorldbookEntryRecord, 'comment'> | string,
): boolean {
  const comment = (typeof entry === 'string' ? entry : normalizeCommentText(entry.comment)).trim();
  if (!comment) return false;
  const { baseComment } = stripIsolationPrefix(comment);
  return (
    comment.startsWith(AGENT_META_ENTRY_PREFIX) ||
    baseComment.startsWith(AGENT_META_ENTRY_PREFIX)
  );
}

export const isAgentInternalEntry = isProtectedAgentEntry;

/** Explicit isolation key carried by an entry (canonical prefix, else raw), or `null`. */
export function getEntryIsolationKey(
  entry: Pick<WorldbookEntryRecord, 'comment' | 'raw'>,
): string | null {
  const comment = normalizeCommentText(entry.comment).trim();
  const { isolationKey } = stripIsolationPrefix(comment);
  if (isolationKey !== null) return isolationKey;
  const raw = isPlainRecord(entry.raw) ? entry.raw : null;
  if (raw && typeof raw['udbIsolationKey'] === 'string' && raw['udbIsolationKey'].trim().length > 0) {
    return raw['udbIsolationKey'].trim();
  }
  return null;
}

function baseCommentOf(entry: Pick<WorldbookEntryRecord, 'comment'> | string): { comment: string; baseComment: string } {
  const comment = (typeof entry === 'string' ? entry : normalizeCommentText(entry.comment)).trim();
  const { baseComment } = stripIsolationPrefix(comment);
  return { comment, baseComment: baseComment.trim() };
}

/** Outline-table entry under canonical, bare, or legacy `TavernDB-ACU-<iso>-` naming. */
export function isOutlineTableEntry(entry: Pick<WorldbookEntryRecord, 'comment'> | string): boolean {
  const { comment, baseComment } = baseCommentOf(entry);
  const matches = (text: string): boolean =>
    text === OUTLINE_TABLE_ENTRY_COMMENT || /^TavernDB-ACU-[^-]+-OutlineTable$/.test(text);
  return matches(comment) || matches(baseComment);
}

/** Summary-index (`纪要索引`) entry under canonical, bare, or legacy naming. */
export function isSummaryIndexEntry(entry: Pick<WorldbookEntryRecord, 'comment'> | string): boolean {
  const { comment, baseComment } = baseCommentOf(entry);
  const matches = (text: string): boolean =>
    text === SUMMARY_INDEX_ENTRY_COMMENT || /^TavernDB-ACU-[^-]+-CustomExport-纪要索引$/.test(text);
  return matches(comment) || matches(baseComment);
}

function containsBlockedEnglishToken(lowerName: string): boolean {
  for (const token of BLOCKED_ENTRY_ENGLISH_TOKENS) {
    let from = 0;
    for (;;) {
      const idx = lowerName.indexOf(token, from);
      if (idx < 0) break;
      const before = idx > 0 ? lowerName[idx - 1]! : '';
      const afterIdx = idx + token.length;
      const after = afterIdx < lowerName.length ? lowerName[afterIdx]! : '';
      const beforeIsLetter = before >= 'a' && before <= 'z';
      const afterIsLetter = after >= 'a' && after <= 'z';
      if (!beforeIsLetter && !afterIsLetter) return true;
      from = idx + 1;
    }
  }
  return false;
}

/**
 * Legacy `isEntryBlocked_ACU`: entry-name block words mean "do not send by
 * default". Chinese keywords match by substring; English keywords match as
 * whole words only (so `Scott`/`Escort`/`cottage`/`Ruler` stay unblocked).
 * An explicit user selection of the entry overrides the block (see
 * `isEntryExplicitlySelected`); "untouched panel" defaults do not.
 */
export function isWorldbookEntryBlockedByDefault(
  entry: Pick<WorldbookEntryRecord, 'comment'> | string,
): boolean {
  const { baseComment } = baseCommentOf(entry);
  const cleaned = stripSkillMeta(stripTakeoverMetaStrict(baseComment));
  if (!cleaned) return false;
  if (BLOCKED_ENTRY_CHINESE_KEYWORDS.some(keyword => cleaned.includes(keyword))) return true;
  return containsBlockedEnglishToken(cleaned.toLowerCase());
}

export const isEntryBlockedByDefault = isWorldbookEntryBlockedByDefault;

/**
 * Whether the user explicitly selected this entry in `enabledEntriesByBook`.
 * A non-empty list containing the uid counts; a missing/empty list (the
 * untouched-panel default) does NOT count as an explicit selection.
 */
export function isEntryExplicitlySelected(
  enabledEntriesByBook: Readonly<Record<string, readonly (number | string)[]>> | undefined | null,
  bookName: string,
  uid: number | string,
): boolean {
  if (!enabledEntriesByBook || typeof enabledEntriesByBook !== 'object') return false;
  const target = String(uid ?? '').trim();
  if (!target) return false;
  const trimmedBook = String(bookName ?? '').trim();
  for (const key of Object.keys(enabledEntriesByBook)) {
    if (key.trim() !== trimmedBook) continue;
    const list = enabledEntriesByBook[key];
    if (!Array.isArray(list)) continue;
    if (list.some(item => String(item ?? '').trim() === target)) return true;
  }
  return false;
}

/**
 * Determines whether a worldbook entry was generated/managed by UnbirthDB.
 * Recognises (after canonical isolation stripping):
 * - `TavernDB-ACU-` table entries, INCLUDING `TavernDB-ACU-Agent*` internal
 *   entries (config/snapshot/final-greenlights) — except `AgentGreenlight*`,
 *   which legacy explicitly classifies as not DB-generated (they are still
 *   protected Agent entries via `isProtectedAgentEntry`);
 * - bare legacy summary/person rows `总结条目*` / `小总结条目*` / `重要人物条目*`
 *   (bare TT: no `raw` flag is ever written, so comment text is the identity);
 * - vnext `udb-table-` comment/key markers and `raw.udbManaged`/`acuManaged`.
 * `外部导入-` user imports are never DB-generated.
 *
 * Isolation prefix matching supports both canonical `ACU-[${iso}]-` and legacy
 * `TavernDB-ACU-${iso}-`. When `isolationKey === ''`, explicitly returns `false`
 * for any entry carrying an isolation prefix or non-empty `raw.udbIsolationKey`.
 * When `isolationKey === undefined`, any isolation scope matches.
 */
export function isDatabaseGeneratedEntry(
  entry: Pick<WorldbookEntryRecord, 'comment' | 'keys' | 'raw'>,
  isolationKey?: string,
): boolean {
  const comment = normalizeCommentText(entry.comment).trim();
  const keys = Array.isArray(entry.keys) ? entry.keys : [];
  const raw = isPlainRecord(entry.raw) ? entry.raw : null;

  const { isolationKey: parsedIsoPrefix, baseComment } = stripIsolationPrefix(comment);

  // Never treat external imports as DB-generated (legacy import guard).
  if (
    comment.startsWith(EXTERNAL_IMPORT_ENTRY_PREFIX) ||
    baseComment.startsWith(EXTERNAL_IMPORT_ENTRY_PREFIX)
  ) {
    return false;
  }

  // Legacy greenlight exception: AgentGreenlight* is protected-but-not-DB-generated.
  if (
    comment.startsWith(AGENT_GREENLIGHT_ENTRY_PREFIX) ||
    baseComment.startsWith(AGENT_GREENLIGHT_ENTRY_PREFIX)
  ) {
    return false;
  }

  const hasLegacyPrefix =
    DB_GENERATED_ENTRY_PREFIXES.some(prefix => comment.startsWith(prefix) || baseComment.startsWith(prefix)) ||
    LEGACY_DB_GENERATED_COMMENT_PREFIXES.some(
      prefix => comment.startsWith(prefix) || baseComment.startsWith(prefix),
    );
  const hasUdbCommentPrefix =
    comment.startsWith(UDB_GENERATED_KEY_PREFIX) || baseComment.startsWith(UDB_GENERATED_KEY_PREFIX);
  const hasUdbKeyPrefix = keys.some(k => typeof k === 'string' && k.trim().startsWith(UDB_GENERATED_KEY_PREFIX));
  const hasManagedFlag = raw?.udbManaged === true || raw?.acuManaged === true;

  if (!hasLegacyPrefix && !hasUdbCommentPrefix && !hasUdbKeyPrefix && !hasManagedFlag) {
    return false;
  }

  if (isolationKey === undefined) {
    return true;
  }

  const normalizedKey = isolationKey.trim();

  if (raw && typeof raw.udbIsolationKey === 'string') {
    const rawIso = raw.udbIsolationKey.trim();
    if (normalizedKey.length === 0) {
      return rawIso.length === 0 && parsedIsoPrefix === null;
    }
    return rawIso === normalizedKey;
  }

  if (normalizedKey.length > 0) {
    if (parsedIsoPrefix !== null) {
      return parsedIsoPrefix === normalizedKey;
    }
    const taggedLegacyMatch = DB_GENERATED_ENTRY_PREFIXES.some(prefix =>
      comment.startsWith(`${prefix}${normalizedKey}-`),
    );
    const taggedUdbCommentMatch = comment.startsWith(`${UDB_GENERATED_KEY_PREFIX}${normalizedKey}-`);
    const taggedUdbKeyMatch = keys.some(
      k => typeof k === 'string' && k.trim().startsWith(`${UDB_GENERATED_KEY_PREFIX}${normalizedKey}-`),
    );
    return taggedLegacyMatch || taggedUdbCommentMatch || taggedUdbKeyMatch;
  }

  // Unisolated default slot (`''`): explicitly reject any entry carrying an isolation prefix.
  if (parsedIsoPrefix !== null && parsedIsoPrefix.length > 0) {
    return false;
  }
  return true;
}
