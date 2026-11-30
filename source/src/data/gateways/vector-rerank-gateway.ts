import { isCrossOriginFetchRejection_ACU, VECTOR_CROSS_ORIGIN_FAILURE_HINT_ACU } from '../../shared/vector-cross-origin-error';
import { assertSafeHttpEndpoint_ACU } from '../../shared/utils';

const VECTOR_RERANK_TIMEOUT_MS_ACU = 30_000;

export const VECTOR_RERANK_DEFAULT_BATCH_SIZE_ACU = 300;
export const VECTOR_RERANK_MIN_BATCH_SIZE_ACU = 10;
export const VECTOR_RERANK_MAX_BATCH_SIZE_ACU = 500;
const VECTOR_RERANK_DOCUMENT_MAX_CHARS_ACU = 2000;
const VECTOR_RERANK_BATCH_CONCURRENCY_ACU = 4;

export interface VectorRerankResult_ACU {
    index: number;
    relevanceScore: number;
}

export interface VectorRerankRequest_ACU {
    endpoint: string;
    apiKey?: string;
    model: string;
    query: string;
    documents: string[];
    instruction?: string;
    batchSize?: number;
}

export function normalizeRerankBatchSize_ACU(value: unknown, fallback = VECTOR_RERANK_DEFAULT_BATCH_SIZE_ACU): number {
    const num = Math.floor(Number(value));
    if (!Number.isFinite(num) || num <= 0) return fallback;
    return Math.min(VECTOR_RERANK_MAX_BATCH_SIZE_ACU, Math.max(VECTOR_RERANK_MIN_BATCH_SIZE_ACU, num));
}

export function splitRerankDocumentsIntoBatches_ACU(documents: string[], batchSize: number): Array<{ offset: number; documents: string[] }> {
    const size = normalizeRerankBatchSize_ACU(batchSize);
    const batches: Array<{ offset: number; documents: string[] }> = [];
    for (let offset = 0; offset < documents.length; offset += size) {
        batches.push({ offset, documents: documents.slice(offset, offset + size) });
    }
    return batches;
}

function normalizeEndpoint_ACU(endpoint: string): string {
    return String(endpoint || '').trim().replace(/\/+$/, '');
}

export function buildRerankHeaders_ACU(apiKey?: string): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
    }
    return headers;
}

function normalizeRerankItem_ACU(item: any, fallbackIndex: number): VectorRerankResult_ACU | null {
    if (!item || typeof item !== 'object') {
        return null;
    }

    const rawIndex = item.index ?? item.document_index ?? item.documentIndex;
    const rawScore = item.relevance_score ?? item.relevanceScore ?? item.score ?? item.rerank_score;
    const index = Number.isFinite(Number(rawIndex)) ? Math.floor(Number(rawIndex)) : fallbackIndex;
    const relevanceScore = Number(rawScore);


    if (!Number.isFinite(index) || index < 0 || !Number.isFinite(relevanceScore)) {
        return null;
    }

    return {
        index,
        relevanceScore,
    };
}

function extractRerankResults_ACU(payload: any): VectorRerankResult_ACU[] {
    const rawResults = Array.isArray(payload?.results)
        ? payload.results
        : Array.isArray(payload?.data?.results)
            ? payload.data.results
            : Array.isArray(payload?.data)
                ? payload.data
                : [];

    return rawResults
        .map((item: any, index: number) => normalizeRerankItem_ACU(item, index))
        .filter((item: VectorRerankResult_ACU | null): item is VectorRerankResult_ACU => !!item);
}

interface RerankBatchRequest_ACU {
    endpoint: string;
    apiKey?: string;
    model: string;
    query: string;
    instruction: string;
    documents: string[];
    batchLabel: string;
}

