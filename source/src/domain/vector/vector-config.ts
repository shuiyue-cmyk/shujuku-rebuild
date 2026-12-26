/**
 * domain/vector/vector-config.ts — Configuration defaults, safe normalization,
 * scope canonicalization, pure SHA-256 fingerprinting, and embedding identity.
 *
 * Pure functions and constants only. Zero global mutable state, zero external
 * crypto dependencies, zero legacy imports.
 */

import type { VectorEmbeddingIdentity, VectorMemoryConfig } from '../m5-contracts';

// ─── Constants ──────────────────────────────────────────────────────────────

export const DEFAULT_VECTOR_SCOPE_SLOT = 'default';
export const DEFAULT_VECTOR_SOURCE_TEXT_VERSION = 1;

export const DEFAULT_VECTOR_TOP_K = 200;
export const MIN_VECTOR_TOP_K = 1;
export const MAX_VECTOR_TOP_K = 500;

export const DEFAULT_VECTOR_MIN_SCORE = 0.35;
export const MIN_VECTOR_MIN_SCORE = 0;
export const MAX_VECTOR_MIN_SCORE = 1;

export const DEFAULT_VECTOR_LEXICAL_WEIGHT = 0.3;
export const DEFAULT_VECTOR_EMBEDDING_WEIGHT = 0.7;
export const MIN_VECTOR_WEIGHT = 0;
export const MAX_VECTOR_WEIGHT = 1;

export const DEFAULT_VECTOR_BATCH_SIZE = 16;
export const MIN_VECTOR_BATCH_SIZE = 1;
export const MAX_VECTOR_BATCH_SIZE = 256;

export const DEFAULT_RERANK_BATCH_SIZE = 300;
export const MIN_RERANK_BATCH_SIZE = 1;
export const MAX_RERANK_BATCH_SIZE = 500;

export const DEFAULT_RECENT_FIXED_INJECT_COUNT = 50;
export const DEFAULT_SUMMARY_INDEX_KEYWORD_MIN_ROWS = 200;
export const DEFAULT_RECALL_CANDIDATE_LIMIT = 1000;
export const DEFAULT_VECTOR_NAMESPACE = 'chat';
/** Rewrite-era default namespace; canonicalized to {@link DEFAULT_VECTOR_NAMESPACE} everywhere. */
export const LEGACY_DEFAULT_VECTOR_NAMESPACE = 'default';

/** True for every spelling of the canonical default vector namespace (`'chat'`, legacy `'default'`, empty). */
export function isDefaultVectorNamespace(vectorNamespace?: string): boolean {
  const namespace = String(vectorNamespace ?? '').trim();
  return namespace === '' || namespace === DEFAULT_VECTOR_NAMESPACE || namespace === LEGACY_DEFAULT_VECTOR_NAMESPACE;
}

/** Canonicalizes any default-namespace spelling (`''`/`'default'`) to `'chat'`; other namespaces pass through trimmed. */
export function canonicalVectorNamespace(vectorNamespace?: string): string {
  const namespace = String(vectorNamespace ?? '').trim();
  return isDefaultVectorNamespace(namespace) ? DEFAULT_VECTOR_NAMESPACE : namespace;
}

export const DEFAULT_BM25_CANDIDATE_LIMIT = 1000;
export const DEFAULT_RRF_K = 60;
export const DEFAULT_SUMMARY_CHUNK_SENTENCE_COUNT = 2;
export const DEFAULT_SUMMARY_INDEX_ARCHIVE_MAX_CONCURRENCY = 30;
export const DEFAULT_SUMMARY_INDEX_ARCHIVE_MAX_INPUT_CHARS = 24000;
export const DEFAULT_SUMMARY_INDEX_ARCHIVE_EMBEDDING_CONCURRENCY = 3;
export const DEFAULT_KEYWORD_CONTEXT_PAIR_COUNT = 1;
export const DEFAULT_KEYWORD_GENERATION_MAX_ATTEMPTS = 3;

/** Baseline (`d681465c` defaults) rerank instruction sent when the user has not customized one. */
export const DEFAULT_RERANK_INSTRUCTION = '请根据当前用户输入及关键词，判断每个候选纪要条目的相关性，并将最相关的条目按相关性从高到低降序排列。优先选择能够直接回答、延续或补全当前用户输入意图的条目。';

