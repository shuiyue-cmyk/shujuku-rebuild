import { SillyTavern_API_ACU } from '../../shared/host-api';
import { logWarn_ACU } from '../../shared/utils';
import { sha256Base64UrlSync_ACU } from '../../shared/sha256-sync';
import {
    normalizeSummaryVectorIndexScope_ACU,
    serializeSummaryVectorIndexScope_ACU,
} from '../../shared/summary-vector-index-scope';
import type { SummaryVectorIndexCanonicalScope_ACU } from '../../shared/summary-vector-index-scope';
import type {
    SummaryVectorIndexExternalFileRef_ACU,
    SummaryVectorIndexExternalFileRole_ACU,
    SummaryVectorIndexRegistryFile_ACU,
} from '../../service/vector/summary-vector-index-types';
import { SUMMARY_VECTOR_INDEX_REGISTRY_PATH_ACU } from '../../service/vector/summary-vector-index-types';

export interface VectorIndexFileWriteResult_ACU {
    ok: boolean;
    ref?: SummaryVectorIndexExternalFileRef_ACU;
    error?: string;
}

export interface VectorIndexFileDeleteResult_ACU {
    ok: boolean;
    path: string;
    error?: string;
}

function getRequestHeaders_ACU(): Record<string, string> {
    const contextHeaders = (SillyTavern_API_ACU as any)?.getRequestHeaders?.();
    const headers: Record<string, string> = {
        ...(contextHeaders && typeof contextHeaders === 'object' ? contextHeaders : {}),
    };
    if (!headers['Content-Type'] && !headers['content-type']) {
        headers['Content-Type'] = 'application/json';
    }
    return headers;
}

function normalizeError_ACU(error: any): string {
    return String(error?.message || error || '未知错误');
}

const VECTOR_INDEX_FETCH_TIMEOUT_MS_ACU = 30_000;

async function fetchWithTimeout_ACU(input: string, init: RequestInit, label: string): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), VECTOR_INDEX_FETCH_TIMEOUT_MS_ACU);
    try {
        return await fetch(input, { ...init, signal: controller.signal });
    } catch (error: any) {
        if (error?.name === 'AbortError') {
            throw new Error(`${label}超时（${VECTOR_INDEX_FETCH_TIMEOUT_MS_ACU}ms），已中断`);
        }
        throw new Error(`${label}网络失败：${normalizeError_ACU(error)}`);
    } finally {
        clearTimeout(timer);
    }
}

const VECTOR_INDEX_OBJECT_PATH_MAX_LENGTH_ACU = 240;

