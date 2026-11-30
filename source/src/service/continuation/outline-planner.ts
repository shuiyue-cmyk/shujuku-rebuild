import { USER_PREFILL_CONTENT_ACU } from '../../shared/user-prefill.js';
import { callContinuationInternalAi_ACU, CONTINUATION_ROLE_OUTPUT_TOKEN_FLOORS_ACU, type ContinuationInternalAiCallOptions_ACU } from './internal-ai-call';
import { normalizeContinuationInternalAiRetryLimit_ACU } from './defaults';
import { resolveContinuationAgentApiPreset_ACU, type ContinuationApiPresetDependencies_ACU, type ContinuationResolvedApiPreset_ACU } from './api-preset';
import {
  describeStageTempo_ACU,
  listStageOutlineTurns_ACU,
  resolveContinuationTurnRange_ACU,
  validateEditedStageOutline_ACU,
  validateGeneratedStageOutlineDraft_ACU,
  validateReplannedStageOutline_ACU,
  validateReplannedStageOutlineDraft_ACU,
  validateStageOutlinePacing_ACU,
  type OutlineMissingField_ACU,
  type StageOutlinePacingContext_ACU,
  type StageOutlineValidation_ACU,
} from './outline-schema';
import { applyOutlineFixes_ACU, buildStageOutlineFromTags_ACU, parseOutlineFixes_ACU, parseOutlineTags_ACU, spliceOutlineWithCompletedPrefix_ACU } from './outline-tags';
import { renderContinuationPrompt_ACU, type ContinuationPromptPlaceholder_ACU } from './prompt-template';
import {
  ContinuationValidationError_ACU,
  createContinuationError_ACU,
  type ContinuationError_ACU,
  type ContinuationInternalAiRequestIdentity_ACU,
  type ContinuationReplanConstraints_ACU,
  type ContinuationRevisionReason_ACU,
  type ContinuationSettings_ACU,
  type StageOutline_ACU,
  type StageRevision_ACU,
} from './model';

export interface ContinuationOutlinePlanningRequest_ACU {
  settings: ContinuationSettings_ACU;
  reason: ContinuationRevisionReason_ACU;
  createInternalRequestIdentity: (attempt: number) => ContinuationInternalAiRequestIdentity_ACU & { source: 'outline' };
  isInternalRequestCurrent: (identity: ContinuationInternalAiRequestIdentity_ACU) => boolean;
  allocateId: (prefix: string) => string;
  replanInstruction?: string;
  replanConstraints?: ContinuationReplanConstraints_ACU;
  pacingContext?: StageOutlinePacingContext_ACU;
  resolvers?: Partial<Record<ContinuationPromptPlaceholder_ACU, () => string | Promise<string | null | undefined> | null | undefined>>;
  signal?: AbortSignal | null;
}

export interface ContinuationOutlinePlanningResult_ACU {
  outline: StageOutline_ACU;
  attempts: number;
  repairRounds: number;
  inferredFields: number;
  apiPreset: Pick<ContinuationResolvedApiPreset_ACU, 'presetName' | 'source' | 'reason'>;
  requiresReview: boolean;
}

export const CONTINUATION_OUTLINE_REPAIR_ROUNDS_ACU = 2;

export interface ContinuationOutlinePlannerDependencies_ACU {
  resolveApiPreset: typeof resolveContinuationAgentApiPreset_ACU;
  callInternalAi: (messages: Array<{ role: string; content: string }>, preset: ContinuationResolvedApiPreset_ACU, identity: ContinuationInternalAiRequestIdentity_ACU, signal?: AbortSignal | null, options?: ContinuationInternalAiCallOptions_ACU) => Promise<string | null>;
  wait?: (ms: number) => Promise<void>;
}

const defaultDependencies_ACU: ContinuationOutlinePlannerDependencies_ACU = {
  resolveApiPreset: resolveContinuationAgentApiPreset_ACU,
  callInternalAi: callContinuationInternalAi_ACU,
  wait: ms => new Promise(resolve => setTimeout(resolve, ms)),
};

