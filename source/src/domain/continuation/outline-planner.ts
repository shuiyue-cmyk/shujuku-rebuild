/**
 * domain/continuation/outline-planner.ts — Stage outline validation, AI response
 * parsing (JSON or structured markdown), and outline planning via IAiGateway.
 *
 * Uses the `cont-<sessionId>` namespace so scope-guard automatically resolves
 * target `'continuation'`. Zero globals, zero legacy dependencies.
 */

import type { AiChatMessage, IAiGateway } from '../contracts';
import type { ContinuationStageStatus, StageOutline } from '../m5-contracts';

export interface OutlineValidationResult {
  readonly valid: boolean;
  readonly errors: string[];
}

export class OutlineValidationError extends Error {
  readonly errors: readonly string[];
  readonly rawText: string | undefined;

  constructor(errors: readonly string[], rawText?: string, message?: string) {
    super(message ?? `Invalid continuation stage outline: ${errors.join('; ')}`);
    this.name = 'OutlineValidationError';
    this.errors = errors.slice();
    this.rawText = rawText;
  }
}

export interface PlanStageOutlineOptions {
  readonly sessionId: string;
  readonly stageIndex: number;
  readonly prompt: string;
  readonly materialsText?: string;
  readonly aiGateway: IAiGateway;
  readonly signal?: AbortSignal;
}

const VALID_STAGE_STATUSES: ReadonlySet<ContinuationStageStatus> = new Set([
  'planning',
  'awaiting_review',
  'running',
  'completed',
  'abandoned',
  'failed',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeBeats(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const beats: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed.length > 0) {
        beats.push(trimmed);
      }
    }
  }
  return beats;
}

function extractJsonCandidates(rawText: string): string[] {
  const candidates: string[] = [];
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null = fenceRegex.exec(rawText);
  while (match !== null) {
    const body = match[1]?.trim();
    if (body && body.length > 0) {
      candidates.push(body);
    }
    match = fenceRegex.exec(rawText);
  }

  const trimmed = rawText.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    candidates.push(trimmed);
  } else {
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
    }
  }

  return candidates;
}

function parseOutlineFromJsonObject(obj: Record<string, unknown>, stageIndex: number): StageOutline | null {
  const title = typeof obj.title === 'string' ? obj.title.trim() : '';
  const goal = typeof obj.goal === 'string' ? obj.goal.trim() : '';
  const beats = normalizeBeats(obj.beats);

  if (title.length === 0 && goal.length === 0 && beats.length === 0) {
    return null;
  }

  let targetTurns: number;
  const rawTurns = Object.prototype.hasOwnProperty.call(obj, 'targetTurns')
    ? obj.targetTurns
    : obj.target_turns;

  if (typeof rawTurns === 'number' && Number.isFinite(rawTurns)) {
    targetTurns = Math.trunc(rawTurns);
  } else if (typeof rawTurns === 'string' && rawTurns.trim().length > 0) {
    const parsedNum = Number(rawTurns.trim());
    targetTurns = Number.isFinite(parsedNum) ? Math.trunc(parsedNum) : beats.length;
  } else {
    targetTurns = beats.length;
  }

  const rawStatus = obj.status;
  const status: ContinuationStageStatus =
    typeof rawStatus === 'string' && VALID_STAGE_STATUSES.has(rawStatus as ContinuationStageStatus)
      ? (rawStatus as ContinuationStageStatus)
      : 'awaiting_review';

  return {
    stageIndex,
    title,
    goal,
    beats,
    targetTurns,
    status,
  };
}

function stripMarkdownEmphasis(value: string): string {
  return value.replace(/^\*\*|\*\*$/g, '').trim();
}