function normalizeFileNamePart_ACU(value: string): string {
    return String(value || 'default')
        .replace(/[^a-zA-Z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 96) || 'default';
}

function normalizePathSegment_ACU(value: string): string {
    return normalizeFileNamePart_ACU(value);
}

function normalizeChatNameSegment_ACU(value: string): string {
    return String(value || '')
        .replace(/[^a-zA-Z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 64) || '';
}

export function buildVectorIndexFileName_ACU(parts: {
    chatKey: string;
    isolationKey: string;
    indexId: string;
    role: SummaryVectorIndexExternalFileRole_ACU;
    shardId?: string;
}): string {
    const scope = normalizeSummaryVectorIndexScope_ACU(parts);
    const chatKey = normalizeFileNamePart_ACU(scope.chatKey);
    const isolationKey = normalizeFileNamePart_ACU(scope.isolationKey);
    const indexId = normalizeFileNamePart_ACU(parts.indexId);
    const role = normalizeFileNamePart_ACU(parts.role);
    const shardId = parts.shardId ? `_${normalizeFileNamePart_ACU(parts.shardId)}` : '';
    return `TavernDB_ACU_vector_${chatKey}_${isolationKey}_${indexId}_${role}${shardId}`;
}

export function buildVectorIndexStableDirectory_ACU(parts: {
    chatKey: string;
    isolationKey: string;
    sourceTableKey: string;
}): string {
    const scope = normalizeSummaryVectorIndexScope_ACU(parts);
    return [
        'TavernDB_ACU_vector',
        normalizePathSegment_ACU(scope.chatKey),
        normalizePathSegment_ACU(scope.isolationKey),
        normalizePathSegment_ACU(scope.sourceTableKey),
    ].join('_');
}

export function buildVectorIndexStableFilePath_ACU(parts: {
    chatKey: string;
    isolationKey: string;
    sourceTableKey: string;
    role: SummaryVectorIndexExternalFileRole_ACU;
    shardId?: string;
}): string {
    const scope = buildVectorIndexStableDirectory_ACU(parts);
    const role = normalizePathSegment_ACU(parts.role || 'manifest');
    if (parts.role === 'base_shard' || parts.role === 'delta_shard' || parts.role === 'vector_pack') {
        const shardName = normalizePathSegment_ACU(parts.shardId || (parts.role === 'vector_pack' ? 'pack_0001' : 'shard_0001'));
        return `${scope}_${role}_${shardName}`;
    }
    return `${scope}_${role}`;
}

export function buildVectorIndexSnapshotFilePath_ACU(parts: {
    chatKey: string;
    isolationKey: string;
    sourceTableKey: string;
    indexId: string;
    role: SummaryVectorIndexExternalFileRole_ACU;
    shardId?: string;
}): string {
    const scope = buildVectorIndexStableDirectory_ACU(parts);
    const indexId = normalizePathSegment_ACU(parts.indexId || 'snapshot');
    const role = normalizePathSegment_ACU(parts.role || 'manifest');
    if (parts.role === 'base_shard' || parts.role === 'delta_shard' || parts.role === 'vector_pack') {
        const shardName = normalizePathSegment_ACU(parts.shardId || (parts.role === 'vector_pack' ? 'pack_0001' : 'shard_0001'));
        return `${scope}_${indexId}_${role}_${shardName}`;
    }
    return `${scope}_${indexId}_${role}`;
}

export const VECTOR_INDEX_SNAPSHOT_PATH_V2_PREFIX_ACU = 'TavernDB_ACU_vector_v2_';
export const VECTOR_INDEX_CONTENT_PACK_PATH_V2_PREFIX_ACU = 'TavernDB_ACU_vector_v2pack_';
export const VECTOR_INDEX_MIRROR_MANIFEST_PATH_V2_PREFIX_ACU = 'TavernDB_ACU_vector_v2vcp_';

export const VECTOR_INDEX_SCOPE_FINGERPRINT_LENGTH_ACU = 43;

const scopeFingerprintMemo_ACU = new Map<string, string>();

export function buildVectorIndexSingleSnapshotV2ScopeToken_ACU(parts: {
    chatKey: string;
    isolationKey: string;
    sourceTableKey: string;
}): string {
    const serialized = serializeSummaryVectorIndexScope_ACU(parts);
    const cached = scopeFingerprintMemo_ACU.get(serialized);
    if (cached) return cached;
    const fingerprint = sha256Base64UrlSync_ACU(serialized);
    scopeFingerprintMemo_ACU.set(serialized, fingerprint);
    return fingerprint;
}

export function buildLegacyVectorIndexLosslessScopeTokenV2_ACU(parts: {
    chatKey: string;
    isolationKey: string;
    sourceTableKey: string;
}): string {
    const bytes = new TextEncoder().encode(serializeSummaryVectorIndexScope_ACU(parts));
    let binary = '';
    bytes.forEach((byte) => {
        binary += String.fromCharCode(byte);
    });
    return btoa(binary)
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');
}

export function buildVectorIndexSingleSnapshotV2FilePath_ACU(parts: {
    chatKey: string;
    isolationKey: string;
    sourceTableKey: string;
    indexId: string;
    writeGeneration: string;
    chatName?: string;
}): string {
    const scopeToken = buildVectorIndexSingleSnapshotV2ScopeToken_ACU(parts);
    const indexId = normalizePathSegment_ACU(parts.indexId || 'snapshot');
    const writeGeneration = normalizePathSegment_ACU(parts.writeGeneration || 'write');
    const path = `${VECTOR_INDEX_SNAPSHOT_PATH_V2_PREFIX_ACU}${scopeToken}_${indexId}_${writeGeneration}_snapshot`;
    if (path.length > VECTOR_INDEX_OBJECT_PATH_MAX_LENGTH_ACU) {
        throw new Error(
            `[纪要向量索引] V2 快照对象路径超长: length=${path.length}, max=${VECTOR_INDEX_OBJECT_PATH_MAX_LENGTH_ACU}，`
            + `scopeToken 占用 ${scopeToken.length} 字符，indexId 占用 ${indexId.length} 字符，writeGeneration 占用 ${writeGeneration.length} 字符。`
            + '禁止截断任何路径段后继续写入。',
        );
    }
    return path;
}

export function buildVectorIndexContentPackPathV2_ACU(parts: {
    chatKey: string;
    isolationKey: string;
    sourceTableKey: string;
    packKey: string;
}): string {
    const scopeToken = buildVectorIndexSingleSnapshotV2ScopeToken_ACU(parts);
    const packKey = normalizePathSegment_ACU(parts.packKey || 'pack_unknown');
    const path = `${VECTOR_INDEX_CONTENT_PACK_PATH_V2_PREFIX_ACU}${scopeToken}_${packKey}`;
    if (path.length > VECTOR_INDEX_OBJECT_PATH_MAX_LENGTH_ACU) {
        throw new Error(
            `[纪要向量索引] 内容寻址 pack 对象路径超长: length=${path.length}, max=${VECTOR_INDEX_OBJECT_PATH_MAX_LENGTH_ACU}，`
            + `scopeToken 占用 ${scopeToken.length} 字符，packKey 占用 ${packKey.length} 字符。`
            + '禁止截断任何路径段后继续写入。',
        );
    }
    return path;
}

export function isVectorIndexContentPackPathV2_ACU(path: string): boolean {
    return String(path || '').startsWith(VECTOR_INDEX_CONTENT_PACK_PATH_V2_PREFIX_ACU);
}

export function buildVectorIndexMirrorManifestPathV2_ACU(parts: {
    chatKey: string;
    isolationKey: string;
    sourceTableKey: string;
    manifestHash: string;
}): string {
    const scopeToken = buildVectorIndexSingleSnapshotV2ScopeToken_ACU(parts);
    const manifestHash = normalizePathSegment_ACU(parts.manifestHash || 'manifest_unknown');
    const path = `${VECTOR_INDEX_MIRROR_MANIFEST_PATH_V2_PREFIX_ACU}${scopeToken}_${manifestHash}`;
    if (path.length > VECTOR_INDEX_OBJECT_PATH_MAX_LENGTH_ACU) {
        throw new Error(
            `[纪要向量索引] 镜像 checkpoint manifest 对象路径超长: length=${path.length}, max=${VECTOR_INDEX_OBJECT_PATH_MAX_LENGTH_ACU}，`
            + `scopeToken 占用 ${scopeToken.length} 字符，manifestHash 占用 ${manifestHash.length} 字符。`
            + '禁止截断任何路径段后继续写入。',
        );
    }
    return path;
}

export function isVectorIndexMirrorManifestPathV2_ACU(path: string): boolean {
    return String(path || '').startsWith(VECTOR_INDEX_MIRROR_MANIFEST_PATH_V2_PREFIX_ACU);
}

export interface VectorIndexDecodedScope_ACU {
    chatKey: string;
    isolationKey: string;
    sourceTableKey: string;
}

function tryDecodeVectorIndexScopeToken_ACU(token: string): VectorIndexDecodedScope_ACU | null {
    if (!token || /[^A-Za-z0-9_-]/.test(token)) return null;
    const base64 = token.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    try {
        const binary = atob(padded);
        const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
        const json = new TextDecoder().decode(bytes);
        const parsed = JSON.parse(json);
        if (Array.isArray(parsed) && parsed.length === 3 && parsed.every((item) => typeof item === 'string')) {
            return { chatKey: parsed[0], isolationKey: parsed[1], sourceTableKey: parsed[2] };
        }
    } catch (_error) {
    }
    return null;
}

function stripVectorIndexV2PathPrefix_ACU(path: string): string | null {
    const normalized = String(path || '');
    for (const prefix of [
        VECTOR_INDEX_CONTENT_PACK_PATH_V2_PREFIX_ACU,
        VECTOR_INDEX_MIRROR_MANIFEST_PATH_V2_PREFIX_ACU,
        VECTOR_INDEX_SNAPSHOT_PATH_V2_PREFIX_ACU,
    ]) {
        if (normalized.startsWith(prefix)) return normalized.slice(prefix.length);
    }
    return null;
}

export function decodeVectorIndexScopeFromPath_ACU(path: string): VectorIndexDecodedScope_ACU | null {
    const remainder = stripVectorIndexV2PathPrefix_ACU(path);
    if (remainder === null) return null;
    for (let index = 0; index <= remainder.length; index += 1) {
        if (index < remainder.length && remainder[index] !== '_') continue;
        const decoded = tryDecodeVectorIndexScopeToken_ACU(remainder.slice(0, index));
        if (decoded) return decoded;
    }
    return null;
}

export function isLegacyLosslessVectorIndexV2Path_ACU(path: string): boolean {
    return decodeVectorIndexScopeFromPath_ACU(path) !== null;
}

export function extractVectorIndexV2ScopeTokenFromPath_ACU(path: string): string | null {
    const remainder = stripVectorIndexV2PathPrefix_ACU(path);
    if (remainder === null) return null;
    const fixed = remainder.slice(0, VECTOR_INDEX_SCOPE_FINGERPRINT_LENGTH_ACU);
    if (fixed.length === VECTOR_INDEX_SCOPE_FINGERPRINT_LENGTH_ACU
        && remainder[VECTOR_INDEX_SCOPE_FINGERPRINT_LENGTH_ACU] === '_'
        && !/[^A-Za-z0-9_-]/.test(fixed)
        && tryDecodeVectorIndexScopeToken_ACU(fixed) === null) {
        return fixed;
    }
    for (let index = 0; index <= remainder.length; index += 1) {
        if (index < remainder.length && remainder[index] !== '_') continue;
        const candidate = remainder.slice(0, index);
        if (tryDecodeVectorIndexScopeToken_ACU(candidate)) return candidate;
    }
    return null;
}

export function extractVectorIndexContentPackScopeTokenFromPath_ACU(path: string): string | null {
    if (!isVectorIndexContentPackPathV2_ACU(path)) return null;
    return extractVectorIndexV2ScopeTokenFromPath_ACU(path);
}

export function resolveVectorIndexRegistryFileScope_ACU(
    file: Pick<SummaryVectorIndexExternalFileRef_ACU, 'path' | 'scope'> | null | undefined,
): SummaryVectorIndexCanonicalScope_ACU | null {
    const scope = file?.scope;
    if (scope && typeof scope === 'object'
        && String(scope.chatKey || '').trim()
        && String(scope.isolationKey || '').trim()
        && String(scope.sourceTableKey || '').trim()) {
        return normalizeSummaryVectorIndexScope_ACU(scope);
    }
    const decoded = decodeVectorIndexScopeFromPath_ACU(String(file?.path || ''));
    return decoded ? normalizeSummaryVectorIndexScope_ACU(decoded) : null;
}

export function buildVectorIndexSingleSnapshotFilePath_ACU(parts: {
    chatKey: string;
    isolationKey: string;
    sourceTableKey: string;
    chatName?: string;
}): string {
    const chatKey = normalizePathSegment_ACU(parts.chatKey);
    const chatName = normalizeChatNameSegment_ACU(parts.chatName || '');
    if (chatName) {
        return `TavernDB_ACU_vector_${chatName}_${chatKey}_snapshot`;
    }
    return `TavernDB_ACU_vector_${chatKey}_snapshot`;
}

export function buildLegacyVectorIndexSingleSnapshotFilePath_ACU(parts: {
    chatKey: string;
    isolationKey: string;
    sourceTableKey: string;
}): string {
    return `${buildVectorIndexStableDirectory_ACU(parts)}_snapshot`;
}

function encodeUserFilePath_ACU(path: string): string {
    const raw = String(path || '').trim();
    if (raw.includes('..') || raw.includes('\\') || raw.includes('\0')) {
      throw new Error('文件路径不能包含 .. 或反斜杠');
    }
    return raw
        .split('/')
        .filter((segment) => segment.length > 0)
        .map((segment) => {
          if (segment === '..' || segment.includes('\\')) throw new Error('文件路径不能包含 .. 或反斜杠');
          return encodeURIComponent(segment);
        })
        .join('/');
}

function getUserFileUrl_ACU(path: string): string {
    const raw = String(path || '').trim();
    if (raw.includes('..') || raw.includes('\\') || raw.includes('\0')) {
      throw new Error('文件路径不能包含 .. 或反斜杠');
    }
    return `/user/files/${encodeUserFilePath_ACU(path)}?t=${Date.now()}`;
}

async function encodeBase64_ACU(text: string): Promise<string> {
    const blob = new Blob([text], { type: 'application/json' });
    return await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const result = String(reader.result || '');
            const base64 = result.includes(',') ? result.split(',')[1] : result;
            resolve(base64);
        };
        reader.onerror = () => reject(new Error('Base64 encoding failed'));
        reader.readAsDataURL(blob);
    });
}

