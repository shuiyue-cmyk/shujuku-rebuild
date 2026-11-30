
export {
    getConnectionManagerProfiles_ACU,
    getHostRequestHeaders_ACU,
} from '../../data/gateways/ai-gateway';

import { getHostRequestHeaders_ACU as _getHeaders } from '../../data/gateways/ai-gateway';
import { withOpencodeSessionHeader_ACU } from './api-call';
export { testApiConnection_ACU, type ApiConnectionTestResult_ACU } from './api-call';
import { buildDirectModelListRequest_ACU, directUnreachableHint_ACU } from './direct-send';
import type { ApiSendChannel_ACU } from '../settings/api-preset-service';
import { hashUserInput_ACU, logDebug_ACU } from '../../shared/utils';
import { maskSensitiveText_ACU } from '../../shared/log-buffer';


export interface FetchModelsResult {
    success: boolean;
    models?: string[];
    error?: string;
}

const CUSTOM_API_FORMAT_WHITELIST_ACU: readonly string[] = ['openai_compat', 'openai_responses', 'claude_messages', 'gemini_interactions', 'gemini_generate_content'];

const MODEL_PROBE_TIMEOUT_MS_ACU = 15000;

export function normalizeStatusCustomApiFormat_ACU(value: unknown): string {
    const raw = String(value ?? '').trim();
    return CUSTOM_API_FORMAT_WHITELIST_ACU.includes(raw) ? raw : '';
}

const MODEL_LIST_TTL_MS_ACU = 5 * 60 * 1000;
const MODEL_LIST_FAIL_TTL_MS_ACU = 30 * 1000;
const MODEL_LIST_CACHE_CAP_ACU = 50;
interface ModelListCacheEntry_ACU { at: number; result: FetchModelsResult; }
const modelListCache_ACU = new Map<string, ModelListCacheEntry_ACU>();
const modelListInflight_ACU = new Map<string, Promise<FetchModelsResult>>();

function modelListCacheKey_ACU(apiUrl: string, apiKey: string, customApiFormat?: string, sendChannel?: ApiSendChannel_ACU): string {
    const url = String(apiUrl || '').trim().replace(/\/+$/, '').toLowerCase();
    return `${url}\n${normalizeStatusCustomApiFormat_ACU(customApiFormat)}\n${hashUserInput_ACU(String(apiKey || ''))}${sendChannel === 'direct' ? '\ndirect' : ''}`;
}

function cloneModelsResult_ACU(result: FetchModelsResult): FetchModelsResult {
    return { ...result, models: result.models ? [...result.models] : undefined };
}

export async function fetchAvailableModels_ACU(apiUrl: string, apiKey: string, customApiFormat?: string, options?: { force?: boolean; sendChannel?: ApiSendChannel_ACU }): Promise<FetchModelsResult> {
    if (!apiUrl) {
        return { success: false, error: '请输入API基础URL。' };
    }
    const sendChannel: ApiSendChannel_ACU = options?.sendChannel === 'direct' ? 'direct' : 'tavern';
    const key = modelListCacheKey_ACU(apiUrl, apiKey, customApiFormat, sendChannel);
    const now = Date.now();
    const hit = options?.force ? undefined : modelListCache_ACU.get(key);
    if (hit && now - hit.at < (hit.result.success ? MODEL_LIST_TTL_MS_ACU : MODEL_LIST_FAIL_TTL_MS_ACU)) {
        return cloneModelsResult_ACU(hit.result);
    }
    const inflight = options?.force ? undefined : modelListInflight_ACU.get(key);
    if (inflight) return inflight.then(cloneModelsResult_ACU);
    const pending = fetchAvailableModelsUncached_ACU(apiUrl, apiKey, customApiFormat, sendChannel).then(
        (result) => {
            modelListCache_ACU.set(key, { at: Date.now(), result });
            if (modelListCache_ACU.size > MODEL_LIST_CACHE_CAP_ACU) {
                const oldest = modelListCache_ACU.keys().next();
                if (!oldest.done) modelListCache_ACU.delete(oldest.value);
            }
            modelListInflight_ACU.delete(key);
            return cloneModelsResult_ACU(result);
        },
        (error) => {
            modelListInflight_ACU.delete(key);
            throw error;
        },
    );
    modelListInflight_ACU.set(key, pending);
    return pending;
}

export function __clearModelListCacheForTests_ACU(): void {
    modelListCache_ACU.clear();
    modelListInflight_ACU.clear();
}

function isProbeAbort_ACU(e: any): boolean {
    return e?.name === 'AbortError' || /abort/i.test(String(e?.message || ''));
}

function probeTimeoutResult_ACU(): FetchModelsResult {
    return {
        success: false,
        error: `API 端点状态检查超时：${MODEL_PROBE_TIMEOUT_MS_ACU / 1000} 秒内无响应，请检查端点地址与网络后重试。（若 TauriTavern 弹出了「允许连接到自定义端点？」授权窗，等待授权同样计入这段时间——请先在弹窗中点击「信任并连接」再重试）`,
    };
}

