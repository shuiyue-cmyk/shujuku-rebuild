/**
 * domain/vector/vector-domain.ts — Vector / Crossfire Domain Service implementing
 * `IVectorDomain` with explicit dependency injection, recall-pause integration,
 * incremental chronicle indexing, hybrid (dense + BM25/RRF) search, optional
 * reranking, keyword generation, and crossfire worldbook summary-index writing.
 *
 * Wave 2 restorations from baseline `d681465c`:
 * - persistence defaults to IndexedDB (never `localStorage`); "clear temp
 *   cache" is memory-only and never deletes persisted packs;
 * - worldbook export is the compact 时间|地点|概要|编码索引 table in original
 *   row order (full chronicle text is only embedded/reranked, never exported);
 * - entry comment carries the `ACU-[iso]-` isolation prefix and honors
 *   existing `enabled` / 0TK mode;
 * - keyword generation pipeline (5 UI controls) runs when an `IAiGateway`
 *   is injected by the composition root;
 * - min-rows gate, recall candidate limit, rerank-skip, fixed-row TopK
 *   exclusion, archive sentence chunking + batch budgets, long-query
 *   truncation retry, and 8s whole-search dedupe.
 *
 * Zero global mutable state, zero legacy imports.
 */

import { NOOP_LOGGER, SYSTEM_CLOCK, type Clock, type IHostGateway, type Logger, type WorldbookEntryRecord } from '../../core/contracts';
import {
  getSortedSheets,
  type TableCatalog,
  type TableCellValue,
  type TableSheet,
} from '../../core/table-model';
import type { UdbV3VectorMirrorRef, UdbV3VectorPackRef } from '../../infra/persistence/types';
import type { ApiPresetConfig, IAiGateway, ISettingsDomain, AiChatMessage } from '../contracts';
import type { IRecallDomain } from '../m4-contracts';
import type {
  IExternalVectorFileStore,
  IVectorDomain,
  VectorChunkRecord,
  VectorEmbeddingIdentity,
  VectorMemoryConfig,
  VectorSearchHit,
  VectorSearchResult,
  VectorSyncResult,
} from '../m5-contracts';
import {
  EMBEDDING_QUERY_RETRY_MAX_CHARS,
  VectorHttpClient,
  type VectorApiCallLogFinishEvent,
  type VectorApiCallLogStartEvent,
} from './embedding-rerank-client';
import { rankHybridHits, type ChronicleDisplayFields } from './hybrid-retrieval';
import {
  buildKeywordsQueryText,
  buildRecentContextFromChat,
  generateCrossfireKeywords,
} from './keyword-generation';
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
  validateVectorMemoryConfig,
  type ExtendedVectorMemoryConfig,
} from './vector-config';
import {
  createDefaultVectorFileStore,
  VectorIndexStore,
  type ChronicleRowInput,
  type LegacyVectorHotCacheReader,
  type VectorScopeInspection,
} from './vector-index-store';

export const CROSSFIRE_SUMMARY_INDEX_ENTRY_NAME = 'TavernDB-ACU-CustomExport-纪要索引';
export const CROSSFIRE_SUMMARY_INDEX_DEDUP_MS = 8_000;

/** Isolation-prefixed worldbook comment for the crossfire index entry (shared naming with injection-engine). */
export function getCrossfireSummaryIndexEntryComment(isolationKey?: string): string {
  const normalized = String(isolationKey ?? '').trim();
  const prefix = normalized ? `ACU-[${normalized}]-` : '';
  return `${prefix}${CROSSFIRE_SUMMARY_INDEX_ENTRY_NAME}`;
}

/**
 * Normalizes a host chat identifier for vector-chat identity comparisons
 * (baseline `cleanChatName_ACU`): strips any path prefix and a trailing
 * `.jsonl`/`.json` extension. Returns `''` for empty input (callers treat
 * that as "no chat name", e.g. chat-deletion GC skips cleanup).
 */
export function cleanVectorChatName(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const parts = raw.split(/[\\/]/);
  const base = parts[parts.length - 1] ?? '';
  return base.replace(/\.jsonl$/i, '').replace(/\.json$/i, '');
}

/** Row input accepted by the crossfire exporter (search hits and recent fixed rows). */
export interface CrossfireIndexRowInput {
  readonly rowKey: string;
  readonly text: string;
  readonly rowOrder?: number;
  readonly timeSpan?: string;
  readonly location?: string;
  readonly summary?: string;
  readonly indexCode?: string;
}

const TIME_HEADERS = ['时间跨度', '时间', '阶段', '时段'] as const;
const LOCATION_HEADERS = ['地点', '位置', '场景', '场所'] as const;
const SUMMARY_HEADERS = ['概要', '概览', '概述', '摘要', 'summary'] as const;
const CHRONICLE_HEADERS = ['纪要', '纪要内容', '纪要正文', '事件纪要', '详细纪要', '正文', 'chronicle'] as const;
const INDEX_CODE_HEADERS = ['编码索引', '索引编码', '纪要编码', 'index_code', 'code_index', '事件编码'] as const;
const CONTENT_HEADERS = [
  ...SUMMARY_HEADERS,
  ...CHRONICLE_HEADERS,
  '关键对话', '重要对话', '关键台词', '关键对白', 'key_dialogue',
  '召回标签', '召回锚点', 'recall_tags',
] as const;

const CHRONICLE_SHEET_NAME_PATTERN = /纪要|大纲|总结|编年史|summary|chronicle|outline/i;
const OUTLINE_ONLY_SHEET_NAME_PATTERN = /大纲|outline/i;
const CHRONICLE_NAME_STRONG_PATTERN = /纪要|总结|编年史|summary|chronicle/i;

function normalizeHeaderCell(value: TableCellValue | undefined): string {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
}

function normalizedAliases(aliases: readonly string[]): string[] {
  return aliases.map(alias => alias.toLowerCase().replace(/\s+/g, ''));
}