/**
 * Baseline (`d681465c` `shared/user-prefill.js`) trailing prefill segment of the
 * default keyword prompt: two assistant `<thinking>` blocks kept verbatim as a
 * single user-role segment (the inner `role` text is payload, not a message role).
 */
export const USER_PREFILL_CONTENT = String.raw`{
                "role": "assistant",
                "content": "<thinking>我已经完成了思考。\n</thinking>"
            },
{
                "role": "assistant",
                "content": "<thinking>让我开始我的任务。\n</thinking>"
            }`;

/** One keyword-generation prompt segment (baseline `VectorMemoryKeywordPromptSegment_ACU`). */
export interface VectorKeywordPromptSegment {
  readonly role: 'system' | 'user' | 'assistant';
  readonly content: string;
  readonly deletable: boolean;
}

/**
 * Extended vector memory configuration. `VectorMemoryConfig` (m5-contracts)
 * remains the backward-compatible base; every field below is optional there
 * and always present after `normalizeVectorMemoryConfig`. Wave 3/4 callers
 * should read keyword / BM25 / archive fields from this extended shape.
 */
export interface ExtendedVectorMemoryConfig extends VectorMemoryConfig {
  readonly keywordGenerationEnabled: boolean;
  readonly keywordApiPreset: string;
  readonly keywordContextPairCount: number;
  readonly keywordGenerationMaxAttempts: number;
  readonly keywordPromptGroup: readonly VectorKeywordPromptSegment[];
  readonly bm25CandidateLimit: number;
  readonly rrfK: number;
  readonly summaryChunkSentenceCount: number;
  readonly summaryIndexChunkChronicleBySentence: boolean;
  readonly summaryIndexArchiveMaxConcurrency: number;
  readonly summaryIndexArchiveMaxInputChars: number;
  readonly summaryIndexArchiveEmbeddingConcurrency: number;
  readonly summaryIndexRollingDeltaEnabled: boolean;
  readonly summaryIndexRollingDeltaFoldThreshold: number;
  readonly summaryIndexV2WriteEnabled: boolean;
  readonly summaryIndexV2WriteScopeAllowlist: readonly string[];
  readonly summaryIndexContentPackWriteEnabled: boolean;
  readonly summaryIndexContentPackWriteScopeAllowlist: readonly string[];
}

/** Fresh baseline keyword prompt group (system instruction + user template with `$RECENT_CONTEXT` / `$USER_INPUT` + trailing `USER_PREFILL` segment). */
export function createDefaultKeywordPromptGroup(): VectorKeywordPromptSegment[] {
  return [
    {
      role: 'system',
      content: '你负责为交火模式纪要索引召回生成检索关键词。\n'
        + '你会看到最近对话上下文和当前用户输入。\n'
        + '目标：输出最相关的 12 个简洁关键词或短语，用于纪要索引召回与重排序。\n'
        + '优先级：人物、地点、时间、事件、目标、冲突、道具、组织、关系变化、未解决问题。\n'
        + '\n'
        + '【输出格式 — 必须严格遵守】\n'
        + '你的回复必须且只能包含以下两部分，不得使用其他任何格式：\n'
        + '\n'
        + '<thinking>\n'
        + '逐步分析最近上下文、当前用户输入、涉及人物、地点、时间、事件、目标、冲突、道具、组织、关系变化和未解决问题。\n'
        + '</thinking>\n'
        + '<keywords>关键词1，关键词2，关键词3</keywords>\n'
        + '\n'
        + '【硬性规则】\n'
        + '- 关键词必须且只能放在 <keywords></keywords> 标签之间。\n'
        + '- 禁止使用"关键词："前缀输出，禁止使用编号或列表格式。\n'
        + '- <keywords> 标签内只放关键词或短语，不要放解释句、编号、前后缀说明。\n'
        + '- 多个关键词必须使用中文逗号分隔。\n'
        + '- 尽量输出 12 个，最多 24 个。\n'
        + '- <keywords> 标签外的任何内容都不会被用于检索匹配。',
      deletable: false,
    },
    {
      role: 'user',
      content: '最近上下文：\n$RECENT_CONTEXT\n\n当前用户输入：\n$USER_INPUT\n\n请根据以上内容生成交火模式纪要索引召回关键词。先在 <thinking> 中分析，然后在 <keywords></keywords> 标签中输出关键词。',
      deletable: true,
    },
    {
      role: 'user',
      content: USER_PREFILL_CONTENT,
      deletable: true,
    },
  ];
}

