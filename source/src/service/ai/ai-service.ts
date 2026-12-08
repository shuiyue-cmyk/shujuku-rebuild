/**
 * service/ai/ai-service.ts — AI 调用服务
 *
 * 中转 data/gateways/ai-gateway 的所有方法。
 * presentation 层通过本模块发起 AI 请求，不再直接调用 gateway。
 * 后续可在此层统一添加日志、埋点、请求限流等增值逻辑。
 */

export {
    getConnectionManagerProfiles_ACU,
    getHostRequestHeaders_ACU,
} from '../../data/gateways/ai-gateway';

import { getHostRequestHeaders_ACU as _getHeaders } from '../../data/gateways/ai-gateway';
import { withOpencodeSessionHeader_ACU } from './api-call';
export { testApiConnection_ACU, type ApiConnectionTestResult_ACU } from './api-call';
import { buildDirectModelListRequest_ACU, directUnreachableHint_ACU, usesGoogleGeminiApiKey_ACU } from './direct-send';
import { getProviderResponseError_ACU } from './provider-response-error';
import type { ApiSendChannel_ACU } from '../settings/api-preset-service';
import { hashUserInput_ACU, logDebug_ACU } from '../../shared/utils';
import { maskSensitiveText_ACU } from '../../shared/log-buffer';
import { finishApiCallLog_ACU, startApiCallLog_ACU } from '../../shared/api-call-log';

// ============================================================
// 模型列表获取
// ============================================================

export interface FetchModelsResult {
    success: boolean;
    models?: string[];
    error?: string;
}

/** 接口协议白名单（与 api-call.ts 请求体 custom_api_format 契约同源；TT 现有第五档 gemini_generate_content）。 */
const CUSTOM_API_FORMAT_WHITELIST_ACU: readonly string[] = ['openai_compat', 'openai_responses', 'claude_messages', 'gemini_interactions', 'gemini_generate_content'];

/** 模型列表探活专用超时（毫秒）：status 请求是轻量探测，15 秒无响应即视为端点不可达。
 *  仅约束本探活请求；主生成出口 postChatCompletion_ACU 不设硬超时（长生成合法，见 api-call.ts）。 */
const MODEL_PROBE_TIMEOUT_MS_ACU = 15000;

/**
 * status 探活的 custom_api_format 归一：缺省/非法一律降级 ''。
 * TT 后端 `CustomApiFormat::parse` 把 '' 视为 openai_compat（与不传字段等价），
 * 但对非法值 fail fast（ValidationError），故脏配置必须在客户端降级为空，不能让探活整体失败。
 */
export function normalizeStatusCustomApiFormat_ACU(value: unknown): string {
    const raw = String(value ?? '').trim();
    return CUSTOM_API_FORMAT_WHITELIST_ACU.includes(raw) ? raw : '';
}

/**
 * 从自定义 API 端点获取可用模型列表
 * 纯业务逻辑：发送 HTTP 请求、解析响应、返回模型列表
 * 不涉及 UI（toast、状态显示由 presentation 层负责）
 * @param customApiFormat 接口协议（预设级，五值白名单）；缺省/非法降级 ''，
 *                        TT 后端据此把模型列表来源切到对应协议（claude_messages→Claude、
 *                        gemini_interactions→Makersuite），不传则恒按 openai_compat 探活。
 */
/** 模型列表探活缓存：成功 5 分钟，失败 30 秒负缓存；防面板连点雪崩。键含密钥指纹，换 key 即穿透。 */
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
    // force 的语义是「重新探一次」：在飞请求可能正卡在慢响应上，复用它会让刷新永久挂着。
    const inflight = options?.force ? undefined : modelListInflight_ACU.get(key);
    if (inflight) return inflight.then(cloneModelsResult_ACU);
    const pending = fetchAvailableModelsUncached_ACU(apiUrl, apiKey, customApiFormat, sendChannel).then(
        (result) => {
            if (modelListInflight_ACU.get(key) !== pending) return cloneModelsResult_ACU(result);
            modelListCache_ACU.set(key, { at: Date.now(), result });
            if (modelListCache_ACU.size > MODEL_LIST_CACHE_CAP_ACU) {
                const oldest = modelListCache_ACU.keys().next();
                if (!oldest.done) modelListCache_ACU.delete(oldest.value);
            }
            modelListInflight_ACU.delete(key);
            return cloneModelsResult_ACU(result);
        },
        (error) => {
            if (modelListInflight_ACU.get(key) === pending) modelListInflight_ACU.delete(key);
            throw error;
        },
    );
    modelListInflight_ACU.set(key, pending);
    return pending;
}

/** 清掉模型列表探活缓存（仅测试与端点配置大改后用；正常调用靠 TTL/密钥指纹）。 */
export function __clearModelListCacheForTests_ACU(): void {
    modelListCache_ACU.clear();
    modelListInflight_ACU.clear();
}

/** 探活窗口内的中止判定：fetch 阶段与响应体消费阶段共用同一口径。 */
function isProbeAbort_ACU(e: any): boolean {
    return e?.name === 'AbortError' || /abort/i.test(String(e?.message || ''));
}

