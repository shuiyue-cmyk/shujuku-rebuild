/**
 * Multi-turn AI tool-calling loop plus table-fill native tool contracts.
 *
 * The loop invokes the model, deduplicates tool calls within a reply, runs the
 * tool handler, appends receipts (structured tool messages when safe, textual
 * fallback otherwise), and stops on a confirmed `done`, plain-text fallback, or
 * turn exhaustion. Transient invocation failures are retried with backoff.
 */

import type {
  AiToolCall,
  AiToolDefinition,
  AiTokenUsage,
  ChatCompletionMessage,
} from '../../core/types/ai';
import { abortableDelay, isAbortError, throwIfAborted } from '../../core/utils/abort';
import { isRetryableAiError } from './ai-client';

// ── Generic tool loop ──────────────────────────────────────────────────────

export interface ToolLoopTurn {
  text: string;
  reasoningText?: string;
  toolCalls?: readonly AiToolCall[];
  finishReason?: string;
  truncated?: boolean;
  usage?: AiTokenUsage;
}

export interface ToolLoopCallRecord {
  turn: number;
  id?: string;
  name: string;
  arguments: string;
  result: string;
  isError: boolean;
  done: boolean;
  accepted: string[];
}

export interface ToolLoopContext {
  /** 0-based turn index. */
  turn: number;
  signal?: AbortSignal | null;
  transcript: readonly ToolLoopCallRecord[];
}

export type ToolLoopInvoke = (
  messages: readonly ChatCompletionMessage[],
  context: ToolLoopContext,
) => Promise<ToolLoopTurn | null>;

export interface ToolLoopToolContext {
  turn: number;
  index: number;
  call: AiToolCall;
  messages: readonly ChatCompletionMessage[];
  signal?: AbortSignal | null;
  transcript: readonly ToolLoopCallRecord[];
}

export interface ToolLoopToolResult {
  /** Model-readable result text (default receipt message). */
  content?: string;
  /** Stop the loop when this is the reply's only call and the turn is not truncated. */
  done?: boolean;
  isError?: boolean;
  /** Argument/protocol error that forces textual history for this turn. */
  protocolError?: boolean;
  /** Optional final text override (falls back to the turn text). */
  finalText?: string;
  /** Artifacts accepted by this call (e.g. staged SQL statements). */
  accepted?: string[];
  status?: 'accepted' | 'rejected' | 'pending';
  /** Receipt message shown to the model and stored in the receipt JSON. */
  message?: string;
}

export type ToolLoopCallTool = (
  call: AiToolCall,
  context: ToolLoopToolContext,
) => Promise<ToolLoopToolResult | string> | ToolLoopToolResult | string;

export type ToolLoopFirstTurnDecision =
  | { stop: true; ok: boolean; text: string; error?: string }
  | { stop: false };

export interface ToolLoopOptions {
  messages: readonly ChatCompletionMessage[];
  invokeTurn: ToolLoopInvoke;
  callTool: ToolLoopCallTool;
  maxTurns?: number;
  /** Per-turn transient retries. Default 2. */
  maxRetries?: number;
  retryDelayMs?: number;
  isRetryable?: (error: unknown) => boolean;
  sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
  signal?: AbortSignal | null;
  /** Use assistant tool_calls + tool messages for history when ids are valid and unique. */
  structuredHistory?: boolean;
  dedupeToolCalls?: boolean;
  receiptPrefix?: string;
  continueGuide?: string;
  resolveFirstTurn?: (turn: ToolLoopTurn, calls: readonly AiToolCall[]) => ToolLoopFirstTurnDecision;
  exhaustedMessage?: (info: { maxTurns: number; acceptedCount: number; lastError: string }) => string;
  finalizeDoneText?: (info: {
    firstText: string;
    lastText: string;
    accepted: string[];
    finalResult?: ToolLoopToolResult;
  }) => string;
  /** Called with each turn's readable response, plus once at `done` with the joined transcript. */
  onResponse?: (rawResponse: string, finalText?: string) => void;
}

