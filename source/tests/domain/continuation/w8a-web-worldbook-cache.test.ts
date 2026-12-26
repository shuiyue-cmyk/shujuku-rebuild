/**
 * W8A-1 tests: web research client (#17), worldbook snapshot (#18),
 * run cache + prompt drift (#18). All network/host access is mocked;
 * no real fetch, no global state shared between cases.
 */

import { describe, expect, it } from 'vitest';
import type {
  CharacterRecord,
  ChatMessageRecord,
  HostEventListener,
  HostEventSubscribeOptions,
  IHostGateway,
  Logger,
  WorldbookEntryRecord,
} from '../../../src/core/contracts';
import {
  ContinuationWebResearchClient,
  createContinuationWebResearchProvider,
  enabledEncyclopediaSources,
  evaluateSearxngBaseUrlPolicy,
  evaluateWebUrlPolicy,
  extractReadableText,
  parseSearxngHtml,
  type ContinuationEncyclopediaCandidate,
} from '../../../src/domain/continuation/agent/web-research-client';
import {
  captureContinuationWorldbookSnapshot,
  readWorldbookSnapshotEntries,
  readWorldbookSnapshotEntry,
  renderContinuationWorldbookCatalog,
  renderContinuationWorldbookEntries,
  searchWorldbookSnapshot,
  selectTriggeredWorldbookEntries,
} from '../../../src/domain/continuation/agent/worldbook-snapshot';
import {
  ContinuationPromptDriftDetector,
  ContinuationRunCache,
  compareContinuationPromptMessages,
  createInMemoryRunCachePersistence,
  createContinuationPromptDriftDetector,
  formatContinuationPromptDriftReport,
  hashPromptText,
  type ContinuationPromptMessage,
  type ContinuationRunCachePersistence,
} from '../../../src/domain/continuation/agent/run-cache-and-drift';

const silentLogger: Logger = {
  debug(_message: string, ..._args: unknown[]): void { return; },
  info(_message: string, ..._args: unknown[]): void { return; },
  warn(_message: string, ..._args: unknown[]): void { return; },
  error(_message: string, ..._args: unknown[]): void { return; },
};

/* ── fetch mocks ─────────────────────────────────────────────────────────── */

interface RecordedCall {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

function fakeResponse(body: { json?: unknown; text?: string; ok?: boolean; status?: number }): Response {
  const status: number = body.status ?? 200;
  const fake: Record<string, unknown> = {
    ok: body.ok ?? (status >= 200 && status < 300),
    status,
    json: (): Promise<unknown> => Promise.resolve(body.json ?? {}),
    text: (): Promise<string> => Promise.resolve(body.text ?? ''),
  };
  return fake as unknown as Response;
}

function makeFetch(
  handler: (url: string, init?: RequestInit) => Promise<Response>,
): { fetchFn: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchFn: typeof fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url: string = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    return handler(url, init);
  };
  return { fetchFn, calls };
}

function mediawikiHandler(url: string): Promise<Response> {
  const parsed: URL = new URL(url);
  const action: string | null = parsed.searchParams.get('action');
  const host: string = parsed.hostname;
  if (action === 'opensearch') {
    return Promise.resolve(fakeResponse({
      json: ['q', ['初音未来', '巡音流歌'], ['desc', 'desc'], [
        'https://zh.moegirl.org.cn/初音未来',
        'https://zh.moegirl.org.cn/巡音流歌',
      ]],
    }));
  }
  if (parsed.searchParams.get('prop') === 'extracts') {
    const title: string = parsed.searchParams.get('titles') ?? '';
    if (title === '缺失词条') {
      return Promise.resolve(fakeResponse({ json: { query: { pages: { '-1': { title, missing: '' } } } } }));
    }
    const hostLabel: string = host.includes('moegirl') ? '萌娘百科' : host.includes('en.wikipedia') ? 'English Wikipedia' : '中文维基百科';
    return Promise.resolve(fakeResponse({
      json: {
        query: {
          pages: {
            1: { title, extract: `  ${title} 是 ${hostLabel} 词条。\n\n第二段   正文。  ` },
          },
        },
      },
    }));
  }
  // list=search (Wikipedia full-text)
  return Promise.resolve(fakeResponse({
    json: {
      query: {
        search: [
          { title: '初音未来', snippet: '初音<b>未来</b>是虚拟歌手' },
          { title: '巡音流歌', snippet: '巡音流歌 &amp; 搭档' },
        ],
      },
    },
  }));
}

const SEARXNG_HTML: string = [
  '<article class="result result-default"><h3><a href="https://example.org/a?x=1&amp;y=2">标题甲</a></h3><p class="content">摘要甲 &lt;tag&gt;</p></article>',
  '<article class="result"><h3><a href="https://example.org/b">标题乙</a></h3><p class="content">摘要乙</p></article>',
  '<article class="other"><h3><a href="https://example.org/c">不应出现</a></h3></article>',
].join('\n');

function searxngAwareHandler(url: string, init?: RequestInit): Promise<Response> {
  if (url.startsWith('/api/search/searxng')) {
    void init;
    return Promise.resolve(fakeResponse({ text: SEARXNG_HTML }));
  }
  return mediawikiHandler(url);
}

/* ── host mock ───────────────────────────────────────────────────────────── */

function makeEntry(partial: Partial<WorldbookEntryRecord>): WorldbookEntryRecord {
  return {
    uid: partial.uid ?? 1,
    comment: partial.comment ?? '条目',
    content: partial.content ?? '正文',
    keys: partial.keys ?? [],
    secondaryKeys: partial.secondaryKeys ?? [],
    constant: partial.constant ?? false,
    enabled: partial.enabled ?? true,
    selective: partial.selective ?? false,
    order: partial.order ?? 0,
    position: partial.position ?? 0,
    ...(partial.preventRecursion !== undefined ? { preventRecursion: partial.preventRecursion } : {}),
    ...(partial.excludeRecursion !== undefined ? { excludeRecursion: partial.excludeRecursion } : {}),
    ...(partial.raw !== undefined ? { raw: partial.raw } : {}),
  };
}

