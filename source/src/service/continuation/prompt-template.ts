import {
  ContinuationValidationError_ACU,
  createContinuationError_ACU,
  type ContinuationErrorPhase_ACU,
  type ContinuationPromptSegment_ACU,
  type ContinuationSettings_ACU,
} from './model';
import { buildDefaultContinuationOutlinePrompt_ACU } from './defaults';
import {
  buildDefaultContinuationAgentPrompts_ACU,
} from './agent/agent-defaults';

export const CONTINUATION_PROMPT_PLACEHOLDERS_ACU = [
  '$ORIGIN_INSTRUCTION', '$1',
  '$STAGE_HISTORY', '$COMPLETED_STAGE_PART', '$REPLAN_INSTRUCTION',
  '$TURN_RANGE', '$REMAINING_TURNS', '$CURRENT_STAGE', '$CURRENT_NODE',
  '$CURRENT_TURN_GOAL', '$TURN_NUMBER', '$NODE_TURN_NUMBER', '$VALIDATION_ERRORS',
  '$HISTORY_ANCHOR', '$STORY_TEXT', '$UNSETTLED_RANGE', '$AGENT_CATALOG', '$MODULE_CATALOG',
  '$TABLE_CATALOG', '$TABLE_GLOBAL', '$TABLE_CHARACTERS', '$TABLE_CHRONICLES',
  '$HOOKS_LEDGER', '$INFO_GAP', '$ACTIVE_CONSTRAINTS', '$CHRONOLOGY', '$BUDGET', '$TOOL_RESULTS',
  '$AGENT_READ_MATERIALS', '$AGENT_TASK', '$AGENT_WRITE_SCOPE', '$USER_INTENT', '$USER_REQUIREMENTS', '$OUTLINE_WINDOW',
  '$STORY_CATALOG', '$OUTLINE_STATE', '$WORLDBOOK_CATALOG', '$AGENT_READ_CATALOG',
  '$STORY_OVERVIEW', '$STORY_TAIL', '$HISTORY_UNSETTLED', '$WORLDBOOK_HITS',
  '$STORY_ARC', '$STORY_ARC_STATE', '$CURRENT_TURN_PACING', '$STAGE_WORD_BUDGET', '$PACING_CONTEXT',
  '$WEB_REFS', '$WEB_REFS_CATALOG', '$WEB_TOOL_CATALOG',
] as const;

export type ContinuationPromptPlaceholder_ACU = typeof CONTINUATION_PROMPT_PLACEHOLDERS_ACU[number];

const PLACEHOLDER_ALTERNATION_ACU = [...CONTINUATION_PROMPT_PLACEHOLDERS_ACU]
  .sort((left, right) => right.length - left.length)
  .map(token => token.replace(/[$]/g, '\\$'))
  .join('|');
export type ContinuationPromptKind_ACU = 'outline' | 'agent_main' | 'agent_arc' | 'agent_maintainer' | 'agent_mainline' | 'agent_beat' | 'agent_reviewer' | 'agent_final_reviewer' | 'agent_web_researcher' | 'agent_instruction_composer' | 'agent_requirements_maintainer';
type PlaceholderResolver_ACU = () => string | Promise<string | null | undefined> | null | undefined;

function failPrompt_ACU(code: 'CONTINUATION_ENVELOPE_INVALID' | 'CONTINUATION_PROMPT_INVALID' | 'CONTINUATION_PROMPT_EMPTY', phase: ContinuationErrorPhase_ACU, message: string, details?: Record<string, unknown>): never {
  throw new ContinuationValidationError_ACU(createContinuationError_ACU(code, phase, message, false, details));
}