export interface ToolLoopSummary {
  ok: boolean;
  reason: 'done' | 'no_tool_calls' | 'max_turns';
  text: string;
  firstText: string;
  accepted: string[];
  turns: number;
  toolCalls: ToolLoopCallRecord[];
  responses: string[];
  rawResponse: string;
  usage?: AiTokenUsage;
  error?: string;
}

const DEFAULT_MAX_TURNS = 8;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 300;

function normalizeMaxTurns(value: unknown): number {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 1 ? Math.floor(numeric) : DEFAULT_MAX_TURNS;
}

function normalizeMaxRetries(value: unknown): number {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : 0;
}

function mergeUsage(current: AiTokenUsage | undefined, incoming: AiTokenUsage | undefined): AiTokenUsage | undefined {
  if (!incoming) return current;
  const merged: AiTokenUsage = { ...(current ?? {}) };
  if (incoming.promptTokens !== undefined) merged.promptTokens = incoming.promptTokens;
  if (incoming.completionTokens !== undefined) merged.completionTokens = incoming.completionTokens;
  if (incoming.cachedTokens !== undefined) merged.cachedTokens = incoming.cachedTokens;
  if (incoming.cacheWriteTokens !== undefined) merged.cacheWriteTokens = incoming.cacheWriteTokens;
  return merged;
}

function filterToolCalls(raw: readonly AiToolCall[] | undefined, dedupe: boolean): AiToolCall[] {
  if (!Array.isArray(raw)) return [];
  const result: AiToolCall[] = [];
  const seen = new Set<string>();
  for (const call of raw) {
    if (!call || typeof call.name !== 'string' || !call.name) continue;
    const normalized: AiToolCall = {
      ...(typeof call.id === 'string' && call.id ? { id: call.id } : {}),
      name: call.name,
      arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}),
    };
    // Duplicate suppression only applies within a single reply; later turns may reuse ids.
    if (dedupe && normalized.id) {
      const key = JSON.stringify([normalized.id, normalized.name, normalized.arguments]);
      if (seen.has(key)) continue;
      seen.add(key);
    }
    result.push(normalized);
  }
  return result;
}

function normalizeToolResult(raw: ToolLoopToolResult | string | null | undefined): ToolLoopToolResult {
  if (typeof raw === 'string') return { content: raw };
  if (!raw || typeof raw !== 'object') return { content: '' };
  return raw;
}

function formatTurnRawResponse(content: string, calls: readonly AiToolCall[]): string {
  return [content, ...calls.map((call) => `${call.name}(${call.arguments})`)].filter(Boolean).join('\n');
}

function defaultFirstTurnResolver(turn: ToolLoopTurn, calls: readonly AiToolCall[]): ToolLoopFirstTurnDecision {
  if (calls.length > 0 || turn.truncated) return { stop: false };
  const text = String(turn.text ?? '').trim();
  return text
    ? { stop: true, ok: true, text }
    : { stop: true, ok: false, text: '', error: '模型未返回内容或工具调用。' };
}

