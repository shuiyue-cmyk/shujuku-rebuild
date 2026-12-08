/**
 * shared/log-buffer.ts — 日志缓冲区
 *
 * 零 DOM 依赖的内存日志存储。
 * Error 始终写入；Debug / Warn 仅在对应采集开关开启时写入。
 * Warn 的开关有两个互不覆盖的来源（开发者选项常驻 / Debug 面板临时），取「或」后生效。
 * presentation 层通过 subscribe 实时接收已写入的新日志并渲染到 UI。
 */

import { readWarnLogEnabled } from './v2-ui-state';

// ═══════════════════════════════════════════════════════════════
// 类型定义
// ═══════════════════════════════════════════════════════════════

export type LogLevel = 'debug' | 'warn' | 'error';

export interface LogEntry {
  /** 自增 ID（用于去重和排序） */
  id: number;
  /** 时间戳（毫秒） */
  timestamp: number;
  /** 日志级别 */
  level: LogLevel;
  /** 模块标签（从消息中提取的 [xxx] 部分，如 "SQL"、"ORM"、"条件模板"） */
  tag: string;
  /** 完整的日志消息（所有 args 拼接后的字符串） */
  message: string;
}

export type LogSubscriber = (entry: LogEntry) => void;

// ═══════════════════════════════════════════════════════════════
// 常量
// ═══════════════════════════════════════════════════════════════

/** 缓冲区最大容量（环形覆盖：超过时覆盖最旧日志，写入 O(1) 无拷贝） */
const MAX_BUFFER_SIZE = 50000;

/** 未分类标签 */
const UNCATEGORIZED_TAG = '未分类';

// ═══════════════════════════════════════════════════════════════
// 内部状态
// ═══════════════════════════════════════════════════════════════

/** 日志缓冲区（环形数组，固定容量） */
let _buffer: (LogEntry | undefined)[] = new Array(MAX_BUFFER_SIZE);
/** 环形写入游标（下一个写入位置） */
let _writeIndex = 0;
/** 当前缓冲区中的有效条数 */
let _count = 0;

/**
 * 各级别条数增量计数。调用方（如 Dashboard 健康卡）每次只要计数，不该为此整表拷贝：
 * 缓冲区上限 5 万条，日志持续写入时逐条 O(n) 扫描是卡顿主因之一。
 * 环形覆盖写命中旧条目时，先从旧条目对应级别减一（见 pushLog）。
 */
const _countsByLevel: Record<string, number> = {};

/** 自增 ID 计数器 */
let _nextId = 1;

/** 订阅者列表 */
const _subscribers: Set<LogSubscriber> = new Set();

/** 已出现过的所有标签（供 UI 过滤器使用） */
const _knownTags: Set<string> = new Set();

/** 清空留痕：谁在何时清了缓冲区（导出自带，丢日志先查它）。保留最近 20 条。 */
const _clearHistory: Array<{ at: number; caller: string }> = [];

/** 清空事件订阅者：清空不产日志条目，视图必须靠这条通道刷新，否则会继续显示已清空的旧数组。 */
const _clearSubscribers: Set<() => void> = new Set();

/** debug 级别日志是否写入缓冲区（默认关闭，减少性能开销） */
let _debugLogEnabled = false;

/**
 * warn 级别日志是否写入缓冲区。有两个互不覆盖的开启来源，有效值 = 二者之或：
 * - `_warnByDevOption`：开发者选项「WARN 日志」，用户显式持久化的常驻开关，不点 Debug 也生效；
 * - `_warnByDebugCapture`：Debug 面板「开始 Debug」带来的临时开关，停止 Debug 时收回。
 *
 * 为什么不是一个布尔：两个入口曾写同一个变量，于是「停止 Debug」把该用户常驻的 warn 采集顺带关掉、
 * 采集期间改任一开发者选项又把 Debug 的临时采集关掉。按来源分治后，每个入口只允许动自己那一格。
 */
let _warnByDevOption = readWarnLogEnabled();
let _warnByDebugCapture = false;

// ═══════════════════════════════════════════════════════════════
// 公共 API
// ═══════════════════════════════════════════════════════════════

