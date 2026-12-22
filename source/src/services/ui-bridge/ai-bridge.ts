/**
 * UI bridge for AI services: API call log viewing, API preset extra prompts,
 * connection testing, model-list probing, table-fill prompt defaults, and
 * OpenCode Go usage. All stateful work delegates to vNext `services/ai`,
 * `services/table`, and `data/gateways/ai-gateway`.
 */

import {
  API_CALL_LOG_PERSIST_LIMIT_OPTIONS,
  type ApiCallLogPersistLimit,
} from '../../core/constants';
import {
  EXTRA_PROMPT_KINDS,
  EXTRA_PROMPT_TARGET_KEYS,
  type AiTokenUsage,
  type ApiCallChannel,
  type ApiCallLogEntry,
  type ApiCallStatus,
  type ApiConfig,
  type ApiConnectionTestResult,
  type ExtraPromptKind,
  type ExtraPromptTarget,
  type ExtraPromptsConfig,
  type FetchModelsResult,
} from '../../core/types/ai';
import { maskSensitiveText } from '../../core/utils/logger';
import { sha256Hex } from '../../core/utils/sha256';
import {
  extractProviderError,
  getHostRequestHeaders,
  type DirectApiProtocol,
} from '../../data/gateways/ai-gateway';
import {
  AiClient,
  isOpencodeGoEndpoint,
  usesGoogleGeminiApiKey,
  withOpencodeSessionHeader,
} from '../ai/ai-client';
import {
  createDefaultExtraPromptsConfig,
  normalizeExtraPromptsConfig,
} from '../ai/api-presets';
import { apiCallLogger } from '../ai/call-logger';
import { applyTableFillToolPromptSegments } from '../ai/tool-runner';
import { assertSafeHttpEndpoint } from '../assistant/support-assistant';

// ── Types & constants ──────────────────────────────────────────────────────

export const API_CALL_LOG_PERSIST_LIMIT_OPTIONS_ACU = API_CALL_LOG_PERSIST_LIMIT_OPTIONS;
export type ApiCallLogPersistLimit_ACU = ApiCallLogPersistLimit;
export type ApiCallChannel_ACU = ApiCallChannel;
export type ApiCallStatus_ACU = ApiCallStatus;
export type ApiCallUsage_ACU = AiTokenUsage;
export type AiUsageMetadata_ACU = AiTokenUsage;
export type ApiCallLogEntry_ACU = ApiCallLogEntry;
export type ApiConnectionTestResult_ACU = ApiConnectionTestResult;

export const EXTRA_PROMPT_KIND_KEYS_ACU = EXTRA_PROMPT_KINDS;
export type ExtraPromptKind_ACU = ExtraPromptKind;
export type ExtraPromptsConfig_ACU = ExtraPromptsConfig;
export const SCOPE_GUARD_TARGET_KEYS_ACU = EXTRA_PROMPT_TARGET_KEYS;
export type ScopeGuardTarget_ACU = ExtraPromptTarget;

// ── API call log viewer ────────────────────────────────────────────────────

export function getAllApiCallLogs_ACU(): ApiCallLogEntry_ACU[] {
  return apiCallLogger.listEntries();
}

export function getApiCallLogCapacity_ACU(): number {
  return apiCallLogger.capacity;
}

export function getApiCallLogPersistLimit_ACU(): ApiCallLogPersistLimit_ACU {
  return apiCallLogger.getPersistLimit();
}

export function setApiCallLogPersistLimit_ACU(limit: unknown): ApiCallLogPersistLimit_ACU {
  return apiCallLogger.setPersistLimit(limit);
}

export function clearApiCallLogs_ACU(): void {
  apiCallLogger.clearEntries();
}

export function hydrateApiCallLogs_ACU(): Promise<void> {
  return apiCallLogger.hydrate();
}

export function subscribeApiCallLogs_ACU(callback: () => void): () => void {
  return apiCallLogger.subscribe(callback);
}

// ── Extra prompts ──────────────────────────────────────────────────────────

export function createDefaultExtraPromptsConfig_ACU(): ExtraPromptsConfig_ACU {
  return createDefaultExtraPromptsConfig();
}

export function normalizeExtraPromptsConfig_ACU(raw: unknown): ExtraPromptsConfig_ACU {
  return normalizeExtraPromptsConfig(raw);
}

// ── Table-fill default prompt ──────────────────────────────────────────────

export function buildTableFillDefaultPromptSegments_ACU(segments: any[], toolEnabled: boolean): any[] {
  if (!Array.isArray(segments)) return segments;
  return applyTableFillToolPromptSegments(segments, toolEnabled);
}