export async function runToolLoop(options: ToolLoopOptions): Promise<ToolLoopSummary> {
  const maxTurns = normalizeMaxTurns(options.maxTurns);
  const maxRetries = normalizeMaxRetries(options.maxRetries ?? DEFAULT_MAX_RETRIES);
  const retryDelayMs = Math.max(0, Number(options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS) || 0);
  const sleep = options.sleep ?? abortableDelay;
  const isRetryable = options.isRetryable ?? isRetryableAiError;
  const structuredHistoryEnabled = options.structuredHistory !== false;
  const dedupe = options.dedupeToolCalls !== false;
  const receiptPrefix = options.receiptPrefix ?? '【工具回执】';
  const continueGuide = options.continueGuide ?? '请继续执行未完成的任务。';
  const signal = options.signal ?? null;

  const history: ChatCompletionMessage[] = [];
  const records: ToolLoopCallRecord[] = [];
  const accepted: string[] = [];
  const responses: string[] = [];
  const seenCallIds = new Set<string>();
  let firstText = '';
  let lastText = '';
  let usage: AiTokenUsage | undefined;
  let lastError = '';

  const invokeWithRetry = async (turnIndex: number): Promise<ToolLoopTurn> => {
    const turnMessages = [...options.messages, ...history];
    const context: ToolLoopContext = { turn: turnIndex, signal, transcript: records };
    let attempt = 0;
    for (;;) {
      throwIfAborted(signal);
      try {
        const turn = await options.invokeTurn(turnMessages, context);
        return turn ?? { text: '', toolCalls: [] };
      } catch (error) {
        if (isAbortError(error)) throw error;
        if (signal?.aborted) throwIfAborted(signal);
        if (attempt >= maxRetries || !isRetryable(error)) throw error;
        attempt += 1;
        await sleep(retryDelayMs * attempt, signal);
        throwIfAborted(signal);
      }
    }
  };

  for (let turnIndex = 0; turnIndex < maxTurns; turnIndex += 1) {
    throwIfAborted(signal);
    const turn = await invokeWithRetry(turnIndex);
    throwIfAborted(signal);

    const content = typeof turn.text === 'string' ? turn.text : '';
    if (!firstText) firstText = content;
    lastText = content;
    usage = mergeUsage(usage, turn.usage);

    const calls = filterToolCalls(turn.toolCalls, dedupe);
    const rawResponse = formatTurnRawResponse(content, calls);
    if (rawResponse) responses.push(rawResponse);
    options.onResponse?.(rawResponse);

    if (turnIndex === 0) {
      const decision = (options.resolveFirstTurn ?? defaultFirstTurnResolver)(turn, calls);
      if (decision.stop) {
        return {
          ok: decision.ok,
          reason: 'no_tool_calls',
          text: decision.text,
          firstText,
          accepted: [...accepted],
          turns: 1,
          toolCalls: [...records],
          responses,
          rawResponse: responses.join('\n'),
          ...(usage ? { usage } : {}),
          ...(decision.error ? { error: decision.error } : {}),
        };
      }
    }

    const receipts: string[] = [];
    const results: ToolLoopToolResult[] = [];
    const turnMessages = [...options.messages, ...history];
    for (let callIndex = 0; callIndex < calls.length; callIndex += 1) {
      const call = calls[callIndex];
      throwIfAborted(signal);
      let rawResult: ToolLoopToolResult | string;
      try {
        rawResult = await options.callTool(call, {
          turn: turnIndex,
          index: callIndex,
          call,
          messages: turnMessages,
          signal,
          transcript: records,
        });
      } catch (error) {
        if (isAbortError(error)) throw error;
        if (signal?.aborted) throwIfAborted(signal);
        throw error;
      }
      throwIfAborted(signal);
      const result = normalizeToolResult(rawResult);
      const callAccepted = Array.isArray(result.accepted)
        ? result.accepted.filter((item): item is string => typeof item === 'string')
        : [];
      accepted.push(...callAccepted);
      const status = result.status ?? (result.isError ? 'rejected' : 'accepted');
      const message = result.message ?? result.content ?? '';
      const receipt = JSON.stringify({
        status,
        message,
        total_accepted: accepted.length,
        next: continueGuide,
      });
      if (result.isError && message) lastError = message;
      records.push({
        turn: turnIndex,
        ...(call.id ? { id: call.id } : {}),
        name: call.name,
        arguments: call.arguments,
        result: receipt,
        isError: result.isError === true,
        done: result.done === true,
        accepted: callAccepted,
      });
      results.push(result);
      receipts.push(receipt);
    }

    const singleResult = calls.length === 1 ? results[0] : undefined;
    if (singleResult?.done === true && turn.truncated !== true) {
      const finalText = options.finalizeDoneText
        ? options.finalizeDoneText({
          firstText,
          lastText,
          accepted: [...accepted],
          finalResult: singleResult,
        })
        : (singleResult.finalText ?? turn.text ?? '');
      const finalResponses = [...responses];
      options.onResponse?.(finalResponses.join('\n'), finalText);
      return {
        ok: true,
        reason: 'done',
        text: finalText,
        firstText,
        accepted: [...accepted],
        turns: turnIndex + 1,
        toolCalls: [...records],
        responses: finalResponses,
        rawResponse: finalResponses.join('\n'),
        ...(usage ? { usage } : {}),
      };
    }

    const ids = calls.map((call) => call.id);
    const useStructured = structuredHistoryEnabled
      && calls.length > 0
      && ids.every((id): id is string => Boolean(id) && !seenCallIds.has(id as string))
      && new Set(ids).size === ids.length
      && results.every((result) => result.protocolError !== true);

    if (useStructured) {
      for (const id of ids) seenCallIds.add(id as string);
      history.push({
        role: 'assistant',
        content,
        tool_calls: calls.map((call) => ({
          id: call.id as string,
          type: 'function',
          function: { name: call.name, arguments: call.arguments },
        })),
        ...(turn.reasoningText !== undefined ? { reasoning_content: turn.reasoningText } : {}),
      });
      calls.forEach((call, index) => {
        history.push({
          role: 'tool',
          tool_call_id: call.id as string,
          content: receipts[index],
        });
      });
    } else {
      if (rawResponse) history.push({ role: 'assistant', content: rawResponse });
      history.push({
        role: 'user',
        content: [
          receiptPrefix,
          ...receipts,
          ...(receipts.length === 0
            ? [`未收到完整的工具调用，已处理 ${accepted.length} 项结果。`, continueGuide]
            : []),
        ].join('\n'),
      });
    }
  }

  const error = options.exhaustedMessage
    ? options.exhaustedMessage({ maxTurns, acceptedCount: accepted.length, lastError })
    : `模型在 ${maxTurns} 轮内未完成工具调用，已处理的 ${accepted.length} 项结果未提交。${lastError ? `最近一次拒绝：${lastError}` : ''}`;
  return {
    ok: false,
    reason: 'max_turns',
    text: '',
    firstText,
    accepted: [...accepted],
    turns: maxTurns,
    toolCalls: [...records],
    responses,
    rawResponse: responses.join('\n'),
    ...(usage ? { usage } : {}),
    error,
  };
}