interface HostMockOptions {
  readonly books?: Readonly<Record<string, readonly WorldbookEntryRecord[]>>;
  readonly failingBooks?: readonly string[];
  readonly available?: boolean;
  readonly primary?: string | null;
  readonly additional?: readonly string[];
}

function makeHost(options: HostMockOptions = {}): { host: IHostGateway; mutations: { count: number } } {
  const books: Readonly<Record<string, readonly WorldbookEntryRecord[]>> = options.books ?? {};
  const mutations: { count: number } = { count: 0 };
  const host: IHostGateway = {
    dispose: (): void => undefined,
    isHostReady: (): boolean => true,
    getChat: (): ChatMessageRecord[] => [],
    getChatLength: (): number => 0,
    getChatId: (): string | null => 'chat-1',
    getCharacterId: (): string | null => 'char-1',
    getUserName: (): string => 'User',
    getPersonaDescription: (): string => '',
    getCurrentCharacter: (): CharacterRecord | null => null,
    getExtensionSettings: (): Record<string, unknown> | null => null,
    saveSettingsDebounced: (): void => undefined,
    saveChat: (): Promise<boolean> => Promise.resolve(true),
    beginCoalescedSaveWindow: (): (() => Promise<void>) => (): Promise<void> => Promise.resolve(),
    onPostChatSave: (_listener: (persisted: boolean) => void): (() => void) => (): void => undefined,
    setChatMessages: (): Promise<boolean> => Promise.resolve(true),
    deleteLastMessage: (): Promise<boolean> => Promise.resolve(true),
    stopGeneration: (): void => undefined,
    getRequestHeaders: (): Record<string, string> => ({ 'x-csrf-token': 'csrf-123' }),
    onHostEvent: (_eventName: string, _listener: HostEventListener, _options?: HostEventSubscribeOptions): (() => void) => (): void => undefined,
    emitHostEvent: (_eventName: string, ..._args: unknown[]): void => undefined,
    isWorldbookAvailable: (): boolean => options.available ?? true,
    listWorldbooks: (): Promise<string[]> => Promise.resolve(Object.keys(books)),
    resolveRawWorldbookName: (targetName: string): Promise<string | null> => Promise.resolve(targetName),
    getCharacterWorldbookBinding: (): Promise<{ primary: string | null; additional: readonly string[] }> => Promise.resolve({
      primary: options.primary === undefined ? 'BookA' : options.primary,
      additional: options.additional ?? ['BookB'],
    }),
    getWorldbookEntries: (bookName: string): Promise<WorldbookEntryRecord[]> => {
      if ((options.failingBooks ?? []).includes(bookName)) return Promise.reject(new Error(`boom ${bookName}`));
      return Promise.resolve([...(books[bookName] ?? [])]);
    },
    setWorldbookEntries: (): Promise<boolean> => {
      mutations.count += 1;
      return Promise.resolve(true);
    },
    createWorldbookEntries: (): Promise<boolean> => {
      mutations.count += 1;
      return Promise.resolve(true);
    },
    deleteWorldbookEntries: (): Promise<boolean> => {
      mutations.count += 1;
      return Promise.resolve(true);
    },
  };
  return { host, mutations };
}

function defaultBooks(): Record<string, readonly WorldbookEntryRecord[]> {
  return {
    BookA: [
      makeEntry({ uid: 1, comment: 'Alice 条目', keys: ['Alice', '爱丽丝'], content: 'Alice 是 time traveler，她与 dragon 同行。', constant: true }),
      makeEntry({ uid: 2, comment: 'Bob 条目', keys: ['Bob'], content: 'Bob 是 blacksmith。', secondaryKeys: ['铁匠'] }),
      makeEntry({ uid: 3, comment: 'Disabled 条目', keys: ['Off'], content: 'disabled body', enabled: false }),
      makeEntry({ uid: 4, comment: 'Empty 条目', keys: ['Empty'], content: '   ' }),
      makeEntry({ uid: 5, comment: '总结条目1', keys: ['Summary'], content: 'summary body' }),
      makeEntry({ uid: 6, comment: '规则说明', keys: ['RuleBook'], content: 'blocked by default body' }),
      makeEntry({ uid: 7, comment: 'TavernDB-ACU-CustomExport-纪要索引', keys: ['Index'], content: 'index body' }),
    ],
    BookB: [
      makeEntry({ uid: 1, comment: 'Magic 条目', keys: ['magic'], content: 'magic spark source body' }),
      makeEntry({ uid: 2, comment: 'Spark 条目', keys: ['spark'], content: 'spark endpoint body' }),
    ],
  };
}

/* ── Web research client ─────────────────────────────────────────────────── */

