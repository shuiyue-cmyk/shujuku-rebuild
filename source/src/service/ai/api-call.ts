// service/ai/api-call.ts — AI 调用编排（剧情推进用）
// 从 04_shared_helpers.js 迁入

import { parse as parseYaml_ACU } from 'yaml';
import { handleApiResponse_ACU, extractAiUsageMetadata_ACU, type AiUsageMetadata_ACU } from './prompt-builder';
export type { AiUsageMetadata_ACU };
import * as stateManager_ACU from '../runtime/state-manager';
import { settings_ACU } from '../runtime/state-manager';
import { assertSafeHttpEndpoint_ACU, logDebug_ACU, logWarn_ACU } from '../../shared/utils';
import { resolveApiConfigByPreset_ACU, resolvePresetConcurrencyKey_ACU, normalizePromptPostProcessing_ACU, normalizeApiSendChannel_ACU, resolveUniqueSessionHeaderName_ACU } from '../settings/api-preset-service';
import { sha256TextSync_ACU } from '../../shared/sha256-sync';
import { getCurrentCharacterCardKey_ACU } from '../../data/gateways/host-state-gateway';
import { acquirePresetRateLimitSlot_ACU } from './preset-rate-limiter';
import { withPresetConcurrencyLimit_ACU } from './preset-concurrency-limiter';
import { isDebugLogEnabled } from '../../shared/log-buffer';
import { getProviderResponseError_ACU, ProviderResponseError_ACU, sanitizeUpstreamErrorBodyForDisplay_ACU } from './provider-response-error';
import {
  finishApiCallLog_ACU,
  getApiCallLogId_ACU,
  getBodyApiCallLogId_ACU,
  registerApiCallBodyMeta_ACU,
} from '../../shared/api-call-log';
import { markDirectSendBody_ACU, sendChatCompletionBody_ACU, usesAnthropicApiKey_ACU, usesGoogleGeminiApiKey_ACU } from './direct-send';
import { withExtraPrompts_ACU } from './scope-guard-prompt';

/**
 * OpenCode Go 会话头（x-opencode-session）：Go 官方要求所有请求携带该头做提示缓存优化，
 * 缺失的请求会被拒（2026-09-03 官方公告，09/06 起生效）。仅当目标端点是 Go 专属路径
 * （opencode.ai 主机 + /zen/go/ 或 /inference/go/ 路径前缀，见官方 Endpoints 表；2026-10 起官方表
 * 改列 /inference/go/，Gemini 4 Argon 只在这条路径上）时附加，其他端点
 * （含 Zen 余额直连等非 Go 路径、其他服务商）一律不受影响；用户已在附加请求头里
 * 显式写了该头则尊重用户值。
 * 会话 id 按「端点 + 调用方命名空间 + 模型」稳定（进程内备忘，同端点同命名空间同会话
 * 以利缓存命中；不同功能用不同命名空间，避免提示词前缀互相顶掉缓存）。
 * 命名空间缺省/非法时回退空命名空间（与历史行为一致的全库共享桶）。
 * 格式为 UUID。
 */
const OPENCODE_SESSION_IDS_ACU = new Map<string, string>();

export function isOpencodeGoEndpoint_ACU(url: unknown): boolean {
    try {
        const parsed = new URL(String(url || ''));
        const host = parsed.hostname.toLowerCase();
        if (host !== 'opencode.ai' && !host.endsWith('.opencode.ai')) return false;
        return /\/(?:zen|inference)\/go(\/|$)/.test(parsed.pathname);
    } catch {
        return false;
    }
}

function newOpencodeSessionId_ACU(): string {
    try {
        const randomUUID = (globalThis as any)?.crypto?.randomUUID;
        if (typeof randomUUID === 'function') return randomUUID.call((globalThis as any).crypto);
    } catch { /* 回退 Math.random 拼装 */ }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = Math.floor(Math.random() * 16);
        return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
}

export function normalizeOpencodeSessionNamespace_ACU(value: unknown): string {
    const raw = String(value || '').trim().toLowerCase();
    return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(raw) ? raw : '';
}

