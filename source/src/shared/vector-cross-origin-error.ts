
export const VECTOR_CROSS_ORIGIN_FAILURE_HINT_ACU = 'API 提供商未允许跨源访问（CORS）：请求被浏览器拦下，未拿到任何响应。'
    + '请为该 embedding/rerank 服务配置允许跨源访问（Access-Control-Allow-Origin），或改用支持 CORS 的中转地址。';

const CROSS_ORIGIN_FETCH_REJECTION_PATTERN_ACU = /failed to fetch|load failed|networkerror when attempting to fetch|network request failed|err_network|err_failed|err_connection/i;

export function isCrossOriginFetchRejection_ACU(error: unknown): boolean {
    if ((error as any)?.name === 'AbortError') return false;
    const message = String((error as any)?.message ?? error ?? '');
    return CROSS_ORIGIN_FETCH_REJECTION_PATTERN_ACU.test(message);
}
