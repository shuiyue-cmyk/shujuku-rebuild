/**
 * domain/vector/vector-domain.ts — Vector / Crossfire Domain Service implementing
 * `IVectorDomain` with explicit dependency injection, recall-pause integration,
 * incremental chronicle indexing, hybrid search, and optional reranking.
 *
 * Zero global mutable state, zero legacy imports.
 */

import { NOOP_LOGGER, SYSTEM_CLOCK, type Clock, type Logger } from '../../core/contracts';
import {
  getSortedSheets,
  type TableCatalog,
  type TableCellValue,
  type TableSheet,
} from '../../core/table-model';
import type { UdbV3VectorPackRef } from '../../infra/persistence/types';
import type { ISettingsDomain } from '../contracts';
import type { IRecallDomain } from '../m4-contracts';
import type {
  IExternalVectorFileStore,
  IVectorDomain,
  VectorChunkRecord,
  VectorEmbeddingIdentity,
  VectorMemoryConfig,
  VectorSearchResult,
  VectorSyncResult,
} from '../m5-contracts';
import { VectorHttpClient } from './embedding-rerank-client';
import { rankHybridHits } from './hybrid-retrieval';
import {
  buildEmbeddingIdentity,
  computeFingerprintHex,
  createDefaultVectorMemoryConfig,
  DEFAULT_VECTOR_SOURCE_TEXT_VERSION,
  MAX_VECTOR_TOP_K,
  MIN_VECTOR_TOP_K,
  normalizeEmbeddingEndpointKey,
  normalizeVectorMemoryConfig,
  normalizeVectorScope,
} from './vector-config';
import {
  createBrowserVectorFileStore,
  VectorIndexStore,
  type ChronicleRowInput,
} from './vector-index-store';

// ─── Chronicle Row Extraction ───────────────────────────────────────────────

const CHRONICLE_SHEET_NAME_PATTERN = /纪要|大纲|总结|编年史|summary|chronicle|outline/i;
const INDEX_CODE_HEADERS = ['编码索引', '索引编码', '纪要编码', 'index_code', 'code_index', '事件编码'] as const;
const CONTENT_HEADERS = [
  '概要', '概览', '概述', '摘要', 'summary',
  '纪要', '纪要内容', '纪要正文', '事件纪要', '详细纪要', '正文', 'chronicle',
  '关键对话', '重要对话', '关键台词', '关键对白', 'key_dialogue',
  '召回标签', '召回锚点', 'recall_tags',
] as const;

function normalizeHeaderCell(value: TableCellValue | undefined): string {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
}

