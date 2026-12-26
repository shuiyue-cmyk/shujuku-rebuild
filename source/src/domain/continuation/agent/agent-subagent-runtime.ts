/**
 * domain/continuation/agent/agent-subagent-runtime.ts — restricted subagent runner (Wave 8A-3).
 *
 * Clean port of the upstream restricted read/search small-loop semantics into
 * strict vnext TypeScript with dependency injection. A subagent may ONLY run
 * read / search / worldbook_search / web_search-family tools through
 * `AgentToolRuntimePorts`; writes (`write`/`sql_write`/`write_sql`), nested
 * spawning (`spawn_subagent`/`delegate`) and every other main-only action are
 * strictly forbidden and answered with a correction turn, bounded by max turns,
 * max tool rounds, protocol-retry budget, timeout and `AbortSignal`.
 *
 * No global mutable state: all run state lives in locals of one invocation.
 */

import type { AiChatMessage, FeaturePresetRole, IAiGateway } from '../../contracts';
import {
  compactAgentProtocolError,
  parseAgentJsonPayload,
  parseAgentSubagentToolCalls,
  type AgentToolCall,
  type AgentToolRuntimePorts,
  type AgentWebToolCall,
} from './agent-protocol';

function readTextListLocal(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return typeof value === 'string' && value.trim() ? [value.trim()] : [];
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.trim()) {
      out.push(item.trim());
    }
  }
  return out;
}

/** Model invocation port: messages in, raw model text out. Injected by the host/tests. */
export type AgentModelCaller = (messages: readonly AiChatMessage[], signal?: AbortSignal) => Promise<string>;

/** Adapts an `IAiGateway` to the {@link AgentModelCaller} port. */
export function modelCallerFromGateway(
  gateway: IAiGateway,
  options?: { readonly namespace?: string; readonly role?: FeaturePresetRole },
): AgentModelCaller {
  const caller: AgentModelCaller = async (messages: readonly AiChatMessage[], signal?: AbortSignal): Promise<string> => {
    const result = await gateway.complete({
      messages: [...messages],
      namespace: options?.namespace ?? 'continuation-agent',
      role: options?.role ?? 'continuation',
      signal,
    });
    return result.content;
  };
  return caller;
}

// ─── Tool permission model ──────────────────────────────────────────────────

/** Tool kinds a subagent may execute. Web kinds are the TT web-research family. */
export const SUBAGENT_ALLOWED_TOOL_KINDS: readonly string[] = [
  'read',
  'search',
  'worldbook_search',
  'web_search',
  'encyclopedia_search',
  'encyclopedia_read',
  'web_read',
] as const;

/**
 * Main-only actions strictly forbidden inside a subagent. Includes spec aliases
 * (`write`, `sql_write`, `finish`) and upstream names (`delegate`,
 * `adjust_progress`, `write_sql`).
 */
export const SUBAGENT_FORBIDDEN_ACTIONS: readonly string[] = [
  'write',
  'sql_write',
  'write_sql',
  'spawn_subagent',
  'delegate',
  'finalize',
  'finish',
  'open_round',
  'correct_materials',
  'adjust_progress',
  'calibrate_progress',
  'block',
] as const;

export function isSubagentForbiddenAction(action: string): boolean {
  return SUBAGENT_FORBIDDEN_ACTIONS.includes(action);
}

export function isSubagentAllowedToolKind(kind: string): boolean {
  return SUBAGENT_ALLOWED_TOOL_KINDS.includes(kind);
}

/**
 * Subagent roles allowed to carry V39 `delta`/`sql` write sets (master
 * `MATERIAL_WRITER_NAMES` parity): context maintainer, story-arc architect and
 * web researcher. Writes only execute when the run also opts in via
 * `allowWrites` (the runner/main loop wires it); otherwise these roles stay
 * strictly read-only and write attempts are answered with a correction turn.
 */
export const SUBAGENT_WRITABLE_AGENT_NAMES: readonly string[] = [
  'hook-cognition-maintainer',
  'cognition-maintainer',
  'maintainer',
  'arc-architect',
  'web-researcher',
] as const;

export function isSubagentWritableAgent(agentName: string): boolean {
  return SUBAGENT_WRITABLE_AGENT_NAMES.includes(agentName.trim());
}

