/**
 * domain/continuation/agent/web-research-client.ts — Continuation web research
 * client (#17), ported from upstream `d681465c`
 * `service/continuation/agent/agent-web-client.ts` into strict vnext DI.
 *
 * TauriTavern (TT) channels:
 * - Moegirlpedia, Zh-Wikipedia, En-Wikipedia: direct MediaWiki API calls
 *   (`origin=*` CORS) from the WebView.
 * - Generic search: SearXNG only, through the TT same-origin proxy
 *   `POST /api/search/searxng` with `{ baseUrl, query }` (+ optional
 *   `preferences`/`categories`) and CSRF headers from the host
 *   (`getRequestHeaders()`). DuckDuckGo/Serper/Tavily and Baidu have no TT
 *   route, so they return an actionable unavailable note instead of throwing.
 *
 * Every outbound request honours an optional external `AbortSignal` plus a
 * per-request timeout, and URL/base-URL policies block private/loopback/IP
 * literal hosts before any request is issued. Failures are returned as notes
 * (one bad source never sinks the whole research), except external aborts,
 * which rethrow `AbortError`.
 */

import { NOOP_LOGGER, type Logger } from '../../../core/contracts';

/** Generic web-search providers. Only `searxng` is reachable in TauriTavern. */
export type ContinuationWebSearchProvider = 'searxng' | 'duckduckgo' | 'serper' | 'tavily';

/** Encyclopedia sources (excluding generic web search). */
export type ContinuationEncyclopediaSource = 'moegirl' | 'zhwiki' | 'enwiki' | 'baidu';

/** Legacy upstream aliases accepted at input boundaries. */
export type ContinuationEncyclopediaSourceInput =
  | ContinuationEncyclopediaSource
  | 'wikipedia_zh'
  | 'wikipedia_en';

/** Every routable research source id used by the provider filter. */
export type ContinuationWebSource = ContinuationEncyclopediaSource | 'searxng';

/** Source tag carried by a fetched page (`web` = arbitrary URL read attempt). */
export type ContinuationFetchedPageSource = ContinuationWebSource | 'web';

export type ContinuationFetchedPageStatus = 'ok' | 'unavailable' | 'blocked';

export const CONTINUATION_WEB_SEARCH_RESULT_LIMIT = 8;
export const CONTINUATION_ENCYCLOPEDIA_CANDIDATE_LIMIT = 6;
export const DEFAULT_WEB_REQUEST_TIMEOUT_MS = 20000;
export const DEFAULT_WEB_PAGE_CHAR_LIMIT = 8000;

export const CONTINUATION_ENCYCLOPEDIA_SOURCE_LABELS: Record<ContinuationEncyclopediaSource, string> = {
  moegirl: '萌娘百科',
  zhwiki: '中文维基百科',
  enwiki: '英文维基百科',
  baidu: '百度百科',
};

/** TT channel capability flags: true = really implemented in this client. */
export const CONTINUATION_WEB_PROVIDER_SUPPORT: Record<ContinuationWebSearchProvider, boolean> = {
  searxng: true,
  duckduckgo: false,
  serper: false,
  tavily: false,
};

/** Per-source TT direct-connect capability. Baidu needs a TT proxy route that does not exist. */
export const CONTINUATION_ENCYCLOPEDIA_SUPPORT: Record<ContinuationEncyclopediaSource, boolean> = {
  moegirl: true,
  zhwiki: true,
  enwiki: true,
  baidu: false,
};

const MEDIAWIKI_ENDPOINTS: Record<Exclude<ContinuationEncyclopediaSource, 'baidu'>, { api: string; page: string }> = {
  moegirl: { api: 'https://zh.moegirl.org.cn/api.php', page: 'https://zh.moegirl.org.cn/' },
  zhwiki: { api: 'https://zh.wikipedia.org/w/api.php', page: 'https://zh.wikipedia.org/wiki/' },
  enwiki: { api: 'https://en.wikipedia.org/w/api.php', page: 'https://en.wikipedia.org/wiki/' },
};