function toPlannerError_ACU(error: unknown): ContinuationError_ACU {
  if (error instanceof ContinuationValidationError_ACU) return error.error;
  return createContinuationError_ACU('CONTINUATION_INTERNAL_AI_REQUEST_FAILED', 'outline_call', '阶段大纲内部 AI 调用失败', true);
}

function compactValidationError_ACU(error: ContinuationError_ACU): string {
  const base = `${error.code}@${error.phase}: ${error.message}`;
  if (!error.details || !Object.keys(error.details).length) return base;
  try {
    return `${base}（${JSON.stringify(error.details)}）`;
  } catch {
    return base;
  }
}

export function renderContinuationTurnRange_ACU(range: { min: number; max: number }, constraints?: ContinuationReplanConstraints_ACU): string {
  const total = `本阶段总轮数（全部 <turn> 的数量）必须在 ${range.min} 到 ${range.max} 之间。`;
  if (!constraints || constraints.completedTurns <= 0) return total;
  const completed = constraints.completedTurns;
  const remainingMin = Math.max(1, range.min - completed);
  const remainingMax = range.max - completed;
  if (remainingMax < remainingMin) {
    return `${total}已完成 ${completed} 轮不可改动，剩余轮数额度不足（最多还能规划 ${Math.max(0, remainingMax)} 轮），当前阶段无法在范围内继续扩展。`;
  }
  return `${total}其中已完成 ${completed} 轮不可改动；你只规划剩余轮次，剩余的 <turn> 数量必须在 ${remainingMin} 到 ${remainingMax} 之间（拼接后总轮数才会落在范围内）。`;
}

const CONTINUATION_TURN_WORD_ESTIMATE_ACU = 1000;

export function renderContinuationStageWordBudget_ACU(range: { min: number; max: number }, constraints?: ContinuationReplanConstraints_ACU): string {
  const completed = constraints ? Math.max(0, constraints.completedTurns) : 0;
  const planningMin = Math.max(1, range.min - completed);
  const planningMax = Math.max(planningMin, range.max - completed);
  const lowWords = planningMin * CONTINUATION_TURN_WORD_ESTIMATE_ACU;
  const highWords = planningMax * CONTINUATION_TURN_WORD_ESTIMATE_ACU;
  const scope = completed > 0
    ? `本次你要规划 ${planningMin} 到 ${planningMax} 轮剩余轮次`
    : `本阶段有 ${planningMin} 到 ${planningMax} 轮`;
  return `${scope}，正文模型每轮只写 800-1200 字（按 ${CONTINUATION_TURN_WORD_ESTIMATE_ACU} 字估算），也就是说这些轮次加起来一共只有大约 ${lowWords} 到 ${highWords} 字的篇幅。`;
}

export function renderContinuationPacingContext_ACU(context: StageOutlinePacingContext_ACU, maxConsecutivePressureTurns: number): string {
  const limit = Number.isFinite(maxConsecutivePressureTurns) ? Math.max(0, Math.trunc(maxConsecutivePressureTurns)) : 0;
  const streak = Math.max(0, Math.trunc(context.leadingPressureStreak));
  const lines: string[] = [];
  lines.push(context.previousTempo === null
    ? '这是本次续写任务的第一个阶段，前面没有任何已写剧情。'
    : `上一阶段的节奏形态是 ${describeStageTempo_ACU(context.previousTempo)}。`);
  lines.push(streak > 0
    ? `截至目前，故事已经连续 ${streak} 轮没有出现低压轮（setup / cooldown）。`
    : '截至目前，最近写完的一轮是低压轮，读者刚喘过一口气。');
  if (context.previousTempo === 'surge') {
    lines.push('因为上一阶段是高压型，本阶段的 <stage_tempo> 只能选 aftermath 或 mixed，不能再选 surge——这是上一段整段高压的代价。');
  } else {
    lines.push('本阶段的 <stage_tempo> 四档都可以选，选哪一档取决于总纲里本卷台阶推进到了哪一步。');
  }
  if (limit > 0) {
    const remaining = Math.max(0, limit - streak);
    lines.push(streak >= limit
      ? `连续高压轮上限是 ${limit} 轮，已经用满：除非本阶段选 surge，否则本阶段第一轮必须是 setup 或 cooldown。`
      : `连续高压轮上限是 ${limit} 轮（surge 阶段豁免这条），本阶段开头最多还能接着写 ${remaining} 轮高压。`);
  }
  return lines.join('\n');
}