const DEFAULT_SUBAGENT_SYSTEM_PROMPT: string = [
  '你是续写链路的子代理，只负责本次派工交代的单一任务，不写正文。',
  '你只能使用只读工具：read（按地址调阅资料）、search（跨域检索）、worldbook_search（世界书检索）、web_search / encyclopedia_search / encyclopedia_read / web_read（出网检索，仅在工具回执可用时）。',
  '严禁写入：不得输出 write、sql_write、write_sql 或任何 SQL 写动作；严禁派生：不得输出 spawn_subagent 或 delegate；也不得输出 finalize、open_round、correct_materials、calibrate_progress 等主控动作。这些动作会被运行时拒绝并要求重写。',
  '调阅对象可多个并行放进同一次回复；拿到工具结果后如需继续调阅再输出下一批。证据齐了就交付最终 JSON：{"summary":"一句话结论","detail":"详细结论","findings":["关键发现"]}。信息不足时在 summary/detail 中如实写明缺口，不要编造。',
].join('\n');

// ─── Run input / result ─────────────────────────────────────────────────────

export type AgentSubagentOutcome =
  | 'completed'
  | 'forbidden_tool'
  | 'protocol_exhausted'
  | 'turns_exhausted'
  | 'aborted'
  | 'timeout'
  | 'model_error';

export interface AgentSubagentEvent {
  readonly type: 'model_turn' | 'tool_result' | 'protocol_correction' | 'forbidden_tool' | 'completed' | 'failed';
  readonly agentName: string;
  readonly iteration: number;
  readonly detail?: string;
}

export interface AgentSubagentRunInput {
  readonly agentName?: string;
  readonly prompt: string;
  readonly systemPrompt?: string;
  readonly modelCall: AgentModelCaller;
  readonly ports: AgentToolRuntimePorts;
  /** Seed read addresses materialized before the first model turn. */
  readonly reads?: readonly string[];
  readonly signal?: AbortSignal;
  /** Per-run wall-clock timeout in ms; 0 disables. Default 120s. */
  readonly timeoutMs?: number;
  /** Max tool rounds after the first turn. Default 3. */
  readonly maxToolRounds?: number;
  /** Max protocol-correction rejections before giving up. Default 2. */
  readonly maxProtocolRetries?: number;
  /** Total model-turn hard cap. Default: maxToolRounds + maxProtocolRetries + 3. */
  readonly maxTurns?: number;
  readonly prefill?: string;
  readonly onEvent?: (event: AgentSubagentEvent) => void;
  /**
   * Opt-in writable subagent mode (P0-05): when true, `write_sql`/`sql_write`
   * actions and final-contract `sql`/`delta` write sets execute through the
   * `stageWrite` port instead of being rejected as forbidden. Intended for the
   * material-writer roles (`isSubagentWritableAgent`); without it the runtime
   * stays strictly read-only.
   */
  readonly allowWrites?: boolean;
}

export interface AgentSubagentRunResult {
  readonly agentName: string;
  readonly ok: boolean;
  readonly outcome: AgentSubagentOutcome;
  readonly summary: string;
  readonly detail: string;
  readonly findings: readonly string[];
  /** Model turns actually used (first turn + tool/correction turns). */
  readonly iterations: number;
  readonly toolRounds: number;
  readonly protocolRejections: number;
  /** Forbidden main-only actions the model attempted, in order. */
  readonly forbiddenActions: readonly string[];
  /** Human-readable labels of reads/searches actually executed. */
  readonly expandedReads: readonly string[];
  readonly rejectionReason?: string;
  /** Write statements committed through the stageWrite port (writable mode; P0-05). */
  readonly writeStatements?: readonly string[];
  /** Stage-write receipts (one per executed write statement) in writable mode. */
  readonly writeReceipts?: readonly string[];
}

// ─── Tool execution through ports ───────────────────────────────────────────

export interface ExecuteAgentToolCallsOptions {
  readonly agentName?: string;
  readonly signal?: AbortSignal;
  /** Already-granted dedup keys; mutated in place (shared across batches of one run). */
  readonly granted?: Set<string>;
}

