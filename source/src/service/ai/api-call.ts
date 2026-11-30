
import { parse as parseYaml_ACU } from 'yaml';
import { handleApiResponse_ACU, extractAiUsageMetadata_ACU, type AiUsageMetadata_ACU } from './prompt-builder';
export type { AiUsageMetadata_ACU };
import { settings_ACU } from '../runtime/state-manager';
import { assertSafeHttpEndpoint_ACU, logDebug_ACU, logWarn_ACU } from '../../shared/utils';
import { resolveApiConfigByPreset_ACU, normalizePromptPostProcessing_ACU, normalizeApiSendChannel_ACU } from '../settings/api-preset-service';
import { acquirePresetRateLimitSlot_ACU } from './preset-rate-limiter';
import { isDebugLogEnabled, maskSensitiveText_ACU } from '../../shared/log-buffer';
import { markDirectSendBody_ACU, sendChatCompletionBody_ACU } from './direct-send';
import { withScopeGuardPrompt_ACU } from './scope-guard-prompt';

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
    } catch {  }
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
    if (/^[ \t]*x-opencode-session\s*:/im.test(base)) return base;
    const namespacePart = normalizeOpencodeSessionNamespace_ACU(namespace);
    const modelPart = normalizeOpencodeSessionModel_ACU(model);
    const key = `${String(url).trim().replace(/\/+$/, '').toLowerCase()}\n${namespacePart}\n${modelPart}`;
    let sessionId = OPENCODE_SESSION_IDS_ACU.get(key);
    if (!sessionId) {
        sessionId = newOpencodeSessionId_ACU();
        OPENCODE_SESSION_IDS_ACU.set(key, sessionId);
    }
    const line = `x-opencode-session: ${sessionId}`;
    return base ? `${base}\n${line}` : line;
}

type CustomIncludeBodyRootType_ACU = 'empty' | 'mapping' | 'sequence' | 'scalar' | 'invalid';

export interface CustomIncludeBodyDiagnostic_ACU {
  reason: 'none' | 'parse_error' | 'unsupported_root' | 'stream_options_replaced';
  rootType: CustomIncludeBodyRootType_ACU;
}

export class AgentApiHttpError_ACU extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'AgentApiHttpError_ACU';
    this.status = status;
  }
}

const RETRYABLE_NETWORK_CODES_ACU = /^(?:ECONNREFUSED|ECONNRESET|ECONNABORTED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|ENETDOWN|UND_ERR_[A-Z_]+)$/;
const RETRYABLE_NETWORK_TEXT_ACU = /failed to fetch|fetch failed|load failed|networkerror|network ?error|net::err_|\btimeout\b|timed out|connection reset|socket hang up|other side closed|\bterminated\b|econnrefused|econnreset|econnaborted|enotfound|eai_again|etimedout|epipe|ehostunreach|enetunreach|network connection was lost|internet connection appears to be offline|could not connect to the server|hostname could not be found|error sending request|connection closed before|connection refused|dns error|tcp connect error/i;

function readErrorCode_ACU(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const code = (value as { code?: unknown }).code;
  return typeof code === 'string' ? code.toUpperCase() : '';
}