async function fetchAvailableModelsUncached_ACU(apiUrl: string, apiKey: string, customApiFormat?: string, sendChannel: ApiSendChannel_ACU = 'tavern'): Promise<FetchModelsResult> {
    if (!apiUrl) {
        return { success: false, error: '请输入API基础URL。' };
    }
    try {
        const { assertSafeHttpEndpoint_ACU } = await import('../../shared/utils');
        assertSafeHttpEndpoint_ACU(apiUrl);
    } catch (e: any) {
        const reason = String(e?.message || '端点地址不安全。');
        const protocolHint = /协议|仅支持 http/i.test(reason) ? '请使用完整的 http(s):// 地址（不支持协议相对 URL 与非 http(s) 协议）。' : '';
        return { success: false, error: protocolHint ? `${reason} ${protocolHint}` : reason };
    }

    const statusUrl = `/api/backends/chat-completions/status`;
    const sanitizedKey = String(apiKey || '').replace(/[\r\n\0]+/g, '');
    const body = {
        "reverse_proxy": apiUrl,
        "proxy_password": sanitizedKey,
        "chat_completion_source": "custom",
        "custom_api_format": normalizeStatusCustomApiFormat_ACU(customApiFormat),
        "custom_url": sanitizedKey ? "" : apiUrl,
        "custom_include_headers": withOpencodeSessionHeader_ACU(sanitizedKey ? `Authorization: Bearer ${sanitizedKey}` : "", apiUrl)
    };

    const controller = new AbortController();
    const probeTimer = setTimeout(() => controller.abort(), MODEL_PROBE_TIMEOUT_MS_ACU);
    let response: Response;
    let direct: { url: string; headers: Array<[string, string]> } | null = null;
    try {
        direct = sendChannel === 'direct'
            ? buildDirectModelListRequest_ACU(apiUrl, sanitizedKey, customApiFormat, body.custom_include_headers)
            : null;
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
                headers: { ..._getHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                signal: controller.signal,
            });
    } catch (e: any) {
        clearTimeout(probeTimer);
        if (sendChannel === 'direct' && !isProbeAbort_ACU(e)) {
            return { success: false, error: direct ? directUnreachableHint_ACU(direct.url, String(e?.message || '')) : String(e?.message || e) };
        }
        if (e?.name === 'AbortError' || /abort/i.test(String(e?.message || ''))) {
            return { success: false, error: `API 端点状态检查超时：${MODEL_PROBE_TIMEOUT_MS_ACU / 1000} 秒内无响应，请检查端点地址与网络后重试。（若 TauriTavern 弹出了「允许连接到自定义端点？」授权窗，等待授权同样计入这段时间——请先在弹窗中点击「信任并连接」再重试）` };
        }
        throw e;
    }

    try {
        if (!response.ok) {
            const errorText = maskSensitiveText_ACU(await response.text());
            const status = response.status;
            let errorMessage = `API端点状态检查失败: ${status} ${response.statusText}.`;
            try {
                const errorJson = JSON.parse(errorText);
                const detailText = typeof errorJson?.error === 'string'
                    ? errorJson.error
                    : (typeof errorJson?.error?.message === 'string' ? errorJson.error.message
                        : (typeof errorJson?.message === 'string' ? errorJson.message : errorText));
                errorMessage += ` 详情: ${String(detailText).slice(0, 300)}`;
            } catch (e) {
                errorMessage += ` 详情: ${errorText}`;
            }
            if (status === 401) {
                errorMessage += ' 请检查 API Key 是否正确、完整且未过期（401 unauthorized：API Key 无效）。';
            } else if (status === 404) {
                errorMessage += ' 请检查接口地址是否完整、模型名是否存在（404 not found：模型不存在或地址错误，可点「拉取模型列表」重选）。';
            }
            return { success: false, error: errorMessage };
        }

        const data = await response.json();
        logDebug_ACU('获取到的模型数据:', data);

        if (data && data.cancelled === true) {
            return { success: false, error: '已取消连接自定义端点。请在 TauriTavern 弹出的「允许连接到自定义端点？」授权窗中点击「信任并连接」后重试。' };
        }

        let modelsList: any[] = [];
        if (data && data.models && Array.isArray(data.models)) {
            modelsList = data.models;
        } else if (data && data.data && Array.isArray(data.data)) {
            modelsList = data.data;
        } else if (Array.isArray(data)) {
            modelsList = data;
        }

        const modelNames = modelsList
            .map((model: any) => typeof model === 'string' ? model : (model?.id ?? (typeof model?.name === 'string' ? model.name.replace(/^models\//, '') : undefined)))
            .filter(Boolean);

        if (modelNames.length === 0) {
            return { success: false, error: '未能解析模型数据或列表为空。' };
        }

        return { success: true, models: modelNames };
    } catch (bodyError: any) {
        if (isProbeAbort_ACU(bodyError)) return probeTimeoutResult_ACU();
        throw bodyError;
    } finally {
        clearTimeout(probeTimer);
    }
}
