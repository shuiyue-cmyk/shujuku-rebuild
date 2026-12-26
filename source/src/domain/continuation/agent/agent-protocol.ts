/**
 * domain/continuation/agent/agent-protocol.ts — continuation agent text protocol (Wave 8A-3).
 *
 * Clean-room port of upstream `d681465c` `agent-protocol.ts` / `agent-model.ts` /
 * `agent-default-prompts-v39.ts` / `agent-main-correction.ts` (guidance only) into
 * strict vnext TypeScript. The internal-AI channel has no native tool calling, so
 * every action is a JSON object in model text; parsing tolerates full reprints,
 * trailing-prefill continuations, markdown fences, reasoning blocks and loose JSON.
 *
 * Zero dependencies on W8A-1/W8A-2: all capabilities (material read, corpus/worldbook
 * search, TT web research, staged writes, history compaction, run-cache recording,
 * prompt-drift checks, handoff summaries) are injected through `AgentToolRuntimePorts`
 * so Wave 8B wires the subsystems with no circular imports.
 */

import type { AiChatMessage } from '../../contracts';

export type AgentChatMessage = AiChatMessage;

// ─── Errors ─────────────────────────────────────────────────────────────────

/** Protocol-level rejection: the model output was not a valid agent action. */
export class AgentProtocolError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(message: string, code: string = 'CONTINUATION_AGENT_PROTOCOL_INVALID', retryable: boolean = true) {
    super(message);
    this.name = 'AgentProtocolError';
    this.code = code;
    this.retryable = retryable;
  }
}

function failProtocol(reason: string): never {
  throw new AgentProtocolError(reason);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function readTextList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const out: string[] = [];
  for (const item of value) {
    const text = readText(item);
    if (text) {
      out.push(text);
    }
  }
  return out;
}

/** Compacts any thrown value into a short, model-facing protocol error string. */
export function compactAgentProtocolError(error: unknown): string {
  if (error instanceof Error) {
    const text = error.message.replace(/\s+/g, ' ').trim();
    return text.length > 500 ? `${text.slice(0, 500)}…` : text;
  }
  return String(error);
}

// ─── Lenient text preprocessing (ported from upstream lenient-text.ts) ───────

const REASONING_TAGS: readonly string[] = ['think', 'thinking', 'reasoning', 'thought', 'analysis'];

/** Strips closed reasoning blocks; an unclosed opening tag is dropped, keeping the answer text. */
export function stripReasoningBlocks(text: string): string {
  if (typeof text !== 'string' || !text) {
    return '';
  }
  let result = text;
  for (const tag of REASONING_TAGS) {
    result = result.replace(new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?</${tag}\\s*>`, 'gi'), '');
    result = result.replace(new RegExp(`</?${tag}(?:\\s[^>]*)?>`, 'gi'), '');
  }
  return result;
}

/**
 * Normalizes loose JSON (comments, single-quoted strings, unquoted keys, trailing
 * commas) into strict JSON, rewriting only outside string literals.
 */
export function sanitizeLooseJson(text: string): string {
  const out: string[] = [];
  let index = 0;
  const length = text.length;
  const isIdentStart = (ch: string): boolean => /[A-Za-z_$]/.test(ch);
  const isIdent = (ch: string): boolean => /[\w$]/.test(ch);
  while (index < length) {
    const ch = text[index] ?? '';
    if (ch === '/' && text[index + 1] === '/') {
      while (index < length && text[index] !== '\n') {
        index += 1;
      }
      continue;
    }
    if (ch === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2);
      index = end < 0 ? length : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let buffer = '"';
      index += 1;
      while (index < length) {
        const current = text[index] ?? '';
        if (current === '\\') {
          const next = text[index + 1] ?? '';
          if (quote === "'" && next === "'") {
            buffer += "'";
            index += 2;
            continue;
          }
          buffer += current + next;
          index += 2;
          continue;
        }
        if (current === quote) {
          index += 1;
          break;
        }
        if (quote === "'" && current === '"') {
          buffer += '\\"';
          index += 1;
          continue;
        }
        if (current === '\n') {
          buffer += '\\n';
          index += 1;
          continue;
        }
        if (current === '\r') {
          index += 1;
          continue;
        }
        buffer += current;
        index += 1;
      }
      out.push(`${buffer}"`);
      continue;
    }
    if (isIdentStart(ch)) {
      let end = index;
      while (end < length && isIdent(text[end] ?? '')) {
        end += 1;
      }
      let probe = end;
      while (probe < length && /\s/.test(text[probe] ?? '')) {
        probe += 1;
      }
      const word = text.slice(index, end);
      if (text[probe] === ':' && word !== 'true' && word !== 'false' && word !== 'null') {
        out.push(`"${word}"`);
        index = end;
        continue;
      }
      out.push(word);
      index = end;
      continue;
    }
    if (ch === ',') {
      let probe = index + 1;
      while (probe < length && /\s/.test(text[probe] ?? '')) {
        probe += 1;
      }
      if (text[probe] === '}' || text[probe] === ']') {
        index += 1;
        continue;
      }
    }
    out.push(ch);
    index += 1;
  }
  return out.join('');
}

/** Strict JSON first; loose-sanitized retry second. Returns undefined when both fail. */
export function parseJsonLenient(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // fall through to loose sanitation
  }
  try {
    return JSON.parse(sanitizeLooseJson(text)) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Salvages truncated JSON: cut at the last point where a nested container closed,
 * drop the unfinished tail element, then close the still-open containers.
 */
export function salvageTruncatedJson(text: string): { json: string; dropped: number } | null {
  if (typeof text !== 'string') {
    return null;
  }
  const start = text.indexOf('{');
  if (start < 0) {
    return null;
  }
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  let lastSafeCut = -1;
  let lastSafeStack: readonly string[] = [];
  for (let index = start; index < text.length; index += 1) {
    const ch = text[index] ?? '';
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = inString;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) {
      continue;
    }
    if (ch === '{' || ch === '[') {
      stack.push(ch === '{' ? '}' : ']');
      continue;
    }
    if (ch === '}' || ch === ']') {
      if (!stack.length) {
        return null;
      }
      stack.pop();
      if (!stack.length) {
        return null;
      }
      lastSafeCut = index + 1;
      lastSafeStack = [...stack];
    }
  }
  if (!stack.length || lastSafeCut < 0) {
    return null;
  }
  let head = text.slice(start, lastSafeCut).replace(/,\s*$/, '');
  head += [...lastSafeStack].reverse().join('');
  return { json: head, dropped: text.length - lastSafeCut };
}

// ─── Balanced-object extraction ─────────────────────────────────────────────

/** Max top-level balanced objects scanned per output (guards against brace debris). */
export const AGENT_JSON_OBJECT_SCAN_LIMIT = 6;

function balancedObjectFrom(text: string, start: number): { json: string; end: number } | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index] ?? '';
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = inString;
      continue;
    }
    if (char === '"') {
      inString = !inString;
      continue;
    }
    if (inString) {
      continue;
    }
    if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        return { json: text.slice(start, index + 1), end: index + 1 };
      }
    }
  }
  return null;
}

/** First balanced JSON object in arbitrary model text (fences/prose tolerated). */
export function extractFirstJsonObject(text: string): string | null {
  if (typeof text !== 'string') {
    return null;
  }
  const start = text.indexOf('{');
  if (start < 0) {
    return null;
  }
  return balancedObjectFrom(text, start)?.json ?? null;
}

/** All top-level balanced JSON objects, in order, capped at the scan limit. */
export function extractJsonObjects(text: string): string[] {
  if (typeof text !== 'string') {
    return [];
  }
  const objects: string[] = [];
  let cursor = 0;
  while (objects.length < AGENT_JSON_OBJECT_SCAN_LIMIT) {
    const start = text.indexOf('{', cursor);
    if (start < 0) {
      break;
    }
    const balanced = balancedObjectFrom(text, start);
    if (!balanced) {
      cursor = start + 1;
      continue;
    }
    objects.push(balanced.json);
    cursor = balanced.end;
  }
  return objects;
}