function formatCellText(value: TableCellValue | undefined): string {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function headerHasAlias(headers: readonly string[], aliases: readonly string[]): boolean {
  const wanted = normalizedAliases(aliases);
  return headers.some(header => wanted.includes(header));
}

function findHeaderColumn(headers: readonly string[], aliases: readonly string[]): number {
  const wanted = normalizedAliases(aliases);
  return headers.findIndex(header => wanted.includes(header));
}

function sheetHasCodeAndContent(sheet: TableSheet): boolean {
  const headerRow = sheet.content[0];
  if (!Array.isArray(headerRow)) return false;
  const headers = headerRow.map(normalizeHeaderCell);
  return headerHasAlias(headers, INDEX_CODE_HEADERS) && headerHasAlias(headers, CONTENT_HEADERS);
}

/**
 * Locates the chronicle sheet. Order (Wave 2 fix for the outline-table trap):
 * 1) name match AND code+content columns; 2) ANY sheet with code+content
 * columns (before name-only fallback, so a renamed-header chronicle table
 * wins over an unrelated 大纲表）; 3) strong chronicle name; 4) any name match.
 * Exported so the host router can share one selection for fixed rows + index.
 */
export function findChronicleSheet(
  catalog: TableCatalog,
): { readonly sheetKey: string; readonly sheet: TableSheet } | null {
  const sheets = getSortedSheets(catalog);

  for (const entry of sheets) {
    if (!CHRONICLE_SHEET_NAME_PATTERN.test(entry.sheet.name)) continue;
    if (sheetHasCodeAndContent(entry.sheet)) return entry;
  }

  for (const entry of sheets) {
    if (sheetHasCodeAndContent(entry.sheet)) return entry;
  }

  for (const entry of sheets) {
    if (!CHRONICLE_NAME_STRONG_PATTERN.test(entry.sheet.name)) continue;
    if (OUTLINE_ONLY_SHEET_NAME_PATTERN.test(entry.sheet.name) && !CHRONICLE_NAME_STRONG_PATTERN.test(entry.sheet.name.replace(/大纲|outline/gi, ''))) {
      continue;
    }
    return entry;
  }

  for (const entry of sheets) {
    if (CHRONICLE_SHEET_NAME_PATTERN.test(entry.sheet.name)) return entry;
  }

  return null;
}

/** Splits text into sentences (baseline archive regex). */
export function splitSentencesForChunking(text: string): string[] {
  const normalized = String(text ?? '').trim();
  if (!normalized) return [];
  const matches = normalized.match(/[^。！？!?；;\n]+[。！？!?；;]?/g);
  const sentences = Array.isArray(matches)
    ? matches.map(item => item.trim()).filter(Boolean)
    : [normalized];
  return sentences.length > 0 ? sentences : [normalized];
}

/** Groups sentences `sentenceCount` at a time (baseline `chunkTextBySentenceCount_ACU`). */
export function chunkTextBySentenceCount(text: string, sentenceCount: number): string[] {
  const sentences = splitSentencesForChunking(text);
  const normalizedCount = Math.max(1, Math.floor(Number(sentenceCount) || 2));
  const chunks: string[] = [];
  for (let index = 0; index < sentences.length; index += normalizedCount) {
    const chunkText = sentences.slice(index, index + normalizedCount).join('').trim();
    if (chunkText) chunks.push(chunkText);
  }
  return chunks;
}

export interface ExtractChronicleRowsOptions {
  readonly chunkBySentence?: boolean;
  readonly sentenceCount?: number;
}

/** Baseline (`d681465c` archive service) embedding source-text character cap. */
export const SUMMARY_VECTOR_SOURCE_TEXT_MAX_CHARS = 1600;

/**
 * Baseline (`buildSummaryVectorSourceText_ACU`) embedding source text:
 * 概要 first (dense summary signal), then the chronicle body, joined with
 * `\n`, capped at {@link SUMMARY_VECTOR_SOURCE_TEXT_MAX_CHARS}. Auxiliary
 * columns （时间/地点/编码/对话/标签…) never enter the embedding text.
 */
export function buildSummaryVectorSourceText(summary: string, chronicleText: string): string {
  const parts = [String(summary ?? '').trim(), String(chronicleText ?? '').trim()].filter(Boolean);
  const combined = parts.join('\n');
  return combined.length > SUMMARY_VECTOR_SOURCE_TEXT_MAX_CHARS
    ? combined.slice(0, SUMMARY_VECTOR_SOURCE_TEXT_MAX_CHARS)
    : combined;
}

/**
 * Extracts chronicle rows for embedding (baseline `buildPreparedRows_ACU`):
 * one chunk per row whose text is 概要 + 纪要正文 only. Rows missing their
 * summary or index code are skipped (they cannot be indexed or exported
 * reliably). Sheets without a 概要 column (custom chronicle-only tables)
 * fall back to the chronicle body alone but still require an index code.
 * With `chunkBySentence`, the source text is split into `sentenceCount`-
 * sentence chunks; display fields （时间/地点/概要/编码） ride along on
 * every chunk for export.
 */
export function extractChronicleRows(
  catalog: TableCatalog,
  options: ExtractChronicleRowsOptions = {},
): {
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
  const codeCol = findHeaderColumn(normalizedHeaders, INDEX_CODE_HEADERS);
  const timeCol = findHeaderColumn(normalizedHeaders, TIME_HEADERS);
  const locationCol = findHeaderColumn(normalizedHeaders, LOCATION_HEADERS);
  const summaryCol = findHeaderColumn(normalizedHeaders, SUMMARY_HEADERS);
  const chronicleCol = findHeaderColumn(normalizedHeaders, CHRONICLE_HEADERS);

  const cellAt = (rawRow: readonly TableCellValue[], col: number): string => (
    col >= 0 ? formatCellText(rawRow[col]) : ''
  );

  const rows: ChronicleRowInput[] = [];
  for (let i = 1; i < content.length; i += 1) {
    const rawRow = content[i];
    if (!Array.isArray(rawRow)) continue;

    const summaryValue = cellAt(rawRow, summaryCol);
    const chronicleValue = chronicleCol >= 0 && chronicleCol !== summaryCol ? cellAt(rawRow, chronicleCol) : '';
    const codeValue = cellAt(rawRow, codeCol);
    const rawRowId = formatCellText(rawRow[0]);
    // Baseline identity: physical row_id, falling back to the index code
    // (never the volatile row number).
    const rowKey = rawRowId || codeValue;

    const text = buildSummaryVectorSourceText(summaryValue, chronicleValue);
    // Skip rows missing summary (when the sheet has a summary column),
    // index code, identity, or any source text (baseline prepared-rows rule).
    if (!rowKey || !codeValue || !text) continue;
    if (summaryCol >= 0 && !summaryValue) continue;
    const display: ChronicleDisplayFields = {
      ...(cellAt(rawRow, timeCol) ? { timeSpan: cellAt(rawRow, timeCol) } : {}),
      ...(cellAt(rawRow, locationCol) ? { location: cellAt(rawRow, locationCol) } : {}),
      ...(cellAt(rawRow, summaryCol) ? { summary: cellAt(rawRow, summaryCol) } : {}),
      ...(codeValue ? { indexCode: codeValue } : {}),
    };

    if (options.chunkBySentence === true) {
      const pieces = chunkTextBySentenceCount(text, options.sentenceCount ?? 2);
      const effectivePieces = pieces.length > 0 ? pieces : [text];
      effectivePieces.forEach((piece, chunkIndex) => {
        rows.push({
          rowKey,
          rowOrder: i - 1,
          text: piece,
          textHash: computeFingerprintHex(piece),
          chunkIndex,
          ...display,
        });
      });
      continue;
    }

    rows.push({
      rowKey,
      rowOrder: i - 1,
      text,
      textHash: computeFingerprintHex(text),
      ...display,
    });
  }

  return { sourceTableKey: target.sheetKey, rows };
}

/** Counts valid chronicle rows (non-empty extracted text), distinct by rowKey. */
export function countChronicleRows(catalog: TableCatalog | null | undefined): number {
  if (!catalog) return 0;
  const { rows } = extractChronicleRows(catalog);
  return new Set(rows.map(row => row.rowKey)).size;
}

/**
 * Most recent `count` chronicle rows in chronological order, sharing the
 * indexer's sheet selection and display fields. The host router should use
 * this (instead of its own extraction) so fixed rows and vector rows can
 * never come from different sheets.
 */
export function extractRecentFixedChronicleRows(
  catalog: TableCatalog | null | undefined,
  count: number,
): CrossfireIndexRowInput[] {
  if (!catalog || !Number.isFinite(count) || Math.floor(count) <= 0) return [];
  const { rows } = extractChronicleRows(catalog);
  const byRowKey = new Map<string, ChronicleRowInput>();
  for (const row of rows) {
    if (!byRowKey.has(row.rowKey)) byRowKey.set(row.rowKey, row);
  }
  return Array.from(byRowKey.values())
    .sort((a, b) => b.rowOrder - a.rowOrder)
    .slice(0, Math.floor(count))
    .sort((a, b) => a.rowOrder - b.rowOrder)
    .map(row => ({
      rowKey: row.rowKey,
      text: row.text,
      rowOrder: row.rowOrder,
      ...(row.timeSpan ? { timeSpan: row.timeSpan } : {}),
      ...(row.location ? { location: row.location } : {}),
      ...(row.summary ? { summary: row.summary } : {}),
      ...(row.indexCode ? { indexCode: row.indexCode } : {}),
    }));
}

// ─── Compact crossfire export (baseline `buildSummaryIndexOverwriteContent_ACU`) ──

function escapeMarkdownTableCell(value: string): string {
  return String(value ?? '')
    .trim()
    .replace(/\r?\n+/g, '<br>')
    .replace(/\|/g, '\\|');
}

interface ParsedDisplayFields {
  readonly time?: string;
  readonly location?: string;
  readonly summary?: string;
  readonly code?: string;
  readonly other?: string;
  readonly hasLabels: boolean;
}

function parseLabeledText(text: string): ParsedDisplayFields {
  const source = String(text ?? '');
  const segments = source.includes('\n')
    ? source.split(/\r?\n/)
    : source.includes(' | ')
      ? source.split(' | ')
      : [source];
  const timeLabels = new Set(normalizedAliases(TIME_HEADERS));
  const locationLabels = new Set(normalizedAliases(LOCATION_HEADERS));
  const summaryLabels = new Set(normalizedAliases(SUMMARY_HEADERS));
  const codeLabels = new Set(normalizedAliases(INDEX_CODE_HEADERS));

  let time: string | undefined;
  let location: string | undefined;
  let summary: string | undefined;
  let code: string | undefined;
  let other: string | undefined;
  let hasLabels = false;

  for (const segment of segments) {
    const match = segment.match(/^\s*([^:：]{1,24})[:：]\s*([\s\S]*)$/);
    if (!match?.[1]) continue;
    const label = match[1].normalize('NFKC').toLowerCase().replace(/\s+/g, '');
    const value = String(match[2] ?? '').trim();
    if (!value) continue;
    hasLabels = true;
    if (timeLabels.has(label)) time = time ?? value;
    else if (locationLabels.has(label)) location = location ?? value;
    else if (summaryLabels.has(label)) summary = summary ?? value;
    else if (codeLabels.has(label)) code = code ?? value;
    else other = other ?? value;
  }

  return {
    ...(time ? { time } : {}),
    ...(location ? { location } : {}),
    ...(summary ? { summary } : {}),
    ...(code ? { code } : {}),
    ...(other ? { other } : {}),
    hasLabels,
  };
}

function truncateSummary(value: string, maxChars = 160): string {
  const collapsed = String(value ?? '').replace(/\s+/g, ' ').trim();
  return collapsed.length > maxChars ? `${collapsed.slice(0, maxChars)}…` : collapsed;
}

interface ResolvedDisplay {
  readonly time: string;
  readonly location: string;
  readonly summary: string;
  readonly code: string;
}

function resolveDisplay(entry: CrossfireIndexRowInput): ResolvedDisplay {
  const parsed = parseLabeledText(entry.text);
  const explicitSummary = typeof entry.summary === 'string' ? entry.summary.trim() : '';
  let summary = explicitSummary || parsed.summary || '';
  if (!summary) {
    if (!parsed.hasLabels) {
      summary = truncateSummary(entry.text, 200);
    } else if (parsed.other) {
      summary = truncateSummary(parsed.other);
    }
  }
  return {
    time: (typeof entry.timeSpan === 'string' ? entry.timeSpan.trim() : '') || parsed.time || '',
    location: (typeof entry.location === 'string' ? entry.location.trim() : '') || parsed.location || '',
    summary,
    code: (typeof entry.indexCode === 'string' ? entry.indexCode.trim() : '') || parsed.code || '',
  };
}

/**
 * Formats hits + recent fixed rows as the compact baseline crossfire index:
 * a `时间 | 地点 | 概要 | 编码索引` table in original chronicle row order.
 * Full chronicle/dialogue text never enters the export — only the compact
 * display columns (explicit display fields, else parsed from labeled chunk
 * text, else a truncated single-line fallback). Empty input yields the
 * baseline `（无命中纪要）` placeholder row.
 */
export function formatCrossfireSummaryIndexMarkdown(
  hits: readonly (VectorSearchHit & Partial<ChronicleDisplayFields> & { readonly rowOrder?: number })[],
  recentFixedRows: readonly CrossfireIndexRowInput[] = [],
): string {
  interface Entry {
    readonly rowKey: string;
    readonly display: ResolvedDisplay;
    readonly rowOrder?: number;
    readonly seq: number;
  }
  const seen = new Set<string>();
  const hitEntries: Entry[] = [];
  hits.forEach((hit, index) => {
    if (seen.has(hit.rowKey)) return;
    seen.add(hit.rowKey);
    hitEntries.push({
      rowKey: hit.rowKey,
      display: resolveDisplay(hit),
      ...(typeof hit.rowOrder === 'number' && Number.isFinite(hit.rowOrder) ? { rowOrder: hit.rowOrder } : {}),
      seq: index,
    });
  });
  const fixedEntries: Entry[] = [];
  recentFixedRows.forEach((row, index) => {
    if (seen.has(row.rowKey)) return;
    seen.add(row.rowKey);
    fixedEntries.push({
      rowKey: row.rowKey,
      display: resolveDisplay(row),
      ...(typeof row.rowOrder === 'number' && Number.isFinite(row.rowOrder) ? { rowOrder: row.rowOrder } : {}),
      seq: hits.length + index,
    });
  });

  const byRowOrderThenSeq = (a: Entry, b: Entry): number => (
    ((a.rowOrder ?? a.seq) - (b.rowOrder ?? b.seq)) || (a.seq - b.seq)
  );
  const allHaveOrder = [...hitEntries, ...fixedEntries].every(entry => entry.rowOrder !== undefined);
  let ordered: Entry[];
  if (allHaveOrder) {
    ordered = [...hitEntries, ...fixedEntries].sort(byRowOrderThenSeq);
  } else {
    // Hits carry rowOrder from the index; fixed rows are by definition the
    // most recent, so appending them after order-sorted hits is chronological.
    ordered = [...hitEntries].sort(byRowOrderThenSeq).concat(fixedEntries);
  }

  const lines = [
    '# 纪要索引',
    '',
    '| 时间 | 地点 | 概要 | 编码索引 |',
    '|---|---|---|---|',
  ];
  for (const entry of ordered) {
    lines.push(
      `| ${escapeMarkdownTableCell(entry.display.time)} | ${escapeMarkdownTableCell(entry.display.location)} | ${escapeMarkdownTableCell(entry.display.summary)} | ${escapeMarkdownTableCell(entry.display.code)} |`,
    );
  }
  if (ordered.length === 0) {
    lines.push('|  |  | （无命中纪要） |  |');
  }
  return lines.join('\n');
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

function displayFieldsOfRow(row: ChronicleRowInput): ChronicleDisplayFields {
  return {
    ...(row.timeSpan ? { timeSpan: row.timeSpan } : {}),
    ...(row.location ? { location: row.location } : {}),
    ...(row.summary ? { summary: row.summary } : {}),
    ...(row.indexCode ? { indexCode: row.indexCode } : {}),
  };
}

// ─── VectorDomainService ────────────────────────────────────────────────────

export interface VectorDomainDeps {
  readonly settings?: ISettingsDomain;
  readonly recallDomain?: IRecallDomain;
  readonly host?: IHostGateway;
  readonly httpClient?: VectorHttpClient;
  /**
   * Forwards embedding/rerank HTTP calls to the runtime API-call-log hook.
   * Only used when no explicit `httpClient` is injected (the composition
   * root wires both; tests may inject the client directly instead).
   */
  readonly onApiCallLog?: {
    readonly onStart?: (event: VectorApiCallLogStartEvent) => void;
    readonly onFinish?: (event: VectorApiCallLogFinishEvent) => void;
  };
  readonly indexStore?: VectorIndexStore;
  /** Remote/authoritative tier (e.g. ST files store); defaults to the local IndexedDB store. */
  readonly externalStore?: IExternalVectorFileStore;
  /**
   * Local hot-cache tier composed dual-tier with `externalStore`
   * (pass `null` to disable). When `externalStore` is an ST files store
   * and this is omitted, `VectorIndexStore` pairs it with the browser
   * `udb-vector-index` IndexedDB tier automatically.
   */
  readonly hotCacheStore?: IExternalVectorFileStore | null;
  /** Read-only legacy `TavernDB_ACU_VectorHotCache` migration source for scope hydration. */
  readonly legacyHotCacheReader?: LegacyVectorHotCacheReader;
  /**
   * Wave 1 AI gateway used for keyword generation. The composition root
   * (Wave 3 `bootstrap-container`) should inject it; without it keyword
   * generation degrades to the raw user input.
   */
  readonly aiGateway?: IAiGateway;
  /** Overrides recent-context building for keyword generation (tests/host wiring). */
  readonly keywordContextProvider?: () => string;
  readonly clock?: Clock;
  readonly logger?: Logger;
}

/**
 * Orchestrates vector chronicle indexing, recall-pause gating, hybrid retrieval
 * (dense + BM25/RRF), optional reranking, keyword generation, crossfire
 * worldbook summary index writing, and external pack mirror tracking.
 * Persistence defaults to IndexedDB via `createDefaultVectorFileStore()`.
 */
export class VectorDomainService implements IVectorDomain {
  private readonly settings: ISettingsDomain | undefined;
  private readonly recallDomain: IRecallDomain | undefined;
  private readonly host: IHostGateway | undefined;
  private readonly httpClient: VectorHttpClient;
  private readonly indexStore: VectorIndexStore;
  private readonly aiGateway: IAiGateway | undefined;
  private readonly keywordContextProvider: (() => string) | undefined;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly lastSummaryIndexWrite = new Map<string, { readonly hash: string; readonly at: number }>();
  private lastSearchDedupe: {
    readonly signature: string;
    readonly at: number;
    readonly hits: readonly VectorSearchHit[];
  } | null = null;
  private disposed = false;

  constructor(deps: VectorDomainDeps = {}) {
    this.settings = deps.settings;
    this.recallDomain = deps.recallDomain;
    this.host = deps.host;
    this.clock = deps.clock ?? SYSTEM_CLOCK;
    this.logger = deps.logger ?? NOOP_LOGGER;
    this.httpClient = deps.httpClient ?? new VectorHttpClient({
      logger: this.logger,
      ...(deps.onApiCallLog?.onStart ? { onCallLogStart: deps.onApiCallLog.onStart } : {}),
      ...(deps.onApiCallLog?.onFinish ? { onCallLogFinish: deps.onApiCallLog.onFinish } : {}),
    });
    this.aiGateway = deps.aiGateway;
    this.keywordContextProvider = deps.keywordContextProvider;
    if (deps.indexStore) {
      this.indexStore = deps.indexStore;
    } else {
      const externalStore = deps.externalStore ?? createDefaultVectorFileStore({
        logger: this.logger,
      });
      this.indexStore = new VectorIndexStore({
        externalStore,
        ...(deps.hotCacheStore !== undefined ? { hotCacheStore: deps.hotCacheStore } : {}),
        ...(deps.legacyHotCacheReader !== undefined ? { legacyHotCacheReader: deps.legacyHotCacheReader } : {}),
        clock: this.clock,
        logger: this.logger,
      });
    }
  }

  /**
   * Returns normalized extended vector memory configuration without mutating
   * persisted settings. Merges `globalMeta.summaryVectorIndexModeGlobal`
   * into `enabled` and auto-enables `rerankEnabled` whenever both
   * `rerankEndpoint` and `rerankModel` are non-empty (baseline pairing rule).
   */
  getConfig(): ExtendedVectorMemoryConfig {
    if (!this.settings) {
      return createDefaultVectorMemoryConfig();
    }
    const snapshot = this.settings.getSnapshot();
    const rawGlobal = snapshot?.globalMeta?.vectorMemoryConfigGlobal;
    const normalized = normalizeVectorMemoryConfig(rawGlobal);
    const hasRerankTarget =
      normalized.rerankEndpoint.trim().length > 0 && normalized.rerankModel.trim().length > 0;
    return {
      ...normalized,
      enabled: Boolean(snapshot?.globalMeta?.summaryVectorIndexModeGlobal) || normalized.enabled,
      rerankEnabled: normalized.rerankEnabled || hasRerankTarget,
    };
  }

  private scopeKeyFor(chatId: string, isolationKey: string): string {
    return normalizeVectorScope(chatId, isolationKey, this.getConfig().vectorNamespace);
  }

  /**
   * Hydrates a scope's chunks when the in-memory cache is empty: first the
   * persisted pointer through the effective external store (ST remote files
   * + IndexedDB hot cache in production), then — PW-24 — the migrated
   * `vectorMirror` frame ref, so upgraded/copied chats reuse existing
   * vectors instead of forcing a full re-embed. A corrupt external pointer
   * (missing packs) only surfaces when mirror recovery also yields nothing.
   */
  private async hydrateScopeChunks(
    scopeKey: string,
    vectorMirror?: UdbV3VectorMirrorRef | null,
  ): Promise<readonly VectorChunkRecord[]> {
    const cached = this.indexStore.getScopeChunks(scopeKey);
    if (cached.length > 0) return cached;

    let externalError: unknown;
    let hasExternalError = false;
    try {
      const loaded = await this.indexStore.loadScopeFromExternalStore(scopeKey);
      if (loaded.length > 0) return loaded;
    } catch (error) {
      externalError = error;
      hasExternalError = true;
    }

    if (vectorMirror) {
      try {
        const recovered = await this.indexStore.loadScopeFromMirrorRef(scopeKey, vectorMirror);
        if (recovered.length > 0) return recovered;
      } catch {
        // loadScopeFromMirrorRef already fails soft; keep the external error path below.
      }
    }

    if (hasExternalError) throw externalError;
    return this.indexStore.getScopeChunks(scopeKey);
  }

  /**
   * Incrementally synchronizes the chronicle vector index for `(chatId, isolationKey)`.
   * Unchanged rows matching cached `textHash` reuse existing vectors without
   * re-embedding — including under `forceRebuild` (baseline identity changes
   * still force a full re-embed). Sentence chunking and archive batch
   * budgets from the extended config are honored when embedding.
   * Immediately pauses without altering user config when
   * `recallDomain.shouldPauseVectorAutoRecall()` is true.
   */
  async syncChronicleIndex(options: {
    chatId: string;
    isolationKey: string;
    catalog: TableCatalog;
    forceRebuild?: boolean;
    signal?: AbortSignal;
    /** Migrated frame `vectorMirror` ref used to recover an absent local index before re-embedding (PW-24). */
    vectorMirror?: UdbV3VectorMirrorRef | null;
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

    const scopeKey = this.scopeKeyFor(options.chatId, options.isolationKey);

    try {
      const { sourceTableKey, rows } = extractChronicleRows(options.catalog, {
        chunkBySentence: config.summaryIndexChunkChronicleBySentence,
        sentenceCount: config.summaryChunkSentenceCount,
      });
      if (this.indexStore.getScopeChunks(scopeKey).length === 0) {
        await this.hydrateScopeChunks(scopeKey, options.vectorMirror);
      }
      const cachedIdentity = this.indexStore.getScopeIdentity(scopeKey);
      const identityCompatible = isEmbeddingIdentityCompatible(cachedIdentity, config);

      // forceRebuild reconciles against the live catalog but still reuses
      // unchanged textHash vectors; only an identity change re-embeds all.
      const existingChunks = identityCompatible
        ? this.indexStore.getScopeChunks(scopeKey)
        : [];

      const diff = this.indexStore.diffChronicleRows(existingChunks, rows);

      const nextChunks: (VectorChunkRecord & ChronicleDisplayFields)[] = [];
      for (const match of diff.unchanged) {
        nextChunks.push({
          chunkId: match.existing.chunkId,
          rowKey: match.row.rowKey,
          rowOrder: match.row.rowOrder,
          text: match.row.text,
          vector: match.existing.vector,
          textHash: match.row.textHash,
          ...displayFieldsOfRow(match.row),
        });
      }

      if (diff.toEmbed.length > 0) {
        if (!config.embeddingEndpoint.trim()) {
          throw new Error('缺少 embeddingEndpoint：请先在向量设置中填写向量化 URL');
        }
        if (!config.embeddingModel.trim()) {
          throw new Error('缺少 embeddingModel：请先在向量设置中填写向量化模型名');
        }
        const textsToEmbed = diff.toEmbed.map(row => row.text);
        const vectors = await this.httpClient.embedTexts(textsToEmbed, config, options.signal, {
          maxRowsPerRequest: config.summaryIndexArchiveMaxConcurrency,
          maxInputCharsPerRequest: config.summaryIndexArchiveMaxInputChars,
          maxConcurrentRequests: config.summaryIndexArchiveEmbeddingConcurrency,
        });
        for (let i = 0; i < diff.toEmbed.length; i += 1) {
          const row = diff.toEmbed[i];
          const vector = vectors[i];
          if (!row || !vector) {
            throw new Error(`Missing embedding vector returned for row index ${i}`);
          }
          const chunkSuffix = config.summaryIndexChunkChronicleBySentence
            ? `:chunk:${row.chunkIndex ?? 0}`
            : '';
          nextChunks.push({
            chunkId: `${sourceTableKey}:${row.rowKey}${chunkSuffix}`,
            rowKey: row.rowKey,
            rowOrder: row.rowOrder,
            text: row.text,
            vector,
            textHash: row.textHash,
            ...displayFieldsOfRow(row),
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
   * Generates retrieval keywords for `userInput` through the configured API
   * preset (resolved by id or name). Disabled / no gateway / prompt errors
   * degrade to `[]` (raw-input fallback) and never throw except on abort
   * surfaced by the caller signal check in `search`.
   */
  async generateKeywords(options: {
    userInput: string;
    recentContext?: string;
    signal?: AbortSignal;
  }): Promise<string[]> {
    const config = this.getConfig();
    if (options.signal?.aborted || !config.keywordGenerationEnabled) return [];
    const recentContext = options.recentContext
      ?? this.buildKeywordRecentContext(config.keywordContextPairCount);
    return generateCrossfireKeywords({
      enabled: config.keywordGenerationEnabled,
      promptGroup: config.keywordPromptGroup,
      maxAttempts: config.keywordGenerationMaxAttempts,
      userInput: options.userInput,
      recentContext,
      presetRef: config.keywordApiPreset,
      signal: options.signal,
      logger: this.logger,
      callPreset: (messages, presetRef, signal) => this.callKeywordPreset(messages, presetRef, signal),
    });
  }

  private buildKeywordRecentContext(pairCount: number): string {
    if (this.keywordContextProvider) {
      try {
        return this.keywordContextProvider();
      } catch {
        return '';
      }
    }
    let chat: readonly { readonly is_user?: boolean; readonly mes?: string }[] = [];
    try {
      chat = this.host?.getChat() ?? [];
    } catch {
      chat = [];
    }
    return buildRecentContextFromChat(chat, pairCount);
  }

  private resolveKeywordPreset(presetRef: string): ApiPresetConfig | null {
    if (!this.settings) return null;
    const ref = presetRef.trim();
    try {
      if (ref) {
        const exact = this.settings.listApiPresets().find(preset => preset.id === ref || preset.name === ref);
        if (exact) return exact;
      }
      return this.settings.resolveApiPreset(undefined, ref || undefined);
    } catch {
      return null;
    }
  }

  private async callKeywordPreset(
    messages: readonly AiChatMessage[],
    presetRef: string,
    signal?: AbortSignal,
  ): Promise<string> {
    if (!this.aiGateway) {
      throw new Error('IAiGateway 未注入：无法调用关键词生成预设');
    }
    const preset = this.resolveKeywordPreset(presetRef);
    const result = await this.aiGateway.complete({
      messages: [...messages],
      namespace: 'summary-vector-keywords',
      ...(signal ? { signal } : {}),
      ...(preset ? { presetOverride: preset } : {}),
    });
    return result.content ?? '';
  }

  /**
   * Executes hybrid retrieval over the cached index for `(chatId, isolationKey)`:
   * keyword generation (when enabled + gateway injected) -> query embedding
   * (with 300-char truncation retry) -> dense minScore gate -> BM25 -> RRF
   * fusion -> optional rerank (skipped when candidates fit within TopK).
   *
   * Extra options (Wave 3 router wiring): `excludeRowKeys` removes recent
   * fixed rows from ranking so they never consume TopK slots; `minRows`
   * overrides the configured gate (below it, no embedding/rerank call is
   * made and the result carries `skippedReason: 'below_min_rows'`);
   * `recentContext` feeds keyword generation; `bypassDedupe` skips the 8s
   * whole-search dedupe (a deduped call returns the cached hits).
   * Immediately pauses when `recallDomain.shouldPauseVectorAutoRecall()`.
   */
  async search(options: {
    chatId: string;
    isolationKey: string;
    query: string;
    topK?: number;
    signal?: AbortSignal;
    excludeRowKeys?: readonly string[];
    minRows?: number;
    recentContext?: string;
    bypassDedupe?: boolean;
    /** Migrated frame `vectorMirror` ref used to recover an absent local index before declaring `empty_index` (PW-24). */
    vectorMirror?: UdbV3VectorMirrorRef | null;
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

    // PW-25: an unconfigured embedding endpoint/model must never block the
    // user's send (baseline `invalid_config` skip). Rerank pairing errors do
    // not count here — rerank is optional and self-disables below.
    const embeddingConfigErrors = validateVectorMemoryConfig(config)
      .filter(message => message.includes('embedding'));
    if (embeddingConfigErrors.length > 0) {
      this.logger.warn(
        '[VectorDomain] embedding config unconfigured, skipping crossfire recall:',
        embeddingConfigErrors.join('; '),
      );
      return {
        ok: true,
        skipped: true,
        skippedReason: 'unconfigured',
        hits: [],
        durationMs: elapsed(),
      } as VectorSearchResult & { readonly skipped: boolean; readonly skippedReason: string };
    }

    const query = String(options.query ?? '').trim();
    if (!query) {
      return {
        ok: true,
        hits: [],
        durationMs: elapsed(),
      };
    }

    const scopeKey = this.scopeKeyFor(options.chatId, options.isolationKey);
    let chunks: readonly VectorChunkRecord[];
    try {
      chunks = await this.hydrateScopeChunks(scopeKey, options.vectorMirror);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn('[VectorDomain] search index load failed:', message);
      return {
        ok: false,
        hits: [],
        durationMs: elapsed(),
        error: message,
      };
    }
    if (chunks.length === 0) {
      // PW-26: never-built/deleted index skips gracefully; callers must not
      // overwrite the worldbook 纪要索引 entry with fixed rows only.
      return {
        ok: true,
        skipped: true,
        skippedReason: 'empty_index',
        hits: [],
        durationMs: elapsed(),
      } as VectorSearchResult & { readonly skipped: boolean; readonly skippedReason: string };
    }

    // Min-rows gate BEFORE any keyword/embedding spend (baseline order).
    const effectiveMinRows = options.minRows !== undefined && Number.isFinite(options.minRows)
      ? Math.max(0, Math.floor(options.minRows))
      : (config.summaryIndexKeywordMinRows ?? 0);
    const distinctRowCount = new Set(chunks.map(chunk => chunk.rowKey)).size;
    if (effectiveMinRows > 0 && distinctRowCount < effectiveMinRows) {
      const skipped = {
        ok: true,
        skipped: true,
        hits: [],
        durationMs: elapsed(),
        skippedReason: 'below_min_rows',
      } as VectorSearchResult & { readonly skipped: boolean; readonly skippedReason: string };
      return skipped;
    }

    // 8s whole-search dedupe on the raw user query (baseline signature).
    const signature = `${scopeKey}:${query}`;
    if (options.bypassDedupe !== true && this.lastSearchDedupe) {
      const last = this.lastSearchDedupe;
      if (last.signature === signature && this.clock.now() - last.at <= CROSSFIRE_SUMMARY_INDEX_DEDUP_MS) {
        return {
          ok: true,
          hits: last.hits,
          durationMs: elapsed(),
        };
      }
    }

    const effectiveTopK = options.topK !== undefined && Number.isFinite(options.topK)
      ? Math.min(MAX_VECTOR_TOP_K, Math.max(MIN_VECTOR_TOP_K, Math.round(options.topK)))
      : config.topK;
    const candidateLimit = Math.max(effectiveTopK, config.recallCandidateLimit ?? effectiveTopK);
    const excludeRowKeys = new Set(options.excludeRowKeys ?? []);

    try {
      const keywords = await this.generateKeywords({
        userInput: query,
        ...(options.recentContext !== undefined ? { recentContext: options.recentContext } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      const queryText = buildKeywordsQueryText(query, keywords);

      let queryVector: Float32Array | undefined;
      try {
        const embedded = await this.httpClient.embedTexts([queryText], config, options.signal);
        queryVector = embedded[0];
      } catch (embedError) {
        if (isAbortError(embedError, options.signal) || queryText.length <= EMBEDDING_QUERY_RETRY_MAX_CHARS) {
          throw embedError;
        }
        this.logger.warn('[VectorDomain] query embedding failed, retrying truncated:', embedError instanceof Error ? embedError.message : String(embedError));
        const embedded = await this.httpClient.embedTexts(
          [queryText.slice(0, EMBEDDING_QUERY_RETRY_MAX_CHARS)],
          config,
          options.signal,
        );
        queryVector = embedded[0];
      }
      if (!queryVector) {
        throw new Error('Embedding endpoint returned no vector for query');
      }

      const effectiveLexicalWeight = config.hybridRetrievalEnabled === false ? 0 : config.lexicalWeight;
      const fusedHits = rankHybridHits({
        query: queryText,
        queryVector,
        chunks,
        topK: candidateLimit,
        minScore: config.minScore,
        vectorWeight: config.vectorWeight,
        lexicalWeight: effectiveLexicalWeight,
        bm25CandidateLimit: config.bm25CandidateLimit,
        rrfK: config.rrfK,
        excludeRowKeys,
      });

      const canRerank =
        config.rerankEnabled
        && config.rerankEndpoint.trim().length > 0
        && config.rerankModel.trim().length > 0;

      // Baseline: a pool no larger than TopK cannot be changed by rerank.
      if (!canRerank || fusedHits.length <= effectiveTopK) {
        const hits = fusedHits.slice(0, effectiveTopK);
        this.lastSearchDedupe = { signature, at: this.clock.now(), hits };
        return { ok: true, hits, durationMs: elapsed() };
      }

      const documents = fusedHits.map(hit => hit.text);
      let rerankScores: number[] | undefined;
      const runRerank = async (rerankQuery: string): Promise<number[]> => (
        this.httpClient.rerankDocuments(rerankQuery, documents, config, options.signal)
      );
      try {
        rerankScores = await runRerank(queryText);
      } catch (rerankError) {
        if (isAbortError(rerankError, options.signal)) {
          throw rerankError;
        }
        if (queryText.length > EMBEDDING_QUERY_RETRY_MAX_CHARS) {
          try {
            rerankScores = await runRerank(queryText.slice(0, EMBEDDING_QUERY_RETRY_MAX_CHARS));
          } catch (retryError) {
            if (isAbortError(retryError, options.signal)) {
              throw retryError;
            }
            const message = retryError instanceof Error ? retryError.message : String(retryError);
            this.logger.warn('[VectorDomain] Rerank failed after truncation retry, falling back to hybrid ranking:', message);
          }
        } else {
          const message = rerankError instanceof Error ? rerankError.message : String(rerankError);
          this.logger.warn('[VectorDomain] Rerank failed, falling back to hybrid ranking:', message);
        }
      }

      // PW-29: incomplete rerank coverage (short or non-finite score list from
      // a custom client) must fall back to embedding order wholesale — never
      // mix partial rerank scores with per-hit fallbacks (the HTTP client
      // already rejects incomplete batches; this guards injected clients).
      const rerankCoverageComplete = rerankScores !== undefined
        && rerankScores.length === fusedHits.length
        && rerankScores.every(score => typeof score === 'number' && Number.isFinite(score));
      if (rerankScores && !rerankCoverageComplete) {
        this.logger.warn(
          '[VectorDomain] Rerank returned incomplete coverage, falling back to hybrid ranking:',
          `expected ${fusedHits.length}, received ${rerankScores.length}`,
        );
        rerankScores = undefined;
      }

      if (rerankScores) {
        const reranked = fusedHits
          .map((hit, index) => {
            const rawScore = rerankScores[index];
            const rerankScore = typeof rawScore === 'number' && Number.isFinite(rawScore) ? rawScore : hit.score;
            return { hit, rerankScore };
          })
          .sort((a, b) => b.rerankScore - a.rerankScore)
          .slice(0, effectiveTopK)
          .map(entry => ({
            ...entry.hit,
            score: entry.rerankScore,
            rerankScore: entry.rerankScore,
          }));
        this.lastSearchDedupe = { signature, at: this.clock.now(), hits: reranked };
        return { ok: true, hits: reranked, durationMs: elapsed() };
      }

      const hits = fusedHits.slice(0, effectiveTopK);
      this.lastSearchDedupe = { signature, at: this.clock.now(), hits };
      return { ok: true, hits, durationMs: elapsed() };
    } catch (error) {
      if (this.lastSearchDedupe && this.lastSearchDedupe.signature === signature) {
        this.lastSearchDedupe = null;
      }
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
    return this.indexStore.getScopeChunks(this.scopeKeyFor(chatId, isolationKey));
  }

  async hydrateScope(
    chatId: string,
    isolationKey: string,
    vectorMirror?: UdbV3VectorMirrorRef | null,
  ): Promise<readonly VectorChunkRecord[]> {
    return this.hydrateScopeChunks(this.scopeKeyFor(chatId, isolationKey), vectorMirror);
  }

  /**
   * PW-24: recovers a scope from a migrated `vectorMirror` frame ref (its
   * manifest + content-addressed packs through the external ST/IDB store).
   * Returns `[]` when recovery is impossible so callers can re-embed.
   */
  async recoverScopeFromMirrorRef(
    chatId: string,
    isolationKey: string,
    vectorMirror: UdbV3VectorMirrorRef,
  ): Promise<readonly VectorChunkRecord[]> {
    return this.indexStore.loadScopeFromMirrorRef(this.scopeKeyFor(chatId, isolationKey), vectorMirror);
  }

  /** Real persisted-state inspection for the status/health panel (Wave 3). */
  async inspectScope(chatId: string, isolationKey: string): Promise<VectorScopeInspection> {
    return this.indexStore.inspectScope(this.scopeKeyFor(chatId, isolationKey));
  }

  getPackRefs(chatId: string, isolationKey: string): readonly UdbV3VectorPackRef[] {
    return this.indexStore.getPackRefs(this.scopeKeyFor(chatId, isolationKey));
  }

  /** Valid chronicle row count for a catalog (shared extraction with the indexer). */
  countChronicleRows(catalog: TableCatalog | null | undefined): number {
    return countChronicleRows(catalog);
  }

  /**
   * Clears ONLY the in-memory cache for the scope. Persisted packs/manifests
   * are untouched and reload on next hydration (baseline temp/hot cache clear).
   */
  clearScopeCache(chatId: string, isolationKey: string): void {
    this.indexStore.clearScopeMemoryCache(this.scopeKeyFor(chatId, isolationKey));
  }

  /** Alias emphasizing temp-cache semantics: memory-only, never deletes persisted files. */
  clearTempCache(chatId: string, isolationKey: string): void {
    this.clearScopeCache(chatId, isolationKey);
  }

  /** Deletes the persisted index for the scope (pointer, manifest, unreferenced packs). */
  async deleteScopeIndex(chatId: string, isolationKey: string): Promise<boolean> {
    return this.indexStore.deleteScope(this.scopeKeyFor(chatId, isolationKey));
  }

  /**
   * PR-13 chat-deletion GC: deletes the persisted + in-memory vector index
   * for a chat across ALL isolation slots (settings-known isolation codes,
   * caller-supplied keys, and every scope this store knows about for the
   * chat), instead of only the active isolation. The chat name is
   * normalized (path/` .jsonl` stripped) before matching. Returns `false`
   * when any targeted scope failed to delete.
   */
  async deleteChatIndexEverywhere(
    chatId: string,
    isolationKeys?: readonly string[],
  ): Promise<boolean> {
    const chatKey = cleanVectorChatName(chatId);
    if (!chatKey) return true;

    const keys = new Set<string>();
    for (const key of isolationKeys ?? []) keys.add(String(key ?? ''));
    try {
      const snapshot = this.settings?.getSnapshot();
      if (snapshot) {
        keys.add(snapshot.activeIsolationCode);
        for (const code of snapshot.globalMeta.isolationCodeList ?? []) keys.add(code);
        for (const code of Object.keys(snapshot.profiles ?? {})) keys.add(code);
      }
    } catch {
      // Settings unreadable: caller-supplied + store-known scopes still clean up.
    }
    keys.add('');

    let allOk = true;
    const deletedScopeKeys = new Set<string>();
    try {
      const byChat = await this.indexStore.deleteScopesForChatKey(chatKey);
      for (const scopeKey of byChat.deletedScopeKeys) deletedScopeKeys.add(scopeKey);
      if (!byChat.ok) allOk = false;
    } catch (error) {
      allOk = false;
      this.logger.warn(
        '[VectorDomain] deleteChatIndexEverywhere store scan failed:',
        error instanceof Error ? error.message : String(error),
      );
    }

    for (const isolationKey of keys) {
      const scopeKey = this.scopeKeyFor(chatKey, isolationKey);
      if (deletedScopeKeys.has(scopeKey)) continue;
      // Only delete persisted state that actually exists for this slot:
      // deleting a never-built scope is a no-op success, and avoids
      // spurious ST-delete failures for scopes that were never created.
      const known = this.indexStore.listKnownScopeKeys().includes(scopeKey)
        || this.indexStore.getScopeChunks(scopeKey).length > 0
        || this.indexStore.getPackRefs(scopeKey).length > 0;
      if (!known) {
        // Still attempt the persisted delete when the store may hold a
        // not-yet-loaded scope for this exact slot: deleteScope is
        // restart-safe (reads the pointer first) and idempotent for
        // local tiers; only skip when a remote ST tier reports failure
        // for a pointer that provably never existed is indistinguishable,
        // so we attempt it and ignore a false return for unknown scopes.
        const deleted = await this.indexStore.deleteScope(scopeKey);
        if (!deleted) {
          this.logger.debug?.(
            `[VectorDomain] deleteChatIndexEverywhere: no persisted index deleted for scope "${scopeKey}" (may not exist).`,
          );
        }
        continue;
      }
      const deleted = await this.indexStore.deleteScope(scopeKey);
      if (!deleted) allOk = false;
    }

    // A deduped search result for the deleted chat must never be served again.
    this.lastSearchDedupe = null;
    return allOk;
  }

  private readZeroTkOccupyMode(): boolean {
    try {
      const sections = this.settings?.getActiveProfile().sections;
      if (!sections) return false;
      const wbRaw = sections['worldbookConfig'];
      if (wbRaw && typeof wbRaw === 'object' && !Array.isArray(wbRaw)) {
        const record = wbRaw as Record<string, unknown>;
        if (record['zeroTkOccupyMode'] === true) return true;
        if (record['outlineEntryEnabled'] === false) return true;
      }
      if (sections['outlineEntryEnabled'] === false) return true;
    } catch {
      return false;
    }
    return false;
  }

  /**
   * Overwrites the crossfire summary index entry in `targetBook` with the
   * compact baseline table (`# 纪要索引` + 时间|地点|概要|编码索引， original
   * row order). The comment carries the `ACU-[iso]-` prefix when
   * `isolationKey` is non-empty (a legacy unprefixed entry is adopted and
   * renamed in that slot only). Existing `enabled` is preserved; new entries
   * are enabled unless 0TK mode is on (`zeroTkOccupyMode` option or the
   * worldbook section). Enforces the min-rows gate, an 8s per-entry content
   * dedupe, and keeps the previous entry untouched on empty results when one
   * exists (writing the `（无命中纪要）` placeholder only for a fresh entry).
   */
  async writeCrossfireSummaryIndexToWorldbook(options: {
    readonly targetBook: string;
    readonly hits: readonly (VectorSearchHit & Partial<ChronicleDisplayFields> & { readonly rowOrder?: number })[];
    readonly recentFixedRows?: readonly CrossfireIndexRowInput[];
    readonly totalRowCount?: number;
    readonly force?: boolean;
    readonly isolationKey?: string;
    readonly zeroTkOccupyMode?: boolean;
  }): Promise<{ readonly ok: boolean; readonly skippedReason?: string }> {
    if (!this.host || !this.host.isWorldbookAvailable()) {
      return { ok: false, skippedReason: 'worldbook_unavailable' };
    }
    const config = this.getConfig();
    const minRows = config.summaryIndexKeywordMinRows ?? 0;
    if (
      !options.force
      && options.totalRowCount !== undefined
      && minRows > 0
      && options.totalRowCount < minRows
    ) {
      return { ok: true, skippedReason: 'below_min_rows' };
    }

    const comment = getCrossfireSummaryIndexEntryComment(options.isolationKey);
    const entries = await this.host.getWorldbookEntries(options.targetBook);
    const exactExisting = entries.find(entry => entry.comment === comment);
    const legacyExisting = exactExisting ?? (
      comment !== CROSSFIRE_SUMMARY_INDEX_ENTRY_NAME
        ? entries.find(entry => entry.comment === CROSSFIRE_SUMMARY_INDEX_ENTRY_NAME)
        : undefined
    );
    const existing = exactExisting ?? legacyExisting;

    const fixedRows = options.recentFixedRows ?? [];
    const hasRows = options.hits.length > 0 || fixedRows.length > 0;
    if (!hasRows && existing) {
      return { ok: true, skippedReason: 'empty_content' };
    }

    const markdown = formatCrossfireSummaryIndexMarkdown(options.hits, fixedRows);

    const hash = computeFingerprintHex(markdown);
    const now = this.clock.now();
    const dedupeKey = `${options.targetBook}::${comment}`;
    const last = this.lastSummaryIndexWrite.get(dedupeKey);
    if (
      !options.force
      && last
      && last.hash === hash
      && now - last.at < CROSSFIRE_SUMMARY_INDEX_DEDUP_MS
    ) {
      return { ok: true, skippedReason: 'deduplicated' };
    }

    const zeroTk = options.zeroTkOccupyMode ?? this.readZeroTkOccupyMode();
    let written = false;

    if (existing) {
      const updatedEntry: WorldbookEntryRecord = {
        ...existing,
        comment,
        content: markdown,
        enabled: existing.enabled,
        constant: true,
        preventRecursion: true,
        excludeRecursion: true,
      };
      written = await this.host.setWorldbookEntries(options.targetBook, [updatedEntry]);
    } else {
      written = await this.host.createWorldbookEntries(options.targetBook, [
        {
          comment,
          content: markdown,
          keys: [],
          secondaryKeys: [],
          constant: true,
          enabled: zeroTk !== true,
          selective: false,
          order: 10000,
          position: 'before_character_definition',
          preventRecursion: true,
          excludeRecursion: true,
        },
      ]);
    }

    if (written) {
      this.lastSummaryIndexWrite.set(dedupeKey, { hash, at: now });
      return { ok: true };
    }
    return { ok: false, skippedReason: 'write_failed' };
  }

  dispose(): void {
    this.disposed = true;
    this.indexStore.clearAll();
    this.lastSummaryIndexWrite.clear();
    this.lastSearchDedupe = null;
  }
}