describe('ContinuationWebResearchClient encyclopedia channels', () => {
  it('searches Moegirl via opensearch with origin=*', async (): Promise<void> => {
    const { fetchFn, calls } = makeFetch(mediawikiHandler);
    const client: ContinuationWebResearchClient = new ContinuationWebResearchClient({ fetchFn, logger: silentLogger });
    const result: { candidates: ContinuationEncyclopediaCandidate[]; note: string } = await client.searchEncyclopedia('moegirl', '初音');
    expect(result.candidates.map((c: ContinuationEncyclopediaCandidate): string => c.title)).toEqual(['初音未来', '巡音流歌']);
    expect(result.candidates[0]?.url).toBe('https://zh.moegirl.org.cn/初音未来');
    const url: URL = new URL(calls[0]!.url);
    expect(url.searchParams.get('action')).toBe('opensearch');
    expect(url.searchParams.get('origin')).toBe('*');
    expect(url.hostname).toBe('zh.moegirl.org.cn');
  });

  it('searches Zh/En Wikipedia via list=search and strips snippet markup', async (): Promise<void> => {
    const { fetchFn, calls } = makeFetch(mediawikiHandler);
    const client: ContinuationWebResearchClient = new ContinuationWebResearchClient({ fetchFn });
    const zh: { candidates: ContinuationEncyclopediaCandidate[]; note: string } = await client.searchEncyclopedia('zhwiki', '初音未来');
    expect(zh.candidates[0]?.snippet).toBe('初音未来是虚拟歌手');
    expect(zh.candidates[0]?.url).toContain('zh.wikipedia.org/wiki/');
    const en: { candidates: ContinuationEncyclopediaCandidate[]; note: string } = await client.searchEncyclopedia('wikipedia_en', 'Hatsune Miku');
    expect(en.candidates).toHaveLength(2);
    expect(calls.map((c: RecordedCall): string => new URL(c.url).hostname)).toEqual([
      'zh.wikipedia.org',
      'en.wikipedia.org',
    ]);
  });

  it('reads an encyclopedia entry as collapsed text and truncates to the limit', async (): Promise<void> => {
    const { fetchFn } = makeFetch(mediawikiHandler);
    const client: ContinuationWebResearchClient = new ContinuationWebResearchClient({ fetchFn });
    const page: Awaited<ReturnType<typeof client.readEncyclopedia>> = await client.readEncyclopedia('zhwiki', '初音未来', 8000);
    expect(page.status).toBe('ok');
    expect(page.text).toContain('初音未来 是 中文维基百科 词条。');
    expect(page.text).toContain('第二段 正文。');
    const truncated: Awaited<ReturnType<typeof client.readEncyclopedia>> = await client.readEncyclopedia('zhwiki', '初音未来', 5);
    expect(truncated.text).toContain('已截断');
  });

  it('reports Baidu as unavailable without issuing any request', async (): Promise<void> => {
    const { fetchFn, calls } = makeFetch(mediawikiHandler);
    const client: ContinuationWebResearchClient = new ContinuationWebResearchClient({ fetchFn });
    const searched: { candidates: ContinuationEncyclopediaCandidate[]; note: string } = await client.searchEncyclopedia('baidu', '初音未来');
    expect(searched.candidates).toEqual([]);
    expect(searched.note).toContain('/api/search/visit');
    const page: Awaited<ReturnType<typeof client.readEncyclopedia>> = await client.readEncyclopedia('baidu', '初音未来', 100);
    expect(page.status).toBe('unavailable');
    expect(calls).toHaveLength(0);
  });

  it('reports a missing encyclopedia page instead of empty text', async (): Promise<void> => {
    const { fetchFn } = makeFetch(mediawikiHandler);
    const client: ContinuationWebResearchClient = new ContinuationWebResearchClient({ fetchFn });
    const page: Awaited<ReturnType<typeof client.readEncyclopedia>> = await client.readEncyclopedia('enwiki', '缺失词条', 100);
    expect(page.status).toBe('unavailable');
    expect(page.note).toContain('没有名为');
  });

  it('returns an unavailable note for HTTP failures instead of throwing', async (): Promise<void> => {
    const { fetchFn } = makeFetch((): Promise<Response> => Promise.resolve(fakeResponse({ ok: false, status: 500 })));
    const client: ContinuationWebResearchClient = new ContinuationWebResearchClient({ fetchFn });
    const result: { candidates: ContinuationEncyclopediaCandidate[]; note: string } = await client.searchEncyclopedia('zhwiki', 'x');
    expect(result.candidates).toEqual([]);
    expect(result.note).toContain('HTTP 500');
  });
});

describe('ContinuationWebResearchClient SearXNG (TT proxy)', () => {
  it('POSTs to /api/search/searxng with CSRF host headers and baseUrl+query body', async (): Promise<void> => {
    const { fetchFn, calls } = makeFetch(searxngAwareHandler);
    const client: ContinuationWebResearchClient = new ContinuationWebResearchClient({
      fetchFn,
      getRequestHeaders: (): Record<string, string> => ({ 'x-csrf-token': 'csrf-123', 'x-other': 'yes' }),
    });
    const result: Awaited<ReturnType<typeof client.webSearch>> = await client.webSearch('初音未来', {
      searchProvider: 'searxng',
      searxngBaseUrl: 'https://searx.example.org',
    });
    expect(result.hits.map((h: { title: string }): string => h.title)).toEqual(['标题甲', '标题乙']);
    expect(result.hits[0]?.url).toBe('https://example.org/a?x=1&y=2');
    expect(result.hits[0]?.snippet).toContain('摘要甲');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('/api/search/searxng');
    expect(calls[0]?.init?.method).toBe('POST');
    const headers: Record<string, string> = calls[0]?.init?.headers as Record<string, string>;
    expect(headers['x-csrf-token']).toBe('csrf-123');
    expect(headers['Content-Type']).toBe('application/json');
    const body: Record<string, string> = JSON.parse(String(calls[0]?.init?.body)) as Record<string, string>;
    expect(body).toEqual({ baseUrl: 'https://searx.example.org', query: '初音未来' });
  });

  it('forwards trimmed preferences/categories only when present', async (): Promise<void> => {
    const { fetchFn, calls } = makeFetch(searxngAwareHandler);
    const client: ContinuationWebResearchClient = new ContinuationWebResearchClient({ fetchFn });
    await client.webSearch('q', {
      searxngBaseUrl: 'https://searx.example.org',
      preferences: '  lang=zh  ',
      categories: ' general ',
    });
    const body: Record<string, string> = JSON.parse(String(calls[0]?.init?.body)) as Record<string, string>;
    expect(body['preferences']).toBe('lang=zh');
    expect(body['categories']).toBe('general');
  });

  it('refuses an unconfigured or private-IP SearXNG base URL without fetching', async (): Promise<void> => {
    const { fetchFn, calls } = makeFetch(searxngAwareHandler);
    const client: ContinuationWebResearchClient = new ContinuationWebResearchClient({ fetchFn });
    const missing: Awaited<ReturnType<typeof client.webSearch>> = await client.webSearch('q', { searxngBaseUrl: '' });
    expect(missing.note).toContain('未配置');
    const denied: Awaited<ReturnType<typeof client.webSearch>> = await client.webSearch('q', { searxngBaseUrl: 'http://192.168.1.5:8888' });
    expect(denied.note).toContain('被拒绝');
    expect(calls).toHaveLength(0);
    expect(evaluateSearxngBaseUrlPolicy('http://localhost:8888')).toBeNull();
    expect(evaluateSearxngBaseUrlPolicy('not a url')).toContain('格式非法');
  });

  it('returns a TT guidance note for non-SearXNG providers', async (): Promise<void> => {
    const { fetchFn, calls } = makeFetch(searxngAwareHandler);
    const client: ContinuationWebResearchClient = new ContinuationWebResearchClient({ fetchFn });
    const result: Awaited<ReturnType<typeof client.webSearch>> = await client.webSearch('q', { searchProvider: 'duckduckgo' });
    expect(result.hits).toEqual([]);
    expect(result.note).toContain('/api/search/searxng');
    expect(calls).toHaveLength(0);
  });

  it('webRead applies URL policy and never fetches arbitrary pages in TT', async (): Promise<void> => {
    const { fetchFn, calls } = makeFetch(searxngAwareHandler);
    const client: ContinuationWebResearchClient = new ContinuationWebResearchClient({ fetchFn });
    const blocked: Awaited<ReturnType<typeof client.webRead>> = await client.webRead('http://10.0.0.5/secret', { blockedDomains: '' });
    expect(blocked.status).toBe('blocked');
    const unavailable: Awaited<ReturnType<typeof client.webRead>> = await client.webRead('https://example.org/page', { blockedDomains: '' });
    expect(unavailable.status).toBe('unavailable');
    expect(unavailable.note).toContain('/api/search/visit');
    expect(calls).toHaveLength(0);
  });
});