const ALWAYS_BLOCKED_HOST_PATTERNS: readonly RegExp[] = [
  /^localhost$/i,
  /\.local$/i,
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^169\.254\./,
  /^0\./,
  /^\[?::1\]?$/,
  /^\[?fe80:/i,
  /^\[?fc00:/i,
  /^\[?fd/i,
];

export interface ContinuationWebSearchHit {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
}

export interface ContinuationEncyclopediaCandidate {
  readonly source: ContinuationEncyclopediaSource;
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
}

export interface ContinuationFetchedPage {
  readonly source: ContinuationFetchedPageSource;
  readonly title: string;
  readonly url: string;
  readonly text: string;
  readonly status: ContinuationFetchedPageStatus;
  /** Failure/block reason shown to the model; empty on success. */
  readonly note: string;
}

/** Optional transparent SearXNG keys (TT `SearxngSearchRequestDto` options). */
export interface SearxngSearchOptions {
  readonly preferences?: string;
  readonly categories?: string;
}

export interface ContinuationWebSearchSettings extends SearxngSearchOptions {
  readonly searchProvider?: string;
  readonly searxngBaseUrl?: string;
}

export interface ContinuationWebReadSettings {
  readonly blockedDomains?: string;
  readonly pageCharLimit?: number;
}

/** Source toggles in the persisted continuation web-research config shape. */
export interface ContinuationWebResearchSourcesConfig {
  readonly moegirl?: boolean;
  readonly wikipediaZh?: boolean;
  readonly wikipediaEn?: boolean;
  readonly baidu?: boolean;
}

export interface ContinuationWebResearchClientDeps {
  readonly fetchFn?: typeof fetch;
  readonly getRequestHeaders?: () => Record<string, string>;
  readonly logger?: Logger;
  readonly timeoutMs?: number;
}

export interface ContinuationWebResearchProviderDeps extends ContinuationWebResearchClientDeps {
  /** TT SearXNG instance base URL (sent to the TT proxy, never fetched directly). */
  readonly searxngBaseUrl?: string;
  /** Search provider id; anything other than `searxng` is TT-unsupported. */
  readonly searchProvider?: string;
  readonly preferences?: string;
  readonly categories?: string;
  /**
   * Source filter (`moegirl`/`zhwiki`/`enwiki`/`searxng`, aliases accepted).
   * Unset = all encyclopedia sources plus SearXNG when a base URL is set.
   */
  readonly sources?: readonly string[];
  readonly blockedDomains?: string;
  /** Per-provider tool-round cap across invocations (CT-29); 0/unset = unlimited. */
  readonly maxToolRounds?: number;
  /** Per-provider fetched-page cap across invocations (CT-29); 0/unset = unlimited. */
  readonly maxPages?: number;
  readonly pageCharLimit?: number;
  readonly hostOrigin?: string;
  /** Fallback abort signal used when the provider is called without one. */
  readonly signal?: AbortSignal;
}

/** Normalises a source id (incl. legacy `wikipedia_zh` aliases); null when unknown. */
export function normalizeEncyclopediaSource(raw: string): ContinuationEncyclopediaSource | null {
  const value = raw.trim().toLowerCase();
  if (value === 'moegirl') return 'moegirl';
  if (value === 'zhwiki' || value === 'wikipedia_zh' || value === 'wikipediazh' || value === 'zh_wiki') return 'zhwiki';
  if (value === 'enwiki' || value === 'wikipedia_en' || value === 'wikipediaen' || value === 'en_wiki') return 'enwiki';
  if (value === 'baidu') return 'baidu';
  return null;
}

/** Normalises any web source id (encyclopedia sources plus `searxng`). */
export function normalizeWebSource(raw: string): ContinuationWebSource | null {
  if (raw.trim().toLowerCase() === 'searxng') return 'searxng';
  return normalizeEncyclopediaSource(raw);
}

function abortError(): Error {
  const error: Error = new Error('请求已取消');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal?: AbortSignal | null): void {
  if (signal?.aborted) throw abortError();
}

function isAbortError(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as { name?: unknown }).name === 'AbortError';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readBodyWithAbort<T>(promise: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve: (value: T) => void, reject: (reason: unknown) => void): void => {
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      cleanup();
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value: T): void => {
        cleanup();
        resolve(value);
      },
      (error: unknown): void => {
        cleanup();
        reject(error);
      },
    );
  });
}

/**
 * Decodes HTML entities; out-of-range numeric entities decode to '' instead
 * of throwing `RangeError` from `String.fromCodePoint` (upstream fix5 guard).
 */
export function decodeHtmlEntities(text: string): string {
  const safeFromCodePoint = (code: string, radix: 10 | 16): string => {
    const cp: number = Number.parseInt(code, radix);
    return Number.isSafeInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
  };
  return text
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_match: string, code: string): string => safeFromCodePoint(code, 10))
    .replace(/&#x([0-9a-f]+);/gi, (_match: string, code: string): string => safeFromCodePoint(code, 16));
}