/**
 * 从日志参数中提取模块标签
 * 匹配第一个参数中的 [xxx] 格式，如 "[SQL]"、"[ORM]"、"[条件模板]"
 * 注意：第一个 arg 通常是 `[ACU]` 前缀（由 logDebug_ACU 等函数添加），
 * 模块标签在第二个 arg 中，格式为 "[模块名] 消息内容"
 */
export function extractTag(args: any[]): string {
  // args[0] 是 "[ACU]" 前缀，args[1] 开始是实际消息
  // 实际消息格式通常是 "[模块名] 消息内容" 或直接是消息内容
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (typeof arg === 'string') {
      const match = arg.match(/^\[([^\]]+)\]/);
      if (match) {
        return match[1];
      }
    }
  }
  // 如果 args[1] 不含标签，检查 args[0]（可能没有 ACU 前缀的情况）
  if (args.length > 0 && typeof args[0] === 'string') {
    const match = args[0].match(/^\[([^\]]+)\]/);
    if (match && match[1] !== 'ACU') {
      return match[1];
    }
  }
  return UNCATEGORIZED_TAG;
}

const LOG_SENSITIVE_KEYS = /^(api[_-]?key|apikey|key|token|authorization|auth|password|proxy[_-]?password|secret|bearer|accessToken|access_token)$/i;
// 复合键后缀：embeddingApiKey / rerankApiKey / proxyPassword 等以敏感词结尾但带前缀，锚定式漏网。
// 只匹配明确敏感词结尾（不含裸 key/auth，避免误伤 keyboard/authority 之类）。
const LOG_SENSITIVE_SUFFIX = /(api[_-]?key|apikey|token|authorization|password|secret|bearer)$/i;

function isSensitiveLogKey(key: string): boolean {
  return LOG_SENSITIVE_KEYS.test(key) || LOG_SENSITIVE_SUFFIX.test(key);
}

/**
 * 文本级敏感形态脱敏的唯一实现：日志写入（normalizeLogArg_ACU /
 * maskSensitiveInLogValue）、展示侧 maskSensitiveText_ACU、上游错误体展示脱敏
 * （service/ai/api-call）与填表重试反馈脱敏（service/table/update-orchestrator）
 * 共用这一份规则，不再各维护一份覆盖互有长短的清单。
 */