// ─── Internal Helpers ───────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function isProvided(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  return true;
}

function readBoundedInt(value: unknown, fallback: number, min: number, max: number): number {
  if (!isProvided(value)) return fallback;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.round(numeric)));
}

function readBoundedFloat(value: unknown, fallback: number, min: number, max: number): number {
  if (!isProvided(value)) return fallback;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, numeric));
}

// ─── Pure SHA-256 Implementation (FIPS 180-4) ───────────────────────────────

const SHA256_K: readonly number[] = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

function encodeUtf8(input: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    let code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      } else {
        code = 0xfffd;
      }
    } else if (code >= 0xd800 && code <= 0xdfff) {
      code = 0xfffd;
    }

    if (code <= 0x7f) {
      bytes.push(code);
    } else if (code <= 0x7ff) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code <= 0xffff) {
      bytes.push(
        0xe0 | (code >> 12),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

/**
 * Computes the UTF-8 byte length of a string without relying on Node `Buffer`.
 */
export function computeUtf8ByteLength(input: string): number {
  return encodeUtf8(input).byteLength;
}

/**
 * Computes a deterministic lowercase SHA-256 hex digest (64 hex chars) of `input`.
 * Zero external crypto dependencies; works identically in browser, worker, and Node.
 */
export function computeFingerprintHex(input: string): string {
  const bytes = encodeUtf8(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes, 0);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15] ?? 0;
      const w2 = w[i - 2] ?? 0;
      const w16 = w[i - 16] ?? 0;
      const w7 = w[i - 7] ?? 0;
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
      w[i] = (w16 + s0 + w7 + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const k = SHA256_K[i] ?? 0;
      const wi = w[i] ?? 0;
      const temp1 = (h + s1 + ch + k + wi) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map(word => word.toString(16).padStart(8, '0'))
    .join('');
}

// ─── Public API ─────────────────────────────────────────────────────────────

function normalizeKeywordPromptGroup(value: unknown): VectorKeywordPromptSegment[] {
  if (!Array.isArray(value)) return createDefaultKeywordPromptGroup();
  const segments: VectorKeywordPromptSegment[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const rawRole = typeof item['role'] === 'string' ? item['role'].trim().toLowerCase() : '';
    const role = rawRole === 'user' || rawRole === 'assistant' ? rawRole : 'system';
    const content = typeof item['content'] === 'string' ? item['content'].trim() : '';
    if (!content) continue;
    segments.push({ role, content, deletable: item['deletable'] !== false });
  }
  return segments.length > 0 ? segments : createDefaultKeywordPromptGroup();
}

function normalizeStringAllowlist(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

/**
 * Returns a fresh default `ExtendedVectorMemoryConfig` with safe bounded values.
 * This is the single source of truth for UI defaults (Wave 3 must read these
 * constants instead of hard-coding divergent form values).
 */
export function createDefaultVectorMemoryConfig(): ExtendedVectorMemoryConfig {
  return {
    enabled: false,
    autoRetrieve: true,
    embeddingEndpoint: '',
    embeddingApiKey: '',
    embeddingModel: '',
    rerankEnabled: false,
    rerankEndpoint: '',
    rerankApiKey: '',
    rerankModel: '',
    rerankBatchSize: DEFAULT_RERANK_BATCH_SIZE,
    topK: DEFAULT_VECTOR_TOP_K,
    minScore: DEFAULT_VECTOR_MIN_SCORE,
    lexicalWeight: DEFAULT_VECTOR_LEXICAL_WEIGHT,
    vectorWeight: DEFAULT_VECTOR_EMBEDDING_WEIGHT,
    batchSize: DEFAULT_VECTOR_BATCH_SIZE,
    rerankInstruction: DEFAULT_RERANK_INSTRUCTION,
    hybridRetrievalEnabled: true,
    recentFixedInjectCount: DEFAULT_RECENT_FIXED_INJECT_COUNT,
    summaryIndexKeywordMinRows: DEFAULT_SUMMARY_INDEX_KEYWORD_MIN_ROWS,
    recallCandidateLimit: DEFAULT_RECALL_CANDIDATE_LIMIT,
    vectorNamespace: DEFAULT_VECTOR_NAMESPACE,
    keywordGenerationEnabled: false,
    keywordApiPreset: '',
    keywordContextPairCount: DEFAULT_KEYWORD_CONTEXT_PAIR_COUNT,
    keywordGenerationMaxAttempts: DEFAULT_KEYWORD_GENERATION_MAX_ATTEMPTS,
    keywordPromptGroup: createDefaultKeywordPromptGroup(),
    bm25CandidateLimit: DEFAULT_BM25_CANDIDATE_LIMIT,
    rrfK: DEFAULT_RRF_K,
    summaryChunkSentenceCount: DEFAULT_SUMMARY_CHUNK_SENTENCE_COUNT,
    summaryIndexChunkChronicleBySentence: false,
    summaryIndexArchiveMaxConcurrency: DEFAULT_SUMMARY_INDEX_ARCHIVE_MAX_CONCURRENCY,
    summaryIndexArchiveMaxInputChars: DEFAULT_SUMMARY_INDEX_ARCHIVE_MAX_INPUT_CHARS,
    summaryIndexArchiveEmbeddingConcurrency: DEFAULT_SUMMARY_INDEX_ARCHIVE_EMBEDDING_CONCURRENCY,
    summaryIndexRollingDeltaEnabled: false,
    summaryIndexRollingDeltaFoldThreshold: 15,
    summaryIndexV2WriteEnabled: true,
    summaryIndexV2WriteScopeAllowlist: [],
    summaryIndexContentPackWriteEnabled: false,
    summaryIndexContentPackWriteScopeAllowlist: [],
  };
}

/**
 * Normalizes untrusted vector memory configuration, clamping every numeric
 * field to a sane range. `recallCandidateLimit` is auto-corrected to at
 * least `topK` (baseline `getEffectiveSummaryVectorIndexConfig_ACU`), and
 * `summaryIndexKeywordMinRows` is clamped to `>= 1` (baseline validation).
 * `recentFixedInjectCount: 0` stays valid and means "no fixed rows".
 */
export function normalizeVectorMemoryConfig(raw: unknown): ExtendedVectorMemoryConfig {
  const source: Record<string, unknown> = isRecord(raw) ? raw : {};

  const topK = readBoundedInt(
    source['topK'],
    DEFAULT_VECTOR_TOP_K,
    MIN_VECTOR_TOP_K,
    MAX_VECTOR_TOP_K,
  );
  const recallCandidateLimit = Math.max(
    topK,
    readBoundedInt(
      source['recallCandidateLimit'],
      DEFAULT_RECALL_CANDIDATE_LIMIT,
      1,
      5000,
    ),
  );
  const rerankInstructionRaw = source['rerankInstruction'];

  return {
    enabled: readBoolean(source['enabled'], false),
    autoRetrieve: readBoolean(source['autoRetrieve'], true),
    embeddingEndpoint: readTrimmedString(source['embeddingEndpoint']),
    embeddingApiKey: readTrimmedString(source['embeddingApiKey']),
    embeddingModel: readTrimmedString(source['embeddingModel']),
    rerankEnabled: readBoolean(source['rerankEnabled'], false),
    rerankEndpoint: readTrimmedString(source['rerankEndpoint']),
    rerankApiKey: readTrimmedString(source['rerankApiKey']),
    rerankModel: readTrimmedString(source['rerankModel']),
    rerankBatchSize: readBoundedInt(
      source['rerankBatchSize'],
      DEFAULT_RERANK_BATCH_SIZE,
      MIN_RERANK_BATCH_SIZE,
      MAX_RERANK_BATCH_SIZE,
    ),
    topK,
    minScore: readBoundedFloat(
      source['minScore'],
      DEFAULT_VECTOR_MIN_SCORE,
      MIN_VECTOR_MIN_SCORE,
      MAX_VECTOR_MIN_SCORE,
    ),
    lexicalWeight: readBoundedFloat(
      source['lexicalWeight'],
      DEFAULT_VECTOR_LEXICAL_WEIGHT,
      MIN_VECTOR_WEIGHT,
      MAX_VECTOR_WEIGHT,
    ),
    vectorWeight: readBoundedFloat(
      source['vectorWeight'],
      DEFAULT_VECTOR_EMBEDDING_WEIGHT,
      MIN_VECTOR_WEIGHT,
      MAX_VECTOR_WEIGHT,
    ),
    batchSize: readBoundedInt(
      source['batchSize'],
      DEFAULT_VECTOR_BATCH_SIZE,
      MIN_VECTOR_BATCH_SIZE,
      MAX_VECTOR_BATCH_SIZE,
    ),
    rerankInstruction: typeof rerankInstructionRaw === 'string'
      ? rerankInstructionRaw.trim()
      : DEFAULT_RERANK_INSTRUCTION,
    hybridRetrievalEnabled: source['hybridRetrievalEnabled'] !== false,
    recentFixedInjectCount: readBoundedInt(
      source['recentFixedInjectCount'],
      DEFAULT_RECENT_FIXED_INJECT_COUNT,
      0,
      1000,
    ),
    summaryIndexKeywordMinRows: readBoundedInt(
      source['summaryIndexKeywordMinRows'],
      DEFAULT_SUMMARY_INDEX_KEYWORD_MIN_ROWS,
      1,
      10000,
    ),
    recallCandidateLimit,
    vectorNamespace: canonicalVectorNamespace(readTrimmedString(source['vectorNamespace'])),
    keywordGenerationEnabled: source['keywordGenerationEnabled'] === true,
    keywordApiPreset: readTrimmedString(source['keywordApiPreset']),
    keywordContextPairCount: readBoundedInt(
      source['keywordContextPairCount'],
      DEFAULT_KEYWORD_CONTEXT_PAIR_COUNT,
      0,
      100,
    ),
    keywordGenerationMaxAttempts: readBoundedInt(
      source['keywordGenerationMaxAttempts'],
      DEFAULT_KEYWORD_GENERATION_MAX_ATTEMPTS,
      1,
      10,
    ),
    keywordPromptGroup: normalizeKeywordPromptGroup(source['keywordPromptGroup']),
    bm25CandidateLimit: readBoundedInt(
      source['bm25CandidateLimit'],
      DEFAULT_BM25_CANDIDATE_LIMIT,
      1,
      5000,
    ),
    rrfK: readBoundedInt(source['rrfK'], DEFAULT_RRF_K, 1, 1000),
    summaryChunkSentenceCount: readBoundedInt(
      source['summaryChunkSentenceCount'],
      DEFAULT_SUMMARY_CHUNK_SENTENCE_COUNT,
      1,
      100,
    ),
    summaryIndexChunkChronicleBySentence: source['summaryIndexChunkChronicleBySentence'] === true,
    summaryIndexArchiveMaxConcurrency: readBoundedInt(
      source['summaryIndexArchiveMaxConcurrency'],
      DEFAULT_SUMMARY_INDEX_ARCHIVE_MAX_CONCURRENCY,
      1,
      256,
    ),
    summaryIndexArchiveMaxInputChars: readBoundedInt(
      source['summaryIndexArchiveMaxInputChars'],
      DEFAULT_SUMMARY_INDEX_ARCHIVE_MAX_INPUT_CHARS,
      1,
      1000000,
    ),
    summaryIndexArchiveEmbeddingConcurrency: readBoundedInt(
      source['summaryIndexArchiveEmbeddingConcurrency'],
      DEFAULT_SUMMARY_INDEX_ARCHIVE_EMBEDDING_CONCURRENCY,
      1,
      32,
    ),
    summaryIndexRollingDeltaEnabled: source['summaryIndexRollingDeltaEnabled'] === true,
    summaryIndexRollingDeltaFoldThreshold: readBoundedInt(
      source['summaryIndexRollingDeltaFoldThreshold'],
      15,
      1,
      10000,
    ),
    summaryIndexV2WriteEnabled: typeof source['summaryIndexV2WriteEnabled'] === 'boolean'
      ? source['summaryIndexV2WriteEnabled']
      : true,
    summaryIndexV2WriteScopeAllowlist: normalizeStringAllowlist(source['summaryIndexV2WriteScopeAllowlist']),
    summaryIndexContentPackWriteEnabled: source['summaryIndexContentPackWriteEnabled'] === true,
    summaryIndexContentPackWriteScopeAllowlist: normalizeStringAllowlist(
      source['summaryIndexContentPackWriteScopeAllowlist'],
    ),
  };
}

/**
 * True for endpoints the vector HTTP client may call from a TT WebView:
 * `https://`, loopback `http://`, or a same-origin relative proxy path
 * (e.g. `/api/...`, which avoids CORS entirely).
 */
export function isSafeVectorEndpoint(endpoint: string): boolean {
  const trimmed = String(endpoint ?? '').trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/')) return true;
  try {
    const url = new URL(trimmed);
    if (url.protocol === 'https:') return true;
    if (url.protocol !== 'http:') return false;
    const host = url.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
  } catch {
    return false;
  }
}

/**
 * Domain-side validation for Wave 3 UI / build guards. Normalization already
 * clamps numerics, so this mainly reports missing/unsafe endpoints and the
 * rerank endpoint/model pairing. Returns user-facing Chinese messages.
 */
export function validateVectorMemoryConfig(config: ExtendedVectorMemoryConfig): string[] {
  const errors: string[] = [];
  if (config.enabled || config.embeddingEndpoint || config.embeddingModel) {
    if (!config.embeddingEndpoint) {
      errors.push('缺少 embeddingEndpoint');
    } else if (!isSafeVectorEndpoint(config.embeddingEndpoint)) {
      errors.push('embeddingEndpoint 不安全：仅允许 https://、本地 http:// 或同源相对路径');
    }
    if (!config.embeddingModel) {
      errors.push('缺少 embeddingModel');
    }
  }
  if ((config.summaryIndexKeywordMinRows ?? 0) < 1) {
    errors.push('summaryIndexKeywordMinRows 必须大于 0');
  }
  if ((config.recallCandidateLimit ?? 0) < config.topK) {
    errors.push('recallCandidateLimit 不能小于 topK');
  }
  if (config.summaryIndexArchiveMaxInputChars < 1) {
    errors.push('summaryIndexArchiveMaxInputChars 必须大于 0');
  }
  if (config.bm25CandidateLimit < 1) {
    errors.push('bm25CandidateLimit 必须大于 0');
  }
  if (config.rrfK < 1) {
    errors.push('rrfK 必须大于 0');
  }
  const hasRerankEndpoint = config.rerankEndpoint.trim().length > 0;
  const hasRerankModel = config.rerankModel.trim().length > 0;
  if (hasRerankEndpoint !== hasRerankModel) {
    errors.push('rerankEndpoint 和 rerankModel 必须同时填写或同时留空');
  }
  return errors;
}

/**
 * Canonicalizes `(chatId, isolationKey)` into `chatId::slot`.
 * Empty or whitespace-only `isolationKey` maps to `'default'`.
 *
 * Optional `vectorNamespace` partitions the scope (`ns::chatId::slot`) for
 * every non-default namespace, wiring the previously inert namespace field.
 * The default namespace keeps the legacy `chatId::slot` shape so existing
 * persisted indexes remain addressable. BOTH `'chat'` (baseline `d681465c`
 * default) and the rewrite-era `'default'` (and empty) denote that same
 * canonical default namespace, so migrated and rewrite-era configs route
 * to the exact same scope partition instead of splitting user indexes.
 */
export function normalizeVectorScope(chatId: string, isolationKey: string, vectorNamespace?: string): string {
  const normalizedChatId = String(chatId ?? '').trim();
  const trimmedIsolation = String(isolationKey ?? '').trim();
  const slot = trimmedIsolation.length > 0 ? trimmedIsolation : DEFAULT_VECTOR_SCOPE_SLOT;
  const namespace = String(vectorNamespace ?? '').trim();
  const base = `${normalizedChatId}::${slot}`;
  return !isDefaultVectorNamespace(namespace) ? `${namespace}::${base}` : base;
}

/**
 * Normalizes an endpoint URL string for identity fingerprinting.
 */
export function normalizeEmbeddingEndpointKey(endpoint: string): string {
  return String(endpoint ?? '').trim().replace(/\/+$/, '');
}

/**
 * Builds a deterministic `VectorEmbeddingIdentity` used to detect index incompatibility
 * when embedding endpoint, model, vector dimension, or source text version changes.
 */
export function buildEmbeddingIdentity(
  config: VectorMemoryConfig,
  dimension: number,
  sourceTextVersion: number = DEFAULT_VECTOR_SOURCE_TEXT_VERSION,
): VectorEmbeddingIdentity {
  const safeDimension = Number.isFinite(dimension) ? Math.max(0, Math.floor(dimension)) : 0;
  const safeVersion = Number.isFinite(sourceTextVersion)
    ? Math.max(1, Math.floor(sourceTextVersion))
    : DEFAULT_VECTOR_SOURCE_TEXT_VERSION;

  return {
    endpointFingerprint: computeFingerprintHex(normalizeEmbeddingEndpointKey(config.embeddingEndpoint)),
    model: config.embeddingModel.trim(),
    dimension: safeDimension,
    sourceTextVersion: safeVersion,
  };
}