// ── Connection test ────────────────────────────────────────────────────────

let defaultAiClient: AiClient | null = null;

function getDefaultAiClient(): AiClient {
  if (!defaultAiClient) defaultAiClient = new AiClient();
  return defaultAiClient;
}

export function testApiConnection_ACU(
  apiConfig: Partial<ApiConfig>,
  options?: { nonPrefillSupport?: boolean; timeoutMs?: number; signal?: AbortSignal },
): Promise<ApiConnectionTestResult_ACU> {
  return getDefaultAiClient().testConnection(apiConfig, options);
}

// ── OpenCode Go usage ──────────────────────────────────────────────────────

export interface OpencodeGoUsageMeter_ACU {
  percent: number;
  limited: boolean;
  resetsAt: number;
}

export interface OpencodeGoUsage_ACU {
  rolling: OpencodeGoUsageMeter_ACU;
  weekly: OpencodeGoUsageMeter_ACU;
  monthly: OpencodeGoUsageMeter_ACU;
}

const OPENCODE_GO_USAGE_TIMEOUT_MS = 15_000;

export function opencodeGoUsageUrl_ACU(endpointUrl: unknown): string | null {
  if (!isOpencodeGoEndpoint(endpointUrl)) return null;
  const parsed = new URL(String(endpointUrl));
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'opencode.ai' || parsed.port || parsed.username || parsed.password) {
    return null;
  }
  return `${parsed.origin}/inference/go/v1/usage`;
}

function parseOpencodeGoMeter(raw: any): OpencodeGoUsageMeter_ACU | null {
  const percent = Number(raw?.percent);
  const resetsAt = Date.parse(String(raw?.resetsAt ?? ''));
  if (!Number.isFinite(percent) || !Number.isFinite(resetsAt)) return null;
  return { percent, limited: raw?.status === 'rate-limited', resetsAt };
}

export async function fetchOpencodeGoUsage_ACU(
  endpointUrl: string,
  apiKey: string,
  signal?: AbortSignal,
): Promise<OpencodeGoUsage_ACU> {
  const url = opencodeGoUsageUrl_ACU(endpointUrl);
  if (!url) throw new Error('不是 OpenCode Go 端点');

  const controller = new AbortController();
  let reason = '';
  const abortWith = (text: string): void => {
    if (!reason) reason = text;
    controller.abort();
  };
  const aborted = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener('abort', () => reject(new Error(reason || '已取消')), { once: true });
  });
  const timer = setTimeout(() => abortWith('超时未响应'), OPENCODE_GO_USAGE_TIMEOUT_MS);
  const onExternalAbort = (): void => abortWith('已取消');
  if (signal?.aborted) onExternalAbort();
  signal?.addEventListener('abort', onExternalAbort, { once: true });

  const read = async (): Promise<OpencodeGoUsage_ACU> => {
    const response = await fetch(url, {
      method: 'GET',
      credentials: 'omit',
      redirect: 'error',
      signal: controller.signal,
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    });
    if (response.status === 401) throw new Error('API 密钥无效');
    if (response.status === 403) throw new Error('这个密钥所在的账号没有订阅 OpenCode Go');
    if (!response.ok) throw new Error(`查询失败（HTTP ${response.status}）`);
    const body: any = await response.json().catch((): null => null);
    const rolling = parseOpencodeGoMeter(body?.usage?.rolling);
    const weekly = parseOpencodeGoMeter(body?.usage?.weekly);
    const monthly = parseOpencodeGoMeter(body?.usage?.monthly);
    if (!rolling || !weekly || !monthly) throw new Error('返回格式无法识别，接口可能已变更');
    return { rolling, weekly, monthly };
  };

  try {
    return await Promise.race([read(), aborted]);
  } catch (error) {
    if (reason) throw new Error(reason);
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onExternalAbort);
  }
}

// ── Model-list probing ─────────────────────────────────────────────────────

const MODEL_LIST_TTL_MS = 5 * 60 * 1000;
const MODEL_LIST_FAIL_TTL_MS = 30 * 1000;
const MODEL_LIST_CACHE_CAP = 50;
const MODEL_PROBE_TIMEOUT_MS = 15_000;

const CUSTOM_API_FORMAT_WHITELIST: readonly string[] = [
  'openai_compat',
  'openai_responses',
  'claude_messages',
  'gemini_interactions',
  'gemini_generate_content',
];

interface ModelListCacheEntry {
  at: number;
  result: FetchModelsResult;
}

