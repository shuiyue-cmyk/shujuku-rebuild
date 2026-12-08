/**
 * shared/api-call-log.ts — API 调用日志内存缓冲区
 *
 * 零 DOM 依赖，常驻记录数据库发出的外部 API 请求（包含「数据库直接发送」与「经酒馆转接发送」），
 * 供「高级工具 → API 调用日志」实时查看、排查与导出。
 * 所有敏感凭据（API Key、Authorization、Cookie、CSRF 令牌、URL 密钥参数等）在入库前统一脱敏。
 */

import { maskSensitiveText_ACU } from './log-buffer';
import {
  API_CALL_LOG_PERSIST_LIMIT_OPTIONS_ACU,
  DEFAULT_API_CALL_LOG_PERSIST_LIMIT_ACU,
  _resetApiCallLogStorageForTesting_ACU,
  clearPersistedApiCallLogs_ACU,
  loadPersistedApiCallLogs_ACU,
  normalizeApiCallLogPersistLimit_ACU,
  readApiCallLogPersistLimit_ACU,
  savePersistedApiCallLogs_ACU,
  writeApiCallLogPersistLimit_ACU,
  type ApiCallLogPersistLimit_ACU,
} from './api-call-log-storage';

export {
  API_CALL_LOG_PERSIST_LIMIT_OPTIONS_ACU,
  DEFAULT_API_CALL_LOG_PERSIST_LIMIT_ACU,
  type ApiCallLogPersistLimit_ACU,
};

export type ApiCallChannel_ACU = 'direct' | 'tavern';
export type ApiCallStatus_ACU = 'pending' | 'success' | 'error' | 'aborted';
export type ApiCallKind_ACU = 'chat' | 'models' | 'embedding' | 'rerank';

export interface ApiCallHeaderEntry_ACU {
  name: string;
  value: string;
}

export interface ApiCallToolCall_ACU {
  id?: string;
  name: string;
  arguments: string;
}

export interface ApiCallMessageEntry_ACU {
  role: string;
  content: string;
  toolCalls?: ApiCallToolCall_ACU[];
  toolCallId?: string;
}

export interface ApiCallUsage_ACU {
  promptTokens?: number;
  completionTokens?: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
}

export interface ApiCallLogEntry_ACU {
  id: number;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  status: ApiCallStatus_ACU;
  channel: ApiCallChannel_ACU;
  kind: ApiCallKind_ACU;
  source: string;
  presetName?: string;
  model: string;
  format?: string;
  stream: boolean;
  method: string;
  url: string;
  proxyPath?: string;
  httpStatus?: number;
  requestHeaders: ApiCallHeaderEntry_ACU[];
  requestMessages?: ApiCallMessageEntry_ACU[];
  requestBodyText?: string;
  responseText?: string;
  reasoningText?: string;
  responseToolCalls?: ApiCallToolCall_ACU[];
  responseRawText?: string;
  error?: string;
  usage?: ApiCallUsage_ACU;
}

export interface ApiCallRequestMeta_ACU {
  source?: string;
  presetName?: string;
  sessionNamespace?: string;
}

export interface StartApiCallLogInput_ACU {
  channel: ApiCallChannel_ACU;
  kind: ApiCallKind_ACU;
  source: string;
  presetName?: string;
  model?: string;
  format?: string;
  stream?: boolean;
  method?: string;
  url: string;
  proxyPath?: string;
  requestHeaders?: Array<[string, string]> | Record<string, string> | string;
  requestMessages?: unknown;
  requestBody?: unknown;
}

export interface ApiCallLogPatch_ACU {
  status?: ApiCallStatus_ACU;
  httpStatus?: number;
  responseText?: string;
  reasoningText?: string;
  responseToolCalls?: ApiCallToolCall_ACU[];
  responseRawText?: string;
  error?: string;
  usage?: ApiCallUsage_ACU | null;
  /** 已有原始响应体时默认保留（避免直接发送的原始上游响应被归一化结果覆盖）。 */
  overwriteRawText?: boolean;
  /** 允许覆盖已落定的状态（如把底层 AbortError 细化为超时失败）。 */
  forceStatus?: boolean;
}

export type ApiCallLogSubscriber_ACU = () => void;

const MAX_API_CALL_LOGS_ACU = 100;
const MAX_FIELD_CHARS_ACU = 500_000;
const MAX_API_CALL_LOG_TOTAL_CHARS_ACU = 20_000_000;
const PERSIST_DEBOUNCE_MS_ACU = 300;

