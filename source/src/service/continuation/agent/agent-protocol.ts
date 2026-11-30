
import { ContinuationValidationError_ACU, createContinuationError_ACU } from '../model';
import { parseJsonLenient_ACU, parseSqlJsonValue_ACU, salvageTruncatedJson_ACU, stripReasoningBlocks_ACU } from '../lenient-text';
import { parseRestrictedSqlDml_ACU, parseRestrictedSqlDmlTolerant_ACU, type RestrictedSqlStatement_ACU, type RestrictedSqlValue_ACU } from '../../../shared/restricted-sql-dml';
import { normalizeUserRequirementLines_ACU } from './agent-user-requirements';
import {
  AGENT_CHRONOLOGY_PRECISIONS_ACU,
  AGENT_HOOK_IMPORTANCES_ACU,
  AGENT_HOOK_STATUSES_ACU,
  AGENT_REVEAL_STATUSES_ACU,
  AGENT_REVIEW_VERDICTS_ACU,
  AGENT_SEARCH_SCOPES_ACU,
  AGENT_STORY_ARC_SCOPES_ACU,
  AGENT_STORY_ARC_STATUSES_ACU,
  AGENT_VOLUME_NARRATIVE_ROLES_ACU,
  AGENT_WEB_TOOL_ACTIONS_ACU,
  type AgentChronologyDeltaItem_ACU,
  type AgentChronologyPatch_ACU,
  type AgentComposerOutput_ACU,
  type AgentDelegation_ACU,
  type AgentFinalReviewerOutput_ACU,
  type AgentHookDeltaItem_ACU,
  type AgentHookPatch_ACU,
  type AgentInfoGapDeltaItem_ACU,
  type AgentInfoGapPatch_ACU,
  type AgentMainAction_ACU,
  type AgentMaintainerOutput_ACU,
  type AgentModuleDelta_ACU,
  type AgentPlannerOutput_ACU,
  type AgentReviewerOutput_ACU,
  type AgentSearchScope_ACU,
  type AgentStoryArcDeltaItem_ACU,
  type AgentStoryArcPatch_ACU,
  type AgentModuleWriterRole_ACU,
  type AgentSubagentName_ACU,
  type AgentToolCall_ACU,
  type AgentWebRefPatch_ACU,
  type AgentWebRefSource_ACU,
  type AgentWebToolCall_ACU,
  type AgentWritableModule_ACU,
} from './agent-model';

function failProtocol_ACU(reason: string, details?: Record<string, unknown>): never {
  throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_AGENT_PROTOCOL_INVALID', 'agent_loop', reason, true, details));
}

function isRecord_ACU(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readText_ACU(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function readTextList_ACU(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(readText_ACU).filter(Boolean);
}

const JSON_OBJECT_SCAN_LIMIT_ACU = 6;

function balancedObjectFrom_ACU(text: string, start: number): { json: string; end: number } | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (escaped) { escaped = false; continue; }
    if (char === '\\') { escaped = inString; continue; }
    if (char === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return { json: text.slice(start, index + 1), end: index + 1 };
    }
  }
  return null;
}

export function extractFirstJsonObject_ACU(text: string): string | null {
  if (typeof text !== 'string') return null;
  const start = text.indexOf('{');
  if (start < 0) return null;
  return balancedObjectFrom_ACU(text, start)?.json ?? null;
}

export function extractJsonObjects_ACU(text: string): string[] {
  if (typeof text !== 'string') return [];
  const objects: string[] = [];
  let cursor = 0;
  while (objects.length < JSON_OBJECT_SCAN_LIMIT_ACU) {
    const start = text.indexOf('{', cursor);
    if (start < 0) break;
    const balanced = balancedObjectFrom_ACU(text, start);
    if (!balanced) {
      cursor = start + 1;
      continue;
    }
    objects.push(balanced.json);
    cursor = balanced.end;
  }
  return objects;
}