const MISSING_FIELD_LABELS_ACU: Record<OutlineMissingField_ACU['field'], string> = {
  pacing: 'pacing（setup / pressure / turn / cooldown）',
  function: 'function（daily_bond / daily_world / recovery / preparation / training / economy / side_thread / conflict / reveal / payoff / transition）',
  mainlineDelta: 'mainline（hold / micro / step / milestone）',
  timeAdvance: 'time（continuous / same_day / overnight / days / weeks / months / years）',
  timeAnchor: 'anchor（time 为 weeks / months / years 时的相对时间锚，如「入城后的第七天」）',
  tempo: 'tempo（buildup / mixed / surge / aftermath）',
  role: 'role（setup / development / escalation / turn / payoff / aftermath）',
};

const FIX_ATTRIBUTE_NAMES_ACU: Record<OutlineMissingField_ACU['field'], string> = {
  pacing: 'pacing',
  function: 'function',
  mainlineDelta: 'mainline',
  timeAdvance: 'time',
  timeAnchor: 'anchor',
  tempo: 'tempo',
  role: 'role',
};

export function renderOutlineRepairRequest_ACU(missing: readonly OutlineMissingField_ACU[], prefixNodeCount: number): string {
  const grouped = new Map<string, { node: number | null; turn: number | null; goalHead: string; fields: OutlineMissingField_ACU[] }>();
  for (const item of missing) {
    const node = item.nodeIndex === null ? null : item.nodeIndex - prefixNodeCount + 1;
    const turn = item.turnIndex === null ? null : item.turnIndex + 1;
    const key = node === null ? 'stage' : `${node}:${turn}`;
    const bucket = grouped.get(key) ?? { node, turn, goalHead: item.goalHead, fields: [] };
    bucket.fields.push(item);
    grouped.set(key, bucket);
  }
  const lines: string[] = ['你上一份大纲的结构已被接受，只有下列标记缺失或不是合法枚举值。只需补这些标记，不要重发整份大纲，不要改动任何 goal 正文：'];
  const examples: string[] = [];
  for (const bucket of grouped.values()) {
    const fieldText = bucket.fields.map(item => {
      const label = MISSING_FIELD_LABELS_ACU[item.field];
      return item.actual === undefined ? `缺 ${label}` : `${label} 写成了「${String(item.actual)}」`;
    }).join('；');
    if (bucket.node === null) {
      lines.push(`- 阶段级：${fieldText}`);
      examples.push(`<fix stage ${bucket.fields.map(item => `${FIX_ATTRIBUTE_NAMES_ACU[item.field]}="…"`).join(' ')}/>`);
    } else {
      lines.push(`- 节点${bucket.node} 第${bucket.turn}轮（「${bucket.goalHead}」）：${fieldText}`);
      examples.push(`<fix node="${bucket.node}" turn="${bucket.turn}" ${bucket.fields.map(item => `${FIX_ATTRIBUTE_NAMES_ACU[item.field]}="…"`).join(' ')}/>`);
    }
  }
  lines.push('回复格式，每条一行，只填标准枚举值：');
  lines.push(...[...new Set(examples)]);
  lines.push('例：<fix node="1" turn="2" function="daily_bond" time="overnight"/>');
  return lines.join('\n');
}

