
import { normalizeContinuationInternalAiRetryLimit_ACU } from '../defaults';
import { callContinuationInternalAi_ACU, callContinuationInternalAiWithRetry_ACU, CONTINUATION_ROLE_OUTPUT_TOKEN_FLOORS_ACU, type AiUsageMetadata_ACU, type ContinuationInternalAiCallOptions_ACU } from '../internal-ai-call';
import { resolveContinuationAgentApiPreset_ACU, resolveContinuationApiPreset_ACU, type ContinuationResolvedApiPreset_ACU } from '../api-preset';
import { renderContinuationPrompt_ACU } from '../prompt-template';
import {
  ContinuationValidationError_ACU,
  createContinuationError_ACU,
  type ContinuationInternalAiRequestIdentity_ACU,
  type ContinuationSettings_ACU,
} from '../model';
import { AGENT_PREFILLS_ACU } from './agent-defaults';
import { USER_PREFILL_CONTENT_ACU } from '../../../shared/user-prefill.js';
import { findAgentSubagentDefinition_ACU, renderAgentReadCatalog_ACU, renderAgentWebToolCatalog_ACU, type AgentSubagentDefinition_ACU } from './agent-catalog';
import { hasActiveStoryArc_ACU, readAgentModuleFoldState_ACU, readAgentModuleSnapshot_ACU } from './agent-module-store';
import { continuationWorkflowContractTouched_ACU } from './agent-workflow';
import type { AgentFieldPage_ACU, AgentModuleFieldReceipt_ACU, AgentModuleRevisionWindow_ACU } from './agent-module-store';
import { renderAgentUserRequirements_ACU } from './agent-user-requirements';
import {
  compactAgentProtocolError_ACU,
  mergeAgentMaintainerOutputs_ACU,
  parseAgentComposerOutput_ACU,
  parseAgentFinalReviewerOutput_ACU,
  parseAgentJsonPayload_ACU,
  parseAgentJsonPayloadDraft_ACU,
  parseAgentMaintainerOutputDraft_ACU,
  parseAgentPlannerOutput_ACU,
  parseAgentResearcherOutput_ACU,
  parseAgentResearcherToolCalls_ACU,
  parseAgentResearcherWorkingNotes_ACU,
  parseAgentReviewerOutput_ACU,
  parseAgentRequirementsMaintainerOutput_ACU,
  parseAgentSubagentToolCalls_ACU,
  parseAgentWritableToolCalls_ACU,
  renderAgentContractContinuationRequest_ACU,
  type AgentContractRejection_ACU,
} from './agent-protocol';
import {
  AGENT_ENCYCLOPEDIA_SOURCE_LABELS_ACU,
  AgentWebClient_ACU,
  enabledEncyclopediaSources_ACU,
  type AgentFetchedPage_ACU,
} from './agent-web-client';
import { buildAgentFinalReviewEvidence_ACU, type AgentFinalReviewEvidence_ACU } from './agent-final-review-context';
import { createAgentTokenCounter_ACU, measureAgentPromptTokens_ACU } from './agent-token-budget';
import {
  buildAgentWorldbookScanText_ACU,
  renderAgentStoryCatalog_ACU,
  renderAgentStoryOverview_ACU,
  renderAgentStoryTail_ACU,
  renderAgentOutlineWindow_ACU,
  renderAgentUnsettledHistory_ACU,
  resolveAgentReadToken_ACU,
  type AgentResolveContext_ACU,
} from './agent-placeholder-resolver';
import { buildEmptyAgentWorldbookSnapshot_ACU, renderAgentWorldbookBrowseCatalog_ACU, renderAgentWorldbookCatalog_ACU, renderAgentWorldbookHits_ACU } from './agent-worldbook-read';
import { renderAgentTableCatalog_ACU } from './agent-tables';
import { runAgentSearch_ACU } from './agent-search';
import {
  createAgentReadGateState_ACU,
  gateAgentReadBatch_ACU,
  resolveAgentReadBudget_ACU,
  type AgentGateItem_ACU,
  type AgentReadGateConfig_ACU,
  type AgentReadGateState_ACU,
} from './agent-read-gate';
import { AGENT_FINAL_REVIEWER_NAME_ACU, AGENT_REQUIREMENTS_MAINTAINER_NAME_ACU } from './agent-model';
import type {
  AgentComposerOutput_ACU,
  AgentDelegation_ACU,
  AgentFinalReviewerOutput_ACU,
  AgentMaintainerOutput_ACU,
  AgentMaterialCompletionState_ACU,
  AgentModuleRevisions_ACU,
  AgentPlannerOutput_ACU,
  AgentResearcherOutput_ACU,
  AgentReviewerOutput_ACU,
  AgentRunBudget_ACU,
  AgentSubagentKind_ACU,
  AgentSubagentName_ACU,
  AgentToolCall_ACU,
  AgentWebRefResolvedItem_ACU,
  AgentWebRefResolvedPatch_ACU,
  AgentWebToolCall_ACU,
  AgentWritableModule_ACU,
} from './agent-model';

export const AGENT_SUBAGENT_OVERVIEW_ROWS_ACU = {
  mainlinePlanner: 50,
  default: 100,
} as const;

export interface AgentSubagentUnresolvedIssue_ACU {
  module: AgentWritableModule_ACU;
  source: 'truncated' | 'contract_rejected';
  path: string;
  message: string;
  id?: string;
}

export interface AgentSubagentRunResult_ACU {
  agentName: string;
  kind: AgentSubagentKind_ACU;
  writes: AgentWritableModule_ACU[];
  arc: AgentMaintainerOutput_ACU | null;
  maintainer: AgentMaintainerOutput_ACU | null;
  planner: AgentPlannerOutput_ACU | null;
  reviewer: AgentReviewerOutput_ACU | null;
  researcher: AgentResearcherOutput_ACU | null;
  composer: AgentComposerOutput_ACU | null;
  requirements: string[] | null;
  completion?: Exclude<AgentMaterialCompletionState_ACU, 'legacy_unknown'>;
  moduleCompletion?: Partial<Record<AgentWritableModule_ACU, Exclude<AgentMaterialCompletionState_ACU, 'legacy_unknown'>>>;
  unresolvedIssues?: AgentSubagentUnresolvedIssue_ACU[];
  acceptedKeys?: string[];
  iterations: number;
  attempts: number;
  expandedReads: string[];
  readRevisions: AgentModuleRevisions_ACU;
  usage: AiUsageMetadata_ACU | null;
  usedFieldWrites?: boolean;
}

export interface AgentSubagentRunInput_ACU {
  delegation: AgentDelegation_ACU;
  settings: ContinuationSettings_ACU;
  resolveContext: AgentResolveContext_ACU;
  budget: AgentRunBudget_ACU;
  preset: ContinuationResolvedApiPreset_ACU;
  createIdentity: (agentName: string, attempt: number) => ContinuationInternalAiRequestIdentity_ACU;
  isCurrent: (identity: ContinuationInternalAiRequestIdentity_ACU) => boolean;
  signal?: AbortSignal | null;
  targetModules?: readonly AgentWritableModule_ACU[];
  writeSql?: (input: { role: AgentSubagentName_ACU; sql: string; resolvePage: (handle: string) => AgentFieldPage_ACU | null; isCurrent?: () => boolean; revisionWindow?: AgentModuleRevisionWindow_ACU }) => Promise<AgentModuleFieldReceipt_ACU>;
}

export interface AgentFinalReviewRunInput_ACU {
  settings: ContinuationSettings_ACU;
  resolveContext: AgentResolveContext_ACU;
  candidateInstruction: string;
  currentUserInput: string;
  planningSummary?: string;
  createIdentity: (agentName: string, attempt: number) => ContinuationInternalAiRequestIdentity_ACU;
  isCurrent: (identity: ContinuationInternalAiRequestIdentity_ACU) => boolean;
  signal?: AbortSignal | null;
}

export interface AgentFinalReviewRunResult_ACU {
  output: AgentFinalReviewerOutput_ACU;
  evidence: AgentFinalReviewEvidence_ACU;
  iterations: number;
  attempts: number;
  toolRounds: number;
  readTokens: number;
  expandedReads: string[];
  readRevisions: AgentModuleRevisions_ACU;
  usage: AiUsageMetadata_ACU | null;
}

export interface AgentSubagentRuntimeDependencies_ACU {
  callInternalAi: (
    messages: Array<{ role: string; content: string }>,
    preset: ContinuationResolvedApiPreset_ACU,
    identity: ContinuationInternalAiRequestIdentity_ACU,
    signal?: AbortSignal | null,
    options?: ContinuationInternalAiCallOptions_ACU,
  ) => Promise<string | null>;
  resolveApiPreset: typeof resolveContinuationApiPreset_ACU;
  resolveAgentApiPreset?: typeof resolveContinuationAgentApiPreset_ACU;
  webClient?: AgentWebClient_ACU;
  hostOrigin?: () => string;
}

const defaultDependencies_ACU: AgentSubagentRuntimeDependencies_ACU = {
  callInternalAi: callContinuationInternalAi_ACU,
  resolveApiPreset: resolveContinuationApiPreset_ACU,
  resolveAgentApiPreset: resolveContinuationAgentApiPreset_ACU,
  hostOrigin: () => (typeof location !== 'undefined' ? location.origin : ''),
};

const PROMPT_KEY_PREFILLS_ACU: Record<AgentSubagentDefinition_ACU['promptKey'], string> = {
  arcArchitect: AGENT_PREFILLS_ACU.arc,
  maintainer: AGENT_PREFILLS_ACU.maintainer,
  mainlinePlanner: AGENT_PREFILLS_ACU.planner,
  beatPlanner: AGENT_PREFILLS_ACU.planner,
  reviewer: AGENT_PREFILLS_ACU.reviewer,
  webResearcher: AGENT_PREFILLS_ACU.researcher,
  instructionComposer: AGENT_PREFILLS_ACU.composer,
  requirementsMaintainer: AGENT_PREFILLS_ACU.requirements,
};