// ── Table-fill native tools (compatibility contracts) ──────────────────────

export const TABLE_SQL_TOOL_NAME = 'table_sql';
export const TABLE_FILL_DONE_TOOL_NAME = 'table_fill_done';

export const TABLE_FILL_CONTINUE_GUIDE = '逐表对照原任务和表格规则核对遗漏，包括必要的纪要。无需更新的表省略，允许留空且没有填写依据的表或字段保留原样。只提交尚未接收的修改。确认没有待提交的修改时，单独调用 table_fill_done（confirmed 填 true）。';
export const TABLE_FILL_DONE_PENDING_MESSAGE = '收到本批回执后，请在下一轮单独调用 table_fill_done 确认完成。';

export const TABLE_SQL_TOOL_DEFINITION: AiToolDefinition = {
  type: 'function',
  function: {
    name: TABLE_SQL_TOOL_NAME,
    description: '分批提交本轮表格修改。收到回执后核对原任务并补交遗漏，确认没有待提交的修改时调用 table_fill_done。',
    parameters: {
      type: 'object',
      properties: {
        sql: { type: 'string', description: '本批新增的 INSERT / UPDATE / DELETE 语句，每条以分号结尾。' },
      },
      required: ['sql'],
      additionalProperties: false,
    },
  },
};