export interface ExecuteAgentToolCallsResult {
  readonly text: string;
  readonly expandedReads: string[];
  readonly executedCount: number;
}

function toolDedupKey(call: AgentToolCall | AgentWebToolCall): string {
  if (call.kind === 'read') {
    return `read:${call.reads.join(',')}`;
  }
  if (call.kind === 'search') {
    return `search:${call.isRegex ? 're' : 'kw'}:${[...call.scope].sort().join('+')}:${call.maxResults}:${call.query}`;
  }
  if (call.kind === 'worldbook_search') {
    return `worldbook_search:${call.maxResults}:${call.query}`;
  }
  if (call.kind === 'encyclopedia_search') {
    return `encyclopedia_search:${call.query}:${[...call.sources].sort().join('+')}`;
  }
  if (call.kind === 'encyclopedia_read') {
    return `encyclopedia_read:${call.source}:${call.title}`;
  }
  if (call.kind === 'web_search') {
    return `web_search:${call.query}`;
  }
  return `web_read:${call.url}`;
}

function toolLabel(call: AgentToolCall | AgentWebToolCall): string {
  if (call.kind === 'read') {
    return `read ${call.reads.join('、')}`;
  }
  if (call.kind === 'search') {
    return `search "${call.query}"（域：${call.scope.join('、')}）`;
  }
  if (call.kind === 'worldbook_search') {
    return `worldbook_search "${call.query}"`;
  }
  if (call.kind === 'encyclopedia_search') {
    return `encyclopedia_search "${call.query}"`;
  }
  if (call.kind === 'encyclopedia_read') {
    return `encyclopedia_read ${call.source}:${call.title}`;
  }
  if (call.kind === 'web_search') {
    return `web_search "${call.query}"`;
  }
  return `web_read ${call.url}`;
}

function isAbortLike(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  return error instanceof Error && error.name === 'AbortError';
}

/**
 * Executes one tool batch through the injected ports and renders the result text
 * fed back to the model. Duplicate calls (same run) are answered with a one-line
 * note instead of re-executing. Port failures are rendered in-place; only aborts
 * propagate (as thrown AbortErrors) so callers can stop cleanly.
 */
export async function executeAgentToolCalls(
  calls: readonly (AgentToolCall | AgentWebToolCall)[],
  ports: AgentToolRuntimePorts,
  options: ExecuteAgentToolCallsOptions = {},
): Promise<ExecuteAgentToolCallsResult> {
  const granted = options.granted ?? new Set<string>();
  const sections: string[] = [];
  const expandedReads: string[] = [];
  let executedCount = 0;

  for (const call of calls) {
    if (options.signal?.aborted) {
      const aborted = new Error('agent tool execution aborted');
      aborted.name = 'AbortError';
      throw aborted;
    }
    const key = toolDedupKey(call);
    const label = toolLabel(call);
    if (granted.has(key)) {
      sections.push(`### ${label}\n本次运行已调阅过，完整内容见上文，不再重复注入。`);
      continue;
    }
    try {
      let text: string;
      if (call.kind === 'read') {
        text = ports.readMaterial
          ? await ports.readMaterial({ reads: call.reads, agentName: options.agentName, signal: options.signal })
          : 'readMaterial 端口未装配：本次无法调阅资料，请基于已有上下文交付并注明缺口。';
      } else if (call.kind === 'search') {
        text = ports.searchCorpus
          ? await ports.searchCorpus({
              query: call.query,
              scope: call.scope,
              isRegex: call.isRegex,
              maxResults: call.maxResults,
              agentName: options.agentName,
              signal: options.signal,
            })
          : 'searchCorpus 端口未装配：本次无法检索资料语料，请基于已有上下文交付并注明缺口。';
      } else if (call.kind === 'worldbook_search') {
        text = ports.searchWorldbook
          ? await ports.searchWorldbook({
              query: call.query,
              maxResults: call.maxResults,
              agentName: options.agentName,
              signal: options.signal,
            })
          : 'searchWorldbook 端口未装配：本次无法检索世界书，请基于已有上下文交付并注明缺口。';
      } else {
        text = ports.webResearch
          ? await ports.webResearch({ tool: call, agentName: options.agentName, signal: options.signal })
          : 'webResearch 端口未装配：本次出网检索不可用（TT 通道未接线），请基于已有上下文交付并注明缺口。';
      }
      granted.add(key);
      expandedReads.push(label);
      executedCount += 1;
      sections.push(`### ${label}\n${text}`);
    } catch (error) {
      if (isAbortLike(error, options.signal)) {
        throw error;
      }
      sections.push(`### ${label}\n调阅失败：${compactAgentProtocolError(error)}`);
    }
  }

  if (!sections.length) {
    sections.push('本次工具批次没有任何有效的调阅请求。请检查 read 的 reads 数组与 search 的 query。');
  }
  return { text: `【工具结果】\n${sections.join('\n\n')}`, expandedReads, executedCount };
}