const modelListCache = new Map<string, ModelListCacheEntry>();
const modelListInflight = new Map<string, Promise<FetchModelsResult>>();

export function normalizeStatusCustomApiFormat_ACU(value: unknown): string {
  const raw = String(value ?? '').trim();
  return CUSTOM_API_FORMAT_WHITELIST.includes(raw) ? raw : '';
}

export function __clearModelListCacheForTests_ACU(): void {
  modelListCache.clear();
  modelListInflight.clear();
}

function cloneModelsResult(result: FetchModelsResult): FetchModelsResult {
  return { ...result, models: result.models ? [...result.models] : undefined };
}

function modelListCacheKey(
  apiUrl: string,
  apiKey: string,
  customApiFormat: string | undefined,
  sendChannel: 'direct' | 'tavern',
): string {
  const url = String(apiUrl || '').trim().replace(/\/+$/, '').toLowerCase();
  return `${url}\n${normalizeStatusCustomApiFormat_ACU(customApiFormat)}\n${sha256Hex(String(apiKey || ''))}${sendChannel === 'direct' ? '\ndirect' : ''}`;
}

/** Cached model-list probe (success 5min / failure 30s, inflight dedupe, `force` bypasses cache). */
export async function fetchAvailableModels_ACU(
  apiUrl: string,
  apiKey: string,
  customApiFormat?: string,
  options?: { force?: boolean; sendChannel?: 'direct' | 'tavern' },
): Promise<FetchModelsResult> {
  if (!apiUrl) return { success: false, error: '请输入API基础URL。' };
  const sendChannel = options?.sendChannel === 'direct' ? 'direct' : 'tavern';
  const key = modelListCacheKey(apiUrl, apiKey, customApiFormat, sendChannel);
  const now = Date.now();
  const hit = options?.force ? undefined : modelListCache.get(key);
  if (hit && now - hit.at < (hit.result.success ? MODEL_LIST_TTL_MS : MODEL_LIST_FAIL_TTL_MS)) {
    return cloneModelsResult(hit.result);
  }
  const inflight = options?.force ? undefined : modelListInflight.get(key);
  if (inflight) return inflight.then(cloneModelsResult);

  const pending = fetchAvailableModelsUncached(apiUrl, apiKey, customApiFormat, sendChannel).then(
    (result) => {
      if (modelListInflight.get(key) !== pending) return cloneModelsResult(result);
      modelListCache.set(key, { at: Date.now(), result });
      if (modelListCache.size > MODEL_LIST_CACHE_CAP) {
        const oldest = modelListCache.keys().next();
        if (!oldest.done) modelListCache.delete(oldest.value);
      }
      modelListInflight.delete(key);
      return cloneModelsResult(result);
    },
    (error) => {
      if (modelListInflight.get(key) === pending) modelListInflight.delete(key);
      throw error;
    },
  );
  modelListInflight.set(key, pending);
  return pending;
}

function isProbeAbort(error: any): boolean {
  return error?.name === 'AbortError' || /abort/i.test(String(error?.message || ''));
}

function probeTimeoutResult(): FetchModelsResult {
  return {
    success: false,
    error: `API 端点状态检查超时：${MODEL_PROBE_TIMEOUT_MS / 1000} 秒内无响应，请检查端点地址与网络后重试。（若 TauriTavern 弹出了「允许连接到自定义端点？」授权窗，等待授权同样计入这段时间——请先在弹窗中点击「信任并连接」再重试）`,
  };
}

function stripTrailingSlashes(url: string): string {
  return String(url ?? '').trim().replace(/\/+$/, '');
}

function appendGoogleApiPath(base: string, suffix: string): string {
  const root = stripTrailingSlashes(base);
  const path = suffix.replace(/^\/+/, '');
  return /\/v1(?:beta)?$/i.test(root) ? `${root}/${path}` : `${root}/v1beta/${path}`;
}

function parseModelHeaderLines(raw: string): Array<[string, string]> {
  const headers: Array<[string, string]> = [];
  for (const line of String(raw || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const colon = line.indexOf(':');
    if (colon < 1) throw new Error(`附加请求标头格式无效（应为 Header: Value）：${line.trim().slice(0, 40)}`);
    headers.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()]);
  }
  return headers;
}

function resolveDirectModelFormat(value: unknown): DirectApiProtocol {
  const normalized = normalizeStatusCustomApiFormat_ACU(value);
  return (normalized || 'openai_compat') as DirectApiProtocol;
}