function formatCellText(value: TableCellValue | undefined): string {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function findChronicleSheet(
  catalog: TableCatalog,
): { readonly sheetKey: string; readonly sheet: TableSheet } | null {
  const sheets = getSortedSheets(catalog);

  // Pass 1: sheet name matches chronicle convention AND has code + content columns.
  for (const entry of sheets) {
    if (!CHRONICLE_SHEET_NAME_PATTERN.test(entry.sheet.name)) continue;
    const headerRow = entry.sheet.content[0];
    if (!Array.isArray(headerRow)) continue;
    const headers = headerRow.map(normalizeHeaderCell);
    const hasCode = headers.some(h => INDEX_CODE_HEADERS.includes(h as (typeof INDEX_CODE_HEADERS)[number]));
    const hasContent = headers.some(h => CONTENT_HEADERS.includes(h as (typeof CONTENT_HEADERS)[number]));
    if (hasCode && hasContent) {
      return entry;
    }
  }

  // Pass 2: sheet name matches chronicle convention with any header row.
  for (const entry of sheets) {
    if (CHRONICLE_SHEET_NAME_PATTERN.test(entry.sheet.name)) {
      return entry;
    }
  }

  // Pass 3: any sheet with code + content columns.
  for (const entry of sheets) {
    const headerRow = entry.sheet.content[0];
    if (!Array.isArray(headerRow)) continue;
    const headers = headerRow.map(normalizeHeaderCell);
    const hasCode = headers.some(h => INDEX_CODE_HEADERS.includes(h as (typeof INDEX_CODE_HEADERS)[number]));
    const hasContent = headers.some(h => CONTENT_HEADERS.includes(h as (typeof CONTENT_HEADERS)[number]));
    if (hasCode && hasContent) {
      return entry;
    }
  }

  return null;
}

function extractChronicleRows(catalog: TableCatalog): {
  readonly sourceTableKey: string;
  readonly rows: ChronicleRowInput[];
} {
  const target = findChronicleSheet(catalog);
  if (!target) {
    return { sourceTableKey: '', rows: [] };
  }

  const content = target.sheet.content;
  const headerRow = content[0];
  if (!Array.isArray(headerRow)) {
    return { sourceTableKey: target.sheetKey, rows: [] };
  }

  const normalizedHeaders = headerRow.map(normalizeHeaderCell);
  const codeCol = normalizedHeaders.findIndex(h =>
    INDEX_CODE_HEADERS.includes(h as (typeof INDEX_CODE_HEADERS)[number]),
  );

  const rows: ChronicleRowInput[] = [];
  for (let i = 1; i < content.length; i += 1) {
    const rawRow = content[i];
    if (!Array.isArray(rawRow)) continue;

    const parts: string[] = [];
    for (let col = 0; col < rawRow.length; col += 1) {
      const value = formatCellText(rawRow[col]);
      if (!value) continue;
      if (col === 0) continue; // skip internal row_id from semantic embedding text
      const headerLabel = formatCellText(headerRow[col]);
      parts.push(headerLabel ? `${headerLabel}: ${value}` : value);
    }

    const text = parts.join('\n').trim();
    if (!text) continue;

    const rawRowId = formatCellText(rawRow[0]);
    const codeValue = codeCol >= 0 ? formatCellText(rawRow[codeCol]) : '';
    const rowKey = rawRowId || codeValue || `row_${i}`;

    rows.push({
      rowKey,
      rowOrder: i - 1,
      text,
      textHash: computeFingerprintHex(text),
    });
  }

  return { sourceTableKey: target.sheetKey, rows };
}

function isEmbeddingIdentityCompatible(
  existing: VectorEmbeddingIdentity | null,
  config: VectorMemoryConfig,
): boolean {
  if (!existing) return false;
  const endpointFingerprint = computeFingerprintHex(normalizeEmbeddingEndpointKey(config.embeddingEndpoint));
  return (
    existing.endpointFingerprint === endpointFingerprint
    && existing.model === config.embeddingModel.trim()
    && existing.sourceTextVersion === DEFAULT_VECTOR_SOURCE_TEXT_VERSION
  );
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return error instanceof Error && error.name === 'AbortError';
}

// ─── VectorDomainService ────────────────────────────────────────────────────

export interface VectorDomainDeps {
  readonly settings?: ISettingsDomain;
  readonly recallDomain?: IRecallDomain;
  readonly httpClient?: VectorHttpClient;
  readonly indexStore?: VectorIndexStore;
  readonly externalStore?: IExternalVectorFileStore;
  readonly clock?: Clock;
  readonly logger?: Logger;
}

/**
 * Orchestrates vector chronicle indexing, recall-pause gating, hybrid retrieval,
 * optional reranking, and external pack mirror tracking.
 */
export class VectorDomainService implements IVectorDomain {
  private readonly settings: ISettingsDomain | undefined;
  private readonly recallDomain: IRecallDomain | undefined;
  private readonly httpClient: VectorHttpClient;
  private readonly indexStore: VectorIndexStore;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private disposed = false;

  constructor(deps: VectorDomainDeps = {}) {
    this.settings = deps.settings;
    this.recallDomain = deps.recallDomain;
    this.clock = deps.clock ?? SYSTEM_CLOCK;
    this.logger = deps.logger ?? NOOP_LOGGER;
    this.httpClient = deps.httpClient ?? new VectorHttpClient({ logger: this.logger });
    if (deps.indexStore) {
      this.indexStore = deps.indexStore;
    } else {
      const externalStore = deps.externalStore ?? createBrowserVectorFileStore();
      this.indexStore = new VectorIndexStore({
        ...(externalStore !== undefined ? { externalStore } : {}),
        clock: this.clock,
        logger: this.logger,
      });
    }
  }

  /**
   * Returns normalized vector memory configuration without mutating persisted settings.
   */
  getConfig(): VectorMemoryConfig {
    if (!this.settings) {
      return createDefaultVectorMemoryConfig();
    }
    const snapshot = this.settings.getSnapshot();
    const rawGlobal = snapshot?.globalMeta?.vectorMemoryConfigGlobal;
    return normalizeVectorMemoryConfig(rawGlobal);
  }

  /**
   * Incrementally synchronizes the chronicle vector index for `(chatId, isolationKey)`.
   * Unchanged rows matching cached `textHash` reuse existing vectors without re-embedding.
   * Immediately pauses without altering user config when `recallDomain.shouldPauseVectorAutoRecall()` is true.
   */
  async syncChronicleIndex(options: {
    chatId: string;
    isolationKey: string;
    catalog: TableCatalog;
    forceRebuild?: boolean;
    signal?: AbortSignal;
  }): Promise<VectorSyncResult> {
    if (this.recallDomain?.shouldPauseVectorAutoRecall()) {
      return {
        ok: true,
        pausedByRecall: true,
        indexedRows: 0,
        skippedRows: 0,
        removedRows: 0,
        mirrorRef: null,
      };
    }

    if (this.disposed) {
      return {
        ok: false,
        indexedRows: 0,
        skippedRows: 0,
        removedRows: 0,
        mirrorRef: null,
        error: 'Vector domain disposed',
      };
    }

    if (options.signal?.aborted) {
      return {
        ok: false,
        indexedRows: 0,
        skippedRows: 0,
        removedRows: 0,
        mirrorRef: null,
        error: 'Operation aborted',
      };
    }

    const config = this.getConfig();
    if (!config.enabled) {
      return {
        ok: true,
        indexedRows: 0,
        skippedRows: 0,
        removedRows: 0,
        mirrorRef: null,
      };
    }

    const scopeKey = normalizeVectorScope(options.chatId, options.isolationKey);

    try {
      const { sourceTableKey, rows } = extractChronicleRows(options.catalog);
      if (this.indexStore.getScopeChunks(scopeKey).length === 0) {
        await this.indexStore.loadScopeFromExternalStore(scopeKey);
      }
      const cachedIdentity = this.indexStore.getScopeIdentity(scopeKey);
      const identityCompatible = isEmbeddingIdentityCompatible(cachedIdentity, config);

      const existingChunks = options.forceRebuild || !identityCompatible
        ? []
        : this.indexStore.getScopeChunks(scopeKey);

      const diff = this.indexStore.diffChronicleRows(existingChunks, rows);

      const nextChunks: VectorChunkRecord[] = [];
      for (const match of diff.unchanged) {
        nextChunks.push({
          chunkId: `${sourceTableKey}:${match.row.rowKey}`,
          rowKey: match.row.rowKey,
          rowOrder: match.row.rowOrder,
          text: match.row.text,
          vector: match.existing.vector,
          textHash: match.row.textHash,
        });
      }

      if (diff.toEmbed.length > 0) {
        const textsToEmbed = diff.toEmbed.map(row => row.text);
        const vectors = await this.httpClient.embedTexts(textsToEmbed, config, options.signal);
        for (let i = 0; i < diff.toEmbed.length; i += 1) {
          const row = diff.toEmbed[i];
          const vector = vectors[i];
          if (!row || !vector) {
            throw new Error(`Missing embedding vector returned for row index ${i}`);
          }
          nextChunks.push({
            chunkId: `${sourceTableKey}:${row.rowKey}`,
            rowKey: row.rowKey,
            rowOrder: row.rowOrder,
            text: row.text,
            vector,
            textHash: row.textHash,
          });
        }
      }

      const firstChunk = nextChunks[0];
      const dimension = firstChunk ? firstChunk.vector.length : (cachedIdentity?.dimension ?? 0);
      const identity = buildEmbeddingIdentity(config, dimension, DEFAULT_VECTOR_SOURCE_TEXT_VERSION);

      const mirrorRef = await this.indexStore.upsertScopeState(
        scopeKey,
        nextChunks,
        sourceTableKey,
        identity,
      );

      return {
        ok: true,
        indexedRows: diff.toEmbed.length,
        skippedRows: diff.unchanged.length,
        removedRows: diff.removedRowKeys.length,
        mirrorRef,
      };
    } catch (error) {
      if (isAbortError(error, options.signal)) {
        return {
          ok: false,
          indexedRows: 0,
          skippedRows: 0,
          removedRows: 0,
          mirrorRef: null,
          error: 'Operation aborted',
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn('[VectorDomain] syncChronicleIndex failed:', message);
      return {
        ok: false,
        indexedRows: 0,
        skippedRows: 0,
        removedRows: 0,
        mirrorRef: null,
        error: message,
      };
    }
  }

  /**
   * Executes hybrid vector + lexical search over the cached index for `(chatId, isolationKey)`,
   * optionally reranking top candidates when `config.rerankEnabled` is true.
   * Immediately pauses without altering user config when `recallDomain.shouldPauseVectorAutoRecall()` is true.
   */
  async search(options: {
    chatId: string;
    isolationKey: string;
    query: string;
    topK?: number;
    signal?: AbortSignal;
  }): Promise<VectorSearchResult> {
    const startedAt = this.clock.now();
    const elapsed = (): number => Math.max(0, this.clock.now() - startedAt);

    if (this.recallDomain?.shouldPauseVectorAutoRecall()) {
      return {
        ok: true,
        pausedByRecall: true,
        hits: [],
        durationMs: elapsed(),
      };
    }

    if (this.disposed) {
      return {
        ok: false,
        hits: [],
        durationMs: elapsed(),
        error: 'Vector domain disposed',
      };
    }

    if (options.signal?.aborted) {
      return {
        ok: false,
        hits: [],
        durationMs: elapsed(),
        error: 'Operation aborted',
      };
    }

    const config = this.getConfig();
    if (!config.enabled) {
      return {
        ok: true,
        hits: [],
        durationMs: elapsed(),
      };
    }

    const query = String(options.query ?? '').trim();
    if (!query) {
      return {
        ok: true,
        hits: [],
        durationMs: elapsed(),
      };
    }

    const scopeKey = normalizeVectorScope(options.chatId, options.isolationKey);
    let chunks = this.indexStore.getScopeChunks(scopeKey);
    if (chunks.length === 0) {
      chunks = await this.indexStore.loadScopeFromExternalStore(scopeKey);
    }
    if (chunks.length === 0) {
      return {
        ok: true,
        hits: [],
        durationMs: elapsed(),
      };
    }

    const effectiveTopK = options.topK !== undefined && Number.isFinite(options.topK)
      ? Math.min(MAX_VECTOR_TOP_K, Math.max(MIN_VECTOR_TOP_K, Math.round(options.topK)))
      : config.topK;

    try {
      const embedded = await this.httpClient.embedTexts([query], config, options.signal);
      const queryVector = embedded[0];
      if (!queryVector) {
        throw new Error('Embedding endpoint returned no vector for query');
      }

      const canRerank =
        config.rerankEnabled
        && config.rerankEndpoint.trim().length > 0
        && config.rerankModel.trim().length > 0;

      if (canRerank) {
        const candidatePoolSize = Math.min(chunks.length, Math.max(effectiveTopK * 3, 20));
        const preRankedHits = rankHybridHits({
          query,
          queryVector,
          chunks,
          topK: candidatePoolSize,
          minScore: 0,
          vectorWeight: config.vectorWeight,
          lexicalWeight: config.lexicalWeight,
        });

        const chunkByRowKey = new Map<string, VectorChunkRecord>();
        for (const chunk of chunks) {
          chunkByRowKey.set(chunk.rowKey, chunk);
        }

        const candidateChunks: VectorChunkRecord[] = [];
        for (const hit of preRankedHits) {
          const chunk = chunkByRowKey.get(hit.rowKey);
          if (chunk) {
            candidateChunks.push(chunk);
          }
        }

        if (candidateChunks.length > 0) {
          try {
            const rerankScores = await this.httpClient.rerankDocuments(
              query,
              candidateChunks.map(c => c.text),
              config,
              options.signal,
            );
            const rerankedHits = rankHybridHits({
              query,
              queryVector,
              chunks: candidateChunks,
              topK: effectiveTopK,
              minScore: config.minScore,
              vectorWeight: config.vectorWeight,
              lexicalWeight: config.lexicalWeight,
              rerankScores,
            });
            return {
              ok: true,
              hits: rerankedHits,
              durationMs: elapsed(),
            };
          } catch (rerankError) {
            if (isAbortError(rerankError, options.signal)) {
              throw rerankError;
            }
            const message = rerankError instanceof Error ? rerankError.message : String(rerankError);
            this.logger.warn('[VectorDomain] Rerank failed, falling back to hybrid ranking:', message);
          }
        }
      }

      const hits = rankHybridHits({
        query,
        queryVector,
        chunks,
        topK: effectiveTopK,
        minScore: config.minScore,
        vectorWeight: config.vectorWeight,
        lexicalWeight: config.lexicalWeight,
      });

      return {
        ok: true,
        hits,
        durationMs: elapsed(),
      };
    } catch (error) {
      if (isAbortError(error, options.signal)) {
        return {
          ok: false,
          hits: [],
          durationMs: elapsed(),
          error: 'Operation aborted',
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn('[VectorDomain] search failed:', message);
      return {
        ok: false,
        hits: [],
        durationMs: elapsed(),
        error: message,
      };
    }
  }

  getScopeChunks(chatId: string, isolationKey: string): readonly VectorChunkRecord[] {
    return this.indexStore.getScopeChunks(normalizeVectorScope(chatId, isolationKey));
  }

  async hydrateScope(chatId: string, isolationKey: string): Promise<readonly VectorChunkRecord[]> {
    return this.indexStore.loadScopeFromExternalStore(normalizeVectorScope(chatId, isolationKey));
  }

  getPackRefs(chatId: string, isolationKey: string): readonly UdbV3VectorPackRef[] {
    return this.indexStore.getPackRefs(normalizeVectorScope(chatId, isolationKey));
  }

  clearScopeCache(chatId: string, isolationKey: string): void {
    this.indexStore.clearScope(normalizeVectorScope(chatId, isolationKey));
  }

  dispose(): void {
    this.disposed = true;
    this.indexStore.clearAll();
  }
}