export function renderOutlineRetryRequest_ACU(error: ContinuationError_ACU): string {
  return [
    '上次输出未通过校验，请按下列错误修正后重新输出完整标签（只输出标签，不要 <think>、不要 JSON）。',
    compactValidationError_ACU(error),
    '每个 <turn> 的写法示例：',
    '<turn pacing="setup" function="daily_bond" mainline="hold" time="overnight">两人在灶前分工做晚饭，她第一次把咸淡交给他决定</turn>',
    '<turn pacing="pressure" function="conflict" mainline="step" time="continuous">守卫在城门盘查信物，主角被迫交出一半银两换取放行</turn>',
    '阶段级标签示例：<stage_tempo>mixed</stage_tempo> <stage_role>development</stage_role>',
  ].join('\n');
}

function missingFieldError_ACU(missing: readonly OutlineMissingField_ACU[]): ContinuationValidationError_ACU {
  const hard = missing.filter(item => !item.defaulted);
  const first = hard[0];
  const where = first.nodeIndex === null ? 'outline' : `nodes[${first.nodeIndex}].turns[${first.turnIndex}]`;
  return new ContinuationValidationError_ACU(createContinuationError_ACU(
    'CONTINUATION_OUTLINE_FIELD_MISSING',
    'outline_validate',
    `${MISSING_FIELD_LABELS_ACU[first.field]} 缺失或非法且无法安全补全：${where}${first.actual === undefined ? '' : `（写成了「${String(first.actual)}」）`}。每个 <turn> 都必须带合法的 pacing，阶段必须带合法的 <stage_tempo>`,
    false,
    { path: `${where}.${first.field}`, actual: first.actual, hardMissing: hard.length },
  ));
}

function isRetryableOutlineError_ACU(error: ContinuationError_ACU): boolean {
  if (error.code === 'CONTINUATION_INTERNAL_AI_REQUEST_FAILED' || error.code === 'CONTINUATION_OUTLINE_JSON_INVALID') return true;
  if (error.phase === 'outline_validate') return true;
  return error.code === 'CONTINUATION_REPLAN_COMPLETED_PREFIX_CHANGED'
    || error.code === 'CONTINUATION_REPLAN_REMAINING_TURNS_MISMATCH';
}


export class ContinuationOutlinePlanner_ACU {
  constructor(private readonly dependencies: ContinuationOutlinePlannerDependencies_ACU = defaultDependencies_ACU) {}