function buildDirectModelListRequest(
  apiUrl: string,
  apiKey: string,
  format: DirectApiProtocol,
  extraHeaders: string,
): { url: string; headers: Array<[string, string]> } {
  const url = format === 'gemini_interactions' || format === 'gemini_generate_content'
    ? appendGoogleApiPath(apiUrl, 'models')
    : `${stripTrailingSlashes(apiUrl)}/models`;
  const headers: Array<[string, string]> = [['Accept', 'application/json']];
  if (format === 'claude_messages') {
    headers.push(['anthropic-version', '2023-06-01'], ['anthropic-dangerous-direct-browser-access', 'true']);
    if (apiKey) headers.push(['x-api-key', apiKey]);
  } else if ((format === 'gemini_interactions' || format === 'gemini_generate_content') && apiKey) {
    headers.push(['x-goog-api-key', apiKey]);
  }
  headers.push(...parseModelHeaderLines(extraHeaders));
  return { url, headers: [...new Map(headers.map((header) => [header[0].toLowerCase(), header])).values()] };
}

function directUnreachableHint(url: string, reason: string): string {
  let host = url;
  try { host = new URL(url).host; } catch { /* keep raw endpoint */ }
  return `数据库直接发送连不上 ${host}：${reason || '网络错误'}。多半是该服务商不允许网页直接访问（跨域），可在 API 预设里改回「经酒馆转接发送」。`;
}

