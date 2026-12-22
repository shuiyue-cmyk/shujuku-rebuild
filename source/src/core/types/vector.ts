/**
 * Vector index (crossfire recall) and content optimization contracts.
 * Persisted vector settings keep the flat legacy field names from
 * `globalMeta.vectorMemoryConfigGlobal` / `settings_ACU.contentOptimizationSettings`.
 */

import type { PromptSegment } from './ai';

// ─── Vector configuration ───────────────────────────────────────────────────

/** Embedding endpoint and batching fields shared by the flat vector config. */
export interface VectorEmbeddingConfig {
  embeddingEndpoint: string;
  embeddingApiKey: string;
  embeddingModel: string;
  /** Rows per embedding request (legacy name; not a concurrency setting). */
  summaryIndexArchiveMaxConcurrency: number;
  summaryIndexArchiveMaxInputChars: number;
  summaryIndexArchiveEmbeddingConcurrency: number;
}

export interface VectorRerankConfig {
  rerankEndpoint: string;
  rerankApiKey: string;
  rerankModel: string;
  rerankInstruction: string;
  rerankBatchSize: number;
}

export interface VectorIndexConfig extends VectorEmbeddingConfig, VectorRerankConfig {
  enabled: boolean;
  topK: number;
  minScore: number;
  recallCandidateLimit: number;
  hybridRetrievalEnabled: boolean;
  bm25CandidateLimit: number;
  rrfK: number;
  /** Total-row gate; legacy name mentions keyword min rows. */
  summaryIndexKeywordMinRows: number;
  summaryChunkSentenceCount: number;
  summaryIndexChunkChronicleBySentence?: boolean;
  recentFixedInjectCount: number;
  vectorNamespace: string;
  summaryIndexV2WriteEnabled: boolean;
  summaryIndexV2WriteScopeAllowlist: string[];
  summaryIndexRollingDeltaEnabled: boolean;
  summaryIndexRollingDeltaFoldThreshold: number;
  summaryIndexContentPackWriteEnabled: boolean;
  summaryIndexContentPackWriteScopeAllowlist: string[];
  keywordApiPreset: string;
  keywordGenerationEnabled: boolean;
  keywordContextPairCount: number;
  keywordGenerationMaxAttempts: number;
  keywordPromptGroup: PromptSegment[];
}

export const VECTOR_RERANK_STATUSES = [
  'applied',
  'not_configured',
  'no_candidates',
  'skipped_within_topk',
  'empty_response',
  'failed',
] as const;
export type VectorRerankStatus = (typeof VECTOR_RERANK_STATUSES)[number];

export const VECTOR_INDEX_STATUSES = [
  'none',
  'building',
  'uploading',
  'ready',
  'missing',
  'corrupt',
  'incompatible',
  'upload_failed',
  'rebuild_required',
  'delete_pending',
  'delete_failed',
  'superseded',
] as const;
export type VectorIndexStatus = (typeof VECTOR_INDEX_STATUSES)[number];

/** Canonical index identity; empty isolation is normalized to `'default'` at the boundary. */
export interface VectorIndexScope {
  chatKey: string;
  isolationKey: string;
  sourceTableKey: string;
}

export interface VectorEmbeddingIdentity {
  endpointFingerprint: string;
  model: string;
  dimension: number;
  sourceTextVersion: number;
}

// ─── Vector records ─────────────────────────────────────────────────────────

export interface VectorChunk {
  chunkId: string;
  /** Present for content-addressed mirror/pack chunks. */
  chunkKey?: string;
  rowKey: string;
  text: string;
  /** In-memory form is Float32Array; legacy cached form may be number[]. */
  vector: Float32Array | number[];
  sequence?: number;
  sourceFingerprint?: string;
  textHash?: string;
  embeddingModel?: string;
  dimension?: number;
}

export interface VectorIndexRow {
  rowId: string;
  rowKey: string;
  rowOrder: number;
  timeSpan: string;
  location: string;
  summary: string;
  indexCode: string;
  vectorSourceHash?: string;
  chunkIds?: string[];
}