export function normalizeOpencodeSessionModel_ACU(value: unknown): string {
    const raw = String(value || '').trim().toLowerCase().replace(/^models\//, '');
    return raw.length <= 128 ? raw : '';
}

export function withOpencodeSessionHeader_ACU(headersText: string, url: unknown, namespace?: unknown, model?: unknown): string {
    const base = String(headersText || '');
    if (!isOpencodeGoEndpoint_ACU(url)) return base;
    // fix2 检测一致性：加 i（容忍 X-Opencode-Session 等大小写写法）并容忍行首空白（按行
    // trim 等价），避免用户显式提供了该头却因写法差异被误判缺失、再补出第二条会话头。
    if (/^[ \t]*x-opencode-session\s*:/im.test(base)) return base;
    const namespacePart = normalizeOpencodeSessionNamespace_ACU(namespace);
    const modelPart = normalizeOpencodeSessionModel_ACU(model);
    const key = `${String(url).trim().replace(/\/+$/, '').toLowerCase()}\n${namespacePart}\n${modelPart}`;
    const sessionId = OPENCODE_SESSION_IDS_ACU.get(key) ?? newOpencodeSessionId_ACU();
    OPENCODE_SESSION_IDS_ACU.delete(key);
    OPENCODE_SESSION_IDS_ACU.set(key, sessionId);
    if (OPENCODE_SESSION_IDS_ACU.size > 64) {
        const oldest = OPENCODE_SESSION_IDS_ACU.keys().next().value;
        if (oldest !== undefined) OPENCODE_SESSION_IDS_ACU.delete(oldest);
    }
    const line = `x-opencode-session: ${sessionId}`;
    return base ? `${base}\n${line}` : line;
}

function escapeRegExp_ACU(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatDeterministicUuid_ACU(seed: string): string {
    const digest = sha256TextSync_ACU(seed);
    const bytes = new Uint8Array(16);
    bytes.set(digest.subarray(0, 16));
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function resolveUniqueSessionFeatureKey_ACU(sessionNamespace?: unknown, callSource?: unknown): string {
    const raw = String(sessionNamespace ?? '').trim().toLowerCase();
    if (raw.startsWith('cont-')) return 'continuation';
    if (raw) return raw;
    if (String(callSource ?? '').trim() === '连接测试') return 'connection-test';
    return 'default';
}

function resolveUniqueSessionCharacterScope_ACU(explicitCardKey?: unknown): string {
    const explicit = String(explicitCardKey ?? '').trim();
    if (explicit) return explicit;
    try {
        const cardKey = String(getCurrentCharacterCardKey_ACU() || '').trim();
        if (cardKey) return cardKey;
    } catch { /* 宿主不可用时回退聊天或全局作用域 */ }
    try {
        const chatId = String((stateManager_ACU as any)?.currentChatFileIdentifier_ACU || '').trim();
        if (chatId) return `chat:${chatId}`;
    } catch { /* 单测 mock 未导出 currentChatFileIdentifier_ACU 时忽略 */ }
    return 'global';
}

export function buildUniqueSessionId_ACU(options?: {
    characterCardKey?: string;
    sessionNamespace?: unknown;
    sessionSubScope?: unknown;
    callSource?: unknown;
}): string {
    const cardScope = resolveUniqueSessionCharacterScope_ACU(options?.characterCardKey);
    const featureKey = resolveUniqueSessionFeatureKey_ACU(options?.sessionNamespace, options?.callSource);
    const subScope = String(options?.sessionSubScope ?? '').trim().toLowerCase();
    return formatDeterministicUuid_ACU(`unbirthdb-session:v1\0${cardScope}\0${featureKey}\0${subScope}`);
}

export function withUniqueSessionHeader_ACU(
    headersText: string,
    apiConfig: { uniqueSessionHeaderEnabled?: unknown; uniqueSessionHeaderName?: unknown } | null | undefined,
    options?: {
        characterCardKey?: string;
        sessionNamespace?: unknown;
        sessionSubScope?: unknown;
        callSource?: unknown;
    },
): string {
    const base = String(headersText || '');
    if (apiConfig?.uniqueSessionHeaderEnabled !== true) return base;
    const headerName = resolveUniqueSessionHeaderName_ACU(apiConfig?.uniqueSessionHeaderName);
    const existingPattern = new RegExp(`^[ \\t]*${escapeRegExp_ACU(headerName)}\\s*:`, 'im');
    if (existingPattern.test(base)) return base;
    const sessionId = buildUniqueSessionId_ACU(options);
    const line = `${headerName}: ${sessionId}`;
    return base ? `${base}\n${line}` : line;
}

type CustomIncludeBodyRootType_ACU = 'empty' | 'mapping' | 'sequence' | 'scalar' | 'invalid';

export interface CustomIncludeBodyDiagnostic_ACU {
  reason: 'none' | 'parse_error' | 'unsupported_root' | 'stream_options_replaced';
  rootType: CustomIncludeBodyRootType_ACU;
}

/**
 * 宿主 chat-completions 桥返回非 2xx 时的错误类型。
 * 保留 status 的目的不是美化日志，而是让上层重试归属方能区分「瞬时失败」与「必然失败的请求」：
 * 401/403/404 这类配置错误重试只是白烧配额，408/429/5xx 才值得再来一次。
 */
export class AgentApiHttpError_ACU extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'AgentApiHttpError_ACU';
    this.status = status;
  }
}

/** 连接层瞬时故障的错误码（Node / undici / 宿主转发会带出）。 */
const RETRYABLE_NETWORK_CODES_ACU = /^(?:ECONNREFUSED|ECONNRESET|ECONNABORTED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|ENETDOWN|UND_ERR_[A-Z_]+)$/;
/**
 * 报错文本里的瞬时网络失败特征；浏览器 fetch 失败只给 TypeError + 这类文本。
 * 含 WebKit / iOS 的说法（Load failed、The network connection was lost 等）与 TT 原生层转发的说法（error sending request 等）。
 */
const RETRYABLE_NETWORK_TEXT_ACU = /failed to fetch|fetch failed|load failed|networkerror|network ?error|net::err_|\btimeout\b|timed out|connection reset|socket hang up|other side closed|\bterminated\b|econnrefused|econnreset|econnaborted|enotfound|eai_again|etimedout|epipe|ehostunreach|enetunreach|network connection was lost|internet connection appears to be offline|could not connect to the server|hostname could not be found|error sending request|connection closed before|connection refused|dns error|tcp connect error/i;

function readErrorCode_ACU(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const code = (value as { code?: unknown }).code;
  return typeof code === 'string' ? code.toUpperCase() : '';
}

/**
 * 只有瞬时的传输层失败值得重试；响应内容校验失败（JSON 不合法等）由调用方自己决定，不在这里放行。
 * AbortError 一律判 false：那是用户按了停止，重试等于把刚掐断的请求再发一遍。
 * TypeError 只在带网络失败特征时才算瞬时故障（跟上游 0d9cc1a5）——`x is not a function` 这类程序错误重试也不会好。
 */
export function isRetryableAiRequestError_ACU(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { name?: unknown; message?: unknown; status?: unknown; cause?: unknown };
  const name = String(candidate.name || '');
  const status = Number(candidate.status);
  if (name === 'AbortError' || error instanceof ProviderResponseError_ACU) return false;
  if (Number.isFinite(status)) return status === 408 || status === 429 || (status >= 500 && status <= 599);
  if (name === 'TimeoutError') return true;
  if (RETRYABLE_NETWORK_CODES_ACU.test(readErrorCode_ACU(error)) || RETRYABLE_NETWORK_CODES_ACU.test(readErrorCode_ACU(candidate.cause))) return true;
  const cause = candidate.cause && typeof candidate.cause === 'object' ? String((candidate.cause as { message?: unknown }).message || '') : '';
  return RETRYABLE_NETWORK_TEXT_ACU.test(`${String(candidate.message || '')} ${cause}`);
}

function isRecord_ACU(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function copyRecordWithoutPrototype_ACU(value: Record<string, unknown>): Record<string, unknown> {
  const copy = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(value)) copy[key] = value[key];
  return copy;
}

/**
 * 组合 SillyTavern 的 custom_include_body。JSON 是合法 YAML；输出 JSON 可避免把对象字段
 * 再拼成不合法的混合 YAML，同时与宿主 yaml.parse 后的浅合并语义保持一致。
 */
/** custom_include_body 组装 memo：YAML 解析是组装主开销，同输入复用。键即内容，无 stale；上限 32 FIFO。 */
const COMPOSE_INCLUDE_BODY_CACHE_CAP_ACU = 32;
const composeIncludeBodyCache_ACU = new Map<string, { value: string; diagnostic: CustomIncludeBodyDiagnostic_ACU }>();

function fingerprintIncludeBodyInputs_ACU(userBodyParams: string, pluginFields: Record<string, unknown>): string | null {
  try {
    return `${String(userBodyParams || '')}\n${JSON.stringify(pluginFields ?? {})}`;
  } catch {
    return null;
  }
}

export function composeCustomIncludeBody_ACU(
  userBodyParams: string,
  pluginFields: Record<string, unknown>,
): { value: string; diagnostic: CustomIncludeBodyDiagnostic_ACU } {
  const key = fingerprintIncludeBodyInputs_ACU(userBodyParams, pluginFields);
  const hit = key === null ? undefined : composeIncludeBodyCache_ACU.get(key);
  if (hit) return { value: hit.value, diagnostic: { ...hit.diagnostic } };
  const result = composeCustomIncludeBodyUncached_ACU(userBodyParams, pluginFields);
  if (key !== null) {
    composeIncludeBodyCache_ACU.set(key, result);
    if (composeIncludeBodyCache_ACU.size > COMPOSE_INCLUDE_BODY_CACHE_CAP_ACU) {
      const oldest = composeIncludeBodyCache_ACU.keys().next();
      if (!oldest.done) composeIncludeBodyCache_ACU.delete(oldest.value);
    }
  }
  return { value: result.value, diagnostic: { ...result.diagnostic } };
}

/** 仅供测试：清空 include_body 组装 memo。 */
export function __clearComposeIncludeBodyCacheForTests_ACU(): void {
  composeIncludeBodyCache_ACU.clear();
}

function composeCustomIncludeBodyUncached_ACU(
  userBodyParams: string,
  pluginFields: Record<string, unknown>,
): { value: string; diagnostic: CustomIncludeBodyDiagnostic_ACU } {
  const pluginKeys = Object.keys(pluginFields);
  if (pluginKeys.length === 0) {
    return { value: userBodyParams, diagnostic: { reason: 'none', rootType: userBodyParams.trim() ? 'scalar' : 'empty' } };
  }

  const trimmed = userBodyParams.trim();
  if (!trimmed) {
    return {
      value: JSON.stringify(copyRecordWithoutPrototype_ACU(pluginFields)),
      diagnostic: { reason: 'none', rootType: 'empty' },
    };
  }

  let parsed: unknown;
  try {
    parsed = parseYaml_ACU(userBodyParams);
  } catch {
    return { value: userBodyParams, diagnostic: { reason: 'parse_error', rootType: 'invalid' } };
  }

  const merged = Object.create(null) as Record<string, unknown>;
  let rootType: CustomIncludeBodyRootType_ACU;
  if (Array.isArray(parsed)) {
    rootType = 'sequence';
    for (const item of parsed) {
      if (!isRecord_ACU(item)) continue;
      for (const key of Object.keys(item)) merged[key] = item[key];
    }
  } else if (isRecord_ACU(parsed)) {
    rootType = 'mapping';
    for (const key of Object.keys(parsed)) merged[key] = parsed[key];
  } else {
    return { value: userBodyParams, diagnostic: { reason: 'unsupported_root', rootType: 'scalar' } };
  }

  let diagnostic: CustomIncludeBodyDiagnostic_ACU = { reason: 'none', rootType };
  for (const key of pluginKeys) {
    if (key === 'stream_options' && isRecord_ACU(pluginFields[key])) {
      const current = merged[key];
      if (current !== undefined && !isRecord_ACU(current)) {
        diagnostic = { reason: 'stream_options_replaced', rootType };
      }
      merged[key] = {
        ...(isRecord_ACU(current) ? copyRecordWithoutPrototype_ACU(current) : {}),
        ...copyRecordWithoutPrototype_ACU(pluginFields[key]),
      };
      continue;
    }
    if (key !== 'thinking' || !Object.prototype.hasOwnProperty.call(merged, key)) merged[key] = pluginFields[key];
  }
  return { value: JSON.stringify(merged), diagnostic };
}

function normalizeExcludeBodyParamsForSillyTavern_ACU(raw: any): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('- ') || trimmed.startsWith('[') || trimmed.startsWith('{')) return trimmed;
  const keys = trimmed.split(/[,\n]/).map((s: string) => s.trim()).filter(Boolean);
  return keys.map((key: string) => `- ${key}`).join('\n');
}

function sanitizeExcludeBodyForPresetFields_ACU(rawExclude: string, effectiveApiConfig: any): string {
  if (!rawExclude || typeof rawExclude !== 'string' || !rawExclude.trim()) return normalizeExcludeBodyParamsForSillyTavern_ACU(rawExclude);
  const rawKeys = rawExclude.split(/[,\n]/).map((s: string) => s.trim()).filter(Boolean);
  // 连带项修复（A2）：custom_exclude_body 是用户显式指令，优先于预设/全局的字段配置——
  // 不再自动剔除冲突排除键（旧行为把用户的 stream/reasoning_effort/temperature 等排除静默删掉，
  // 用户无从在 UI 恢复）。冲突仅告警提示，不改写用户的排除清单。
  const conflicts = rawKeys.filter((key: string) => {
    const lower = key.toLowerCase();
    if (lower === 'reasoning_effort' && (effectiveApiConfig?.reasoningEffort || settings_ACU?.reasoningEffort)) return true;
    if ((lower === 'temperature' || lower === 'temp') && effectiveApiConfig?.temperature !== undefined) return true;
    if (lower === 'max_tokens' && (effectiveApiConfig?.max_tokens !== undefined || effectiveApiConfig?.maxTokens !== undefined)) return true;
    if (lower === 'top_p' && (effectiveApiConfig?.top_p !== undefined || effectiveApiConfig?.topP !== undefined)) return true;
    if (lower === 'stream' && effectiveApiConfig?.streamingEnabled !== undefined) return true;
    return false;
  });
  if (conflicts.length) {
    logWarn_ACU(`[API] custom_exclude_body 与显式配置冲突，按排除优先（对应字段不会出现在请求体中）: ${conflicts.join(', ')}。如需该字段生效，请从排除参数里移除它。`);
  }
  return normalizeExcludeBodyParamsForSillyTavern_ACU(rawKeys.join(', '));
}

