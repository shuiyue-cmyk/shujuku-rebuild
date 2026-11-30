
import { getHostRequestHeaders_ACU } from '../../../data/gateways/ai-gateway';
import type { ContinuationWebResearchSettings_ACU, ContinuationWebSearchProvider_ACU } from '../model';
import type { AgentWebRefSource_ACU, AgentWebRefStatus_ACU } from './agent-model';

export type AgentEncyclopediaSource_ACU = Exclude<AgentWebRefSource_ACU, 'web'>;

export const AGENT_ENCYCLOPEDIA_SOURCE_LABELS_ACU: Record<AgentEncyclopediaSource_ACU, string> = {
  moegirl: '萌娘百科',
  wikipedia_zh: '中文维基百科',
  wikipedia_en: '英文维基百科',
  baidu: '百度百科',
};

export const AGENT_WEB_PROVIDER_SUPPORT_ACU: Record<ContinuationWebSearchProvider_ACU, boolean> = {
  searxng: true,
  duckduckgo: false,
  serper: false,
  tavily: false,
};

export const AGENT_ENCYCLOPEDIA_SUPPORT_ACU: Record<AgentEncyclopediaSource_ACU, boolean> = {
  moegirl: true,
  wikipedia_zh: true,
  wikipedia_en: true,
  baidu: false,
};

export interface SearxngSearchOptions_ACU {
  preferences?: string;
  categories?: string;
}

const WEB_REQUEST_TIMEOUT_MS_ACU = 20000;
const SEARCH_RESULT_LIMIT_ACU = 8;
const ENCYCLOPEDIA_CANDIDATE_LIMIT_ACU = 6;

function abortError_ACU(): Error {
  const error = new Error('请求已取消');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted_ACU(signal?: AbortSignal | null): void {
  if (signal?.aborted) throw abortError_ACU();
}

function isAbortError_ACU(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as { name?: unknown }).name === 'AbortError';
}

function readBodyWithAbort_ACU<T>(promise: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError_ACU());
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      cleanup();
      reject(abortError_ACU());
    };
    const cleanup = (): void => signal.removeEventListener('abort', onAbort);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { cleanup(); resolve(value); },
      error => { cleanup(); reject(error); },
    );
  });
}

const MEDIAWIKI_ENDPOINTS_ACU: Record<Exclude<AgentEncyclopediaSource_ACU, 'baidu'>, { api: string; page: string }> = {
  moegirl: { api: 'https://zh.moegirl.org.cn/api.php', page: 'https://zh.moegirl.org.cn/' },
  wikipedia_zh: { api: 'https://zh.wikipedia.org/w/api.php', page: 'https://zh.wikipedia.org/wiki/' },
  wikipedia_en: { api: 'https://en.wikipedia.org/w/api.php', page: 'https://en.wikipedia.org/wiki/' },
};

const ALWAYS_BLOCKED_HOST_PATTERNS_ACU: readonly RegExp[] = [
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

export interface AgentWebSearchHit_ACU {
  title: string;
  url: string;
  snippet: string;
}

export interface AgentEncyclopediaCandidate_ACU {
  source: AgentEncyclopediaSource_ACU;
  title: string;
  url: string;
  snippet: string;
}

export interface AgentFetchedPage_ACU {
  source: AgentWebRefSource_ACU;
  title: string;
  url: string;
  text: string;
  status: AgentWebRefStatus_ACU;
  note: string;
}

export interface AgentWebClientDependencies_ACU {
  fetch: typeof fetch;
  hostHeaders: () => Record<string, string>;
  now: () => number;
}

const defaultDependencies_ACU: AgentWebClientDependencies_ACU = {
  fetch: (input, init) => globalThis.fetch(input, init),
  hostHeaders: getHostRequestHeaders_ACU,
  now: () => Date.now(),
};

function safeFromCodePoint_ACU(code: string, radix: 10 | 16): string {
  const cp = Number.parseInt(code, radix);
  return Number.isSafeInteger(cp) && cp >= 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : '';
}

function decodeHtmlEntities_ACU(text: string): string {
  return text
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_match, code: string) => safeFromCodePoint_ACU(code, 10))
    .replace(/&#x([0-9a-f]+);/gi, (_match, code: string) => safeFromCodePoint_ACU(code, 16));
}