export async function sha256Text_ACU(text: string): Promise<string> {
    const cryptoApi = globalThis.crypto;
    if (cryptoApi?.subtle) {
        const data = new TextEncoder().encode(text);
        const digest = await cryptoApi.subtle.digest('SHA-256', data);
        return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, '0')).join('');
    }
    let hash = 0;
    for (let index = 0; index < text.length; index++) {
        hash = ((hash << 5) - hash) + text.charCodeAt(index);
        hash |= 0;
    }
    return `fallback-${Math.abs(hash)}`;
}

export function isFallbackVectorIndexChecksum_ACU(checksum: unknown): boolean {
    return /^fallback-/.test(String(checksum ?? ''));
}

export async function uploadVectorIndexJsonFile_ACU(params: {
    path: string;
    role: SummaryVectorIndexExternalFileRole_ACU;
    data: any;
    shardId?: string;
    chunkCount?: number;
    rowCount?: number;
    status?: SummaryVectorIndexExternalFileRef_ACU['status'];
}): Promise<VectorIndexFileWriteResult_ACU> {
    try {
        const json = JSON.stringify(params.data);
        const checksum = await sha256Text_ACU(json);
        const base64Data = await encodeBase64_ACU(json);
        const response = await fetchWithTimeout_ACU('/api/files/upload', {
            method: 'POST',
            headers: getRequestHeaders_ACU(),
            body: JSON.stringify({
                name: params.path,
                data: base64Data,
            }),
        }, '上传交火向量文件');
        if (!response.ok) {
            const detail = await response.text().catch(() => response.statusText);
            return { ok: false, error: `上传失败 ${response.status}: ${detail}` };
        }
        const now = new Date().toISOString();
        return {
            ok: true,
            ref: {
                role: params.role,
                path: params.path,
                shardId: params.shardId,
                byteSize: new Blob([json]).size,
                checksum,
                chunkCount: params.chunkCount,
                rowCount: params.rowCount,
                createdAt: now,
                updatedAt: now,
                status: params.status || 'ready',
            },
        };
    } catch (error) {
        return { ok: false, error: normalizeError_ACU(error) };
    }
}