export function validateContinuationPromptSegments_ACU(value: unknown, phase: ContinuationErrorPhase_ACU, errorCode: 'CONTINUATION_ENVELOPE_INVALID' | 'CONTINUATION_PROMPT_INVALID' = 'CONTINUATION_PROMPT_INVALID'): ContinuationPromptSegment_ACU[] {
  if (!Array.isArray(value)) failPrompt_ACU(errorCode, phase, '提示词必须是数组');
  const result = value.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) failPrompt_ACU(errorCode, phase, '提示词段必须是对象', { index });
    const segment = raw as Record<string, unknown>;
    if (Object.keys(segment).some(key => !['role', 'content', 'enabled', 'deletable', 'pinned'].includes(key))) failPrompt_ACU(errorCode, phase, '提示词段包含未知字段', { index });
    if (!['system', 'user', 'assistant'].includes(segment.role as string) || typeof segment.content !== 'string') failPrompt_ACU(errorCode, phase, '提示词段角色或内容非法', { index });
    if (segment.enabled !== undefined && typeof segment.enabled !== 'boolean') failPrompt_ACU(errorCode, phase, '提示词段 enabled 非法', { index });
    if (segment.deletable !== undefined && typeof segment.deletable !== 'boolean') failPrompt_ACU(errorCode, phase, '提示词段 deletable 非法', { index });
    if (segment.pinned !== undefined && typeof segment.pinned !== 'boolean') failPrompt_ACU(errorCode, phase, '提示词段 pinned 非法', { index });
    if (!segment.content.trim()) failPrompt_ACU(errorCode, phase, '提示词段内容不能为空', { index });
    return { role: segment.role, content: segment.content, ...(segment.enabled === undefined ? {} : { enabled: segment.enabled }), ...(segment.deletable === undefined ? {} : { deletable: segment.deletable }), ...(segment.pinned === undefined ? {} : { pinned: segment.pinned }) } as ContinuationPromptSegment_ACU;
  });
  if (!result.length) failPrompt_ACU(errorCode, phase, '提示词不能为空');
  return result;
}

export async function renderContinuationPrompt_ACU(segments: unknown, resolvers: Partial<Record<ContinuationPromptPlaceholder_ACU, PlaceholderResolver_ACU>>, phase: ContinuationErrorPhase_ACU): Promise<{ messages: Array<{ role: string; content: string }>; usedPlaceholders: ContinuationPromptPlaceholder_ACU[] }> {
  const validated = validateContinuationPromptSegments_ACU(segments, phase);
  const enabledSegments = validated.filter(segment => segment.enabled !== false);
  if (!enabledSegments.length) failPrompt_ACU('CONTINUATION_PROMPT_EMPTY', phase, '提示词至少需要一个启用段');
  const matched = new Set<string>();
  for (const segment of enabledSegments) {
    for (const hit of segment.content.matchAll(new RegExp(PLACEHOLDER_ALTERNATION_ACU, 'g'))) matched.add(hit[0]);
  }
  const usedPlaceholders = CONTINUATION_PROMPT_PLACEHOLDERS_ACU.filter(token => matched.has(token));
  const values = new Map<ContinuationPromptPlaceholder_ACU, string>();
  for (const token of usedPlaceholders) values.set(token, String(await resolvers[token]?.() ?? ''));
  const tokenPattern = new RegExp(PLACEHOLDER_ALTERNATION_ACU, 'g');
  return { usedPlaceholders, messages: enabledSegments.map(segment => ({ role: segment.role, content: segment.content.replace(tokenPattern, token => values.get(token as ContinuationPromptPlaceholder_ACU) ?? '') })) };
}

export function restoreContinuationPromptDefault_ACU(settings: ContinuationSettings_ACU, kind: ContinuationPromptKind_ACU): ContinuationSettings_ACU {
  if (kind === 'outline') return { ...settings, outlinePrompt: buildDefaultContinuationOutlinePrompt_ACU() };
  const agentPrompts = { ...settings.agentPrompts };
  const key: Record<Exclude<ContinuationPromptKind_ACU, 'outline'>, keyof typeof agentPrompts> = {
    agent_main: 'main', agent_arc: 'arcArchitect', agent_maintainer: 'maintainer',
    agent_mainline: 'mainlinePlanner', agent_beat: 'beatPlanner', agent_reviewer: 'reviewer',
    agent_final_reviewer: 'finalReviewer', agent_web_researcher: 'webResearcher',
    agent_instruction_composer: 'instructionComposer', agent_requirements_maintainer: 'requirementsMaintainer',
  };
  agentPrompts[key[kind]] = buildDefaultContinuationAgentPrompts_ACU()[key[kind]];
  return { ...settings, agentPrompts };
}