export const TABLE_FILL_DONE_TOOL_DEFINITION: AiToolDefinition = {
  type: 'function',
  function: {
    name: TABLE_FILL_DONE_TOOL_NAME,
    description: '确认本轮无需再填表。核对各表后单独调用，结束本轮并保存已接收的修改。整批无需修改时直接调用，不提交占位数据。',
    parameters: {
      type: 'object',
      properties: {
        confirmed: { type: 'boolean', description: '核对后确认没有待提交的修改时填 true。' },
      },
      required: ['confirmed'],
      additionalProperties: false,
    },
  },
};

export function buildTableFillToolDefinitions(): AiToolDefinition[] {
  return [
    JSON.parse(JSON.stringify(TABLE_SQL_TOOL_DEFINITION)) as AiToolDefinition,
    JSON.parse(JSON.stringify(TABLE_FILL_DONE_TOOL_DEFINITION)) as AiToolDefinition,
  ];
}

const TABLE_SQL_TOOL_SECTION = `分析完成后，有修改时必须调用 table_sql 工具提交，可以分批提交：
- sql 参数填写本批新增的完整语句，只允许 INSERT / UPDATE / DELETE，例如：
INSERT INTO table_name (col1, col2) VALUES ('值1', '值2');
UPDATE table_name SET col1 = '新值' WHERE row_id = 1;
DELETE FROM table_name WHERE row_id = 2;
- 收到回执后，逐表对照原任务、正文和表格规则核对遗漏（包括必要的纪要）。后续只提交尚未接收的修改。
- 各表按自身规则填写。无需更新的表省略，允许留空且没有填写依据的表或字段保留原样。
- 确认没有待提交的修改时，单独调用 table_fill_done（confirmed 填 true）。整批无需修改时，首轮直接调用 table_fill_done。
- 表格修改只能通过 table_sql 工具提交，正文中不要再写任何 SQL。`;

function extractThoughtSteps(content: string): string | null {
  const start = content.indexOf('<thought>');
  const end = content.indexOf('</thought>', start);
  if (start < 0 || end < 0) return null;
  return content.slice(start + '<thought>'.length, end).trim();
}

function replacePromptSection(
  content: string,
  startMarker: string,
  endMarker: string,
  replacement: string,
): string | null {
  const start = content.indexOf(startMarker);
  const end = content.indexOf(endMarker, start + startMarker.length);
  if (start < 0 || end < 0) return null;
  return `${content.slice(0, start)}${replacement}${content.slice(end)}`;
}

/**
 * Tool-mode rewrite of the main fill segment: replaces the output-format
 * section with tool submission instructions. Returns the input unchanged when
 * either section is missing (fail-closed to the plain-text prompt).
 */
export function buildTableSqlToolPrompt(content: unknown): string {
  const text = typeof content === 'string' ? content : String(content ?? '');
  if (!text) return text;
  const steps = extractThoughtSteps(text);
  if (steps === null) return text;
  const section = `## 输出格式（严格执行）

先在正文中完成分析，可写在 <thought></thought> 内：
${steps}

${TABLE_SQL_TOOL_SECTION}

`;
  const replaced = replacePromptSection(text, '## 输出格式（严格执行）', '## 关键规则', section);
  if (replaced === null) return text;
  return replaced.replace(
    '现在开始按此格式执行填表任务。',
    '现在开始分析，提交需要的修改，并在核对后调用 table_fill_done 结束本轮。',
  );
}

export type TableFillToolArguments = { sql: string } | { error: string };

export function parseTableFillToolArguments(args: unknown): TableFillToolArguments {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(args ?? '{}'));
  } catch {
    return { error: `${TABLE_SQL_TOOL_NAME} 工具参数不是合法 JSON，请重新调用并确保参数完整。` };
  }
  const value = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).sql : undefined;
  return typeof value === 'string'
    ? { sql: value.trim() }
    : { error: `${TABLE_SQL_TOOL_NAME} 工具参数缺少字符串字段 sql。` };
}