export async function readVectorIndexJsonFile_ACU<T = any>(path: string): Promise<{ ok: boolean; data?: T; error?: string; status?: number; corrupted?: boolean }> {
    try {
        const response = await fetchWithTimeout_ACU(getUserFileUrl_ACU(path), { method: 'GET' }, '读取交火向量文件');
        if (!response.ok) {
            return {
                ok: false,
                status: response.status,
                corrupted: response.status !== 404,
                error: `读取失败 ${response.status}: ${response.statusText}`,
            };
        }
        return { ok: true, data: await response.json() as T };
    } catch (error: any) {
        const message = error?.name === 'SyntaxError'
            ? `JSON 解析失败：${normalizeError_ACU(error)}`
            : normalizeError_ACU(error);
        return { ok: false, corrupted: true, error: message };
    }
}

interface VectorIndexFileDeleteRequestCandidate_ACU {
    label: string;
    body: Record<string, string>;
}

let preferredDeletePrefixLabel_ACU: string | null = null;

function normalizeDeletePathInput_ACU(path: string): string {
    return String(path || '')
        .trim()
        .replace(/^\/+/, '')
        .replace(/^user\/files\//, '')
        .replace(/^files\//, '');
}

function buildDeleteRequestCandidates_ACU(path: string): VectorIndexFileDeleteRequestCandidate_ACU[] {
    const fileName = normalizeDeletePathInput_ACU(path);
    const candidates: VectorIndexFileDeleteRequestCandidate_ACU[] = [];
    const seen = new Set<string>();
    const addCandidate = (label: string, body: Record<string, string>): void => {
        const key = JSON.stringify(body);
        if ((body.path || body.name) && !seen.has(key)) {
            seen.add(key);
            candidates.push({ label, body });
        }
    };

    addCandidate('path:user-files-prefix', { path: `user/files/${fileName}` });
    addCandidate('path:absolute-user-files-prefix', { path: `/user/files/${fileName}` });
    addCandidate('path:files-prefix', { path: `files/${fileName}` });
    addCandidate('path:filename', { path: fileName });

    if (!preferredDeletePrefixLabel_ACU) return candidates;
    const preferred = candidates.find((candidate) => candidate.label === preferredDeletePrefixLabel_ACU);
    if (!preferred) return candidates;
    return [preferred, ...candidates.filter((candidate) => candidate.label !== preferredDeletePrefixLabel_ACU)];
}

type VectorIndexFileProbeResult_ACU = 'missing' | 'present' | 'unknown';

async function probeVectorIndexFile_ACU(path: string): Promise<VectorIndexFileProbeResult_ACU> {
    try {
        const response = await fetchWithTimeout_ACU(getUserFileUrl_ACU(path), { method: 'GET' }, '探测交火向量文件存在性');
        if (response.status === 404) return 'missing';
        if (response.ok) return 'present';
        return 'unknown';
    } catch (_) {
        return 'unknown';
    }
}

export async function deleteVectorIndexFile_ACU(path: string): Promise<VectorIndexFileDeleteResult_ACU> {
    const normalizedPath = normalizeDeletePathInput_ACU(path);
    if (!normalizedPath) {
        return { ok: false, path, error: '删除失败：文件路径为空' };
    }

    const attempts: string[] = [];
    let notFoundSeen = false;
    for (const candidate of buildDeleteRequestCandidates_ACU(normalizedPath)) {
        try {
            const response = await fetchWithTimeout_ACU('/api/files/delete', {
                method: 'POST',
                headers: getRequestHeaders_ACU(),
                body: JSON.stringify(candidate.body),
            }, '删除交火向量文件');
            if (response.ok) {
                preferredDeletePrefixLabel_ACU = candidate.label;
                return { ok: true, path: normalizedPath };
            }
            const detail = await response.text().catch(() => response.statusText);
            if (response.status === 404) {
                notFoundSeen = true;
            }
            attempts.push(`${candidate.label} -> ${response.status}: ${detail || response.statusText}`);
        } catch (error) {
            attempts.push(`${candidate.label} -> ${normalizeError_ACU(error)}`);
        }
    }

    let probeNote = '';
    if (notFoundSeen) {
        const probe = await probeVectorIndexFile_ACU(normalizedPath);
        if (probe === 'missing') {
            return { ok: true, path: normalizedPath };
        }
        probeNote = probe === 'present'
            ? '；探测确认文件仍存在（删除未生效）'
            : '；探测证据不足（网络错误或非 404），不能证明文件已删除';
    }

    return {
        ok: false,
        path: normalizedPath,
        error: `删除失败，已尝试 ${attempts.length} 种 path 请求体: ${attempts.join('；')}${probeNote}`,
    };
}

export async function loadVectorIndexRegistry_ACU(): Promise<SummaryVectorIndexRegistryFile_ACU> {
    const loaded = await readVectorIndexJsonFile_ACU<SummaryVectorIndexRegistryFile_ACU>(SUMMARY_VECTOR_INDEX_REGISTRY_PATH_ACU);
    if (!loaded.ok) {
        if (loaded.status === 404 && !loaded.corrupted) {
            return { version: 1, updatedAt: new Date().toISOString(), files: [] };
        }
        throw new Error(`[交火向量索引] registry 读取失败且无法证明文件不存在，中断合并写入: ${loaded.error || '未知错误'}`);
    }
    if (!loaded.data || typeof loaded.data !== 'object' || !Array.isArray(loaded.data.files)) {
        throw new Error('[交火向量索引] registry 内容不符合 schema（缺 files 数组），中断合并写入防止缩库');
    }
    return {
        version: 1,
        updatedAt: String(loaded.data.updatedAt || new Date().toISOString()),
        files: loaded.data.files,
    };
}

export async function saveVectorIndexRegistry_ACU(registry: SummaryVectorIndexRegistryFile_ACU): Promise<void> {
    const next: SummaryVectorIndexRegistryFile_ACU = {
        version: 1,
        updatedAt: new Date().toISOString(),
        files: Array.isArray(registry.files) ? registry.files : [],
    };
    const saved = await uploadVectorIndexJsonFile_ACU({
        path: SUMMARY_VECTOR_INDEX_REGISTRY_PATH_ACU,
        role: 'registry',
        data: next,
        status: 'ready',
    });
    if (!saved.ok) {
        const detail = saved.error || '未知上传失败';
        logWarn_ACU('[交火向量索引] registry 保存失败:', detail);
        throw new Error(`[交火向量索引] registry 保存失败: path=${SUMMARY_VECTOR_INDEX_REGISTRY_PATH_ACU}; error=${detail}`);
    }
}

let registryMutationQueue_ACU: Promise<unknown> = Promise.resolve();

function runRegistryMutationSerialized_ACU<T>(task: () => Promise<T>): Promise<T> {
    const result = registryMutationQueue_ACU.then(task, task);
    registryMutationQueue_ACU = result.then((): void => undefined, (): void => undefined);
    return result;
}

export async function registerVectorIndexFiles_ACU(files: SummaryVectorIndexExternalFileRef_ACU[]): Promise<void> {
    if (!Array.isArray(files) || files.length === 0) return;
    await runRegistryMutationSerialized_ACU(async () => {
        const registry = await loadVectorIndexRegistry_ACU();
        const byPath = new Map(registry.files.map((file) => [file.path, file]));
        files.forEach((file) => {
            const existing = byPath.get(file.path);
            const scope = file.scope ?? existing?.scope;
            byPath.set(file.path, scope ? { ...file, scope } : file);
        });
        registry.files = Array.from(byPath.values());
        await saveVectorIndexRegistry_ACU(registry);
    });
}

export async function unregisterVectorIndexFiles_ACU(paths: string[]): Promise<void> {
    if (!Array.isArray(paths) || paths.length === 0) return;
    await runRegistryMutationSerialized_ACU(async () => {
        const pathSet = new Set(paths);
        const registry = await loadVectorIndexRegistry_ACU();
        registry.files = registry.files.filter((file) => !pathSet.has(file.path));
        await saveVectorIndexRegistry_ACU(registry);
    });
}

export async function deleteRegisteredVectorIndexFilesWhere_ACU(
    predicate: (file: SummaryVectorIndexExternalFileRef_ACU) => boolean,
): Promise<string[]> {
    const registry = await loadVectorIndexRegistry_ACU();
    const removableFiles = registry.files.filter((file) => file?.path && predicate(file));
    const removablePaths = Array.from(new Set(removableFiles.map((file) => file.path).filter(Boolean)));
    if (removablePaths.length === 0) return [];

    const deletedPaths: string[] = [];
    for (const path of removablePaths) {
        const result = await deleteVectorIndexFile_ACU(path);
        if (result.ok) {
            deletedPaths.push(result.path);
        } else {
            logWarn_ACU('[交火向量索引] registry 作用域清理外置文件失败:', path, result.error);
        }
    }
    await unregisterVectorIndexFiles_ACU(deletedPaths);
    return deletedPaths;
}
