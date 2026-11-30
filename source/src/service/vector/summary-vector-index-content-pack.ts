import type {
    SummaryVectorIndexContentPackBlob_ACU,
    SummaryVectorIndexContentPackChunk_ACU,
} from './summary-vector-index-types';
import { SUMMARY_VECTOR_INDEX_CONTENT_PACK_SCHEMA_ACU } from './summary-vector-index-types';


export const SUMMARY_VECTOR_INDEX_CONTENT_PACK_TARGET_CHUNKS_ACU = 64;
export const SUMMARY_VECTOR_INDEX_CONTENT_PACK_MIN_CHUNKS_ACU = 16;
export const SUMMARY_VECTOR_INDEX_CONTENT_PACK_MAX_CHUNKS_ACU = 256;

export function fnv1a32_ACU(input: string): number {
    const text = String(input ?? '');
    let hash = 0x811c9dc5;
    for (let index = 0; index < text.length; index += 1) {
        hash ^= text.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
    }
    return hash >>> 0;
}

export function isContentPackBoundary_ACU(
    chunkKey: string,
    currentPackSize: number,
    opts: {
        targetChunks?: number;
        minChunks?: number;
        maxChunks?: number;
    } = {},
): boolean {
    const targetChunks = Math.max(1, Math.floor(Number(opts.targetChunks) || SUMMARY_VECTOR_INDEX_CONTENT_PACK_TARGET_CHUNKS_ACU));
    const minChunks = Math.max(0, Math.floor(Number(opts.minChunks) || SUMMARY_VECTOR_INDEX_CONTENT_PACK_MIN_CHUNKS_ACU));
    const maxChunks = Math.max(targetChunks, Math.floor(Number(opts.maxChunks) || SUMMARY_VECTOR_INDEX_CONTENT_PACK_MAX_CHUNKS_ACU));
    const size = Math.max(0, Math.floor(Number(currentPackSize) || 0));

    if (size >= maxChunks) return true;
    if (size < minChunks) return false;
    return fnv1a32_ACU(String(chunkKey ?? '')) % targetChunks === 0;
}

export function planContentPackGroups_ACU(chunkKeys: string[]): string[][] {
    const keys = Array.isArray(chunkKeys) ? chunkKeys : [];
    const groups: string[][] = [];
    let current: string[] = [];
    for (let index = 0; index < keys.length; index += 1) {
        const key = String(keys[index] ?? '');
        if (current.length > 0 && isContentPackBoundary_ACU(key, current.length)) {
            groups.push(current);
            current = [];
        }
        current.push(key);
    }
    if (current.length > 0) groups.push(current);
    return groups;
}

export function buildContentPackBlob_ACU(params: {
    packKey: string;
    packScope: string;
    embeddingModel: string;
    dimension: number;
    chunks: SummaryVectorIndexContentPackChunk_ACU[];
}): SummaryVectorIndexContentPackBlob_ACU {
    const chunks = (Array.isArray(params.chunks) ? params.chunks : []).map((chunk) => ({
        chunkKey: String(chunk.chunkKey ?? ''),
        chunkId: String(chunk.chunkId ?? ''),
        rowKey: String(chunk.rowKey ?? ''),
        text: String(chunk.text ?? ''),
        vector: String(chunk.vector ?? ''),
        vectorEncoding: 'f32b64' as const,
        ...(chunk.sourceFingerprint ? { sourceFingerprint: String(chunk.sourceFingerprint) } : {}),
        ...(chunk.textHash ? { textHash: String(chunk.textHash) } : {}),
    }));
    return {
        version: 1,
        schema: SUMMARY_VECTOR_INDEX_CONTENT_PACK_SCHEMA_ACU,
        packKey: String(params.packKey ?? ''),
        packScope: String(params.packScope ?? ''),
        embeddingModel: String(params.embeddingModel ?? ''),
        dimension: Math.max(0, Math.floor(Number(params.dimension) || 0)),
        chunks,
    };
}

export function serializeContentPackForHash_ACU(blob: SummaryVectorIndexContentPackBlob_ACU): string {
    return JSON.stringify({
        ...blob,
        packKey: '',
    });
}

export function buildContentPackKey_ACU(hashHex: string): string {
    return `pack_${String(hashHex ?? '')}`;
}