function parseOutlineFromMarkdown(rawText: string, stageIndex: number): StageOutline | null {
  const lines = rawText.split(/\r?\n/);
  let title = '';
  let goal = '';
  let explicitTargetTurns: number | null = null;
  const beats: string[] = [];
  const fallbackListItems: string[] = [];
  let inBeatsSection = false;

  const titleFieldRe = /^(?:\*\*)?(?:title|stage\s*title|标题|阶段标题)(?:\*\*)?\s*[:：]\s*(.+)$/i;
  const goalFieldRe = /^(?:\*\*)?(?:goal|objective|目标|阶段目标)(?:\*\*)?\s*[:：]\s*(.+)$/i;
  const turnsFieldRe = /^(?:\*\*)?(?:target\s*turns?|turns?|targetTurns|目标轮数|预计轮数|轮数)(?:\*\*)?\s*[:：]\s*(-?\d+)/i;
  const beatsHeaderRe = /^(?:#{1,6}\s*|\*\*)?(?:beats|plot\s*beats|steps|节拍|剧情节拍|步骤)(?:\*\*)?\s*[:：]?\s*$/i;
  const headingTitleRe = /^#{1,3}\s+(?:(?:stage|阶段)\s*\d*\s*[:：\-—]?\s*)?(.+)$/i;
  const bulletRe = /^(?:[-*•]|\d+[.)、])\s+(.+)$/;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }

    if (beatsHeaderRe.test(line)) {
      inBeatsSection = true;
      continue;
    }

    const titleMatch = titleFieldRe.exec(line);
    if (titleMatch && titleMatch[1]) {
      title = stripMarkdownEmphasis(titleMatch[1]);
      inBeatsSection = false;
      continue;
    }

    const goalMatch = goalFieldRe.exec(line);
    if (goalMatch && goalMatch[1]) {
      goal = stripMarkdownEmphasis(goalMatch[1]);
      inBeatsSection = false;
      continue;
    }

    const turnsMatch = turnsFieldRe.exec(line);
    if (turnsMatch && turnsMatch[1]) {
      const parsed = Number.parseInt(turnsMatch[1], 10);
      if (Number.isFinite(parsed)) {
        explicitTargetTurns = parsed;
      }
      inBeatsSection = false;
      continue;
    }

    if (line.startsWith('#')) {
      const headingMatch = headingTitleRe.exec(line);
      if (headingMatch && headingMatch[1] && title.length === 0) {
        title = stripMarkdownEmphasis(headingMatch[1]);
      }
      inBeatsSection = false;
      continue;
    }

    const bulletMatch = bulletRe.exec(line);
    if (bulletMatch && bulletMatch[1]) {
      const item = bulletMatch[1].trim();
      if (item.length > 0) {
        if (inBeatsSection) {
          beats.push(item);
        } else {
          fallbackListItems.push(item);
        }
      }
    }
  }

  const finalBeats = beats.length > 0 ? beats : fallbackListItems;
  if (title.length === 0 || finalBeats.length === 0) {
    return null;
  }

  return {
    stageIndex,
    title,
    goal,
    beats: finalBeats,
    targetTurns: explicitTargetTurns !== null ? explicitTargetTurns : finalBeats.length,
    status: 'awaiting_review',
  };
}

/**
 * Validates a `StageOutline` for structural and semantic completeness.
 */
export function validateStageOutline(outline: StageOutline): OutlineValidationResult {
  const errors: string[] = [];

  if (!Number.isInteger(outline.stageIndex) || outline.stageIndex < 0) {
    errors.push('stageIndex must be a non-negative integer');
  }
  if (typeof outline.title !== 'string' || outline.title.trim().length === 0) {
    errors.push('title must be a non-empty string');
  }
  if (typeof outline.goal !== 'string' || outline.goal.trim().length === 0) {
    errors.push('goal must be a non-empty string');
  }

  const validBeats = Array.isArray(outline.beats)
    ? outline.beats.filter((beat) => typeof beat === 'string' && beat.trim().length > 0)
    : [];
  if (validBeats.length < 1) {
    errors.push('beats must contain at least 1 non-empty entry');
  }

  if (!Number.isInteger(outline.targetTurns) || outline.targetTurns < 1) {
    errors.push('targetTurns must be an integer >= 1');
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

/**
 * Parses a `StageOutline` from either a JSON block (fenced or raw) or
 * structured markdown text. Returns `null` when no outline can be extracted.
 */
export function parseOutlineFromAiResponse(rawText: string, stageIndex: number): StageOutline | null {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    return null;
  }

  const jsonCandidates = extractJsonCandidates(rawText);
  for (const candidate of jsonCandidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isRecord(parsed)) {
        const outline = parseOutlineFromJsonObject(parsed, stageIndex);
        if (outline !== null) {
          return outline;
        }
      }
    } catch {
      // Fall through to next candidate or markdown parser.
    }
  }

  return parseOutlineFromMarkdown(rawText, stageIndex);
}

/**
 * Requests a stage outline from `aiGateway` using the `cont-<sessionId>`
 * namespace, then parses and validates the resulting `StageOutline`.
 */
export async function planContinuationStageOutline(
  options: PlanStageOutlineOptions,
): Promise<StageOutline> {
  const { sessionId, stageIndex, prompt, materialsText, aiGateway, signal } = options;

  const userSections: string[] = [];
  if (materialsText && materialsText.trim().length > 0) {
    userSections.push(`## Reference Materials\n${materialsText.trim()}`);
  }
  userSections.push(`## Planning Request (Stage ${stageIndex})\n${prompt.trim()}`);

  const messages: AiChatMessage[] = [
    {
      role: 'system',
      content: [
        'You are a structured story continuation outline planner.',
        'Respond ONLY with a JSON object containing:',
        '{ "title": string, "goal": string, "beats": string[], "targetTurns": number }',
        'Ensure title and goal are non-empty, beats has at least 1 item, and targetTurns is an integer >= 1.',
      ].join('\n'),
    },
    {
      role: 'user',
      content: userSections.join('\n\n'),
    },
  ];

  const completion = await aiGateway.complete({
    namespace: `cont-${sessionId}`,
    role: 'continuation',
    messages,
    signal,
  });

  const parsed = parseOutlineFromAiResponse(completion.content, stageIndex);
  if (parsed === null) {
    throw new OutlineValidationError(
      ['failed to parse stage outline from AI response'],
      completion.content,
    );
  }

  const validation = validateStageOutline(parsed);
  if (!validation.valid) {
    throw new OutlineValidationError(validation.errors, completion.content);
  }

  return {
    ...parsed,
    stageIndex,
    title: parsed.title.trim(),
    goal: parsed.goal.trim(),
    beats: parsed.beats.map((b) => b.trim()).filter((b) => b.length > 0),
    status: 'awaiting_review',
  };
}