// ─── Forbidden-action detection ─────────────────────────────────────────────

/** Returns the first forbidden main-only action name in the output, if any. */
export function detectForbiddenSubagentAction(raw: string, prefill: string = ''): string | null {
  try {
    const payload = parseAgentJsonPayload(raw, prefill, ['action']);
    const action = typeof payload.action === 'string' ? payload.action.trim() : '';
    return action && isSubagentForbiddenAction(action) ? action : null;
  } catch {
    return null;
  }
}

function readPayloadText(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  return typeof value === 'string' ? value.trim() : '';
}

/** Delta module key → restricted-SQL table (runner `parseRestrictedWriteSql` dialect). */
const DELTA_MODULE_TABLES: Readonly<Record<string, string>> = {
  hooks: 'hooks',
  infoGap: 'info_gap',
  infogap: 'info_gap',
  constraints: 'constraints',
  storyArc: 'story_arc',
  storyarc: 'story_arc',
  chronology: 'chronology',
  webRefs: 'web_refs',
  webrefs: 'web_refs',
};

function sqlStringLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Converts one V39 delta entry into a payload-INSERT the restricted parser
 * accepts (`INSERT INTO <table> (id, payload) VALUES ('<id>', '<json>')`).
 * Returns null for entries without a usable id.
 */
function deltaEntryToSql(table: string, entry: Record<string, unknown>): string | null {
  const id = typeof entry['id'] === 'string' ? entry['id'].trim() : '';
  if (!id || !table) return null;
  if (entry['action'] === 'retire') {
    return `DELETE FROM ${table} WHERE id=${sqlStringLiteral(id)}`;
  }
  return `INSERT INTO ${table} (id, payload) VALUES (${sqlStringLiteral(id)}, ${sqlStringLiteral(JSON.stringify(entry))})`;
}

/**
 * Extracts executable write statements from a subagent final-contract payload:
 * explicit `sql` (string or list) wins; otherwise a V39 `delta` object
 * (upserts under module keys, `*Patches` lists) is converted per entry.
 * `userRequirements` delta strings become a whole-list payload insert.
 */
export function extractSubagentWriteStatements(payload: Record<string, unknown>): string[] {
  const statements: string[] = [];
  const pushSqlList = (value: unknown): void => {
    if (typeof value === 'string' && value.trim()) statements.push(value.trim());
    else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string' && item.trim()) statements.push(item.trim());
      }
    }
  };
  pushSqlList(payload['sql']);
  pushSqlList(payload['writeSql']);
  if (statements.length > 0) return statements;

  const deltaValue: unknown = payload['delta'];
  if (!deltaValue || typeof deltaValue !== 'object' || Array.isArray(deltaValue)) return statements;
  const delta = deltaValue as Record<string, unknown>;
  for (const [key, value] of Object.entries(delta)) {
    if (key === 'expectedRevisions' || key === 'expected_revision') continue;
    if (key === 'userRequirements' || key === 'user_requirements') {
      const values = readTextListLocal(value);
      if (values.length > 0) {
        statements.push(`INSERT INTO user_requirements (id, payload) VALUES ('userRequirements', ${sqlStringLiteral(JSON.stringify(values))})`);
      }
      continue;
    }
    const table = DELTA_MODULE_TABLES[key] ?? DELTA_MODULE_TABLES[key.replace(/Patches$/, '')];
    if (!table || !Array.isArray(value)) continue;
    for (const item of value) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const sql = deltaEntryToSql(table, item as Record<string, unknown>);
      if (sql) statements.push(sql);
    }
  }
  return statements;
}