/** 探活超时的统一出口：必须返回结构化失败，裸抛会让「测试连接」停在加载中。 */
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
        // 协议非法分支：SSRF 守卫的协议相关拒绝追加可操作提示（其余拒绝保持原文）。
        const protocolHint = /协议|仅支持 http/i.test(reason) ? '请使用完整的 http(s):// 地址（不支持协议相对 URL 与非 http(s) 协议）。' : '';
        return { success: false, error: protocolHint ? `${reason} ${protocolHint}` : reason };
    }

    const statusUrl = `/api/backends/chat-completions/status`;
    const sanitizedKey = String(apiKey || '').replace(/[\r\n\0]+/g, '').trim();
    const needsBearer = sendChannel !== 'direct' || !usesGoogleGeminiApiKey_ACU(apiUrl, customApiFormat);
    const body = {
        // 端点与密钥走「反向代理 + 代理密码」：填了 custom_url 时 TT 改用自己「自定义」连接里存的密钥
        // （Claude 协议 x-api-key、Gemini key 参数），与请求路径（api-call）同口径。
        "reverse_proxy": apiUrl,
        "proxy_password": sanitizedKey,
        "chat_completion_source": "custom",
        // 接口协议（预设级）：TT status 路由按 custom_api_format 解析模型列表来源
        // （resolve_status_model_list_source，仅 source==Custom 生效），不改 base/密钥解析。
        "custom_api_format": normalizeStatusCustomApiFormat_ACU(customApiFormat),
        // 没填密钥时照旧填 custom_url，保留 TT 回退到它自己存的密钥的老行为
        "custom_url": sanitizedKey ? "" : apiUrl,
        // OpenCode Go 端点自动补 x-opencode-session 会话头（缺失会被 Go 拒单）
        "custom_include_headers": withOpencodeSessionHeader_ACU(sanitizedKey && needsBearer ? `Authorization: Bearer ${sanitizedKey}` : "", apiUrl)
    };

    // 探活专用 15s AbortController：不设超时的探活会挂在无响应端点上，UI 状态停在"正在检查"。
    // 窗口必须覆盖到响应体消费完成：上游只回响应头、正文停滞时，只包 fetch 等于没有超时，
    // 探活 promise 还会常驻 inflight（后续请求连同 force 一起挂死）。
    const controller = new AbortController();
    const probeTimer = setTimeout(() => controller.abort(), MODEL_PROBE_TIMEOUT_MS_ACU);
    let response: Response;
    let direct: { url: string; headers: Array<[string, string]> } | null = null;
    let logId: number | undefined;
    try {
        // 数据库直接发送：直接 GET 端点的模型列表（不经酒馆、不带宿主请求头与 Cookie）。
        // 附加请求标头格式不对时同样落进下方 catch，按结构化失败返回。
        direct = sendChannel === 'direct'
            ? buildDirectModelListRequest_ACU(apiUrl, sanitizedKey, customApiFormat, body.custom_include_headers)
            : null;
        logId = startApiCallLog_ACU({
            channel: sendChannel,
            kind: 'models',
            source: '拉取模型',
            format: normalizeStatusCustomApiFormat_ACU(customApiFormat) || 'openai_compat',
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
                redirect: 'error', // 307/308 会把 POST 原样重放到重定向目标：SSRF 守卫只校发起前 URL，禁止重定向
                headers: { ..._getHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                signal: controller.signal,
            });
    } catch (e: any) {
        clearTimeout(probeTimer);
        if (sendChannel === 'direct' && !isProbeAbort_ACU(e)) {
            const errMsg = direct ? directUnreachableHint_ACU(direct.url, String(e?.message || '')) : String(e?.message || e);
            if (logId === undefined) {
                logId = startApiCallLog_ACU({
                    channel: sendChannel,
                    kind: 'models',
                    source: '拉取模型',
                    format: normalizeStatusCustomApiFormat_ACU(customApiFormat) || 'openai_compat',
                    stream: false,
                    method: 'GET',
                    url: apiUrl,
                });
            }
            finishApiCallLog_ACU(logId, { status: 'error', error: errMsg });
            // 直接发送的连接层失败（多为跨域被拦）：返回结构化失败，界面落到错误态而不是停在加载中。
            return { success: false, error: errMsg };
        }
        // 仅折叠探活中断为结构化失败（返回 FetchModelsResult，调用方 UI 才能正确落到错误态）；
        // 其余网络层异常保持原有抛出行为不变。
        if (e?.name === 'AbortError' || /abort/i.test(String(e?.message || ''))) {
            const timeoutMsg = `API 端点状态检查超时：${MODEL_PROBE_TIMEOUT_MS_ACU / 1000} 秒内无响应，请检查端点地址与网络后重试。（若 TauriTavern 弹出了「允许连接到自定义端点？」授权窗，等待授权同样计入这段时间——请先在弹窗中点击「信任并连接」再重试）`;
            finishApiCallLog_ACU(logId, { status: 'error', error: timeoutMsg });
            return { success: false, error: timeoutMsg };
        }
        finishApiCallLog_ACU(logId, { status: 'error', error: String(e?.message || e || '网络请求失败') });
        throw e;
    }

    // 看门狗在此处解除：下面的 await response.text()/json() 都落在窗口内，
    // 窗口内被中止一律折叠成结构化超时（裸抛会让 UI 停在加载中）。
    try {
        if (!response.ok) {
            // 上游/代理可能把请求头（含 Authorization / x-api-key）回显进错误体：
            // 该字符串会一路进 toast（不过日志脱敏），展示前必须先脱敏。
            const errorText = maskSensitiveText_ACU(await response.text());
            const status = response.status;
            let errorMessage = `API端点状态检查失败: ${status} ${response.statusText}.`;
            try {
                const errorJson = JSON.parse(errorText);
                // 上游标准体是 {error:{message:...}}：直接插值只会得到 [object Object]，用户看不到原因。
                const detailText = typeof errorJson?.error === 'string'
                    ? errorJson.error
                    : (typeof errorJson?.error?.message === 'string' ? errorJson.error.message
                        : (typeof errorJson?.message === 'string' ? errorJson.message : errorText));
                errorMessage += ` 详情: ${String(detailText).slice(0, 300)}`;
            } catch (e) {
                errorMessage += ` 详情: ${errorText}`;
            }
            // status 可操作映射：文案保留 {status} 数字与关键词形状，供 log-error-hints
            //（http-401 / http-404 等规则按状态码与关键短语匹配）直接复用。
            if (status === 401) {
                errorMessage += ' 请检查 API Key 是否正确、完整且未过期（401 unauthorized：API Key 无效）。';
            } else if (status === 404) {
                errorMessage += ' 请检查接口地址是否完整、模型名是否存在（404 not found：模型不存在或地址错误，可点「拉取模型列表」重选）。';
            }
            finishApiCallLog_ACU(logId, { status: 'error', httpStatus: status, responseRawText: errorText, error: errorMessage });
            return { success: false, error: errorMessage };
        }

        const data = await response.json();
        const providerError = getProviderResponseError_ACU(data);
        if (providerError) {
            finishApiCallLog_ACU(logId, { status: 'error', httpStatus: response.status, error: providerError.message });
            return { success: false, error: providerError.message };
        }
        logDebug_ACU('获取到的模型数据:', data);

        let rawDataJson: string | undefined;
        try { rawDataJson = JSON.stringify(data, null, 2); } catch { /* 忽略序列化失败 */ }

        // TT 2.3.0 起连接用户自定义端点需在宿主原生弹窗里「信任并连接」（SSRF 加固）；用户点「取消」时
        // status 路由以 HTTP 200 + { cancelled: true, data: [] } 返回。此处必须指向那个弹窗——否则
        // 用户只会看到「列表为空」，不知道第一步该做什么。
        if (data && data.cancelled === true) {
            const cancelledMsg = '已取消连接自定义端点。请在 TauriTavern 弹出的「允许连接到自定义端点？」授权窗中点击「信任并连接」后重试。';
            finishApiCallLog_ACU(logId, { status: 'aborted', httpStatus: response.status, responseRawText: rawDataJson, error: cancelledMsg });
            return { success: false, error: cancelledMsg };
        }

        let modelsList: any[] = [];
        if (data && data.models && Array.isArray(data.models)) {
            modelsList = data.models;
        } else if (data && data.data && Array.isArray(data.data)) {
            modelsList = data.data;
        } else if (Array.isArray(data)) {
            modelsList = data;
        }

        // Gemini 原生列表只给 name（形如 models/gemini-3-pro），直接发送时去掉前缀当模型名。
        const modelNames = modelsList
            .map((model: any) => typeof model === 'string' ? model : (model?.id ?? (typeof model?.name === 'string' ? model.name.replace(/^models\//, '') : undefined)))
            .filter(Boolean);

        if (modelNames.length === 0) {
            const emptyMsg = '未能解析模型数据或列表为空。';
            finishApiCallLog_ACU(logId, { status: 'error', httpStatus: response.status, responseRawText: rawDataJson, error: emptyMsg });
            return { success: false, error: emptyMsg };
        }

        const previewList = modelNames.slice(0, 20).join(', ') + (modelNames.length > 20 ? ` …（共 ${modelNames.length} 个）` : '');
        finishApiCallLog_ACU(logId, {
            status: 'success',
            httpStatus: response.status,
            responseText: `获取到 ${modelNames.length} 个模型：${previewList}`,
            responseRawText: rawDataJson,
        });
        return { success: true, models: modelNames };
    } catch (bodyError: any) {
        if (isProbeAbort_ACU(bodyError)) {
            const timeout = probeTimeoutResult_ACU();
            finishApiCallLog_ACU(logId, { status: 'error', httpStatus: response.status, error: timeout.error });
            return timeout;
        }
        finishApiCallLog_ACU(logId, { status: 'error', httpStatus: response.status, error: String(bodyError?.message || bodyError || '解析模型列表失败') });
        throw bodyError;
    } finally {
        clearTimeout(probeTimer);
    }
}