function stripMarkdownFences_ACU(text: string): string {
  return text.replace(/```[a-zA-Z]*\n?/g, '').trim();
}

function normalizeModelText_ACU(raw: string | null | undefined): string {
  return typeof raw === 'string' ? stripReasoningBlocks_ACU(raw) : '';
}

function parseObjectsFrom_ACU(candidate: string): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [];
  for (const extracted of extractJsonObjects_ACU(candidate)) {
    const parsed = parseJsonLenient_ACU(extracted);
    if (isRecord_ACU(parsed)) records.push(parsed);
  }
  return records;
}

export function parseAgentJsonPayload_ACU(raw: string | null | undefined, prefill = '', requiredKeys: readonly string[] = []): Record<string, unknown> {
  const text = normalizeModelText_ACU(raw);
  if (!text.trim()) failProtocol_ACU('内部 AI 返回为空');
  const looksComplete = stripMarkdownFences_ACU(text).startsWith('{');
  const candidates = looksComplete || !prefill ? [text, `${prefill}${text}`] : [`${prefill}${text}`, text];
  let firstParsed: Record<string, unknown> | null = null;
  for (const candidate of candidates) {
    for (const parsed of parseObjectsFrom_ACU(candidate)) {
      if (!requiredKeys.length || requiredKeys.some(key => key in parsed)) return parsed;
      if (!firstParsed) firstParsed = parsed;
    }
  }
  if (firstParsed) return firstParsed;
  failProtocol_ACU(`返回内容不包含可解析的 JSON 对象。模型返回片段：${text.trim().slice(0, 300)}`);
}

export interface AgentJsonPayloadDraft_ACU {
  payload: Record<string, unknown>;
  truncated: boolean;
}

export function parseAgentJsonPayloadDraft_ACU(raw: string | null | undefined, prefill = '', requiredKeys: readonly string[] = []): AgentJsonPayloadDraft_ACU {
  const text = normalizeModelText_ACU(raw);
  if (!text.trim()) failProtocol_ACU('内部 AI 返回为空');
    const looksComplete = stripMarkdownFences_ACU(text).startsWith('{');
    const candidates = looksComplete || !prefill ? [text, `${prefill}${text}`] : [`${prefill}${text}`, text];
  let firstParsed: Record<string, unknown> | null = null;
    for (const candidate of candidates) {
    const stripped = stripMarkdownFences_ACU(candidate);
    const start = stripped.indexOf('{');
    if (start < 0) continue;
    if (balancedObjectFrom_ACU(stripped, start)) {
      for (const parsed of parseObjectsFrom_ACU(stripped)) {
        if (!requiredKeys.length || requiredKeys.some(key => key in parsed)) return { payload: parsed, truncated: false };
        if (!firstParsed) firstParsed = parsed;
      }
      continue;
    }
    const salvaged = salvageTruncatedJson_ACU(stripped);
      if (!salvaged) continue;
      const parsed = parseJsonLenient_ACU(salvaged.json);
      if (isRecord_ACU(parsed) && (!requiredKeys.length || requiredKeys.some(key => key in parsed))) {
        return { payload: parsed, truncated: true };
      }
    }
  if (firstParsed) return { payload: firstParsed, truncated: false };
  failProtocol_ACU(`返回内容不包含可解析的 JSON 对象。模型返回片段：${text.trim().slice(0, 300)}`);
}

function parseDelegations_ACU(value: unknown): AgentDelegation_ACU[] {
  if (!Array.isArray(value) || !value.length) failProtocol_ACU('delegate 动作必须提供非空的 delegations 数组');
  return value.map((raw, index) => {
    if (!isRecord_ACU(raw)) failProtocol_ACU(`delegations[${index}] 必须是对象`);
    const agentName = readText_ACU(raw.agentName);
    const prompt = readText_ACU(raw.prompt);
    if (!agentName) failProtocol_ACU(`delegations[${index}].agentName 不能为空`);
    if (!prompt) failProtocol_ACU(`delegations[${index}].prompt 不能为空`);
    return { agentName, prompt, reads: readTextList_ACU(raw.reads) };
  });
}

const READ_ADDRESS_LIMIT_ACU = 8;

export const AGENT_SEARCH_DEFAULT_MAX_RESULTS_ACU = 30;
export const AGENT_SEARCH_MAX_RESULTS_CAP_ACU = 100;

function parseSearchScope_ACU(value: unknown): AgentSearchScope_ACU[] {
  if (value === undefined || value === null) return [...AGENT_SEARCH_SCOPES_ACU];
  const list = Array.isArray(value) ? value : [value];
  const scopes: AgentSearchScope_ACU[] = [];
  for (const raw of list) {
    const scope = readText_ACU(raw);
    if (!scope) continue;
    if (!(AGENT_SEARCH_SCOPES_ACU as readonly string[]).includes(scope)) {
      failProtocol_ACU(`search 的 scope 只能是 ${AGENT_SEARCH_SCOPES_ACU.join(' / ')}，实际收到：${scope}`);
    }
    if (!scopes.includes(scope as AgentSearchScope_ACU)) scopes.push(scope as AgentSearchScope_ACU);
  }
  return scopes.length ? scopes : [...AGENT_SEARCH_SCOPES_ACU];
}

export function parseAgentToolCall_ACU(payload: Record<string, unknown>): AgentToolCall_ACU {
  const action = readText_ACU(payload.action);
  if (action === 'read') {
    const reads = readTextList_ACU(payload.reads);
    if (!reads.length) failProtocol_ACU('read 动作必须提供非空的 reads 数组（资料地址列表）');
    if (reads.length > READ_ADDRESS_LIMIT_ACU) failProtocol_ACU(`一次 read 最多 ${READ_ADDRESS_LIMIT_ACU} 个地址；请拆成多次或先用 search 缩小范围`);
    return { kind: 'read', reads: [...new Set(reads)] };
  }
  if (action === 'search') {
    const query = readText_ACU(payload.query);
    if (!query) failProtocol_ACU('search 动作必须提供非空 query');
    let maxResults = AGENT_SEARCH_DEFAULT_MAX_RESULTS_ACU;
    if (payload.maxResults !== undefined) {
      if (typeof payload.maxResults !== 'number' || !Number.isInteger(payload.maxResults) || payload.maxResults < 1) {
        failProtocol_ACU('search 的 maxResults 必须是正整数');
      }
      maxResults = Math.min(payload.maxResults, AGENT_SEARCH_MAX_RESULTS_CAP_ACU);
    }
    return { kind: 'search', query, scope: parseSearchScope_ACU(payload.scope), isRegex: payload.isRegex === true, maxResults };
  }
  failProtocol_ACU(`工具动作必须是 read / search，实际收到：${action || '(空)'}`);
}

export const AGENT_TOOL_BATCH_LIMIT_ACU = JSON_OBJECT_SCAN_LIMIT_ACU;

interface ParsedActionObjects_ACU {
  records: Record<string, unknown>[];
}

function collectActionObjects_ACU(raw: string | null | undefined, prefill: string): ParsedActionObjects_ACU {
  const text = normalizeModelText_ACU(raw);
  if (!text.trim()) failProtocol_ACU('内部 AI 返回为空（或只有推理文字，没有任何动作 JSON）');
  const looksComplete = stripMarkdownFences_ACU(text).startsWith('{');
  const candidates = looksComplete || !prefill ? [text, `${prefill}${text}`] : [`${prefill}${text}`, text];
  for (const candidate of candidates) {
    const records = parseObjectsFrom_ACU(candidate).filter(parsed => 'action' in parsed);
    if (records.length) return { records };
  }
  failProtocol_ACU(`返回内容不包含带 action 字段的 JSON 对象。模型返回片段：${text.trim().slice(0, 300)}`);
}

export function parseAgentMainOutput_ACU(raw: string | null | undefined, prefill: string, allowDelegate: boolean): AgentMainAction_ACU {
  const { records } = collectActionObjects_ACU(raw, prefill);
  const toolRecords = records.filter(record => { const action = readText_ACU(record.action); return action === 'read' || action === 'search'; });
  if (toolRecords.length) {
    const calls = toolRecords.slice(0, AGENT_TOOL_BATCH_LIMIT_ACU).map(parseAgentToolCall_ACU);
    return { kind: 'tools', thought: readText_ACU(toolRecords[0].thought), calls };
  }
  return parseAgentMainAction_ACU(records[0], allowDelegate);
}

export function parseAgentSubagentToolCalls_ACU(raw: string | null | undefined, prefill: string): AgentToolCall_ACU[] | null {
  const text = normalizeModelText_ACU(raw);
  if (!text.trim()) return null;
  const looksComplete = stripMarkdownFences_ACU(text).startsWith('{');
  const candidates = looksComplete || !prefill ? [text, `${prefill}${text}`] : [`${prefill}${text}`, text];
  for (const candidate of candidates) {
    const records = parseObjectsFrom_ACU(candidate);
    const toolRecords = records.filter(parsed => { const action = readText_ACU(parsed.action); return action === 'read' || action === 'search'; });
    if (toolRecords.length) return toolRecords.slice(0, AGENT_TOOL_BATCH_LIMIT_ACU).map(parseAgentToolCall_ACU);
    if (records.length) return null;
  }
  return null;
}

const ENCYCLOPEDIA_SOURCE_ALIASES_ACU: Record<string, Exclude<AgentWebRefSource_ACU, 'web'>> = {
  moegirl: 'moegirl', 萌娘百科: 'moegirl', 萌娘: 'moegirl', moe: 'moegirl',
  wikipedia_zh: 'wikipedia_zh', wikipedia: 'wikipedia_zh', zhwiki: 'wikipedia_zh', 维基百科: 'wikipedia_zh', 中文维基: 'wikipedia_zh', 维基: 'wikipedia_zh',
  wikipedia_en: 'wikipedia_en', enwiki: 'wikipedia_en', 英文维基: 'wikipedia_en',
  baidu: 'baidu', baike: 'baidu', 百度百科: 'baidu', 百度: 'baidu',
};

function parseEncyclopediaSource_ACU(value: unknown, path: string): Exclude<AgentWebRefSource_ACU, 'web'> {
  const raw = readText_ACU(value);
  const source = ENCYCLOPEDIA_SOURCE_ALIASES_ACU[raw] ?? ENCYCLOPEDIA_SOURCE_ALIASES_ACU[raw.toLowerCase()];
  if (!source) failProtocol_ACU(`${path} 必须是 moegirl / wikipedia_zh / wikipedia_en / baidu 之一，实际收到：${raw || '(空)'}`);
  return source;
}

export function parseAgentWebToolCall_ACU(payload: Record<string, unknown>): AgentWebToolCall_ACU {
  const action = readText_ACU(payload.action);
  if (action === 'encyclopedia_search') {
    const query = readText_ACU(payload.query);
    if (!query) failProtocol_ACU('encyclopedia_search 必须提供非空 query');
    const rawSources = payload.sources === undefined || payload.sources === null ? [] : (Array.isArray(payload.sources) ? payload.sources : [payload.sources]);
    const sources = [...new Set(rawSources.map((item, index) => parseEncyclopediaSource_ACU(item, `encyclopedia_search.sources[${index}]`)))];
    return { kind: 'encyclopedia_search', query, sources };
  }
  if (action === 'encyclopedia_read') {
    const title = readText_ACU(payload.title);
    if (!title) failProtocol_ACU('encyclopedia_read 必须提供非空 title（词条标题，从 encyclopedia_search 的候选里复制）');
    return { kind: 'encyclopedia_read', source: parseEncyclopediaSource_ACU(payload.source, 'encyclopedia_read.source'), title };
  }
  if (action === 'web_search') {
    const query = readText_ACU(payload.query);
    if (!query) failProtocol_ACU('web_search 必须提供非空 query');
    return { kind: 'web_search', query };
  }
  if (action === 'web_read') {
    const url = readText_ACU(payload.url);
    if (!url) failProtocol_ACU('web_read 必须提供非空 url');
    return { kind: 'web_read', url };
  }
  failProtocol_ACU(`出网工具动作必须是 ${AGENT_WEB_TOOL_ACTIONS_ACU.join(' / ')}，实际收到：${action || '(空)'}`);
}

function isWebToolAction_ACU(action: string): boolean {
  return (AGENT_WEB_TOOL_ACTIONS_ACU as readonly string[]).includes(action);
}

export function parseAgentResearcherToolCalls_ACU(raw: string | null | undefined, prefill: string): Array<AgentToolCall_ACU | AgentWebToolCall_ACU> | null {
  const text = normalizeModelText_ACU(raw);
  if (!text.trim()) return null;
  const looksComplete = stripMarkdownFences_ACU(text).startsWith('{');
  const candidates = looksComplete || !prefill ? [text, `${prefill}${text}`] : [`${prefill}${text}`, text];
  for (const candidate of candidates) {
    const records = parseObjectsFrom_ACU(candidate);
    const toolRecords = records.filter(parsed => {
      const action = readText_ACU(parsed.action);
      return action === 'read' || action === 'search' || isWebToolAction_ACU(action);
    });
    if (toolRecords.length) {
      return toolRecords.slice(0, AGENT_TOOL_BATCH_LIMIT_ACU).map(record => (
        isWebToolAction_ACU(readText_ACU(record.action)) ? parseAgentWebToolCall_ACU(record) : parseAgentToolCall_ACU(record)
      ));
    }
    if (records.length) return null;
  }
  return null;
}

export function parseAgentWritableToolCalls_ACU(raw: string | null | undefined, prefill: string, allowWeb = false): Array<AgentToolCall_ACU | AgentWebToolCall_ACU | { kind: 'write_sql'; sql: string }> | null {
  const text = normalizeModelText_ACU(raw);
  if (!text.trim()) return null;
  const looksComplete = stripMarkdownFences_ACU(text).startsWith('{');
  const candidates = looksComplete || !prefill ? [text, `${prefill}${text}`] : [`${prefill}${text}`, text];
  for (const candidate of candidates) {
    const records = parseObjectsFrom_ACU(candidate);
    if (!records.length) continue;
    const actions = records.map(record => readText_ACU(record.action));
    if (!actions.some(action => action === 'read' || action === 'search' || action === 'write_sql' || (allowWeb && isWebToolAction_ACU(action)))) return null;
    return records.slice(0, AGENT_TOOL_BATCH_LIMIT_ACU).map(record => {
      const action = readText_ACU(record.action);
      if (action === 'write_sql') {
        if (Object.keys(record).some(key => key !== 'action' && key !== 'sql')) failProtocol_ACU('write_sql 只允许 action 和 sql');
        const sql = readText_ACU(record.sql);
        if (!sql) failProtocol_ACU('write_sql 必须提供非空 sql 字符串');
        return { kind: 'write_sql' as const, sql };
      }
      if (allowWeb && isWebToolAction_ACU(action)) return parseAgentWebToolCall_ACU(record);
      return parseAgentToolCall_ACU(record);
    });
  }
  return null;
}

export function parseAgentResearcherWorkingNotes_ACU(raw: string | null | undefined, prefill: string): string[] {
  const text = normalizeModelText_ACU(raw);
  if (!text.trim()) return [];
  const looksComplete = stripMarkdownFences_ACU(text).startsWith('{');
  const candidates = looksComplete || !prefill ? [text, `${prefill}${text}`] : [`${prefill}${text}`, text];
  for (const candidate of candidates) {
    const records = parseObjectsFrom_ACU(candidate);
    const notes: string[] = [];
    for (const record of records) {
      const action = readText_ACU(record.action);
      if (!action || (!isWebToolAction_ACU(action) && action !== 'read' && action !== 'search')) continue;
      const rawNotes = record.notes ?? record.workingNotes;
      const items = Array.isArray(rawNotes) ? rawNotes : [rawNotes];
      for (const item of items) {
        const note = readText_ACU(item);
        if (note) notes.push(note.length > 800 ? `${note.slice(0, 800)}…` : note);
      }
    }
    if (notes.length || records.length) return [...new Set(notes)].slice(0, 12);
  }
  return [];
}

export interface AgentResearcherDraftItem_ACU {
  action: 'upsert' | 'retire';
  id: string;
  pageRef: string;
  title: string;
  tags: string[];
  brief: string;
  summary: string;
  reason: string;
}

export interface AgentResearcherDraft_ACU {
  summary: string;
  expectedRevision: number | undefined;
  items: AgentResearcherDraftItem_ACU[];
  patches: AgentWebRefPatch_ACU[];
}

export function parseAgentResearcherOutput_ACU(payload: Record<string, unknown>): AgentResearcherDraft_ACU {
  const normalizedPayload = normalizeResearcherSqlPayload_ACU(payload);
  const rawDelta = isRecord_ACU(normalizedPayload.delta) ? normalizedPayload.delta : normalizedPayload;
  const expectedRevision = parseWebRefsExpectedRevision_ACU(rawDelta.expectedRevisions ?? normalizedPayload.expectedRevisions);
  const summary = readText_ACU(normalizedPayload.summary);
  const list = rawDelta.webRefs ?? rawDelta.entries ?? rawDelta.items;
  if (list === undefined || list === null) {
    return { summary, expectedRevision, items: [], patches: [] };
  }
  if (!Array.isArray(list)) failProtocol_ACU('delta.webRefs 必须是数组');
  const items: AgentResearcherDraftItem_ACU[] = [];
  const patches: AgentWebRefPatch_ACU[] = [];
  list.forEach((raw, index) => {
    if (!isRecord_ACU(raw)) failProtocol_ACU(`delta.webRefs[${index}] 必须是对象`);
    const actionText = readText_ACU(raw.action) || 'upsert';
    if (actionText === 'patch') {
      const id = readText_ACU(raw.id);
      if (!id) failProtocol_ACU(`delta.webRefs[${index}] 的 patch 需要 id`);
      const patch: AgentWebRefPatch_ACU = { id };
      const pageRef = readText_ACU(raw.pageRef ?? raw.page ?? raw.ref);
      if (pageRef) patch.pageRef = pageRef;
      const title = readText_ACU(raw.name ?? raw.title);
      if (title) patch.title = title;
      const brief = readText_ACU(raw.brief ?? raw.intro ?? raw.oneLine);
      if (brief) patch.brief = brief;
      if (raw.tags !== undefined) patch.tags = readTextList_ACU(raw.tags);
      const detailRaw = raw.detail ?? raw.summary ?? raw.body;
      if (detailRaw !== undefined) patch.summary = typeof detailRaw === 'string' ? detailRaw.trim() : (detailRaw && typeof detailRaw === 'object' ? JSON.stringify(detailRaw, null, 1) : '');
      if (Object.keys(patch).length === 1) failProtocol_ACU(`delta.webRefs[${index}] 的 patch 至少要带一个要修改的字段`);
      patches.push(patch);
      return;
    }
    if (actionText !== 'upsert' && actionText !== 'retire') failProtocol_ACU(`delta.webRefs[${index}].action 必须是 upsert / patch / retire`);
    const action = actionText as 'upsert' | 'retire';
    const id = readText_ACU(raw.id);
    if (action === 'retire') {
      if (!id) failProtocol_ACU(`delta.webRefs[${index}] retire 需要 id`);
      items.push({ action, id, pageRef: '', title: '', tags: [], brief: '', summary: '', reason: readText_ACU(raw.reason) });
      return;
    }
    const pageRef = readText_ACU(raw.pageRef ?? raw.page ?? raw.ref);
    if (!pageRef) failProtocol_ACU(`delta.webRefs[${index}] upsert 必须带 pageRef（工具结果里的页面句柄，如 P1）；不允许手写 url 或原文`);
    const title = readText_ACU(raw.name ?? raw.title);
    if (!title) failProtocol_ACU(`delta.webRefs[${index}]（pageRef=${pageRef}）的 name 不能为空：写这条资料对应的实体名称（角色 / 物品 / 法术 / 事件…）`);
    const brief = readText_ACU(raw.brief ?? raw.intro ?? raw.oneLine);
    if (!brief) failProtocol_ACU(`delta.webRefs[${index}]「${title}」的 brief 不能为空：一句话说清它是什么`);
    const detailRaw = raw.detail ?? raw.summary ?? raw.body;
    const detail = typeof detailRaw === 'string' ? detailRaw.trim() : (detailRaw && typeof detailRaw === 'object' ? JSON.stringify(detailRaw, null, 1) : '');
    items.push({ action, id, pageRef, title, tags: readTextList_ACU(raw.tags), brief, summary: detail, reason: '' });
  });
  return { summary, expectedRevision, items, patches };
}

function parseWebRefsExpectedRevision_ACU(value: unknown): number | undefined {
  if (!isRecord_ACU(value)) return undefined;
  const raw = value.webRefs;
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? raw : undefined;
}

export function parseAgentMainAction_ACU(payload: Record<string, unknown>, allowDelegate: boolean): AgentMainAction_ACU {
  const action = readText_ACU(payload.action);
  const thought = readText_ACU(payload.thought);
  if (action === 'delegate') {
    if (!allowDelegate) failProtocol_ACU('本轮为预算最后一轮，已禁用 delegate，必须输出 finalize 或 block');
    return { kind: 'delegate', thought, delegations: parseDelegations_ACU(payload.delegations) };
  }
  if (action === 'open_round') {
    const focus = readText_ACU(payload.focus).trim();
    if (!focus) failProtocol_ACU('open_round 动作必须提供非空 focus');
    return {
      kind: 'open_round',
      thought,
      focus,
      summary: readText_ACU(payload.summary),
      dispatchWebResearcher: payload.dispatchWebResearcher === true,
    };
  }
  if (action === 'finalize') {
    const instruction = readText_ACU(payload.instruction);
    if (!instruction) failProtocol_ACU('finalize 动作必须提供非空 instruction');
    const rawConstraints = payload.constraints;
    let constraints: { add: string[]; retire: string[] } | null = null;
    if (isRecord_ACU(rawConstraints)) {
      const add = [...new Set([...readTextList_ACU(rawConstraints.add), ...readTextList_ACU(rawConstraints.current)])];
      const retire = [...new Set([...readTextList_ACU(rawConstraints.retire), ...readTextList_ACU(rawConstraints.retired)])];
      if (add.length || retire.length) constraints = { add, retire };
    }
    return { kind: 'finalize', thought, instruction, summary: readText_ACU(payload.summary), constraints };
  }
  if (action === 'block') {
    const reason = readText_ACU(payload.reason);
    if (!reason) failProtocol_ACU('block 动作必须提供 reason');
    return { kind: 'block', thought, reason, unresolved: readTextList_ACU(payload.unresolved) };
  }
  if (action === 'correct_materials') {
    const allowed = ['action', 'thought', 'reason', 'sql', 'settlementStartIndex', 'userMessageId'];
    if (Object.keys(payload).some(key => !allowed.includes(key))) failProtocol_ACU('correct_materials 含未声明的参数');
    const reason = readText_ACU(payload.reason).trim();
    const sql = readText_ACU(payload.sql).trim();
    const start = payload.settlementStartIndex;
    const user = payload.userMessageId;
    if (!reason || (!sql && start === undefined)) {
      const state = (value: unknown): string => value === undefined ? 'missing'
        : value === null ? 'null' : typeof value !== 'string' ? `type:${typeof value}`
          : value.trim() ? 'nonempty' : 'empty';
      failProtocol_ACU(`correct_materials 必须提供 reason 与 sql 或 settlementStartIndex；实际字段状态：reason=${state(payload.reason)}，sql=${state(payload.sql)}，settlementStartIndex=${start === undefined ? 'missing' : typeof start}。`
        + 'reason 与 sql 必须是动作顶层的非空字符串；思考文字不算参数。'
        + '没有业务纠正时使用 open_round，不用空 SQL 或虚构追溯起点。');
    }
    if (payload.sql !== undefined && (typeof payload.sql !== 'string' || !sql)) failProtocol_ACU('sql 必须是非空字符串');
    if (start !== undefined && (typeof start !== 'number' || !Number.isInteger(start) || start < 0)) failProtocol_ACU('settlementStartIndex 必须是非负整数');
    if (start !== undefined && (typeof user !== 'number' || !Number.isInteger(user) || user < 1)) failProtocol_ACU('改变追溯起点必须引用真实用户消息 userMessageId');
    if (start === undefined && user !== undefined) failProtocol_ACU('userMessageId 只能随 settlementStartIndex 提供');
    return { kind: 'correct_materials', thought, reason,
      ...(sql ? { sql } : {}),
      ...(start !== undefined ? { settlementStartIndex: start as number, userMessageId: user as number } : {}),
    };
  }
  if (action === 'adjust_progress') {
    const allowed = ['action', 'thought', 'reason', 'stageId', 'revision', 'nextTurnId', 'completeStage'];
    if (Object.keys(payload).some(key => !allowed.includes(key))) failProtocol_ACU('adjust_progress 含未声明的参数');
    const reason = readText_ACU(payload.reason).trim();
    const stageId = readText_ACU(payload.stageId).trim();
    const revision = payload.revision;
    const nextTurnId = payload.nextTurnId;
    const completeStage = payload.completeStage;
    if (!reason || !stageId) failProtocol_ACU('adjust_progress 必须提供非空 reason 与 stageId');
    if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1) failProtocol_ACU('revision 必须是正整数');
    if (nextTurnId !== undefined && (typeof nextTurnId !== 'string' || !nextTurnId.trim())) failProtocol_ACU('nextTurnId 必须是非空轮次 ID');
    if (completeStage !== undefined && typeof completeStage !== 'boolean') failProtocol_ACU('completeStage 必须是布尔值');
    if ((nextTurnId !== undefined) === (completeStage !== undefined)) failProtocol_ACU('nextTurnId 与 completeStage 必须且只能给一项');
    return { kind: 'adjust_progress', thought, reason, stageId, revision: revision as number,
      ...(typeof nextTurnId === 'string' ? { nextTurnId: nextTurnId.trim() } : { completeStage: completeStage as boolean }),
    };
  }
  if (action === 'read' || action === 'search') {
    return { kind: 'tools', thought, calls: [parseAgentToolCall_ACU(payload)] };
  }
  failProtocol_ACU(`action 必须是 read / search / delegate / open_round / correct_materials / adjust_progress / finalize / block 之一；总纲修改可用 correct_materials 或 delegate arc-architect，阶段大纲修改单独 delegate outline-architect，实际收到：${action || '(空)'}`);
}

export function parseAgentComposerOutput_ACU(payload: Record<string, unknown>): AgentComposerOutput_ACU {
  const instruction = readText_ACU(payload.instruction).trim();
  if (!instruction) failProtocol_ACU('instruction-composer 必须提供非空 instruction');
  const rawConstraints = payload.constraints;
  let constraints: { add: string[]; retire: string[] } | null = null;
  if (isRecord_ACU(rawConstraints)) {
    const add = readTextList_ACU(rawConstraints.add);
    const retire = readTextList_ACU(rawConstraints.retire);
    if (add.length || retire.length) constraints = { add, retire };
  }
  return { instruction, summary: readText_ACU(payload.summary), constraints };
}

function parseCharacterKnowledge_ACU(value: unknown): AgentInfoGapDeltaItem_ACU['characterKnowledge'] {
  const knowledge = Array.isArray(value) ? value : [];
  return knowledge.flatMap(item => {
    if (!isRecord_ACU(item)) return [];
    const name = readText_ACU(item.name);
    return name ? [{ name, knows: readText_ACU(item.knows) }] : [];
  });
}

function parseHookPatch_ACU(raw: Record<string, unknown>, index: number): AgentHookPatch_ACU {
  const id = readText_ACU(raw.id);
  if (!id) failProtocol_ACU(`delta.hooks[${index}] 的 patch 需要 id`);
  const patch: AgentHookPatch_ACU = { id };
  if (typeof raw.summary === 'string' && raw.summary.trim()) patch.summary = raw.summary.trim();
  const status = readText_ACU(raw.status);
  if (status) {
    if (!(AGENT_HOOK_STATUSES_ACU as readonly string[]).includes(status)) failProtocol_ACU(`delta.hooks[${index}] 的 patch.status 非法：${status}`);
    patch.status = status as AgentHookPatch_ACU['status'];
  }
  const importance = readText_ACU(raw.importance);
  if (importance) {
    if (!(AGENT_HOOK_IMPORTANCES_ACU as readonly string[]).includes(importance)) failProtocol_ACU(`delta.hooks[${index}] 的 patch.importance 非法：${importance}`);
    patch.importance = importance as AgentHookPatch_ACU['importance'];
  }
  if (typeof raw.plannedPayoff === 'string') patch.plannedPayoff = raw.plannedPayoff.trim();
  if (Object.keys(patch).length === 1) failProtocol_ACU(`delta.hooks[${index}] 的 patch 至少要带一个要修改的字段`);
  return patch;
}

function parseInfoGapPatch_ACU(raw: Record<string, unknown>, index: number): AgentInfoGapPatch_ACU {
  const id = readText_ACU(raw.id);
  if (!id) failProtocol_ACU(`delta.infoGap[${index}] 的 patch 需要 id`);
  const patch: AgentInfoGapPatch_ACU = { id };
  if (typeof raw.topic === 'string' && raw.topic.trim()) patch.topic = raw.topic.trim();
  if (typeof raw.objectiveFact === 'string') patch.objectiveFact = raw.objectiveFact.trim();
  if (typeof raw.readerKnown === 'string') patch.readerKnown = raw.readerKnown.trim();
  if (Array.isArray(raw.characterKnowledge)) patch.characterKnowledge = parseCharacterKnowledge_ACU(raw.characterKnowledge);
  const revealStatus = readText_ACU(raw.revealStatus);
  if (revealStatus) {
    if (!(AGENT_REVEAL_STATUSES_ACU as readonly string[]).includes(revealStatus)) failProtocol_ACU(`delta.infoGap[${index}] 的 patch.revealStatus 非法：${revealStatus}`);
    patch.revealStatus = revealStatus as AgentInfoGapPatch_ACU['revealStatus'];
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'revealIndex')) {
    if (raw.revealIndex === null) patch.revealIndex = null;
    else if (typeof raw.revealIndex === 'number' && Number.isInteger(raw.revealIndex) && raw.revealIndex >= 0) patch.revealIndex = raw.revealIndex;
    else failProtocol_ACU(`delta.infoGap[${index}] 的 patch.revealIndex 必须是非负整数或 null`);
  }
  if (Object.keys(patch).length === 1) failProtocol_ACU(`delta.infoGap[${index}] 的 patch 至少要带一个要修改的字段`);
  return patch;
}

export interface AgentContractRejection_ACU {
  module: 'hooks' | 'infoGap' | 'storyArc' | 'chronology';
  index: number;
  id: string;
  reason: string;
}

type RejectionSink_ACU = AgentContractRejection_ACU[] | undefined;

function collectItem_ACU(sink: RejectionSink_ACU, module: AgentContractRejection_ACU['module'], index: number, raw: unknown, parse: () => void): void {
  try {
    parse();
  } catch (error) {
    if (!sink || !(error instanceof ContinuationValidationError_ACU) || error.error.code !== 'CONTINUATION_AGENT_PROTOCOL_INVALID') throw error;
    sink.push({ module, index, id: isRecord_ACU(raw) ? readText_ACU(raw.id) : '', reason: error.error.message });
  }
}

function parseHookItems_ACU(value: unknown, rejected?: RejectionSink_ACU): { items: AgentHookDeltaItem_ACU[]; patches: AgentHookPatch_ACU[] } {
  if (value === undefined || value === null) return { items: [], patches: [] };
  if (!Array.isArray(value)) failProtocol_ACU('delta.hooks 必须是数组');
  const items: AgentHookDeltaItem_ACU[] = [];
  const patches: AgentHookPatch_ACU[] = [];
  value.forEach((raw, index) => collectItem_ACU(rejected, 'hooks', index, raw, () => {
    if (!isRecord_ACU(raw)) failProtocol_ACU(`delta.hooks[${index}] 必须是对象`);
    const action = readText_ACU(raw.action);
    if (action === 'patch') { patches.push(parseHookPatch_ACU(raw, index)); return; }
    if (action !== 'upsert' && action !== 'retire') failProtocol_ACU(`delta.hooks[${index}].action 必须是 upsert / patch / retire`);
    const status = readText_ACU(raw.status);
    const importance = readText_ACU(raw.importance);
    items.push({
      action,
      id: readText_ACU(raw.id),
      summary: readText_ACU(raw.summary),
      status: ((AGENT_HOOK_STATUSES_ACU as readonly string[]).includes(status) ? status : 'planted') as AgentHookDeltaItem_ACU['status'],
      importance: ((AGENT_HOOK_IMPORTANCES_ACU as readonly string[]).includes(importance) ? importance : 'mid') as AgentHookDeltaItem_ACU['importance'],
      plantedIndex: typeof raw.plantedIndex === 'number' && Number.isInteger(raw.plantedIndex) && raw.plantedIndex >= 0 ? raw.plantedIndex : -1,
      plannedPayoff: readText_ACU(raw.plannedPayoff),
      reason: readText_ACU(raw.reason),
    });
  }));
  return { items, patches };
}

function parseInfoGapItems_ACU(value: unknown, rejected?: RejectionSink_ACU): { items: AgentInfoGapDeltaItem_ACU[]; patches: AgentInfoGapPatch_ACU[] } {
  if (value === undefined || value === null) return { items: [], patches: [] };
  if (!Array.isArray(value)) failProtocol_ACU('delta.infoGap 必须是数组');
  const items: AgentInfoGapDeltaItem_ACU[] = [];
  const patches: AgentInfoGapPatch_ACU[] = [];
  value.forEach((raw, index) => collectItem_ACU(rejected, 'infoGap', index, raw, () => {
    if (!isRecord_ACU(raw)) failProtocol_ACU(`delta.infoGap[${index}] 必须是对象`);
    const action = readText_ACU(raw.action);
    if (action === 'patch') { patches.push(parseInfoGapPatch_ACU(raw, index)); return; }
    if (action !== 'upsert' && action !== 'retire') failProtocol_ACU(`delta.infoGap[${index}].action 必须是 upsert / patch / retire`);
    const revealStatus = readText_ACU(raw.revealStatus);
    items.push({
      action,
      id: readText_ACU(raw.id),
      topic: readText_ACU(raw.topic),
      objectiveFact: readText_ACU(raw.objectiveFact),
      readerKnown: readText_ACU(raw.readerKnown),
      characterKnowledge: parseCharacterKnowledge_ACU(raw.characterKnowledge),
      revealStatus: ((AGENT_REVEAL_STATUSES_ACU as readonly string[]).includes(revealStatus) ? revealStatus : 'unrevealed') as AgentInfoGapDeltaItem_ACU['revealStatus'],
      revealIndex: typeof raw.revealIndex === 'number' && Number.isInteger(raw.revealIndex) && raw.revealIndex >= 0 ? raw.revealIndex : null,
      reason: readText_ACU(raw.reason),
    });
  }));
  return { items, patches };
}

function parseStageNumbers_ACU(value: unknown, path: string): number[] {
  if (!Array.isArray(value)) failProtocol_ACU(`${path} 必须是阶段编号数组`);
  return value.map(item => {
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 1) failProtocol_ACU(`${path} 的元素必须是从 1 起的整数阶段编号，实际收到：${JSON.stringify(item)}`);
    return item;
  });
}

function parseTargetStageRange_ACU(value: unknown, path: string): { min: number; max: number } {
  if (!isRecord_ACU(value)) failProtocol_ACU(`${path} 必须是包含 min / max 的对象`);
  const { min, max } = value;
  if (!Number.isInteger(min) || (min as number) < 1 || !Number.isInteger(max) || (max as number) < 1) {
    failProtocol_ACU(`${path}.min / max 必须是从 1 起的整数`);
  }
  if ((min as number) > (max as number)) failProtocol_ACU(`${path}.min 不能大于 max`);
  return { min: min as number, max: max as number };
}

function parseStoryArcTextList_ACU(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) failProtocol_ACU(`${path} 必须是字符串数组`);
  return value.map((item, index) => {
    if (typeof item !== 'string' || !item.trim()) failProtocol_ACU(`${path}[${index}] 必须是非空字符串`);
    return item.trim();
  });
}

function parseNarrativeRole_ACU(value: unknown, path: string): AgentStoryArcPatch_ACU['narrativeRole'] {
  const role = readText_ACU(value);
  if (!(AGENT_VOLUME_NARRATIVE_ROLES_ACU as readonly string[]).includes(role)) {
    failProtocol_ACU(`${path} 必须是 ${AGENT_VOLUME_NARRATIVE_ROLES_ACU.join(' / ')}，实际收到：${role || '(空)'}`);
  }
  return role as AgentStoryArcPatch_ACU['narrativeRole'];
}

function parseStoryArcPatch_ACU(raw: Record<string, unknown>, index: number): AgentStoryArcPatch_ACU {
  const id = readText_ACU(raw.id);
  if (!id) failProtocol_ACU(`delta.storyArc[${index}] 的 patch 需要 id`);
  const patch: AgentStoryArcPatch_ACU = { id };
  if (typeof raw.title === 'string' && raw.title.trim()) patch.title = raw.title.trim();
  if (typeof raw.direction === 'string' && raw.direction.trim()) patch.direction = raw.direction.trim();
  if (typeof raw.escalation === 'string') patch.escalation = raw.escalation.trim();
  if (typeof raw.withheld === 'string') patch.withheld = raw.withheld.trim();
  const status = readText_ACU(raw.status);
  if (status) {
    if (!(AGENT_STORY_ARC_STATUSES_ACU as readonly string[]).includes(status)) failProtocol_ACU(`delta.storyArc[${index}] 的 patch.status 非法：${status}，只能是 ${AGENT_STORY_ARC_STATUSES_ACU.join(' / ')}`);
    patch.status = status as AgentStoryArcPatch_ACU['status'];
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'stageNumbers')) patch.stageNumbers = parseStageNumbers_ACU(raw.stageNumbers, `delta.storyArc[${index}].stageNumbers`);
  if (Object.prototype.hasOwnProperty.call(raw, 'completionStageNumber')) {
    const value = raw.completionStageNumber;
    if (value !== null && (!Number.isInteger(value) || (value as number) < 1)) {
      failProtocol_ACU(`delta.storyArc[${index}].completionStageNumber 必须是从 1 起的整数或 null`);
    }
    patch.completionStageNumber = value as number | null;
  }
  if (typeof raw.completionState === 'string') patch.completionState = raw.completionState.trim();
  if (typeof raw.continuationRationale === 'string') patch.continuationRationale = raw.continuationRationale.trim();
  if (Object.prototype.hasOwnProperty.call(raw, 'narrativeRole')) patch.narrativeRole = parseNarrativeRole_ACU(raw.narrativeRole, `delta.storyArc[${index}].narrativeRole`);
  if (Object.prototype.hasOwnProperty.call(raw, 'targetStageRange')) patch.targetStageRange = parseTargetStageRange_ACU(raw.targetStageRange, `delta.storyArc[${index}].targetStageRange`);
  for (const key of ['targetTimeSpan', 'progressCeiling', 'completionRationale'] as const) {
    if (Object.prototype.hasOwnProperty.call(raw, key)) {
      if (typeof raw[key] !== 'string') failProtocol_ACU(`delta.storyArc[${index}].${key} 必须是字符串`);
      patch[key] = raw[key].trim();
    }
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'sustainingThreads')) patch.sustainingThreads = parseStoryArcTextList_ACU(raw.sustainingThreads, `delta.storyArc[${index}].sustainingThreads`);
  if (Object.prototype.hasOwnProperty.call(raw, 'payoffTargets')) patch.payoffTargets = parseStoryArcTextList_ACU(raw.payoffTargets, `delta.storyArc[${index}].payoffTargets`);
  if (Object.keys(patch).length === 1) failProtocol_ACU(`delta.storyArc[${index}] 的 patch 至少要带一个要修改的字段`);
  return patch;
}

function parseStoryArcItems_ACU(value: unknown, rejected?: RejectionSink_ACU): { items: AgentStoryArcDeltaItem_ACU[]; patches: AgentStoryArcPatch_ACU[] } {
  if (value === undefined || value === null) return { items: [], patches: [] };
  if (!Array.isArray(value)) failProtocol_ACU('delta.storyArc 必须是数组');
  const items: AgentStoryArcDeltaItem_ACU[] = [];
  const patches: AgentStoryArcPatch_ACU[] = [];
  value.forEach((raw, index) => collectItem_ACU(rejected, 'storyArc', index, raw, () => {
    if (!isRecord_ACU(raw)) failProtocol_ACU(`delta.storyArc[${index}] 必须是对象`);
    const action = readText_ACU(raw.action);
    if (action === 'patch') { patches.push(parseStoryArcPatch_ACU(raw, index)); return; }
    if (action !== 'upsert' && action !== 'retire') failProtocol_ACU(`delta.storyArc[${index}].action 必须是 upsert / patch / retire`);
    const scope = readText_ACU(raw.scope);
    if (action === 'upsert' && !(AGENT_STORY_ARC_SCOPES_ACU as readonly string[]).includes(scope)) {
      failProtocol_ACU(`delta.storyArc[${index}].scope 必须是 ${AGENT_STORY_ARC_SCOPES_ACU.join(' / ')}，实际收到：${scope || '(空)'}`);
    }
    const status = readText_ACU(raw.status);
    if (action === 'upsert' && status && !(AGENT_STORY_ARC_STATUSES_ACU as readonly string[]).includes(status)) {
      failProtocol_ACU(`delta.storyArc[${index}].status 必须是 ${AGENT_STORY_ARC_STATUSES_ACU.join(' / ')}，实际收到：${status}`);
    }
    items.push({
      action,
      id: readText_ACU(raw.id),
      scope: (scope || 'volume') as AgentStoryArcDeltaItem_ACU['scope'],
      title: readText_ACU(raw.title),
      direction: readText_ACU(raw.direction),
      escalation: readText_ACU(raw.escalation),
      withheld: readText_ACU(raw.withheld),
      status: (status || 'planned') as AgentStoryArcDeltaItem_ACU['status'],
      statusProvided: !!status,
      stageNumbers: raw.stageNumbers === undefined ? [] : parseStageNumbers_ACU(raw.stageNumbers, `delta.storyArc[${index}].stageNumbers`),
      completionStageNumber: raw.completionStageNumber === undefined || raw.completionStageNumber === null ? null : (typeof raw.completionStageNumber === 'number' && Number.isInteger(raw.completionStageNumber) && raw.completionStageNumber >= 1 ? raw.completionStageNumber : failProtocol_ACU(`delta.storyArc[${index}].completionStageNumber 必须是从 1 起的整数或 null`)),
      completionState: readText_ACU(raw.completionState),
      continuationRationale: readText_ACU(raw.continuationRationale),
      narrativeRole: raw.narrativeRole === undefined ? undefined : parseNarrativeRole_ACU(raw.narrativeRole, `delta.storyArc[${index}].narrativeRole`),
      targetStageRange: raw.targetStageRange === undefined ? undefined : parseTargetStageRange_ACU(raw.targetStageRange, `delta.storyArc[${index}].targetStageRange`),
      targetTimeSpan: raw.targetTimeSpan === undefined
        ? undefined
        : (typeof raw.targetTimeSpan === 'string'
          ? raw.targetTimeSpan.trim()
          : failProtocol_ACU(`delta.storyArc[${index}].targetTimeSpan 必须是字符串`)),
      progressCeiling: raw.progressCeiling === undefined
        ? undefined
        : (typeof raw.progressCeiling === 'string'
          ? raw.progressCeiling.trim()
          : failProtocol_ACU(`delta.storyArc[${index}].progressCeiling 必须是字符串`)),
      sustainingThreads: raw.sustainingThreads === undefined ? undefined : parseStoryArcTextList_ACU(raw.sustainingThreads, `delta.storyArc[${index}].sustainingThreads`),
      payoffTargets: raw.payoffTargets === undefined ? undefined : parseStoryArcTextList_ACU(raw.payoffTargets, `delta.storyArc[${index}].payoffTargets`),
      completionRationale: raw.completionRationale === undefined
        ? undefined
        : (typeof raw.completionRationale === 'string'
          ? raw.completionRationale.trim()
          : failProtocol_ACU(`delta.storyArc[${index}].completionRationale 必须是字符串`)),
      reason: readText_ACU(raw.reason),
    });
  }));
  return { items, patches };
}

function parseChronologyEvidenceIndexes_ACU(value: unknown, path: string): number[] {
  if (!Array.isArray(value) || !value.length) {
    failProtocol_ACU(`${path} 必须是非空数组：每条时间事实都要引用真实正文楼层`);
  }
  const evidenceIndexes = value.map(item => {
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 0) {
      failProtocol_ACU(`${path} 的元素必须是非负整数楼层号，实际收到：${JSON.stringify(item)}`);
    }
    return item;
  });
  return [...new Set(evidenceIndexes)].sort((left, right) => left - right);
}

function parseChronologyPatch_ACU(raw: Record<string, unknown>, index: number): AgentChronologyPatch_ACU {
  const id = readText_ACU(raw.id);
  if (!id) failProtocol_ACU(`delta.chronology[${index}] 的 patch 需要 id`);
  const patch: AgentChronologyPatch_ACU = { id };
  if (typeof raw.anchor === 'string' && raw.anchor.trim()) patch.anchor = raw.anchor.trim();
  if (typeof raw.elapsed === 'string' && raw.elapsed.trim()) patch.elapsed = raw.elapsed.trim();
  if (typeof raw.transition === 'string' && raw.transition.trim()) patch.transition = raw.transition.trim();
  const precision = readText_ACU(raw.precision);
  if (precision) {
    if (!(AGENT_CHRONOLOGY_PRECISIONS_ACU as readonly string[]).includes(precision)) {
      failProtocol_ACU(`delta.chronology[${index}] 的 patch.precision 必须是 ${AGENT_CHRONOLOGY_PRECISIONS_ACU.join(' / ')}，实际收到：${precision}`);
    }
    patch.precision = precision as AgentChronologyPatch_ACU['precision'];
  }
  if (raw.evidenceIndexes !== undefined) patch.evidenceIndexes = parseChronologyEvidenceIndexes_ACU(raw.evidenceIndexes, `delta.chronology[${index}] 的 patch.evidenceIndexes`);
  if (Object.keys(patch).length === 1) failProtocol_ACU(`delta.chronology[${index}] 的 patch 至少要带一个要修改的字段`);
  return patch;
}

function parseChronologyItems_ACU(value: unknown, rejected?: RejectionSink_ACU): { items: AgentChronologyDeltaItem_ACU[]; patches: AgentChronologyPatch_ACU[] } {
  if (value === undefined || value === null) return { items: [], patches: [] };
  if (!Array.isArray(value)) failProtocol_ACU('delta.chronology 必须是数组');
  const items: AgentChronologyDeltaItem_ACU[] = [];
  const patches: AgentChronologyPatch_ACU[] = [];
  value.forEach((raw, index) => collectItem_ACU(rejected, 'chronology', index, raw, () => {
    if (!isRecord_ACU(raw)) failProtocol_ACU(`delta.chronology[${index}] 必须是对象`);
    const action = readText_ACU(raw.action);
    if (action === 'patch') { patches.push(parseChronologyPatch_ACU(raw, index)); return; }
    if (action !== 'upsert' && action !== 'retire') failProtocol_ACU(`delta.chronology[${index}].action 必须是 upsert / patch / retire，实际收到：${action || '(空)'}`);
    const id = readText_ACU(raw.id);
    if (!id) failProtocol_ACU(`delta.chronology[${index}] 需要非空 id`);
    if (action === 'retire') {
      items.push({ action, id, anchor: readText_ACU(raw.anchor), elapsed: readText_ACU(raw.elapsed), precision: 'unknown' as const, transition: readText_ACU(raw.transition), evidenceIndexes: [] as number[], reason: readText_ACU(raw.reason) });
      return;
    }
    const anchor = readText_ACU(raw.anchor);
    const elapsed = readText_ACU(raw.elapsed);
    const transition = readText_ACU(raw.transition);
    if (!anchor) failProtocol_ACU(`delta.chronology[${index}].anchor 不能为空：必须给出可用于正文定位的相对时间锚`);
    if (!elapsed) failProtocol_ACU(`delta.chronology[${index}].elapsed 不能为空：无法可靠量化时明确写「未知」或「约……」`);
    if (!transition) failProtocol_ACU(`delta.chronology[${index}].transition 不能为空：写清从上一锚点到本锚点实际发生的时间转换`);
    const precision = readText_ACU(raw.precision);
    if (!(AGENT_CHRONOLOGY_PRECISIONS_ACU as readonly string[]).includes(precision)) {
      failProtocol_ACU(`delta.chronology[${index}].precision 必须是 ${AGENT_CHRONOLOGY_PRECISIONS_ACU.join(' / ')}，实际收到：${precision || '(空)'}`);
    }
    const evidenceIndexes = parseChronologyEvidenceIndexes_ACU(raw.evidenceIndexes, `delta.chronology[${index}].evidenceIndexes`);
    items.push({
      action,
      id,
      anchor,
      elapsed,
      precision: precision as AgentChronologyDeltaItem_ACU['precision'],
      transition,
      evidenceIndexes,
      reason: readText_ACU(raw.reason),
    });
  }));
  return { items, patches };
}

function parseExpectedRevisions_ACU(value: unknown): AgentModuleDelta_ACU['expectedRevisions'] {
  if (!isRecord_ACU(value)) return {};
  const result: AgentModuleDelta_ACU['expectedRevisions'] = {};
  for (const key of ['hooks', 'infoGap', 'constraints', 'storyArc', 'chronology', 'webRefs'] as const) {
    const raw = value[key];
    if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) result[key] = raw;
  }
  return result;
}

const CONTINUATION_SQL_TABLE_MODULE_ACU = {
  hooks: 'hooks',
  info_gap: 'infoGap',
  story_arc: 'storyArc',
  chronology: 'chronology',
  web_refs: 'webRefs',
} as const;

const CONTINUATION_SQL_COLUMNS_ACU: Readonly<Record<string, ReadonlySet<string>>> = {
  hooks: new Set(['id', 'summary', 'status', 'importance', 'planted_index', 'planned_payoff', 'reason', 'expected_revision']),
  info_gap: new Set(['id', 'topic', 'objective_fact', 'reader_known', 'character_knowledge', 'reveal_status', 'reveal_index', 'reason', 'expected_revision']),
  story_arc: new Set([
    'id', 'scope', 'title', 'direction', 'escalation', 'withheld', 'status', 'stage_numbers',
    'completion_stage_number', 'completion_state', 'continuation_rationale', 'narrative_role',
    'target_stage_range', 'target_time_span', 'progress_ceiling', 'sustaining_threads',
    'payoff_targets', 'completion_rationale', 'reason', 'expected_revision',
  ]),
  chronology: new Set(['id', 'anchor', 'elapsed', 'precision', 'transition', 'evidence_indexes', 'reason', 'expected_revision']),
  web_refs: new Set(['id', 'page_ref', 'name', 'brief', 'tags', 'detail', 'reason', 'expected_revision']),
  constraint_proposals: new Set(['text']),
};

function validateContinuationSqlColumns_ACU(table: string, values: Record<string, RestrictedSqlValue_ACU>, path: string): void {
  const allowed = CONTINUATION_SQL_COLUMNS_ACU[table];
  if (!allowed) failProtocol_ACU(`SQL 表不在续写写入白名单：${table}`);
  for (const column of Object.keys(values)) {
    if (!allowed.has(column)) failProtocol_ACU(`SQL 字段不在白名单：${path}.${column}`);
  }
}

function sqlColumnName_ACU(value: string): string {
  return value.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());
}

function canonicalSqlColumn_ACU(table: string, column: string): string {
  const allowed = CONTINUATION_SQL_COLUMNS_ACU[table];
  if (!allowed || allowed.has(column)) return column;
  return [...allowed].find(key => key.replace(/_/g, '') === column
    || FIELD_SQL_COLUMNS_ACU[table]?.[key]?.toLowerCase() === column) ?? column;
}

function normalizeContinuationSqlStatement_ACU(statement: RestrictedSqlStatement_ACU): RestrictedSqlStatement_ACU {
  const normalize = (values: Record<string, RestrictedSqlValue_ACU>): Record<string, RestrictedSqlValue_ACU> => {
    const result: Record<string, RestrictedSqlValue_ACU> = {};
    for (const [column, value] of Object.entries(values)) {
      const key = canonicalSqlColumn_ACU(statement.table, column);
      if (Object.prototype.hasOwnProperty.call(result, key)) failProtocol_ACU(`SQL 同一栏目不能通过不同别名重复写入：${statement.table}.${key}`);
      result[key] = value;
    }
    return result;
  };
  if (statement.kind === 'insert') return { ...statement, values: normalize(statement.values) };
  if (statement.kind === 'update') return { ...statement, values: normalize(statement.values), where: normalize(statement.where) };
  return { ...statement, where: normalize(statement.where) };
}

function sqlProtocolValue_ACU(value: RestrictedSqlValue_ACU): unknown {
  return parseSqlJsonValue_ACU(value);
}

function sqlRecord_ACU(values: Record<string, RestrictedSqlValue_ACU>, omitted: readonly string[] = []): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values)
    .filter(([key]) => !omitted.includes(key))
    .map(([key, value]) => [sqlColumnName_ACU(key), sqlProtocolValue_ACU(value)]));
}

function requireSqlText_ACU(value: RestrictedSqlValue_ACU | undefined, field: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) failProtocol_ACU(`SQL ${field} 必须是非空字符串`);
  return text;
}

function continuationSqlDelta_ACU(statements: readonly RestrictedSqlStatement_ACU[], role: 'maintainer' | 'researcher'): Record<string, unknown> {
  const delta: Record<string, unknown> = { expectedRevisions: {} };
  const revisions = delta.expectedRevisions as Record<string, number>;
  for (const rawStatement of statements) {
    const statement = normalizeContinuationSqlStatement_ACU(rawStatement);
    if (role === 'maintainer' && statement.table !== 'hooks' && statement.table !== 'info_gap' && statement.table !== 'story_arc' && statement.table !== 'chronology' && statement.table !== 'constraint_proposals') failProtocol_ACU(`维护类角色无权写入 ${statement.table}`);
    if (role === 'researcher' && statement.table !== 'web_refs') failProtocol_ACU(`web-researcher 只允许写入 web_refs，实际收到：${statement.table}`);
    if (statement.kind !== 'delete') {
      validateContinuationSqlColumns_ACU(statement.table, statement.values, `${statement.table}.SET`);
      if (statement.kind === 'update' && Object.keys(statement.values).some(key => ['id', 'reason', 'expected_revision'].includes(key))) {
        failProtocol_ACU(`UPDATE ${statement.table} 的 SET不允许 id、reason 或 expected_revision`);
      }
    }
    if (statement.kind !== 'insert') {
      const allowedWhere = new Set(['id', 'expected_revision', 'reason']);
      for (const column of Object.keys(statement.where)) {
        if (!allowedWhere.has(column)) failProtocol_ACU(`SQL WHERE 字段不在白名单：${statement.table}.${column}`);
      }
      const requiredWhere = statement.kind === 'update' ? ['id', 'expected_revision'] : ['id', 'reason', 'expected_revision'];
      for (const column of requiredWhere) {
        if (!Object.prototype.hasOwnProperty.call(statement.where, column)) failProtocol_ACU(`SQL ${statement.table}.WHERE 缺少 ${column}`);
      }
      for (const column of Object.keys(statement.where)) {
        if (!requiredWhere.includes(column)) failProtocol_ACU(`SQL ${statement.table}.WHERE 不允许 ${column}`);
      }
    }
    if (statement.table === 'constraint_proposals') {
      if (statement.kind !== 'insert') failProtocol_ACU('constraint_proposals 只允许 INSERT');
      if (Object.keys(statement.values).some(key => key !== 'text')) failProtocol_ACU('constraint_proposals 只允许 text 字段');
      const list = (delta.constraintProposals ??= []) as unknown[];
      list.push(requireSqlText_ACU(statement.values.text, 'constraint_proposals.text'));
      continue;
    }
    const module = CONTINUATION_SQL_TABLE_MODULE_ACU[statement.table as keyof typeof CONTINUATION_SQL_TABLE_MODULE_ACU];
    if (!module) failProtocol_ACU(`SQL 表不在续写写入白名单：${statement.table}`);
    const list = (delta[module] ??= []) as Array<Record<string, unknown>>;
    const revisionValue = statement.kind === 'insert' ? statement.values.expected_revision : statement.where.expected_revision;
    if (revisionValue !== undefined) {
      if (!Number.isInteger(revisionValue) || Number(revisionValue) < 0) failProtocol_ACU(`SQL ${statement.table}.expected_revision 必须是非负整数`);
      const revision = Number(revisionValue);
      if (revisions[module] !== undefined && revisions[module] !== revision) failProtocol_ACU(`SQL ${statement.table} 的 expected_revision 不一致`);
      revisions[module] = revision;
    }
    if (statement.kind === 'insert') {
      list.push({ action: 'upsert', ...sqlRecord_ACU(statement.values, ['expected_revision']) });
    } else if (statement.kind === 'update') {
      if (statement.table === 'web_refs' || statement.table === 'chronology') {
        const required = statement.table === 'web_refs' ? ['page_ref', 'name', 'brief'] : ['anchor', 'elapsed', 'precision', 'transition', 'evidence_indexes'];
        for (const field of required) if (!(field in statement.values)) failProtocol_ACU(`UPDATE ${statement.table} 需要完整字段 ${field}`);
        list.push({ action: 'upsert', ...sqlRecord_ACU(statement.values), id: requireSqlText_ACU(statement.where.id, `${statement.table}.WHERE id`) });
      } else {
        list.push({ action: 'patch', ...sqlRecord_ACU(statement.values), id: requireSqlText_ACU(statement.where.id, `${statement.table}.WHERE id`) });
      }
    } else {
      list.push({ action: 'retire', id: requireSqlText_ACU(statement.where.id, `${statement.table}.WHERE id`), reason: requireSqlText_ACU(statement.where.reason, `${statement.table}.WHERE reason`) });
    }
  }
  return delta;
}

function normalizeMaintainerSqlPayload_ACU(payload: Record<string, unknown>): Record<string, unknown> {
  if (payload.sql === undefined) return payload;
  if (typeof payload.sql !== 'string') failProtocol_ACU('维护类输出的 sql 必须是字符串');
  if (payload.delta !== undefined) failProtocol_ACU('维护类输出不能同时包含 sql 与 delta');
  for (const field of ['storyArc', 'volumes', 'story_arc', 'expectedRevisions']) {
    if (Object.prototype.hasOwnProperty.call(payload, field)) failProtocol_ACU(`维护类输出不能同时包含 sql 与 JSON 写集字段 ${field}`);
  }
  try {
    const statements = parseRestrictedSqlDml_ACU(payload.sql);
    if (!statements.length) failProtocol_ACU('受限 SQL 不允许空写集');
    return { ...payload, delta: continuationSqlDelta_ACU(statements, 'maintainer') };
  } catch (error) {
    failProtocol_ACU(`受限 SQL 解析失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

function normalizeResearcherSqlPayload_ACU(payload: Record<string, unknown>): Record<string, unknown> {
  if (payload.sql === undefined) return payload;
  if (typeof payload.sql !== 'string') failProtocol_ACU('web-researcher 输出的 sql 必须是字符串');
  if (payload.delta !== undefined) failProtocol_ACU('web-researcher 输出不能同时包含 sql 与 delta');
  for (const field of ['webRefs', 'entries', 'items', 'expectedRevisions']) {
    if (Object.prototype.hasOwnProperty.call(payload, field)) failProtocol_ACU(`web-researcher 输出不能同时包含 sql 与 JSON 写集字段 ${field}`);
  }
  try {
    const statements = parseRestrictedSqlDml_ACU(payload.sql);
    if (!statements.length) failProtocol_ACU('受限 SQL 不允许空写集');
    return { ...payload, delta: continuationSqlDelta_ACU(statements, 'researcher') };
  } catch (error) {
    failProtocol_ACU(`受限 SQL 解析失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

export function parseAgentMaintainerOutput_ACU(payload: Record<string, unknown>): AgentMaintainerOutput_ACU {
  const draft = parseAgentMaintainerOutputDraft_ACU(payload);
  if (draft.rejected.length) failProtocol_ACU(draft.rejected[0].reason, { rejected: draft.rejected.length });
  return draft.output;
}

export interface AgentMaintainerOutputDraft_ACU {
  output: AgentMaintainerOutput_ACU;
  rejected: AgentContractRejection_ACU[];
}

function normalizeStoryArcShape_ACU(payload: Record<string, unknown>, rawDelta: Record<string, unknown>): unknown {
  const candidates = [rawDelta.storyArc, rawDelta.volumes, rawDelta.story_arc, payload.storyArc, payload.volumes, payload.story_arc];
  const merged: unknown[] = [];
  let sawAlternative = false;
  candidates.forEach((candidate, index) => {
    if (Array.isArray(candidate)) {
      if (index > 0 && candidate.length) sawAlternative = true;
      merged.push(...candidate);
    } else if (isRecord_ACU(candidate) && Object.keys(candidate).length) {
      sawAlternative = true;
      merged.push(...Object.entries(candidate).map(([id, value]) => (isRecord_ACU(value) ? { id, action: 'upsert', ...value } : value)));
    }
  });
  if (!sawAlternative && !merged.length) return rawDelta.storyArc;
  return merged;
}

export function parseAgentMaintainerOutputDraft_ACU(payload: Record<string, unknown>): AgentMaintainerOutputDraft_ACU {
  const normalizedPayload = normalizeMaintainerSqlPayload_ACU(payload);
  if (!Object.prototype.hasOwnProperty.call(normalizedPayload, 'delta') || !isRecord_ACU(normalizedPayload.delta)) {
    failProtocol_ACU('维护/总纲契约必须包含 delta 对象；无变化也要返回 delta: {}');
  }
  const rawDelta = normalizedPayload.delta;
  const rejected: AgentContractRejection_ACU[] = [];
  const hooks = parseHookItems_ACU(rawDelta.hooks, rejected);
  const infoGap = parseInfoGapItems_ACU(rawDelta.infoGap, rejected);
  const storyArc = parseStoryArcItems_ACU(normalizeStoryArcShape_ACU(normalizedPayload, rawDelta), rejected);
  const chronology = parseChronologyItems_ACU(rawDelta.chronology, rejected);
  return {
    output: {
    summary: readText_ACU(normalizedPayload.summary),
    delta: {
      expectedRevisions: parseExpectedRevisions_ACU(rawDelta.expectedRevisions ?? normalizedPayload.expectedRevisions),
      hooks: hooks.items,
      hookPatches: hooks.patches,
      infoGap: infoGap.items,
      infoGapPatches: infoGap.patches,
      storyArc: storyArc.items,
      storyArcPatches: storyArc.patches,
      chronology: chronology.items,
      chronologyPatches: chronology.patches,
      constraintProposals: readTextList_ACU(rawDelta.constraintProposals),
    },
    },
    rejected,
  };
}

export function mergeAgentMaintainerOutputs_ACU(base: AgentMaintainerOutput_ACU, incoming: AgentMaintainerOutput_ACU): AgentMaintainerOutput_ACU {
  const mergeById = <T extends { id: string }>(left: readonly T[], right: readonly T[]): T[] => {
    const byId = new Map<string, T>();
    const order: string[] = [];
    let anonymous = 0;
    for (const item of [...left, ...right]) {
      const key = item.id.trim() || `__anonymous_${anonymous++}`;
      if (!byId.has(key)) order.push(key);
      byId.set(key, item);
    }
    return order.map(key => byId.get(key)!);
  };
  const revisions = { ...incoming.delta.expectedRevisions, ...base.delta.expectedRevisions };
  return {
    summary: base.summary || incoming.summary,
    delta: {
      expectedRevisions: revisions,
      hooks: mergeById(base.delta.hooks, incoming.delta.hooks),
      hookPatches: mergeById(base.delta.hookPatches, incoming.delta.hookPatches),
      infoGap: mergeById(base.delta.infoGap, incoming.delta.infoGap),
      infoGapPatches: mergeById(base.delta.infoGapPatches, incoming.delta.infoGapPatches),
      storyArc: mergeById(base.delta.storyArc, incoming.delta.storyArc),
      storyArcPatches: mergeById(base.delta.storyArcPatches, incoming.delta.storyArcPatches),
      chronology: mergeById(base.delta.chronology, incoming.delta.chronology),
      chronologyPatches: mergeById(base.delta.chronologyPatches ?? [], incoming.delta.chronologyPatches ?? []),
      constraintProposals: [...new Set([...base.delta.constraintProposals, ...incoming.delta.constraintProposals])],
    },
  };
}

export function renderAgentContractContinuationRequest_ACU(accepted: AgentMaintainerOutput_ACU, rejected: readonly AgentContractRejection_ACU[], truncated: boolean): string {
  const acceptedIds: string[] = [];
  for (const [label, list] of [
    ['伏笔', [...accepted.delta.hooks, ...accepted.delta.hookPatches]],
    ['信息差', [...accepted.delta.infoGap, ...accepted.delta.infoGapPatches]],
    ['总纲', [...accepted.delta.storyArc, ...accepted.delta.storyArcPatches]],
    ['年代学', [...accepted.delta.chronology, ...(accepted.delta.chronologyPatches ?? [])]],
  ] as const) {
    const ids = list.map(item => item.id).filter(Boolean);
    if (ids.length) acceptedIds.push(`${label}：${ids.join('、')}`);
  }
  const lines: string[] = [];
  if (truncated) {
    lines.push('你上一次的输出在 JSON 中途被截断。截断前已写完整的条目已经收下，不要重发它们；请从被截断的那一条开始，只输出剩余条目。');
  } else {
    lines.push('你上一次的输出大部分已收下，只有下列条目不符合契约，请只重发这些条目（修正后），其余不要重发。');
  }
  if (acceptedIds.length) lines.push(`已收下的条目：${acceptedIds.join('；')}。`);
  if (rejected.length) {
    lines.push('需要修正的条目：');
    for (const item of rejected) lines.push(`- ${item.module}[${item.index}]${item.id ? `（id=${item.id}）` : ''}：${item.reason}`);
  }
  lines.push('回复格式与原契约相同，只是 delta 里各数组只放剩余或修正的条目；summary 可省略；所有条目都写完时 delta 各数组为空即可。');
  return lines.join('\n');
}

export function parseAgentPlannerOutput_ACU(payload: Record<string, unknown>): AgentPlannerOutput_ACU {
  const recommendation = readText_ACU(payload.recommendation);
  if (!recommendation) failProtocol_ACU('策划子代理必须给出 recommendation；资料不足时应先输出 read / search 工具调用补齐资料');
  return {
    summary: readText_ACU(payload.summary),
    recommendation,
    mustPreserve: readTextList_ACU(payload.mustPreserve),
    risks: readTextList_ACU(payload.risks),
  };
}

export function parseAgentReviewerOutput_ACU(payload: Record<string, unknown>): AgentReviewerOutput_ACU {
  const verdict = readText_ACU(payload.verdict);
  if (!(AGENT_REVIEW_VERDICTS_ACU as readonly string[]).includes(verdict)) {
    failProtocol_ACU(`审查子代理的 verdict 必须是 pass / revise / block，实际收到：${verdict || '(空)'}；资料不足时应先输出 read / search 工具调用`);
  }
  return {
    verdict: verdict as AgentReviewerOutput_ACU['verdict'],
    reason: readText_ACU(payload.reason),
    fixes: readTextList_ACU(payload.fixes),
  };
}

export function parseAgentFinalReviewerOutput_ACU(payload: Record<string, unknown>): AgentFinalReviewerOutput_ACU {
  const verdict = readText_ACU(payload.verdict);
  if (!(AGENT_REVIEW_VERDICTS_ACU as readonly string[]).includes(verdict)) {
    failProtocol_ACU(`最终审查的 verdict 必须是 pass / revise / block，实际收到：${verdict || '(空)'}；资料不足时应先输出 read / search 工具调用`);
  }
  return {
    verdict: verdict as AgentFinalReviewerOutput_ACU['verdict'],
    summary: readText_ACU(payload.summary),
    emotionFindings: readTextList_ACU(payload.emotionFindings),
    worldFindings: readTextList_ACU(payload.worldFindings),
    logicFindings: readTextList_ACU(payload.logicFindings),
    requiredFixes: readTextList_ACU(payload.requiredFixes),
    preserve: readTextList_ACU(payload.preserve),
  };
}

export interface AgentRequirementsMaintainerOutput_ACU {
  summary: string;
  requirements: string[];
}

export function parseAgentRequirementsMaintainerOutput_ACU(payload: Record<string, unknown>): AgentRequirementsMaintainerOutput_ACU {
  const summary = readText_ACU(payload.summary);
  if (!summary) failProtocol_ACU('用户要求维护子代理必须给出非空 summary');
  const requirements = normalizeUserRequirementLines_ACU(payload.requirements);
  if (requirements === null) failProtocol_ACU('用户要求维护子代理的 requirements 必须是非空字符串数组（允许空数组，但不允许空串或非字符串条目）');
  return { summary, requirements: requirements as string[] };
}

export function compactAgentProtocolError_ACU(error: unknown): string {
  if (error instanceof ContinuationValidationError_ACU) return `${error.error.code}: ${error.error.message}`;
  return error instanceof Error ? error.message : String(error);
}

export interface AgentModuleSqlFieldIntent_ACU {
  kind: 'insert' | 'update' | 'delete';
  module: AgentWritableModule_ACU;
  id: string;
  fields: Record<string, unknown>;
  expectedRevision?: number;
  reason?: string;
  pageRef?: string;
}

export interface AgentModuleSqlFieldRejection_ACU {
  path: string;
  reason: string;
  repairTarget?: { module: AgentWritableModule_ACU; column: string; value: RestrictedSqlValue_ACU; fields: string[] };
}

export interface AgentModuleSqlFieldParseResult_ACU {
  intents: AgentModuleSqlFieldIntent_ACU[];
  rejected: AgentModuleSqlFieldRejection_ACU[];
  constraintProposals: string[];
}

const FIELD_SQL_COLUMNS_ACU: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  hooks: { summary: 'summary', status: 'status', importance: 'importance', planted_index: 'plantedIndex', planned_payoff: 'plannedPayoff' },
  info_gap: { topic: 'topic', objective_fact: 'objectiveFact', reader_known: 'readerKnown', character_knowledge: 'characterKnowledge', reveal_status: 'revealStatus', reveal_index: 'revealIndex' },
  story_arc: {
    scope: 'scope', title: 'title', direction: 'direction', escalation: 'escalation', withheld: 'withheld', status: 'status',
    stage_numbers: 'stageNumbers', completion_stage_number: 'completionStageNumber', completion_state: 'completionState',
    continuation_rationale: 'continuationRationale', narrative_role: 'narrativeRole', target_stage_range: 'targetStageRange',
    target_time_span: 'targetTimeSpan', progress_ceiling: 'progressCeiling', sustaining_threads: 'sustainingThreads',
    payoff_targets: 'payoffTargets', completion_rationale: 'completionRationale',
  },
  chronology: { anchor: 'anchor', elapsed: 'elapsed', precision: 'precision', transition: 'transition', evidence_indexes: 'evidenceIndexes' },
  web_refs: { name: 'title', brief: 'brief', tags: 'tags', detail: 'summary', page_ref: 'pageRef' },
};

const FIELD_SQL_ROLE_TABLES_ACU: Readonly<Partial<Record<AgentModuleWriterRole_ACU, readonly string[]>>> = {
  'arc-architect': ['story_arc'],
  'hook-cognition-maintainer': ['hooks', 'info_gap', 'chronology'],
  'web-researcher': ['web_refs'],
  main: ['hooks', 'info_gap', 'chronology', 'story_arc'],
};

export function parseAgentModuleSqlFieldWrites_ACU(sql: string, role: AgentModuleWriterRole_ACU): AgentModuleSqlFieldParseResult_ACU {
  const parsed = parseRestrictedSqlDmlTolerant_ACU(sql);
  if (!parsed.statements.length && !parsed.rejected.length) failProtocol_ACU('受限 SQL 不允许空写集');
  const allowed = FIELD_SQL_ROLE_TABLES_ACU[role] ?? [];
  const result: AgentModuleSqlFieldParseResult_ACU = { intents: [], rejected: parsed.rejected.map(item => {
    const target = item.repairTarget;
    const module = target && allowed.includes(target.table)
      ? CONTINUATION_SQL_TABLE_MODULE_ACU[target.table as keyof typeof CONTINUATION_SQL_TABLE_MODULE_ACU] : undefined;
    const columns = target ? FIELD_SQL_COLUMNS_ACU[target.table] : undefined;
    const column = target ? canonicalSqlColumn_ACU(target.table, target.column) : '';
    const field = column === 'id' ? 'id' : columns?.[column];
    const fields = target ? [...new Set(target.columns.map(key => columns?.[canonicalSqlColumn_ACU(target.table, key)])
      .filter((key): key is string => !!key))] : [];
    const identifiable = module && field && ['id', 'summary', 'topic', 'title', 'anchor'].includes(field)
      && typeof target?.value === 'string' && !!target.value.trim() && fields.length > 0;
    return {
      path: `sql[${item.index}]`, reason: `受限 SQL 解析失败，该语句未写入：${item.reason}`,
      ...(identifiable ? { repairTarget: { module, column: field, value: target!.value, fields } } : {}),
    };
  }), constraintProposals: [] };
  parsed.statements.forEach((rawStatement, position) => {
    const index = parsed.statementIndexes[position];
    let statement: RestrictedSqlStatement_ACU;
    try { statement = normalizeContinuationSqlStatement_ACU(rawStatement); }
    catch (error) {
      result.rejected.push({ path: `sql[${index}].${rawStatement.table}`, reason: error instanceof Error ? error.message : String(error) });
      return;
    }
    const path = `sql[${index}].${statement.table}`;
    const reject = (field: string, reason: string) => result.rejected.push({ path: `${path}${field ? `.${field}` : ''}`, reason });
    if (statement.table === 'constraint_proposals') {
      reject('', 'TT 逐栏路径不支持 constraint_proposals：约束提案请走最终契约的 constraintProposals 字段');
      return;
    }
    if (!allowed.includes(statement.table)) { reject('', `角色 ${role} 无权写入 ${statement.table}`); return; }
    const module = CONTINUATION_SQL_TABLE_MODULE_ACU[statement.table as keyof typeof CONTINUATION_SQL_TABLE_MODULE_ACU];
    const columns = FIELD_SQL_COLUMNS_ACU[statement.table];
    if (!module || !columns) { reject('', 'SQL 表不在逐栏写入白名单'); return; }
    const values = statement.kind === 'delete' ? {} : statement.values;
    const where = statement.kind === 'insert' ? statement.values : statement.where;
    const expectedWhere = statement.kind === 'insert' ? null : statement.kind === 'delete' ? ['id', 'expected_revision', 'reason'] : ['id', 'expected_revision'];
    if (expectedWhere && Object.keys(where).some(key => !expectedWhere.includes(key))) { reject('WHERE', 'WHERE 含白名单外条件'); return; }
    const id = where.id;
    if ((typeof id !== 'string' || !id.trim()) && statement.kind !== 'insert') { reject('id', '必须指定非空 ID'); return; }
    const revision = where.expected_revision;
    if (revision !== undefined && (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0)) { reject('expected_revision', '必须是非负整数'); return; }
    if (statement.kind === 'delete') {
      const reason = where.reason;
      if (typeof reason !== 'string' || !reason.trim()) { reject('reason', '退役理由必须是非空字符串'); return; }
      result.intents.push({ kind: 'delete', module, id: String(id).trim(), fields: {}, ...(typeof revision === 'number' ? { expectedRevision: revision } : {}), reason: reason.trim() });
      return;
    }
    const fields: Record<string, unknown> = {};
    let pageRef: string | undefined;
    for (const [column, raw] of Object.entries(values)) {
      if (column === 'reason') { reject(column, 'reason 只允许在 DELETE 的 WHERE 中用于退役'); continue; }
      if (column === 'id' || column === 'expected_revision') {
        if (statement.kind === 'update') reject(column, 'UPDATE 的 SET 不得指定 id 或 expected_revision');
        continue;
      }
      const field = columns[column];
      if (!field) { reject(column, `栏目不在逐栏写入白名单；${statement.table} 可写 SQL 列：${Object.keys(columns).join(', ')}`); continue; }
      if (field === 'pageRef') {
        if (typeof raw !== 'string' || !raw.trim()) reject(column, 'page_ref 必须是本次抓取的非空页面句柄');
        else pageRef = raw.trim();
      } else fields[field] = sqlProtocolValue_ACU(raw);
    }
    if (!Object.keys(fields).length && !pageRef) { reject('', '没有可提交的栏目'); return; }
    result.intents.push({ kind: statement.kind, module, id: typeof id === 'string' ? id.trim() : '', fields, ...(typeof revision === 'number' ? { expectedRevision: revision } : {}), ...(pageRef ? { pageRef } : {}) });
  });
  return result;
}