function parseFinalOutput(raw: string, prefill: string): { summary: string; detail: string; findings: string[]; writeStatements: string[] } | null {
  let payload: Record<string, unknown>;
  try {
    payload = parseAgentJsonPayload(raw, prefill, ['summary', 'findings', 'detail', 'instruction', 'recommendation', 'verdict']);
  } catch {
    const text = raw.trim();
    return text ? { summary: text.slice(0, 300), detail: text, findings: [], writeStatements: [] } : null;
  }
  const action = readPayloadText(payload, 'action');
  if (action) {
    // An unknown action object is not a final contract; the caller corrects it.
    return null;
  }
  const summary = readPayloadText(payload, 'summary');
  const instruction = readPayloadText(payload, 'instruction');
  const recommendation = readPayloadText(payload, 'recommendation');
  const verdict = readPayloadText(payload, 'verdict');
  const detail = readPayloadText(payload, 'detail') || instruction || recommendation || verdict || summary;
  const findings = readTextListLocal(payload.findings);
  const writeStatements = extractSubagentWriteStatements(payload);
  if (!summary && !detail && !findings.length && writeStatements.length === 0) {
    return null;
  }
  return { summary: summary || detail.slice(0, 300), detail, findings, writeStatements };
}

// ─── Restricted runner ──────────────────────────────────────────────────────

/**
 * Runs one restricted subagent delegation to completion.
 *
 * Turn loop: model output → (tool batch ? execute read-only tools, feed results
 * back : forbidden action ? correction turn : final contract ? return).
 * Never throws for model/protocol failures — outcomes are reported structurally
 * (`ok:false` with `rejectionReason`) so the main loop can feed them back.
 */