  async plan(request: ContinuationOutlinePlanningRequest_ACU, apiDependencies?: ContinuationApiPresetDependencies_ACU): Promise<ContinuationOutlinePlanningResult_ACU> {
    const range = resolveContinuationTurnRange_ACU(request.settings.stageSize, request.settings.customTurnMin ?? undefined, request.settings.customTurnMax ?? undefined);
    const preset = this.dependencies.resolveApiPreset(request.settings, 'outline', request.reason === 'manual_replan' ? 'replan' : 'outline_call', apiDependencies);
    const retries = normalizeContinuationInternalAiRetryLimit_ACU(request.settings.internalAiRetryLimit);
    const pacingContext: StageOutlinePacingContext_ACU = request.pacingContext ?? { previousTempo: null, leadingPressureStreak: 0 };
    let lastError: ContinuationError_ACU | null = null;
    const resolvers = { ...request.resolvers };
    resolvers.$TURN_RANGE = () => renderContinuationTurnRange_ACU(range, request.replanConstraints);
    resolvers.$STAGE_WORD_BUDGET = () => renderContinuationStageWordBudget_ACU(range, request.replanConstraints);
    resolvers.$PACING_CONTEXT = () => renderContinuationPacingContext_ACU(pacingContext, request.settings.maxConsecutivePressureTurns);
    const rendered = await renderContinuationPrompt_ACU(request.settings.outlinePrompt, resolvers, request.reason === 'manual_replan' ? 'replan' : 'outline_prompt');
    const trailingPrefill = rendered.messages[rendered.messages.length - 1]?.content === USER_PREFILL_CONTENT_ACU ? rendered.messages.pop() : undefined;
    const renderedBlob = rendered.messages.map(message => message.content).join('\n');
    const injected: string[] = [];
    const storyArc = resolvers.$STORY_ARC ? String(await resolvers.$STORY_ARC() ?? '').trim() : '';
    const enabledOutline = resolvers.$OUTLINE_WINDOW ? String(await resolvers.$OUTLINE_WINDOW() ?? '').trim() : '';
    if (storyArc && !renderedBlob.includes(storyArc)) injected.push(`【当前故事总纲】\n${storyArc}`);
    if (enabledOutline && !renderedBlob.includes(enabledOutline)) injected.push(`【当前启用的阶段大纲】\n${enabledOutline}`);
    if (injected.length) rendered.messages.push({ role: 'user', content: injected.join('\n\n') });
    const transcript: Array<{ role: string; content: string }> = [];
    let lastRaw = '';

    let repairRounds = 0;
    const constraints = request.replanConstraints;
    const callModel = async (attempt: number, messages: Array<{ role: string; content: string }>): Promise<string> => {
      const identity = request.createInternalRequestIdentity(attempt);
      const isCurrent = request.isInternalRequestCurrent;
      if (!isCurrent(identity)) {
        throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'outline_call', '阶段大纲内部请求已失效', false));
      }
      const raw = await this.dependencies.callInternalAi(trailingPrefill ? [...messages, trailingPrefill] : messages, preset, identity, request.signal ?? null, {
        promptCacheEnabled: request.settings.promptCacheEnabled,
        cacheScope: 'outline',
        minOutputTokens: CONTINUATION_ROLE_OUTPUT_TOKEN_FLOORS_ACU.outline,
      });
      if (!isCurrent(identity)) {
        throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'outline_call', '阶段大纲内部结果已失效', false));
      }
      return String(raw ?? '');
    };
    const buildFromRaw = (raw: string): StageOutline_ACU => buildStageOutlineFromTags_ACU(parseOutlineTags_ACU(raw), request.allocateId, constraints ? {
      title: constraints.previousOutline.title,
      goal: constraints.previousOutline.goal,
      tempo: constraints.previousOutline.tempo,
      role: constraints.previousOutline.role,
      timeSpanGoal: constraints.previousOutline.timeSpanGoal,
    } : undefined);
    const validateDraft = (planned: StageOutline_ACU): { validation: StageOutlineValidation_ACU; prefixNodeCount: number } => {
      const candidate = constraints ? spliceOutlineWithCompletedPrefix_ACU(constraints.previousOutline, constraints.completedTurns, planned) : planned;
      const validation = constraints
        ? validateReplannedStageOutlineDraft_ACU(candidate, range, { ...constraints, expectedRemainingTurns: candidate.totalTurns - constraints.completedTurns })
        : validateGeneratedStageOutlineDraft_ACU(candidate, range);
      return { validation, prefixNodeCount: candidate.nodes.length - planned.nodes.length };
    };

    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        lastRaw = await callModel(attempt, [...rendered.messages, ...transcript]);
        let planned = buildFromRaw(lastRaw);
        let { validation, prefixNodeCount } = validateDraft(planned);
        const repairTranscript: Array<{ role: string; content: string }> = [{ role: 'assistant', content: lastRaw.trim() || '(空输出)' }];
        for (let round = 0; round < CONTINUATION_OUTLINE_REPAIR_ROUNDS_ACU && validation.missing.length; round += 1) {
          repairTranscript.push({ role: 'user', content: renderOutlineRepairRequest_ACU(validation.missing, prefixNodeCount) });
          repairRounds += 1;
          const reply = await callModel(attempt, [...rendered.messages, ...transcript, ...repairTranscript]);
          repairTranscript.push({ role: 'assistant', content: reply.trim() || '(空输出)' });
          const fixes = parseOutlineFixes_ACU(reply);
          if (fixes.length) {
            planned = applyOutlineFixes_ACU(planned, fixes);
          } else if (/<node(\s[^>]*)?>/i.test(reply)) {
            lastRaw = reply;
            planned = buildFromRaw(reply);
          } else {
            break;
          }
          ({ validation, prefixNodeCount } = validateDraft(planned));
        }
        if (validation.missing.some(item => !item.defaulted)) throw missingFieldError_ACU(validation.missing);
        const outline = validation.outline;
        validateStageOutlinePacing_ACU(listStageOutlineTurns_ACU(outline), {
          tempo: outline.tempo,
          previousTempo: pacingContext.previousTempo,
          leadingPressureStreak: pacingContext.leadingPressureStreak,
          maxConsecutivePressureTurns: request.settings.maxConsecutivePressureTurns,
          skipTurns: constraints ? constraints.completedTurns : 0,
        });
        return {
          outline,
          attempts: attempt + 1,
          repairRounds,
          inferredFields: validation.missing.length,
          apiPreset: { presetName: preset.presetName, source: preset.source, reason: preset.reason },
          requiresReview: request.settings.outlinePreview,
        };
      } catch (error) {
        lastError = toPlannerError_ACU(error);
        if (!isRetryableOutlineError_ACU(lastError)) throw error;
        if (lastError.code === 'CONTINUATION_INTERNAL_AI_REQUEST_FAILED') {
          if (attempt < retries) {
            const wait = this.dependencies.wait ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
            await wait(Math.max(0, request.settings.retryDelaySeconds) * 1000);
          }
          continue;
        }
        if (attempt < retries) {
          transcript.push({ role: 'assistant', content: lastRaw.trim() || '(空输出)' });
          transcript.push({ role: 'user', content: renderOutlineRetryRequest_ACU(lastError) });
        }
      }
    }

    throw new ContinuationValidationError_ACU(createContinuationError_ACU(
      'CONTINUATION_OUTLINE_RETRY_EXHAUSTED',
      lastError?.phase ?? 'outline_call',
      '阶段大纲生成重试次数已耗尽',
      false,
      { attempts: retries + 1, lastErrorCode: lastError?.code ?? 'CONTINUATION_INTERNAL_AI_REQUEST_FAILED' },
    ));
  }
}