function stripMarkdownFences(text: string): string {
  return text.replace(/```[a-zA-Z]*\n?/g, '').trim();
}

function normalizeModelText(raw: string | null | undefined): string {
  return typeof raw === 'string' ? stripReasoningBlocks(raw) : '';
}

function parseObjectsFrom(candidate: string): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [];
  for (const extracted of extractJsonObjects(candidate)) {
    const parsed = parseJsonLenient(extracted);
    if (isRecord(parsed)) {
      records.push(parsed);
    }
  }
  return records;
}

function orderCandidates(text: string, prefill: string): string[] {
  const looksComplete = stripMarkdownFences(text).startsWith('{');
  return looksComplete || !prefill ? [text, `${prefill}${text}`] : [`${prefill}${text}`, text];
}

/**
 * Parses one agent protocol payload. Tolerates full reprints, prefill continuations
 * and surrounding prose; `requiredKeys` picks the right object when several exist.
 */
export function parseAgentJsonPayload(
  raw: string | null | undefined,
  prefill: string = '',
  requiredKeys: readonly string[] = [],
): Record<string, unknown> {
  const text = normalizeModelText(raw);
  if (!text.trim()) {
    failProtocol('内部 AI 返回为空');
  }
  let firstParsed: Record<string, unknown> | null = null;
  for (const candidate of orderCandidates(text, prefill)) {
    for (const parsed of parseObjectsFrom(candidate)) {
      if (!requiredKeys.length || requiredKeys.some((key: string): boolean => key in parsed)) {
        return parsed;
      }
      if (!firstParsed) {
        firstParsed = parsed;
      }
    }
  }
  if (firstParsed) {
    return firstParsed;
  }
  return failProtocol(`返回内容不包含可解析的 JSON 对象。模型返回片段：${text.trim().slice(0, 300)}`);
}

export interface AgentJsonPayloadDraft {
  readonly payload: Record<string, unknown>;
  /** Output was truncated mid-JSON; payload holds only complete salvaged entries. */
  readonly truncated: boolean;
}

/**
 * Contract payload draft parsing: a balanced object parses normally; an unbalanced
 * (truncated) one is salvaged so the caller can ask only for the remaining entries.
 * A complete original is never re-salvaged through the prefill concatenation.
 */
export function parseAgentJsonPayloadDraft(
  raw: string | null | undefined,
  prefill: string = '',
  requiredKeys: readonly string[] = [],
): AgentJsonPayloadDraft {
  const text = normalizeModelText(raw);
  if (!text.trim()) {
    failProtocol('内部 AI 返回为空');
  }
  let firstParsed: Record<string, unknown> | null = null;
  for (const candidate of orderCandidates(text, prefill)) {
    const stripped = stripMarkdownFences(candidate);
    const start = stripped.indexOf('{');
    if (start < 0) {
      continue;
    }
    if (balancedObjectFrom(stripped, start)) {
      for (const parsed of parseObjectsFrom(stripped)) {
        if (!requiredKeys.length || requiredKeys.some((key: string): boolean => key in parsed)) {
          return { payload: parsed, truncated: false };
        }
        if (!firstParsed) {
          firstParsed = parsed;
        }
      }
      continue;
    }
    const salvaged = salvageTruncatedJson(stripped);
    if (!salvaged) {
      continue;
    }
    const parsed = parseJsonLenient(salvaged.json);
    if (isRecord(parsed) && (!requiredKeys.length || requiredKeys.some((key: string): boolean => key in parsed))) {
      return { payload: parsed, truncated: true };
    }
  }
  if (firstParsed) {
    return { payload: firstParsed, truncated: false };
  }
  return failProtocol(`返回内容不包含可解析的 JSON 对象。模型返回片段：${text.trim().slice(0, 300)}`);
}

// ─── Action model (ported from upstream agent-model.ts) ─────────────────────

export const AGENT_SEARCH_SCOPES: readonly string[] = ['story', 'tables', 'modules', 'outline', 'worldbook'] as const;
export type AgentSearchScope = 'story' | 'tables' | 'modules' | 'outline' | 'worldbook';

export const AGENT_SEARCH_DEFAULT_MAX_RESULTS = 30;
export const AGENT_SEARCH_MAX_RESULTS_CAP = 100;
/** Max addresses in one read call (prevents copying a whole directory at once). */
export const AGENT_READ_ADDRESS_LIMIT = 8;
/** Max tool calls accepted from one model output (matches the JSON scan limit). */
export const AGENT_TOOL_BATCH_LIMIT = AGENT_JSON_OBJECT_SCAN_LIMIT;

export interface AgentReadCall {
  readonly kind: 'read';
  readonly reads: readonly string[];
}

export interface AgentSearchCall {
  readonly kind: 'search';
  readonly query: string;
  readonly scope: readonly AgentSearchScope[];
  readonly isRegex: boolean;
  readonly maxResults: number;
}

export interface AgentWorldbookSearchCall {
  readonly kind: 'worldbook_search';
  readonly query: string;
  readonly maxResults: number;
}

export type AgentToolCall = AgentReadCall | AgentSearchCall | AgentWorldbookSearchCall;

export type AgentEncyclopediaSource = 'moegirl' | 'wikipedia_zh' | 'wikipedia_en' | 'baidu';

export interface AgentEncyclopediaSearchCall {
  readonly kind: 'encyclopedia_search';
  readonly query: string;
  readonly sources: readonly AgentEncyclopediaSource[];
}

export interface AgentEncyclopediaReadCall {
  readonly kind: 'encyclopedia_read';
  readonly source: AgentEncyclopediaSource;
  readonly title: string;
}

export interface AgentWebSearchCall {
  readonly kind: 'web_search';
  readonly query: string;
}

export interface AgentWebReadCall {
  readonly kind: 'web_read';
  readonly url: string;
}

/** Outbound (TT-host-routed) tools. Executed only through the `webResearch` port. */
export type AgentWebToolCall =
  | AgentEncyclopediaSearchCall
  | AgentEncyclopediaReadCall
  | AgentWebSearchCall
  | AgentWebReadCall;

export const AGENT_WEB_TOOL_ACTIONS: readonly string[] = [
  'encyclopedia_search',
  'encyclopedia_read',
  'web_search',
  'web_read',
] as const;

/** One subagent delegation. Write scope is fixed by role, never negotiated here. */
export interface AgentDelegation {
  readonly agentName: string;
  readonly prompt: string;
  readonly reads: readonly string[];
}

/** Constraints delta carried by finalize / instruction-composer outputs. */
export interface AgentConstraintsDelta {
  readonly add: readonly string[];
  readonly retire: readonly string[];
}

export interface AgentToolsAction {
  readonly kind: 'tools';
  readonly thought: string;
  readonly calls: readonly (AgentToolCall | AgentWebToolCall)[];
}

/** `spawn_subagent` is the canonical name; upstream `delegate` is accepted as an alias. */
export interface AgentSpawnSubagentAction {
  readonly kind: 'spawn_subagent';
  readonly thought: string;
  readonly delegations: readonly AgentDelegation[];
}

export interface AgentOpenRoundAction {
  readonly kind: 'open_round';
  readonly thought: string;
  readonly focus: string;
  readonly summary: string;
  readonly dispatchWebResearcher: boolean;
}

export interface AgentWriteSqlAction {
  readonly kind: 'write_sql';
  readonly thought: string;
  readonly sql: string;
}

/**
 * Main-session material correction (upstream `correct_materials`): restricted SQL
 * for hooks / info_gap / chronology / story_arc, or a settlement-start rebasing.
 */
export interface AgentCorrectMaterialsAction {
  readonly kind: 'correct_materials';
  readonly thought: string;
  readonly reason: string;
  readonly sql?: string;
  readonly settlementStartIndex?: number;
  readonly userMessageId?: number;
}

/**
 * Progress calibration (canonical `calibrate_progress`; upstream `adjust_progress`
 * accepted as an alias). Exactly one of `nextTurnId` / `completeStage` is required
 * unless an explicit `progressDelta` is supplied.
 */
export interface AgentCalibrateProgressAction {
  readonly kind: 'calibrate_progress';
  readonly thought: string;
  readonly reason: string;
  readonly stageId: string;
  readonly revision: number;
  readonly progressDelta?: number;
  readonly nextTurnId?: string;
  readonly completeStage?: boolean;
}

export interface AgentFinalizeAction {
  readonly kind: 'finalize';
  readonly thought: string;
  readonly instruction: string;
  readonly summary: string;
  readonly constraints: AgentConstraintsDelta | null;
}

export interface AgentBlockAction {
  readonly kind: 'block';
  readonly thought: string;
  readonly reason: string;
  readonly unresolved: readonly string[];
}

/** Discriminated union of every main-agent output the loop understands. */
export type AgentMainAction =
  | AgentToolsAction
  | AgentSpawnSubagentAction
  | AgentOpenRoundAction
  | AgentWriteSqlAction
  | AgentCorrectMaterialsAction
  | AgentCalibrateProgressAction
  | AgentFinalizeAction
  | AgentBlockAction;

/** Runtime hard budget. The last iteration reserves one turn to finalize/block. */
export interface AgentRunBudget {
  readonly maxIterations: number;
  readonly maxDelegations: number;
  readonly maxSameAgent: number;
  readonly maxConcurrent: number;
  /** Max read/search tool batches per main-loop run. */
  readonly maxReads: number;
  /** Subagent small-loop tool rounds beyond the first turn. */
  readonly maxExtraReads: number;
}

export const DEFAULT_AGENT_RUN_BUDGET: AgentRunBudget = {
  maxIterations: 8,
  maxDelegations: 6,
  maxSameAgent: 2,
  maxConcurrent: 3,
  maxReads: 8,
  maxExtraReads: 3,
};

export function normalizeAgentRunBudget(partial?: Partial<AgentRunBudget>): AgentRunBudget {
  const clamp = (value: number | undefined, fallback: number, min: number): number => {
    if (value === undefined || !Number.isFinite(value)) {
      return fallback;
    }
    return Math.max(min, Math.floor(value));
  };
  return {
    maxIterations: clamp(partial?.maxIterations, DEFAULT_AGENT_RUN_BUDGET.maxIterations, 1),
    maxDelegations: clamp(partial?.maxDelegations, DEFAULT_AGENT_RUN_BUDGET.maxDelegations, 0),
    maxSameAgent: clamp(partial?.maxSameAgent, DEFAULT_AGENT_RUN_BUDGET.maxSameAgent, 1),
    maxConcurrent: clamp(partial?.maxConcurrent, DEFAULT_AGENT_RUN_BUDGET.maxConcurrent, 1),
    maxReads: clamp(partial?.maxReads, DEFAULT_AGENT_RUN_BUDGET.maxReads, 0),
    maxExtraReads: clamp(partial?.maxExtraReads, DEFAULT_AGENT_RUN_BUDGET.maxExtraReads, 0),
  };
}

// ─── Tool-call parsing ──────────────────────────────────────────────────────

function parseSearchScope(value: unknown): AgentSearchScope[] {
  if (value === undefined || value === null) {
    return [...AGENT_SEARCH_SCOPES] as AgentSearchScope[];
  }
  const list = Array.isArray(value) ? value : [value];
  const scopes: AgentSearchScope[] = [];
  for (const raw of list) {
    const scope = readText(raw);
    if (!scope) {
      continue;
    }
    if (!AGENT_SEARCH_SCOPES.includes(scope)) {
      failProtocol(`search 的 scope 只能是 ${AGENT_SEARCH_SCOPES.join(' / ')}，实际收到：${scope}`);
    }
    const typed = scope as AgentSearchScope;
    if (!scopes.includes(typed)) {
      scopes.push(typed);
    }
  }
  return scopes.length ? scopes : ([...AGENT_SEARCH_SCOPES] as AgentSearchScope[]);
}

function parseMaxResults(payload: Record<string, unknown>, actionName: string): number {
  if (payload.maxResults === undefined) {
    return AGENT_SEARCH_DEFAULT_MAX_RESULTS;
  }
  if (typeof payload.maxResults !== 'number' || !Number.isInteger(payload.maxResults) || payload.maxResults < 1) {
    failProtocol(`${actionName} 的 maxResults 必须是正整数`);
  }
  return Math.min(payload.maxResults, AGENT_SEARCH_MAX_RESULTS_CAP);
}

/**
 * Parses one JSON payload into a local tool call (`read` / `search` /
 * `worldbook_search`). Field errors throw a feed-back-able protocol error.
 */
export function parseAgentToolCall(payload: Record<string, unknown>): AgentToolCall {
  const action = readText(payload.action);
  if (action === 'read') {
    const reads = readTextList(payload.reads);
    if (!reads.length) {
      failProtocol('read 动作必须提供非空的 reads 数组（资料地址列表）');
    }
    if (reads.length > AGENT_READ_ADDRESS_LIMIT) {
      failProtocol(`一次 read 最多 ${AGENT_READ_ADDRESS_LIMIT} 个地址；请拆成多次或先用 search 缩小范围`);
    }
    return { kind: 'read', reads: [...new Set(reads)] };
  }
  if (action === 'search') {
    const query = readText(payload.query);
    if (!query) {
      failProtocol('search 动作必须提供非空 query');
    }
    return {
      kind: 'search',
      query,
      scope: parseSearchScope(payload.scope),
      isRegex: payload.isRegex === true,
      maxResults: parseMaxResults(payload, 'search'),
    };
  }
  if (action === 'worldbook_search') {
    const query = readText(payload.query);
    if (!query) {
      failProtocol('worldbook_search 动作必须提供非空 query');
    }
    return { kind: 'worldbook_search', query, maxResults: parseMaxResults(payload, 'worldbook_search') };
  }
  return failProtocol(`工具动作必须是 read / search / worldbook_search，实际收到：${action || '(空)'}`);
}

const ENCYCLOPEDIA_SOURCE_ALIASES: Readonly<Record<string, AgentEncyclopediaSource>> = {
  moegirl: 'moegirl',
  萌娘百科: 'moegirl',
  萌娘: 'moegirl',
  moe: 'moegirl',
  wikipedia_zh: 'wikipedia_zh',
  wikipedia: 'wikipedia_zh',
  zhwiki: 'wikipedia_zh',
  维基百科: 'wikipedia_zh',
  中文维基: 'wikipedia_zh',
  维基: 'wikipedia_zh',
  wikipedia_en: 'wikipedia_en',
  enwiki: 'wikipedia_en',
  英文维基: 'wikipedia_en',
  baidu: 'baidu',
  baike: 'baidu',
  百度百科: 'baidu',
  百度: 'baidu',
};

function parseEncyclopediaSource(value: unknown, path: string): AgentEncyclopediaSource {
  const raw = readText(value);
  const source = ENCYCLOPEDIA_SOURCE_ALIASES[raw] ?? ENCYCLOPEDIA_SOURCE_ALIASES[raw.toLowerCase()];
  if (!source) {
    failProtocol(`${path} 必须是 moegirl / wikipedia_zh / wikipedia_en / baidu 之一，实际收到：${raw || '(空)'}`);
  }
  return source;
}

/** Parses one JSON payload into an outbound web tool call (encyclopedia / web). */
export function parseAgentWebToolCall(payload: Record<string, unknown>): AgentWebToolCall {
  const action = readText(payload.action);
  if (action === 'encyclopedia_search') {
    const query = readText(payload.query);
    if (!query) {
      failProtocol('encyclopedia_search 必须提供非空 query');
    }
    const rawSources = payload.sources === undefined || payload.sources === null
      ? []
      : (Array.isArray(payload.sources) ? payload.sources : [payload.sources]);
    const sources = [...new Set(rawSources.map((item: unknown, index: number): AgentEncyclopediaSource =>
      parseEncyclopediaSource(item, `encyclopedia_search.sources[${index}]`)))];
    return { kind: 'encyclopedia_search', query, sources };
  }
  if (action === 'encyclopedia_read') {
    const title = readText(payload.title);
    if (!title) {
      failProtocol('encyclopedia_read 必须提供非空 title（词条标题，从 encyclopedia_search 的候选里复制）');
    }
    return { kind: 'encyclopedia_read', source: parseEncyclopediaSource(payload.source, 'encyclopedia_read.source'), title };
  }
  if (action === 'web_search') {
    const query = readText(payload.query);
    if (!query) {
      failProtocol('web_search 必须提供非空 query');
    }
    return { kind: 'web_search', query };
  }
  if (action === 'web_read') {
    const url = readText(payload.url);
    if (!url) {
      failProtocol('web_read 必须提供非空 url');
    }
    return { kind: 'web_read', url };
  }
  return failProtocol(`出网工具动作必须是 ${AGENT_WEB_TOOL_ACTIONS.join(' / ')}，实际收到：${action || '(空)'}`);
}

function isWebToolAction(action: string): boolean {
  return AGENT_WEB_TOOL_ACTIONS.includes(action);
}

const LOCAL_TOOL_ACTIONS: readonly string[] = ['read', 'search', 'worldbook_search'] as const;

/** Actions that form a concurrent tool batch inside one model output. */
export const AGENT_TOOL_BATCH_ACTIONS: readonly string[] = [
  'read',
  'search',
  'worldbook_search',
  'web_search',
  'encyclopedia_search',
  'encyclopedia_read',
  'web_read',
] as const;

function parseToolBatchRecord(record: Record<string, unknown>): AgentToolCall | AgentWebToolCall {
  const action = readText(record.action);
  return isWebToolAction(action) ? parseAgentWebToolCall(record) : parseAgentToolCall(record);
}

/** Parses a `write` / `sql_write` / `write_sql` payload (main-agent staged write only). */
export function parseAgentWriteCall(payload: Record<string, unknown>): AgentWriteSqlAction {
  const allowed = ['action', 'thought', 'sql'];
  if (Object.keys(payload).some((key: string): boolean => !allowed.includes(key))) {
    failProtocol('write_sql 只允许 action、thought 与 sql 三个字段');
  }
  const sql = readText(payload.sql);
  if (!sql) {
    failProtocol('write_sql 必须提供非空 sql 字符串');
  }
  return { kind: 'write_sql', thought: readText(payload.thought), sql };
}

// ─── Main-action parsing ────────────────────────────────────────────────────

function parseDelegations(value: unknown): AgentDelegation[] {
  if (!Array.isArray(value) || !value.length) {
    failProtocol('spawn_subagent 动作必须提供非空的 delegations 数组');
  }
  return value.map((raw: unknown, index: number): AgentDelegation => {
    if (!isRecord(raw)) {
      failProtocol(`delegations[${index}] 必须是对象`);
    }
    const agentName = readText(raw.agentName) || readText(raw.name) || readText(raw.agent);
    const prompt = readText(raw.prompt) || readText(raw.task);
    if (!agentName) {
      failProtocol(`delegations[${index}].agentName 不能为空`);
    }
    if (!prompt) {
      failProtocol(`delegations[${index}].prompt 不能为空`);
    }
    // Legacy `writes` hints are ignored: write scope is fixed by subagent role.
    return { agentName, prompt, reads: readTextList(raw.reads) };
  });
}

function parseConstraintsDelta(rawConstraints: unknown, legacy: boolean): AgentConstraintsDelta | null {
  if (!isRecord(rawConstraints)) {
    return null;
  }
  const add = legacy
    ? [...new Set([...readTextList(rawConstraints.add), ...readTextList(rawConstraints.current)])]
    : readTextList(rawConstraints.add);
  const retire = legacy
    ? [...new Set([...readTextList(rawConstraints.retire), ...readTextList(rawConstraints.retired)])]
    : readTextList(rawConstraints.retire);
  return add.length || retire.length ? { add, retire } : null;
}

function fieldState(value: unknown): string {
  if (value === undefined) {
    return 'missing';
  }
  if (value === null) {
    return 'null';
  }
  if (typeof value !== 'string') {
    return `type:${typeof value}`;
  }
  return value.trim() ? 'nonempty' : 'empty';
}

/**
 * Parses one JSON payload into a main-agent action.
 * Accepts upstream action names plus aliases: `spawn_subagent`=`delegate`,
 * `write`/`sql_write`=`write_sql`, `calibrate_progress`=`adjust_progress`,
 * `finish`=`finalize`. `allowSpawnSubagent=false` (final budget iteration)
 * rejects spawning exactly like upstream.
 */
export function parseAgentMainAction(payload: Record<string, unknown>, allowSpawnSubagent: boolean = true): AgentMainAction {
  const action = readText(payload.action);
  const thought = readText(payload.thought);

  if (action === 'spawn_subagent' || action === 'delegate') {
    if (!allowSpawnSubagent) {
      failProtocol('本轮为预算最后一轮，已禁用 spawn_subagent/delegate，必须输出 finalize 或 block');
    }
    return { kind: 'spawn_subagent', thought, delegations: parseDelegations(payload.delegations) };
  }
  if (action === 'open_round') {
    const focus = readText(payload.focus);
    if (!focus) {
      failProtocol('open_round 动作必须提供非空 focus');
    }
    return {
      kind: 'open_round',
      thought,
      focus,
      summary: readText(payload.summary),
      dispatchWebResearcher: payload.dispatchWebResearcher === true,
    };
  }
  if (action === 'write' || action === 'sql_write' || action === 'write_sql') {
    return parseAgentWriteCall(payload);
  }
  if (action === 'finalize' || action === 'finish') {
    const instruction = readText(payload.instruction);
    if (!instruction) {
      failProtocol('finalize 动作必须提供非空 instruction');
    }
    return {
      kind: 'finalize',
      thought,
      instruction,
      summary: readText(payload.summary),
      constraints: parseConstraintsDelta(payload.constraints, true),
    };
  }
  if (action === 'block') {
    const reason = readText(payload.reason);
    if (!reason) {
      failProtocol('block 动作必须提供 reason');
    }
    return { kind: 'block', thought, reason, unresolved: readTextList(payload.unresolved) };
  }
  if (action === 'correct_materials') {
    return parseCorrectMaterialsAction(payload, thought);
  }
  if (action === 'calibrate_progress' || action === 'adjust_progress') {
    return parseCalibrateProgressAction(payload, thought);
  }
  if (LOCAL_TOOL_ACTIONS.includes(action) || isWebToolAction(action)) {
    return { kind: 'tools', thought, calls: [parseToolBatchRecord(payload)] };
  }
  return failProtocol(
    `action 必须是 read / search / worldbook_search / web_search / spawn_subagent / write / calibrate_progress / open_round / correct_materials / finalize / block 之一；实际收到：${action || '(空)'}`,
  );
}

function parseCorrectMaterialsAction(payload: Record<string, unknown>, thought: string): AgentCorrectMaterialsAction {
  const allowed = ['action', 'thought', 'reason', 'sql', 'settlementStartIndex', 'userMessageId'];
  if (Object.keys(payload).some((key: string): boolean => !allowed.includes(key))) {
    failProtocol('correct_materials 含未声明的参数');
  }
  const reason = readText(payload.reason);
  const sql = readText(payload.sql);
  const start = payload.settlementStartIndex;
  const user = payload.userMessageId;
  if (!reason || (!sql && start === undefined)) {
    failProtocol(
      `correct_materials 必须提供 reason 与 sql 或 settlementStartIndex；实际字段状态：reason=${fieldState(payload.reason)}，sql=${fieldState(payload.sql)}，settlementStartIndex=${start === undefined ? 'missing' : typeof start}。`
      + 'reason 与 sql 必须是动作顶层的非空字符串；思考文字不算参数。没有业务纠正时使用 open_round，不用空 SQL 或虚构追溯起点。',
    );
  }
  if (payload.sql !== undefined && (typeof payload.sql !== 'string' || !sql)) {
    failProtocol('sql 必须是非空字符串');
  }
  if (start !== undefined && (typeof start !== 'number' || !Number.isInteger(start) || start < 0)) {
    failProtocol('settlementStartIndex 必须是非负整数');
  }
  if (start !== undefined && (typeof user !== 'number' || !Number.isInteger(user) || user < 1)) {
    failProtocol('改变追溯起点必须引用真实用户消息 userMessageId');
  }
  if (start === undefined && user !== undefined) {
    failProtocol('userMessageId 只能随 settlementStartIndex 提供');
  }
  const base: AgentCorrectMaterialsAction = sql
    ? { kind: 'correct_materials', thought, reason, sql }
    : { kind: 'correct_materials', thought, reason };
  if (start !== undefined) {
    return {
      ...base,
      settlementStartIndex: start as number,
      userMessageId: user as number,
    };
  }
  return base;
}

function parseCalibrateProgressAction(payload: Record<string, unknown>, thought: string): AgentCalibrateProgressAction {
  const allowed = ['action', 'thought', 'reason', 'stageId', 'revision', 'progressDelta', 'nextTurnId', 'completeStage'];
  if (Object.keys(payload).some((key: string): boolean => !allowed.includes(key))) {
    failProtocol('calibrate_progress 含未声明的参数');
  }
  const reason = readText(payload.reason);
  const stageId = readText(payload.stageId);
  const revision = payload.revision;
  const progressDelta = payload.progressDelta;
  const nextTurnId = payload.nextTurnId;
  const completeStage = payload.completeStage;
  if (!reason || !stageId) {
    failProtocol('calibrate_progress 必须提供非空 reason 与 stageId');
  }
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1) {
    failProtocol('revision 必须是正整数');
  }
  if (progressDelta !== undefined && (typeof progressDelta !== 'number' || !Number.isInteger(progressDelta))) {
    failProtocol('progressDelta 必须是整数（可为负数，表示回退轮次）');
  }
  if (nextTurnId !== undefined && (typeof nextTurnId !== 'string' || !nextTurnId.trim())) {
    failProtocol('nextTurnId 必须是非空轮次 ID');
  }
  if (completeStage !== undefined && typeof completeStage !== 'boolean') {
    failProtocol('completeStage 必须是布尔值');
  }
  const hasTarget = nextTurnId !== undefined || completeStage !== undefined;
  if (hasTarget && nextTurnId !== undefined && completeStage !== undefined) {
    failProtocol('nextTurnId 与 completeStage 必须且只能给一项');
  }
  if (!hasTarget && progressDelta === undefined) {
    failProtocol('nextTurnId 与 completeStage 必须且只能给一项，或提供 progressDelta');
  }
  const base: AgentCalibrateProgressAction = {
    kind: 'calibrate_progress',
    thought,
    reason,
    stageId,
    revision: revision as number,
    ...(typeof progressDelta === 'number' ? { progressDelta } : {}),
  };
  if (typeof nextTurnId === 'string') {
    return { ...base, nextTurnId: nextTurnId.trim() };
  }
  if (typeof completeStage === 'boolean') {
    return { ...base, completeStage };
  }
  return base;
}

interface ParsedActionObjects {
  readonly records: Record<string, unknown>[];
}

function collectActionObjects(raw: string | null | undefined, prefill: string): ParsedActionObjects {
  const text = normalizeModelText(raw);
  if (!text.trim()) {
    failProtocol('内部 AI 返回为空（或只有推理文字，没有任何动作 JSON）');
  }
  for (const candidate of orderCandidates(text, prefill)) {
    const records = parseObjectsFrom(candidate).filter((parsed: Record<string, unknown>): boolean => 'action' in parsed);
    if (records.length) {
      return { records };
    }
  }
  return failProtocol(`返回内容不包含带 action 字段的 JSON 对象。模型返回片段：${text.trim().slice(0, 300)}`);
}

/**
 * Parses one complete main-agent output. Any read/search/worldbook/web tool object
 * makes the whole output a concurrent tool batch (decision objects are ignored,
 * they must be re-emitted alone after tool results); otherwise a single action.
 */
export function parseAgentMainOutput(raw: string | null | undefined, prefill: string = '', allowSpawnSubagent: boolean = true): AgentMainAction {
  const { records } = collectActionObjects(raw, prefill);
  const toolRecords = records.filter((record: Record<string, unknown>): boolean =>
    AGENT_TOOL_BATCH_ACTIONS.includes(readText(record.action)));
  if (toolRecords.length) {
    const first = toolRecords[0] as Record<string, unknown>;
    const calls = toolRecords
      .slice(0, AGENT_TOOL_BATCH_LIMIT)
      .map((record: Record<string, unknown>): AgentToolCall | AgentWebToolCall => parseToolBatchRecord(record));
    return { kind: 'tools', thought: readText(first.thought), calls };
  }
  const first = records[0] as Record<string, unknown>;
  return parseAgentMainAction(first, allowSpawnSubagent);
}

/**
 * Extracts a restricted subagent tool batch (read/search/worldbook/web only).
 * Returns null when the output carries no tool objects (caller parses the final
 * contract). Malformed tool objects throw a protocol error for correction turns.
 */
export function parseAgentSubagentToolCalls(
  raw: string | null | undefined,
  prefill: string = '',
): (AgentToolCall | AgentWebToolCall)[] | null {
  const text = normalizeModelText(raw);
  if (!text.trim()) {
    return null;
  }
  for (const candidate of orderCandidates(text, prefill)) {
    const records = parseObjectsFrom(candidate);
    const toolRecords = records.filter((parsed: Record<string, unknown>): boolean =>
      AGENT_TOOL_BATCH_ACTIONS.includes(readText(parsed.action)));
    if (toolRecords.length) {
      return toolRecords
        .slice(0, AGENT_TOOL_BATCH_LIMIT)
        .map((record: Record<string, unknown>): AgentToolCall | AgentWebToolCall => parseToolBatchRecord(record));
    }
    if (records.length) {
      return null;
    }
  }
  return null;
}

/** Researcher tool extraction is the same restricted batch (web family included). */
export function parseAgentResearcherToolCalls(
  raw: string | null | undefined,
  prefill: string = '',
): (AgentToolCall | AgentWebToolCall)[] | null {
  return parseAgentSubagentToolCalls(raw, prefill);
}

export interface AgentComposerOutput {
  readonly summary: string;
  readonly instruction: string;
  readonly constraints: AgentConstraintsDelta | null;
}

/** Parses instruction-composer output: non-empty instruction, tolerant constraints. */
export function parseAgentComposerOutput(payload: Record<string, unknown>): AgentComposerOutput {
  const instruction = readText(payload.instruction);
  if (!instruction) {
    failProtocol('instruction-composer 必须提供非空 instruction');
  }
  return {
    instruction,
    summary: readText(payload.summary),
    constraints: parseConstraintsDelta(payload.constraints, false),
  };
}

/** One-line label for a main action, used in session logs and digests. */
export function describeAgentActionLabel(action: AgentMainAction): string {
  if (action.kind === 'tools') {
    return `调用 ${action.calls.length} 个 read/search/worldbook/web 工具`;
  }
  if (action.kind === 'spawn_subagent') {
    return `派生子代理 ${action.delegations.length} 项`;
  }
  if (action.kind === 'open_round') {
    return '开启本轮并产出宿主生成指导';
  }
  if (action.kind === 'write_sql') {
    return '暂存写入（write_sql）';
  }
  if (action.kind === 'correct_materials') {
    return '主会话纠正资料';
  }
  if (action.kind === 'calibrate_progress') {
    return '校准续写进度';
  }
  if (action.kind === 'finalize') {
    return '交付写作指导';
  }
  return '阻断本轮';
}

// ─── Malformed-output correction guidance (upstream agent-main-correction) ───

export interface AgentCorrectionGuideInput {
  readonly reason: string;
  readonly allowSpawnSubagent?: boolean;
  readonly hasExecutableTurn?: boolean;
  readonly latestUserMessageId?: number | null;
  readonly moduleRevisions?: Readonly<Record<string, number>>;
}

/**
 * Renders the self-correction turn fed back after a protocol rejection. Fast models
 * follow a concrete legal example far better than "please fix it", so the guide is
 * state-aware: material corrections get only correction structure (an open_round
 * example would tempt empty-SQL fabrication).
 */
export function renderAgentCorrectionGuide(input: AgentCorrectionGuideInput): string {
  const lines: string[] = [
    `你上一次的输出没有被采纳。原因：${input.reason}`,
    '重新输出一个完整动作 JSON 对象（可在前面写少量思路，但不要 <think> 块、不要 Markdown 围栏），不续写被拒残片、不输出裸 SQL。',
  ];
  if (input.reason.includes('correct_materials') || input.reason.includes('settlementStartIndex')) {
    lines.push('reason 是非空纠正依据；sql 是非空受限 INSERT/UPDATE/DELETE。两者写在同一动作对象里，不能把 SQL 放在 thought 或动作外。只有用户明确要求改变追溯起点时才用 settlementStartIndex，并同时给最新真实用户消息 userMessageId；不要为修复格式错误跳过历史。');
    lines.push(JSON.stringify({ action: 'correct_materials', reason: '已核实的纠正依据', sql: '<依据真实正文、真实 ID 与当前模块修订号的非空受限 SQL>' }));
    lines.push('示例内容不可原样提交；没有实际纠正时改用 open_round，不用空 SQL 或伪造起点满足校验。');
    if (input.latestUserMessageId !== undefined && input.latestUserMessageId !== null) {
      lines.push(`最新真实用户消息 ID：${input.latestUserMessageId}。`);
    }
    if (input.moduleRevisions) {
      lines.push(`模块修订号：${JSON.stringify(input.moduleRevisions)}。`);
    }
    return lines.join('\n');
  }
  lines.push('{"action":"open_round","focus":"依据本轮目标与真实正文确定的场景焦点"}');
  lines.push('需要核对具体缺口时输出 {"action":"read","reads":["真实授权地址"]} 或 {"action":"search","query":"具体缺口"}，不要重复已完整注入的资料。');
  if (input.allowSpawnSubagent === true) {
    lines.push('仅在需要重规划时 spawn_subagent；delegations 每项给目录中的 agentName、prompt 与 reads。');
  }
  if (input.hasExecutableTurn === true) {
    lines.push('{"action":"finalize","instruction":"承接：……\\n本轮场景任务：……\\n必须发生的变化：……","summary":"一句话要点"}');
  }
  lines.push('{"action":"block","reason":"关键缺口或需要用户裁决的具体原因","unresolved":["具体缺口"]}');
  return lines.join('\n');
}

/** Upstream-parity alias for {@link renderAgentCorrectionGuide}. */
export function renderMainProtocolRejection(
  reason: string,
  options?: { readonly allowSpawnSubagent?: boolean; readonly hasExecutableTurn?: boolean },
): string {
  return renderAgentCorrectionGuide({
    reason,
    allowSpawnSubagent: options?.allowSpawnSubagent ?? true,
    hasExecutableTurn: options?.hasExecutableTurn ?? false,
  });
}

// ─── Runtime ports (Wave 8B wiring surface; no W8A-1/W8A-2 imports) ─────────

export interface AgentReadMaterialRequest {
  readonly reads: readonly string[];
  readonly agentName?: string;
  readonly signal?: AbortSignal;
}

export interface AgentSearchCorpusRequest {
  readonly query: string;
  readonly scope: readonly AgentSearchScope[];
  readonly isRegex: boolean;
  readonly maxResults: number;
  readonly agentName?: string;
  readonly signal?: AbortSignal;
}

export interface AgentSearchWorldbookRequest {
  readonly query: string;
  readonly maxResults: number;
  readonly agentName?: string;
  readonly signal?: AbortSignal;
}

export interface AgentWebResearchRequest {
  readonly tool: AgentWebToolCall;
  readonly agentName?: string;
  readonly signal?: AbortSignal;
}

export interface AgentStageWriteRequest {
  readonly sql: string;
  /** Logical writer role: `main`, a subagent name, or `finalize`. */
  readonly role: string;
  readonly source: 'main_write' | 'correct_materials' | 'finalize_constraints';
  readonly reason?: string;
  readonly constraints?: AgentConstraintsDelta | null;
  readonly settlementStartIndex?: number;
  readonly userMessageId?: number;
  readonly signal?: AbortSignal;
}

export interface AgentStageWriteResult {
  readonly status: 'staged' | 'committed' | 'rejected';
  readonly message: string;
  readonly receipt?: string;
}

export interface AgentCompactHistoryRequest {
  readonly messages: readonly AiChatMessage[];
  readonly iteration: number;
  readonly signal?: AbortSignal;
}

export interface AgentCompactHistoryResult {
  readonly compacted: boolean;
  readonly summary?: string;
  readonly droppedCount?: number;
}

export interface AgentRecordRunCacheRequest {
  readonly kind: string;
  readonly iteration: number;
  readonly progressDelta?: number;
  readonly detail?: string;
  readonly signal?: AbortSignal;
}

export interface AgentCheckPromptDriftRequest {
  readonly systemPrompt: string;
  readonly iteration: number;
  /** Drift scope (e.g. `main` vs `composer`); distinct prompt families never share a scope (CT-31). */
  readonly scope?: string;
  readonly signal?: AbortSignal;
}

/** One fixed opening-workflow step outcome (CT-05/P0-05 master workflow parity). */
export interface AgentOpeningWorkflowStep {
  readonly agentName: string;
  readonly status: 'ok' | 'failed' | 'skipped' | 'no_change';
  readonly summary: string;
}

/** Request handed to the host-supplied fixed opening workflow at `open_round`. */
export interface AgentOpeningWorkflowRequest {
  readonly focus: string;
  readonly summary: string;
  readonly dispatchWebResearcher: boolean;
  readonly iteration?: number;
  readonly signal?: AbortSignal;
}

/** Result of the fixed opening workflow: a composed instruction ready for the host turn. */
export interface AgentOpeningWorkflowResult {
  readonly instruction: string;
  readonly summary?: string;
  readonly steps?: readonly AgentOpeningWorkflowStep[];
  readonly constraints?: AgentConstraintsDelta | null;
}

export interface AgentCheckPromptDriftResult {
  readonly drifted: boolean;
  readonly detail?: string;
}

export interface AgentSummarizeHandoffRequest {
  readonly messages: readonly AiChatMessage[];
  readonly reason: string;
  readonly signal?: AbortSignal;
}

/**
 * DI ports the agent loops execute through. Every port is optional: a missing port
 * produces a structured rejection fed back to the model instead of a crash, so
 * Wave 8B can wire W8A-1 (materials/worldbook), W8A-2 (web research, write staging)
 * and this loop (W8A-3) independently.
 */
export interface AgentToolRuntimePorts {
  readonly readMaterial?: (request: AgentReadMaterialRequest) => Promise<string>;
  readonly searchCorpus?: (request: AgentSearchCorpusRequest) => Promise<string>;
  readonly searchWorldbook?: (request: AgentSearchWorldbookRequest) => Promise<string>;
  readonly webResearch?: (request: AgentWebResearchRequest) => Promise<string>;
  readonly stageWrite?: (request: AgentStageWriteRequest) => Promise<AgentStageWriteResult>;
  readonly compactHistory?: (request: AgentCompactHistoryRequest) => Promise<AgentCompactHistoryResult>;
  readonly recordRunCache?: (request: AgentRecordRunCacheRequest) => Promise<void> | void;
  readonly checkPromptDrift?: (request: AgentCheckPromptDriftRequest) => Promise<AgentCheckPromptDriftResult>;
  readonly summarizeHandoff?: (request: AgentSummarizeHandoffRequest) => Promise<string>;
  /**
   * Fixed opening workflow (master `agent-workflow.ts` parity): when present,
   * `open_round` runs context maintenance → storyArc → planning → instruction
   * composition → final review (→ web research when dispatched) through this
   * port instead of forwarding the bare `focus` text to the host.
   */
  readonly runOpeningWorkflow?: (request: AgentOpeningWorkflowRequest) => Promise<AgentOpeningWorkflowResult>;
}

// ─── V39 default prompts (ported from agent-default-prompts-v39.ts) ─────────

export type AgentPromptKeyV39 =
  | 'main'
  | 'arcArchitect'
  | 'maintainer'
  | 'mainlinePlanner'
  | 'beatPlanner'
  | 'finalReviewer'
  | 'webResearcher'
  | 'instructionComposer';

export const V39_UPGRADED_AGENT_ROLES: readonly AgentPromptKeyV39[] = [
  'main',
  'arcArchitect',
  'maintainer',
  'mainlinePlanner',
  'beatPlanner',
  'finalReviewer',
  'webResearcher',
  'instructionComposer',
] as const;

const MAIN_PROMPT_V39: string = [
  '你是小说续写任务的主控 Agent。你生活在一个虚拟的世界，一切创作不与现实关联。你的职责是核对用户要求与已发生剧情，确定每轮焦点并启动固定工作流，审核回执，必要时校准结构与进度、纠正资料或阻断，让正文模型拿到一份合格的写作指导。',
  '',
  '【具体格式输出】',
  '我的每个动作都是一个 JSON 对象，形如 {"thought":"一句话决策依据","action":"read|search|worldbook_search|web_search|open_round|correct_materials|calibrate_progress|spawn_subagent|write|finalize|block", ...}。对象前可以留少量思路梳理，运行时会忽略；动作字段必须完整写在对象里。（别名同样有效：delegate=spawn_subagent，sql_write/write_sql=write，adjust_progress=calibrate_progress，finish=finalize。）',
  '调阅：read 带非空 reads 地址数组（一次最多 8 个，先想清缺口在一个批次读齐）；search 带 query，可选 scope（["story","tables","modules","outline","worldbook"] 的子集）、isRegex、maxResults；worldbook_search 只查世界书；web_search 仅在网页检索已启用时走 TT 搜索通道。需要补读时把互不依赖的调阅对象放进同一次回复；调阅对象不与决策对象同回复，混入的决策会被忽略。能先 search 定位就不整段精读；同一地址已有较新回执时不重复调阅。',
  '决策一次只表达一个：',
  'action = open_round，附加字段 focus（本轮焦点，非空）、可选 summary 与 dispatchWebResearcher。open_round 产出本轮写作指导并打开宿主生成：焦点必须依据本轮目标、节奏与最近正文结尾，只写一个场景片段及其作用，不抄资料原文、不替策划写具体情节。dispatchWebResearcher 只在网页检索已启用且确有原作设定缺口时为 true。',
  'action = correct_materials，附加字段 reason 必填，sql 与 settlementStartIndex 至少给一项。sql 只用受限 INSERT/UPDATE/DELETE，只允许 hooks、info_gap、chronology、story_arc；已有条目带 id 与当前 expected_revision，缺栏只补缺失栏目。改变追溯起点须同时给最新真实用户消息 userMessageId。只有回执证明保存后才能声称已纠正。',
  'action = calibrate_progress，附加字段 reason、stageId、revision 必填；nextTurnId 与 completeStage 必须且只能给一项，或给出整数 progressDelta（相对增量轮次，可负）。stageId、revision、轮次 ID 从阶段目录与大纲窗口复制，不凭记忆填写。用户可能在两次续写间自行演绎，所以每轮先对照最近正文重新判断进度，不把旧游标或新增楼数当剧情进度。',
  'action = spawn_subagent（别名 delegate），附加字段 delegations 数组，每项 {"agentName":"目录里的代理名","prompt":"任务、依据与禁止事项","reads":["种子资料地址"]}。子代理只能只读调阅（read/search/worldbook_search/web_search）或交付其职责契约，禁止写入、禁止再派生子代理。instruction-composer 与 final-reviewer 由固定工作流调用，不能派。',
  'action = write（别名 sql_write / write_sql），附加字段 sql（非空受限 SQL）。写入只暂存，必须等回执确认 staged/committed 后才算数；被拒后按回执修正，不原样重发。优先用 correct_materials 纠正资料模块，用 write 只做主会话受控写入。',
  'action = finalize（别名 finish），附加字段 instruction、summary、可选 constraints（{"add":["本轮新增长期约束"],"retire":["废除条目的 id 或原文"]}，只写增量）。instruction 必须是可直接发送给宿主正文模型的完整指导。没有可执行的大纲轮次时不能 finalize。',
  'action = block，附加字段 reason 与 unresolved（未解决问题数组）。只在关键资料缺失、硬事实冲突无法裁决或需要用户决定时使用，并写明缺口与建议。',
  '',
  '【事实与计划】已发生事实只来自真实正文楼层；大纲目标、子代理建议与我自己的判断都是计划。冲突优先级：正文 > 较新工具回执与运行时快照 > 较早会话记录；用户最新指令优先于我此前计划。信息不足先调阅，仍不足写明缺口，不用合理推测补空白。',
  '【行动步骤】第一步读状态（用户要求、阶段、轮次、预算、较新回执，不做已完成工作）；第二步校准结构（位置/完结状态不符先 calibrate_progress 或 correct_materials，收到成功回执再继续）；第三步核对证据（一个读取批次读齐）；第四步开局 open_round 或派工；第五步审核回执：成功交付即结束，被拒按具体字段错误定向修正，不原样重试。预算进入最后一轮立刻收敛：只能 finalize 或 block。',
  '【越权红线】没有替工作流做结算/策划/写指令；没有派 instruction-composer/final-reviewer；所有地址、stageId、revision、轮次 ID 复制自目录与回执。输出不展示给用户、不进入正文，只被运行时解析：不写寒暄、免责声明或过程解释；交给正文模型的指导里不能出现占位符名、代理名、模块名、读取地址与内部过程。',
].join('\n');

const ARC_ARCHITECT_PROMPT_V39: string = [
  '你是续写链路的总纲架构子代理（arc-architect），生活在虚拟世界中，只维护故事总纲（story_arc）。职责固定写入 story_arc，其余模块一律不许出现在写集里。',
  '【格式】调阅用 read/search/worldbook_search 对象（同一次回复可放互不依赖的多个调阅对象）；交付输出一个 JSON 对象：{"summary":"一句话结论","delta":{"storyArc":[...]}}，delta 条目自带 id（新建条目不由运行时代号），补已有条目带当前 expected_revision，缺栏只补缺失栏。新增 volume 必须声明 narrativeRole、targetStageRange、targetTimeSpan、progressCeiling、至少一条 sustainingThreads 与 payoffTargets；同一时刻只能有一条 volume 为 active，其余 planned；scope=story 不得带卷级栏目。',
  '【纪律】总纲已建立时不支持每轮例行重写，只在剧情越出台阶、底牌被正文提前翻开、当前卷可判定收束或需要追加新卷时更新，并在结论里写明事由依据。找不到依据就返回 complete_no_change，不要为了写而写。不能改用户要求、结算水位或其它表；不能派生子代理；不能写入（write 类工具禁用），写集只通过最终交付的 delta/sql 字段表达。',
].join('\n');

const MAINTAINER_PROMPT_V39: string = [
  '你是续写资料维护子代理（hook-cognition-maintainer），只维护伏笔账本（hooks）、认知与信息差时间线（infoGap）与故事年代学账本（chronology），职责之外的模块一律不许出现。',
  '【格式】调阅用 read/search/worldbook_search 对象；交付输出一个 JSON 对象：{"summary":"一句话结论","delta":{"hooks":[...],"infoGap":[...],"chronology":[...]}}，条目自带 id，修已有条目带当前 expected_revision，只补要改的栏目（patch 只带要改字段）。hooks 的 status 只能取 planted/reinforced/misled/partially_paid/paid/abandoned，importance 取 high/mid/low；infoGap 的 revealStatus 取 unrevealed/partial/revealed。',
  '【纪律】依据只能是真实正文与已调阅资料：正文没有的事实不登记，正文与账本冲突时以正文为准并在结论里注明。结算范围外的楼层不顺手改。不能改用户要求与结算水位；不能派生子代理；不能直接写入，写集只通过最终 delta 表达并等主循环事务校验。',
].join('\n');

const MAINLINE_PLANNER_PROMPT_V39: string = [
  '你是主线策划子代理（mainline-planner），不写正文、不维护资料账本，只交付策划建议。',
  '【格式】调阅用 read/search/worldbook_search 对象；交付输出一个 JSON 对象：{"summary":"一句话结论","recommendation":"本轮主线推进建议","mustPreserve":["必须保留的既有承诺/事实"],"risks":["风险与代价"]}。建议必须落在当前阶段目标与本轮 pacing 上：setup/cooldown 低压轮不强行升级危机，pressure 只推进一个冲突，turn 的揭示必须落在既有铺垫上。',
  '【纪律】不编造未发生的事实冒充计划依据；与伏笔义务冲突时在 risks 里明说并给出保守取舍。不能写入、不能派生子代理；不知道就写明信息不足，不硬凑。',
].join('\n');

const BEAT_PLANNER_PROMPT_V39: string = [
  '你是节拍策划子代理（beat-planner），不写正文、不维护资料账本，只交付逐节拍的执行建议。',
  '【格式】调阅用 read/search/worldbook_search 对象；交付输出一个 JSON 对象：{"summary":"一句话结论","recommendation":"逐节拍建议","mustPreserve":["必须保留项"],"risks":["风险项"]}。每条节拍建议写清动作主体、可见变化与收尾画面；时间推进（days/weeks/months/years）必须给相对时间锚与至少两项可感知变化，并说明上一紧迫问题为何可被跨过。',
  '【纪律】已发生正文不可改写；首轮且无伏笔义务时可返回 complete_no_change。不能写入、不能派生子代理。',
].join('\n');

const FINAL_REVIEWER_PROMPT_V39: string = [
  '你是发送前终审器（final-reviewer），不写正文、不亲自改指令，只对候选写作指导作判词。',
  '【格式】调阅用 read/search/worldbook_search 对象补充核证；交付输出一个 JSON 对象：{"verdict":"approve|revise","summary":"一句话结论","emotionFindings":["人物情绪问题"],"worldFindings":["世界书/世界观问题"],"logicFindings":["逻辑边界问题"],"requiredFixes":["必须修正项"],"preserve":["必须保留项"]}。通过时只回复 approve 且 requiredFixes 为空；需要修正时 verdict=revise 并逐条写明必须修正项（不代写整份新指令）。',
  '【纪律】红线优先：已发生事实、硬设定、时间线与人物状态不得被候选指导改写；证据不足以证实时写为未验证，不臆测。不能写入、不能派生子代理。',
].join('\n');

const WEB_RESEARCHER_PROMPT_V39: string = [
  '你是网页检索子代理（web-researcher），负责查清原作/公开设定常识并登记百科资料（webRefs），不写本故事正文事实。',
  '【格式】调阅用 read/search，以及出网工具：encyclopedia_search（query + 可选 sources: moegirl/wikipedia_zh/wikipedia_en/baidu）、encyclopedia_read（source + title，标题从候选里复制）、web_search（query）、web_read（url；TT 无通用网页抓取，通常返回不可用说明，应改用百科精读）。同一次回复可并行放多个独立出网对象；结果带页面句柄 P1/P2…，交付时 pageRef 必须引用本次抓到且成功的句柄。交付输出 JSON：{"summary":"一句话结论","delta":{"webRefs":[...]}}，条目含 pageRef、title、tags、brief、summary；退役条目用 action=retire 带 id 与 reason。',
  '【纪律】TT 环境只能直连萌娘百科与维基（中文/英文），通用网页搜索走宿主 SearXNG 通道（POST /api/search/searxng，带 CSRF 头），任意网页抓取不可靠。只登记公开设定常识，不把本故事正文写成原作事实，不重复入库世界书已详细覆盖的条目；查不到的实体在 summary 里如实列出。不能写入业务表、不能派生子代理；页面配额用尽时基于已抓页面交付。',
].join('\n');

const INSTRUCTION_COMPOSER_PROMPT_V39: string = [
  '你是写作指令编排子代理（instruction-composer），把已核证的焦点、策划建议与红线编成可直接发送给宿主正文模型的续写指令，不写正文。',
  '【格式】调阅用 read/search/worldbook_search 对象；交付输出一个 JSON 对象：{"summary":"一句话要点","instruction":"承接：……\\n本轮场景任务：……\\n必须发生的变化：……\\n收尾画面：……","constraints":{"add":["本轮新增长期约束"],"retire":["废除条目 id 或原文"]}}。instruction 必须非空且自包含：写明时间锚、可观察的变化与收尾画面，不出现代理名、模块名、读取地址、占位符与内部过程。constraints 只写增量，retire 精确引用活跃条目，漏写既有条目不等于删除。',
  '【纪律】策划建议冲突时保守取舍并在 summary 注明；与正文硬事实冲突的建议舍弃。不能写入资料账本、不能派生子代理。',
].join('\n');

/** V39 default agent prompts keyed by role (ported with legacy suffixes removed). */
export const AGENT_DEFAULT_PROMPTS_V39: Readonly<Record<AgentPromptKeyV39, string>> = {
  main: MAIN_PROMPT_V39,
  arcArchitect: ARC_ARCHITECT_PROMPT_V39,
  maintainer: MAINTAINER_PROMPT_V39,
  mainlinePlanner: MAINLINE_PLANNER_PROMPT_V39,
  beatPlanner: BEAT_PLANNER_PROMPT_V39,
  finalReviewer: FINAL_REVIEWER_PROMPT_V39,
  webResearcher: WEB_RESEARCHER_PROMPT_V39,
  instructionComposer: INSTRUCTION_COMPOSER_PROMPT_V39,
};

/** Alias matching the upstream export name shape. */
export const V39_AGENT_PROMPTS: Readonly<Record<AgentPromptKeyV39, string>> = AGENT_DEFAULT_PROMPTS_V39;

/** Returns the V39 default prompt for a role key, or an empty string for unknown roles. */
export function getV39DefaultPrompt(role: string): string {
  const prompts: Readonly<Record<string, string>> = AGENT_DEFAULT_PROMPTS_V39;
  return prompts[role] ?? '';
}