export function formatTableFillToolResponse(content: string, sql: string): string {
  const residual = String(content ?? '').replace(/<tableEdit>[\s\S]*?<\/tableEdit>/gi, '').trim();
  const block = `<tableEdit>\n${sql}\n</tableEdit>`;
  return residual ? `${residual}\n${block}` : block;
}

export interface TableFillTurnInput {
  content?: unknown;
  toolCalls?: readonly { name?: unknown; arguments?: unknown }[] | null;
}

export type TableFillToolTurnResolution =
  | { ok: true; text: string; viaTool: boolean }
  | { ok: false; error: string };

/**
 * Normalizes one model reply into text consumable by the `<tableEdit>` parser:
 * `table_sql` arguments become a synthesized `<tableEdit>` block and residual
 * blocks in the content are stripped. Empty-SQL calls with a textual block fall
 * back to the content so edits are not silently swallowed.
 */
export function resolveTableFillToolTurn(turn: TableFillTurnInput | null | undefined): TableFillToolTurnResolution {
  const content = typeof turn?.content === 'string' ? turn.content : '';
  const calls = (Array.isArray(turn?.toolCalls) ? turn.toolCalls : [])
    .filter((call) => Boolean(call) && call.name === TABLE_SQL_TOOL_NAME);
  if (calls.length === 0) return { ok: true, text: content, viaTool: false };
  const parts: string[] = [];
  for (const call of calls) {
    const parsed = parseTableFillToolArguments(call.arguments);
    if ('error' in parsed) return { ok: false, error: parsed.error };
    if (parsed.sql) parts.push(parsed.sql);
  }
  if (parts.length === 0 && /<tableEdit>[\s\S]*?<\/tableEdit>/i.test(content)) {
    return { ok: true, text: content, viaTool: false };
  }
  return { ok: true, text: formatTableFillToolResponse(content, parts.join('\n')), viaTool: true };
}

interface SegmentLike {
  mainSlot?: string;
  isMain?: boolean;
  content?: unknown;
}

/** Returns cloned segments; with native tools on, main slot A switches to tool-mode text. */
export function applyTableFillToolPromptSegments<T extends SegmentLike>(
  segments: readonly T[],
  toolEnabled: boolean,
): T[] {
  if (!Array.isArray(segments)) return [];
  if (toolEnabled !== true) return segments.map((segment) => ({ ...segment }));
  return segments.map((segment) => (
    segment && (segment.mainSlot === 'A' || segment.isMain === true) && typeof segment.content === 'string'
      ? { ...segment, content: buildTableSqlToolPrompt(segment.content) } as T
      : { ...segment }
  ));
}

export interface TableFillNativeToolsGate {
  enabled?: boolean;
  streaming?: boolean;
}

/** Native tools attach only when enabled and the request is not streaming. */
export function shouldUseTableFillNativeTools(gate: TableFillNativeToolsGate | null | undefined): boolean {
  return Boolean(gate) && gate?.enabled === true && gate?.streaming !== true;
}

// ── Table-fill loop adapter ────────────────────────────────────────────────

export type TableFillToolStageResult = { accepted: string[]; note?: string } | { error: string };
export type StageTableFillSql = (
  sql: string,
  previous: readonly string[],
) => Promise<TableFillToolStageResult> | TableFillToolStageResult;

export type TableFillToolLoopResult =
  | { ok: true; text: string }
  | { ok: false; error?: string; rawResponse: string; exhausted?: boolean };

export interface TableFillToolLoopOptions {
  messages: readonly ChatCompletionMessage[];
  invokeTurn: ToolLoopInvoke;
  stageSql: StageTableFillSql;
  signal?: AbortSignal | null;
  structuredHistory?: boolean;
  maxTurns?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  isRetryable?: (error: unknown) => boolean;
  sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
  onResponse?: (rawResponse: string, finalSql?: string) => void;
}