const SENSITIVE_HEADER_NAME_ACU = /^(?:(?:proxy-)?authorization|(?:x-(?:goog-)?)?api[-_]?key|cookie|set-cookie|x-csrf-token|csrf-token|x-opencode-session)$|(?:api[_-]?key|apikey|token|authorization|password|secret|bearer|cookie)/i;
const SENSITIVE_BODY_KEY_ACU = /^(?:api[_-]?key|apikey|key|token|authorization|auth|password|proxy[_-]?password|secret|bearer|accessToken|access_token)$/i;
const SENSITIVE_BODY_KEY_SUFFIX_ACU = /(?:api[_-]?key|apikey|token|authorization|password|secret|bearer)$/i;

const NAMESPACE_SOURCE_LABELS_ACU: Record<string, string> = {
  'table-fill': '填表',
  plot: '剧情推进',
  'agent-decision': 'Agent 决策',
  'agent-skillify': 'Agent 技能化',
  'content-replace': '正文替换',
  'template-assistant': '改表助手',
  summary: '交火模式',
  'worldbook-ai': '外部脚本',
  'token-savings': '节省用量',
  'connection-test': '连接测试',
};

let _entries: ApiCallLogEntry_ACU[] = [];
let _nextId = 1;
const _subscribers = new Set<ApiCallLogSubscriber_ACU>();
let _persistLimit: ApiCallLogPersistLimit_ACU = readApiCallLogPersistLimit_ACU();
let _hydrated = false;
let _hydratePromise: Promise<void> | null = null;
let _clearedBeforeHydration = false;
let _persistGeneration = 0;
let _persistQueue: Promise<void> = Promise.resolve();
let _pendingPersistAction: 'save' | 'clear' | null = null;
let _persistTimer: ReturnType<typeof setTimeout> | null = null;

/** 请求体对象 → 来源元信息（不修改请求体字段，保证转接与直连字节级不变）。 */
const _bodyMetaMap = new WeakMap<object, ApiCallRequestMeta_ACU>();
/** Response 对象 → 对应的 API 调用日志 ID（流式与错误响应读取阶段据此回填结果）。 */
const _responseLogIdMap = new WeakMap<object, number>();
/** 请求体对象 → 最近一次发送对应的 API 调用日志 ID（fetch 阶段抛错后供上层细化超时状态）。 */
const _bodyLogIdMap = new WeakMap<object, number>();

export function registerApiCallBodyMeta_ACU(body: object, meta: ApiCallRequestMeta_ACU): void {
  if (!body || typeof body !== 'object') return;
  _bodyMetaMap.set(body, { ...meta });
}

export function getApiCallBodyMeta_ACU(body: unknown): ApiCallRequestMeta_ACU | undefined {
  if (!body || typeof body !== 'object') return undefined;
  return _bodyMetaMap.get(body as object);
}

export function attachApiCallLogId_ACU(response: unknown, logId: number): void {
  if (!response || typeof response !== 'object' || !Number.isFinite(logId)) return;
  _responseLogIdMap.set(response as object, logId);
}

export function getApiCallLogId_ACU(response: unknown): number | undefined {
  if (!response || typeof response !== 'object') return undefined;
  return _responseLogIdMap.get(response as object);
}

export function attachBodyApiCallLogId_ACU(body: unknown, logId: number): void {
  if (!body || typeof body !== 'object' || !Number.isFinite(logId)) return;
  _bodyLogIdMap.set(body as object, logId);
}

export function getBodyApiCallLogId_ACU(body: unknown): number | undefined {
  if (!body || typeof body !== 'object') return undefined;
  return _bodyLogIdMap.get(body as object);
}

export function resolveApiCallSourceLabel_ACU(sessionNamespace?: unknown, explicitSource?: string): string {
  const explicit = String(explicitSource || '').trim();
  if (explicit) return explicit;
  const ns = String(sessionNamespace || '').trim().toLowerCase();
  if (!ns) return 'AI 调用';
  if (ns.startsWith('cont-')) return '智能续写';
  return NAMESPACE_SOURCE_LABELS_ACU[ns] || ns;
}

