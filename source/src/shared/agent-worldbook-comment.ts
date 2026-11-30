
export const AGENT_TAKEOVER_META_START_ACU = 'ACU_AGENT_WORLDBOOK_TAKEOVER_META_START';
export const AGENT_TAKEOVER_META_END_ACU = 'ACU_AGENT_WORLDBOOK_TAKEOVER_META_END';
export const ACU_SKILL_META_START_ACU = 'ACU_SKILL_META_START';
export const ACU_SKILL_META_END_ACU = 'ACU_SKILL_META_END';

export function createAgentTakeoverMetaPattern_ACU(): RegExp {
  return /\n?<!--\s*ACU_AGENT_WORLDBOOK_TAKEOVER_META_START\s*\n([\s\S]*?)\nACU_AGENT_WORLDBOOK_TAKEOVER_META_END\s*-->\n?/g;
}

export function createSkillMetaPattern_ACU(): RegExp {
  return /\n?<!--\s*ACU_SKILL_META_START\s*\n([\s\S]*?)\nACU_SKILL_META_END\s*-->\n?/g;
}

function normalizeCommentText_ACU(comment: unknown): string {
  return typeof comment === 'string' ? comment : '';
}

export function stripAgentTakeoverMetaBlockStrict_ACU(comment: unknown): string {
  return normalizeCommentText_ACU(comment)
    .replace(createAgentTakeoverMetaPattern_ACU(), (block, rawMeta: string) => {
      try {
        const meta = JSON.parse(rawMeta.trim()) as Record<string, unknown>;
        return meta.version === 1 && meta.kind === 'agent_worldbook_takeover' ? '\n' : block;
      } catch {
        return block;
      }
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function stripAgentTakeoverMetaBlockLoose_ACU(comment: unknown): string {
  return String(comment || '').replace(createAgentTakeoverMetaPattern_ACU(), '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function stripWorldbookSkillMetaBlockCore_ACU(comment: unknown): string {
  return normalizeCommentText_ACU(comment)
    .replace(createSkillMetaPattern_ACU(), '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function buildWorldbookEntryDisplayLabel_ACU(comment: unknown, uid: unknown): string {
  const cleaned = stripWorldbookSkillMetaBlockCore_ACU(stripAgentTakeoverMetaBlockStrict_ACU(comment))
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || `条目 ${uid}`;
}