/** Table-fill adapter over `runToolLoop` preserving legacy receipt and result contracts. */
export async function runTableFillToolLoop(
  options: TableFillToolLoopOptions,
): Promise<TableFillToolLoopResult> {
  const acceptedSqls: string[] = [];
  const formatFinalSql = (): string => (acceptedSqls.length ? `${acceptedSqls.join(';\n')};` : '');

  const summary = await runToolLoop({
    messages: options.messages,
    invokeTurn: options.invokeTurn,
    signal: options.signal ?? null,
    maxTurns: options.maxTurns,
    maxRetries: options.maxRetries,
    retryDelayMs: options.retryDelayMs,
    isRetryable: options.isRetryable,
    sleep: options.sleep,
    structuredHistory: options.structuredHistory,
    dedupeToolCalls: true,
    receiptPrefix: '【填表工具回执】',
    continueGuide: TABLE_FILL_CONTINUE_GUIDE,
    resolveFirstTurn: (turn, calls) => {
      if (turn.truncated) return { stop: false };
      if (calls.some((call) => call.name === TABLE_FILL_DONE_TOOL_NAME)) return { stop: false };
      const resolved = resolveTableFillToolTurn({ content: turn.text, toolCalls: calls });
      if (resolved.ok && !resolved.viaTool) {
        const text = resolved.text.trim();
        return text
          ? { stop: true, ok: true, text }
          : { stop: true, ok: false, text: '', error: '' };
      }
      return { stop: false };
    },
    exhaustedMessage: ({ maxTurns, acceptedCount, lastError }) => (
      `模型在 ${maxTurns} 轮内未确认填表完成，已暂存的 ${acceptedCount} 条操作未保存。${lastError ? `最近一次拒绝：${lastError}` : ''}`
    ),
    finalizeDoneText: ({ firstText }) => formatTableFillToolResponse(firstText, formatFinalSql()),
    onResponse: (rawResponse, finalText) => {
      if (!options.onResponse) return;
      if (finalText === undefined) options.onResponse(rawResponse);
      else options.onResponse(rawResponse, formatFinalSql());
    },
    callTool: async (call) => {
      if (call.name === TABLE_SQL_TOOL_NAME) {
        const parsedArgs = parseTableFillToolArguments(call.arguments);
        if ('error' in parsedArgs) {
          return { protocolError: true, isError: true, status: 'rejected', message: parsedArgs.error };
        }
        if (!parsedArgs.sql) {
          return { done: true, status: 'pending', message: TABLE_FILL_DONE_PENDING_MESSAGE };
        }
        const staged = await options.stageSql(parsedArgs.sql, [...acceptedSqls]);
        if ('error' in staged) {
          return { isError: true, status: 'rejected', message: staged.error };
        }
        acceptedSqls.push(...staged.accepted);
        return {
          status: 'accepted',
          accepted: staged.accepted,
          message: staged.note || `本批已暂存 ${staged.accepted.length} 条操作。`,
        };
      }
      if (call.name !== TABLE_FILL_DONE_TOOL_NAME) {
        return { protocolError: true, isError: true, status: 'rejected', message: `未知工具 ${call.name}，请使用填表工具。` };
      }
      try {
        const args = JSON.parse(call.arguments) as Record<string, unknown> | null;
        if (args && typeof args === 'object' && args.confirmed === true && Object.keys(args).length === 1) {
          return { done: true, status: 'pending', message: '' };
        }
      } catch {
        // Fall through to the parameter requirement message.
      }
      return {
        protocolError: true,
        isError: true,
        status: 'rejected',
        message: 'table_fill_done 需要明确确认，参数请使用 {"confirmed":true}。',
      };
    },
  });

  if (summary.ok) return { ok: true, text: summary.text };
  if (summary.reason === 'max_turns') {
    return {
      ok: false,
      ...(summary.error ? { error: summary.error } : {}),
      rawResponse: summary.rawResponse,
      exhausted: true,
    };
  }
  return {
    ok: false,
    ...(summary.error ? { error: summary.error } : {}),
    rawResponse: summary.rawResponse,
  };
}