function stripTags_ACU(html: string): string {
  const withoutSup = html.replace(/<sup[^>]*>[\s\S]*?<\/sup>/gi, '');
  const withoutInline = withoutSup.replace(/<\/?(b|i|em|strong|span|a|mark|u|small|font|code)\b[^>]*>/gi, '');
  return decodeHtmlEntities_ACU(withoutInline.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

export function collapseWhitespace_ACU(text: string): string {
  return text
    .replace(/\r/g, '')
    .replace(/[ \t\u00a0\u3000]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function extractReadableText_ACU(html: string): { title: string; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? stripTags_ACU(titleMatch[1]) : '';
  let body = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<head[^>]*>[\s\S]*?<\/head>/gi, ' ')
    .replace(/<title[^>]*>[\s\S]*?<\/title>/gi, ' ')
    .replace(/<(script|style|noscript|svg|iframe|template)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(nav|header|footer|aside|form)[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  body = body.replace(/<\/(p|div|li|h[1-6]|tr|section|article|blockquote|pre|dd|dt)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n');
  const text = collapseWhitespace_ACU(decodeHtmlEntities_ACU(body.replace(/<[^>]+>/g, ' ')).replace(/[ \t]+/g, ' '));
  return { title, text };
}

export function truncateWebText_ACU(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n（原文超出 ${limit} 字上限，已截断；未展示部分不代表不存在）`;
}

export function parseBlockedDomains_ACU(raw: string): string[] {
  return String(raw ?? '')
    .split(/[\n,，;；\s]+/)
    .map(item => item.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
    .filter(Boolean);
}

export function evaluateWebUrlPolicy_ACU(rawUrl: string, blockedDomains: readonly string[], hostOrigin?: string): string | null {
  let url: URL;
  try {
    url = new URL(String(rawUrl ?? '').trim());
  } catch {
    return 'URL 格式非法（必须是完整的 http(s) 地址）';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '只允许 http / https 协议';
  if (url.port && url.port !== '80' && url.port !== '443') return '不允许非标准端口';
  const host = url.hostname.toLowerCase();
  if (
    /^\d+(\.\d+){0,3}$/.test(host)
    || /^0[xX]/.test(host)
    || host.includes(':')
  ) return '不允许直接访问 IP 地址';
  if (ALWAYS_BLOCKED_HOST_PATTERNS_ACU.some(pattern => pattern.test(host))) return '内网或本机地址被拦截';
  if (hostOrigin) {
    try {
      if (new URL(hostOrigin).hostname.toLowerCase() === host) return '不允许抓取酒馆服务器自身';
    } catch {  }
  }
  for (const blocked of blockedDomains) {
    if (host === blocked || host.endsWith(`.${blocked}`)) return `域名 ${host} 在黑名单内`;
  }
  return null;
}

function encyclopediaPageUrl_ACU(source: Exclude<AgentEncyclopediaSource_ACU, 'baidu'>, title: string): string {
  return `${MEDIAWIKI_ENDPOINTS_ACU[source].page}${encodeURIComponent(title.replace(/ /g, '_'))}`;
}

export class AgentWebClient_ACU {
  constructor(private readonly dependencies: AgentWebClientDependencies_ACU = defaultDependencies_ACU) {}

  private async fetchDirect_ACU(url: string, init?: RequestInit, signal?: AbortSignal | null): Promise<{ response: Response; signal: AbortSignal; cleanup: () => void }> {
    throwIfAborted_ACU(signal);
    const controller = new AbortController();
    let removeAbortListener = (): void => {};
    const onExternalAbort = (): void => controller.abort();
    if (signal) {
      signal.addEventListener('abort', onExternalAbort, { once: true });
      removeAbortListener = () => signal.removeEventListener('abort', onExternalAbort);
      if (signal.aborted) controller.abort();
    }
    const timer = setTimeout(() => controller.abort(), WEB_REQUEST_TIMEOUT_MS_ACU);
    const cleanup = (): void => {
      clearTimeout(timer);
      removeAbortListener();
      removeAbortListener = () => {};
    };
    try {
      const response = await this.dependencies.fetch(url, { ...init, signal: controller.signal });
      return { response, signal: controller.signal, cleanup };
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  private async fetchMediawikiJson_ACU(source: Exclude<AgentEncyclopediaSource_ACU, 'baidu'>, params: Record<string, string>, signal?: AbortSignal | null): Promise<{ ok: true; data: any } | { ok: false; reason: string }> {
    const search = new URLSearchParams({ ...params, format: 'json', origin: '*', utf8: '1' });
    const url = `${MEDIAWIKI_ENDPOINTS_ACU[source].api}?${search.toString()}`;
    let lease: { response: Response; signal: AbortSignal; cleanup: () => void } | null = null;
    try {
      lease = await this.fetchDirect_ACU(url, { method: 'GET' }, signal);
      const response = lease.response;
      if (!response.ok) return { ok: false, reason: `${AGENT_ENCYCLOPEDIA_SOURCE_LABELS_ACU[source]} 返回 HTTP ${response.status}` };
      const data = await readBodyWithAbort_ACU(response.json(), lease.signal);
      if (data && typeof data === 'object' && data.error) {
        return { ok: false, reason: `${AGENT_ENCYCLOPEDIA_SOURCE_LABELS_ACU[source]} API 错误：${String(data.error.info ?? data.error.code ?? '未知')}` };
      }
      return { ok: true, data };
    } catch (error) {
      if (signal?.aborted || (isAbortError_ACU(error) && signal?.aborted)) throw error;
      return { ok: false, reason: `${AGENT_ENCYCLOPEDIA_SOURCE_LABELS_ACU[source]} 请求失败（网络不可达或被浏览器拦截）：${error instanceof Error ? error.message : String(error)}` };
    } finally {
      lease?.cleanup();
    }
  }

  async searchEncyclopedia(source: AgentEncyclopediaSource_ACU, query: string, signal?: AbortSignal | null): Promise<{ candidates: AgentEncyclopediaCandidate_ACU[]; note: string }> {
    throwIfAborted_ACU(signal);
    const trimmed = query.trim();
    if (!trimmed) return { candidates: [], note: '检索词为空' };
    if (source === 'baidu') {
      return { candidates: [], note: '百度百科需要经酒馆服务器转发（上游 /api/search/visit），TT 当前未提供该路由；请用萌娘百科 / 维基百科或 SearXNG 通道' };
    }
    if (source === 'moegirl') {
      const result = await this.fetchMediawikiJson_ACU(source, { action: 'opensearch', search: trimmed, limit: String(ENCYCLOPEDIA_CANDIDATE_LIMIT_ACU), redirects: 'resolve' }, signal);
      if (result.ok === false) return { candidates: [], note: result.reason };
      const titles: unknown = Array.isArray(result.data) ? result.data[1] : [];
      const urls: unknown = Array.isArray(result.data) ? result.data[3] : [];
      const list = Array.isArray(titles) ? titles : [];
      const candidates = list.map((title, index) => ({
        source,
        title: String(title),
        url: Array.isArray(urls) && typeof urls[index] === 'string' ? urls[index] : encyclopediaPageUrl_ACU(source, String(title)),
        snippet: '',
      }));
      return { candidates, note: candidates.length ? '' : '萌娘百科 opensearch 无候选（它按标题前缀匹配，试试角色全名、作品名或去掉修饰词）' };
    }
    const result = await this.fetchMediawikiJson_ACU(source, { action: 'query', list: 'search', srsearch: trimmed, srlimit: String(ENCYCLOPEDIA_CANDIDATE_LIMIT_ACU) }, signal);
    if (result.ok === false) return { candidates: [], note: result.reason };
    const hits: unknown = result.data?.query?.search;
    const candidates = (Array.isArray(hits) ? hits : []).flatMap(hit => {
      const title = typeof hit?.title === 'string' ? hit.title : '';
      return title ? [{ source, title, url: encyclopediaPageUrl_ACU(source, title), snippet: stripTags_ACU(String(hit.snippet ?? '')) }] : [];
    });
    return { candidates, note: candidates.length ? '' : `${AGENT_ENCYCLOPEDIA_SOURCE_LABELS_ACU[source]} 无命中` };
  }

  async readEncyclopedia(source: AgentEncyclopediaSource_ACU, title: string, charLimit: number, signal?: AbortSignal | null): Promise<AgentFetchedPage_ACU> {
    throwIfAborted_ACU(signal);
    const trimmed = title.trim();
    if (source === 'baidu') {
      return { source, title: trimmed, url: `https://baike.baidu.com/item/${encodeURIComponent(trimmed)}`, text: '', status: 'unavailable', note: '百度百科需要经酒馆服务器转发（上游 /api/search/visit），TT 当前未提供该路由；请用萌娘百科 / 维基百科或 SearXNG 通道' };
    }
    const url = encyclopediaPageUrl_ACU(source, trimmed || title);
    if (!trimmed) return { source, title: '', url, text: '', status: 'unavailable', note: '词条标题为空' };
    const result = await this.fetchMediawikiJson_ACU(source, { action: 'query', prop: 'extracts', explaintext: '1', exlimit: '1', exsectionformat: 'plain', redirects: '1', titles: trimmed }, signal);
    if (result.ok === false) return { source, title: trimmed, url, text: '', status: 'unavailable', note: result.reason };
    const pages = result.data?.query?.pages;
    const page = pages && typeof pages === 'object' ? Object.values(pages as Record<string, any>)[0] : null;
    if (!page || page.missing !== undefined || typeof page.extract !== 'string') {
      return { source, title: trimmed, url, text: '', status: 'unavailable', note: `${AGENT_ENCYCLOPEDIA_SOURCE_LABELS_ACU[source]} 没有名为「${trimmed}」的词条；先用 encyclopedia_search 找准确标题` };
    }
    const resolvedTitle = typeof page.title === 'string' && page.title ? page.title : trimmed;
    const text = collapseWhitespace_ACU(page.extract);
    if (!text) return { source, title: resolvedTitle, url: encyclopediaPageUrl_ACU(source, resolvedTitle), text: '', status: 'unavailable', note: '词条存在但正文为空（可能是消歧义页或纯模板页）' };
    return { source, title: resolvedTitle, url: encyclopediaPageUrl_ACU(source, resolvedTitle), text: truncateWebText_ACU(text, charLimit), status: 'ok', note: '' };
  }

  async webSearch(query: string, settings: Pick<ContinuationWebResearchSettings_ACU, 'searchProvider' | 'searxngBaseUrl'> & SearxngSearchOptions_ACU, signal?: AbortSignal | null): Promise<{ hits: AgentWebSearchHit_ACU[]; note: string }> {
    throwIfAborted_ACU(signal);
    const trimmed = query.trim();
    if (!trimmed) return { hits: [], note: '检索词为空' };
    const provider: ContinuationWebSearchProvider_ACU = settings.searchProvider;
    if (provider === 'searxng') return this.searchSearxng_ACU(trimmed, settings.searxngBaseUrl, settings, signal);
    return { hits: [], note: `${provider} 需要酒馆服务器「网页搜索」转发（上游 /api/search/${provider}），TT 仅提供 /api/search/searxng；请把搜索引擎切换为 SearXNG（自建或公共实例）后再搜` };
  }

  private async searchSearxng_ACU(query: string, baseUrl: string, options: SearxngSearchOptions_ACU = {}, signal?: AbortSignal | null): Promise<{ hits: AgentWebSearchHit_ACU[]; note: string }> {
    throwIfAborted_ACU(signal);
    if (!baseUrl.trim()) return { hits: [], note: 'SearXNG 实例地址未配置（续写设置 → 网页检索 → SearXNG 实例地址，如 https://searx.example.org；可自建实例或选用公共实例）' };
    const denied = evaluateSearxngBaseUrlPolicy_ACU(baseUrl);
    if (denied) return { hits: [], note: `SearXNG 实例地址被拒绝：${denied}` };
    let lease: { response: Response; signal: AbortSignal; cleanup: () => void } | null = null;
    try {
      const body: Record<string, string> = { baseUrl: baseUrl.trim(), query };
      const preferences = options.preferences?.trim();
      if (preferences) body.preferences = preferences;
      const categories = options.categories?.trim();
      if (categories) body.categories = categories;
      lease = await this.fetchDirect_ACU('/api/search/searxng', {
        method: 'POST',
        headers: { ...this.dependencies.hostHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }, signal);
      if (!lease.response.ok) return { hits: [], note: `SearXNG 请求失败（HTTP ${lease.response.status}）：实例地址可能填错、实例离线，或实例拒绝了该查询` };
      return { hits: parseSearxngHtml_ACU(await readBodyWithAbort_ACU(lease.response.text(), lease.signal)), note: '' };
    } catch (error) {
      if (signal?.aborted || (isAbortError_ACU(error) && signal?.aborted)) throw error;
      return { hits: [], note: `SearXNG 请求异常：${error instanceof Error ? error.message : String(error)}` };
    } finally {
      lease?.cleanup();
    }
  }

  async webRead(url: string, settings: Pick<ContinuationWebResearchSettings_ACU, 'blockedDomains' | 'pageCharLimit'>, hostOrigin?: string, signal?: AbortSignal | null): Promise<AgentFetchedPage_ACU> {
    throwIfAborted_ACU(signal);
    const trimmed = String(url ?? '').trim();
    const denied = evaluateWebUrlPolicy_ACU(trimmed, parseBlockedDomains_ACU(settings.blockedDomains), hostOrigin);
    if (denied) return { source: 'web', title: '', url: trimmed, text: '', status: 'blocked', note: denied };
    return { source: 'web', title: '', url: trimmed, text: '', status: 'unavailable', note: 'TT 当前未提供通用网页抓取路由（上游 /api/search/visit 在 TT 不存在），无法抓取任意网页；百科词条请用 encyclopedia_read，站外发现请用 web_search（SearXNG）后定位对应百科词条精读' };
  }
}

export function parseSearxngHtml_ACU(html: string): AgentWebSearchHit_ACU[] {
  const hits: AgentWebSearchHit_ACU[] = [];
  const blocks = html.split(/<article[^>]*class="[^"]*\bresult\b[^"]*"/i).slice(1);
  for (const block of blocks) {
    const anchor = /<h3[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!anchor) continue;
    const url = decodeHtmlEntities_ACU(anchor[1]);
    if (!/^https?:\/\//i.test(url)) continue;
    const content = /<p[^>]*class="[^"]*content[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    hits.push({ title: stripTags_ACU(anchor[2]), url, snippet: stripTags_ACU(content?.[1] ?? '') });
    if (hits.length >= SEARCH_RESULT_LIMIT_ACU) break;
  }
  return hits;
}

export function enabledEncyclopediaSources_ACU(settings: Pick<ContinuationWebResearchSettings_ACU, 'sources'>): AgentEncyclopediaSource_ACU[] {
  const list: AgentEncyclopediaSource_ACU[] = [];
  if (settings.sources.moegirl) list.push('moegirl');
  if (settings.sources.wikipediaZh) list.push('wikipedia_zh');
  if (settings.sources.wikipediaEn) list.push('wikipedia_en');
  if (settings.sources.baidu) list.push('baidu');
  return list;
}

export function evaluateSearxngBaseUrlPolicy_ACU(rawBaseUrl: string): string | null {
  const trimmed = String(rawBaseUrl ?? '').trim();
  let host = '';
  try {
    host = new URL(trimmed).hostname.toLowerCase();
  } catch {
    return '实例地址格式非法（必须是完整的 http(s) 地址）';
  }
  const bareHost = host.replace(/^\[|\]$/g, '');
  if (bareHost === 'localhost' || bareHost === '127.0.0.1' || bareHost === '::1') return null;
  return evaluateWebUrlPolicy_ACU(trimmed, [], undefined);
}