export function createPlannedStageRevision_ACU(outline: StageOutline_ACU, revision: number, reason: ContinuationRevisionReason_ACU, replanInstruction = '', createdAt = Date.now()): StageRevision_ACU {
  return { revision, createdAt, reason, replanInstruction, frozen: false, outline };
}

export function acceptPlannedStageRevision_ACU(revision: StageRevision_ACU, settings: ContinuationSettings_ACU, replanConstraints?: ContinuationReplanConstraints_ACU): StageRevision_ACU {
  if (revision.frozen) {
    throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_REVISION_FROZEN', 'replan', '已冻结的阶段 revision 不可编辑', false));
  }
  const range = resolveContinuationTurnRange_ACU(settings.stageSize, settings.customTurnMin ?? undefined, settings.customTurnMax ?? undefined);
  const outline = replanConstraints
    ? validateReplannedStageOutline_ACU(revision.outline, range, replanConstraints)
    : validateEditedStageOutline_ACU(revision.outline, range);
  return freezePlannedStageRevision_ACU({ ...revision, outline });
}

export function freezePlannedStageRevision_ACU(revision: StageRevision_ACU): StageRevision_ACU {
  return { ...revision, frozen: true, outline: { ...revision.outline, nodes: revision.outline.nodes.map(node => ({ ...node, turns: node.turns.map(turn => ({ ...turn })) })) } };
}