function maskSensitiveStringPatterns_ACU(text: string): string {
  return text
    // Authorization 头（Bearer / Basic）；proxy-authorization 等复合头名按子串同样命中
    .replace(/(Authorization\s*:\s*(?:Bearer|Basic)\s+)([^\s"',}\n]+)/gi, '$1***')
    // Bearer + sk- 形态密钥
    .replace(/(Bearer\s+)(sk-[A-Za-z0-9-_]+)/g, '$1***')
    // 裸 bearer/basic + 长令牌（JWT、base64 凭据等，无头名前缀）；
    // 16 位阈值避免误伤英文词（如 "basic authentication"）
    .replace(/\b(bearer|basic)\s+[a-z0-9._~+/=-]{16,}/gi, '$1 ***')
    // [L3b] JSON 引号键名形态："apiKey":"xxx" 等
    .replace(/("[A-Za-z0-9_-]*(?:api[_-]?key|apikey|authorization|token|password|passwd|secret|auth|bearer|accessToken|access_token|cookie)"[^\S\r\n]*:[^\S\r\n]*")((?:\\[^\r\n]|[^"\\\r\n])*)("?)/gi, '$1***$3')
    // 裸形态脱敏：apiKey=xxx / token: xxx / embeddingApiKey=xxx / cookie=xxx（日志形态），
    // 值支持带引号（api_key="SECRET"）与不带引号两种；值以 bearer/basic 开头的
    // （如 Authorization: Bearer xxx）交由上方既有规则处理，避免双重掩码。
    .replace(/\b([A-Za-z0-9_]*(?:api[_-]?key|apikey|authorization|token|password|passwd|secret|auth|bearer|accessToken|access_token|cookie))\b([^\S\r\n]*[:=][^\S\r\n]*)("(?:\\[^\r\n]|[^"\\\r\n])*"?|'(?:\\[^\r\n]|[^'\\\r\n])*'?|(?!bearer\b|basic\b)[^\s"',;}\r\n]+)/gi, '$1$2***')
    // URL 查询参数形态：Gemini 转接以 ?key= 发出密钥，上游/中转可能把请求 URL 回显进错误体。
    // 只认紧跟 ? 或 & 的参数名，避免误伤裸 key/auth 词（keyboard、authority 之类）。
    .replace(/([?&](?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|authorization|auth|token|secret|password|passwd|proxy[_-]?password|cookie|key)\s*=\s*)([^&#\s"',;}<>\\]+)/gi, '$1***')
    // 无前缀独立出现的 sk- 开头密钥串（长度阈值避免误伤普通词）
    .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, 'sk-***')
    // Gemini 密钥裸回显（AIza 前缀 + 长随机串），与裸 sk- 同阈值口径
    .replace(/\bAIza[A-Za-z0-9_-]{16,}/g, 'AIza***');
}

function maskSensitiveInLogValue(value: any, depth = 0, seen = new WeakSet()): any {
  if (typeof value === 'string') {
    return maskSensitiveStringPatterns_ACU(value);
  }
  if (depth > 6 || value === null || value === undefined) return depth > 6 ? '[Truncated]' : value;
  if (typeof value === 'object') {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
  }
  if (Array.isArray(value)) {
    if (value.length > 200) return `[Array(${value.length}) truncated]`;
    return value.map((v) => maskSensitiveInLogValue(v, depth + 1, seen));
  }
  if (typeof value === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      if (isSensitiveLogKey(k)) out[k] = '***';
      else out[k] = maskSensitiveInLogValue(v, depth + 1, seen);
    }
    return out;
  }
  return value;
}

function normalizeLogArg_ACU(arg: any, depth = 0, seen = new WeakSet<object>()): string {
  if (arg === null) return 'null';
  if (arg === undefined) return 'undefined';
  if (typeof arg === 'string') {
    // 与 maskSensitiveInLogValue / maskSensitiveText_ACU 共用同一份脱敏规则
    return maskSensitiveStringPatterns_ACU(arg);
  }
  if (typeof arg === 'number' || typeof arg === 'boolean' || typeof arg === 'bigint') return String(arg);
  if (typeof arg === 'symbol') return String(arg);
  if (typeof arg === 'function') return `[Function ${arg.name || 'anonymous'}]`;
  if (depth > 6) return '[Truncated]';
  if (seen.has(arg)) return '[Circular]';
  seen.add(arg);

  const maybeErrorName = typeof arg?.name === 'string' ? arg.name : '';
  const maybeErrorMessage = typeof arg?.message === 'string' ? arg.message : '';
  const maybeErrorStack = typeof arg?.stack === 'string' ? arg.stack : '';
  if (arg instanceof Error || maybeErrorMessage || maybeErrorStack) {
    const parts: string[] = [];
    // Error 文本同样过脱敏：网关/上游错误常把请求头（Authorization / x-api-key）或端点
    // 回显进 message，此前只有对象分支脱敏，Error 分支是明文旁路。
    const header = maskSensitiveInLogValue(`${maybeErrorName || 'Error'}${maybeErrorMessage ? `: ${maybeErrorMessage}` : ''}`);
    parts.push(header);
    if (maybeErrorStack && maybeErrorStack !== header) parts.push(maskSensitiveInLogValue(maybeErrorStack));
    if (arg?.cause !== undefined) parts.push(`cause=${normalizeLogArg_ACU(arg.cause, depth + 1, seen)}`);
    return parts.join(' | ');
  }

  try {
    const masked = maskSensitiveInLogValue(arg);
    const json = JSON.stringify(masked, null, 0);
    if (json && json !== '{}') return json;
  } catch {
    // Fall through to structural fallback below.
  }

  try {
    const constructorName = arg?.constructor?.name && arg.constructor.name !== 'Object'
      ? arg.constructor.name
      : 'Object';
    const ownProperties = Object.getOwnPropertyNames(arg || {})
      // 与上方对象分支一致：键名本身敏感时直接掩码，不能只依赖值形态判断
      // （非枚举自有属性的对象走此分支，键名如 embeddingApiKey 此前会连同值一起漏出）。
      .map((key) => `${key}=${isSensitiveLogKey(key) ? '***' : normalizeLogArg_ACU(arg[key], depth + 1, seen)}`)
      .join(', ');
    if (ownProperties) return `${constructorName}{${ownProperties}}`;
    const stringValue = String(arg);
    return stringValue === '[object Object]' ? `${constructorName}{}` : stringValue;
  } catch {
    return '[Unserializable log argument]';
  }
}

/**
 * 将日志参数序列化为可读的消息字符串
 */
export function formatArgs(args: any[]): string {
  return args.map((arg) => normalizeLogArg_ACU(arg)).join(' ');
}

/**
 * 对一段面向用户可见面的文本做敏感信息脱敏（toast、错误提示、诊断文案）。
 * 与日志写入侧同规则：日志缓冲的 Error 分支已掩码，但 toast/上游回显原文是旁路，
 * 上游把请求头回显进错误体时会绕过日志脱敏直达 UI，故展示前必须过这一层。
 * 本函数是全库文本脱敏的唯一规则源（maskSensitiveStringPatterns_ACU），
 * 上游错误体展示（api-call）与填表重试反馈（update-orchestrator）都在此基础上
 * 叠加各自的专用处理，不再各自维护平行的密钥形态清单。
 */
export function maskSensitiveText_ACU(value: unknown): string {
  return normalizeLogArg_ACU(value);
}

/**
 * 设置 debug 级别日志是否写入缓冲区
 * 关闭时 debug 日志不会进入内存缓冲区，也不会通知订阅者，大幅减少性能开销
 */
export function setDebugLogEnabled(enabled: boolean): void {
  _debugLogEnabled = enabled;
}

/**
 * 获取 debug 级别日志是否启用
 */
export function isDebugLogEnabled(): boolean {
  return _debugLogEnabled;
}

/**
 * 设置 warn 采集的「常驻来源」——开发者选项 warnLogEnabled 的唯一入口（dev-options-store）。
 * 用户显式开了这项，不点 Debug 也要采 warn；这里置 false 只收回常驻那一格，
 * 不会牵动 Debug 面板正在用的临时采集（有效值 = 常驻 ∪ 临时，见 isWarnLogEnabled）。
 */
export function setWarnLogEnabledByDevOption_ACU(enabled: boolean): void {
  _warnByDevOption = enabled === true;
}

/**
 * 设置 warn 采集的「临时来源」——Debug 面板专用：开始 Debug 置 true，停止 Debug 置回 false。
 * logWarn_ACU 的 console.warn 与 pushLog 的缓冲写入都只看两个来源的「或」，故此处不判断常驻值。
 */
export function setWarnLogEnabledByDebugCapture_ACU(enabled: boolean): void {
  _warnByDebugCapture = enabled === true;
}

/**
 * 获取 warn 级别日志是否启用（两个来源任一开启即启用）。
 */
export function isWarnLogEnabled(): boolean {
  return _warnByDevOption || _warnByDebugCapture;
}

/**
 * 推送一条日志到缓冲区
 * 由 logDebug_ACU / logWarn_ACU / logError_ACU 调用
 * 当对应日志级别禁用时，debug / warn 日志会被跳过
 */
export function pushLog(level: LogLevel, args: any[]): void {
  // 可选日志级别禁用时直接跳过，避免噪声与不必要的序列化开销
  if (level === 'debug' && !_debugLogEnabled) return;
  if (level === 'warn' && !isWarnLogEnabled()) return;

  const tag = extractTag(args);
  _knownTags.add(tag);

  const entry: LogEntry = {
    id: _nextId++,
    timestamp: Date.now(),
    level,
    tag,
    message: formatArgs(args),
  };

  // 环形缓冲区：固定容量覆盖写，O(1) 无数组拷贝
  const overwritten = _buffer[_writeIndex];
  if (overwritten) _countsByLevel[overwritten.level] = Math.max(0, (_countsByLevel[overwritten.level] || 0) - 1);
  _countsByLevel[level] = (_countsByLevel[level] || 0) + 1;
  _buffer[_writeIndex] = entry;
  _writeIndex = (_writeIndex + 1) % MAX_BUFFER_SIZE;
  if (_count < MAX_BUFFER_SIZE) _count++;

  // 通知所有订阅者
  for (const subscriber of _subscribers) {
    try {
      subscriber(entry);
    } catch {
      // 订阅者回调出错不影响日志系统
    }
  }
}

/**
 * 获取缓冲区中的所有日志（按时间顺序）
 */
export function getAllLogs(): LogEntry[] {
  if (_count === 0) return [];
  const start = _count < MAX_BUFFER_SIZE ? 0 : _writeIndex;
  const result: LogEntry[] = [];
  for (let i = 0; i < _count; i++) {
    const entry = _buffer[(start + i) % MAX_BUFFER_SIZE];
    if (entry) result.push(entry);
  }
  return result;
}

/**
 * 获取缓冲区中的日志数量
 */
export function getLogCount(): number {
  return _count;
}

/** 各级别条数（O(1) 读，增量维护）。 */
export function getLogCountsByLevel_ACU(): Record<string, number> {
  return { ..._countsByLevel };
}

/** 最近 limit 条日志（只读尾部，不整表拷贝）。 */
export function getRecentLogs_ACU(limit: number): LogEntry[] {
  const take = Math.max(0, Math.min(Math.floor(Number(limit) || 0), _count));
  if (take === 0) return [];
  const result: LogEntry[] = [];
  for (let offset = take; offset >= 1; offset -= 1) {
    const index = (_writeIndex - offset + MAX_BUFFER_SIZE * 2) % MAX_BUFFER_SIZE;
    const entry = _buffer[index];
    if (entry) result.push(entry);
  }
  return result;
}

/**
 * 清空缓冲区（调用方必须传 caller 留痕，导出自带清空记录）。
 */
export function clearLogs(caller = 'unknown'): void {
  _buffer = new Array(MAX_BUFFER_SIZE);
  _writeIndex = 0;
  _count = 0;
  for (const key of Object.keys(_countsByLevel)) delete _countsByLevel[key];
  _knownTags.clear();
  _clearHistory.push({ at: Date.now(), caller: String(caller || 'unknown').slice(0, 80) });
  if (_clearHistory.length > 20) _clearHistory.splice(0, _clearHistory.length - 20);
  for (const notify of _clearSubscribers) {
    try {
      notify();
    } catch {
      // 订阅者回调出错不影响日志系统
    }
  }
}

/** 取清空留痕（只读快照）。 */
export function getClearHistory_ACU(): Array<{ at: string; caller: string }> {
  return _clearHistory.map(item => ({ at: new Date(item.at).toISOString(), caller: item.caller }));
}

/**
 * 获取所有已知的模块标签（供 UI 过滤器使用）
 */
export function getKnownTags(): string[] {
  return [..._knownTags].sort();
}

/**
 * 订阅新日志事件
 * 返回取消订阅的函数
 */
export function subscribe(callback: LogSubscriber): () => void {
  _subscribers.add(callback);
  return () => {
    _subscribers.delete(callback);
  };
}

/**
 * 订阅「缓冲区被清空」事件。返回取消订阅的函数。
 */
export function subscribeToClear(callback: () => void): () => void {
  _clearSubscribers.add(callback);
  return () => {
    _clearSubscribers.delete(callback);
  };
}

/**
 * 取消订阅
 */
export function unsubscribe(callback: LogSubscriber): void {
  _subscribers.delete(callback);
}

/**
 * 获取当前订阅者数量（调试用）
 */
export function getSubscriberCount(): number {
  return _subscribers.size;
}

/**
 * 重置整个日志系统（仅供测试使用）
 */
export function _resetForTesting(): void {
  _buffer = new Array(MAX_BUFFER_SIZE);
  _writeIndex = 0;
  _count = 0;
  _nextId = 1;
  _subscribers.clear();
  _knownTags.clear();
  for (const key of Object.keys(_countsByLevel)) delete _countsByLevel[key];
  _clearHistory.length = 0;
  _clearSubscribers.clear();
  _debugLogEnabled = false;
  _warnByDevOption = false;
  _warnByDebugCapture = false;
}