const KIND_PAYLOAD_KEYS_ACU: Record<AgentSubagentKind_ACU, readonly string[]> = {
  arc: ['delta', 'summary'],
  maintain: ['delta', 'summary'],
  plan: ['recommendation', 'summary'],
  review: ['verdict'],
  research: ['delta', 'summary'],
  compose: ['instruction', 'summary'],
};

interface ResearcherPageCache_ACU {
  pages: Map<string, AgentFetchedPage_ACU & { query: string }>;
  byUrl: Map<string, string>;
  pagesUsed: number;
}

export const AGENT_CONTRACT_CONTINUATION_ROUNDS_ACU = 2;

const KIND_FIXED_WRITES_ACU: Record<AgentSubagentKind_ACU, readonly AgentWritableModule_ACU[]> = {
  arc: ['storyArc'],
  maintain: ['hooks', 'infoGap', 'chronology'],
  plan: [],
  review: [],
  research: ['webRefs'],
  compose: [],
};

function rejectDelegation_ACU(message: string, details?: Record<string, unknown>): never {
  throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_AGENT_WRITE_REJECTED', 'agent_delegate', message, false, details));
}

function subagentFailed_ACU(message: string, retryable: boolean, details?: Record<string, unknown>): ContinuationValidationError_ACU {
  return new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_AGENT_SUBAGENT_FAILED', 'agent_delegate', message, retryable, details));
}

function throwIfSubagentAborted_ACU(signal?: AbortSignal | null): void {
  if (!signal?.aborted) return;
  const error = new Error('子代理请求已取消');
  error.name = 'AbortError';
  throw error;
}

function selectPromptSegments_ACU(settings: ContinuationSettings_ACU, definition: AgentSubagentDefinition_ACU): unknown {
  return settings.agentPrompts[definition.promptKey];
}

export function renderStoryArcVolumePlanInstruction_ACU(settings: ContinuationSettings_ACU): string {
  const plan = settings.storyArcVolumePlan;
  const capacity = '每个新 volume 必须声明 narrativeRole、targetStageRange、targetTimeSpan、progressCeiling、至少一条 sustainingThreads 和至少一条 payoffTargets。targetStageRange 是解释性容量锚：按单轮约 800–1200 字、标准阶段 6–10 轮校准；60 万字仅对应约 500–750 轮的数量级检查，不承诺固定字数或章节数。';
  if (plan === 'short') return `【总纲卷数计划】短线：新建或全量重构总纲时规划 7–8 卷。${capacity}`;
  if (plan === 'medium') return `【总纲卷数计划】中线：新建或全量重构总纲时规划 10–14 卷。${capacity}`;
  if (plan === 'long') return `【总纲卷数计划】长线：新建或全量重构总纲时规划 20 卷。${capacity}`;
  const count = settings.customStoryArcVolumeCount;
  return `【总纲卷数计划】自定义：新建或全量重构总纲时规划 ${count ?? '未配置'} 卷。${capacity}`;
}

function describeWriteScope_ACU(writes: readonly string[]): string {
  if (!writes.length) return '你的职责不含写入。你只需返回建议或判词，不要输出 delta。';
  const labels: Record<string, string> = { hooks: '$HOOKS_LEDGER 伏笔账本', infoGap: '$INFO_GAP 认知与信息差时间线', constraints: '$ACTIVE_CONSTRAINTS 长期约束', storyArc: '$STORY_ARC 故事总纲', chronology: '$CHRONOLOGY 故事年代学账本', webRefs: '$WEB_REFS 百科资料库', userRequirements: '$USER_REQUIREMENTS 用户要求' };
  return `你的职责固定写入：${writes.map(item => labels[item]).join('、')}。职责之外的模块一律不许出现在 delta 里。`;
}

interface SubagentGate_ACU {
  state: AgentReadGateState_ACU;
  config: AgentReadGateConfig_ACU;
  granted: Set<string>;
}

interface SubagentMaterial_ACU {
  key: string;
  label: string;
  text: string;
}

export function ensureTrailingUserPrefill_ACU(
  messages: ReadonlyArray<{ role: string; content: string }>,
): Array<{ role: string; content: string }> {
  const last = messages[messages.length - 1];
  if (last && last.role === 'user' && last.content === USER_PREFILL_CONTENT_ACU) return messages as Array<{ role: string; content: string }>;
  return [...messages, { role: 'user', content: USER_PREFILL_CONTENT_ACU }];
}

export function insertBeforeTrailingPrefill_ACU(
  messages: ReadonlyArray<{ role: string; content: string }>,
  extra: { role: string; content: string },
): Array<{ role: string; content: string }> {
  const last = messages[messages.length - 1];
  if (last && (last.role === 'assistant' || (last.role === 'user' && last.content === USER_PREFILL_CONTENT_ACU))) return [...messages.slice(0, -1), extra, last];
  return [...messages, extra];
}

export function appendBeforeTrailingPrefill_ACU(
  messages: ReadonlyArray<{ role: string; content: string }>,
  appended: ReadonlyArray<{ role: string; content: string }>,
): Array<{ role: string; content: string }> {
  const last = messages[messages.length - 1];
  if (appended.length && last && last.role === 'user' && last.content === USER_PREFILL_CONTENT_ACU) return [...messages.slice(0, -1), ...appended, last];
  return [...messages, ...appended];
}

function renderSubagentReadBudgetNote_ACU(params: {
  maxReadTokens: number; fallbackTokens: number; maxToolRounds: number; toolRoundsUsed: number; grantedTokens: number;
}): string {
  const remaining = Math.max(0, params.maxToolRounds - params.toolRoundsUsed);
  return [
    `【读取预算状态】单批次读取上限约 ${params.maxReadTokens} tokens；临近总结阈值时只有不超过 ${params.fallbackTokens} tokens 的精读批次会被放行。`,
    `工具轮次剩余 ${remaining} / ${params.maxToolRounds}（本次派工已累计放行读取约 ${params.grantedTokens} tokens，仅遥测、不扣减后续批次额度）。`,
    '按预算分配调阅：先 search 定位，再用窄地址（楼层区间/表格行区间/模块 ID）精读；轮次见底就基于已有资料交付，缺口如实标注「信息不足」，不许硬编。',
  ].join('\n');
}

function researcherProtocolError_ACU(message: string): never {
  throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_AGENT_PROTOCOL_INVALID', 'agent_delegate', message, true));
}

function resolveResearcherDraft_ACU(draft: ReturnType<typeof parseAgentResearcherOutput_ACU>, cache: ResearcherPageCache_ACU): AgentResearcherOutput_ACU {
  const available = [...cache.pages.keys()];
  const resolvePage_ACU = (pageRef: string): { title: string; source: AgentFetchedPage_ACU['source']; url: string; query: string; sourceStatus: AgentFetchedPage_ACU['status'] } => {
    const key = pageRef.trim().toUpperCase();
    const page = cache.pages.get(key);
    if (!page) {
      researcherProtocolError_ACU(`pageRef「${pageRef}」不在本次派工的工具结果里。可用句柄：${available.length ? available.join('、') : '（尚未抓取任何页面，先用 encyclopedia_read 精读词条）'}`);
    }
    if (page.status !== 'ok' || !page.text) {
      researcherProtocolError_ACU(`pageRef「${pageRef}」对应的页面抓取失败（${page.note || page.status}），不能入库；换来源或换词重抓，或从契约里去掉这一条`);
    }
    return { title: page.title, source: page.source, url: page.url, query: page.query, sourceStatus: page.status };
  };
  const items = draft.items.map((item): AgentWebRefResolvedItem_ACU => {
    if (item.action === 'retire') {
      return { action: 'retire', id: item.id, title: '', source: 'web', url: '', query: '', tags: [], brief: '', summary: '', sourceStatus: 'ok', reason: item.reason };
    }
    const page = resolvePage_ACU(item.pageRef);
    return {
      action: 'upsert',
      id: item.id,
      title: item.title || page.title,
      source: page.source,
      url: page.url,
      query: page.query,
      tags: item.tags,
      brief: item.brief,
      summary: item.summary,
      sourceStatus: page.sourceStatus,
      reason: '',
    };
  });
  const patches = (draft.patches ?? []).map((patch): AgentWebRefResolvedPatch_ACU => {
    const resolved: AgentWebRefResolvedPatch_ACU = { id: patch.id };
    if (patch.pageRef) {
      const page = resolvePage_ACU(patch.pageRef);
      resolved.source = page.source;
      resolved.url = page.url;
      resolved.query = page.query;
      resolved.sourceStatus = page.sourceStatus;
      if (!patch.title && page.title) resolved.title = page.title;
    }
    if (patch.title) resolved.title = patch.title;
    if (patch.tags) resolved.tags = patch.tags;
    if (patch.brief) resolved.brief = patch.brief;
    if (patch.summary !== undefined) resolved.summary = patch.summary;
    return resolved;
  });
  return { summary: draft.summary, expectedRevision: draft.expectedRevision, items, patches };
}

function resolveMaterial_ACU(token: string, context: AgentResolveContext_ACU): SubagentMaterial_ACU {
  const resolved = resolveAgentReadToken_ACU(token, context);
  return { key: token, label: token, text: `### ${resolved.title}（${token}）\n${resolved.text}` };
}