async function fetchAvailableModelsUncached(
  apiUrl: string,
  apiKey: string,
  customApiFormat: string | undefined,
  sendChannel: 'direct' | 'tavern',
): Promise<FetchModelsResult> {
  if (!apiUrl) return { success: false, error: '请输入API基础URL。' };
  try {
    assertSafeHttpEndpoint(apiUrl);
  } catch (error: any) {
    const reason = String(error?.message || '端点地址不安全。');
    const protocolHint = /协议|仅支持 http/i.test(reason)
      ? '请使用完整的 http(s):// 地址（不支持协议相对 URL 与非 http(s) 协议）。'
      : '';
    return { success: false, error: protocolHint ? `${reason} ${protocolHint}` : reason };
  }

  const statusUrl = '/api/backends/chat-completions/status';
  const sanitizedKey = String(apiKey || '').replace(/[\r\n\0]+/g, '').trim();
  const formatForStatus = normalizeStatusCustomApiFormat_ACU(customApiFormat);
  const directFormat = resolveDirectModelFormat(customApiFormat);
  const needsBearer = sendChannel !== 'direct' || !usesGoogleGeminiApiKey(apiUrl, directFormat);
  const body = {
    reverse_proxy: apiUrl,
    proxy_password: sanitizedKey,
    chat_completion_source: 'custom',
    custom_api_format: formatForStatus,
    custom_url: sanitizedKey ? '' : apiUrl,
    custom_include_headers: withOpencodeSessionHeader(
      sanitizedKey && needsBearer ? `Authorization: Bearer ${sanitizedKey}` : '',
      apiUrl,
    ),
  };

  const controller = new AbortController();
  const probeTimer = setTimeout(() => controller.abort(), MODEL_PROBE_TIMEOUT_MS);
  let response: Response;
  let direct: { url: string; headers: Array<[string, string]> } | null = null;
  let logId: number | undefined;
  try {
    direct = sendChannel === 'direct'
      ? buildDirectModelListRequest(apiUrl, sanitizedKey, directFormat, body.custom_include_headers)
      : null;
    logId = apiCallLogger.recordStart({
      channel: sendChannel,
      kind: 'models',
      source: '拉取模型',
      format: formatForStatus || 'openai_compat',
      stream: false,
      method: direct ? 'GET' : 'POST',
      url: direct ? direct.url : apiUrl,
      ...(direct ? {} : { proxyPath: statusUrl }),
      requestHeaders: direct ? direct.headers : body.custom_include_headers,
      ...(direct ? {} : { requestBody: body }),
    });
    response = direct
      ? await fetch(direct.url, {
        method: 'GET',
        redirect: 'error',
        credentials: 'omit',
        headers: new Headers(direct.headers),
        signal: controller.signal,
      })
      : await fetch(statusUrl, {
        method: 'POST',
        redirect: 'error',
        headers: { ...getHostRequestHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
  } catch (error: any) {
    clearTimeout(probeTimer);
    if (sendChannel === 'direct' && !isProbeAbort(error)) {
      const errMsg = direct
        ? directUnreachableHint(direct.url, String(error?.message || error))
        : String(error?.message || error);
      if (logId === undefined) {
        logId = apiCallLogger.recordStart({
          channel: sendChannel,
          kind: 'models',
          source: '拉取模型',
          format: formatForStatus || 'openai_compat',
          stream: false,
          method: 'GET',
          url: apiUrl,
        });
      }
      apiCallLogger.recordError(logId, { status: 'error', error: errMsg });
      return { success: false, error: errMsg };
    }
    if (isProbeAbort(error)) {
      const timeout = probeTimeoutResult();
      apiCallLogger.recordError(logId, { status: 'error', error: timeout.error });
      return timeout;
    }
    apiCallLogger.recordError(logId, { status: 'error', error: String(error?.message || error || '网络请求失败') });
    throw error;
  }

  try {
    if (!response.ok) {
      const errorText = maskSensitiveText(await response.text());
      const status = response.status;
      let errorMessage = `API端点状态检查失败: ${status} ${response.statusText}.`;
      try {
        const errorJson = JSON.parse(errorText);
        const detailText = typeof errorJson?.error === 'string'
          ? errorJson.error
          : (typeof errorJson?.error?.message === 'string'
            ? errorJson.error.message
            : (typeof errorJson?.message === 'string' ? errorJson.message : errorText));
        errorMessage += ` 详情: ${String(detailText).slice(0, 300)}`;
      } catch {
        errorMessage += ` 详情: ${errorText}`;
      }
      if (status === 401) {
        errorMessage += ' 请检查 API Key 是否正确、完整且未过期（401 unauthorized：API Key 无效）。';
      } else if (status === 404) {
        errorMessage += ' 请检查接口地址是否完整、模型名是否存在（404 not found：模型不存在或地址错误，可点「拉取模型列表」重选）。';
      }
      apiCallLogger.recordError(logId, { status: 'error', httpStatus: status, responseRawText: errorText, error: errorMessage });
      return { success: false, error: errorMessage };
    }

    const data = await response.json();
    const providerError = extractProviderError(data);
    if (providerError) {
      const providerMessage = `API请求失败: ${maskSensitiveText(providerError.message)}`;
      apiCallLogger.recordError(logId, { status: 'error', httpStatus: response.status, error: providerMessage });
      return { success: false, error: providerMessage };
    }

    let rawDataJson: string | undefined;
    try { rawDataJson = JSON.stringify(data, null, 2); } catch { /* ignore */ }

    if (data && data.cancelled === true) {
      const cancelledMsg = '已取消连接自定义端点。请在 TauriTavern 弹出的「允许连接到自定义端点？」授权窗中点击「信任并连接」后重试。';
      apiCallLogger.recordError(logId, {
        status: 'aborted',
        httpStatus: response.status,
        responseRawText: rawDataJson,
        error: cancelledMsg,
      });
      return { success: false, error: cancelledMsg };
    }

    let modelsList: any[] = [];
    if (data && data.models && Array.isArray(data.models)) modelsList = data.models;
    else if (data && data.data && Array.isArray(data.data)) modelsList = data.data;
    else if (Array.isArray(data)) modelsList = data;

    const modelNames = modelsList
      .map((model: any) => (
        typeof model === 'string'
          ? model
          : (model?.id ?? (typeof model?.name === 'string' ? model.name.replace(/^models\//, '') : undefined))
      ))
      .filter((name: unknown): name is string => Boolean(name));

    if (modelNames.length === 0) {
      const emptyMsg = '未能解析模型数据或列表为空。';
      apiCallLogger.recordError(logId, {
        status: 'error',
        httpStatus: response.status,
        responseRawText: rawDataJson,
        error: emptyMsg,
      });
      return { success: false, error: emptyMsg };
    }

    const previewList = modelNames.slice(0, 20).join(', ')
      + (modelNames.length > 20 ? ` …（共 ${modelNames.length} 个）` : '');
    apiCallLogger.recordSuccess(logId, {
      httpStatus: response.status,
      responseText: `获取到 ${modelNames.length} 个模型：${previewList}`,
      responseRawText: rawDataJson,
    });
    return { success: true, models: modelNames };
  } catch (bodyError: any) {
    if (isProbeAbort(bodyError)) {
      const timeout = probeTimeoutResult();
      apiCallLogger.recordError(logId, { status: 'error', httpStatus: response.status, error: timeout.error });
      return timeout;
    }
    apiCallLogger.recordError(logId, {
      status: 'error',
      httpStatus: response.status,
      error: String(bodyError?.message || bodyError || '解析模型列表失败'),
    });
    throw bodyError;
  } finally {
    clearTimeout(probeTimer);
  }
}