export async function runContinuationSubagent(input: AgentSubagentRunInput): Promise<AgentSubagentRunResult> {
  const agentName = input.agentName?.trim() || 'subagent';
  const ports = input.ports;
  const maxToolRounds = Math.max(0, Math.floor(input.maxToolRounds ?? 3));
  const maxProtocolRetries = Math.max(0, Math.floor(input.maxProtocolRetries ?? 2));
  const maxTurns = Math.max(1, Math.floor(input.maxTurns ?? maxToolRounds + maxProtocolRetries + 3));
  const timeoutMs = input.timeoutMs !== undefined ? Math.max(0, Math.floor(input.timeoutMs)) : 120_000;
  const prefill = input.prefill ?? '';

  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onExternalAbort = (): void => {
    controller.abort(input.signal?.reason ?? new Error('subagent aborted'));
  };
  if (input.signal) {
    if (input.signal.aborted) {
      onExternalAbort();
    } else {
      input.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  if (timeoutMs > 0) {
    timer = setTimeout((): void => {
      timedOut = true;
      controller.abort(new Error('subagent timeout'));
    }, timeoutMs);
  }

  const emit = (type: AgentSubagentEvent['type'], iteration: number, detail?: string): void => {
    try {
      input.onEvent?.({ type, agentName, iteration, ...(detail !== undefined ? { detail } : {}) });
    } catch {
      // Event sinks must never break the run.
    }
  };
  const abortOutcome = (): AgentSubagentOutcome => (timedOut ? 'timeout' : 'aborted');

  const allowWrites = input.allowWrites === true && ports.stageWrite !== undefined;
  const baseSystemPrompt = input.systemPrompt?.trim() || DEFAULT_SUBAGENT_SYSTEM_PROMPT;
  const messages: AiChatMessage[] = [
    {
      role: 'system',
      content: allowWrites
        ? `${baseSystemPrompt}\n本派工是资料写入角色：可以用 write_sql 输出一条受限 SQL 写语句（INSERT/UPDATE/DELETE 到 hooks/info_gap/constraints/story_arc/chronology/web_refs/user_requirements），也可以在最终 JSON 里带 sql 数组或 V39 delta 写集；写入会经资料写事务即时保存并回执，未收到 committed 回执不得声称已保存。`
        : baseSystemPrompt,
    },
    { role: 'user', content: input.prompt },
  ];
  const granted = new Set<string>();
  const expandedReads: string[] = [];
  const forbiddenActions: string[] = [];
  const executedWriteStatements: string[] = [];
  const writeReceipts: string[] = [];
  let iterations = 0;
  let toolRounds = 0;
  let protocolRejections = 0;

  /** Executes write statements through the stageWrite port; returns receipt lines. */
  const executeWrites = async (statements: readonly string[]): Promise<string[]> => {
    const receipts: string[] = [];
    for (const sql of statements) {
      if (controller.signal.aborted) break;
      if (!ports.stageWrite) {
        receipts.push(`写入未执行（stageWrite 端口未装配）：${sql.slice(0, 120)}`);
        continue;
      }
      try {
        const result = await ports.stageWrite({ sql, role: agentName, source: 'main_write', signal: controller.signal });
        executedWriteStatements.push(sql);
        writeReceipts.push(`${result.status}: ${result.message}`);
        receipts.push(`【写入回执】状态：${result.status}；${result.message}${result.receipt ? `；${result.receipt}` : ''}`);
      } catch (error) {
        if (isAbortLike(error, controller.signal)) throw error;
        receipts.push(`写入失败：${compactAgentProtocolError(error)}`);
      }
    }
    return receipts;
  };

  const finish = (
    outcome: AgentSubagentOutcome,
    summary: string,
    detail: string,
    findings: readonly string[] = [],
    rejectionReason?: string,
  ): AgentSubagentRunResult => ({
    agentName,
    ok: outcome === 'completed',
    outcome,
    summary,
    detail,
    findings: [...findings],
    iterations,
    toolRounds,
    protocolRejections,
    forbiddenActions: [...forbiddenActions],
    expandedReads: [...expandedReads],
    ...(rejectionReason !== undefined ? { rejectionReason } : {}),
    ...(executedWriteStatements.length > 0 ? { writeStatements: [...executedWriteStatements] } : {}),
    ...(writeReceipts.length > 0 ? { writeReceipts: [...writeReceipts] } : {}),
  });

  try {
    // Seed reads are materialized once before the first model turn (not a tool round).
    if (input.reads && input.reads.length > 0 && !controller.signal.aborted) {
      try {
        const seeded = await executeAgentToolCalls(
          [{ kind: 'read', reads: [...input.reads] }],
          ports,
          { agentName, signal: controller.signal, granted },
        );
        expandedReads.push(...seeded.expandedReads);
        messages.push({ role: 'user', content: `【种子资料】\n${seeded.text}` });
      } catch (error) {
        if (isAbortLike(error, controller.signal)) {
          emit('failed', iterations, compactAgentProtocolError(error));
          return finish(abortOutcome(), `${agentName} 已取消`, '', [], '种子资料调阅被中断');
        }
        messages.push({ role: 'user', content: `【种子资料】调阅失败：${compactAgentProtocolError(error)}` });
      }
    }

    while (iterations < maxTurns) {
      if (controller.signal.aborted) {
        emit('failed', iterations, abortOutcome());
        return finish(abortOutcome(), `${agentName} 已取消`, '', [], '运行被取消（AbortSignal）');
      }
      iterations += 1;
      emit('model_turn', iterations);

      let raw: string;
      try {
        raw = await input.modelCall([...messages], controller.signal);
      } catch (error) {
        if (controller.signal.aborted || isAbortLike(error, controller.signal)) {
          emit('failed', iterations, compactAgentProtocolError(error));
          return finish(abortOutcome(), `${agentName} 已取消`, '', [], '模型调用被中断（AbortSignal 或超时）');
        }
        const reason = compactAgentProtocolError(error);
        emit('failed', iterations, reason);
        return finish('model_error', `${agentName} 模型调用失败`, '', [], reason);
      }
      if (controller.signal.aborted) {
        emit('failed', iterations, abortOutcome());
        return finish(abortOutcome(), `${agentName} 已取消`, '', [], '模型返回时运行已被取消（AbortSignal 或超时）');
      }
      const rawText = typeof raw === 'string' ? raw : String(raw ?? '');

      // 1) Tool batch?
      let toolCalls: (AgentToolCall | AgentWebToolCall)[] | null = null;
      try {
        toolCalls = parseAgentSubagentToolCalls(rawText, prefill);
      } catch (error) {
        const reason = compactAgentProtocolError(error);
        protocolRejections += 1;
        emit('protocol_correction', iterations, reason);
        if (protocolRejections > maxProtocolRetries) {
          return finish('protocol_exhausted', `${agentName} 连续多次返回不合规工具输出`, '', [], reason);
        }
        messages.push({ role: 'assistant', content: rawText || '(空输出)' });
        messages.push({
          role: 'user',
          content: `你上一次的工具输出没有被采纳。原因：${reason}\n请修正后重新输出 read/search/worldbook_search/web_search 批次，或直接交付最终 JSON {"summary":"...","detail":"...","findings":[...]}。`,
        });
        continue;
      }

      if (toolCalls && toolCalls.length > 0) {
        messages.push({ role: 'assistant', content: rawText });
        if (toolRounds >= maxToolRounds) {
          messages.push({
            role: 'user',
            content: `只读工具轮次已用尽（上限 ${maxToolRounds} 轮）。请基于已有资料直接交付最终 JSON；无法证实的内容注明信息不足，不要编造。`,
          });
          continue;
        }
        toolRounds += 1;
        try {
          const executed = await executeAgentToolCalls(toolCalls, ports, { agentName, signal: controller.signal, granted });
          expandedReads.push(...executed.expandedReads);
          emit('tool_result', iterations, executed.expandedReads.join('；'));
          messages.push({ role: 'user', content: executed.text });
        } catch (error) {
          if (isAbortLike(error, controller.signal)) {
            emit('failed', iterations, compactAgentProtocolError(error));
            return finish(abortOutcome(), `${agentName} 已取消`, '', [], '工具执行被中断（AbortSignal 或超时）');
          }
          messages.push({ role: 'user', content: `工具执行失败：${compactAgentProtocolError(error)}。请修正后重新输出，或直接交付最终 JSON。` });
        }
        continue;
      }

      // 1b) Writable subagent write action (P0-05): execute through stageWrite.
      if (allowWrites) {
        let writeAction: string | null = null;
        let writeStatements: string[] = [];
        try {
          const payload = parseAgentJsonPayload(rawText, prefill, ['action', 'sql', 'delta']);
          const actionName = readPayloadText(payload, 'action');
          if (actionName === 'write' || actionName === 'sql_write' || actionName === 'write_sql') {
            writeAction = actionName;
            writeStatements = extractSubagentWriteStatements(payload);
          }
        } catch {
          writeAction = null;
        }
        if (writeAction) {
          messages.push({ role: 'assistant', content: rawText });
          if (writeStatements.length === 0) {
            messages.push({ role: 'user', content: '写入动作缺少可执行的 sql（或 delta 写集为空）：请给出一条受限 INSERT/UPDATE/DELETE，或在 delta 中列出要保存的条目。' });
            continue;
          }
          try {
            const receipts = await executeWrites(writeStatements);
            messages.push({ role: 'user', content: receipts.join('\n') });
            emit('tool_result', iterations, receipts.join('；'));
          } catch (error) {
            if (isAbortLike(error, controller.signal)) {
              emit('failed', iterations, compactAgentProtocolError(error));
              return finish(abortOutcome(), `${agentName} 已取消`, '', [], '写入执行被中断（AbortSignal 或超时）');
            }
            messages.push({ role: 'user', content: `写入执行失败：${compactAgentProtocolError(error)}。请修正后重新输出。` });
          }
          continue;
        }
      }

      // 2) Forbidden main-only action?
      const forbidden = detectForbiddenSubagentAction(rawText, prefill);
      if (forbidden) {
        forbiddenActions.push(forbidden);
        protocolRejections += 1;
        emit('forbidden_tool', iterations, forbidden);
        const reason = `子代理禁止执行动作「${forbidden}」：子代理只能调阅资料（read/search/worldbook_search/web_search）或交付最终结论，不能写入、不能派生子代理、不能输出主控动作。`;
        if (protocolRejections > maxProtocolRetries) {
          return finish(
            'forbidden_tool',
            `${agentName} 反复尝试禁止动作 ${forbidden}，已拒绝其交付`,
            '',
            [],
            reason,
          );
        }
        messages.push({ role: 'assistant', content: rawText || '(空输出)' });
        messages.push({
          role: 'user',
          content: `${reason}\n请改用允许的调阅工具继续取证，或直接输出最终 JSON {"summary":"一句话结论","detail":"详细结论","findings":["关键发现"]}；不要输出任何 action 写动作或派工动作。`,
        });
        continue;
      }

      // 3) Final contract output.
      const final = parseFinalOutput(rawText, prefill);
      if (final) {
        let detail = final.detail;
        if (final.writeStatements.length > 0) {
          if (allowWrites) {
            try {
              const receipts = await executeWrites(final.writeStatements);
              if (receipts.length > 0) {
                detail = [detail, ...receipts].filter(Boolean).join('\n');
              }
            } catch (error) {
              if (isAbortLike(error, controller.signal)) {
                emit('failed', iterations, compactAgentProtocolError(error));
                return finish(abortOutcome(), `${agentName} 已取消`, detail, final.findings, '写入执行被中断（AbortSignal 或超时）');
              }
              detail = [detail, `写入执行失败：${compactAgentProtocolError(error)}`].filter(Boolean).join('\n');
            }
          } else {
            // Never silently drop a write set: surface it in the delivered detail.
            detail = [detail, `【只读模式：以下 ${final.writeStatements.length} 条写入未执行】\n${final.writeStatements.join('\n')}`].filter(Boolean).join('\n');
          }
        }
        emit('completed', iterations, final.summary);
        return finish('completed', final.summary, detail, final.findings);
      }

      // 4) Unrecognized output → correction turn.
      const reason = '输出既不是允许的工具批次，也不是可用的最终结论 JSON';
      protocolRejections += 1;
      emit('protocol_correction', iterations, reason);
      if (protocolRejections > maxProtocolRetries) {
        return finish('protocol_exhausted', `${agentName} 连续多次返回不合规输出`, '', [], reason);
      }
      messages.push({ role: 'assistant', content: rawText || '(空输出)' });
      messages.push({
        role: 'user',
        content: `你上一次的输出没有被采纳。原因：${reason}。请输出只读工具批次（read/search/worldbook_search/web_search），或直接输出最终 JSON {"summary":"一句话结论","detail":"详细结论","findings":["关键发现"]}。`,
      });
    }

    emit('failed', iterations, 'turns_exhausted');
    return finish(
      'turns_exhausted',
      `${agentName} 在 ${maxTurns} 次模型调用内没有交付结论`,
      '',
      [],
      `已达最大轮次上限 ${maxTurns}`,
    );
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (input.signal) {
      input.signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/** Object wrapper matching the upstream runtime-class shape, with injected defaults. */
export class ContinuationSubagentRuntime {
  private readonly defaultModelCall: AgentModelCaller | undefined;
  private readonly defaultPorts: AgentToolRuntimePorts | undefined;

  constructor(deps?: { readonly modelCall?: AgentModelCaller; readonly ports?: AgentToolRuntimePorts; readonly allowWrites?: boolean }) {
    this.defaultModelCall = deps?.modelCall;
    this.defaultPorts = deps?.ports;
    this.defaultAllowWrites = deps?.allowWrites;
  }

  private readonly defaultAllowWrites: boolean | undefined;

  async run(input: AgentSubagentRunInput): Promise<AgentSubagentRunResult> {
    const modelCall = input.modelCall ?? this.defaultModelCall;
    if (!modelCall) {
      return {
        agentName: input.agentName?.trim() || 'subagent',
        ok: false,
        outcome: 'model_error',
        summary: '子代理缺少模型调用端口',
        detail: '',
        findings: [],
        iterations: 0,
        toolRounds: 0,
        protocolRejections: 0,
        forbiddenActions: [],
        expandedReads: [],
        rejectionReason: 'AgentSubagentRunInput.modelCall 与 runtime 默认模型端口均未装配',
      };
    }
    return runContinuationSubagent({
      ...input,
      modelCall,
      ports: input.ports ?? this.defaultPorts ?? {},
      ...(input.allowWrites === undefined && this.defaultAllowWrites !== undefined ? { allowWrites: this.defaultAllowWrites } : {}),
    });
  }
}