describe('web url policy + text helpers', () => {
  it('blocks protocols, ports, IP literals, private hosts, self origin, and listed domains', (): void => {
    expect(evaluateWebUrlPolicy('ftp://example.org/x', [])).toContain('http');
    expect(evaluateWebUrlPolicy('https://example.org:8080/x', [])).toContain('端口');
    expect(evaluateWebUrlPolicy('https://127.0.0.1/x', [])).toContain('IP 地址');
    expect(evaluateWebUrlPolicy('http://2130706433/x', [])).toContain('IP 地址');
    expect(evaluateWebUrlPolicy('https://nas.local/x', [])).toContain('内网');
    expect(evaluateWebUrlPolicy('https://sub.bad.example/x', ['bad.example'])).toContain('黑名单');
    expect(evaluateWebUrlPolicy('https://host.example/x', [], 'https://host.example')).toContain('自身');
    expect(evaluateWebUrlPolicy('https://good.example/x', ['bad.example'], 'https://host.example')).toBeNull();
    expect(evaluateWebUrlPolicy('::not a url', [])).toContain('格式非法');
  });

  it('parses SearXNG html, decodes entities safely, and extracts readable text', (): void => {
    const hits: ReadonlyArray<{ title: string; url: string }> = parseSearxngHtml(SEARXNG_HTML);
    expect(hits.map((h: { title: string }): string => h.title)).toEqual(['标题甲', '标题乙']);
    const extracted: { title: string; text: string } = extractReadableText(
      '<html><head><title>我的页 &amp; 题</title><script>evil()</script></head><body><p>正文 一</p><p>正文 二 &#x110000;尾</p></body></html>',
    );
    expect(extracted.title).toBe('我的页 & 题');
    expect(extracted.text).toContain('正文 一');
    expect(extracted.text).not.toContain('evil');
  });

  it('maps persisted source toggles to encyclopedia sources', (): void => {
    expect(enabledEncyclopediaSources({ sources: { moegirl: true, wikipediaZh: false, wikipediaEn: true, baidu: true } }))
      .toEqual(['moegirl', 'enwiki', 'baidu']);
    expect(enabledEncyclopediaSources({ sources: {} })).toEqual([]);
  });
});