/**
 * fix1 调试快照头脱敏（__ACU_DEBUG_LAST_API_BODY__）：头名保留、值打码为 ***。
 * 覆盖 Authorization: Bearer / Basic 形态、x-api-key / api-key、自动补的 x-opencode-session。
 */
function redactSensitiveApiHeadersForDebug_ACU(headersText: unknown): string {
  return String(headersText ?? '')
    .replace(/(Authorization\s*:\s*Bearer\s+)([^\s"',}\n]+)/gi, '$1***')
    .replace(/(Authorization\s*:\s*Basic\s+)([^\s"',}\n]+)/gi, '$1***')
    .replace(/^([^\S\r\n]*(?:(?:x-(?:goog-)?)?api-key|cookie|set-cookie)[^\S\r\n]*:[^\S\r\n]*).*$/gim, '$1***')
    .replace(/(x-opencode-session\s*:\s*)([^\s"',}\n]+)/gi, '$1***');
}

/**
 * fix1 custom_include_body key 名黑名单（api[_-]?key / token / secret → ***）：
 * JSON 可解析时按结构递归打码；非 JSON 原文走 "key":"value" 形态正则兜底，
 * 无法安全定位时保持原样（仅影响调试快照，不影响真实请求）。
 */
function redactSensitiveIncludeBodyForDebug_ACU(includeBody: unknown): string {
  const raw = typeof includeBody === 'string' ? includeBody : String(includeBody ?? '');
  if (!raw) return raw;
  const sensitiveKey = /(api[_-]?key|token|secret)/i;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const walk = (value: any, depth: number): any => {
        if (depth > 32) return value;
        if (Array.isArray(value)) return value.map((item) => walk(item, depth + 1));
        if (value && typeof value === 'object') {
          const out: Record<string, any> = {};
          for (const key of Object.keys(value)) {
            out[key] = sensitiveKey.test(key) ? '***' : walk(value[key], depth + 1);
          }
          return out;
        }
        return value;
      };
      return JSON.stringify(walk(parsed, 0));
    }
  } catch { /* 非 JSON 原文：走下方正则兜底 */ }
  return raw.replace(/("(?:[^"\\]|\\.)*"\s*:\s*)"(?:[^"\\]|\\.)*"/g, (match, keyPortion: string) => (sensitiveKey.test(keyPortion) ? keyPortion + '"***"' : match));
}

/**
 * JSON 格式化输出的 response_format 参数（与 MVU 格式化输出同参：custom_include_body 里加 response_format json_object）。
 * 仅在需要明确返回 JSON 的调用点传入 needsJsonFormat，且预设开关 jsonFormatOutput 开启时生效；
 * 不支持该参数的后端可经 excludeBodyParams 填 response_format 剔除。开关关闭时行为与现状逐字一致。
 */
export const JSON_OBJECT_RESPONSE_FORMAT_ACU = Object.freeze({ type: 'json_object' });

/**
 * 构建 Chat Completions 自定义 API 请求体（支持 bodyParams / excludeBodyParams / requestHeaders）
 */
/** 原生工具定义形态校验：非空数组 + 每项带 function.name 非空串，否则调用方省略 tools 键。 */
function isValidNativeTools_ACU(tools: unknown): tools is unknown[] {
    if (!Array.isArray(tools) || tools.length === 0) return false;
    return tools.every(item => !!item && typeof item === 'object' && !Array.isArray(item)
      && typeof (item as Record<string, any>).function === 'object'
      && !!(item as Record<string, any>).function
      && typeof (item as Record<string, any>).function.name === 'string'
      && ((item as Record<string, any>).function.name as string).length > 0);
}

/**
 * 请求模型名里的 Gemini 版本，与 TT 同口径：取第一个 `gemini-<数字>` 之后的 `主[.次]-名称`，
 * 中转前缀别名（如 relay/gemini-4-argon、gemini-4-argon-contributor）同样识别。
 */
function parseGeminiModel_ACU(model: unknown): { version: [number, number]; name: string } | null {
  const text = String(model || '').trim().toLowerCase();
  const match = text.match(/gemini-(\d+)(?:\.(\d+))?-([^/\s]+)/);
  if (!match) return null;
  return { version: [Number(match[1]), Number(match[2] || 0)], name: match[3] };
}

function isGeminiFamily_ACU(gemini: { name: string }, family: string): boolean {
  return gemini.name === family || gemini.name.startsWith(`${family}-`);
}

/**
 * Gemini 3.6+、3.5 Flash-Lite 及之后的模型拒收以模型消息结尾的请求（实测 Gemini 4 Argon 回
 * 400「Requests ending with a model turn are not supported」）。TT 只在它自带的 Google 通道里
 * 把结尾预填改成 user，「自定义」通道（本库唯一通道）main/dev 都不改，所以在这里改。
 */
function geminiRejectsTrailingModelTurn_ACU(gemini: { version: [number, number]; name: string }): boolean {
  const [major, minor] = gemini.version;
  return major > 3 || (major === 3 && minor >= 6) || (major === 3 && minor === 5 && isGeminiFamily_ACU(gemini, 'flash-lite'));
}

/**
 * Gemini 协议下的思考强度：Argon 只收 low/medium/high（实测 minimal、xhigh、max 均 400），
 * TT main 认不出 Argon 会原样透传，按 TT dev 的同一映射先收敛；ultra 不是 Gemini 档位，
 * TT 对已识别的 Gemini 模型直接报错，按 max 发。
 */
function adaptGeminiReasoningEffort_ACU(effort: string, gemini: { version: [number, number]; name: string } | null): string {
  if (gemini && gemini.version[0] === 4 && isGeminiFamily_ACU(gemini, 'argon')) {
    if (effort === 'minimal') return 'low';
    if (effort === 'xhigh' || effort === 'max' || effort === 'ultra') return 'high';
    return effort;
  }
  return effort === 'ultra' ? 'max' : effort;
}

/**
 * 思考强度按接口协议落到上游真正认的字段：effort 为 undefined 时请求体省略 reasoning_effort，
 * thinking 经 custom_include_body 补进上游请求体。
 * - Claude 协议：TT（main/dev）只把 reasoning_effort 转成 output_config.effort，该字段只认
 *   low/medium/high/xhigh/max；关闭思考时 effort:false 各家都拒（实测 Claude、MiniMax、Qwen 均 400），
 *   改发 thinking: disabled。OpenCode Go 上的非 Claude 模型（MiniMax M3）不带 thinking 就完全不思考、
 *   effort 被忽略，补 thinking: adaptive 后按 effort 思考（Qwen、MiniMax M2.7 同样接受）。
 * - 关闭思考的布尔 false：OpenAI Responses 规范只认 'none'；Go 的兼容接口多数模型同样只认 'none'
 *   （实测 Kimi、MiMo、Hy 收 false 回 400）。其他 OpenAI 兼容端点保持 false 不变。
 */
function resolveReasoningControl_ACU(
  raw: string,
  format: string,
  model: unknown,
  url: unknown,
  gemini: { version: [number, number]; name: string } | null,
): { effort?: string | false; thinking?: Record<string, string> } {
  if (raw === 'auto') return {};
  if (raw === 'false') {
    if (format === 'claude_messages') return { thinking: { type: 'disabled' } };
    if (format === 'openai_responses' || (format === 'openai_compat' && isOpencodeGoEndpoint_ACU(url))) return { effort: 'none' };
    return { effort: false };
  }
  const effort = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(raw) ? raw : 'medium';
  if (format === 'gemini_generate_content' || format === 'gemini_interactions') return { effort: adaptGeminiReasoningEffort_ACU(effort, gemini) };
  if (format === 'claude_messages') {
    const claudeEffort = effort === 'minimal' ? 'low' : effort === 'ultra' ? 'max' : effort;
    const needsThinking = isOpencodeGoEndpoint_ACU(url) && !/claude/i.test(String(model || ''));
    return { effort: claudeEffort, ...(needsThinking ? { thinking: { type: 'adaptive' } } : {}) };
  }
  return { effort };
}

export function buildCustomApiRequestBody_ACU(
  messages: any[],
  effectiveApiConfig: any,
  overrides?: { maxTokens?: number; temperature?: number; topP?: number; stripModelPrefix?: boolean; nonPrefillSupport?: boolean; promptCacheKey?: string; includeStreamUsage?: boolean; responseFormat?: Record<string, any>; sessionNamespace?: string; sessionSubScope?: string; tools?: unknown; toolChoice?: unknown; callSource?: string; presetName?: string }
): Record<string, any> {
  const opts = overrides || {};
  if (effectiveApiConfig?.url) {
    assertSafeHttpEndpoint_ACU(String(effectiveApiConfig.url));
  }
  const model = opts.stripModelPrefix !== false
    ? (effectiveApiConfig.model || '').replace(/^models\//, '')
    : (effectiveApiConfig.model || '');
  const maxTokens = opts.maxTokens ?? effectiveApiConfig.max_tokens ?? effectiveApiConfig.maxTokens ?? 20000;
  const temperature = opts.temperature ?? effectiveApiConfig.temperature ?? 1.0;
  const sendChannel_ACU = normalizeApiSendChannel_ACU(effectiveApiConfig.sendChannel);
  const directClaude = sendChannel_ACU === 'direct' && effectiveApiConfig.customApiFormat === 'claude_messages';
  const topP = opts.topP ?? effectiveApiConfig.top_p ?? effectiveApiConfig.topP ?? (directClaude ? undefined : 0.95);

  // 基础 Authorization 头（apiKey 剥离换行，防请求头注入）
  const apiKey = String(effectiveApiConfig.apiKey || '').replace(/[\r\n\0]+/g, '').trim();
  const needsBearer = sendChannel_ACU !== 'direct'
    || (!usesGoogleGeminiApiKey_ACU(effectiveApiConfig.url, effectiveApiConfig.customApiFormat)
      && !(directClaude && usesAnthropicApiKey_ACU(effectiveApiConfig.url)));
  let headers = apiKey && needsBearer ? `Authorization: Bearer ${apiKey}` : '';
  // 追加 requestHeaders（逐行清洗换行）
  if (effectiveApiConfig.requestHeaders) {
    const extra = String(effectiveApiConfig.requestHeaders).trim().replace(/[\r\n]+/g, '\n');
    if (extra) {
      headers = headers ? `${headers}\n${extra}` : extra;
    }
  }
  // 预设级独特会话请求头（按角色卡 + 功能 + 阶段/任务/分组生成稳定 UUID；尊重用户手写同名头）
  headers = withUniqueSessionHeader_ACU(headers, effectiveApiConfig, {
    sessionNamespace: opts.sessionNamespace,
    sessionSubScope: opts.sessionSubScope,
    callSource: opts.callSource,
  });
  // OpenCode Go 端点自动补 x-opencode-session 会话头（缺失会被 Go 拒单，见本文件头注释）
  headers = withOpencodeSessionHeader_ACU(headers, effectiveApiConfig.url, opts.sessionNamespace, effectiveApiConfig.model);

  // 非预填充支持：开启后把 messages 中的 assistant 消息改写为 user，
  // 内容首行加「助手：」前缀（换行接原内容），用于不支持 assistant 预填充的接口。
  // 优先取调用点传入的预设级值；未传入时读全局设置。
  const applyNonPrefill = opts.nonPrefillSupport !== undefined
    ? opts.nonPrefillSupport === true
    : settings_ACU.nonPrefillSupport === true;

  // 插件字段与用户 bodyParams 先按 SillyTavern 的 YAML 解析规则结构化组合，再作为
  // custom_include_body 交给宿主合并。无法安全解析时保留用户原文并跳过插件字段。
  const requestWantsStream = effectiveApiConfig.streamingEnabled !== undefined
    ? effectiveApiConfig.streamingEnabled === true
    : settings_ACU.streamingEnabled === true;
  const userBodyParams = String(effectiveApiConfig.bodyParams || '');
  const pluginFields = Object.create(null) as Record<string, unknown>;
  // 注入上游请求体的 prompt_cache_key（OpenAI 兼容缓存路由）。仅允许 [A-Za-z0-9_-]，防止破坏注入通道。
  if (opts.promptCacheKey && /^[A-Za-z0-9_-]+$/.test(opts.promptCacheKey)) {
    pluginFields.prompt_cache_key = opts.promptCacheKey;
  }
  // 流式请求时注入 stream_options.include_usage，让流末尾下发 usage 统计 chunk。非流式请求忽略。
  if (opts.includeStreamUsage && requestWantsStream) {
    pluginFields.stream_options = { include_usage: true };
  }
  // 注入上游请求体的 response_format（调用方按需传入，如 json_schema 约束）。
  // JSON 是 YAML 的子集，结构化组合后走 custom_include_body 合并进上游请求体；
  // 后端不支持时用户可通过 excludeBodyParams 填 response_format 剔除。
  if (opts.responseFormat && typeof opts.responseFormat === 'object') {
    pluginFields.response_format = opts.responseFormat;
  }
  const customApiFormat_ACU = (['openai_compat', 'openai_responses', 'claude_messages', 'gemini_interactions', 'gemini_generate_content'] as const).includes(effectiveApiConfig.customApiFormat as any)
    ? effectiveApiConfig.customApiFormat
    : 'openai_compat';
  const geminiModel_ACU = customApiFormat_ACU === 'gemini_generate_content' || customApiFormat_ACU === 'gemini_interactions' ? parseGeminiModel_ACU(model) : null;
  // 思考强度（预设级优先）：'auto' 省略；非法值回退 medium；各协议的落地字段见 resolveReasoningControl_ACU
  const reasoningControl_ACU = resolveReasoningControl_ACU(
    String(effectiveApiConfig.reasoningEffort || settings_ACU.reasoningEffort || 'medium').trim().toLowerCase(),
    customApiFormat_ACU, model, effectiveApiConfig.url, geminiModel_ACU,
  );
  if (reasoningControl_ACU.thinking) {
    pluginFields.thinking = reasoningControl_ACU.thinking;
  }
  const composedIncludeBody = composeCustomIncludeBody_ACU(userBodyParams, pluginFields);
  if (composedIncludeBody.diagnostic.reason === 'parse_error' || composedIncludeBody.diagnostic.reason === 'unsupported_root') {
    logWarn_ACU('[buildCustomApiRequestBody] 跳过插件请求体字段', composedIncludeBody.diagnostic);
  } else if (composedIncludeBody.diagnostic.reason === 'stream_options_replaced') {
    logWarn_ACU('[buildCustomApiRequestBody] 用户 stream_options 不是对象，已由插件对象替换', composedIncludeBody.diagnostic);
  }

  // 提示词后处理（预设级可配）：缺省 strict 与历史写死行为一致；显式「未选择」（''）
  // 时请求体省略该键，后端原样透传消息，保留提示词组中部 system 段的角色。
  const promptPostProcessing_ACU = normalizePromptPostProcessing_ACU(effectiveApiConfig.promptPostProcessing);

  // 附加提示词（预设级，默认全关）：全库 AI 请求的统一出口，按该预设下每个提示词各自勾选的功能在开头 system 段之后附加。
  const effectiveMessages_ACU = Array.isArray(messages) ? withExtraPrompts_ACU([...messages], effectiveApiConfig?.extraPrompts, opts.sessionNamespace) : messages;

  const body: Record<string, any> = {
    // 统一将 messages 的 role 归一为小写（system / user / assistant）。
    //
    // 背景：改表助手等伪 role 提示词组（buildPseudoRoleTemplateAssistantPromptSegments_ACU）
    // 产出的 role 为大写 SYSTEM / USER，而自定义 chat-completions 后端（本函数构建的 body）
    // 只接受小写 role。此前 messages 被原样透传，导致后端报
    // `unknown variant SYSTEM`，改表助手 AI 调用失败。
    //
    // 本项目既有约定（content-optimization.ts 等）
    // 均在发送前对 role 做 toLowerCase；此处是自定义 chat-completions 的统一出口，
    // 对已是小写的输入（merge / plot / 存量路径）为无操作，不破坏既有行为。
    // tavern / 主 API（generateRaw）路径不经过本函数，不受影响。
    //
    // 边界契约：仅当 role 是字符串时才归一为小写；缺失 role、非字符串 role、
    // 数组/原始值等异常消息一律原样保留，交由后端校验，绝不把缺失 role 静默
    // 改造成 "undefined" / "null"。
    messages: Array.isArray(effectiveMessages_ACU)
        ? effectiveMessages_ACU.map((m) => {
              if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.role !== 'string') return m;
              let role = m.role.toLowerCase();
              let content = m.content;
              if (applyNonPrefill && role === 'assistant' && !m.tool_calls) {
                role = 'user';
                content = `助手：\n${typeof content === 'string' ? content : String(content ?? '')}`;
              }
              return { ...m, role, ...(content !== undefined ? { content } : {}) };
          }).map((m, index, all) => (
              // 只改结尾的纯文本预填；工具调用等带结构的消息保留原角色（与 TT 同口径）
              geminiModel_ACU && geminiRejectsTrailingModelTurn_ACU(geminiModel_ACU)
                && index === all.length - 1 && m?.role === 'assistant' && typeof m.content === 'string' && !m.tool_calls
                ? { ...m, role: 'user' }
                : m
          ))
        : effectiveMessages_ACU,
    model,
    max_tokens: maxTokens,
    temperature,
    ...(topP !== undefined ? { top_p: topP } : {}),
    // 流式输出（预设级优先）：effectiveApiConfig.streamingEnabled 未定义时回退全局 settings_ACU.streamingEnabled
    stream: effectiveApiConfig.streamingEnabled !== undefined
      ? effectiveApiConfig.streamingEnabled === true
      : settings_ACU.streamingEnabled === true,
    chat_completion_source: 'custom',
    // 后台请求：TT 对非后台请求会把上游错误（鉴权失败、协议不符等）包成 200 的「助手回复」，
    // 插件会把「[API Error] …」当成模型输出去解析；标为 quiet 后宿主改回 502 + 错误原因，
    // 走调用方既有的失败与重试路径。也不再触发宿主的「生成完成」通知。只给宿主看，不转发上游。
    type: 'quiet',
    // 接口协议（预设级）：对齐 TT「自定义」选项（custom_api_format 契约，TT 现有五档）。
    // TT 后端按该值分流上游端点与请求/响应变形：openai_compat→/chat/completions、
    // openai_responses→/responses、claude_messages→/messages、gemini_interactions→/interactions；
    // 非流式响应由 TT 归一化为 OpenAI 形态，流式 Claude 为原样 Anthropic SSE（解析见 prompt-api-call）。
    // 白名单兜底：调用点可能传未归一化的 config，非法值回退 openai_compat。
    custom_api_format: customApiFormat_ACU,
    group_names: [],
    include_reasoning: false,
    ...(reasoningControl_ACU.effort !== undefined ? { reasoning_effort: reasoningControl_ACU.effort } : {}),
    enable_web_search: false,
    request_images: false,
    // 提示词后处理：'strict' 等合法值透传；显式 '' 时省略该键（后端按 none 原样透传）。
    ...(promptPostProcessing_ACU ? { custom_prompt_post_processing: promptPostProcessing_ACU } : {}),
    // 保留多个 system：默认开启；严格/半严格后处理也不把中部 system 降级为 user。
    // 后端不识别该键时忽略之，行为与旧 strict 一致，不改变现状。
    preserve_multiple_system: effectiveApiConfig.preserveMultipleSystem !== false,
    // 系统提示词：TT 转接 Claude Messages / Gemini generateContent 时，只有带 use_sysprompt 才把开头连续的 system
    // 放进协议的系统提示字段，不带就降成 user 并与相邻 user 合并（TT 2.4.0 payload/claude/messages.rs、makersuite.rs）。
    // 与直接发送同口径；其余协议 TT 自己保留 system，不带该键。TT 只读不转发，直接发送的协议改写也不取它。
    ...(customApiFormat_ACU === 'claude_messages' || customApiFormat_ACU === 'gemini_generate_content' ? { use_sysprompt: true } : {}),
    // 端点与密钥走「反向代理 + 代理密码」：填了 custom_url 时 TT 改用自己「自定义」连接里存的密钥，
    // Claude 协议以 x-api-key、Gemini 以 x-goog-api-key 与 ?key= 发出，预设密钥只在 Authorization 里，
    // 上游认错密钥（同一把密钥换协议就报未订阅）。custom_url 留空后 TT 一律取代理密码。
    // 预设没填密钥时照旧填 custom_url，保留 TT 回退到它自己存的密钥的老行为。
    reverse_proxy: effectiveApiConfig.url,
    proxy_password: apiKey,
    custom_url: apiKey ? '' : effectiveApiConfig.url,
    custom_include_headers: headers,
    custom_include_body: composedIncludeBody.value,
    custom_exclude_body: sanitizeExcludeBodyForPresetFields_ACU(effectiveApiConfig.excludeBodyParams, effectiveApiConfig),
    // 原生工具调用（可选项，如填表 table_sql）：顶层 tools / tool_choice 字段，
    // 由 TT 后端透传给上游 provider。形态非法一律省略，绝不发送残缺工具定义。
    ...(isValidNativeTools_ACU(opts.tools) ? { tools: opts.tools } : {}),
    ...(opts.toolChoice !== undefined && opts.toolChoice !== null && (typeof opts.toolChoice === 'string' || typeof opts.toolChoice === 'object')
      ? { tool_choice: opts.toolChoice }
      : {}),
  };

  // 发送方式（预设级）：数据库直接发送时登记请求体，发送口据此直连端点；转接时请求体逐字不变。
  if (sendChannel_ACU === 'direct') markDirectSendBody_ACU(body);
  registerApiCallBodyMeta_ACU(body, {
    sessionNamespace: opts.sessionNamespace,
    source: opts.callSource,
    presetName: opts.presetName,
  });

  logDebug_ACU(`[API] 构建请求体: channel=${sendChannel_ACU}, model=${model}, reasoning_effort=${'reasoning_effort' in body ? String(body.reasoning_effort) : '(auto 省略)'}, stream=${body.stream}, temperature=${body.temperature}, max_tokens=${body.max_tokens}, exclude=${body.custom_exclude_body ? '有' : '无'}`);
  if (isDebugLogEnabled()) {
    try {
      const toStore: any = JSON.parse(JSON.stringify(body));
      if (toStore.custom_include_headers) {
        // fix1 扩面：头名保留、值打码——Basic 形态、x-api-key / api-key、自动补的 x-opencode-session 一并处理。
        toStore.custom_include_headers = redactSensitiveApiHeadersForDebug_ACU(toStore.custom_include_headers);
      }
      if (toStore.custom_include_body) {
        // fix1 扩面：key 名黑名单（api[_-]?key / token / secret → ***）。
        toStore.custom_include_body = redactSensitiveIncludeBodyForDebug_ACU(toStore.custom_include_body);
      }
      if (toStore.proxy_password) toStore.proxy_password = '***';
      (globalThis as any).__ACU_DEBUG_LAST_API_BODY__ = toStore;
      (globalThis as any).__ACU_DEBUG_LAST_API_BODY_AT__ = Date.now();
    } catch {}
  } else {
    try { delete (globalThis as any).__ACU_DEBUG_LAST_API_BODY__; } catch {}
    try { delete (globalThis as any).__ACU_DEBUG_LAST_API_BODY_AT__; } catch {}
  }

  return body;
}

/**
 * 自定义 API 统一出口：经酒馆转接时调用宿主 /api/backends/chat-completions/generate，
 * 数据库直接发送时直连预设端点（见 direct-send.ts）。
 * stream 参数由 streamingEnabled 开关决定（见 buildCustomApiRequestBody_ACU）；
 * 响应解析按请求实际携带的 stream 值分流（预设级开关可能与全局不同）。
 * 返回 AI 响应文本（原始，未 trim），失败抛错。
 *
 * 有意不设硬超时：这里是主生成出口，长生成（长回复/慢网关）合法，固定超时只会
 * 掐断正常生成；调用方如需可中断，应自行传 signal（函数已透传 AbortSignal）。
 * 探活专用超时见 ai-service.ts fetchAvailableModels_ACU（15s AbortController）。
 */
export async function postChatCompletion_ACU(body: unknown, signal?: AbortSignal | null): Promise<string | null> {
    let res: Response;
    try {
        res = await sendChatCompletionBody_ACU(body, signal);
    } catch (e: any) {
        // 网络层失败（Failed to fetch / NetworkError）：调用方（剧情推进任务循环等）会决定是否重试，
        // 这里显式记录便于从日志区分「网络失败」与「后端返回错误状态」。
        logWarn_ACU(`[postChatCompletion] 网络请求失败: ${String(e?.message || e?.name || 'unknown')}`, { aborted: e?.name === 'AbortError' || String(e?.message || '').toLowerCase().includes('aborted') });
        throw e;
    }
    const logId = getApiCallLogId_ACU(res);
    if (!res.ok) {
        const errTxt = sanitizeUpstreamErrorBodyForDisplay_ACU(await res.text());
        const message = `API请求失败: ${res.status} ${errTxt}`;
        finishApiCallLog_ACU(logId, { status: 'error', httpStatus: res.status, responseRawText: errTxt, error: message });
        throw new AgentApiHttpError_ACU(res.status, message);
    }
    const requestWantsStream = (body as any)?.stream === true;
    try {
        const content = await handleApiResponse_ACU(res, requestWantsStream);
        finishApiCallLog_ACU(logId, {
            status: 'success',
            httpStatus: res.status,
            ...(typeof content === 'string' ? { responseText: content } : {}),
        });
        return content;
    } catch (e: any) {
        finishApiCallLog_ACU(logId, {
            status: e?.name === 'AbortError' ? 'aborted' : 'error',
            httpStatus: res.status,
            error: String(e?.message || e || '响应解析失败'),
        });
        throw e;
    }
}

/** 非流式回合：正文 + 归一化后的原生工具调用（arguments 恒为字符串）。 */
export interface ChatCompletionTurn_ACU {
    content: string;
    toolCalls: Array<{ id?: string; name: string; arguments: string }>;
    reasoningContent?: string;
    truncated?: boolean;
}

/**
 * 非流式 OpenAI 形态响应的回合提取（正文 + 原生工具调用）。
 * 只要 content 与 tool_calls 两处能取到的都取；两处皆无返回 null（调用方按可重试处理）。
 * tool_calls 只收录 function.name 为非空串的项；arguments 非字符串时 JSON 序列化保留，
 * 下游 resolve 阶段再按缺字段判失败（此处不丢信息）。
 */
export function parseNonStreamChatTurn_ACU(data: unknown): ChatCompletionTurn_ACU | null {
    const choice = (data as any)?.choices?.[0];
    const message = choice?.message;
    const fallbackContent = typeof (data as any)?.content === 'string'
      ? (data as any).content
      : (typeof data === 'string' ? data : '');
    const content = typeof message?.content === 'string' ? message.content : fallbackContent;
    const rawCalls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
    const toolCalls: ChatCompletionTurn_ACU['toolCalls'] = [];
    for (const call of rawCalls) {
        const fn = (call as any)?.function;
        if (!fn || typeof fn.name !== 'string' || !fn.name) continue;
        const args = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {});
        const id = typeof call.id === 'string' && call.id ? call.id : undefined;
        toolCalls.push({ name: fn.name, arguments: args, ...(id ? { id } : {}) });
    }
    if (!content && toolCalls.length === 0) return null;
    return {
        content,
        toolCalls,
        ...(typeof message?.reasoning_content === 'string' ? { reasoningContent: message.reasoning_content } : {}),
        ...(choice?.finish_reason === 'length' ? { truncated: true } : {}),
    };
}

/** 非流式回合出口（填表工具调用可选项）：与 postChatCompletion_ACU 同一错误语义，另取 tool_calls。 */
export async function postChatCompletionTurn_ACU(body: unknown, signal?: AbortSignal | null, onUsage?: (usage: AiUsageMetadata_ACU) => void): Promise<ChatCompletionTurn_ACU | null> {
    let res: Response;
    try {
        res = await sendChatCompletionBody_ACU(body, signal);
    } catch (e: any) {
        logWarn_ACU(`[postChatCompletionTurn] 网络请求失败: ${String(e?.message || e?.name || 'unknown')}`, { aborted: e?.name === 'AbortError' || String(e?.message || '').toLowerCase().includes('aborted') });
        throw e;
    }
    const logId = getApiCallLogId_ACU(res);
    if (!res.ok) {
        const errTxt = sanitizeUpstreamErrorBodyForDisplay_ACU(await res.text());
        const message = `API请求失败: ${res.status} ${errTxt}`;
        finishApiCallLog_ACU(logId, { status: 'error', httpStatus: res.status, responseRawText: errTxt, error: message });
        throw new AgentApiHttpError_ACU(res.status, message);
    }
    let data: unknown;
    try {
        data = await res.json();
    } catch (e: any) {
        finishApiCallLog_ACU(logId, {
            status: e?.name === 'AbortError' ? 'aborted' : 'error',
            httpStatus: res.status,
            error: String(e?.message || e || '响应 JSON 解析失败'),
        });
        if (e?.name === 'AbortError') throw e;
        logWarn_ACU('[postChatCompletionTurn] Failed to parse response:', e);
        return null;
    }
    const providerError = getProviderResponseError_ACU(data);
    if (providerError) {
        finishApiCallLog_ACU(logId, {
            status: 'error', httpStatus: res.status, error: providerError.message,
            responseRawText: sanitizeUpstreamErrorBodyForDisplay_ACU(JSON.stringify(data)),
        });
        throw providerError;
    }
    const turnUsage = extractAiUsageMetadata_ACU((data as any)?.usage);
    if (turnUsage && onUsage) {
        try { onUsage(turnUsage); } catch { /* 用量回调异常不允许影响响应主流程。 */ }
    }
    const turn = parseNonStreamChatTurn_ACU(data);
    let rawJson: string | undefined;
    if (logId !== undefined) {
        try { rawJson = JSON.stringify(data, null, 2); } catch { /* 忽略序列化失败 */ }
    }
    finishApiCallLog_ACU(logId, {
        status: 'success',
        httpStatus: res.status,
        ...(rawJson !== undefined ? { responseRawText: rawJson } : {}),
        ...(turn ? {
            responseText: turn.content,
            ...(turn.reasoningContent ? { reasoningText: turn.reasoningContent } : {}),
            ...(turn.toolCalls.length ? { responseToolCalls: turn.toolCalls } : {}),
        } : {}),
        ...(turnUsage ? { usage: turnUsage } : {}),
    });
    return turn;
}

/**
 * 剧情推进任务级 API 调用 — 接受显式预设名称
 * 调用优先级：presetName 参数 > 全局 plotApiPreset > 当前 API 配置
 */
export async function callApiWithPlotPreset_ACU(messages: any[], presetName?: string, abortSignal: AbortSignal | null = null, options?: { sessionSubScope?: string }) {
    // undefined 继承功能选择；显式空名跟随当前配置，不再被固定预设覆盖。
    const effectivePresetName = String(presetName !== undefined ? presetName : (settings_ACU.plotApiPreset || '')).trim();
    const apiPresetConfig = getApiConfigByPreset_ACU(effectivePresetName);
    const effectiveApiMode = apiPresetConfig.apiMode ?? settings_ACU.apiMode;
    const effectiveApiConfig = apiPresetConfig.apiConfig || settings_ACU.apiConfig || {};


    logDebug_ACU(`[剧情推进] 任务级API调用，预设: ${effectivePresetName || '当前配置'}, 模式: ${effectiveApiMode}`);

    // 酒馆主 API（tavern / useMainApi）已剥离，恒走自定义 API
    if (!effectiveApiConfig.url || !effectiveApiConfig.model) {
        throw new Error('自定义API的URL或模型未配置。');
    }

    const requestBody = buildCustomApiRequestBody_ACU(messages, effectiveApiConfig, {
        nonPrefillSupport: apiPresetConfig.nonPrefillSupport,
        sessionNamespace: 'plot',
        ...(options?.sessionSubScope ? { sessionSubScope: options.sessionSubScope } : {}),
        presetName: effectivePresetName || '当前配置',
    });

    const presetLimitKey = resolvePresetConcurrencyKey_ACU(apiPresetConfig.resolvedPresetName);
    return await withPresetConcurrencyLimit_ACU(
        presetLimitKey,
        effectiveApiConfig.maxConcurrency,
        abortSignal,
        async () => {
            // 公益站兼容（预设级）：该预设限速每分钟最多 3 次请求（各预设独立计数）
            if (apiPresetConfig.publicServiceMode) {
                await acquirePresetRateLimitSlot_ACU(presetLimitKey, { signal: abortSignal });
            }

            const content = await postChatCompletion_ACU(requestBody, abortSignal);
            if (content) {
                return content.trim();
            }

            throw new Error(`API调用返回无效响应`);
        },
    );
}

export function getApiConfigByPreset_ACU(presetName: string) {
    // 委托 service 单一权威解析：空名返回当前配置；悬挂引用返回 resolved=false 并告警。
    const resolved = resolveApiConfigByPreset_ACU(presetName);
    return {
      apiMode: resolved.apiMode,
      apiConfig: resolved.apiConfig,
      tavernProfile: resolved.tavernProfile,
      nonPrefillSupport: resolved.nonPrefillSupport,
      publicServiceMode: resolved.publicServiceMode,
      jsonFormatOutput: resolved.jsonFormatOutput,
      resolvedPresetName: resolved.resolved ? String(presetName || '').trim() : '',
    };
}

/**
 * 通用 AI 调用（支持指定 API 预设名称）
 * 供 service 层内部使用，替代通过 topLevelWindow_ACU.AutoCardUpdaterAPI.callAI 的循环调用。
 * @param messages 消息数组 [{ role, content }]
 * @param presetName API 预设名称（空字符串表示使用当前配置）
 * @param maxTokensOverride 可选的最大 token 数覆盖，仅允许公开层传入经校验的安全值
 * @returns AI 响应文本，失败返回 null
 */
export async function callAIWithPreset_ACU(messages: any[], presetName: string = '', maxTokensOverride?: number, signal?: AbortSignal | null, options?: { needsJsonFormat?: boolean; sessionNamespace?: string; sessionSubScope?: string }): Promise<string | null> {
    if (!Array.isArray(messages) || messages.length === 0) {
        logWarn_ACU('[callAIWithPreset] messages 必须是非空数组');
        return null;
    }

    const apiPresetConfig = getApiConfigByPreset_ACU(presetName);
    const effectiveApiMode = apiPresetConfig.apiMode;
    const effectiveApiConfig = apiPresetConfig.apiConfig || {} as any;
    // fix3 附加式：maxTokensOverride 仅在「有限正数」时透传；非法值（NaN/±Infinity/≤0）
    // 一律按未传处理回退预设配置链——此前 NaN 会直接进入请求体（JSON.stringify 产出 null），
    // 0/负数则是上游必然拒绝的 max_tokens。合法覆盖值行为逐字不变。
    const maxTokensOverrideSafe = typeof maxTokensOverride === 'number' && Number.isFinite(maxTokensOverride) && maxTokensOverride > 0
        ? maxTokensOverride
        : undefined;
    const maxTokens = maxTokensOverrideSafe ?? effectiveApiConfig.max_tokens ?? effectiveApiConfig.maxTokens ?? 4096;


    logDebug_ACU(`[callAIWithPreset] 调用 AI，消息数=${messages.length}，预设=${presetName || '当前配置'}，模式=${effectiveApiMode}`);

    // 酒馆主 API（tavern / useMainApi）已剥离，恒走自定义 API
    if (!effectiveApiConfig.url || !effectiveApiConfig.model) {
        throw new Error('自定义API的URL或模型未配置。');
    }

    const body = buildCustomApiRequestBody_ACU(messages, effectiveApiConfig, {
        maxTokens,
        stripModelPrefix: false,
        nonPrefillSupport: apiPresetConfig.nonPrefillSupport,
        presetName: presetName || '当前配置',
        ...(options?.needsJsonFormat === true && apiPresetConfig.jsonFormatOutput === true ? { responseFormat: JSON_OBJECT_RESPONSE_FORMAT_ACU } : {}),
        ...(options?.sessionNamespace ? { sessionNamespace: options.sessionNamespace } : {}),
        ...(options?.sessionSubScope ? { sessionSubScope: options.sessionSubScope } : {}),
    });

    const presetLimitKey = resolvePresetConcurrencyKey_ACU(apiPresetConfig.resolvedPresetName);
    const content = await withPresetConcurrencyLimit_ACU(
        presetLimitKey,
        effectiveApiConfig.maxConcurrency,
        signal,
        async () => {
            // 公益站兼容（预设级）：该预设限速每分钟最多 3 次请求（各预设独立计数）
            if (apiPresetConfig.publicServiceMode) {
                await acquirePresetRateLimitSlot_ACU(presetLimitKey, { signal });
            }

            return await postChatCompletion_ACU(body, signal);
        },
    );
    return content ? content.trim() : null;
}

export interface ApiConnectionTestResult_ACU {
    ok: boolean;
    elapsedMs: number;
    /** 接通时模型的回复（已去首尾空白，可能为空串） */
    reply?: string;
    /** 接通但有需要说明的情况（如没有返回正文） */
    note?: string;
    /** HTTP 失败时的状态码 */
    status?: number;
    error?: string;
}

const API_CONNECTION_TEST_TIMEOUT_MS_ACU = 60_000;
const API_CONNECTION_TEST_MAX_TOKENS_ACU = 1024;

/**
 * API 页「测试连接」：按填写中的配置（含发送方式、接口协议、附加参数，尚未保存也可）发一条最短请求。
 * 走与正式调用相同的请求组装与发送口；回复长度压到 1024 以内，不经公益站限速。从不抛错，结果结构化返回。
 */
export async function testApiConnection_ACU(
    apiConfig: any,
    options?: { nonPrefillSupport?: boolean; timeoutMs?: number; signal?: AbortSignal },
): Promise<ApiConnectionTestResult_ACU> {
    const startedAt = Date.now();
    const elapsed = () => Date.now() - startedAt;
    if (!apiConfig?.url || !String(apiConfig.url).trim()) return { ok: false, elapsedMs: 0, error: '请先填写端点（基础 URL）。' };
    if (!apiConfig?.model || !String(apiConfig.model).trim()) return { ok: false, elapsedMs: 0, error: '请先填写模型名。' };
    const timeoutMs = options?.timeoutMs ?? API_CONNECTION_TEST_TIMEOUT_MS_ACU;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const cancel = () => controller.abort();
    const externalSignal = options?.signal;
    if (externalSignal?.aborted) cancel();
    externalSignal?.addEventListener('abort', cancel, { once: true });
    try {
        if (controller.signal.aborted) return { ok: false, elapsedMs: elapsed(), error: '连接测试已取消。' };
        const presetMaxTokens = Number(apiConfig.max_tokens ?? apiConfig.maxTokens);
        const maxTokens = Number.isFinite(presetMaxTokens) && presetMaxTokens > 0
            ? Math.min(presetMaxTokens, API_CONNECTION_TEST_MAX_TOKENS_ACU)
            : API_CONNECTION_TEST_MAX_TOKENS_ACU;
        const body = buildCustomApiRequestBody_ACU(
            [{ role: 'user', content: '这是一条连接测试，请只回复「连接成功」。' }],
            apiConfig,
            { maxTokens, stripModelPrefix: false, nonPrefillSupport: options?.nonPrefillSupport === true, callSource: '连接测试' },
        );
        const content = await postChatCompletion_ACU(body, controller.signal);
        const reply = typeof content === 'string' ? content.trim() : '';
        return reply
            ? { ok: true, elapsedMs: elapsed(), reply }
            : { ok: true, elapsedMs: elapsed(), reply: '', note: '已接通，但模型没有返回正文（思考可能占满了回复长度，或模型只返回了思考内容）。' };
    } catch (error: any) {
        if (externalSignal?.aborted) return { ok: false, elapsedMs: elapsed(), error: '连接测试已取消。' };
        if (controller.signal.aborted) {
            return { ok: false, elapsedMs: elapsed(), error: `测试请求超时：${Math.round(timeoutMs / 1000)} 秒内没有完成，请检查端点与网络。` };
        }
        const status = Number(error?.status);
        return {
            ok: false,
            elapsedMs: elapsed(),
            ...(Number.isFinite(status) ? { status } : {}),
            error: String(error?.message || error || '未知错误'),
        };
    } finally {
        clearTimeout(timer);
        externalSignal?.removeEventListener('abort', cancel);
    }
}

/**
 * 已解析预设的调用生命周期回调。
 */
export interface ResolvedPresetCallLifecycle_ACU {
    beforeMainApiCall?: () => void;
    afterMainApiCall?: () => void;
    /** 响应带回 token 用量时回调（custom 路径解析响应体）。 */
    onUsage?: (usage: AiUsageMetadata_ACU) => void;
}

/** callAIWithResolvedPreset_ACU 的请求体附加项。仅 custom（chat-completions）路径生效。 */
export interface ResolvedPresetCallExtras_ACU {
    /** OpenAI 兼容缓存路由 key。稳定的 key 让同一会话的请求落到同一缓存命名空间。 */
    promptCacheKey?: string;
    /**
     * 本次调用的最大输出 token 下限：预设里的 max_tokens 小于它时抬到该值，大于时沿用预设。
     * 只作用于请求体的 max_tokens 参数，不做产出长度检查。用于总纲、大纲这类输出体量随任务增长的调用。
     */
    minOutputTokens?: number;
    /**
     * 本次调用需要明确返回 JSON：仅当解析后的预设开启 jsonFormatOutput 时，
     * 才在请求体附加 response_format json_object（与 MVU 格式化输出同参）。开关关闭时行为与现状逐字一致。
     */
    needsJsonFormat?: boolean;
    /** x-opencode-session 命名空间：同端点下按功能隔离缓存会话，缺省与历史行为一致。 */
    sessionNamespace?: string;
    /** 独特会话请求头子作用域（如续写角色、填表分组、剧情阶段/任务）。 */
    sessionSubScope?: string;
}

/**
 * 若 signal 已 abort 则抛出 AbortError，用于宿主 gateway 调用（无法强制中断）返回后立即检查。
 */
function assertNotAborted_ACU(signal?: AbortSignal | null): void {
  if (signal?.aborted) {
    const err = new Error('请求已取消');
    (err as any).name = 'AbortError';
    throw err;
  }
}

/**
 * 内部 AI（续写规划 / 主 Agent / 子代理）单次请求的传输超时兜底。
 * 背景：本入口跑在续写租约内，transport hang（后端代理挂起、半开连接）时 fetch 永不返回
 * → 租约被无限占用 → 一切续写操作以 CONTINUATION_OPERATION_BUSY 死锁，只能手动 stop。
 * 它只兜「永远等不到结果」的挂死，不兜「慢但有结果」：
 * - 流式：120s 是空闲超时——等响应头、以及响应体相邻两块数据之间各最多 120s，持续出字就一直续期；
 * - 非流式：没有进度信号，整段生成完才返回，上限按输出 token 上限放宽（按 20 tok/s 估），不低于 120s。
 */
const INTERNAL_AI_FETCH_TIMEOUT_MS_ACU = 120_000;
const INTERNAL_AI_NON_STREAM_MIN_TOKENS_PER_SECOND_ACU = 20;

function resolveNonStreamTimeoutMs_ACU(maxTokens: number): number {
  const budget = Number.isFinite(maxTokens) && maxTokens > 0
    ? Math.ceil(maxTokens / INTERNAL_AI_NON_STREAM_MIN_TOKENS_PER_SECOND_ACU) * 1000
    : 0;
  return Math.max(INTERNAL_AI_FETCH_TIMEOUT_MS_ACU, budget);
}

/**
 * 把外部取消信号并入超时控制器：外部 abort 或超时到期都会中断 fetch。
 * 手写转发而非 AbortSignal.any：目标库为 ES2020（类型面里没有 AbortSignal.any），
 * 且旧内核缺少该静态方法时不能把续写链路搭进去。
 * @returns 解绑函数（请求结束后必须调用）：续写链路按聊天复用一个 signal，
 *          不解绑会让监听器随轮数线性堆积。
 */
function attachTimeoutAndExternalAbort_ACU(controller: AbortController, external?: AbortSignal | null): () => void {
  if (!external) return () => {};
  if (external.aborted) {
    controller.abort();
    return () => {};
  }
  // 测试与降级宿主可能传入伪 signal（无事件监听面）：缺 addEventListener 时只保留超时兜底。
  if (typeof (external as any).addEventListener !== 'function') return () => {};
  const onExternalAbort = () => controller.abort();
  (external as any).addEventListener('abort', onExternalAbort, { once: true });
  return () => {
    try { (external as any).removeEventListener?.('abort', onExternalAbort); } catch { /* 解绑失败不影响结果 */ }
  };
}

/**
 * 使用调用方已解析的预设配置发起一次内部 AI 请求（智能续写专用入口）。
 * 必须不再次查预设：固定预设的 fail-closed 决策不能与后续回退竞争。
 * 本库已剥离酒馆主 API（tavern / useMainApi 通路），恒走自定义 chat-completions 路径。
 */
export async function callAIWithResolvedPreset_ACU(
    messages: any[],
    resolved: { apiMode: string; apiConfig: any; tavernProfile: string; presetName?: string; nonPrefillSupport?: boolean; publicServiceMode?: boolean; jsonFormatOutput?: boolean },
    signal?: AbortSignal | null,
    lifecycle?: ResolvedPresetCallLifecycle_ACU,
    extras?: ResolvedPresetCallExtras_ACU,
): Promise<string | null> {
    if (!Array.isArray(messages) || messages.length === 0) {
        throw new Error('内部 AI 消息必须是非空数组。');
    }
    const reportUsage = (raw: unknown): void => {
        if (!lifecycle?.onUsage) return;
        const usage = extractAiUsageMetadata_ACU(raw);
        if (!usage) return;
        try { lifecycle.onUsage(usage); } catch { /* 用量回调异常不允许影响调用主流程。 */ }
    };
    const apiConfig = resolved.apiConfig || {};
    const presetMaxTokens = apiConfig.max_tokens ?? apiConfig.maxTokens ?? 4096;
    const outputTokenFloor = Number.isFinite(extras?.minOutputTokens) ? Math.max(0, Math.trunc(extras!.minOutputTokens!)) : 0;
    const maxTokens = Math.max(presetMaxTokens, outputTokenFloor);
    // 酒馆主 API（tavern / useMainApi）已剥离，恒走自定义 chat-completions 路径
    if (!apiConfig.url || !apiConfig.model) {
        throw new Error('自定义 API 的 URL 或模型未配置。');
    }
    const body = buildCustomApiRequestBody_ACU(messages, apiConfig, {
        maxTokens,
        stripModelPrefix: false,
        // 预设级非预填充透传（与 callAIWithPreset_ACU 对齐）；缺省时 build 内回退全局设置。
        nonPrefillSupport: resolved.nonPrefillSupport,
        presetName: resolved.presetName || '当前配置',
        promptCacheKey: extras?.promptCacheKey,
        ...(extras?.sessionNamespace ? { sessionNamespace: extras.sessionNamespace } : {}),
        ...(extras?.sessionSubScope ? { sessionSubScope: extras.sessionSubScope } : {}),
        // usage 回调在场时才请求流式 usage chunk：不改变没有订阅方时的请求体。
        includeStreamUsage: !!lifecycle?.onUsage,
        // JSON 格式化输出：仅调用点明确需要 JSON 且预设开关开启时附加（与 MVU 格式化输出同参）。
        ...(extras?.needsJsonFormat === true && resolved.jsonFormatOutput === true ? { responseFormat: JSON_OBJECT_RESPONSE_FORMAT_ACU } : {}),
    });
    const presetLimitKey = resolvePresetConcurrencyKey_ACU(resolved.presetName);
    return await withPresetConcurrencyLimit_ACU(
      presetLimitKey,
      apiConfig.maxConcurrency,
      signal,
      async () => {
        // 公益站兼容（预设级）：该预设限速每分钟最多 3 次请求（各预设独立计数）
        if (resolved.publicServiceMode) {
            await acquirePresetRateLimitSlot_ACU(presetLimitKey, { signal });
        }
        // 超时可中断：本调用在续写租约内，挂起的 transport 不允许无限占用租约（见常量注释）。
        // 计时器覆盖到响应体读完为止——流式路径的悬挂发生在 body 读取阶段，只包 fetch 兜不住。
        const requestWantsStream = (body as any)?.stream === true;
        const timeoutController = new AbortController();
        let timeoutMs = 0;
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
        const armTimeout = (ms: number) => {
          if (timeoutController.signal.aborted) return;
          clearTimeout(timeoutTimer);
          timeoutMs = ms;
          timeoutTimer = setTimeout(() => timeoutController.abort(), ms);
        };
        armTimeout(requestWantsStream ? INTERNAL_AI_FETCH_TIMEOUT_MS_ACU : resolveNonStreamTimeoutMs_ACU(maxTokens));
        const detachExternalAbort = attachTimeoutAndExternalAbort_ACU(timeoutController, signal);
        try {
          let response: Response;
          try {
            response = await sendChatCompletionBody_ACU(body, timeoutController.signal);
          } catch (error: any) {
            if (signal?.aborted) {
                const cancelled = new Error('请求已取消');
                (cancelled as any).name = 'AbortError';
                throw cancelled;
            }
            if (error?.name === 'AbortError') {
                // 超时计时器掐断的 fetch：挂 TimeoutError 名，使 isRetryable 按名判为可重试。
                // 不依赖中文文案正则；外部取消已在上方按 AbortError 先行返回，走不到这里。
                const timeout = new Error(`内部 AI 请求超时（${timeoutMs / 1000}s 无响应），已中断。`);
                timeout.name = 'TimeoutError';
                finishApiCallLog_ACU(getBodyApiCallLogId_ACU(body), { status: 'error', error: timeout.message, forceStatus: true });
                throw timeout;
            }
            throw error;
          }
          const logId = getApiCallLogId_ACU(response);
          try {
            if (!response.ok) {
                const errTxt = sanitizeUpstreamErrorBodyForDisplay_ACU(await response.text());
                const message = `API 请求失败: ${response.status} ${errTxt}`;
                finishApiCallLog_ACU(logId, { status: 'error', httpStatus: response.status, responseRawText: errTxt, error: message });
                // 带 status 抛出：重试方据此区分 401/403/404 这类必然失败的配置错误。
                throw new AgentApiHttpError_ACU(response.status, message);
            }
            assertNotAborted_ACU(signal);
            // 响应头已到：仅流式请求切入 120s 空闲计时（每块数据续期）；非流式保留总输出超时预算。
            if (requestWantsStream) armTimeout(INTERNAL_AI_FETCH_TIMEOUT_MS_ACU);
            const content = await handleApiResponse_ACU(response, requestWantsStream, lifecycle?.onUsage, {
              onProgress: () => {
                if (requestWantsStream) armTimeout(INTERNAL_AI_FETCH_TIMEOUT_MS_ACU);
              },
            });
            const trimmed = typeof content === 'string' && content.trim() ? content.trim() : null;
            finishApiCallLog_ACU(logId, {
              status: 'success',
              httpStatus: response.status,
              ...(typeof content === 'string' ? { responseText: content } : {}),
            });
            return trimmed;
          } catch (error: any) {
            // 响应体读取阶段被外部 signal 取消时，与 fetch 阶段使用同一用户取消语义。
            if (error?.name === 'AbortError' && signal?.aborted) {
              const cancelled = new Error('请求已取消');
              cancelled.name = 'AbortError';
              finishApiCallLog_ACU(logId, { status: 'aborted', httpStatus: response.status, error: cancelled.message });
              throw cancelled;
            }
            // 响应体读取阶段被超时计时器掐断：报超时而不是底层网络错文。
            // 挂 TimeoutError 名，走 isRetryable 的按名放行分支。
            if (error?.name === 'AbortError' && timeoutController.signal.aborted) {
                const timeout = new Error(`内部 AI 请求超时（${timeoutMs / 1000}s 未收到新数据），已中断。`);
                timeout.name = 'TimeoutError';
                finishApiCallLog_ACU(logId, { status: 'error', httpStatus: response.status, error: timeout.message });
                throw timeout;
            }
            if (!(error instanceof AgentApiHttpError_ACU)) {
              finishApiCallLog_ACU(logId, { status: 'error', httpStatus: response.status, error: String(error?.message || error || '响应处理失败') });
            }
            throw error;
          }
        } finally {
          // fetch 抛错路径同样要清理：计时器与外部监听器残留会随轮数堆积（此前 fetch 段无 finally）。
          clearTimeout(timeoutTimer);
          detachExternalAbort();
        }
      },
    );
}