export interface VectorIndexRecord {
  indexId: string;
  scope: VectorIndexScope;
  embedding: VectorEmbeddingIdentity;
  checkpointId?: string;
  writeGeneration?: string;
  vectorRevision?: string;
  status?: VectorIndexStatus;
  rows: VectorIndexRow[];
  chunks: VectorChunk[];
  updatedAt: string | number;
}

export interface VectorSearchQuery {
  queryText: string;
  userInput?: string;
  keywords?: string[];
  queryVector?: Float32Array | number[];
  scope?: VectorIndexScope;
  topK?: number;
  minScore?: number;
  candidateLimit?: number;
  bm25CandidateLimit?: number;
  rrfK?: number;
  hybrid?: boolean;
  rerank?: boolean;
  recentFixedCount?: number;
  signal?: AbortSignal | null;
}

export interface VectorSearchHit {
  row: VectorIndexRow;
  chunk?: VectorChunk;
  score: number;
  denseScore?: number;
  sparseScore?: number;
  rerankScore?: number;
  rank?: number;
  source: 'dense' | 'sparse' | 'hybrid' | 'rerank' | 'recent_fixed';
}

export interface VectorSearchResult {
  hits: VectorSearchHit[];
  rerankStatus: VectorRerankStatus;
  denseCandidateCount?: number;
  sparseCandidateCount?: number;
  fusionCandidateCount?: number;
  rerankDocumentCount?: number;
  rerankError?: string;
}

// ─── Content optimization ───────────────────────────────────────────────────

export interface TextRulePair {
  start: string;
  end: string;
}

export type DecisionGateProvider = 'openrouter' | 'siliconflow';

/** Pre-replacement quality judge configuration. */
export interface DecisionGateConfig {
  enabled: boolean;
  provider: DecisionGateProvider;
  /** OpenRouter key (legacy field name). */
  apiKey: string;
  /** OpenRouter model (legacy field name). */
  model: string;
  siliconflowApiKey: string;
  siliconflowModel: string;
  /** Replace only when the "good" probability reaches this percentage. */
  threshold: number;
}

export interface ContentOptimizationPromptPreset {
  name: string;
  promptGroup: PromptSegment[];
}

/** Persisted `settings_ACU.contentOptimizationSettings`. */
export interface ContentOptimizationConfig {
  enabled: boolean;
  apiPreset: string;
  seamlessMode: boolean;
  autoApply: boolean;
  showDiff: boolean;
  parallelMode: boolean;
  ignoreMvuUpdate: boolean;
  minLength: number;
  maxOptimizations: number;
  loopCount: number;
  retryCount: number;
  extractTags: string;
  excludeTags: string;
  extractRules: TextRulePair[];
  excludeRules: TextRulePair[];
  promptGroup: PromptSegment[];
  promptPresets: ContentOptimizationPromptPreset[];
  decisionGate: DecisionGateConfig;
}

export interface ContentOptimizationRequest {
  content: string;
  userMessage?: string;
  currentLoop?: number;
  totalLoops?: number;
  config?: ContentOptimizationConfig;
  apiPreset?: string;
  maxLength?: number;
  signal?: AbortSignal | null;
}

export interface ContentOptimizationItem {
  type: 'replace';
  original: string;
  optimized: string;
  plan?: string;
  reason?: string;
  strategy?: string;
  description?: string;
  note?: string;
}

export interface ContentOptimizationResult {
  success: boolean;
  optimizations?: ContentOptimizationItem[];
  summary?: string;
  optimizedContent?: string;
  appliedCount?: number;
  failedCount?: number;
  error?: string;
  retryExhausted?: boolean;
  /** True when every suggestion was dropped or matched no text; nothing written back. */
  noOp?: boolean;
  cancelled?: boolean;
  cancelReason?: string;
}

/** Base-content cache record for "re-optimize" undo (`ACU_LAST_OPTIMIZATION_BASE`). */
export interface OptimizationCacheRecord {
  messageIndex: number;
  messageId: string;
  baseContent: string;
  chatKey: string;
  updatedAt: number;
}

export type AutoChainKind = 'content_replacement' | 'auto_table_fill';

/** Echo-dedupe entry for automatic replacement / fill chains. */
export interface AutoChainProcessedRecord {
  chain: AutoChainKind;
  messageIndex: number;
  messageId: string;
  contentHash: string;
  chatKey: string;
  updatedAt: number;
}