describe('ContinuationWebResearchClient abort + timeout', () => {
  it('throws AbortError for a pre-aborted signal without fetching', async (): Promise<void> => {
    const { fetchFn, calls } = makeFetch(mediawikiHandler);
    const client: ContinuationWebResearchClient = new ContinuationWebResearchClient({ fetchFn });
    const controller: AbortController = new AbortController();
    controller.abort();
    await expect(client.searchEncyclopedia('zhwiki', 'q', controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toHaveLength(0);
  });

  it('times out a hanging request per-request and returns a failure note', async (): Promise<void> => {
    const hanging: typeof fetch = (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => new Promise<Response>(
      (_resolve: (value: Response) => void, reject: (reason: unknown) => void): void => {
        init?.signal?.addEventListener('abort', (): void => {
          const error: Error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      },
    );
    const client: ContinuationWebResearchClient = new ContinuationWebResearchClient({ fetchFn: hanging, timeoutMs: 20 });
    const result: { candidates: ContinuationEncyclopediaCandidate[]; note: string } = await client.searchEncyclopedia('zhwiki', 'q');
    expect(result.candidates).toEqual([]);
    expect(result.note).toContain('请求失败');
  });
});

describe('createContinuationWebResearchProvider (runner contract)', () => {
  it('is assignable to the (query) => Promise<string> webResearchProvider contract', async (): Promise<void> => {
    const { fetchFn } = makeFetch(searxngAwareHandler);
    const provider: (query: string) => Promise<string> = createContinuationWebResearchProvider({
      fetchFn,
      getRequestHeaders: (): Record<string, string> => ({ 'x-csrf-token': 't' }),
      searxngBaseUrl: 'https://searx.example.org',
      sources: ['zhwiki', 'searxng'],
    });
    const text: string = await provider('初音未来');
    expect(text).toContain('中文维基百科：初音未来');
    expect(text).toContain('SearXNG 搜索结果');
    expect(text).toContain('标题甲');
  });

  it('respects the source filter (encyclopedia subset only)', async (): Promise<void> => {
    const { fetchFn, calls } = makeFetch(searxngAwareHandler);
    const provider: (query: string, signal?: AbortSignal) => Promise<string> = createContinuationWebResearchProvider({
      fetchFn,
      sources: ['enwiki'],
      searxngBaseUrl: 'https://searx.example.org',
    });
    const text: string = await provider('Hatsune Miku');
    expect(text).toContain('英文维基百科');
    expect(text).not.toContain('SearXNG');
    expect(calls.every((c: RecordedCall): boolean => !c.url.startsWith('/api/search/searxng'))).toBe(true);
  });

  it('returns empty text for an empty query and honors an aborted signal', async (): Promise<void> => {
    const { fetchFn, calls } = makeFetch(mediawikiHandler);
    const provider: (query: string, signal?: AbortSignal) => Promise<string> = createContinuationWebResearchProvider({ fetchFn });
    await expect(provider('   ')).resolves.toBe('');
    const controller: AbortController = new AbortController();
    controller.abort();
    await expect(provider('q', controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toHaveLength(0);
  });

  it('defaults to all encyclopedia sources plus SearXNG when a base URL is set', async (): Promise<void> => {
    const { fetchFn, calls } = makeFetch(searxngAwareHandler);
    const provider: (query: string) => Promise<string> = createContinuationWebResearchProvider({
      fetchFn,
      searxngBaseUrl: 'https://searx.example.org',
    });
    const text: string = await provider('初音未来');
    expect(text).toContain('萌娘百科');
    expect(text).toContain('中文维基百科');
    expect(text).toContain('英文维基百科');
    expect(text).toContain('SearXNG 搜索结果');
    expect(calls.some((c: RecordedCall): boolean => c.url.startsWith('/api/search/searxng'))).toBe(true);
  });
});

/* ── Worldbook snapshot ──────────────────────────────────────────────────── */

describe('captureContinuationWorldbookSnapshot', () => {
  it('captures enabled+selected entries from character primary+additional books, read-only', async (): Promise<void> => {
    const { host, mutations } = makeHost({ books: defaultBooks(), primary: 'BookA', additional: ['BookB', 'BookA'] });
    const snapshot: Awaited<ReturnType<typeof captureContinuationWorldbookSnapshot>> = await captureContinuationWorldbookSnapshot(host);
    expect(snapshot.available).toBe(true);
    expect(snapshot.bookNames).toEqual(['BookA', 'BookB']);
    expect(snapshot.failedBookNames).toEqual([]);
    expect(snapshot.entries.map((e: { bookName: string; uid: string }): string => `${e.bookName}#${e.uid}`)).toEqual([
      'BookA#1',
      'BookA#2',
      'BookB#1',
      'BookB#2',
    ]);
    const alice: { keys: readonly string[]; constant: boolean; tokens: number } | undefined = snapshot.entries[0];
    expect(alice?.keys).toEqual(['Alice', '爱丽丝']);
    expect(alice?.constant).toBe(true);
    expect(alice?.tokens).toBeGreaterThan(0);
    expect(mutations.count).toBe(0);
  });

  it('excludes disabled, empty, summary, summary-index, and default-blocked entries', async (): Promise<void> => {
    const { host } = makeHost({ books: defaultBooks() });
    const snapshot: Awaited<ReturnType<typeof captureContinuationWorldbookSnapshot>> = await captureContinuationWorldbookSnapshot(host, { bookNames: ['BookA'] });
    const uids: string[] = snapshot.entries.map((e: { uid: string }): string => e.uid);
    expect(uids).toEqual(['1', '2']);
  });

  it('includes a default-blocked entry only when explicitly selected (allowlist semantics)', async (): Promise<void> => {
    const { host } = makeHost({ books: defaultBooks() });
    const snapshot: Awaited<ReturnType<typeof captureContinuationWorldbookSnapshot>> = await captureContinuationWorldbookSnapshot(host, {
      bookNames: ['BookA'],
      enabledEntriesByBook: { BookA: [6] },
    });
    expect(snapshot.entries.map((e: { uid: string }): string => e.uid)).toEqual(['6']);
  });

  it('keeps a partial snapshot readable when one book fails, and reports the failure', async (): Promise<void> => {
    const { host } = makeHost({ books: defaultBooks(), failingBooks: ['BookB'] });
    const snapshot: Awaited<ReturnType<typeof captureContinuationWorldbookSnapshot>> = await captureContinuationWorldbookSnapshot(host);
    expect(snapshot.available).toBe(true);
    expect(snapshot.failedBookNames).toEqual(['BookB']);
    expect(snapshot.entries.map((e: { uid: string }): string => e.uid)).toEqual(['1', '2']);
  });

  it('returns available=false when the host worldbook bridge is unavailable', async (): Promise<void> => {
    const { host } = makeHost({ books: defaultBooks(), available: false });
    const snapshot: Awaited<ReturnType<typeof captureContinuationWorldbookSnapshot>> = await captureContinuationWorldbookSnapshot(host);
    expect(snapshot.available).toBe(false);
    expect(snapshot.entries).toEqual([]);
  });

  it('does not mutate host entries when snapshot data is later modified by callers', async (): Promise<void> => {
    const books: Record<string, readonly WorldbookEntryRecord[]> = defaultBooks();
    const { host } = makeHost({ books });
    const snapshot: Awaited<ReturnType<typeof captureContinuationWorldbookSnapshot>> = await captureContinuationWorldbookSnapshot(host, { bookNames: ['BookA'] });
    const original: WorldbookEntryRecord | undefined = books['BookA']?.[0];
    expect(original?.keys).toEqual(['Alice', '爱丽丝']);
    expect(snapshot.entries[0]?.content).toBe(original?.content);
    expect(Object.isFrozen(snapshot.entries[0])).toBe(true);
    expect(Object.isFrozen(snapshot.entries[0]?.keys)).toBe(true);
  });
});

describe('search/read/render over a worldbook snapshot', () => {
  async function capturedSnapshot(): Promise<Awaited<ReturnType<typeof captureContinuationWorldbookSnapshot>>> {
    const { host } = makeHost({ books: defaultBooks() });
    return captureContinuationWorldbookSnapshot(host);
  }

  it('searches case-insensitively across title/keys/content with ranked hits + snippets', async (): Promise<void> => {
    const snapshot: Awaited<ReturnType<typeof captureContinuationWorldbookSnapshot>> = await capturedSnapshot();
    const alice: ReturnType<typeof searchWorldbookSnapshot> = searchWorldbookSnapshot(snapshot, 'alice');
    expect(alice[0]?.uid).toBe('1');
    expect(alice[0]?.matchedIn).toBe('title');
    const dragon: ReturnType<typeof searchWorldbookSnapshot> = searchWorldbookSnapshot(snapshot, 'dragon');
    expect(dragon).toHaveLength(1);
    expect(dragon[0]?.matchedIn).toBe('content');
    expect(dragon[0]?.snippet).toContain('dragon');
    const iron: ReturnType<typeof searchWorldbookSnapshot> = searchWorldbookSnapshot(snapshot, '铁匠');
    expect(iron[0]?.uid).toBe('2');
    expect(iron[0]?.matchedIn).toBe('keys');
    expect(searchWorldbookSnapshot(snapshot, '   ')).toEqual([]);
    expect(searchWorldbookSnapshot(snapshot, 'alice', { limit: 1 })).toHaveLength(1);
    expect(searchWorldbookSnapshot(snapshot, 'ALICE', { caseSensitive: true })).toEqual([]);
  });

  it('reads single and multiple entries by book+uid; disabled/missing read as absent', async (): Promise<void> => {
    const snapshot: Awaited<ReturnType<typeof captureContinuationWorldbookSnapshot>> = await capturedSnapshot();
    expect(readWorldbookSnapshotEntry(snapshot, 'BookA', 1)?.title).toContain('Alice');
    expect(readWorldbookSnapshotEntry(snapshot, 'BookA', '2')?.title).toContain('Bob');
    expect(readWorldbookSnapshotEntry(snapshot, 'BookA', '3')).toBeNull();
    expect(readWorldbookSnapshotEntry(snapshot, 'Nope', '1')).toBeNull();
    expect(readWorldbookSnapshotEntries(snapshot, 'BookB', ['2', '1']).map((e: { uid: string }): string => e.uid)).toEqual(['1', '2']);
    const rendered: string = renderContinuationWorldbookEntries(snapshot, 'BookA', ['1', '99']);
    expect(rendered).toContain('Alice 是 time traveler');
    expect(rendered).toContain('99');
    const catalog: string = renderContinuationWorldbookCatalog(snapshot);
    expect(catalog).toContain('$WORLDBOOK:BookA:1');
    expect(catalog).toContain('已启用的世界书条目（共 4 条');
  });

  it('cascades keyword triggers through recursion-allowed bodies (max rounds)', async (): Promise<void> => {
    const snapshot: Awaited<ReturnType<typeof captureContinuationWorldbookSnapshot>> = await capturedSnapshot();
    const hits: ReturnType<typeof selectTriggeredWorldbookEntries> = selectTriggeredWorldbookEntries(snapshot.entries, 'we study magic today');
    const ids: string[] = hits.map((e: { bookName: string; uid: string }): string => `${e.bookName}#${e.uid}`);
    expect(ids).toContain('BookA#1'); // constant
    expect(ids).toContain('BookB#1'); // 'magic' in scan text
    expect(ids).toContain('BookB#2'); // 'spark' reached via BookB#1 body (cascade)
  });
});

/* ── Run cache ───────────────────────────────────────────────────────────── */

describe('ContinuationRunCache', () => {
  const clock: { now: () => number } = { now: (): number => 1000 };

  it('saves/loads per (chatId, sessionId), derives nextIteration, and isolates sessions', async (): Promise<void> => {
    const cache: ContinuationRunCache = new ContinuationRunCache({ clock });
    const saved: Awaited<ReturnType<typeof cache.save>> = await cache.save({
      chatId: 'chat-1',
      sessionId: 'sess-1',
      taskId: 'task-1',
      cursorKey: 'stage1#r1#t3',
      lastCompletedIteration: 3,
      checkpoint: { stageIndex: 1, turn: 3 },
      ledger: { delegationsUsed: 2, perAgent: { researcher: 2 }, outcomes: [{ agentId: 'researcher', status: 'ok' }] },
    });
    expect(saved.nextIteration).toBe(4);
    expect(saved.lastCompletedIteration).toBe(3);
    expect(saved.savedAt).toBe(1000);
    const loaded: ReturnType<typeof cache.load> = cache.load('chat-1', 'sess-1', { taskId: 'task-1', cursorKey: 'stage1#r1#t3' });
    expect(loaded?.nextIteration).toBe(4);
    expect(cache.load('chat-1', 'sess-2')).toBeNull();
    expect(cache.load('chat-2', 'sess-1')).toBeNull();
    await expect(cache.save({ chatId: ' ', sessionId: 's', cursorKey: 'c' })).rejects.toThrow(/chatId/);
  });

  it('evicts on task/cursor mismatch, and the eviction is permanent', async (): Promise<void> => {
    const cache: ContinuationRunCache = new ContinuationRunCache({ clock });
    await cache.save({ chatId: 'c', sessionId: 's', taskId: 't1', cursorKey: 'cur-1', lastCompletedIteration: 1 });
    expect(cache.load('c', 's', { cursorKey: 'cur-2' })).toBeNull();
    expect(cache.load('c', 's', { cursorKey: 'cur-1', taskId: 't1' })).toBeNull();
    expect(cache.has('c', 's')).toBe(false);
  });

  it('deep-clones on save and load (caller mutation cannot poison the cache)', async (): Promise<void> => {
    const cache: ContinuationRunCache = new ContinuationRunCache({ clock });
    const outcomes: Array<Record<string, unknown>> = [{ agentId: 'a', status: 'ok' }];
    const checkpoint: Record<string, unknown> = { nested: { n: 1 } };
    await cache.save({
      chatId: 'c',
      sessionId: 's',
      cursorKey: 'cur',
      lastCompletedIteration: 2,
      checkpoint,
      ledger: { delegationsUsed: 1, perAgent: { a: 1 }, outcomes: outcomes as Array<{ agentId: string; status: string }> },
    });
    (outcomes[0] as Record<string, unknown>)['status'] = 'MUTATED';
    ((checkpoint['nested'] as Record<string, unknown>)['n']) = 99;
    const first: ReturnType<typeof cache.load> = cache.load('c', 's');
    expect(first?.ledger.outcomes[0]?.status).toBe('ok');
    expect((first?.checkpoint as { nested: { n: number } }).nested.n).toBe(1);
    (first?.ledger.outcomes[0] as Record<string, unknown>)['status'] = 'MUTATED-2';
    expect(cache.load('c', 's')?.ledger.outcomes[0]?.status).toBe('ok');
  });

  it('clears one run and all runs; invalid final-review status sanitizes to not_started', async (): Promise<void> => {
    const cache: ContinuationRunCache = new ContinuationRunCache({ clock });
    await cache.save({
      chatId: 'c',
      sessionId: 's1',
      cursorKey: 'cur',
      lastCompletedIteration: 0,
      finalReview: { status: 'bogus' as never, feedback: 'kept' },
    });
    await cache.save({ chatId: 'c', sessionId: 's2', cursorKey: 'cur', lastCompletedIteration: 0 });
    expect(cache.load('c', 's1')?.finalReview.status).toBe('not_started');
    expect(cache.load('c', 's1')?.finalReview.feedback).toBe('kept');
    await cache.clear('c', 's1');
    expect(cache.load('c', 's1')).toBeNull();
    expect(cache.load('c', 's2')).not.toBeNull();
    await cache.clearAll();
    expect(cache.load('c', 's2')).toBeNull();
    expect(cache.size).toBe(0);
  });

  it('restores from an injected persistence adapter after a simulated reload', async (): Promise<void> => {
    const persistence: ContinuationRunCachePersistence = createInMemoryRunCachePersistence();
    const first: ContinuationRunCache = new ContinuationRunCache({ clock, persistence });
    await first.save({
      chatId: 'chat-9',
      sessionId: 'sess-9',
      taskId: 't',
      cursorKey: 'cur-9',
      lastCompletedIteration: 5,
      checkpoint: { resumed: true },
      ledger: { delegationsUsed: 3, perAgent: { writer: 3 }, outcomes: [] },
    });
    const reloaded: ContinuationRunCache = new ContinuationRunCache({ clock, persistence });
    expect(reloaded.load('chat-9', 'sess-9')).toBeNull(); // memory is cold
    const restored: Awaited<ReturnType<typeof reloaded.restore>> = await reloaded.restore('chat-9', 'sess-9', { cursorKey: 'cur-9' });
    expect(restored?.nextIteration).toBe(6);
    expect(restored?.checkpoint).toEqual({ resumed: true });
    expect(reloaded.load('chat-9', 'sess-9')?.nextIteration).toBe(6); // hydrated
    await reloaded.clear('chat-9', 'sess-9');
    const third: ContinuationRunCache = new ContinuationRunCache({ clock, persistence });
    await expect(third.restore('chat-9', 'sess-9')).resolves.toBeNull();
  });

  it('rejects malformed/mismatched persisted payloads and evicts them', async (): Promise<void> => {
    const persistence: ContinuationRunCachePersistence = createInMemoryRunCachePersistence();
    await persistence.save('c', 's', '{not json');
    const cache: ContinuationRunCache = new ContinuationRunCache({ clock, persistence });
    await expect(cache.restore('c', 's')).resolves.toBeNull();
    await expect(persistence.load('c', 's')).resolves.toBeNull();
  });

  it('bounds retained runs (oldest evicted)', async (): Promise<void> => {
    const cache: ContinuationRunCache = new ContinuationRunCache({ clock, maxEntries: 2 });
    await cache.save({ chatId: 'c', sessionId: 's1', cursorKey: 'k', lastCompletedIteration: 0 });
    await cache.save({ chatId: 'c', sessionId: 's2', cursorKey: 'k', lastCompletedIteration: 0 });
    await cache.save({ chatId: 'c', sessionId: 's3', cursorKey: 'k', lastCompletedIteration: 0 });
    expect(cache.size).toBe(2);
    expect(cache.load('c', 's1')).toBeNull();
    expect(cache.load('c', 's3')).not.toBeNull();
  });
});

/* ── Prompt drift ────────────────────────────────────────────────────────── */

const SYS: ContinuationPromptMessage = { role: 'system', content: 'You are the continuation writer. '.repeat(4), cachePrefix: true };
const HIST: ContinuationPromptMessage = { role: 'user', content: 'history block '.repeat(4), cachePrefix: true };

describe('compareContinuationPromptMessages', () => {
  it('establishes a baseline with hashes on first observation', (): void => {
    const report: ReturnType<typeof compareContinuationPromptMessages> = compareContinuationPromptMessages(null, [SYS, HIST]);
    expect(report.baseline).toBe(true);
    expect(report.systemRoleCount).toBe(1);
    expect(report.systemHash).toBe(hashPromptText(SYS.content));
    expect(report.headDrift).toBe(false);
    expect(report.zeroCacheHitAnomaly).toBe(false);
    expect(formatContinuationPromptDriftReport(report)).toContain('基线建立');
  });

  it('reports identical retries and healthy tail appends', (): void => {
    const base: ContinuationPromptMessage[] = [SYS, HIST, { role: 'user', content: 'turn 1' }];
    const identical: ReturnType<typeof compareContinuationPromptMessages> = compareContinuationPromptMessages(base, [...base]);
    expect(identical.identical).toBe(true);
    const appended: ReturnType<typeof compareContinuationPromptMessages> = compareContinuationPromptMessages(base, [
      ...base,
      { role: 'assistant', content: 'draft' },
      { role: 'user', content: 'turn 2' },
    ]);
    expect(appended.appendedMessages).toBe(2);
    expect(appended.sharedMessages).toBe(3);
    expect(appended.headDrift).toBe(false);
    expect(formatContinuationPromptDriftReport(appended)).toContain('前缀完整保留');
  });

  it('locates tail divergence by message index and char offset without head-drift flag', (): void => {
    const previous: ContinuationPromptMessage[] = [SYS, HIST, { role: 'user', content: 'alpha runtime data' }];
    const current: ContinuationPromptMessage[] = [SYS, HIST, { role: 'user', content: 'alpha changed data' }];
    const report: ReturnType<typeof compareContinuationPromptMessages> = compareContinuationPromptMessages(previous, current);
    expect(report.divergedMessageIndex).toBe(2);
    expect(report.divergedCharOffset).toBe(6);
    expect(report.headDrift).toBe(false);
    expect(report.sharedChars).toBeGreaterThan(SYS.content.length);
  });

  it('flags head drift + system drift when the system block changes', (): void => {
    const previous: ContinuationPromptMessage[] = [SYS, HIST, { role: 'user', content: 'turn' }];
    const changedSys: ContinuationPromptMessage = { role: 'system', content: `X${SYS.content.slice(1)}`, cachePrefix: true };
    const current: ContinuationPromptMessage[] = [changedSys, HIST, { role: 'user', content: 'turn' }];
    const report: ReturnType<typeof compareContinuationPromptMessages> = compareContinuationPromptMessages(previous, current);
    expect(report.divergedMessageIndex).toBe(0);
    expect(report.divergedCharOffset).toBe(0);
    expect(report.headDrift).toBe(true);
    expect(report.systemDrift).toBe(true);
    expect(report.diagnostics.join(' ')).toContain('head drift');
    expect(formatContinuationPromptDriftReport(report)).toContain('头部漂移');
  });

  it('flags zero-cache-hit anomalies only over a long shared prefix (and never on identical retries)', (): void => {
    const longSys: ContinuationPromptMessage = { role: 'system', content: 'stable skeleton '.repeat(30), cachePrefix: true };
    const previous: ContinuationPromptMessage[] = [longSys, { role: 'user', content: 'turn 1 runtime' }];
    const current: ContinuationPromptMessage[] = [...previous, { role: 'user', content: 'turn 2 runtime' }];
    const anomaly: ReturnType<typeof compareContinuationPromptMessages> = compareContinuationPromptMessages(previous, current, { cacheHitChars: 0 });
    expect(anomaly.zeroCacheHitAnomaly).toBe(true);
    expect(anomaly.diagnostics.join(' ')).toContain('zero cache hit');
    const healthy: ReturnType<typeof compareContinuationPromptMessages> = compareContinuationPromptMessages(previous, current, { cacheHitChars: 400 });
    expect(healthy.zeroCacheHitAnomaly).toBe(false);
    const retry: ReturnType<typeof compareContinuationPromptMessages> = compareContinuationPromptMessages(previous, [...previous], { cacheHitChars: 0 });
    expect(retry.zeroCacheHitAnomaly).toBe(false);
  });

  it('hash helpers are deterministic and prefix-sensitive', (): void => {
    expect(hashPromptText('abc')).toBe(hashPromptText('abc'));
    expect(hashPromptText('abc')).not.toBe(hashPromptText('abd'));
    const a: ContinuationPromptMessage[] = [{ role: 'system', content: 'S1', cachePrefix: true }, HIST];
    const b: ContinuationPromptMessage[] = [{ role: 'system', content: 'S2', cachePrefix: true }, HIST];
    const detectorA: ContinuationPromptDriftDetector = createContinuationPromptDriftDetector();
    const detectorB: ContinuationPromptDriftDetector = createContinuationPromptDriftDetector();
    expect(detectorA.observe('s', a).prefixHash).not.toBe(detectorB.observe('s', b).prefixHash);
  });
});

describe('ContinuationPromptDriftDetector', () => {
  it('tracks scopes independently and resets per-scope or fully', (): void => {
    const detector: ContinuationPromptDriftDetector = new ContinuationPromptDriftDetector();
    const first: ReturnType<typeof detector.track> = detector.track('main', [SYS]);
    expect(first).toContain('基线建立');
    const second: ReturnType<typeof detector.track> = detector.track('main', [SYS, { role: 'user', content: 'turn' }]);
    expect(second).toContain('前缀完整保留');
    const otherBaseline: ReturnType<typeof detector.track> = detector.track('reviewer', [SYS]);
    expect(otherBaseline).toContain('基线建立');
    detector.reset('main');
    expect(detector.track('main', [SYS])).toContain('基线建立');
    detector.reset();
    expect(detector.track('reviewer', [SYS])).toContain('基线建立');
  });

  it('warns through the injected logger on head drift', (): void => {
    const warnings: string[] = [];
    const logger: Logger = {
      debug(_m: string, ..._a: unknown[]): void { return; },
      info(_m: string, ..._a: unknown[]): void { return; },
      warn(message: string, ..._a: unknown[]): void { warnings.push(message); },
      error(_m: string, ..._a: unknown[]): void { return; },
    };
    const detector: ContinuationPromptDriftDetector = new ContinuationPromptDriftDetector({ logger });
    detector.observe('main', [SYS, HIST]);
    detector.observe('main', [{ role: 'system', content: 'completely different skeleton', cachePrefix: true }, HIST]);
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings.join(' ')).toContain('ContinuationPromptDrift[main]');
  });
});