export function isRetryableAiRequestError_ACU(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { name?: unknown; message?: unknown; status?: unknown; cause?: unknown };
  const name = String(candidate.name || '');
  const status = Number(candidate.status);
  if (name === 'AbortError') return false;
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
    merged[key] = pluginFields[key];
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

const MAX_UPSTREAM_ERROR_BODY_LENGTH_ACU = 2048;

function sanitizeUpstreamErrorBodyForDisplay_ACU(raw: unknown): string {
  let text = maskSensitiveText_ACU(String(raw ?? ''))
    .replace(/((?:proxy-)?authorization\s*:\s*)basic\s+[^\s"',}\r\n]+/gi, '$1***')
    .replace(/\b(bearer|basic)\s+[a-z0-9._~+/=-]+/gi, '$1 ***')
    .replace(/((?:"|')?(?:proxy-authorization|authorization|(?:x[-_])?api[-_]?key|set-cookie|cookie)(?:"|')?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,}\]]+)/gi, '$1***')
    .replace(/^(\s*(?:set-cookie|cookie)\s*:\s*).+$/gim, '$1***');
  if (text.length > MAX_UPSTREAM_ERROR_BODY_LENGTH_ACU) {
    text = `${text.slice(0, MAX_UPSTREAM_ERROR_BODY_LENGTH_ACU - 1)}…`;
  }
  return text;
}

function redactSensitiveApiHeadersForDebug_ACU(headersText: unknown): string {
  return String(headersText ?? '')
    .replace(/(Authorization\s*:\s*Bearer\s+)([^\s"',}\n]+)/gi, '$1***')
    .replace(/(Authorization\s*:\s*Basic\s+)([^\s"',}\n]+)/gi, '$1***')
    .replace(/((?:x-)?api-key\s*:\s*)([^\s"',}\n]+)/gi, '$1***')
    .replace(/(x-opencode-session\s*:\s*)([^\s"',}\n]+)/gi, '$1***');
}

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
  } catch {  }
  return raw.replace(/("(?:[^"\\]|\\.)*"\s*:\s*)"(?:[^"\\]|\\.)*"/g, (match, keyPortion: string) => (sensitiveKey.test(keyPortion) ? keyPortion + '"***"' : match));
}

export const JSON_OBJECT_RESPONSE_FORMAT_ACU = Object.freeze({ type: 'json_object' });

function isValidNativeTools_ACU(tools: unknown): tools is unknown[] {
    if (!Array.isArray(tools) || tools.length === 0) return false;
    return tools.every(item => !!item && typeof item === 'object' && !Array.isArray(item)
      && typeof (item as Record<string, any>).function === 'object'
      && !!(item as Record<string, any>).function
      && typeof (item as Record<string, any>).function.name === 'string'
      && ((item as Record<string, any>).function.name as string).length > 0);
}

function parseGeminiModel_ACU(model: unknown): { version: [number, number]; name: string } | null {
  const text = String(model || '').trim().toLowerCase();
  const match = text.match(/gemini-(\d+)(?:\.(\d+))?-([^/\s]+)/);
  if (!match) return null;
  return { version: [Number(match[1]), Number(match[2] || 0)], name: match[3] };
}

function isGeminiFamily_ACU(gemini: { name: string }, family: string): boolean {
  return gemini.name === family || gemini.name.startsWith(`${family}-`);
}

function geminiRejectsTrailingModelTurn_ACU(gemini: { version: [number, number]; name: string }): boolean {
  const [major, minor] = gemini.version;
  return major > 3 || (major === 3 && minor >= 6) || (major === 3 && minor === 5 && isGeminiFamily_ACU(gemini, 'flash-lite'));
}

function adaptGeminiReasoningEffort_ACU(effort: string, gemini: { version: [number, number]; name: string } | null): string {
  if (gemini && gemini.version[0] === 4 && isGeminiFamily_ACU(gemini, 'argon')) {
    if (effort === 'minimal') return 'low';
    if (effort === 'xhigh' || effort === 'max' || effort === 'ultra') return 'high';
    return effort;
  }
  return effort === 'ultra' ? 'max' : effort;
}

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
  if (format === 'gemini_generate_content') return { effort: adaptGeminiReasoningEffort_ACU(effort, gemini) };
  if (format === 'claude_messages') {
    const claudeEffort = effort === 'minimal' ? 'low' : effort === 'ultra' ? 'max' : effort;
    const needsThinking = isOpencodeGoEndpoint_ACU(url) && !/claude/i.test(String(model || ''));
    return { effort: claudeEffort, ...(needsThinking ? { thinking: { type: 'adaptive' } } : {}) };
  }
  return { effort };
}

function userBodyDefinesKey_ACU(userBodyParams: string, key: string): boolean {
  if (!userBodyParams.trim()) return false;
  try {
    const parsed = parseYaml_ACU(userBodyParams);
    return (Array.isArray(parsed) ? parsed : [parsed]).some(item => isRecord_ACU(item) && Object.prototype.hasOwnProperty.call(item, key));
  } catch {
    return true;
  }
}

export function buildCustomApiRequestBody_ACU(
  messages: any[],
  effectiveApiConfig: any,
  overrides?: { maxTokens?: number; temperature?: number; topP?: number; stripModelPrefix?: boolean; nonPrefillSupport?: boolean; promptCacheKey?: string; includeStreamUsage?: boolean; responseFormat?: Record<string, any>; sessionNamespace?: string; tools?: unknown; toolChoice?: unknown }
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
  const topP = opts.topP ?? effectiveApiConfig.top_p ?? effectiveApiConfig.topP ?? 0.95;

  const apiKey = String(effectiveApiConfig.apiKey || '').replace(/[\r\n]+/g, '');
  let headers = apiKey ? `Authorization: Bearer ${apiKey}` : '';
  if (effectiveApiConfig.requestHeaders) {
    const extra = String(effectiveApiConfig.requestHeaders).trim().replace(/[\r\n]+/g, '\n');
    if (extra) {
      headers = headers ? `${headers}\n${extra}` : extra;
    }
  }
  headers = withOpencodeSessionHeader_ACU(headers, effectiveApiConfig.url, opts.sessionNamespace, effectiveApiConfig.model);

  const applyNonPrefill = opts.nonPrefillSupport !== undefined
    ? opts.nonPrefillSupport === true
    : settings_ACU.nonPrefillSupport === true;

  const requestWantsStream = effectiveApiConfig.streamingEnabled !== undefined
    ? effectiveApiConfig.streamingEnabled === true
    : settings_ACU.streamingEnabled === true;
  const userBodyParams = String(effectiveApiConfig.bodyParams || '');
  const pluginFields = Object.create(null) as Record<string, unknown>;
  if (opts.promptCacheKey && /^[A-Za-z0-9_-]+$/.test(opts.promptCacheKey)) {
    pluginFields.prompt_cache_key = opts.promptCacheKey;
  }
  if (opts.includeStreamUsage && requestWantsStream) {
    pluginFields.stream_options = { include_usage: true };
  }
  if (opts.responseFormat && typeof opts.responseFormat === 'object') {
    pluginFields.response_format = opts.responseFormat;
  }
  const customApiFormat_ACU = (['openai_compat', 'openai_responses', 'claude_messages', 'gemini_interactions', 'gemini_generate_content'] as const).includes(effectiveApiConfig.customApiFormat as any)
    ? effectiveApiConfig.customApiFormat
    : 'openai_compat';
  const geminiModel_ACU = customApiFormat_ACU === 'gemini_generate_content' ? parseGeminiModel_ACU(model) : null;
  const reasoningControl_ACU = resolveReasoningControl_ACU(
    String(effectiveApiConfig.reasoningEffort || settings_ACU.reasoningEffort || 'medium').trim().toLowerCase(),
    customApiFormat_ACU, model, effectiveApiConfig.url, geminiModel_ACU,
  );
  if (reasoningControl_ACU.thinking && !userBodyDefinesKey_ACU(userBodyParams, 'thinking')) {
    pluginFields.thinking = reasoningControl_ACU.thinking;
  }
  const composedIncludeBody = composeCustomIncludeBody_ACU(userBodyParams, pluginFields);
  if (composedIncludeBody.diagnostic.reason === 'parse_error' || composedIncludeBody.diagnostic.reason === 'unsupported_root') {
    logWarn_ACU('[buildCustomApiRequestBody] 跳过插件请求体字段', composedIncludeBody.diagnostic);
  } else if (composedIncludeBody.diagnostic.reason === 'stream_options_replaced') {
    logWarn_ACU('[buildCustomApiRequestBody] 用户 stream_options 不是对象，已由插件对象替换', composedIncludeBody.diagnostic);
  }

  const promptPostProcessing_ACU = normalizePromptPostProcessing_ACU(effectiveApiConfig.promptPostProcessing);

  const effectiveMessages_ACU = Array.isArray(messages) ? withScopeGuardPrompt_ACU([...messages], opts.sessionNamespace) : messages;

  const body: Record<string, any> = {
    messages: Array.isArray(effectiveMessages_ACU)
        ? effectiveMessages_ACU.map((m) => {
              if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.role !== 'string') return m;
              let role = m.role.toLowerCase();
              let content = m.content;
              if (applyNonPrefill && role === 'assistant') {
                role = 'user';
                content = `助手：\n${typeof content === 'string' ? content : String(content ?? '')}`;
              }
              return { ...m, role, ...(content !== undefined ? { content } : {}) };
          }).map((m, index, all) => (
              geminiModel_ACU && geminiRejectsTrailingModelTurn_ACU(geminiModel_ACU)
                && index === all.length - 1 && m?.role === 'assistant' && typeof m.content === 'string' && !m.tool_calls
                ? { ...m, role: 'user' }
                : m
          ))
        : effectiveMessages_ACU,
    model,
    max_tokens: maxTokens,
    temperature,
    top_p: topP,
    stream: effectiveApiConfig.streamingEnabled !== undefined
      ? effectiveApiConfig.streamingEnabled === true
      : settings_ACU.streamingEnabled === true,
    chat_completion_source: 'custom',
    type: 'quiet',
    custom_api_format: customApiFormat_ACU,
    group_names: [],
    include_reasoning: false,
    ...(reasoningControl_ACU.effort !== undefined ? { reasoning_effort: reasoningControl_ACU.effort } : {}),
    enable_web_search: false,
    request_images: false,
    ...(promptPostProcessing_ACU ? { custom_prompt_post_processing: promptPostProcessing_ACU } : {}),
    preserve_multiple_system: effectiveApiConfig.preserveMultipleSystem !== false,
    ...(customApiFormat_ACU === 'claude_messages' || customApiFormat_ACU === 'gemini_generate_content' ? { use_sysprompt: true } : {}),
    reverse_proxy: effectiveApiConfig.url,
    proxy_password: apiKey,
    custom_url: apiKey ? '' : effectiveApiConfig.url,
    custom_include_headers: headers,
    custom_include_body: composedIncludeBody.value,
    custom_exclude_body: sanitizeExcludeBodyForPresetFields_ACU(effectiveApiConfig.excludeBodyParams, effectiveApiConfig),
    ...(isValidNativeTools_ACU(opts.tools) ? { tools: opts.tools } : {}),
    ...(opts.toolChoice !== undefined && opts.toolChoice !== null && (typeof opts.toolChoice === 'string' || typeof opts.toolChoice === 'object')
      ? { tool_choice: opts.toolChoice }
      : {}),
  };

  const sendChannel_ACU = normalizeApiSendChannel_ACU(effectiveApiConfig.sendChannel);
  if (sendChannel_ACU === 'direct') markDirectSendBody_ACU(body);

  logDebug_ACU(`[API] 构建请求体: channel=${sendChannel_ACU}, model=${model}, reasoning_effort=${'reasoning_effort' in body ? String(body.reasoning_effort) : '(auto 省略)'}, stream=${body.stream}, temperature=${body.temperature}, max_tokens=${body.max_tokens}, exclude=${body.custom_exclude_body ? '有' : '无'}`);
  if (isDebugLogEnabled()) {
    try {
      const toStore: any = JSON.parse(JSON.stringify(body));
      if (toStore.custom_include_headers) {
        toStore.custom_include_headers = redactSensitiveApiHeadersForDebug_ACU(toStore.custom_include_headers);
      }
      if (toStore.custom_include_body) {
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

export async function postChatCompletion_ACU(body: unknown, signal?: AbortSignal | null): Promise<string | null> {
    let res: Response;
    try {
        res = await sendChatCompletionBody_ACU(body, signal);
    } catch (e: any) {
        logWarn_ACU(`[postChatCompletion] 网络请求失败: ${String(e?.message || e?.name || 'unknown')}`, { aborted: e?.name === 'AbortError' || String(e?.message || '').toLowerCase().includes('aborted') });
        throw e;
    }
    if (!res.ok) {
        const errTxt = sanitizeUpstreamErrorBodyForDisplay_ACU(await res.text());
        throw new AgentApiHttpError_ACU(res.status, `API请求失败: ${res.status} ${errTxt}`);
    }
    const requestWantsStream = (body as any)?.stream === true;
    return handleApiResponse_ACU(res, requestWantsStream);
}

export interface ChatCompletionTurn_ACU {
    content: string;
    toolCalls: Array<{ name: string; arguments: string }>;
}

export function parseNonStreamChatTurn_ACU(data: unknown): ChatCompletionTurn_ACU | null {
    const message = (data as any)?.choices?.[0]?.message;
    const fallbackContent = typeof (data as any)?.content === 'string'
      ? (data as any).content
      : (typeof data === 'string' ? data : '');
    const content = typeof message?.content === 'string' ? message.content : fallbackContent;
    const rawCalls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
    const toolCalls: Array<{ name: string; arguments: string }> = [];
    for (const call of rawCalls) {
        const fn = (call as any)?.function;
        if (!fn || typeof fn.name !== 'string' || !fn.name) continue;
        const args = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {});
        toolCalls.push({ name: fn.name, arguments: args });
    }
    if (!content && toolCalls.length === 0) return null;
    return { content, toolCalls };
}

export async function postChatCompletionTurn_ACU(body: unknown, signal?: AbortSignal | null, onUsage?: (usage: AiUsageMetadata_ACU) => void): Promise<ChatCompletionTurn_ACU | null> {
    let res: Response;
    try {
        res = await sendChatCompletionBody_ACU(body, signal);
    } catch (e: any) {
        logWarn_ACU(`[postChatCompletionTurn] 网络请求失败: ${String(e?.message || e?.name || 'unknown')}`, { aborted: e?.name === 'AbortError' || String(e?.message || '').toLowerCase().includes('aborted') });
        throw e;
    }
    if (!res.ok) {
        const errTxt = sanitizeUpstreamErrorBodyForDisplay_ACU(await res.text());
        throw new AgentApiHttpError_ACU(res.status, `API请求失败: ${res.status} ${errTxt}`);
    }
    let data: unknown;
    try {
        data = await res.json();
    } catch (e: any) {
        if (e?.name === 'AbortError') throw e;
        logWarn_ACU('[postChatCompletionTurn] Failed to parse response:', e);
        return null;
    }
    const turnUsage = extractAiUsageMetadata_ACU((data as any)?.usage);
    if (turnUsage && onUsage) {
        try { onUsage(turnUsage); } catch {  }
    }
    return parseNonStreamChatTurn_ACU(data);
}

export async function callApiWithPlotPreset_ACU(messages: any[], presetName?: string, abortSignal: AbortSignal | null = null) {
    const effectivePresetName = String(presetName !== undefined ? presetName : (settings_ACU.plotApiPreset || '')).trim();
    const apiPresetConfig = getApiConfigByPreset_ACU(effectivePresetName);
    const effectiveApiMode = apiPresetConfig.apiMode ?? settings_ACU.apiMode;
    const effectiveApiConfig = apiPresetConfig.apiConfig || settings_ACU.apiConfig || {};


    logDebug_ACU(`[剧情推进] 任务级API调用，预设: ${effectivePresetName || '当前配置'}, 模式: ${effectiveApiMode}`);

    if (!effectiveApiConfig.url || !effectiveApiConfig.model) {
        throw new Error('自定义API的URL或模型未配置。');
    }

    const requestBody = buildCustomApiRequestBody_ACU(messages, effectiveApiConfig, { nonPrefillSupport: apiPresetConfig.nonPrefillSupport, sessionNamespace: 'plot' });

    if (apiPresetConfig.publicServiceMode) {
        await acquirePresetRateLimitSlot_ACU(effectivePresetName || '_current_config', { signal: abortSignal });
    }

    const content = await postChatCompletion_ACU(requestBody, abortSignal);
    if (content) {
        return content.trim();
    }

    throw new Error(`API调用返回无效响应`);
}

export function getApiConfigByPreset_ACU(presetName: string) {
    const resolved = resolveApiConfigByPreset_ACU(presetName);
    return {
      apiMode: resolved.apiMode,
      apiConfig: resolved.apiConfig,
      tavernProfile: resolved.tavernProfile,
      nonPrefillSupport: resolved.nonPrefillSupport,
      publicServiceMode: resolved.publicServiceMode,
      jsonFormatOutput: resolved.jsonFormatOutput,
    };
}

export async function callAIWithPreset_ACU(messages: any[], presetName: string = '', maxTokensOverride?: number, signal?: AbortSignal | null, options?: { needsJsonFormat?: boolean; sessionNamespace?: string }): Promise<string | null> {
    if (!Array.isArray(messages) || messages.length === 0) {
        logWarn_ACU('[callAIWithPreset] messages 必须是非空数组');
        return null;
    }

    const apiPresetConfig = getApiConfigByPreset_ACU(presetName);
    const effectiveApiMode = apiPresetConfig.apiMode;
    const effectiveApiConfig = apiPresetConfig.apiConfig || {} as any;
    const maxTokensOverrideSafe = typeof maxTokensOverride === 'number' && Number.isFinite(maxTokensOverride) && maxTokensOverride > 0
        ? maxTokensOverride
        : undefined;
    const maxTokens = maxTokensOverrideSafe ?? effectiveApiConfig.max_tokens ?? effectiveApiConfig.maxTokens ?? 4096;


    logDebug_ACU(`[callAIWithPreset] 调用 AI，消息数=${messages.length}，预设=${presetName || '当前配置'}，模式=${effectiveApiMode}`);

    if (!effectiveApiConfig.url || !effectiveApiConfig.model) {
        throw new Error('自定义API的URL或模型未配置。');
    }

    const body = buildCustomApiRequestBody_ACU(messages, effectiveApiConfig, { maxTokens, stripModelPrefix: false, nonPrefillSupport: apiPresetConfig.nonPrefillSupport, ...(options?.needsJsonFormat === true && apiPresetConfig.jsonFormatOutput === true ? { responseFormat: JSON_OBJECT_RESPONSE_FORMAT_ACU } : {}), ...(options?.sessionNamespace ? { sessionNamespace: options.sessionNamespace } : {}) });

    if (apiPresetConfig.publicServiceMode) {
        await acquirePresetRateLimitSlot_ACU(presetName || '_current_config', { signal });
    }

    const content = await postChatCompletion_ACU(body, signal);
    return content ? content.trim() : null;
}

export interface ApiConnectionTestResult_ACU {
    ok: boolean;
    elapsedMs: number;
    reply?: string;
    note?: string;
    status?: number;
    error?: string;
}

const API_CONNECTION_TEST_TIMEOUT_MS_ACU = 60_000;
const API_CONNECTION_TEST_MAX_TOKENS_ACU = 1024;

export async function testApiConnection_ACU(
    apiConfig: any,
    options?: { nonPrefillSupport?: boolean; timeoutMs?: number },
): Promise<ApiConnectionTestResult_ACU> {
    const startedAt = Date.now();
    const elapsed = () => Date.now() - startedAt;
    if (!apiConfig?.url || !String(apiConfig.url).trim()) return { ok: false, elapsedMs: 0, error: '请先填写端点（基础 URL）。' };
    if (!apiConfig?.model || !String(apiConfig.model).trim()) return { ok: false, elapsedMs: 0, error: '请先填写模型名。' };
    const timeoutMs = options?.timeoutMs ?? API_CONNECTION_TEST_TIMEOUT_MS_ACU;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const presetMaxTokens = Number(apiConfig.max_tokens ?? apiConfig.maxTokens);
        const maxTokens = Number.isFinite(presetMaxTokens) && presetMaxTokens > 0
            ? Math.min(presetMaxTokens, API_CONNECTION_TEST_MAX_TOKENS_ACU)
            : API_CONNECTION_TEST_MAX_TOKENS_ACU;
        const body = buildCustomApiRequestBody_ACU(
            [{ role: 'user', content: '这是一条连接测试，请只回复「连接成功」。' }],
            apiConfig,
            { maxTokens, stripModelPrefix: false, nonPrefillSupport: options?.nonPrefillSupport === true },
        );
        const content = await postChatCompletion_ACU(body, controller.signal);
        const reply = typeof content === 'string' ? content.trim() : '';
        return reply
            ? { ok: true, elapsedMs: elapsed(), reply }
            : { ok: true, elapsedMs: elapsed(), reply: '', note: '已接通，但模型没有返回正文（思考可能占满了回复长度，或模型只返回了思考内容）。' };
    } catch (error: any) {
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
    }
}

export interface ResolvedPresetCallLifecycle_ACU {
    beforeMainApiCall?: () => void;
    afterMainApiCall?: () => void;
    onUsage?: (usage: AiUsageMetadata_ACU) => void;
}

export interface ResolvedPresetCallExtras_ACU {
    promptCacheKey?: string;
    minOutputTokens?: number;
    needsJsonFormat?: boolean;
    sessionNamespace?: string;
}

function assertNotAborted_ACU(signal?: AbortSignal | null): void {
  if (signal?.aborted) {
    const err = new Error('请求已取消');
    (err as any).name = 'AbortError';
    throw err;
  }
}

const INTERNAL_AI_FETCH_TIMEOUT_MS_ACU = 120_000;
const INTERNAL_AI_NON_STREAM_MIN_TOKENS_PER_SECOND_ACU = 20;

function resolveNonStreamTimeoutMs_ACU(maxTokens: number): number {
  const budget = Number.isFinite(maxTokens) && maxTokens > 0
    ? Math.ceil(maxTokens / INTERNAL_AI_NON_STREAM_MIN_TOKENS_PER_SECOND_ACU) * 1000
    : 0;
  return Math.max(INTERNAL_AI_FETCH_TIMEOUT_MS_ACU, budget);
}

function attachTimeoutAndExternalAbort_ACU(controller: AbortController, external?: AbortSignal | null): () => void {
  if (!external) return () => {};
  if (external.aborted) {
    controller.abort();
    return () => {};
  }
  if (typeof (external as any).addEventListener !== 'function') return () => {};
  const onExternalAbort = () => controller.abort();
  (external as any).addEventListener('abort', onExternalAbort, { once: true });
  return () => {
    try { (external as any).removeEventListener?.('abort', onExternalAbort); } catch {  }
  };
}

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
        try { lifecycle.onUsage(usage); } catch {  }
    };
    const apiConfig = resolved.apiConfig || {};
    const presetMaxTokens = apiConfig.max_tokens ?? apiConfig.maxTokens ?? 4096;
    const outputTokenFloor = Number.isFinite(extras?.minOutputTokens) ? Math.max(0, Math.trunc(extras!.minOutputTokens!)) : 0;
    const maxTokens = Math.max(presetMaxTokens, outputTokenFloor);
    if (!apiConfig.url || !apiConfig.model) {
        throw new Error('自定义 API 的 URL 或模型未配置。');
    }
    const body = buildCustomApiRequestBody_ACU(messages, apiConfig, {
        maxTokens,
        stripModelPrefix: false,
        nonPrefillSupport: resolved.nonPrefillSupport,
        promptCacheKey: extras?.promptCacheKey,
        ...(extras?.sessionNamespace ? { sessionNamespace: extras.sessionNamespace } : {}),
        includeStreamUsage: !!lifecycle?.onUsage,
        ...(extras?.needsJsonFormat === true && resolved.jsonFormatOutput === true ? { responseFormat: JSON_OBJECT_RESPONSE_FORMAT_ACU } : {}),
    });
    if (resolved.publicServiceMode) {
        await acquirePresetRateLimitSlot_ACU(resolved.presetName || '_current_config', { signal });
    }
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
            const timeout = new Error(`内部 AI 请求超时（${timeoutMs / 1000}s 无响应），已中断。`);
            timeout.name = 'TimeoutError';
            throw timeout;
        }
        throw error;
      }
      try {
        if (!response.ok) {
            const errTxt = sanitizeUpstreamErrorBodyForDisplay_ACU(await response.text());
            throw new AgentApiHttpError_ACU(response.status, `API 请求失败: ${response.status} ${errTxt}`);
        }
        assertNotAborted_ACU(signal);
        armTimeout(INTERNAL_AI_FETCH_TIMEOUT_MS_ACU);
        const content = await handleApiResponse_ACU(response, requestWantsStream, lifecycle?.onUsage, {
          onProgress: () => armTimeout(INTERNAL_AI_FETCH_TIMEOUT_MS_ACU),
        });
        return typeof content === 'string' && content.trim() ? content.trim() : null;
      } catch (error: any) {
        if (error?.name === 'AbortError' && signal?.aborted) {
          const cancelled = new Error('请求已取消');
          cancelled.name = 'AbortError';
          throw cancelled;
        }
        if (error?.name === 'AbortError' && timeoutController.signal.aborted) {
            const timeout = new Error(`内部 AI 请求超时（${timeoutMs / 1000}s 未收到新数据），已中断。`);
            timeout.name = 'TimeoutError';
            throw timeout;
        }
        throw error;
      }
    } finally {
      clearTimeout(timeoutTimer);
      detachExternalAbort();
    }
}