export function renderWriteSqlRepair_ACU(receipt: AgentModuleFieldReceipt_ACU): string {
  const lines: string[] = [];
  const fatal = receipt.rejected.find(item => item.path === 'host' || item.path === 'sql');
  if (fatal?.reason.includes('字段数与值数量不一致')) {
    lines.push('这条 SQL 没有解析，任何栏目都没写入。列名与 VALUES 必须逐项对应；检查是否把正文误放进列名列表或漏写值，不要盲目添加 id / expected_revision。只有失败语句未写入，其他语句按 accepted / alreadySaved 确认，不重发。');
  } else if (fatal?.reason.includes('领域快照')) {
    lines.push('这条 SQL 被整句退回，没有写入。把要改的行放在同一次调用里再交。');
  }
  if (receipt.rejected.length || receipt.partials?.length) lines.push(receipt.revisions
    ? `WHERE expected_revision 使用当前模块修订号 revisions：${JSON.stringify(receipt.revisions)}；accepted / alreadySaved 的 revision 是字段修订号，不是模块修订号。`
    : 'WHERE expected_revision 使用回执 revisions 里该模块的当前值；accepted / alreadySaved 的 revision 是字段修订号，不是模块修订号（本次回执暂无 revisions，先 read 对应 $FIELD:模块:ID 核实）。');
  if (receipt.alreadySaved?.length) lines.push(`此前已保存且本次未重复写入：${receipt.alreadySaved.map(item => `${item.module}#${item.id}.${item.field}`).join('、')}。不要再次提交这些栏目。`);
  for (const item of receipt.rejected) {
    if (item.path === 'host' || item.path === 'sql') continue;
    if (item.reason.includes('必须是非空字符串数组')) lines.push(`${item.path} 要写成单引号包裹的 JSON 数组，例如 '["经营线"]'，不要用竖线或一整句中文。`);
    else if (item.reason.startsWith('revision_conflict')) {
      const module = item.path.split('#')[0] as keyof NonNullable<AgentModuleFieldReceipt_ACU['revisions']>;
      const current = receipt.revisions?.[module];
      lines.push(`${item.path} 是在改已有行。下一次 UPDATE 的 expected_revision 用 ${current ?? '回执 revisions 里该模块的当前值'}。新行 INSERT 固定写 0，不要改成这个号。`);
    }
    else if (item.reason === 'not_found') lines.push(`${item.path} 还没有记录，用 INSERT，不要 UPDATE。`);
    else if (item.reason === 'id_exists') lines.push(`${item.path} 已有记录，用 UPDATE，不要再 INSERT。`);
    else if (item.reason.includes('SET 不得指定')) lines.push('UPDATE 的 SET 里不要写 id 或 expected_revision，这两项只放在 WHERE。');
    else if (item.reason.includes('字段数与值数量不一致')) lines.push('列名与 VALUES 必须逐项对应；检查是否把正文误放进列名列表或漏写值，不要盲目添加 id / expected_revision。只有失败语句未写入，其他语句按 accepted / alreadySaved 确认，不重发。');
    else if (item.reason.includes('字符串字面量未闭合')) lines.push('检查字符串的英文单引号是否成对，正文里的单引号写成两个单引号。');
  }
  if ((receipt.partials ?? []).some(item => item.promotionError?.includes('active') || item.promotionError?.includes('sustainingThreads'))) {
    lines.push('同一时刻只能有一条 volume 的 status 为 active，其余用 planned。scope=story 不要带卷级栏目。');
  }
  const unpromoted = (receipt.partials ?? []).filter(item => item.promotionError);
  if (unpromoted.length) {
    lines.push(`以下条目栏目已保存，但还不能成为正式条目，用 UPDATE 按原因修正（已保存的栏目不要重发）：${unpromoted.map(item => `${item.module}#${item.id}：${item.promotionError}`).join('；')}`);
  }
  const drafts = (receipt.partials ?? []).filter(item => item.missingFields.length);
  if (drafts.length) {
    const ids = drafts.map(item => item.id).join('、');
    const fields = [...new Set(drafts.flatMap(item => item.missingFields))].join('、');
    const hasVolume = drafts.some(item => item.id.startsWith('VOL-'));
    lines.push(`${ids} 的编号已经写上，不缺 id。还缺栏目：${fields}。用同一条 UPDATE 补这些栏目，id 和 expected_revision 可以不写。${hasVolume ? '不要再新开一条同样的卷。' : '还没有卷时，继续 INSERT 新卷，卷号会按 VOL-01 顺序补上。'}`);
  }
  return lines.join('\n');
}

export function renderArcSqlBootstrap_ACU(chat: any[], remainingWriteRounds: number): string {
  const lines = [
    '总纲还不能执行。summary、Markdown、delta 和顶层 storyArc 数组都不会入库。',
    remainingWriteRounds > 0
      ? '请调用 write_sql。新行 INSERT 的 expected_revision 固定写 0。补已有行用当前模块修订号，同一条 sql 里的多条 UPDATE 都用这个号。'
      : 'write_sql 轮次已用尽。不要再调用函数。只输出一个 JSON：{"sql":"INSERT 或 UPDATE"}。新行 INSERT 的 expected_revision 写 0；补已有行用当前模块修订号。',
  ];
  const folded = readAgentModuleFoldState_ACU(chat);
  if (folded.salvaged || folded.candidates.some(item => !item.valid)) {
    lines.push('资料帧状态不确定。先 read $FIELD:storyArc 读取权威帧，再决定补写。');
    return lines.join('\n');
  }
  const revision = folded.snapshot.revisions.storyArc;
  lines.push(`当前 story_arc 修订号是 ${revision}。新行 INSERT 的 expected_revision 固定写 0；补已有行才写 ${revision}。每条 INSERT 都必须带 withheld。`);
  const records = Object.entries(folded.fields.records.storyArc ?? {});
  if (!records.length) {
    lines.push('现在没有任何总纲记录。把一条 scope=\'story\' 的全书方向和全部 volume 放进同一条 sql 一次写入，不要拆成多次调用。story 不要带 narrative_role、target_stage_range、sustaining_threads、payoff_targets。只有第一卷 status=\'active\'，其余 \'planned\'。');
  } else {
    lines.push('已有分栏记录，不要重发已保存栏目：');
    for (const [id, record] of records) {
      const saved = Object.keys(record.fields);
      lines.push(`- ${id}（${record.status === 'complete' ? '已是正式条目' : '尚未成为正式条目'}）：已有 ${saved.join('、') || '无'}；缺 ${record.missingFields.join('、') || '无'}。`);
    }
    lines.push('缺栏用 UPDATE，WHERE 带 id 和上面的修订号。还没有的 id 才用 INSERT。');
  }
  lines.push('sustaining_threads 与 payoff_targets 必须是单引号包裹的 JSON 数组，例如 \'["经营线"]\'。target_stage_range 例如 \'{"min":6,"max":10}\'。字符串里的单引号写成两个单引号。');
  return lines.join('\n');
}

export class AgentSubagentRuntime_ACU {
  constructor(private readonly dependencies: AgentSubagentRuntimeDependencies_ACU = defaultDependencies_ACU) {}

  async run(input: AgentSubagentRunInput_ACU): Promise<AgentSubagentRunResult_ACU> {
    const definition = findAgentSubagentDefinition_ACU(input.delegation.agentName);
    if (!definition) {
      rejectDelegation_ACU(`目录里没有名为 ${input.delegation.agentName} 的子代理`, { agentName: input.delegation.agentName });
    }
    const isRequirementsMaintainer = definition.name === AGENT_REQUIREMENTS_MAINTAINER_NAME_ACU;
    const writes = isRequirementsMaintainer ? (['userRequirements'] as unknown as AgentWritableModule_ACU[])
      : definition.kind === 'maintain' && input.targetModules?.length
        ? [...KIND_FIXED_WRITES_ACU[definition.kind]].filter((module): module is AgentWritableModule_ACU => input.targetModules!.includes(module))
        : [...KIND_FIXED_WRITES_ACU[definition.kind]];
    const gate: SubagentGate_ACU = {
      state: createAgentReadGateState_ACU(),
      config: {
        historyTokenBudget: input.settings.agentHistoryTokenBudget,
        readTokenBudget: input.settings.agentReadTokenBudget,
        fallbackTokens: input.settings.agentReadFallbackTokens,
      },
      granted: new Set(),
    };

    const countTokens_ACU = createAgentTokenCounter_ACU();
    const seedTokens = [...new Set(input.delegation.reads.map(raw => String(raw ?? '').trim()).filter(Boolean))];
    const seeds = seedTokens.map(token => resolveMaterial_ACU(token, input.resolveContext));
    const seedDecision = await gateAgentReadBatch_ACU(seeds.map(seed => ({ label: seed.label, text: seed.text })), gate.state, gate.config, 0, countTokens_ACU);
    if (!seedDecision.allowed) {
      rejectDelegation_ACU(
        `派工种子读集超出读取预算，整次派工未执行。请缩小 reads——正文用更窄的 $STORY_RANGE 区间、表格用 $TABLE:表名:行区间、模块按 ID 精读。\n${seedDecision.report}`,
        { agentName: definition.name, seedTokens, batchTokens: seedDecision.batchTokens },
      );
    }
    gate.state.grantedTokens += seedDecision.batchTokens;
    for (const seed of seeds) gate.granted.add(seed.key);
    const materials = seeds.length
      ? seeds.map(seed => seed.text).join('\n\n')
      : '本次没有为你注入任何种子资料。需要的信息用 read / search 工具按各目录的地址调阅。';

    const readRevisions: AgentModuleRevisions_ACU = { ...input.resolveContext.moduleSnapshot.revisions };
    const overviewMaxRows = definition.promptKey === 'mainlinePlanner'
      ? AGENT_SUBAGENT_OVERVIEW_ROWS_ACU.mainlinePlanner
      : AGENT_SUBAGENT_OVERVIEW_ROWS_ACU.default;
    const isResearch = definition.kind === 'research';
    const webSettings = input.settings.webResearch;
    const pageCache: ResearcherPageCache_ACU = { pages: new Map(), byUrl: new Map(), pagesUsed: 0 };
    const maxToolRounds = Math.max(0, isResearch ? webSettings.maxToolRounds : input.budget.maxExtraReads);
    const readBudget = resolveAgentReadBudget_ACU(gate.config);
    const renderReadBudgetNote = (roundsUsed: number): string => renderSubagentReadBudgetNote_ACU({
      maxReadTokens: readBudget.effectiveMaxReadTokens,
      fallbackTokens: readBudget.effectiveFallbackTokens,
      maxToolRounds,
      toolRoundsUsed: roundsUsed,
      grantedTokens: gate.state.grantedTokens,
    });
    const rendered = await renderContinuationPrompt_ACU(selectPromptSegments_ACU(input.settings, definition), {
      $AGENT_READ_MATERIALS: () => materials,
      $AGENT_TASK: () => input.delegation.prompt,
      $AGENT_WRITE_SCOPE: () => describeWriteScope_ACU(writes),
      $USER_INTENT: () => input.resolveContext.originInstruction || '（用户未提供初始要求）',
      $USER_REQUIREMENTS: () => renderAgentUserRequirements_ACU(input.resolveContext.moduleSnapshot, input.resolveContext.originInstruction),
      $OUTLINE_WINDOW: () => renderAgentOutlineWindow_ACU(input.resolveContext),
      $AGENT_READ_CATALOG: () => renderAgentReadCatalog_ACU(),
      $STORY_CATALOG: () => renderAgentStoryCatalog_ACU(input.resolveContext),
      $TABLE_CATALOG: () => renderAgentTableCatalog_ACU(input.resolveContext.tableData),
      $WORLDBOOK_CATALOG: () => definition.kind === 'arc'
        ? renderAgentWorldbookBrowseCatalog_ACU(input.resolveContext.worldbook ?? buildEmptyAgentWorldbookSnapshot_ACU(false))
        : renderAgentWorldbookCatalog_ACU(input.resolveContext.worldbook ?? buildEmptyAgentWorldbookSnapshot_ACU(false)),
      $WORLDBOOK_HITS: () => renderAgentWorldbookHits_ACU(input.resolveContext.worldbook ?? buildEmptyAgentWorldbookSnapshot_ACU(false), buildAgentWorldbookScanText_ACU(input.resolveContext)),
      $STORY_OVERVIEW: () => renderAgentStoryOverview_ACU({ tableData: input.resolveContext.tableData, recallCodes: input.resolveContext.recallCodes }, { maxRows: overviewMaxRows }),
      $STORY_TAIL: () => renderAgentStoryTail_ACU(input.resolveContext),
      $HISTORY_UNSETTLED: () => renderAgentUnsettledHistory_ACU(input.resolveContext),
      $HOOKS_LEDGER: () => resolveAgentReadToken_ACU('$HOOKS_LEDGER', input.resolveContext).text,
      $INFO_GAP: () => resolveAgentReadToken_ACU('$INFO_GAP', input.resolveContext).text,
      $ACTIVE_CONSTRAINTS: () => resolveAgentReadToken_ACU('$ACTIVE_CONSTRAINTS', input.resolveContext).text,
      $STORY_ARC: () => resolveAgentReadToken_ACU('$STORY_ARC', input.resolveContext).text,
      $CHRONOLOGY: () => resolveAgentReadToken_ACU('$CHRONOLOGY', input.resolveContext).text,
      $WEB_REFS: () => resolveAgentReadToken_ACU('$WEB_REFS', input.resolveContext).text,
      $WEB_TOOL_CATALOG: () => renderAgentWebToolCatalog_ACU({
        sources: enabledEncyclopediaSources_ACU(webSettings).map(source => `${source}（${AGENT_ENCYCLOPEDIA_SOURCE_LABELS_ACU[source]}）`),
        provider: webSettings.searchProvider,
        maxPages: webSettings.maxPages,
        pageCharLimit: webSettings.pageCharLimit,
        pagesUsed: pageCache.pagesUsed,
      }),
    }, 'agent_delegate');

    const prefill = PROMPT_KEY_PREFILLS_ACU[definition.promptKey];
    const baseMessagesInitial = definition.promptKey === 'arcArchitect'
      ? insertBeforeTrailingPrefill_ACU(rendered.messages, { role: 'system', content: renderStoryArcVolumePlanInstruction_ACU(input.settings) })
      : rendered.messages;
    const baseMessages = insertBeforeTrailingPrefill_ACU(baseMessagesInitial, { role: 'system', content: renderReadBudgetNote(0) });
    const fieldWritable = !!input.writeSql && writes.length > 0 && !isRequirementsMaintainer;
    const baseMessagesWithFieldHint = fieldWritable
      ? insertBeforeTrailingPrefill_ACU(baseMessages, { role: 'system', content: '可调用 {"action":"write_sql","sql":"受限 INSERT/UPDATE/DELETE SQL"} 逐栏即时提交。一次调用的 sql 可以包含多条语句，用分号隔开，不要拆成多次调用。id 和 expected_revision 可以不写：新行按 STORY-01、VOL-01、H001、E001、T001 顺序补号，修订号由系统按当前模块补上；显式写 expected_revision 时新行固定写 0，补已有行用回执 revisions 里的模块修订号。volume 没写 status 时第一条补 active、其余补 planned，同一时刻只能有一条 volume status 为 active；scope=story 不要写卷级栏目。sustaining_threads 与 payoff_targets 写成 \'["条目"]\'，target_stage_range 写成 \'{"min":6,"max":10}\'，字符串里的单引号写成两个单引号。只写职责模块，用回执中的实际 revision 与 $FIELD:模块:ID[:栏目] 补缺栏；仅 status=committed 的 accepted 已保存；partials/revisions=null 表示恢复状态不确定，先重新读权威帧，不得按旧 revision 补写。写齐全部栏目的条目会在提交时自动提升为正式条目（以回执 revisions 推进为准），不需要也不得在最终契约里整条重写；用过 write_sql 后最终契约必须交空 delta，不得重复提交已写栏目。' })
      : baseMessages;
    const retries = normalizeContinuationInternalAiRetryLimit_ACU(input.settings.internalAiRetryLimit);
    const transcript: Array<{ role: string; content: string }> = [];
    let pendingResearchEvidence = '';
    const expandedReads: string[] = [];
    let toolRoundsUsed = 0;
    let writeRoundsUsed = 0;
    const maxWriteRounds = fieldWritable ? Math.max(1, input.budget.maxIterations) : 0;
    let usedFieldWrites = false;
    const revisionWindow: AgentModuleRevisionWindow_ACU = {};
    for (const module of writes) {
      if (module === 'hooks' || module === 'infoGap' || module === 'storyArc' || module === 'chronology' || module === 'webRefs') {
        revisionWindow[module] = { base: readRevisions[module], head: readRevisions[module] };
      }
    }
    let protocolRejections = 0;
    let attempt = 0;
    let lastReason = '';
    const assertOutgoingWithinBudget_ACU = async (messages: Array<{ role: string; content: string }>): Promise<void> => {
      const budget = input.settings.agentHistoryTokenBudget;
      if (budget <= 0) return;
      const outgoingTokens = await measureAgentPromptTokens_ACU(messages, countTokens_ACU);
      if (outgoingTokens > budget) {
        rejectDelegation_ACU(`${definition.name} 的完整出站上下文超出 agentHistoryTokenBudget，拒绝发送`, {
          agentName: definition.name,
          outgoingTokens,
          budget,
        });
      }
    };
    let usageTotal: AiUsageMetadata_ACU | null = null;
    const addCompleteCount = (current: number | undefined, incoming: number | undefined): number | undefined => (
      current !== undefined && incoming !== undefined ? current + incoming : undefined
    );
    const callOptions: ContinuationInternalAiCallOptions_ACU = {
      promptCacheEnabled: input.settings.promptCacheEnabled,
      cacheScope: `sub-${definition.name}`,
      minOutputTokens: CONTINUATION_ROLE_OUTPUT_TOKEN_FLOORS_ACU[definition.promptKey],
      needsJsonFormat: true,
      onUsage: usage => {
        usageTotal = usageTotal
          ? {
            promptTokens: addCompleteCount(usageTotal.promptTokens, usage.promptTokens),
            completionTokens: addCompleteCount(usageTotal.completionTokens, usage.completionTokens),
            cachedTokens: addCompleteCount(usageTotal.cachedTokens, usage.cachedTokens),
            cacheWriteTokens: addCompleteCount(usageTotal.cacheWriteTokens, usage.cacheWriteTokens),
          }
          : {
            promptTokens: usage.promptTokens,
            completionTokens: usage.completionTokens,
            cachedTokens: usage.cachedTokens,
            cacheWriteTokens: usage.cacheWriteTokens,
          };
      },
    };
    const contractKind = !isRequirementsMaintainer && (definition.kind === 'arc' || definition.kind === 'maintain');
    const maxContinuations = contractKind ? AGENT_CONTRACT_CONTINUATION_ROUNDS_ACU : 0;
    const maxCalls = 1 + maxToolRounds + maxWriteRounds + retries + 1 + maxContinuations;
    let accumulated: AgentMaintainerOutput_ACU | null = null;
    let continuationsUsed = 0;
    let outstanding: AgentContractRejection_ACU[] = [];
    const FIELD_REMAINDER_CORRECTION_ACU = '你已用 write_sql 即时保存过部分栏目，本次最终契约里又带了新的领域写集（余量非空）。已保存的栏目不得在最终契约里重复提交，余量也不会被自动合并：把剩余未保存的新内容改用 write_sql 逐栏提交后，再交一份 delta 为空的最终契约；若余量本就无需保存，直接交空 delta 并在 summary 说明放弃原因。';
    let remainderBounced = false;
    const acceptedKeys = (output: AgentMaintainerOutput_ACU): Set<string> => new Set([
      ...[...output.delta.hooks, ...output.delta.hookPatches].map(item => `hooks:${item.id}`),
      ...[...output.delta.infoGap, ...output.delta.infoGapPatches].map(item => `infoGap:${item.id}`),
      ...[...output.delta.storyArc, ...output.delta.storyArcPatches].map(item => `storyArc:${item.id}`),
      ...[...output.delta.chronology, ...(output.delta.chronologyPatches ?? [])].map(item => `chronology:${item.id}`),
    ]);
    const acceptedKeyList_ACU = (output: AgentMaintainerOutput_ACU): string[] => [...acceptedKeys(output)];
    const deliverContract = (
      output: AgentMaintainerOutput_ACU,
      rejected: readonly AgentContractRejection_ACU[] = [],
      truncated = false,
    ): AgentSubagentRunResult_ACU => {
      const accepted = acceptedKeyList_ACU(output);
      const unresolvedIssues: AgentSubagentUnresolvedIssue_ACU[] = rejected.map(item => ({
        module: item.module,
        source: 'contract_rejected',
        path: `${item.module}[${item.index}]`,
        message: item.reason,
        ...(item.id ? { id: item.id } : {}),
      }));
      if (truncated) {
        for (const module of writes) {
          unresolvedIssues.push({
            module,
            source: 'truncated',
            path: module,
            message: '契约输出在 JSON 中途截断，尾部条目尚未确认完整',
          });
        }
      }
      const issueModules = new Set(unresolvedIssues.map(item => item.module));
      const moduleCompletion: AgentSubagentRunResult_ACU['moduleCompletion'] = {};
      for (const module of writes) {
        const hasAccepted = accepted.some(key => key.startsWith(`${module}:`));
        moduleCompletion[module] = issueModules.has(module)
          ? (hasAccepted ? 'partial' : 'failed')
          : (hasAccepted ? 'complete_changed' : 'complete_no_change');
      }
      const changed = accepted.length > 0 || output.delta.constraintProposals.length > 0;
      const completion: NonNullable<AgentSubagentRunResult_ACU['completion']> = unresolvedIssues.length
        ? (changed ? 'partial' : 'failed')
        : (changed ? 'complete_changed' : 'complete_no_change');
      return {
        agentName: definition.name,
        kind: definition.kind,
        writes,
        arc: definition.kind === 'arc' ? output : null,
        maintainer: definition.kind === 'maintain' && !isRequirementsMaintainer ? output : null,
        planner: null,
        reviewer: null,
        researcher: null,
        composer: null,
        requirements: null,
        completion,
        moduleCompletion,
        unresolvedIssues,
        acceptedKeys: accepted,
        iterations: 1 + toolRoundsUsed + writeRoundsUsed,
        attempts: attempt,
        expandedReads: [...expandedReads],
        readRevisions,
        usage: usageTotal,
        usedFieldWrites,
      };
    };

    const transportBudget = { remaining: Math.max(1, maxCalls + retries) };
    for (let call = 0; call < maxCalls; call += 1) {
      const identity = input.createIdentity(definition.name, attempt);
      attempt += 1;
      if (!input.isCurrent(identity)) {
        throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'agent_delegate', '子代理请求已失效', false));
      }
      const outgoingMessages = ensureTrailingUserPrefill_ACU(pendingResearchEvidence
        ? insertBeforeTrailingPrefill_ACU(appendBeforeTrailingPrefill_ACU(baseMessagesWithFieldHint, transcript), { role: 'system', content: pendingResearchEvidence })
        : appendBeforeTrailingPrefill_ACU(baseMessagesWithFieldHint, transcript));
      await assertOutgoingWithinBudget_ACU(outgoingMessages);
      const raw = await callContinuationInternalAiWithRetry_ACU(
        () => this.dependencies.callInternalAi(
          outgoingMessages,
          input.preset,
          identity,
          input.signal,
          callOptions,
        ),
        {
          transportRetries: retries,
          retryDelaySeconds: input.settings.retryDelaySeconds,
          isCurrent: () => input.isCurrent(identity) && !input.signal?.aborted,
          transportBudget,
        },
      );
      if (!input.isCurrent(identity)) {
        throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'agent_delegate', '子代理结果已失效', false));
      }
      const rawText = String(raw ?? '').trim();

      let toolCalls: Array<AgentToolCall_ACU | AgentWebToolCall_ACU | { kind: 'write_sql'; sql: string }> | null = null;
      try {
        toolCalls = fieldWritable
          ? parseAgentWritableToolCalls_ACU(raw, prefill, isResearch)
          : isResearch ? parseAgentResearcherToolCalls_ACU(raw, prefill) : parseAgentSubagentToolCalls_ACU(raw, prefill);
      } catch (error) {
        if (error instanceof ContinuationValidationError_ACU && error.error.code === 'CONTINUATION_AGENT_SUBAGENT_FAILED') throw error;
        lastReason = compactAgentProtocolError_ACU(error);
        protocolRejections += 1;
        if (protocolRejections > retries) {
          throw subagentFailed_ACU(`${definition.name} 连续 ${retries + 1} 次返回不符合契约`, false, { agentName: definition.name, lastReason });
        }
        transcript.push({ role: 'assistant', content: rawText || '(空输出)' });
        transcript.push({ role: 'user', content: `你上一次的工具输出没有被采纳。原因：${lastReason}\n请修正后重新输出完整的 read/search 批次，或直接交付契约 JSON。` });
        continue;
      }
      if (toolCalls) {
        if (isResearch && pendingResearchEvidence) {
          const notes = parseAgentResearcherWorkingNotes_ACU(raw, prefill);
          if (notes.length) {
            transcript.push({
              role: 'user',
              content: `【已归纳的网页检索笔记】\n${notes.map((note, index) => `${index + 1}. ${note}`).join('\n')}\n以上是此前网页的压缩笔记；原网页正文已释放，不能再凭记忆补细节。`,
            });
          } else {
            transcript.push({
              role: 'user',
              content: '你刚读过的网页正文已经释放，但你没有写 notes。后续只能基于已保留的资料与新页面工作；若该网页的事实仍重要，请重新抓取并在下一次工具动作里用 notes 写下精炼要点。',
            });
          }
          pendingResearchEvidence = '';
        }
        transcript.push({ role: 'assistant', content: rawText || '(空输出)' });
        const writeCalls = fieldWritable ? toolCalls.filter((item): item is { kind: 'write_sql'; sql: string } => (item as { kind?: string }).kind === 'write_sql') : [];
        const readCalls = toolCalls.filter(item => (item as { kind?: string }).kind !== 'write_sql') as Array<AgentToolCall_ACU | AgentWebToolCall_ACU>;
        if (writeCalls.length) {
          if (writeRoundsUsed >= maxWriteRounds) {
            transcript.push({ role: 'user', content: `write_sql 轮次已用尽（上限 ${maxWriteRounds} 轮）。请基于已有资料输出契约 JSON；最终契约不得重复提交已写栏目。` });
            if (!readCalls.length) continue;
          } else {
            const sections: string[] = [];
            for (const call of writeCalls) {
              if (!input.isCurrent(identity) || input.signal?.aborted) {
                throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'agent_delegate', '写入请求已失效', false));
              }
              try {
                const receipt = await input.writeSql!({ role: definition.name, sql: call.sql, revisionWindow,
                  isCurrent: () => input.isCurrent(identity) && !input.signal?.aborted, resolvePage: handle => {
                  const page = pageCache.pages.get(handle.trim().toUpperCase());
                  return page?.status === 'ok' && page.text ? { title: page.title, source: page.source, url: page.url, query: page.query, sourceStatus: page.status } : null;
                } });
                if (!input.isCurrent(identity) || input.signal?.aborted) throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'agent_delegate', '写入回执已失效', false));
                const staleChat = receipt.rejected.find(item => item.path === 'chat');
                if (staleChat) throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'agent_delegate', staleChat.reason, false));
                if (receipt.status === 'committed') {
                  usedFieldWrites = true;
                  if (remainderBounced) remainderBounced = false;
                  input.resolveContext.moduleSnapshot = readAgentModuleSnapshot_ACU(input.resolveContext.chat);
                  for (const key of gate.granted) {
                    if (key.startsWith('$FIELD:') || key.startsWith('$HOOKS_LEDGER') || key.startsWith('$INFO_GAP') || key.startsWith('$CHRONOLOGY') || key.startsWith('$STORY_ARC') || key.startsWith('$WEB_REFS')) gate.granted.delete(key);
                  }
                }
                const readAddresses = [...new Set([
                  ...receipt.accepted.map(item => `$FIELD:${item.module}:${item.id}:${item.field}`),
                  ...(receipt.partials ?? []).map(item => `$FIELD:${item.module}:${item.id}`),
                  ...receipt.rejected.flatMap(({ path }) => {
                    const matched = /^(storyArc|hooks|infoGap|chronology|webRefs)#([A-Za-z0-9_-]{1,128})(?:\.[A-Za-z][A-Za-z0-9]*|$)$/.exec(path);
                    return matched && !['__proto__', 'prototype', 'constructor'].includes(matched[2]) ? [`$FIELD:${matched[1]}:${matched[2]}`] : [];
                  }),
                ])];
                const repair = renderWriteSqlRepair_ACU(receipt);
                const receiptText = JSON.stringify({ action: 'write_sql', ...receipt, readAddresses });
                sections.push(repair ? `${receiptText}\n${repair}` : receiptText);
              } catch (error) {
                if (error instanceof ContinuationValidationError_ACU && error.error.code === 'CONTINUATION_INTERNAL_REQUEST_STALE') throw error;
                sections.push(JSON.stringify({ action: 'write_sql', status: 'rejected', accepted: [],
                  reason: error instanceof Error ? error.message : String(error) }));
              }
            }
            writeRoundsUsed += 1;
            transcript.push({ role: 'user', content: `【逐栏即时提交回执】\n${sections.join('\n')}\n仅 status=committed 的 accepted 已保存；用回执中的实际 revision 与上面的 $FIELD 地址补缺栏，不要重复提交已保存栏目；同一模块的多条 UPDATE 请合并进同一条 sql 一次提交。${readCalls.length ? '' : '继续补栏或输出最终契约 JSON（最终契约里不要重复已写栏目）。'}` });
            if (!readCalls.length) continue;
          }
        }
        if (toolRoundsUsed >= maxToolRounds) {
          transcript.push({ role: 'user', content: isResearch
            ? `工具轮次已用尽（上限 ${maxToolRounds} 轮）。请基于已抓到的页面输出契约 JSON；没查到的实体在 summary 里如实列出，不许伪造。\n\n${renderReadBudgetNote(toolRoundsUsed)}`
            : `read/search 轮次已用尽（上限 ${maxToolRounds} 轮）。请基于已有资料输出契约 JSON；确实缺失的信息在结果里标注「信息不足」，不许伪造。\n\n${renderReadBudgetNote(toolRoundsUsed)}` });
          continue;
        }
        toolRoundsUsed += 1;
        const toolResult = await this.executeToolCalls_ACU(readCalls, input.resolveContext, gate, expandedReads, isResearch ? { settings: input.settings, cache: pageCache } : undefined, input.signal);
        const refreshedToolResult = `${toolResult}\n\n${renderReadBudgetNote(toolRoundsUsed)}`;
        if (isResearch) {
          pendingResearchEvidence = `【本次临时网页检索结果】\n以下网页正文仅供本次回答归纳。若还要继续调用工具，请把本次保留的事实压缩写入每个工具对象的 notes 字段（字符串或字符串数组，建议每页 1–3 条），系统不会在后续历史中保留网页原文。\n\n${refreshedToolResult}`;
        } else {
          transcript.push({ role: 'user', content: refreshedToolResult });
        }
        continue;
      }

      try {
        if (isRequirementsMaintainer) {
          const payload = parseAgentJsonPayload_ACU(raw, prefill, ['requirements', 'summary']);
          const parsed = parseAgentRequirementsMaintainerOutput_ACU(payload);
          return {
            agentName: definition.name,
            kind: definition.kind,
            writes,
            arc: null,
            maintainer: null,
            planner: null,
            reviewer: null,
            researcher: null,
            composer: null,
            requirements: parsed.requirements,
            iterations: 1 + toolRoundsUsed + writeRoundsUsed,
            attempts: attempt,
            expandedReads: [...expandedReads],
            readRevisions,
            usage: usageTotal,
            usedFieldWrites,
          };
        }
        if (isResearch) {
          const payload = parseAgentJsonPayload_ACU(raw, prefill, KIND_PAYLOAD_KEYS_ACU.research);
          const draft = parseAgentResearcherOutput_ACU(payload);
          if (payload.sql !== undefined && draft.expectedRevision !== undefined && draft.expectedRevision !== readRevisions.webRefs) {
            throw new Error(`web_refs SQL expected_revision 与派工读集 revision 不一致：声明 ${draft.expectedRevision}，读集 ${readRevisions.webRefs}`);
          }
          const researcher = resolveResearcherDraft_ACU(draft, pageCache);
          if (usedFieldWrites && (researcher.items.length > 0 || (researcher.patches?.length ?? 0) > 0)) {
            remainderBounced = true;
            transcript.push({ role: 'assistant', content: rawText || '(空输出)' });
            transcript.push({ role: 'user', content: FIELD_REMAINDER_CORRECTION_ACU });
            continue;
          }
          if (remainderBounced) {
            transcript.push({ role: 'assistant', content: rawText || '(空输出)' });
            transcript.push({ role: 'user', content: FIELD_REMAINDER_CORRECTION_ACU });
            continue;
          }
          return {
            agentName: definition.name,
            kind: definition.kind,
            writes,
            arc: null,
            maintainer: null,
            planner: null,
            reviewer: null,
            researcher,
            composer: null,
            requirements: null,
            iterations: 1 + toolRoundsUsed + writeRoundsUsed,
            attempts: attempt,
            expandedReads: [...expandedReads],
            readRevisions,
            usage: usageTotal,
            usedFieldWrites,
          };
        }
        if (contractKind) {
          const draft = parseAgentJsonPayloadDraft_ACU(raw, prefill, KIND_PAYLOAD_KEYS_ACU[definition.kind]);
          const parsed = parseAgentMaintainerOutputDraft_ACU(draft.payload);
          if (draft.payload.sql !== undefined) {
            for (const [module, revision] of Object.entries(parsed.output.delta.expectedRevisions)) {
              const readRevision = readRevisions[module as keyof AgentModuleRevisions_ACU];
              if (revision !== readRevision) {
                throw new Error(`${module} SQL expected_revision 与派工读集 revision 不一致：声明 ${revision}，读集 ${readRevision}`);
              }
            }
          }
          if (usedFieldWrites && continuationWorkflowContractTouched_ACU(parsed.output.delta)) {
            remainderBounced = true;
            transcript.push({ role: 'assistant', content: rawText || '(空输出)' });
            transcript.push({ role: 'user', content: FIELD_REMAINDER_CORRECTION_ACU });
            continue;
          }
          accumulated = accumulated ? mergeAgentMaintainerOutputs_ACU(accumulated, parsed.output) : parsed.output;
          const nowAccepted = acceptedKeys(parsed.output);
          outstanding = outstanding.filter(item => item.id && !nowAccepted.has(`${item.module}:${item.id}`));
          const pending: AgentContractRejection_ACU[] = [...outstanding, ...parsed.rejected];
          outstanding = pending;
          const emptyArcBootstrap = definition.kind === 'arc'
            && !hasActiveStoryArc_ACU(input.resolveContext.moduleSnapshot)
            && !accumulated.delta.storyArc.length
            && !accumulated.delta.storyArcPatches.length;
          if (emptyArcBootstrap && !pending.length && !draft.truncated) {
            if (input.writeSql) {
              const request = renderArcSqlBootstrap_ACU(input.resolveContext.chat, maxWriteRounds - writeRoundsUsed);
              if (continuationsUsed >= maxContinuations) {
                return deliverContract(accumulated, [{ module: 'storyArc', index: 0, id: '', reason: request }]);
              }
              continuationsUsed += 1;
              transcript.push({ role: 'assistant', content: rawText || '(空输出)' });
              transcript.push({ role: 'user', content: request });
              continue;
            }
            pending.push({ module: 'storyArc', index: 0, id: '', reason: '总纲尚未建立，但 delta.storyArc 为空。summary 里的文字不会写入任何东西：必须在 delta.storyArc 里给出 1 条 scope=story 的 upsert 与按【总纲卷数计划】数量的 scope=volume upsert，每条都带 id / title / direction / escalation / withheld / status 与卷级契约字段' });
          }
          if (!draft.truncated && !pending.length) {
            if (remainderBounced || (usedFieldWrites && continuationWorkflowContractTouched_ACU(accumulated.delta))) {
              transcript.push({ role: 'assistant', content: rawText || '(空输出)' });
              transcript.push({ role: 'user', content: FIELD_REMAINDER_CORRECTION_ACU });
              continue;
            }
            return deliverContract(accumulated);
          }
          if (continuationsUsed >= maxContinuations) {
            if (pending.length) {
              return deliverContract(accumulated, pending, draft.truncated);
            }
            if (remainderBounced || (usedFieldWrites && continuationWorkflowContractTouched_ACU(accumulated.delta))) {
              transcript.push({ role: 'assistant', content: rawText || '(空输出)' });
              transcript.push({ role: 'user', content: FIELD_REMAINDER_CORRECTION_ACU });
              continue;
            }
            return deliverContract(accumulated, [], true);
          }
          continuationsUsed += 1;
          transcript.push({ role: 'assistant', content: rawText || '(空输出)' });
          transcript.push({ role: 'user', content: renderAgentContractContinuationRequest_ACU(accumulated, pending, draft.truncated) });
          continue;
        }
        const payload = parseAgentJsonPayload_ACU(raw, prefill, KIND_PAYLOAD_KEYS_ACU[definition.kind]);
        return {
          agentName: definition.name,
          kind: definition.kind,
          writes,
          arc: null,
          maintainer: null,
          planner: definition.kind === 'plan' ? parseAgentPlannerOutput_ACU(payload) : null,
          reviewer: definition.kind === 'review' ? parseAgentReviewerOutput_ACU(payload) : null,
          researcher: null,
          composer: definition.kind === 'compose' ? parseAgentComposerOutput_ACU(payload) : null,
          requirements: null,
          iterations: 1 + toolRoundsUsed + writeRoundsUsed,
          attempts: attempt,
          expandedReads: [...expandedReads],
          readRevisions,
          usage: usageTotal,
          usedFieldWrites,
        };
      } catch (error) {
        if (error instanceof ContinuationValidationError_ACU && error.error.code === 'CONTINUATION_AGENT_SUBAGENT_FAILED') throw error;
        lastReason = compactAgentProtocolError_ACU(error);
        protocolRejections += 1;
        if (protocolRejections > retries) {
          throw subagentFailed_ACU(`${definition.name} 连续 ${retries + 1} 次返回不符合契约`, false, { agentName: definition.name, lastReason });
        }
        transcript.push({ role: 'assistant', content: rawText || '(空输出)' });
        const protocolRepair = input.writeSql && writes.length
          ? `你上一次的输出没有被采纳。原因：${lastReason}\n不要写说明、Markdown 或 delta。${maxWriteRounds - writeRoundsUsed > 0 ? '调用一次 write_sql，把全部语句放进同一个 sql 参数。' : 'write_sql 轮次已用尽，不要再调用函数，只输出 {"sql":"全部 INSERT 或 UPDATE，用分号连在一起"}。'}新行 expected_revision 写 0，补已有行共用回执里的模块修订号。sustaining_threads 与 payoff_targets 写成 '["条目"]'。volume 同时只能有一条 active，其余 planned。`
          : `你上一次的输出没有被采纳。原因：${lastReason}\n请修正后重新输出符合契约的 JSON 对象。`;
        transcript.push({ role: 'user', content: protocolRepair });
      }
    }

    throw subagentFailed_ACU(`${definition.name} 在 ${maxCalls} 次调用内没有交付契约输出`, false, { agentName: definition.name, lastReason, toolRoundsUsed });
  }

  async runFinalReview(input: AgentFinalReviewRunInput_ACU): Promise<AgentFinalReviewRunResult_ACU> {
    const evidence = buildAgentFinalReviewEvidence_ACU(input);
    const gate: SubagentGate_ACU = {
      state: createAgentReadGateState_ACU(),
      config: {
        historyTokenBudget: input.settings.agentHistoryTokenBudget,
        readTokenBudget: input.settings.finalReview.readTokenBudget,
        fallbackTokens: input.settings.agentReadFallbackTokens,
      },
      granted: new Set(),
    };
    const fixedDecision = await gateAgentReadBatch_ACU(evidence.gateItems, gate.state, gate.config, 0, createAgentTokenCounter_ACU());
    if (!fixedDecision.allowed) {
      throw subagentFailed_ACU('终审固定证据超出独立读取预算，终审未执行。', false, {
        reason: fixedDecision.reason,
        report: fixedDecision.report,
        batchTokens: fixedDecision.batchTokens,
      });
    }
    gate.state.grantedTokens += fixedDecision.batchTokens;
    for (const key of evidence.fixedReadKeys) gate.granted.add(key);

    const rendered = await renderContinuationPrompt_ACU(input.settings.agentPrompts.finalReviewer, {
      $USER_INTENT: () => input.resolveContext.originInstruction || '（用户未提供初始要求）',
      $USER_REQUIREMENTS: () => renderAgentUserRequirements_ACU(input.resolveContext.moduleSnapshot, input.resolveContext.originInstruction),
      $OUTLINE_WINDOW: () => renderAgentOutlineWindow_ACU(input.resolveContext),
      $STORY_ARC: () => resolveAgentReadToken_ACU('$STORY_ARC', input.resolveContext).text,
      $CHRONOLOGY: () => resolveAgentReadToken_ACU('$CHRONOLOGY', input.resolveContext).text,
      $STORY_TAIL: () => renderAgentStoryTail_ACU(input.resolveContext),
      $HOOKS_LEDGER: () => evidence.hooksLedger,
      $INFO_GAP: () => evidence.infoGap,
      $WORLDBOOK_HITS: () => evidence.worldbookEvidence,
      $AGENT_READ_MATERIALS: () => evidence.supplementalMaterials,
      $AGENT_TASK: () => input.candidateInstruction,
    }, 'agent_delegate');
    const resolveAgentPreset = this.dependencies.resolveAgentApiPreset ?? resolveContinuationAgentApiPreset_ACU;
    const preset = resolveAgentPreset(input.settings, 'finalReviewer', 'agent_delegate');
    const readRevisions: AgentModuleRevisions_ACU = { ...input.resolveContext.moduleSnapshot.revisions };
    const prefill = AGENT_PREFILLS_ACU.reviewer;
    const retries = normalizeContinuationInternalAiRetryLimit_ACU(input.settings.internalAiRetryLimit);
    const maxToolRounds = Math.max(0, input.settings.finalReview.maxExtraReads);
    const readBudget = resolveAgentReadBudget_ACU(gate.config);
    const renderReadBudgetNote = (roundsUsed: number): string => renderSubagentReadBudgetNote_ACU({
      maxReadTokens: readBudget.effectiveMaxReadTokens,
      fallbackTokens: readBudget.effectiveFallbackTokens,
      maxToolRounds,
      toolRoundsUsed: roundsUsed,
      grantedTokens: gate.state.grantedTokens,
    });
    const baseMessages = insertBeforeTrailingPrefill_ACU(rendered.messages, { role: 'system', content: renderReadBudgetNote(0) });
    const transcript: Array<{ role: string; content: string }> = [];
    const expandedReads: string[] = [];
    let toolRoundsUsed = 0;
    let protocolRejections = 0;
    let attempt = 0;
    let lastReason = '';
    const fullCountTokens = createAgentTokenCounter_ACU();
    const assertFinalOutgoingWithinBudget_ACU = async (messages: Array<{ role: string; content: string }>): Promise<void> => {
      const budget = input.settings.agentHistoryTokenBudget;
      if (budget <= 0) return;
      const outgoingTokens = await measureAgentPromptTokens_ACU(messages, fullCountTokens);
      if (outgoingTokens > budget) {
        throw subagentFailed_ACU('终审完整出站上下文超出 agentHistoryTokenBudget，终审未执行。', false, { outgoingTokens, budget });
      }
    };
    let usageTotal: AiUsageMetadata_ACU | null = null;
    const addCompleteCount = (current: number | undefined, incoming: number | undefined): number | undefined => (
      current !== undefined && incoming !== undefined ? current + incoming : undefined
    );
    const callOptions: ContinuationInternalAiCallOptions_ACU = {
      promptCacheEnabled: false,
      cacheScope: 'final-reviewer',
      minOutputTokens: CONTINUATION_ROLE_OUTPUT_TOKEN_FLOORS_ACU.finalReviewer,
      needsJsonFormat: true,
      onUsage: usage => {
        usageTotal = usageTotal
          ? {
            promptTokens: addCompleteCount(usageTotal.promptTokens, usage.promptTokens),
            completionTokens: addCompleteCount(usageTotal.completionTokens, usage.completionTokens),
            cachedTokens: addCompleteCount(usageTotal.cachedTokens, usage.cachedTokens),
            cacheWriteTokens: addCompleteCount(usageTotal.cacheWriteTokens, usage.cacheWriteTokens),
          }
          : { ...usage };
      },
    };
    const maxCalls = 1 + maxToolRounds + retries + 1;
    const transportBudget = { remaining: Math.max(1, maxCalls + retries) };
    for (let call = 0; call < maxCalls; call += 1) {
      const identity = input.createIdentity(AGENT_FINAL_REVIEWER_NAME_ACU, attempt);
      attempt += 1;
      if (!input.isCurrent(identity)) {
        throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'agent_delegate', '终审请求已失效', false));
      }
      const outgoingMessages = ensureTrailingUserPrefill_ACU(appendBeforeTrailingPrefill_ACU(baseMessages, transcript));
      await assertFinalOutgoingWithinBudget_ACU(outgoingMessages);
      const raw = await callContinuationInternalAiWithRetry_ACU(
        () => this.dependencies.callInternalAi(outgoingMessages, preset, identity, input.signal, callOptions),
        {
          transportRetries: retries,
          retryDelaySeconds: input.settings.retryDelaySeconds,
          isCurrent: () => input.isCurrent(identity) && !input.signal?.aborted,
          transportBudget,
        },
      );
      if (!input.isCurrent(identity)) {
        throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'agent_delegate', '终审结果已失效', false));
      }
      const rawText = String(raw ?? '').trim();
      let toolCalls: AgentToolCall_ACU[] | null = null;
      try {
        toolCalls = parseAgentSubagentToolCalls_ACU(raw, prefill);
      } catch (error) {
        lastReason = compactAgentProtocolError_ACU(error);
        protocolRejections += 1;
        if (protocolRejections > retries) {
          throw subagentFailed_ACU(`最终审查连续 ${retries + 1} 次返回不符合契约`, false, { lastReason });
        }
        transcript.push({ role: 'assistant', content: rawText || '(空输出)' });
        transcript.push({ role: 'user', content: `你上一次的工具输出没有被采纳。原因：${lastReason}\n请修正后重新输出完整的 read/search 批次，或直接交付终审 JSON。` });
        continue;
      }
      if (toolCalls) {
        transcript.push({ role: 'assistant', content: rawText || '(空输出)' });
        if (toolRoundsUsed >= maxToolRounds) {
          transcript.push({ role: 'user', content: `read/search 轮次已用尽（上限 ${maxToolRounds} 轮）。请依据已有证据输出终审 JSON；无法证实的内容写为未验证，不许臆测。\n\n${renderReadBudgetNote(toolRoundsUsed)}` });
          continue;
        }
        toolRoundsUsed += 1;
        const toolResult = await this.executeToolCalls_ACU(toolCalls, input.resolveContext, gate, expandedReads, undefined, input.signal);
        transcript.push({ role: 'user', content: `${toolResult}\n\n${renderReadBudgetNote(toolRoundsUsed)}` });
        continue;
      }
      try {
        const payload = parseAgentJsonPayload_ACU(raw, prefill, ['verdict', 'summary', 'emotionFindings', 'worldFindings', 'logicFindings', 'requiredFixes', 'preserve']);
        return {
          output: parseAgentFinalReviewerOutput_ACU(payload),
          evidence,
          iterations: 1 + toolRoundsUsed,
          attempts: attempt,
          toolRounds: toolRoundsUsed,
          readTokens: gate.state.grantedTokens,
          expandedReads: [...expandedReads],
          readRevisions,
          usage: usageTotal,
        };
      } catch (error) {
        lastReason = compactAgentProtocolError_ACU(error);
        protocolRejections += 1;
        if (protocolRejections > retries) {
          throw subagentFailed_ACU(`最终审查连续 ${retries + 1} 次返回不符合契约`, false, { lastReason });
        }
        transcript.push({ role: 'assistant', content: rawText || '(空输出)' });
        transcript.push({ role: 'user', content: `你上一次的输出没有被采纳。原因：${lastReason}\n请修正后重新输出符合终审契约的 JSON 对象。` });
      }
    }
    throw subagentFailed_ACU(`最终审查在 ${maxCalls} 次调用内没有交付契约输出`, false, { lastReason, toolRoundsUsed });
  }

  private async executeToolCalls_ACU(
    calls: ReadonlyArray<AgentToolCall_ACU | AgentWebToolCall_ACU>,
    context: AgentResolveContext_ACU,
    gate: SubagentGate_ACU,
    expandedReads: string[],
    research?: { settings: ContinuationSettings_ACU; cache: ResearcherPageCache_ACU },
    signal?: AbortSignal | null,
  ): Promise<string> {
    throwIfSubagentAborted_ACU(signal);
    const fresh: SubagentMaterial_ACU[] = [];
    const duplicated: string[] = [];
    const seenInBatch = new Set<string>();
    const webSections: string[] = [];
    for (const call of calls) {
      if (call.kind === 'encyclopedia_search' || call.kind === 'encyclopedia_read' || call.kind === 'web_search' || call.kind === 'web_read') {
        if (!research) {
          webSections.push(`出网工具 ${call.kind} 只有 web-researcher 可用，本次未执行。`);
          continue;
        }
        throwIfSubagentAborted_ACU(signal);
        webSections.push(await this.executeWebToolCall_ACU(call, research.settings, research.cache, expandedReads, signal));
        throwIfSubagentAborted_ACU(signal);
        continue;
      }
      if (call.kind === 'read') {
        for (const raw of call.reads) {
          const key = String(raw ?? '').trim();
          if (!key || seenInBatch.has(key)) continue;
          seenInBatch.add(key);
          if (gate.granted.has(key)) { duplicated.push(key); continue; }
          fresh.push(resolveMaterial_ACU(key, context));
        }
        continue;
      }
      const key = `search|${call.isRegex ? 're' : 'kw'}|${[...call.scope].sort().join('+')}|${call.maxResults}|${call.query}`;
      if (seenInBatch.has(key)) continue;
      seenInBatch.add(key);
      const label = `search "${call.query}"（域：${call.scope.join('、')}）`;
      if (gate.granted.has(key)) { duplicated.push(label); continue; }
      fresh.push({ key, label, text: `### 搜索「${call.query}」\n${runAgentSearch_ACU(call, context)}` });
    }

    const sections: string[] = [...webSections];
    if (duplicated.length) {
      sections.push(`以下调阅本次派工已放行，完整内容见上文，不再重注：${duplicated.join('、')}。`);
    }
    if (fresh.length) {
      const items: AgentGateItem_ACU[] = fresh.map(material => ({ label: material.label, text: material.text }));
      const decision = await gateAgentReadBatch_ACU(items, gate.state, gate.config, 0, createAgentTokenCounter_ACU());
      if (decision.allowed) {
        gate.state.grantedTokens += decision.batchTokens;
        for (const material of fresh) {
          gate.granted.add(material.key);
          expandedReads.push(material.label);
        }
        sections.push(...fresh.map(material => material.text));
      } else {
        sections.push(decision.report);
      }
    } else if (!duplicated.length && !webSections.length) {
      sections.push('本次工具批次没有任何有效的读取地址或搜索请求。请检查 read 的 reads 数组与 search 的 query。');
    }
    return `【工具结果】\n${sections.join('\n\n')}`;
  }

  private async executeWebToolCall_ACU(
    call: AgentWebToolCall_ACU,
    settings: ContinuationSettings_ACU,
    cache: ResearcherPageCache_ACU,
    expandedReads: string[],
    signal?: AbortSignal | null,
  ): Promise<string> {
    throwIfSubagentAborted_ACU(signal);
    const client = this.dependencies.webClient ?? (this.dependencies.webClient = new AgentWebClient_ACU());
    const webSettings = settings.webResearch;
    const registerPage = (page: AgentFetchedPage_ACU, query: string): string => {
      const existing = cache.byUrl.get(page.url);
      if (existing) {
        const previous = cache.pages.get(existing);
        if (previous?.status !== 'ok' || !previous.text) {
          cache.pages.set(existing, { ...page, query });
          if (page.status === 'ok' && page.text) cache.pagesUsed += 1;
        }
        return existing;
      }
      const handle = `P${cache.pages.size + 1}`;
      cache.pages.set(handle, { ...page, query });
      cache.byUrl.set(page.url, handle);
      if (page.status === 'ok' && page.text) cache.pagesUsed += 1;
      return handle;
    };
    const renderPage = (handle: string, page: AgentFetchedPage_ACU, reused: boolean): string => {
      const head = `### [页面句柄 ${handle}]「${page.title || '（无标题）'}」来源=${page.source === 'web' ? '网页' : AGENT_ENCYCLOPEDIA_SOURCE_LABELS_ACU[page.source]}｜${page.url}`;
      if (page.status !== 'ok') return `${head}\n抓取失败（${page.status}）：${page.note}`;
      if (reused) return `${head}\n（该页面本次派工已抓取过，原文见上文，不再重注）`;
      return `${head}\n${page.text}`;
    };
    const pagesExhausted = (): string | null => (cache.pagesUsed >= webSettings.maxPages
      ? `本次派工的页面配额已用尽（${webSettings.maxPages} 页）。请基于已抓到的页面交付契约 JSON。`
      : null);

    if (call.kind === 'encyclopedia_search') {
      const sources = call.sources.length ? call.sources : enabledEncyclopediaSources_ACU(webSettings);
      if (!sources.length) return `### 百科检索「${call.query}」\n没有可用的百科来源（设置里全部关闭）。请改用 web_search。`;
      const disabled = call.sources.filter(source => !enabledEncyclopediaSources_ACU(webSettings).includes(source));
      const results = await Promise.all(sources.filter(source => !disabled.includes(source)).map(async source => ({ source, ...(await client.searchEncyclopedia(source, call.query, signal)) })));
      expandedReads.push(`encyclopedia_search "${call.query}"`);
      const lines: string[] = [];
      for (const result of results) {
        const label = AGENT_ENCYCLOPEDIA_SOURCE_LABELS_ACU[result.source];
        if (!result.candidates.length) { lines.push(`- ${label}：无候选${result.note ? `（${result.note}）` : ''}`); continue; }
        lines.push(`- ${label}：`);
        for (const candidate of result.candidates) {
          lines.push(`  · 「${candidate.title}」${candidate.snippet ? `：${candidate.snippet.slice(0, 120)}` : ''}｜精读：{"action":"encyclopedia_read","source":"${candidate.source}","title":"${candidate.title.replace(/"/g, '\\"')}"}`);
        }
      }
      if (disabled.length) lines.push(`- 以下来源在设置里已关闭，未检索：${disabled.map(source => AGENT_ENCYCLOPEDIA_SOURCE_LABELS_ACU[source]).join('、')}`);
      return `### 百科检索「${call.query}」\n${lines.join('\n')}`;
    }
    if (call.kind === 'encyclopedia_read') {
      if (!enabledEncyclopediaSources_ACU(webSettings).includes(call.source)) {
        return `### 百科精读「${call.title}」\n来源 ${AGENT_ENCYCLOPEDIA_SOURCE_LABELS_ACU[call.source]} 在设置里已关闭，未执行。`;
      }
      const exhausted = pagesExhausted();
      if (exhausted) return `### 百科精读「${call.title}」\n${exhausted}`;
      const page = await client.readEncyclopedia(call.source, call.title, webSettings.pageCharLimit, signal);
      const existingHandle = cache.byUrl.get(page.url);
      const existingPage = existingHandle ? cache.pages.get(existingHandle) : undefined;
      const reused = existingPage?.status === 'ok' && !!existingPage.text;
      const handle = registerPage(page, call.title);
      expandedReads.push(`encyclopedia_read ${call.source}:${call.title}`);
      return renderPage(handle, page, reused);
    }
    if (call.kind === 'web_search') {
      const result = await client.webSearch(call.query, webSettings, signal);
      expandedReads.push(`web_search "${call.query}"`);
      if (!result.hits.length) return `### 网页搜索「${call.query}」\n无结果${result.note ? `：${result.note}` : ''}。换更短的关键词、加上作品名，或改用 encyclopedia_search。`;
      const lines = result.hits.map((hit, index) => `${index + 1}. 「${hit.title || '（无标题）'}」${hit.url ? `｜${hit.url}` : ''}${hit.snippet ? `\n   ${hit.snippet.slice(0, 200)}` : ''}`);
      return `### 网页搜索「${call.query}」（提供方：${webSettings.searchProvider}）\n${lines.join('\n')}\nTT 未提供通用网页抓取：上面链接不能直接抓取；若命中百科词条，用 encyclopedia_read 按准确标题精读后再入库。`;
    }
    const exhausted = pagesExhausted();
    if (exhausted) return `### 网页抓取 ${call.url}\n${exhausted}`;
    const page = await client.webRead(call.url, webSettings, this.dependencies.hostOrigin?.(), signal);
    const existingHandle = cache.byUrl.get(page.url);
    const existingPage = existingHandle ? cache.pages.get(existingHandle) : undefined;
    const reused = existingPage?.status === 'ok' && !!existingPage.text;
    const handle = registerPage(page, call.url);
    expandedReads.push(`web_read ${call.url}`);
    return renderPage(handle, page, reused);
  }
}
