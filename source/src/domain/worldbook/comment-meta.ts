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
export const UDB_GENERATED_KEY_PREFIX = 'udb-table-';
export const EXTERNAL_IMPORT_ENTRY_PREFIX = '外部导入-';
export const AGENT_META_ENTRY_PREFIX = 'TavernDB-ACU-Agent';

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
  readonly meta: AgentTakeoverMeta | null;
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
export function embedTakeoverMeta(comment: unknown, meta: AgentTakeoverMeta): string {
  const base = stripTakeoverMetaStrict(comment);
  const payload: AgentTakeoverMeta = {
    version: 1,
    kind: 'agent_worldbook_takeover',
    originalEnabled: Boolean(meta.originalEnabled),
    originalConstant: Boolean(meta.originalConstant),
    originalKeys: meta.originalKeys.map(k => String(k)),
    takenOverAt: Number.isFinite(meta.takenOverAt) ? meta.takenOverAt : 0,
  };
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
 * Determines whether a worldbook entry was generated/managed by UnbirthDB
 * (recognizes `TavernDB-ACU-` and vnext `udb-table-` markers, while explicitly
 * excluding `外部导入-` user imports and `TavernDB-ACU-Agent*` meta entries).
 *
 * Isolation prefix matching supports both canonical `ACU-[${iso}]-` and legacy
 * `TavernDB-ACU-${iso}-`. When `isolationKey === ''`, explicitly returns `false`
 * for any entry carrying an isolation prefix or non-empty `raw.udbIsolationKey`.
 */
export function isDatabaseGeneratedEntry(
  entry: Pick<WorldbookEntryRecord, 'comment' | 'keys' | 'raw'>,
  isolationKey?: string,
): boolean {
  const comment = normalizeCommentText(entry.comment).trim();
  const keys = Array.isArray(entry.keys) ? entry.keys : [];
  const raw = isPlainRecord(entry.raw) ? entry.raw : null;

  const { isolationKey: parsedIsoPrefix, baseComment } = stripIsolationPrefix(comment);

  // Never treat external imports or Agent meta entries as DB-generated table entries.
  if (
    comment.startsWith(EXTERNAL_IMPORT_ENTRY_PREFIX) ||
    baseComment.startsWith(EXTERNAL_IMPORT_ENTRY_PREFIX) ||
    comment.startsWith(AGENT_META_ENTRY_PREFIX) ||
    baseComment.startsWith(AGENT_META_ENTRY_PREFIX)
  ) {
    return false;
  }

  const hasLegacyPrefix = DB_GENERATED_ENTRY_PREFIXES.some(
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