function truncateText_ACU(text: string, maxChars = MAX_FIELD_CHARS_ACU): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n…（内容过长，已截断，原文共 ${text.length} 字符）`;
}

function sanitizeHeaderValue_ACU(name: string, value: string): string {
  const raw = String(value ?? '');
  if (SENSITIVE_HEADER_NAME_ACU.test(name.trim())) {
    const scheme = raw.match(/^\s*(Bearer|Basic)\s+/i);
    return scheme ? `${scheme[1]} ***` : '***';
  }
  return maskSensitiveText_ACU(raw);
}

function sanitizeHeaderLinesText_ACU(raw: string): string {
  if (!raw) return '';
  return raw
    .split(/\r?\n/)
    .map(line => {
      const colon = line.indexOf(':');
      if (colon < 1) return maskSensitiveText_ACU(line);
      const name = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).trim();
      return `${name}: ${sanitizeHeaderValue_ACU(name, value)}`;
    })
    .join('\n');
}

export function sanitizeApiCallHeaders_ACU(
  input?: Array<[string, string]> | Record<string, string> | string,
): ApiCallHeaderEntry_ACU[] {
  if (!input) return [];
  const pairs: Array<[string, string]> = [];
  if (typeof input === 'string') {
    for (const line of input.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const colon = line.indexOf(':');
      if (colon < 1) continue;
      pairs.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()]);
    }
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (!Array.isArray(item) || item.length < 2) continue;
      const name = String(item[0] ?? '').trim();
      if (!name) continue;
      pairs.push([name, String(item[1] ?? '')]);
    }
  } else if (typeof input === 'object') {
    for (const [k, v] of Object.entries(input)) {
      const name = String(k || '').trim();
      if (!name) continue;
      pairs.push([name, String(v ?? '')]);
    }
  }
  return pairs.map(([name, value]) => ({
    name,
    value: sanitizeHeaderValue_ACU(name, value),
  }));
}

function isSensitiveBodyKey_ACU(key: string): boolean {
  return SENSITIVE_BODY_KEY_ACU.test(key) || SENSITIVE_BODY_KEY_SUFFIX_ACU.test(key);
}

function sanitizeBodyValue_ACU(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return maskSensitiveText_ACU(value);
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (depth > 12) return '[Truncated]';
  if (seen.has(value as object)) return '[Circular]';
  seen.add(value as object);
  if (Array.isArray(value)) {
    return value.map(item => sanitizeBodyValue_ACU(item, depth + 1, seen));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === 'custom_include_headers' && typeof v === 'string') {
      out[k] = sanitizeHeaderLinesText_ACU(v);
    } else if (k === 'custom_include_body' && typeof v === 'string') {
      out[k] = sanitizeIncludeBodyString_ACU(v);
    } else if (isSensitiveBodyKey_ACU(k)) {
      out[k] = v ? '***' : v;
    } else {
      out[k] = sanitizeBodyValue_ACU(v, depth + 1, seen);
    }
  }
  return out;
}

function sanitizeIncludeBodyString_ACU(raw: string): string {
  if (!raw) return raw;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return JSON.stringify(sanitizeBodyValue_ACU(parsed, 0));
    }
  } catch { /* 非 JSON 原文交由文本脱敏 */ }
  return maskSensitiveText_ACU(raw);
}

function serializeRequestBody_ACU(body: unknown): string | undefined {
  if (body === undefined) return undefined;
  if (typeof body === 'string') return truncateText_ACU(maskSensitiveText_ACU(body));
  try {
    const sanitized = sanitizeBodyValue_ACU(body, 0);
    return truncateText_ACU(JSON.stringify(sanitized, null, 2));
  } catch {
    return '[Unserializable request body]';
  }
}

function extractMessageContentText_ACU(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          if (typeof (part as any).text === 'string') return (part as any).text;
          try { return JSON.stringify(sanitizeBodyValue_ACU(part, 0)); } catch { return ''; }
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content === null || content === undefined) return '';
  if (typeof content === 'object') {
    try { return JSON.stringify(sanitizeBodyValue_ACU(content, 0), null, 2); } catch { return String(content); }
  }
  return String(content);
}

function normalizeRequestMessages_ACU(messages: unknown): ApiCallMessageEntry_ACU[] | undefined {
  if (!Array.isArray(messages) || messages.length === 0) return undefined;
  const out: ApiCallMessageEntry_ACU[] = [];
  for (const item of messages) {
    if (!item || typeof item !== 'object') continue;
    const msg = item as Record<string, unknown>;
    const role = typeof msg.role === 'string' && msg.role.trim() ? msg.role.trim().toLowerCase() : 'unknown';
    const content = truncateText_ACU(maskSensitiveText_ACU(extractMessageContentText_ACU(msg.content)));
    const rawToolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    const toolCalls: ApiCallToolCall_ACU[] = [];
    for (const tc of rawToolCalls) {
      const fn = (tc as any)?.function;
      if (!fn || typeof fn.name !== 'string') continue;
      let args: string;
      try {
        args = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {});
      } catch {
        args = '[无法序列化工具参数]';
      }
      toolCalls.push({
        ...(typeof (tc as any)?.id === 'string' ? { id: (tc as any).id } : {}),
        name: fn.name,
        arguments: truncateText_ACU(maskSensitiveText_ACU(args)),
      });
    }
    const entry: ApiCallMessageEntry_ACU = {
      role,
      content,
      ...(toolCalls.length ? { toolCalls } : {}),
      ...(typeof msg.tool_call_id === 'string' && msg.tool_call_id ? { toolCallId: msg.tool_call_id } : {}),
    };
    out.push(entry);
  }
  return out.length ? out : undefined;
}

function normalizeToolCalls_ACU(calls?: ApiCallToolCall_ACU[]): ApiCallToolCall_ACU[] | undefined {
  if (!Array.isArray(calls) || calls.length === 0) return undefined;
  return calls.map(tc => ({
    ...(tc.id ? { id: tc.id } : {}),
    name: String(tc.name || ''),
    arguments: truncateText_ACU(maskSensitiveText_ACU(String(tc.arguments ?? ''))),
  }));
}

function sumToolCallChars_ACU(calls?: ApiCallToolCall_ACU[]): number {
  if (!calls) return 0;
  let total = 0;
  for (const call of calls) total += call.arguments.length;
  return total;
}

function estimateEntryChars_ACU(entry: ApiCallLogEntry_ACU): number {
  let total = (entry.requestBodyText?.length ?? 0)
    + (entry.responseText?.length ?? 0)
    + (entry.reasoningText?.length ?? 0)
    + (entry.responseRawText?.length ?? 0)
    + (entry.error?.length ?? 0)
    + sumToolCallChars_ACU(entry.responseToolCalls);
  for (const header of entry.requestHeaders) total += header.value.length;
  for (const message of entry.requestMessages ?? []) {
    total += message.content.length + sumToolCallChars_ACU(message.toolCalls);
  }
  return total;
}

/** 总字符预算只淘汰最旧条目，始终保留最新一条。 */
function enforceTotalCharBudget_ACU(): void {
  if (_entries.length <= 1) return;
  let total = 0;
  for (const entry of _entries) total += estimateEntryChars_ACU(entry);
  let evictCount = 0;
  while (total > MAX_API_CALL_LOG_TOTAL_CHARS_ACU && evictCount < _entries.length - 1) {
    total -= estimateEntryChars_ACU(_entries[evictCount]);
    evictCount += 1;
  }
  if (evictCount > 0) _entries.splice(0, evictCount);
}

function notifySubscribers_ACU(): void {
  for (const subscriber of _subscribers) {
    try {
      subscriber();
    } catch {
      // 订阅者异常不允许影响请求主流程
    }
  }
}

/** 从本地存储恢复上次会话保留的最近 N 条记录，并与本会话已产生的记录无冲突合并。 */
export function hydrateApiCallLogs_ACU(): Promise<void> {
  if (_hydrated) return Promise.resolve();
  if (_hydratePromise) return _hydratePromise;
  const generation = _persistGeneration;
  _hydratePromise = loadPersistedApiCallLogs_ACU()
    .then(stored => {
      if (generation !== _persistGeneration) return;
      _hydrated = true;
      _hydratePromise = null;
      if (_clearedBeforeHydration || stored.length === 0) return;
      const keptStored = stored.slice(-_persistLimit);
      const runtimeIds = new Set(_entries.map(item => item.id));
      let maxId = _entries.reduce((acc, item) => Math.max(acc, item.id), _nextId - 1);
      for (const item of keptStored) {
        if (item.id > maxId) maxId = item.id;
      }
      const mergedStored = keptStored.map(item => {
        if (!runtimeIds.has(item.id)) return item;
        maxId += 1;
        return { ...item, id: maxId };
      });
      _nextId = Math.max(_nextId, maxId + 1);
      _entries = [...mergedStored, ..._entries];
      if (_entries.length > MAX_API_CALL_LOGS_ACU) {
        _entries.splice(0, _entries.length - MAX_API_CALL_LOGS_ACU);
      }
      enforceTotalCharBudget_ACU();
      notifySubscribers_ACU();
    })
    .catch(() => {
      if (generation !== _persistGeneration) return;
      _hydrated = true;
      _hydratePromise = null;
    });
  return _hydratePromise;
}

function cancelPersistTimer_ACU(): void {
  if (_persistTimer === null) return;
  clearTimeout(_persistTimer);
  _persistTimer = null;
}

/** 清空立即落盘；保存按固定窗口合并，避免流式更新每次都整体写盘。 */
function schedulePersist_ACU(action: 'save' | 'clear'): void {
  _pendingPersistAction = action;
  if (action === 'clear') {
    runPersist_ACU();
    return;
  }
  if (_persistTimer !== null) return;
  _persistTimer = setTimeout(runPersist_ACU, PERSIST_DEBOUNCE_MS_ACU);
}

function runPersist_ACU(): void {
  cancelPersistTimer_ACU();
  if (_pendingPersistAction === null) return;
  const generation = _persistGeneration;
  _persistQueue = _persistQueue
    .then(async () => {
      if (generation !== _persistGeneration) return;
      const currentAction = _pendingPersistAction;
      _pendingPersistAction = null;
      if (!currentAction) return;
      if (currentAction === 'clear') {
        await clearPersistedApiCallLogs_ACU();
        return;
      }
      // 落盘前先完成旧数据恢复，避免新会话首条请求覆盖上次留存的记录
      await hydrateApiCallLogs_ACU();
      if (generation !== _persistGeneration) return;
      const toPersist = _entries.slice(-_persistLimit);
      await savePersistedApiCallLogs_ACU(toPersist);
    })
    .catch(() => {
      // 持久化失败不影响内存日志与请求主流程
    });
}

/** 等待当前在途的持久化读写完成（供测试确定性断言使用）。 */
export async function flushApiCallLogPersistence_ACU(): Promise<void> {
  runPersist_ACU();
  if (_hydratePromise) await _hydratePromise;
  await _persistQueue;
}

export function getApiCallLogPersistLimit_ACU(): ApiCallLogPersistLimit_ACU {
  return _persistLimit;
}

export function setApiCallLogPersistLimit_ACU(limit: unknown): ApiCallLogPersistLimit_ACU {
  const next = normalizeApiCallLogPersistLimit_ACU(limit);
  _persistLimit = next;
  writeApiCallLogPersistLimit_ACU(next);
  notifySubscribers_ACU();
  schedulePersist_ACU('save');
  return next;
}

export function startApiCallLog_ACU(input: StartApiCallLogInput_ACU): number {
  const id = _nextId++;
  const entry: ApiCallLogEntry_ACU = {
    id,
    startedAt: Date.now(),
    status: 'pending',
    channel: input.channel,
    kind: input.kind,
    source: String(input.source || 'AI 调用'),
    ...(input.presetName ? { presetName: String(input.presetName) } : {}),
    model: String(input.model || ''),
    ...(input.format ? { format: String(input.format) } : {}),
    stream: input.stream === true,
    method: String(input.method || 'POST').toUpperCase(),
    url: maskSensitiveText_ACU(String(input.url || '')),
    ...(input.proxyPath ? { proxyPath: String(input.proxyPath) } : {}),
    requestHeaders: sanitizeApiCallHeaders_ACU(input.requestHeaders),
    ...(input.requestMessages !== undefined ? { requestMessages: normalizeRequestMessages_ACU(input.requestMessages) } : {}),
    ...(input.requestBody !== undefined ? { requestBodyText: serializeRequestBody_ACU(input.requestBody) } : {}),
  };
  _entries.push(entry);
  if (_entries.length > MAX_API_CALL_LOGS_ACU) {
    _entries.splice(0, _entries.length - MAX_API_CALL_LOGS_ACU);
  }
  enforceTotalCharBudget_ACU();
  notifySubscribers_ACU();
  schedulePersist_ACU('save');
  return id;
}

function findEntry_ACU(id: number): ApiCallLogEntry_ACU | undefined {
  for (let i = _entries.length - 1; i >= 0; i -= 1) {
    if (_entries[i].id === id) return _entries[i];
  }
  return undefined;
}

export function updateApiCallLog_ACU(id: number | undefined, patch: ApiCallLogPatch_ACU): void {
  if (id === undefined) return;
  const entry = findEntry_ACU(id);
  if (!entry) return;

  if (typeof patch.httpStatus === 'number' && Number.isFinite(patch.httpStatus)) {
    entry.httpStatus = patch.httpStatus;
  }
  if (patch.responseText !== undefined) {
    entry.responseText = truncateText_ACU(maskSensitiveText_ACU(patch.responseText));
  }
  if (patch.reasoningText !== undefined && patch.reasoningText !== '') {
    entry.reasoningText = truncateText_ACU(maskSensitiveText_ACU(patch.reasoningText));
  }
  if (patch.responseToolCalls !== undefined) {
    const normalized = normalizeToolCalls_ACU(patch.responseToolCalls);
    if (normalized) entry.responseToolCalls = normalized;
  }
  if (patch.responseRawText !== undefined) {
    if (patch.overwriteRawText === true || !entry.responseRawText) {
      entry.responseRawText = truncateText_ACU(maskSensitiveText_ACU(patch.responseRawText));
    }
  }
  if (patch.error !== undefined && patch.error !== '') {
    entry.error = truncateText_ACU(maskSensitiveText_ACU(patch.error), 8000);
  }
  if (patch.usage) {
    entry.usage = { ...(entry.usage || {}), ...patch.usage };
  }
  if (patch.status && patch.status !== 'pending') {
    const canTransition = patch.forceStatus === true
      || entry.status === 'pending'
      || (entry.status === 'success' && (patch.status === 'error' || patch.status === 'aborted'));
    if (canTransition) {
      entry.status = patch.status;
      if (entry.finishedAt === undefined) {
        entry.finishedAt = Date.now();
        entry.durationMs = Math.max(0, entry.finishedAt - entry.startedAt);
      }
    }
  }

  enforceTotalCharBudget_ACU();
  notifySubscribers_ACU();
  schedulePersist_ACU('save');
}

export function finishApiCallLog_ACU(id: number | undefined, patch: ApiCallLogPatch_ACU & { status: Exclude<ApiCallStatus_ACU, 'pending'> }): void {
  updateApiCallLog_ACU(id, patch);
}

export function getAllApiCallLogs_ACU(): ApiCallLogEntry_ACU[] {
  return _entries.map(entry => ({
    ...entry,
    requestHeaders: entry.requestHeaders.map(h => ({ ...h })),
    ...(entry.requestMessages ? { requestMessages: entry.requestMessages.map(m => ({ ...m, ...(m.toolCalls ? { toolCalls: m.toolCalls.map(t => ({ ...t })) } : {}) })) } : {}),
    ...(entry.responseToolCalls ? { responseToolCalls: entry.responseToolCalls.map(t => ({ ...t })) } : {}),
    ...(entry.usage ? { usage: { ...entry.usage } } : {}),
  }));
}

export function getApiCallLogCount_ACU(): number {
  return _entries.length;
}

export function getApiCallLogCapacity_ACU(): number {
  return MAX_API_CALL_LOGS_ACU;
}

export function clearApiCallLogs_ACU(): void {
  if (!_hydrated) _clearedBeforeHydration = true;
  _entries = [];
  notifySubscribers_ACU();
  schedulePersist_ACU('clear');
}

export function subscribeApiCallLogs_ACU(callback: ApiCallLogSubscriber_ACU): () => void {
  _subscribers.add(callback);
  return () => {
    _subscribers.delete(callback);
  };
}

/** 仅供测试重置缓冲区、订阅者与本地存储。 */
export function _resetApiCallLogsForTesting_ACU(options?: { keepStorage?: boolean }): void {
  _persistGeneration += 1;
  _entries = [];
  _nextId = 1;
  _subscribers.clear();
  _hydrated = false;
  _hydratePromise = null;
  _clearedBeforeHydration = false;
  _pendingPersistAction = null;
  cancelPersistTimer_ACU();
  _persistQueue = Promise.resolve();
  if (options?.keepStorage !== true) {
    _resetApiCallLogStorageForTesting_ACU();
  }
  _persistLimit = readApiCallLogPersistLimit_ACU();
}