/** Collapses MediaWiki/web whitespace while preserving paragraph boundaries. */
export function collapseWhitespace(text: string): string {
  return text
    .replace(/\r/g, '')
    .replace(/[ \t\u00a0\u3000]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Strips tags to readable text: sup refs dropped, inline tags join words, blocks space. */
export function stripHtmlTags(html: string): string {
  const withoutSup: string = html.replace(/<sup[^>]*>[\s\S]*?<\/sup>/gi, '');
  const withoutInline: string = withoutSup.replace(/<\/?(b|i|em|strong|span|a|mark|u|small|font|code)\b[^>]*>/gi, '');
  return decodeHtmlEntities(withoutInline.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/** Extracts `{title, text}` readable plain text from a full HTML page. */
export function extractReadableText(html: string): { title: string; text: string } {
  const titleMatch: RegExpExecArray | null = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title: string = titleMatch ? stripHtmlTags(titleMatch[1] ?? '') : '';
  let body: string = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<head[^>]*>[\s\S]*?<\/head>/gi, ' ')
    .replace(/<title[^>]*>[\s\S]*?<\/title>/gi, ' ')
    .replace(/<(script|style|noscript|svg|iframe|template)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(nav|header|footer|aside|form)[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  body = body.replace(/<\/(p|div|li|h[1-6]|tr|section|article|blockquote|pre|dd|dt)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n');
  const text: string = collapseWhitespace(decodeHtmlEntities(body.replace(/<[^>]+>/g, ' ')).replace(/[ \t]+/g, ' '));
  return { title, text };
}

/** Truncates to `limit` chars with an explicit truncation marker. */
export function truncateWebText(text: string, limit: number): string {
  const cap: number = Math.max(0, Math.floor(limit));
  if (text.length <= cap) return text;
  return `${text.slice(0, cap)}\n（原文超出 ${cap} 字上限，已截断；未展示部分不代表不存在）`;
}

/** Parses user-added blocked domains: comma/newline/space separated, lowercased, host only. */
export function parseBlockedDomains(raw: string): string[] {
  return String(raw ?? '')
    .split(/[\n,，;；\s]+/)
    .map((item: string): string => item.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
    .filter((item: string): boolean => item.length > 0);
}

/**
 * URL fetch policy. Returns null when allowed, otherwise the reject reason.
 * Blocks non-http(s), non-standard ports, IP-literal hosts (incl. integer/hex
 * forms a lax URL parser might keep verbatim), private/loopback hosts, the
 * host's own origin, and user-blocked domains.
 */
export function evaluateWebUrlPolicy(rawUrl: string, blockedDomains: readonly string[], hostOrigin?: string): string | null {
  let url: URL;
  try {
    url = new URL(String(rawUrl ?? '').trim());
  } catch {
    return 'URL 格式非法（必须是完整的 http(s) 地址）';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '只允许 http / https 协议';
  if (url.port && url.port !== '80' && url.port !== '443') return '不允许非标准端口';
  const host: string = url.hostname.toLowerCase();
  if (
    /^\d+(\.\d+){0,3}$/.test(host)
    || /^0[xX]/.test(host)
    || host.includes(':')
  ) return '不允许直接访问 IP 地址';
  if (ALWAYS_BLOCKED_HOST_PATTERNS.some((pattern: RegExp): boolean => pattern.test(host))) return '内网或本机地址被拦截';
  if (hostOrigin) {
    try {
      if (new URL(hostOrigin).hostname.toLowerCase() === host) return '不允许抓取酒馆服务器自身';
    } catch {
      // Unparseable host origin: ignore this one rule.
    }
  }
  for (const blocked of blockedDomains) {
    if (host === blocked || host.endsWith(`.${blocked}`)) return `域名 ${host} 在黑名单内`;
  }
  return null;
}

/**
 * Client-side gate for the SearXNG instance base URL (defence in depth; the
 * TT server re-validates authoritatively). Loopback with a custom port is the
 * documented self-hosted setup and is allowed; everything else follows the
 * generic web URL policy.
 */
/** Live web-research budget settings (CT-29): rounds/pages caps + blocked domains. */
export interface ContinuationWebResearchBudgetSettings {
  readonly maxToolRounds?: number;
  readonly maxPages?: number;
  readonly blockedDomains?: string | readonly string[];
}

/**
 * Stateful per-run web budget (CT-29): counts tool rounds and fetched pages
 * and applies the blocked-domain policy. `0`/unset means unlimited for that
 * dimension. The runner consumes one round per web tool execution and one
 * page per encyclopedia/web page read.
 */
export class ContinuationWebResearchBudget {
  private readonly maxToolRounds: number;
  private readonly maxPages: number;
  private readonly blockedDomains: readonly string[];
  private roundsUsed = 0;
  private pagesUsed = 0;

  constructor(settings: ContinuationWebResearchBudgetSettings = {}) {
    this.maxToolRounds = settings.maxToolRounds !== undefined && Number.isFinite(settings.maxToolRounds)
      ? Math.max(0, Math.floor(settings.maxToolRounds))
      : 0;
    this.maxPages = settings.maxPages !== undefined && Number.isFinite(settings.maxPages)
      ? Math.max(0, Math.floor(settings.maxPages))
      : 0;
    const raw = settings.blockedDomains;
    this.blockedDomains = Array.isArray(raw)
      ? parseBlockedDomains((raw as readonly string[]).join(' '))
      : parseBlockedDomains(typeof raw === 'string' ? raw : '');
  }

  get rounds(): number {
    return this.roundsUsed;
  }

  get pages(): number {
    return this.pagesUsed;
  }

  get limits(): { readonly maxToolRounds: number; readonly maxPages: number; readonly blockedDomains: readonly string[] } {
    return { maxToolRounds: this.maxToolRounds, maxPages: this.maxPages, blockedDomains: this.blockedDomains };
  }

  /** Host of `rawUrl` is blocked (or the URL is malformed); empty input is not blocked. */
  isBlockedUrl(rawUrl: string): boolean {
    const trimmed = String(rawUrl ?? '').trim();
    if (!trimmed) return false;
    let host = '';
    try {
      host = new URL(trimmed).hostname.toLowerCase();
    } catch {
      return true;
    }
    return this.blockedDomains.some((blocked: string): boolean => host === blocked || host.endsWith(`.${blocked}`));
  }

  /** Consumes one tool round; false when `maxToolRounds` is exhausted. */
  tryConsumeRound(): boolean {
    if (this.maxToolRounds > 0 && this.roundsUsed >= this.maxToolRounds) return false;
    this.roundsUsed += 1;
    return true;
  }

  /** Consumes one fetched page; false when `maxPages` is exhausted. */
  tryConsumePage(): boolean {
    if (this.maxPages > 0 && this.pagesUsed >= this.maxPages) return false;
    this.pagesUsed += 1;
    return true;
  }

  reset(): void {
    this.roundsUsed = 0;
    this.pagesUsed = 0;
  }
}

/** Normalized routing of one agent web tool call (CT-29 accurate dispatch). */
export interface ContinuationWebToolRoute {
  readonly kind: 'encyclopedia_search' | 'encyclopedia_read' | 'web_search' | 'web_read';
  /** Search query / read title / read URL, per kind. */
  readonly query: string;
  /** Requested encyclopedia sources for `encyclopedia_search` ([] = provider default). */
  readonly sources: readonly string[];
  /** Requested encyclopedia source for `encyclopedia_read` ('' for other kinds). */
  readonly source: string;
  /** Target URL for `web_read` ('' for other kinds). */
  readonly url: string;
  /** Whether this tool fetches a full page (counts against `maxPages`). */
  readonly isPageRead: boolean;
}

/** Derives the accurate route for an agent web tool call without touching the network. */
export function resolveContinuationWebToolRoute(tool: {
  readonly kind: string;
  readonly query?: string;
  readonly sources?: readonly string[];
  readonly source?: string;
  readonly title?: string;
  readonly url?: string;
}): ContinuationWebToolRoute {
  switch (tool.kind) {
    case 'encyclopedia_search':
      return { kind: 'encyclopedia_search', query: String(tool.query ?? '').trim(), sources: tool.sources ?? [], source: '', url: '', isPageRead: false };
    case 'encyclopedia_read':
      return { kind: 'encyclopedia_read', query: String(tool.title ?? '').trim(), sources: [], source: String(tool.source ?? '').trim(), url: '', isPageRead: true };
    case 'web_read':
      return { kind: 'web_read', query: String(tool.url ?? '').trim(), sources: [], source: '', url: String(tool.url ?? '').trim(), isPageRead: true };
    case 'web_search':
    default:
      return { kind: 'web_search', query: String(tool.query ?? '').trim(), sources: [], source: '', url: '', isPageRead: false };
  }
}

export function evaluateSearxngBaseUrlPolicy(rawBaseUrl: string): string | null {
  const trimmed: string = String(rawBaseUrl ?? '').trim();
  let host = '';
  try {
    host = new URL(trimmed).hostname.toLowerCase();
  } catch {
    return '实例地址格式非法（必须是完整的 http(s) 地址）';
  }
  const bareHost: string = host.replace(/^\[|\]$/g, '');
  if (bareHost === 'localhost' || bareHost === '127.0.0.1' || bareHost === '::1') return null;
  return evaluateWebUrlPolicy(trimmed, [], undefined);
}

/** Enabled encyclopedia sources for a persisted sources config (baidu included; unsupported downstream). */
export function enabledEncyclopediaSources(
  settings: { readonly sources: ContinuationWebResearchSourcesConfig },
): ContinuationEncyclopediaSource[] {
  const list: ContinuationEncyclopediaSource[] = [];
  if (settings.sources.moegirl) list.push('moegirl');
  if (settings.sources.wikipediaZh) list.push('zhwiki');
  if (settings.sources.wikipediaEn) list.push('enwiki');
  if (settings.sources.baidu) list.push('baidu');
  return list;
}

/** Parses a SearXNG results HTML page: `article.result` blocks, `h3 > a` title/link, `p.content` snippet. */
export function parseSearxngHtml(html: string): ContinuationWebSearchHit[] {
  const hits: ContinuationWebSearchHit[] = [];
  const blocks: string[] = html.split(/<article[^>]*class="[^"]*\bresult\b[^"]*"/i).slice(1);
  for (const block of blocks) {
    const anchor: RegExpExecArray | null = /<h3[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!anchor) continue;
    const url: string = decodeHtmlEntities(anchor[1] ?? '');
    if (!/^https?:\/\//i.test(url)) continue;
    const content: RegExpExecArray | null = /<p[^>]*class="[^"]*content[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    hits.push({ title: stripHtmlTags(anchor[2] ?? ''), url, snippet: stripHtmlTags(content?.[1] ?? '') });
    if (hits.length >= CONTINUATION_WEB_SEARCH_RESULT_LIMIT) break;
  }
  return hits;
}

function encyclopediaPageUrl(source: Exclude<ContinuationEncyclopediaSource, 'baidu'>, title: string): string {
  return `${MEDIAWIKI_ENDPOINTS[source].page}${encodeURIComponent(title.split(' ').join('_'))}`;
}

type MediawikiJsonResult =
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly reason: string };

interface FetchLease {
  readonly response: Response;
  readonly signal: AbortSignal;
  readonly cleanup: () => void;
}

/**
 * Stateless web-research client. All outbound traffic lives here; page-level
 * caching (if any) is the caller's per-run concern.
 */
export class ContinuationWebResearchClient {
  private readonly fetchFn: typeof fetch;
  private readonly getRequestHeaders: () => Record<string, string>;
  private readonly logger: Logger;
  private readonly timeoutMs: number;

  constructor(deps: ContinuationWebResearchClientDeps = {}) {
    this.fetchFn = deps.fetchFn ?? ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => globalThis.fetch(input, init));
    this.getRequestHeaders = deps.getRequestHeaders ?? ((): Record<string, string> => ({}));
    this.logger = deps.logger ?? NOOP_LOGGER;
    const requested: number = deps.timeoutMs ?? DEFAULT_WEB_REQUEST_TIMEOUT_MS;
    this.timeoutMs = Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : DEFAULT_WEB_REQUEST_TIMEOUT_MS;
  }

  private async fetchDirect(url: string, init?: RequestInit, signal?: AbortSignal | null): Promise<FetchLease> {
    throwIfAborted(signal);
    const controller: AbortController = new AbortController();
    let removeAbortListener: () => void = (): void => undefined;
    const onExternalAbort = (): void => {
      controller.abort();
    };
    if (signal) {
      signal.addEventListener('abort', onExternalAbort, { once: true });
      removeAbortListener = (): void => {
        signal.removeEventListener('abort', onExternalAbort);
      };
      if (signal.aborted) controller.abort();
    }
    const timer: ReturnType<typeof setTimeout> = setTimeout((): void => {
      controller.abort();
    }, this.timeoutMs);
    const cleanup = (): void => {
      clearTimeout(timer);
      removeAbortListener();
      removeAbortListener = (): void => undefined;
    };
    try {
      const response: Response = await this.fetchFn(url, { ...init, signal: controller.signal });
      return { response, signal: controller.signal, cleanup };
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  private async fetchMediawikiJson(
    source: Exclude<ContinuationEncyclopediaSource, 'baidu'>,
    params: Record<string, string>,
    signal?: AbortSignal | null,
  ): Promise<MediawikiJsonResult> {
    const label: string = CONTINUATION_ENCYCLOPEDIA_SOURCE_LABELS[source];
    const search: URLSearchParams = new URLSearchParams({ ...params, format: 'json', origin: '*', utf8: '1' });
    const url: string = `${MEDIAWIKI_ENDPOINTS[source].api}?${search.toString()}`;
    let lease: FetchLease | null = null;
    try {
      lease = await this.fetchDirect(url, { method: 'GET' }, signal);
      const response: Response = lease.response;
      if (!response.ok) return { ok: false, reason: `${label} 返回 HTTP ${response.status}` };
      const data: unknown = await readBodyWithAbort(response.json(), lease.signal);
      if (isRecord(data) && isRecord(data['error'])) {
        const errRec: Record<string, unknown> = data['error'];
        return { ok: false, reason: `${label} API 错误：${String(errRec['info'] ?? errRec['code'] ?? '未知')}` };
      }
      return { ok: true, data };
    } catch (error) {
      if (signal?.aborted) throw error;
      return { ok: false, reason: `${label} 请求失败（网络不可达或被浏览器拦截）：${error instanceof Error ? error.message : String(error)}` };
    } finally {
      lease?.cleanup();
    }
  }

  /**
   * Searches one encyclopedia source. Moegirl uses MediaWiki `opensearch`
   * (prefix match; its full-text `list=search` is closed), Wikipedia uses
   * full-text `list=search`. Baidu returns an unavailable note (no TT route).
   */
  async searchEncyclopedia(
    sourceInput: ContinuationEncyclopediaSourceInput,
    query: string,
    signal?: AbortSignal | null,
  ): Promise<{ candidates: ContinuationEncyclopediaCandidate[]; note: string }> {
    throwIfAborted(signal);
    const source: ContinuationEncyclopediaSource | null = normalizeEncyclopediaSource(sourceInput);
    const trimmed: string = query.trim();
    if (source === null) return { candidates: [], note: `未知百科来源：${sourceInput}` };
    if (!trimmed) return { candidates: [], note: '检索词为空' };
    if (source === 'baidu') {
      return { candidates: [], note: '百度百科需要经酒馆服务器转发（上游 /api/search/visit），TT 当前未提供该路由；请用萌娘百科 / 维基百科或 SearXNG 通道' };
    }
    if (source === 'moegirl') {
      const result: MediawikiJsonResult = await this.fetchMediawikiJson(
        source,
        { action: 'opensearch', search: trimmed, limit: String(CONTINUATION_ENCYCLOPEDIA_CANDIDATE_LIMIT), redirects: 'resolve' },
        signal,
      );
      if (result.ok === false) return { candidates: [], note: result.reason };
      const titles: unknown = Array.isArray(result.data) ? result.data[1] : [];
      const urls: unknown = Array.isArray(result.data) ? result.data[3] : [];
      const list: readonly unknown[] = Array.isArray(titles) ? titles : [];
      const candidates: ContinuationEncyclopediaCandidate[] = list.map((title: unknown, index: number): ContinuationEncyclopediaCandidate => {
        const titleText: string = String(title);
        const urlAt: unknown = Array.isArray(urls) ? urls[index] : undefined;
        return {
          source,
          title: titleText,
          url: typeof urlAt === 'string' ? urlAt : encyclopediaPageUrl(source, titleText),
          snippet: '',
        };
      });
      return { candidates, note: candidates.length ? '' : '萌娘百科 opensearch 无候选（它按标题前缀匹配，试试角色全名、作品名或去掉修饰词）' };
    }
    const result: MediawikiJsonResult = await this.fetchMediawikiJson(
      source,
      { action: 'query', list: 'search', srsearch: trimmed, srlimit: String(CONTINUATION_ENCYCLOPEDIA_CANDIDATE_LIMIT) },
      signal,
    );
    if (result.ok === false) return { candidates: [], note: result.reason };
    const hits: unknown = isRecord(result.data) && isRecord(result.data['query']) ? result.data['query']['search'] : undefined;
    const candidates: ContinuationEncyclopediaCandidate[] = [];
    for (const hit of Array.isArray(hits) ? hits : []) {
      if (!isRecord(hit)) continue;
      const title: string = typeof hit['title'] === 'string' ? hit['title'] : '';
      if (!title) continue;
      candidates.push({ source, title, url: encyclopediaPageUrl(source, title), snippet: stripHtmlTags(String(hit['snippet'] ?? '')) });
    }
    return { candidates, note: candidates.length ? '' : `${CONTINUATION_ENCYCLOPEDIA_SOURCE_LABELS[source]} 无命中` };
  }

  /** Reads one encyclopedia entry as plain text (extracts API), truncated to `charLimit`. */
  async readEncyclopedia(
    sourceInput: ContinuationEncyclopediaSourceInput,
    title: string,
    charLimit: number = DEFAULT_WEB_PAGE_CHAR_LIMIT,
    signal?: AbortSignal | null,
  ): Promise<ContinuationFetchedPage> {
    throwIfAborted(signal);
    const source: ContinuationEncyclopediaSource | null = normalizeEncyclopediaSource(sourceInput);
    const trimmed: string = title.trim();
    if (source === null) {
      return { source: 'web', title: trimmed, url: '', text: '', status: 'unavailable', note: `未知百科来源：${sourceInput}` };
    }
    if (source === 'baidu') {
      return {
        source,
        title: trimmed,
        url: `https://baike.baidu.com/item/${encodeURIComponent(trimmed)}`,
        text: '',
        status: 'unavailable',
        note: '百度百科需要经酒馆服务器转发（上游 /api/search/visit），TT 当前未提供该路由；请用萌娘百科 / 维基百科或 SearXNG 通道',
      };
    }
    const url: string = encyclopediaPageUrl(source, trimmed || title);
    if (!trimmed) return { source, title: '', url, text: '', status: 'unavailable', note: '词条标题为空' };
    const result: MediawikiJsonResult = await this.fetchMediawikiJson(
      source,
      { action: 'query', prop: 'extracts', explaintext: '1', exlimit: '1', exsectionformat: 'plain', redirects: '1', titles: trimmed },
      signal,
    );
    if (result.ok === false) return { source, title: trimmed, url, text: '', status: 'unavailable', note: result.reason };
    const pages: unknown = isRecord(result.data) && isRecord(result.data['query']) ? result.data['query']['pages'] : undefined;
    const page: unknown = isRecord(pages) ? Object.values(pages)[0] : undefined;
    if (!isRecord(page) || page['missing'] !== undefined || typeof page['extract'] !== 'string') {
      return {
        source,
        title: trimmed,
        url,
        text: '',
        status: 'unavailable',
        note: `${CONTINUATION_ENCYCLOPEDIA_SOURCE_LABELS[source]} 没有名为「${trimmed}」的词条；先用 encyclopedia_search 找准确标题`,
      };
    }
    const resolvedTitle: string = typeof page['title'] === 'string' && page['title'] ? page['title'] : trimmed;
    const text: string = collapseWhitespace(page['extract']);
    if (!text) {
      return { source, title: resolvedTitle, url: encyclopediaPageUrl(source, resolvedTitle), text: '', status: 'unavailable', note: '词条存在但正文为空（可能是消歧义页或纯模板页）' };
    }
    return { source, title: resolvedTitle, url: encyclopediaPageUrl(source, resolvedTitle), text: truncateWebText(text, charLimit), status: 'ok', note: '' };
  }

  /**
   * Generic web search. In TT only SearXNG works, via
   * `POST /api/search/searxng` `{baseUrl, query, preferences?, categories?}`
   * with host CSRF headers; the response is a text/html results page.
   */
  async webSearch(
    query: string,
    settings: ContinuationWebSearchSettings = {},
    signal?: AbortSignal | null,
  ): Promise<{ hits: ContinuationWebSearchHit[]; note: string }> {
    throwIfAborted(signal);
    const trimmed: string = query.trim();
    if (!trimmed) return { hits: [], note: '检索词为空' };
    const provider: string = (settings.searchProvider ?? 'searxng').trim().toLowerCase() || 'searxng';
    if (provider === 'searxng') return this.searchSearxng(trimmed, settings.searxngBaseUrl ?? '', settings, signal);
    return {
      hits: [],
      note: `${provider} 需要酒馆服务器「网页搜索」转发（上游 /api/search/${provider}），TT 仅提供 /api/search/searxng；请把搜索引擎切换为 SearXNG（自建或公共实例）后再搜`,
    };
  }

  private async searchSearxng(
    query: string,
    baseUrl: string,
    options: SearxngSearchOptions = {},
    signal?: AbortSignal | null,
  ): Promise<{ hits: ContinuationWebSearchHit[]; note: string }> {
    throwIfAborted(signal);
    if (!baseUrl.trim()) {
      return { hits: [], note: 'SearXNG 实例地址未配置（续写设置 → 网页检索 → SearXNG 实例地址，如 https://searx.example.org；可自建实例或选用公共实例）' };
    }
    const denied: string | null = evaluateSearxngBaseUrlPolicy(baseUrl);
    if (denied) return { hits: [], note: `SearXNG 实例地址被拒绝：${denied}` };
    let lease: FetchLease | null = null;
    try {
      const body: Record<string, string> = { baseUrl: baseUrl.trim(), query };
      const preferences: string | undefined = options.preferences?.trim();
      if (preferences) body['preferences'] = preferences;
      const categories: string | undefined = options.categories?.trim();
      if (categories) body['categories'] = categories;
      let hostHeaders: Record<string, string> = {};
      try {
        hostHeaders = this.getRequestHeaders() ?? {};
      } catch (error) {
        this.logger.warn(`Continuation web research: getRequestHeaders failed, continuing without CSRF headers: ${error instanceof Error ? error.message : String(error)}`);
      }
      lease = await this.fetchDirect(
        '/api/search/searxng',
        {
          method: 'POST',
          headers: { ...hostHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        signal,
      );
      if (!lease.response.ok) {
        return { hits: [], note: `SearXNG 请求失败（HTTP ${lease.response.status}）：实例地址可能填错、实例离线，或实例拒绝了该查询` };
      }
      const html: string = await readBodyWithAbort(lease.response.text(), lease.signal);
      return { hits: parseSearxngHtml(html), note: '' };
    } catch (error) {
      if (signal?.aborted) throw error;
      return { hits: [], note: `SearXNG 请求异常：${error instanceof Error ? error.message : String(error)}` };
    } finally {
      lease?.cleanup();
    }
  }

  /**
   * Arbitrary-URL read. TT has no generic fetch route (upstream
   * `/api/search/visit` does not exist there), so this only applies the URL
   * policy: blocked URLs report `blocked`, the rest report `unavailable`
   * with guidance — no request is ever issued.
   */
  async webRead(
    url: string,
    settings: ContinuationWebReadSettings = {},
    hostOrigin?: string,
    signal?: AbortSignal | null,
  ): Promise<ContinuationFetchedPage> {
    throwIfAborted(signal);
    const trimmed: string = String(url ?? '').trim();
    const denied: string | null = evaluateWebUrlPolicy(trimmed, parseBlockedDomains(settings.blockedDomains ?? ''), hostOrigin);
    if (denied) return { source: 'web', title: '', url: trimmed, text: '', status: 'blocked', note: denied };
    return {
      source: 'web',
      title: '',
      url: trimmed,
      text: '',
      status: 'unavailable',
      note: 'TT 当前未提供通用网页抓取路由（上游 /api/search/visit 在 TT 不存在），无法抓取任意网页；百科词条请用 encyclopedia_read，站外发现请用 web_search（SearXNG）后定位对应百科词条精读',
    };
  }
}

/**
 * Builds the `(query) => Promise<string>` provider consumed by
 * `ContinuationRunner`/`ContinuationDomainService` (`webResearchProvider`).
 * Searches the enabled encyclopedia sources (top hit read in full) and,
 * when configured, SearXNG through the TT proxy, then formats one text block.
 * Per-source failures become notes inside the block; external aborts throw.
 * The returned function also accepts an optional `AbortSignal` second arg.
 */
export function createContinuationWebResearchProvider(
  deps: ContinuationWebResearchProviderDeps = {},
): (query: string, signal?: AbortSignal) => Promise<string> {
  const logger: Logger = deps.logger ?? NOOP_LOGGER;
  const client: ContinuationWebResearchClient = new ContinuationWebResearchClient({
    ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    ...(deps.getRequestHeaders ? { getRequestHeaders: deps.getRequestHeaders } : {}),
    logger,
    ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
  });
  const pageCharLimit: number = deps.pageCharLimit !== undefined && Number.isFinite(deps.pageCharLimit) && deps.pageCharLimit > 0
    ? Math.floor(deps.pageCharLimit)
    : DEFAULT_WEB_PAGE_CHAR_LIMIT;
  const searxngBaseUrl: string = deps.searxngBaseUrl ?? '';
  const searchProvider: string = deps.searchProvider ?? 'searxng';
  const webBudget = new ContinuationWebResearchBudget({
    ...(deps.maxToolRounds !== undefined ? { maxToolRounds: deps.maxToolRounds } : {}),
    ...(deps.maxPages !== undefined ? { maxPages: deps.maxPages } : {}),
    ...(deps.blockedDomains !== undefined ? { blockedDomains: deps.blockedDomains } : {}),
  });

  const resolveSources = (): { encyclopedia: ContinuationEncyclopediaSource[]; searxng: boolean } => {
    if (deps.sources === undefined) {
      return {
        encyclopedia: ['moegirl', 'zhwiki', 'enwiki'],
        searxng: searxngBaseUrl.trim().length > 0,
      };
    }
    const encyclopedia: ContinuationEncyclopediaSource[] = [];
    let searxng = false;
    for (const raw of deps.sources) {
      const normalized: ContinuationWebSource | null = normalizeWebSource(raw);
      if (normalized === null) {
        logger.warn(`Continuation web research: ignoring unknown source "${raw}"`);
        continue;
      }
      if (normalized === 'searxng') searxng = true;
      else if (!encyclopedia.includes(normalized)) encyclopedia.push(normalized);
    }
    return { encyclopedia, searxng };
  };

  const provider = async (query: string, signal?: AbortSignal): Promise<string> => {
    const effectiveSignal: AbortSignal | undefined = signal ?? deps.signal;
    throwIfAborted(effectiveSignal);
    const trimmed: string = String(query ?? '').trim();
    if (!trimmed) return '';
    const { encyclopedia, searxng } = resolveSources();
    const blocks: string[] = [];

    for (const source of encyclopedia) {
      throwIfAborted(effectiveSignal);
      const label: string = CONTINUATION_ENCYCLOPEDIA_SOURCE_LABELS[source];
      if (!webBudget.tryConsumeRound()) {
        blocks.push(`## ${label}：检索轮次已达上限（maxToolRounds=${webBudget.limits.maxToolRounds}），本次未执行`);
        continue;
      }
      try {
        const searched: { candidates: ContinuationEncyclopediaCandidate[]; note: string } = await client.searchEncyclopedia(source, trimmed, effectiveSignal);
        const top: ContinuationEncyclopediaCandidate | undefined = searched.candidates[0];
        if (!top) {
          blocks.push(`## ${label}：无结果${searched.note ? `（${searched.note}）` : ''}`);
          continue;
        }
        if (!webBudget.tryConsumePage()) {
          blocks.push(`## ${label}：读取页数已达上限（maxPages=${webBudget.limits.maxPages}），未精读「${top.title}」\n${top.url}`);
          continue;
        }
        const page: ContinuationFetchedPage = await client.readEncyclopedia(source, top.title, pageCharLimit, effectiveSignal);
        if (page.status === 'ok') {
          blocks.push(`## ${label}：${page.title}\n${page.url}\n${page.text}`);
        } else {
          blocks.push(`## ${label}：${page.title || top.title}（读取失败：${page.note}）\n${top.url}${top.snippet ? `\n${top.snippet}` : ''}`);
        }
      } catch (error) {
        if (effectiveSignal?.aborted || isAbortError(error)) throw error;
        logger.warn(`Continuation web research ${source} failed (continuing without it): ${error instanceof Error ? error.message : String(error)}`);
        blocks.push(`## ${label}：检索失败（${error instanceof Error ? error.message : String(error)}）`);
      }
    }

    if (searxng) {
      throwIfAborted(effectiveSignal);
      try {
        const searched: { hits: ContinuationWebSearchHit[]; note: string } = await client.webSearch(
          trimmed,
          {
            searchProvider,
            searxngBaseUrl,
            ...(deps.preferences ? { preferences: deps.preferences } : {}),
            ...(deps.categories ? { categories: deps.categories } : {}),
          },
          effectiveSignal,
        );
        const visibleHits = searched.hits.filter((hit: ContinuationWebSearchHit): boolean => !webBudget.isBlockedUrl(hit.url));
        if (visibleHits.length === 0) {
          blocks.push(`## SearXNG：无结果${searched.note ? `（${searched.note}）` : ''}`);
        } else {
          const lines: string[] = visibleHits.map((hit: ContinuationWebSearchHit): string => `- ${hit.title}\n  ${hit.url}${hit.snippet ? `\n  ${hit.snippet}` : ''}`);
          blocks.push(`## SearXNG 搜索结果\n${lines.join('\n')}`);
        }
      } catch (error) {
        if (effectiveSignal?.aborted || isAbortError(error)) throw error;
        logger.warn(`Continuation web research searxng failed (continuing without it): ${error instanceof Error ? error.message : String(error)}`);
        blocks.push(`## SearXNG：检索失败（${error instanceof Error ? error.message : String(error)}）`);
      }
    }

    return blocks.join('\n\n').trim();
  };

  return provider;
}