async function requestRerankBatch_ACU(request: RerankBatchRequest_ACU): Promise<VectorRerankResult_ACU[]> {
    const payload: Record<string, any> = { model: request.model, query: request.query, documents: request.documents };
    if (request.instruction) payload.instruction = request.instruction;

    assertSafeHttpEndpoint_ACU(request.endpoint);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), VECTOR_RERANK_TIMEOUT_MS_ACU);
    const rerankTimeout_ACU = (): Error => new Error(
        `Rerank 请求超时（${VECTOR_RERANK_TIMEOUT_MS_ACU}ms，${request.batchLabel}），已中断。`,
    );
    try {
        let response: Response;
        try {
            response = await fetch(request.endpoint, {
                method: 'POST',
                redirect: 'error',
                headers: buildRerankHeaders_ACU(request.apiKey),
                body: JSON.stringify(payload),
                signal: controller.signal,
            });
        } catch (error: any) {
            const rawReason = error?.message || String(error || '未知错误');
            throw new Error(error?.name === 'AbortError'
                ? `Rerank 请求超时（${VECTOR_RERANK_TIMEOUT_MS_ACU}ms，${request.batchLabel}），已中断。`
                : isCrossOriginFetchRejection_ACU(error)
                    ? `Rerank 请求网络失败（${rawReason}，${request.batchLabel}）：${VECTOR_CROSS_ORIGIN_FAILURE_HINT_ACU}`
                    : `Rerank 请求网络失败（${request.batchLabel}）：${rawReason}`);
        }

        if (!response.ok) {
            const detail = await response.text().catch((bodyError: any): string => {
                if (bodyError?.name === 'AbortError') throw rerankTimeout_ACU();
                return response.statusText;
            });
            throw new Error(`Rerank 请求失败（${request.batchLabel}）: ${response.status} ${detail}`);
        }

        const rawBody = await response.text().catch((bodyError: any): string => {
            if (bodyError?.name === 'AbortError') throw rerankTimeout_ACU();
            return '';
        });
        let responsePayload: any;
        try {
            responsePayload = JSON.parse(rawBody);
        } catch (_error) {
            throw new Error(`Rerank 响应不是合法 JSON（${request.batchLabel}，前 200 字符：${rawBody.slice(0, 200)}）。`);
        }
        return extractRerankResults_ACU(responsePayload);
    } finally {
        clearTimeout(timer);
    }
}

export async function createRerankScores_ACU(request: VectorRerankRequest_ACU): Promise<VectorRerankResult_ACU[]> {
    const endpoint = normalizeEndpoint_ACU(request.endpoint);
    const model = String(request.model || '').trim();
    const query = String(request.query || '').trim();
    const documents = Array.isArray(request.documents)
        ? request.documents.map((item) => String(item ?? '').trim().slice(0, VECTOR_RERANK_DOCUMENT_MAX_CHARS_ACU))
        : [];

    if (!endpoint) {
        throw new Error('Rerank endpoint 为空。');
    }
    if (!model) {
        throw new Error('Rerank model 为空。');
    }
    if (!query) {
        return [];
    }
    if (documents.length === 0 || documents.every((item) => !item)) {
        return [];
    }

    const instruction = String(request.instruction ?? '').trim();
    const batches = splitRerankDocumentsIntoBatches_ACU(documents, normalizeRerankBatchSize_ACU(request.batchSize));
    const merged: VectorRerankResult_ACU[] = [];

    for (let round = 0; round < batches.length; round += VECTOR_RERANK_BATCH_CONCURRENCY_ACU) {
        const wave = batches.slice(round, round + VECTOR_RERANK_BATCH_CONCURRENCY_ACU);
        const waveResults = await Promise.all(wave.map((batch, waveIndex) => requestRerankBatch_ACU({
            endpoint,
            apiKey: request.apiKey,
            model,
            query,
            instruction,
            documents: batch.documents,
            batchLabel: `第 ${round + waveIndex + 1}/${batches.length} 批，${batch.documents.length} 条`,
        })));
        waveResults.forEach((results, waveIndex) => {
            const offset = wave[waveIndex].offset;
            results.forEach((item) => {
                merged.push({ index: offset + item.index, relevanceScore: item.relevanceScore });
            });
        });
    }
    const coveredIndexes = new Set(merged.map((item) => item.index));
    if (merged.length !== documents.length || coveredIndexes.size !== documents.length) {
        throw new Error(`Rerank 返回条数不完整：期望 ${documents.length} 条，实际 ${merged.length} 条（可能被供应商 top_n 截断），回退整批 embedding 排序。`);
    }
    return merged;
}
