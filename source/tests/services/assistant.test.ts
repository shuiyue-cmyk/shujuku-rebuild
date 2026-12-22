// @vitest-environment node
/**
 * Unit tests for the assistant services:
 * - AgentWorldbookService: scope inspection, compact metadata index, skill
 *   metadata policies, list/read/search tools and entry selection.
 * - SupportAssistantService: on-demand knowledge-base tool loop, text
 *   `<kb_lookup>` fallback, diagnostics tool, API resolution, abort handling
 *   and stateful multi-turn conversation.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AiCompletionResponse } from '../../src/core/types/ai';
import type { WorldbookEntry } from '../../src/core/types/host';
import { logError, resetLoggerForTests } from '../../src/core/utils/logger';
import { estimateTokens } from '../../src/core/utils/token-estimate';
import { AiGatewayError } from '../../src/data/gateways/ai-gateway';
import {
  AGENT_WORLDBOOK_TOOL_NAMES,
  AgentWorldbookService,
  SUPPORT_KB_TOPICS,
  SUPPORT_KB_TOOL_NAMES,
  SUPPORT_LEGACY_READ_TOOL_NAME,
  SupportAssistantService,
  askSupportAssistant,
  assertSafeHttpEndpoint,
  buildAgentWorldbookTools,
  buildSupportDiagnostics,
  buildSupportKbTools,
  buildSupportSystemPrompt,
  formatAgentWorldbookIndex,
  formatSupportKbCatalog,
  getSupportDetailTopicIds,
  getSupportKbTopic,
  isAvailableAgentEntry,
  isDatabaseGeneratedAgentEntry,
  normalizeSupportAssistantSettings,
  parseKbLookupTag,
  parseKbTopicToolArgs,
  parseWorldbookSkillMetaFromComment,
  sanitizeEndpointForDiagnostics,
  sanitizeSupportHistory,
  scrubDiagnosticText,
  searchSupportKb,
  stripKbLookupTags,
  stripWorldbookSkillMetaBlock,
  skillMetadataKey,
  type AgentWorldbookPort,
  type AiCompletionPort,
  type SupportCompletionRequest,
  type SupportDiagnosticsContext,
  type SupportDiagnosticsPort,
  type SupportPresetTarget,
} from '../../src/services/assistant';

// ─── Shared fixtures ────────────────────────────────────────────────────────

afterEach(() => {
  resetLoggerForTests();
});

function makeEntry(overrides: Partial<WorldbookEntry> & { uid: number; comment: string }): WorldbookEntry {
  return {
    uid: overrides.uid,
    comment: overrides.comment,
    enabled: true,
    type: 'selective',
    position: 'before_character_definition',
    depth: null,
    order: 100,
    keys: [],
    content: '',
    ...overrides,
  };
}

function skillMetaBlock(meta: Record<string, unknown>, kind: 'skill' | 'takeover' = 'skill'): string {
  if (kind === 'takeover') {
    return `<!-- ACU_AGENT_WORLDBOOK_TAKEOVER_META_START\n${JSON.stringify(meta)}\nACU_AGENT_WORLDBOOK_TAKEOVER_META_END -->`;
  }
  return `<!-- ACU_SKILL_META_START\n${JSON.stringify(meta)}\nACU_SKILL_META_END -->`;
}

function makeAliceEntry(): WorldbookEntry {
  const meta = {
    version: 1,
    description: '银骑士团的骑士，负责守护王都。',
    triggerWhen: '当剧情涉及王都守卫或银骑士团时',
    tk: 12,
    updatedAt: 1000,
    updatedBy: 'agent-skillify',
  };
  return makeEntry({
    uid: 1,
    comment: `Alice the Knight\n\n${skillMetaBlock(meta)}`,
    content: 'Alice is a knight of the silver order guarding the capital.',
    keys: ['alice', 'knight'],
  });
}

function makeGuardEntry(): WorldbookEntry {
  const takeover = {
    version: 1,
    kind: 'agent_worldbook_takeover',
    selectionSignature: 'sig',
    createdAt: 1,
    previousEnabled: true,
  };
  return makeEntry({
    uid: 5,
    comment: `Guard Captain\n\n${skillMetaBlock(takeover, 'takeover')}`,
    content: 'The guard captain protects the gate.',
    keys: ['guard'],
  });
}

function makeDragonEntry(): WorldbookEntry {
  return makeEntry({
    uid: 10,
    comment: 'Dragon Lore',
    content: 'Dragons live in the northern mountains and hoard gold.',
    keys: ['dragon'],
  });
}

function createFakeAgentPort(
  books: Record<string, WorldbookEntry[]>,
  binding: { primary: string | null; additional: string[] } = { primary: 'Book A', additional: ['Book B'] },
  list: string[] = Object.keys(books),
): AgentWorldbookPort {
  return {
    listBookNames: vi.fn(async () => list),
    getBookEntries: vi.fn(async (bookName: string) => {
      if (!(bookName in books)) throw new Error(`世界书 "${bookName}" 不存在`);
      return books[bookName];
    }),
    getCharacterBinding: vi.fn(async () => binding),
  };
}

function makeAgentFixtures(): Record<string, WorldbookEntry[]> {
  return {
    'Book A': [
      makeAliceEntry(),
      makeEntry({ uid: 2, comment: 'Constant Rule', type: 'constant', content: 'always injected' }),
      makeEntry({ uid: 3, comment: 'Disabled Entry', enabled: false, content: 'hidden' }),
      makeEntry({ uid: 4, comment: 'TavernDB-ACU-ReadableDataTable', content: 'generated table' }),
      makeGuardEntry(),
      makeEntry({ uid: 6, comment: 'TavernDB-ACU-AgentWorldbookConfig', content: 'state json' }),
    ],
    'Book B': [
      makeDragonEntry(),
      makeEntry({ uid: 11, comment: 'TavernDB-ACU-AgentWorldbookState', content: 'generated' }),
    ],
  };
}

function reply(text: string, extra: Partial<AiCompletionResponse> = {}): AiCompletionResponse {
  return { text, toolCalls: [], ...extra };
}

interface FakeCompletion {
  port: AiCompletionPort;
  calls: SupportCompletionRequest[];
}

function createFakeCompletion(
  handler: (request: SupportCompletionRequest, index: number) => AiCompletionResponse | Promise<AiCompletionResponse>,
): FakeCompletion {
  const calls: SupportCompletionRequest[] = [];
  const port: AiCompletionPort = {
    complete: vi.fn(async (request: SupportCompletionRequest) => {
      const index = calls.length;
      // Snapshot the message list: the service keeps mutating its own array between rounds.
      calls.push({ ...request, messages: [...request.messages] });
      return await handler(request, index);
    }),
  };
  return { port, calls };
}

const ACTIVE_PRESET: SupportPresetTarget = {
  api: {
    url: 'https://api.example.com/v1',
    apiKey: 'preset-secret-key',
    model: 'preset-model',
    customApiFormat: 'openai_compat',
    sendChannel: 'tavern',
    max_tokens: 8192,
    temperature: 0.5,
  },
  presetName: '主预设',
};

function makePresetResolver(overrides: Record<string, SupportPresetTarget | null> = {}) {
  return async (name: string): Promise<SupportPresetTarget | null> => {
    if (Object.prototype.hasOwnProperty.call(overrides, name)) return overrides[name];
    return name === '' || name === '主预设' || name === 'Active' ? ACTIVE_PRESET : null;
  };
}

function makeSettings(overrides: Record<string, unknown> = {}) {
  return normalizeSupportAssistantSettings({
    apiSource: 'preset',
    apiPresetName: '',
    customApiConfig: {
      url: '',
      apiKey: '',
      model: '',
      customApiFormat: 'openai_compat',
      sendChannel: 'tavern',
      maxTokens: 4096,
      temperature: 0.3,
    },
    includeDiagnostics: false,
    ...overrides,
  });
}

function customSettings(overrides: Record<string, unknown> = {}) {
  const { customApiConfig, ...rest } = overrides;
  return makeSettings({
    apiSource: 'custom',
    customApiConfig: {
      url: 'https://api.example.com/v1',
      apiKey: 'sk-test-secret-key',
      model: 'support-model',
      customApiFormat: 'openai_compat',
      sendChannel: 'tavern',
      maxTokens: 2048,
      temperature: 0.3,
      ...((customApiConfig as Record<string, unknown> | undefined) ?? {}),
    },
    ...rest,
  });
}

function lastUserContent(request: SupportCompletionRequest): string {
  const users = request.messages.filter((message) => message.role === 'user');
  return String(users[users.length - 1]?.content ?? '');
}

// ─── AgentWorldbookService ──────────────────────────────────────────────────

describe('AgentWorldbookService inspection and metadata index', () => {
  it('inspects manual scope, filters unavailable entries and parses comment skill metadata', async () => {
    const port = createFakeAgentPort(makeAgentFixtures());
    const service = new AgentWorldbookService({ port });
    const index = await service.inspect({ source: 'manual', manualSelection: [' Book A '] });

    expect(index.books).toEqual(['Book A']);
    expect(index.policy).toBe('comment_block');
    expect(index.skippedBooks).toEqual([]);
    expect(index.entries.map((entry) => entry.uid)).toEqual([1, 5]);
    expect(index.totalEntries).toBe(2);

    const alice = index.entries[0];
    expect(alice.ref).toBe('Book A#1');
    expect(alice.label).toBe('Alice the Knight');
    expect(alice.keys).toEqual(['alice', 'knight']);
    expect(alice.hasSkill).toBe(true);
    expect(alice.description).toBe('银骑士团的骑士，负责守护王都。');
    expect(alice.triggerWhen).toBe('当剧情涉及王都守卫或银骑士团时');
    expect(alice.skillMeta?.updatedBy).toBe('agent-skillify');
    expect(alice.tokens).toBe(estimateTokens('Alice is a knight of the silver order guarding the capital.'));

    const guard = index.entries[1];
    expect(guard.label).toBe('Guard Captain');
    expect(guard.hasSkill).toBe(false);
    expect(index.totalTokens).toBe(index.entries.reduce((sum, entry) => sum + entry.tokens, 0));
    expect(service.getIndex()).toBe(index);
    expect(await service.buildIndex({ source: 'manual', manualSelection: ['Book A'] })).toMatchObject({ totalEntries: 2 });
  });

  it('resolves character scope from primary + additional books and deduplicates names', async () => {
    const port = createFakeAgentPort(
      makeAgentFixtures(),
      { primary: 'Book A', additional: ['Book B', 'Book A'] },
    );
    const service = new AgentWorldbookService({ port });
    const index = await service.inspect({ source: 'character', manualSelection: [] });

    expect(index.books).toEqual(['Book A', 'Book B']);
    expect(index.entries.map((entry) => entry.ref)).toEqual(['Book A#1', 'Book A#5', 'Book B#10']);
    expect(port.getCharacterBinding).toHaveBeenCalledTimes(1);
  });

  it('records missing manual books and unreadable books as skipped without aborting inspection', async () => {
    const fixtures = makeAgentFixtures();
    const port = createFakeAgentPort(fixtures, { primary: null, additional: [] }, ['Book A', 'Book B', 'Broken Book']);
    const original = port.getBookEntries as ReturnType<typeof vi.fn>;
    original.mockImplementation(async (bookName: string) => {
      if (bookName === 'Broken Book') throw new Error('读取超时');
      return fixtures[bookName];
    });
    const service = new AgentWorldbookService({ port });
    const index = await service.inspect({
      source: 'manual',
      manualSelection: ['Book A', 'Missing Book', 'Broken Book'],
    });

    expect(index.books).toEqual(['Book A', 'Broken Book']);
    expect(index.skippedBooks).toEqual([
      { bookName: 'Missing Book', reason: 'not_found' },
      { bookName: 'Broken Book', reason: '读取超时' },
    ]);
    expect(index.entries.map((entry) => entry.uid)).toEqual([1, 5]);
  });

  it('honors the content_block skill metadata policy and strips the block from entry content', async () => {
    const meta = {
      version: 1,
      description: '内容块中的描述',
      triggerWhen: '话题涉及内容块时',
      updatedAt: 2,
      updatedBy: 'manual',
    };
    const content = `Intro text.\n\n${skillMetaBlock(meta)}\n\nRest of content.`;
    const entry = makeEntry({ uid: 20, comment: 'Content Skill Entry', content });
    const port = createFakeAgentPort({ 'Book A': [entry] }, { primary: 'Book A', additional: [] });
    const service = new AgentWorldbookService({ port });

    const commentPolicyIndex = await service.inspect(
      { source: 'character', manualSelection: [] },
      { skillMetadataPolicy: 'comment_block' },
    );
    expect(commentPolicyIndex.entries[0].hasSkill).toBe(false);

    const index = await service.inspect(
      { source: 'character', manualSelection: [] },
      { skillMetadataPolicy: 'content_block' },
    );
    expect(index.policy).toBe('content_block');
    expect(index.entries[0].hasSkill).toBe(true);
    expect(index.entries[0].description).toBe('内容块中的描述');
    expect(index.entries[0].skillMeta?.triggerWhen).toBe('话题涉及内容块时');

    const view = service.readEntry('Book A', 20);
    expect(view?.content).toContain('Intro text.');
    expect(view?.content).toContain('Rest of content.');
    expect(view?.content).not.toContain('ACU_SKILL_META');

    const readResult = await service.executeToolCall(AGENT_WORLDBOOK_TOOL_NAMES.read, { bookName: 'Book A', uid: 20 });
    expect(readResult.ok).toBe(true);
    expect(readResult.text).toContain('Skill 描述：内容块中的描述');
    expect(readResult.text).toContain('Rest of content.');
    expect(readResult.text).not.toContain('ACU_SKILL_META_START');
  });

  it('honors the settings_map skill metadata policy and inspectForControl', async () => {
    const port = createFakeAgentPort(makeAgentFixtures());
    const service = new AgentWorldbookService({ port });
    const map = {
      [skillMetadataKey('Book A', 1)]: {
        version: 1 as const,
        description: '映射表描述',
        triggerWhen: '映射触发',
        updatedAt: 5,
        updatedBy: 'manual' as const,
      },
    };
    const index = await service.inspectForControl(
      {
        worldbookScope: { source: 'character', manualSelection: [] },
        skillMetadataPolicy: 'settings_map',
      },
      { skillMetadataMap: map },
    );

    expect(index.policy).toBe('settings_map');
    const alice = index.entries[0];
    expect(alice.hasSkill).toBe(true);
    expect(alice.description).toBe('映射表描述');
    expect(alice.triggerWhen).toBe('映射触发');

    const listed = await service.executeToolCall(AGENT_WORLDBOOK_TOOL_NAMES.list, { skillOnly: true });
    expect(listed.ok).toBe(true);
    expect(listed.text).toContain('映射表描述');
    expect(listed.text).not.toContain('Guard Captain');
  });

  it('exposes codec helpers and correct tool schemas', () => {
    const meta = parseWorldbookSkillMetaFromComment(makeAliceEntry().comment);
    expect(meta).toMatchObject({ version: 1, description: '银骑士团的骑士，负责守护王都。', updatedBy: 'agent-skillify' });
    expect(parseWorldbookSkillMetaFromComment('plain comment')).toBeNull();
    expect(parseWorldbookSkillMetaFromComment('<!-- ACU_SKILL_META_START\n{bad json}\nACU_SKILL_META_END -->')).toBeNull();
    expect(parseWorldbookSkillMetaFromComment(skillMetaBlock({ version: 2, description: 'x' }))).toBeNull();
    expect(stripWorldbookSkillMetaBlock(makeAliceEntry().comment)).toBe('Alice the Knight');

    expect(isAvailableAgentEntry(makeAliceEntry())).toBe(true);
    expect(isAvailableAgentEntry(makeEntry({ uid: 30, comment: 'x', enabled: false }))).toBe(false);
    expect(isAvailableAgentEntry(makeEntry({ uid: 31, comment: 'x', type: 'constant' }))).toBe(false);
    expect(isDatabaseGeneratedAgentEntry(makeEntry({ uid: 32, comment: 'TavernDB-ACU-OutlineTable' }))).toBe(true);
    expect(isDatabaseGeneratedAgentEntry(makeEntry({ uid: 33, comment: '外部导入-测试' }))).toBe(false);
    expect(isDatabaseGeneratedAgentEntry(makeEntry({ uid: 34, comment: 'TavernDB-ACU-AgentGreenlight-1' }))).toBe(false);

    const tools = buildAgentWorldbookTools(['Book A']);
    expect(tools.map((tool) => tool.function.name)).toEqual([
      'list_worldbook_entries',
      'read_worldbook_entry',
      'search_worldbook_entries',
    ]);
    expect(tools[0].function.description).toContain('Book A');
    expect(tools[1].function.parameters.required).toEqual(['bookName', 'uid']);
    expect(tools[2].function.parameters.required).toEqual(['query']);
  });

  it('formats a compact index without leaking entry content', async () => {
    const port = createFakeAgentPort(makeAgentFixtures());
    const service = new AgentWorldbookService({ port });
    const index = await service.inspect({ source: 'character', manualSelection: [] });
    const text = formatAgentWorldbookIndex(index, { maxEntries: 2 });

    expect(text).toContain('【Agent 世界书条目索引】共 3 条');
    expect(text).toContain('Alice the Knight');
    expect(text).toContain('其余 1 条未显示');
    expect(text).not.toContain('Alice is a knight of the silver order');
  });
});

describe('AgentWorldbookService tool execution and selection', () => {
  it('requires an index before executing tools', async () => {
    const service = new AgentWorldbookService({ port: createFakeAgentPort(makeAgentFixtures()) });
    const result = await service.executeToolCall(AGENT_WORLDBOOK_TOOL_NAMES.list, {});
    expect(result.ok).toBe(false);
    expect(result.text).toContain('inspect()');
  });

  it('lists compact metadata with filters and pagination', async () => {
    const service = new AgentWorldbookService({ port: createFakeAgentPort(makeAgentFixtures()) });
    await service.inspect({ source: 'character', manualSelection: [] });

    const all = await service.executeToolCall(AGENT_WORLDBOOK_TOOL_NAMES.list, {});
    expect(all.ok).toBe(true);
    expect(all.text).toContain('世界书条目共 3 条');
    expect(all.text).toContain('[Book A#1]');
    expect(all.text).toContain('Dragon Lore');
    expect(all.text).not.toContain('Alice is a knight of the silver order');

    const skillOnly = await service.executeToolCall(AGENT_WORLDBOOK_TOOL_NAMES.list, JSON.stringify({ skillOnly: true }));
    expect(skillOnly.ok).toBe(true);
    expect(skillOnly.text).toContain('共 1 条');
    expect(skillOnly.text).toContain('Alice the Knight');
    expect(skillOnly.text).not.toContain('Dragon Lore');

    const paged = await service.executeToolCall(AGENT_WORLDBOOK_TOOL_NAMES.list, { offset: 1, limit: 1 });
    expect(paged.text).toContain('显示第 2～2 条');
    expect(paged.text).toContain('Guard Captain');
    expect(paged.text).not.toContain('Alice the Knight');

    const filtered = await service.executeToolCall(AGENT_WORLDBOOK_TOOL_NAMES.list, { bookName: 'Book B' });
    expect(filtered.text).toContain('Dragon Lore');
    expect(filtered.text).not.toContain('Guard Captain');

    const outOfScope = await service.executeToolCall(AGENT_WORLDBOOK_TOOL_NAMES.list, { bookName: 'Unknown Book' });
    expect(outOfScope.ok).toBe(false);
    expect(outOfScope.text).toContain('不在当前 Agent 世界书范围内');
    expect(outOfScope.text).toContain('Book A、Book B');
  });

  it('searches titles, keywords, skills and content with snippets', async () => {
    const service = new AgentWorldbookService({ port: createFakeAgentPort(makeAgentFixtures()) });
    await service.inspect({ source: 'character', manualSelection: [] });

    const byContent = await service.executeToolCall(AGENT_WORLDBOOK_TOOL_NAMES.search, { query: 'silver order' });
    expect(byContent.ok).toBe(true);
    expect(byContent.text).toContain('Alice the Knight');
    expect(byContent.text).toContain('摘录：');
    expect(byContent.text).not.toContain('Dragon Lore');

    const bySkill = await service.executeToolCall(AGENT_WORLDBOOK_TOOL_NAMES.search, { query: '银骑士团' });
    expect(bySkill.text).toContain('Alice the Knight');

    const byKey = await service.executeToolCall(AGENT_WORLDBOOK_TOOL_NAMES.search, { query: 'dragon', bookName: 'Book B' });
    expect(byKey.text).toContain('Dragon Lore');
    expect(byKey.text).not.toContain('Guard Captain');

    const none = await service.executeToolCall(AGENT_WORLDBOOK_TOOL_NAMES.search, { query: '不存在的词条xyz' });
    expect(none.ok).toBe(true);
    expect(none.text).toContain('未找到与「不存在的词条xyz」匹配的世界书条目');

    const empty = await service.executeToolCall(AGENT_WORLDBOOK_TOOL_NAMES.search, { query: '   ' });
    expect(empty.ok).toBe(false);
    expect(empty.text).toContain('搜索关键词不能为空');
  });

  it('reads a single entry by bookName + uid and rejects invalid or out-of-scope targets', async () => {
    const service = new AgentWorldbookService({ port: createFakeAgentPort(makeAgentFixtures()) });
    await service.inspect({ source: 'character', manualSelection: [] });

    const read = await service.executeToolCall(AGENT_WORLDBOOK_TOOL_NAMES.read, { bookName: 'Book A', uid: '1', reason: 'need knight' });
    expect(read.ok).toBe(true);
    expect(read.text).toContain('世界书：Book A');
    expect(read.text).toContain('UID：1');
    expect(read.text).toContain('标题：Alice the Knight');
    expect(read.text).toContain('Skill 描述：银骑士团的骑士，负责守护王都。');
    expect(read.text).toContain('Alice is a knight of the silver order guarding the capital.');
    expect((read.data as { entry: { content: string } }).entry.content).toContain('Alice is a knight');

    const numericUid = await service.executeToolCall(AGENT_WORLDBOOK_TOOL_NAMES.read, { bookName: 'Book A', uid: 5 });
    expect(numericUid.ok).toBe(true);
    expect(numericUid.text).toContain('Guard Captain');

    const excluded = await service.executeToolCall(AGENT_WORLDBOOK_TOOL_NAMES.read, { bookName: 'Book A', uid: 2 });
    expect(excluded.ok).toBe(false);
    expect(excluded.text).toContain('未在当前 Agent 世界书范围内找到可用条目 Book A#2');

    const outOfScope = await service.executeToolCall(AGENT_WORLDBOOK_TOOL_NAMES.read, { bookName: 'Other', uid: 1 });
    expect(outOfScope.ok).toBe(false);
    expect(outOfScope.text).toContain('不在当前 Agent 世界书范围内');

    const missingUid = await service.executeToolCall(AGENT_WORLDBOOK_TOOL_NAMES.read, { bookName: 'Book A' });
    expect(missingUid.ok).toBe(false);
    expect(missingUid.text).toContain('需要同时提供 bookName 与 uid');

    const badJson = await service.executeToolCall(AGENT_WORLDBOOK_TOOL_NAMES.read, '{not json');
    expect(badJson.ok).toBe(false);
    expect(badJson.text).toContain('合法的 JSON 对象');

    const unknown = await service.executeToolCall('delete_worldbook', {});
    expect(unknown.ok).toBe(false);
    expect(unknown.text).toContain('未知工具「delete_worldbook」');
  });

  it('executes tool call batches via executeToolCalls', async () => {
    const service = new AgentWorldbookService({ port: createFakeAgentPort(makeAgentFixtures()) });
    await service.inspect({ source: 'character', manualSelection: [] });
    const results = await service.executeToolCalls([
      { name: AGENT_WORLDBOOK_TOOL_NAMES.list, arguments: '{"limit":1}' },
      { name: AGENT_WORLDBOOK_TOOL_NAMES.read, arguments: '{"bookName":"Book B","uid":10}' },
    ]);
    expect(results.map((result) => result.ok)).toEqual([true, true]);
    expect(results[1].text).toContain('Dragon Lore');
  });

  it('selects entries with scope validation, deduplication and entry/token budgets', async () => {
    const service = new AgentWorldbookService({ port: createFakeAgentPort(makeAgentFixtures()) });
    await service.inspect({ source: 'character', manualSelection: [] });

    const selection = service.selectEntries([
      { bookName: 'Book A', uid: 1, reason: '场景涉及骑士' },
      { bookName: 'Book A', uid: 1 },
      { bookName: 'Book A', uid: 2 },
      { bookName: 'Other Book', uid: 1 },
      { bookName: 'Book B', uid: 10 },
    ]);
    expect(selection.entries.map((entry) => entry.ref)).toEqual(['Book A#1', 'Book B#10']);
    expect(selection.entries[0].refData).toMatchObject({ bookName: 'Book A', uid: 1, reason: '场景涉及骑士', index: 1 });
    expect(selection.entries[0].refData.tk).toBe(selection.entries[0].tokens);
    expect(selection.entries[0].content).toContain('silver order');
    expect(selection.rejected).toEqual([
      { bookName: 'Book A', uid: 1, reason: 'duplicate' },
      { bookName: 'Book A', uid: 2, reason: 'not_found' },
      { bookName: 'Other Book', uid: 1, reason: 'out_of_scope' },
    ]);
    expect(selection.totalEntries).toBe(2);
    expect(selection.totalTokens).toBe(selection.entries[0].tokens + selection.entries[1].tokens);

    const limited = service.selectEntries(
      [{ bookName: 'Book A', uid: 1 }, { bookName: 'Book B', uid: 10 }],
      { maxEntries: 1 },
    );
    expect(limited.entries).toHaveLength(1);
    expect(limited.rejected).toEqual([{ bookName: 'Book B', uid: 10, reason: 'limit_exceeded' }]);

    const budgeted = service.selectEntries(
      [{ bookName: 'Book A', uid: 1 }],
      { maxTokens: 1 },
    );
    expect(budgeted.entries).toHaveLength(0);
    expect(budgeted.rejected).toEqual([{ bookName: 'Book A', uid: 1, reason: 'budget_exceeded' }]);
  });

  it('aborts inspection when the signal is already aborted', async () => {
    const port = createFakeAgentPort(makeAgentFixtures());
    const service = new AgentWorldbookService({ port });
    const controller = new AbortController();
    controller.abort();
    await expect(
      service.inspect({ source: 'character', manualSelection: [] }, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(port.getBookEntries).not.toHaveBeenCalled();
  });
});

// ─── SupportAssistantService: knowledge base & helpers ─────────────────────

describe('Support assistant knowledge base and helpers', () => {
  it('registers the 14 built-in topics with overview always included', () => {
    expect(SUPPORT_KB_TOPICS).toHaveLength(14);
    const ids = SUPPORT_KB_TOPICS.map((topic) => topic.id);
    expect(ids).toEqual([
      'overview',
      'api',
      'form-fill',
      'table-worldbook',
      'plot',
      'decision-recall',
      'agent',
      'continuation',
      'vector-index',
      'content-replace',
      'token-savings',
      'data-mgmt',
      'advanced-tools',
      'troubleshooting',
    ]);
    expect(getSupportKbTopic('overview')?.alwaysInclude).toBe(true);
    expect(getSupportKbTopic(' API ')).toBe(getSupportKbTopic('api'));
    expect(getSupportKbTopic('missing')).toBeNull();

    const detailIds = getSupportDetailTopicIds();
    expect(detailIds).toHaveLength(13);
    expect(detailIds).not.toContain('overview');

    const catalog = formatSupportKbCatalog();
    expect(catalog).toContain('- `api` | API 预设与模型连接配置');
    expect(catalog).not.toContain('- `overview`');
  });

  it('searches topics by id, keyword and content', () => {
    expect(searchSupportKb('api')[0].topic.id).toBe('api');
    expect(searchSupportKb('token 节省')[0].topic.id).toBe('token-savings');
    expect(searchSupportKb('429 限流').some((hit) => hit.topic.id === 'troubleshooting')).toBe(true);
    expect(searchSupportKb('不存在的关键词xyz')).toEqual([]);
    expect(searchSupportKb('   ')).toEqual([]);
    const limited = searchSupportKb('配置', 2);
    expect(limited.length).toBeLessThanOrEqual(2);
    expect(limited[0].snippet.length).toBeGreaterThan(0);
  });

  it('parses topic tool args and <kb_lookup> tags, and strips lookup tags', () => {
    expect(parseKbTopicToolArgs(JSON.stringify({ topic_ids: ['API', 'api', 'plot', 'agent', 'continuation', 'extra'] })))
      .toEqual(['api', 'plot', 'agent', 'continuation']);
    expect(parseKbTopicToolArgs({ topics: ['troubleshooting'] })).toEqual(['troubleshooting']);
    expect(parseKbTopicToolArgs('api, plot；agent')).toEqual(['api', 'plot', 'agent']);
    expect(parseKbTopicToolArgs('')).toEqual([]);

    expect(parseKbLookupTag('<kb_lookup>["api","troubleshooting"]</kb_lookup>')).toEqual(['api', 'troubleshooting']);
    expect(parseKbLookupTag('<kb_lookup>{"topic_ids":["plot"]}</kb_lookup>')).toEqual(['plot']);
    expect(parseKbLookupTag('<kb_lookup>api, troubleshooting</kb_lookup>')).toEqual(['api', 'troubleshooting']);
    expect(parseKbLookupTag('no tag here')).toEqual([]);

    expect(stripKbLookupTags('结论 <kb_lookup>["api"]</kb_lookup> 完成<KB_LOOKUP>plot</KB_LOOKUP>')).toBe('结论  完成');
  });

  it('builds tool schemas and the system prompt with on-demand overview + catalog', () => {
    const tools = buildSupportKbTools();
    expect(tools.map((tool) => tool.function.name)).toEqual([
      'list_kb_topics',
      'read_kb_topic',
      'search_kb',
      'inspect_runtime_diagnostics',
    ]);
    const readTool = tools.find((tool) => tool.function.name === 'read_kb_topic');
    const enumIds = (readTool?.function.parameters.properties as { topic_ids: { items: { enum: string[] } } }).topic_ids.items.enum;
    expect(enumIds).toEqual(getSupportDetailTopicIds());

    const plainPrompt = buildSupportSystemPrompt({ uiModeLabel: '基础模式' });
    expect(plainPrompt).toContain('UnbirthDB');
    expect(plainPrompt).toContain('JPL Publication 95-9');
    expect(plainPrompt).toContain('【产品概览】');
    expect(plainPrompt).toContain('基础总览、界面模式、外观与仪表盘');
    expect(plainPrompt).toContain('- `api`');
    expect(plainPrompt).toContain('用户当前界面模式：基础模式。');
    expect(plainPrompt).not.toContain('inspect_runtime_diagnostics` 获取');

    const diagnosticsPrompt = buildSupportSystemPrompt({ diagnosticsAuthorized: true });
    expect(diagnosticsPrompt).toContain(`${SUPPORT_KB_TOOL_NAMES.inspectDiagnostics}\` 获取`);
  });

  it('normalizes support settings with clamping and defaults', () => {
    const normalized = normalizeSupportAssistantSettings({
      apiSource: 'bogus',
      apiPresetName: '  P  ',
      customApiConfig: {
        url: ' https://x.example/v1 ',
        apiKey: ' key ',
        model: ' model ',
        customApiFormat: 'bogus',
        sendChannel: 'direct',
        maxTokens: 10,
        temperature: 5,
      },
      includeDiagnostics: 'yes',
    });
    expect(normalized).toEqual({
      apiSource: 'preset',
      apiPresetName: 'P',
      customApiConfig: {
        url: 'https://x.example/v1',
        apiKey: 'key',
        model: 'model',
        customApiFormat: 'openai_compat',
        sendChannel: 'direct',
        maxTokens: 256,
        temperature: 2,
      },
      includeDiagnostics: false,
    });

    const upper = normalizeSupportAssistantSettings({
      apiSource: 'custom',
      customApiConfig: { maxTokens: 999999, temperature: -3, customApiFormat: 'claude_messages' },
      includeDiagnostics: true,
    });
    expect(upper.apiSource).toBe('custom');
    expect(upper.customApiConfig.maxTokens).toBe(65536);
    expect(upper.customApiConfig.temperature).toBe(0);
    expect(upper.customApiConfig.customApiFormat).toBe('claude_messages');
    expect(upper.customApiConfig.sendChannel).toBe('tavern');
    expect(upper.includeDiagnostics).toBe(true);

    expect(normalizeSupportAssistantSettings(null)).toMatchObject({
      apiSource: 'preset',
      apiPresetName: '',
      includeDiagnostics: false,
      customApiConfig: { maxTokens: 4096, temperature: 0.3, customApiFormat: 'openai_compat' },
    });
    expect(normalizeSupportAssistantSettings([])).toMatchObject({ apiSource: 'preset' });
  });

  it('sanitizes history to the last 20 turns with a 4000-char cap', () => {
    const turns = Array.from({ length: 25 }, (_value, index) => ({
      role: (index % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `turn-${index}`,
    }));
    turns.splice(3, 0, { role: 'user', content: '   ' });
    const sanitized = sanitizeSupportHistory(turns as Array<{ role: 'user' | 'assistant'; content: string }>);
    expect(sanitized).toHaveLength(20);
    expect(sanitized[0].content).toBe('turn-5');
    expect(sanitized[19].content).toBe('turn-24');

    const long = sanitizeSupportHistory([{ role: 'user', content: 'a'.repeat(4100) }]);
    expect(long[0].content).toHaveLength(4001);
    expect(long[0].content.endsWith('…')).toBe(true);
    expect(sanitizeSupportHistory(null)).toEqual([]);
  });

  it('validates custom endpoints and sanitizes diagnostics text', () => {
    expect(() => assertSafeHttpEndpoint('https://api.example.com/v1')).not.toThrow();
    expect(() => assertSafeHttpEndpoint('http://localhost:3000/v1')).not.toThrow();
    expect(() => assertSafeHttpEndpoint('/relative/path')).not.toThrow();
    expect(() => assertSafeHttpEndpoint('http://example.com/v1')).toThrow(/localhost/);
    expect(() => assertSafeHttpEndpoint('ftp://example.com')).toThrow(/仅支持 http/);
    expect(() => assertSafeHttpEndpoint('https://10.0.0.5/v1')).toThrow(/私网/);
    expect(() => assertSafeHttpEndpoint('https://192.168.1.1/v1')).toThrow(/私网/);
    expect(() => assertSafeHttpEndpoint('https://127.0.0.1/v1')).not.toThrow();
    expect(() => assertSafeHttpEndpoint('https://[::ffff:10.0.0.1]/v1')).toThrow(/私网/);
    expect(() => assertSafeHttpEndpoint('//evil.example/v1')).toThrow(/协议相对/);

    expect(sanitizeEndpointForDiagnostics('https://user:pass@api.example.com:8443/v1/chat?key=secret'))
      .toBe('https://api.example.com:8443/v1/chat');
    expect(sanitizeEndpointForDiagnostics('')).toBe('未配置');
    expect(sanitizeEndpointForDiagnostics('not a url')).toBe('格式待检查');

    const scrubbed = scrubDiagnosticText('Authorization: Bearer abcdefghijklmnop sk-abcdefgh12345678 ?api_key=xyz');
    expect(scrubbed).not.toContain('abcdefghijklmnop');
    expect(scrubbed).not.toContain('sk-abcdefgh12345678');
    expect(scrubbed).not.toContain('xyz');
    expect(scrubDiagnosticText('x'.repeat(400), 20)).toHaveLength(21);
  });

  it('builds sanitized runtime diagnostics from environment, flags and recent logs', () => {
    logError('[TestTag] request failed with sk-aaaaaaaaaaaaaaaa');
    const snapshot = buildSupportDiagnostics({
      uiModeLabel: '高手模式',
      apiLabel: '独立 API',
      model: 'diag-model',
      endpoint: 'https://user:pass@api.example.com/v1?key=secret',
      protocol: 'claude_messages',
      sendChannel: 'direct',
      streamingEnabled: false,
      nonPrefillSupport: true,
      publicServiceMode: true,
      featureFlags: { autoUpdate: true, nested: { apiKey: 'sk-should-mask-123456' } },
      maxLogs: 5,
    });

    expect(snapshot.text).toContain('UnbirthDB');
    expect(snapshot.text).toContain('高手模式');
    expect(snapshot.text).toContain('https://api.example.com/v1');
    expect(snapshot.text).toContain('diag-model');
    expect(snapshot.text).toContain('claude_messages');
    expect(snapshot.text).toContain('数据库直接发送');
    expect(snapshot.text).toContain('- 非预填充支持：开启');
    expect(snapshot.text).toContain('- 公益站兼容：开启');
    expect(snapshot.text).toContain('autoUpdate');
    expect(snapshot.text).toContain('[ERROR]');
    expect(snapshot.text).toContain('[TestTag]');
    expect(snapshot.text).toContain('request failed');
    expect(snapshot.text).not.toContain('sk-aaaaaaaaaaaaaaaa');
    expect(snapshot.text).not.toContain('sk-should-mask-123456');
    expect(snapshot.text).not.toContain('user:pass');
    expect(snapshot.text).not.toContain('key=secret');
    expect(snapshot.errorCount).toBe(1);

    resetLoggerForTests();
    const empty = buildSupportDiagnostics();
    expect(empty.text).toContain('近期无 Error 或 Warn 记录。');
    expect(empty.errorCount).toBe(0);
  });
});

// ─── SupportAssistantService: API resolution & turns ────────────────────────

describe('SupportAssistantService API resolution', () => {
  it('rejects an unknown named preset instead of falling back to the active preset', async () => {
    const completion = createFakeCompletion(() => reply('never'));
    const service = new SupportAssistantService({ completion: completion.port, presetResolver: makePresetResolver() });
    await expect(
      service.ask({
        question: '怎么配置？',
        history: [],
        settings: makeSettings({ apiPresetName: '并不存在的预设' }),
      }),
    ).rejects.toThrow('所选 API 预设「并不存在的预设」已不存在');
    expect(completion.calls).toHaveLength(0);
  });

  it('rejects presets missing url/model and missing resolver', async () => {
    const completion = createFakeCompletion(() => reply('never'));
    const service = new SupportAssistantService({
      completion: completion.port,
      presetResolver: makePresetResolver({
        Incomplete: { api: { url: '', model: '' }, presetName: 'Incomplete' },
      }),
    });
    await expect(
      service.ask({ question: 'q', history: [], settings: makeSettings({ apiPresetName: 'Incomplete' }) }),
    ).rejects.toThrow('当前 API 预设未填写端点地址或模型名');

    const noResolverService = new SupportAssistantService({ completion: completion.port });
    await expect(
      noResolverService.ask({ question: 'q', history: [], settings: makeSettings() }),
    ).rejects.toThrow('当前 API 预设未填写端点地址或模型名');
    expect(completion.calls).toHaveLength(0);
  });

  it('validates the custom API source endpoint and model', async () => {
    const completion = createFakeCompletion(() => reply('never'));
    const service = new SupportAssistantService({ completion: completion.port });

    await expect(service.ask({
      question: 'q',
      history: [],
      settings: customSettings({ customApiConfig: { url: 'http://remote.example.com/v1' } }),
    })).rejects.toThrow('localhost');

    await expect(service.ask({
      question: 'q',
      history: [],
      settings: customSettings({ customApiConfig: { url: 'https://10.0.0.5/v1' } }),
    })).rejects.toThrow('私网');

    await expect(service.ask({
      question: 'q',
      history: [],
      settings: customSettings({ customApiConfig: { url: '' } }),
    })).rejects.toThrow('端点地址');

    await expect(service.ask({
      question: 'q',
      history: [],
      settings: customSettings({ customApiConfig: { model: '' } }),
    })).rejects.toThrow('模型名');
    expect(completion.calls).toHaveLength(0);
  });

  it('sends a direct answer using the resolved active preset and merged usage', async () => {
    const completion = createFakeCompletion(() => reply('你好，这是直接回答。', {
      usage: { promptTokens: 10, completionTokens: 5 },
    }));
    const service = new SupportAssistantService({
      completion: completion.port,
      presetResolver: makePresetResolver(),
    });
    const progress = vi.fn();
    const response = await service.ask({
      question: '怎么配置 API？',
      history: [
        { role: 'user', content: '上一问' },
        { role: 'assistant', content: '上一答' },
      ],
      settings: makeSettings(),
      uiModeLabel: '基础模式',
      onProgress: progress,
    });

    expect(response.reply).toBe('你好，这是直接回答。');
    expect(response.matchedTopics).toEqual([{ id: 'overview', title: '基础总览、界面模式、外观与仪表盘' }]);
    expect(response.lookupRounds).toBe(0);
    expect(response.usedDiagnostics).toBe(false);
    expect(response.apiLabel).toBe('主预设');
    expect(response.model).toBe('preset-model');
    expect(response.usage).toEqual({ promptTokens: 10, completionTokens: 5 });

    expect(completion.calls).toHaveLength(1);
    const request = completion.calls[0];
    expect(request.stream).toBe(false);
    expect(request.source).toBe('AI 客服');
    expect(request.maxTokens).toBe(8192);
    expect(request.temperature).toBe(0.5);
    expect(request.api).toMatchObject({
      url: 'https://api.example.com/v1',
      apiKey: 'preset-secret-key',
      model: 'preset-model',
      customApiFormat: 'openai_compat',
      sendChannel: 'tavern',
    });
    expect(request.tools?.map((tool) => tool.function.name)).toEqual([
      'list_kb_topics',
      'read_kb_topic',
      'search_kb',
      'inspect_runtime_diagnostics',
    ]);
    expect(request.toolChoice).toBe('auto');
    expect(request.messages[0].role).toBe('system');
    expect(request.messages[0].content).toContain('【产品概览】');
    expect(request.messages[0].content).toContain('用户当前界面模式：基础模式。');
    expect(request.messages[1]).toEqual({ role: 'user', content: '上一问' });
    expect(request.messages[2]).toEqual({ role: 'assistant', content: '上一答' });
    expect(request.messages[3]).toEqual({ role: 'user', content: '怎么配置 API？' });

    expect(progress).toHaveBeenCalledWith(expect.objectContaining({ phase: 'analyzing' }));
  });

  it('uses custom API settings for the completion request', async () => {
    const completion = createFakeCompletion(() => reply('独立接口回答'));
    const service = new SupportAssistantService({ completion: completion.port });
    const response = await service.ask({ question: 'q', history: [], settings: customSettings() });

    expect(response.apiLabel).toBe('独立 API');
    expect(response.model).toBe('support-model');
    const request = completion.calls[0];
    expect(request.presetName).toBe('AI 客服独立 API');
    expect(request.maxTokens).toBe(2048);
    expect(request.temperature).toBe(0.3);
    expect(request.api).toMatchObject({
      url: 'https://api.example.com/v1',
      apiKey: 'sk-test-secret-key',
      model: 'support-model',
      customApiFormat: 'openai_compat',
      sendChannel: 'tavern',
    });
    expect(request.tools).toBeDefined();
  });

  it('passes preset flags (nonPrefill/publicService/json) and active preset name', async () => {
    const completion = createFakeCompletion(() => reply('ok'));
    const service = new SupportAssistantService({
      completion: completion.port,
      presetResolver: makePresetResolver({
        Active: {
          api: { url: 'https://p.example.com/v1', model: 'm', customApiFormat: 'openai_compat', sendChannel: 'direct', max_tokens: 1024 },
          nonPrefillSupport: true,
          publicServiceMode: true,
          jsonFormatOutput: true,
          maxConcurrency: 2,
        },
      }),
    });
    await service.ask({ question: 'q', history: [], settings: makeSettings({ apiPresetName: 'Active' }) });
    const request = completion.calls[0];
    expect(request.presetName).toBe('Active');
    expect(request.nonPrefillSupport).toBe(true);
    expect(request.publicServiceMode).toBe(true);
    expect(request.maxConcurrency).toBe(2);
    expect(request.api.sendChannel).toBe('direct');
    expect(request.maxTokens).toBe(1024);
  });

  it('exposes the one-shot helper and supports stateful multi-turn chat', async () => {
    const completion = createFakeCompletion((request) => reply(`答:${lastUserContent(request)}`, {
      usage: { promptTokens: 3, completionTokens: 2 },
    }));
    const oneShot = await askSupportAssistant(
      { question: '你好', history: [], settings: customSettings() },
      { completion: completion.port },
    );
    expect(oneShot.reply).toBe('答:你好');

    const service = new SupportAssistantService({
      completion: completion.port,
      settings: customSettings(),
    });
    const first = await service.chat('第一问', { uiModeLabel: '高手模式' });
    expect(first.role).toBe('assistant');
    expect(first.content).toBe('答:第一问');
    expect(first.id).toBeTruthy();
    expect(typeof first.createdAt).toBe('number');
    expect(first.apiLabel).toBe('独立 API');
    expect(first.model).toBe('support-model');
    expect(first.usage).toEqual({ promptTokens: 3, completionTokens: 2 });
    expect(service.getMessages().map((message) => message.role)).toEqual(['user', 'assistant']);

    const callsBeforeSecond = completion.calls.length;
    const second = await service.chat('第二问');
    expect(second.content).toBe('答:第二问');
    const secondRequest = completion.calls[callsBeforeSecond];
    expect(secondRequest.messages.slice(1).map((message) => [message.role, message.content])).toEqual([
      ['user', '第一问'],
      ['assistant', '答:第一问'],
      ['user', '第二问'],
    ]);
    expect(service.getHistoryTurns()).toEqual([
      { role: 'user', content: '第一问' },
      { role: 'assistant', content: '答:第一问' },
      { role: 'user', content: '第二问' },
      { role: 'assistant', content: '答:第二问' },
    ]);

    service.clearConversation();
    expect(service.getMessages()).toEqual([]);
    const callsBeforeThird = completion.calls.length;
    await service.chat('第三问');
    expect(completion.calls[callsBeforeThird].messages.slice(1).map((message) => message.content))
      .toEqual(['第三问']);

    await expect(service.chat('   ')).rejects.toThrow('请输入你想咨询的问题。');
  });

  it('leaves conversation state untouched when a chat turn fails or is aborted', async () => {
    let shouldFail = false;
    const controller = new AbortController();
    const completion = createFakeCompletion(async () => {
      if (shouldFail) throw new Error('upstream down');
      return reply('ok');
    });
    const service = new SupportAssistantService({ completion: completion.port, settings: customSettings() });
    await service.chat('正常问题');
    expect(service.getMessages()).toHaveLength(2);

    shouldFail = true;
    await expect(service.chat('失败问题')).rejects.toThrow('upstream down');
    expect(service.getMessages()).toHaveLength(2);

    shouldFail = false;
    controller.abort();
    await expect(service.chat('被中止', { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(service.getMessages()).toHaveLength(2);
  });
});

// ─── SupportAssistantService: tool loop ─────────────────────────────────────

describe('SupportAssistantService on-demand tool loop', () => {
  it('executes native read_kb_topic calls and strips lookup tags from the final answer', async () => {
    const completion = createFakeCompletion((_request, index) => {
      if (index === 0) {
        return reply('', {
          toolCalls: [{ id: 'call-1', name: 'read_kb_topic', arguments: '{"topic_ids":["api"],"reason":"配置问题"}' }],
          reasoningText: 'thinking...',
          usage: { promptTokens: 100, completionTokens: 10 },
        });
      }
      return reply('请到 API 页面配置。', {
        usage: { promptTokens: 200, completionTokens: 20, cachedTokens: 30 },
      });
    });
    const service = new SupportAssistantService({
      completion: completion.port,
      presetResolver: makePresetResolver(),
    });
    const progress = vi.fn();
    const response = await service.ask({
      question: 'API 怎么配？',
      history: [],
      settings: makeSettings(),
      onProgress: progress,
    });

    expect(response.reply).toBe('请到 API 页面配置。');
    expect(response.reply).not.toContain('<kb_lookup>');
    expect(response.matchedTopics).toEqual([
      { id: 'overview', title: '基础总览、界面模式、外观与仪表盘' },
      { id: 'api', title: 'API 预设与模型连接配置' },
    ]);
    expect(response.lookupRounds).toBe(1);
    expect(response.usage).toEqual({ promptTokens: 300, completionTokens: 30, cachedTokens: 30 });
    expect(completion.calls).toHaveLength(2);

    const secondMessages = completion.calls[1].messages;
    const assistantToolMessage = secondMessages[secondMessages.length - 2];
    expect(assistantToolMessage.role).toBe('assistant');
    expect(assistantToolMessage.tool_calls?.[0]).toEqual({
      id: 'call-1',
      type: 'function',
      function: { name: 'read_kb_topic', arguments: '{"topic_ids":["api"],"reason":"配置问题"}' },
    });
    expect(assistantToolMessage.reasoning_content).toBe('thinking...');
    const toolMessage = secondMessages[secondMessages.length - 1];
    expect(toolMessage.role).toBe('tool');
    expect(toolMessage.tool_call_id).toBe('call-1');
    expect(toolMessage.content).toContain('=== 专题：API 预设与模型连接配置（api）===');
    expect(completion.calls[1].tools).toBeDefined();

    expect(progress).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'reading_kb',
      topicTitles: ['API 预设与模型连接配置'],
    }));
  });

  it('accepts the legacy read_support_kb tool name alias', async () => {
    const completion = createFakeCompletion((_request, index) => {
      if (index === 0) {
        return reply('', {
          toolCalls: [{ id: 'legacy-1', name: SUPPORT_LEGACY_READ_TOOL_NAME, arguments: '{"topic_ids":["api"]}' }],
        });
      }
      return reply('完成');
    });
    const service = new SupportAssistantService({ completion: completion.port, presetResolver: makePresetResolver() });
    const response = await service.ask({ question: 'q', history: [], settings: makeSettings() });
    expect(response.reply).toBe('完成');
    expect(response.matchedTopics.map((topic) => topic.id)).toEqual(['overview', 'api']);
    const toolMessage = completion.calls[1].messages[completion.calls[1].messages.length - 1];
    expect(toolMessage.role).toBe('tool');
    expect(toolMessage.content).toContain('=== 专题：API 预设与模型连接配置（api）===');
  });

  it('returns explanatory receipts for invalid, overview and repeated topic ids', async () => {
    const completion = createFakeCompletion((_request, index) => {
      if (index === 0) {
        return reply('', {
          toolCalls: [{
            id: 'c1',
            name: 'read_kb_topic',
            arguments: JSON.stringify({ topic_ids: ['overview', 'bogus', 'api', 'api'] }),
          }],
        });
      }
      if (index === 1) {
        return reply('', {
          toolCalls: [{ id: 'c2', name: 'read_kb_topic', arguments: '{"topic_ids":["api"]}' }],
        });
      }
      return reply('最终回答');
    });
    const service = new SupportAssistantService({ completion: completion.port, presetResolver: makePresetResolver() });
    const progress = vi.fn();
    const response = await service.ask({
      question: 'q',
      history: [],
      settings: makeSettings(),
      onProgress: progress,
    });

    const firstTool = completion.calls[1].messages[completion.calls[1].messages.length - 1];
    expect(firstTool.content).toContain('专题 overview 已包含在系统提示词「产品概览」中');
    expect(firstTool.content).toContain('未找到专题 ID：bogus');
    expect(firstTool.content.match(/=== 专题：API 预设与模型连接配置（api）===/g)).toHaveLength(1);

    const secondTool = completion.calls[2].messages[completion.calls[2].messages.length - 1];
    expect(secondTool.content).toContain('此前已调阅并位于上下文中');
    expect(secondTool.content).not.toContain('=== 专题：');

    expect(response.reply).toBe('最终回答');
    expect(response.matchedTopics.map((topic) => topic.id)).toEqual(['overview', 'api']);
    expect(response.lookupRounds).toBe(2);
    expect(progress).toHaveBeenCalledWith(expect.objectContaining({ phase: 'answering' }));
  });

  it('supports list_kb_topics and search_kb tool calls', async () => {
    const completion = createFakeCompletion((_request, index) => {
      if (index === 0) {
        return reply('', {
          toolCalls: [
            { id: 'l1', name: 'list_kb_topics', arguments: '{}' },
            { id: 's1', name: 'search_kb', arguments: '{"query":"token 节省"}' },
          ],
        });
      }
      return reply('已根据目录回答');
    });
    const service = new SupportAssistantService({ completion: completion.port, presetResolver: makePresetResolver() });
    const response = await service.ask({ question: '怎么省 token？', history: [], settings: makeSettings() });
    expect(response.reply).toBe('已根据目录回答');

    const toolMessages = completion.calls[1].messages.filter((message) => message.role === 'tool');
    expect(toolMessages).toHaveLength(2);
    expect(toolMessages[0].content).toContain('【知识库专题目录】');
    expect(toolMessages[0].content).toContain('- `api`');
    expect(toolMessages[1].content).toContain('`token-savings`');
    expect(toolMessages[1].content).toContain('摘录：');
    expect(response.matchedTopics.map((topic) => topic.id)).toEqual(['overview']);
    expect(response.lookupRounds).toBe(1);
  });

  it('falls back to text receipts when native call ids are duplicated or invalid', async () => {
    const completion = createFakeCompletion((_request, index) => {
      if (index === 0) {
        return reply('', {
          toolCalls: [
            { id: 'dup', name: 'read_kb_topic', arguments: '{"topic_ids":["api"]}' },
            { id: 'dup', name: 'read_kb_topic', arguments: '{"topic_ids":["plot"]}' },
          ],
        });
      }
      return reply('文本回执后的回答');
    });
    const service = new SupportAssistantService({ completion: completion.port, presetResolver: makePresetResolver() });
    const response = await service.ask({ question: 'q', history: [], settings: makeSettings() });
    expect(response.reply).toBe('文本回执后的回答');
    expect(response.matchedTopics.map((topic) => topic.id)).toEqual(['overview', 'api', 'plot']);

    const secondMessages = completion.calls[1].messages;
    expect(secondMessages.some((message) => message.role === 'tool')).toBe(false);
    const lastMessage = secondMessages[secondMessages.length - 1];
    expect(lastMessage.role).toBe('user');
    expect(lastMessage.content).toContain('【知识库调阅结果】');
    expect(lastMessage.content).toContain('=== 专题：API 预设与模型连接配置（api）===');
    expect(lastMessage.content).toContain('=== 专题：剧情推进（plot）===');
    const assistantMessage = secondMessages[secondMessages.length - 2];
    expect(assistantMessage.role).toBe('assistant');
    expect(assistantMessage.content).toContain('read_kb_topic');
  });

  it('uses text receipts for non-openai_compat protocols even with valid call ids', async () => {
    const completion = createFakeCompletion((_request, index) => {
      if (index === 0) {
        return reply('', {
          toolCalls: [{ id: 'claude-1', name: 'read_kb_topic', arguments: '{"topic_ids":["api"]}' }],
        });
      }
      return reply('claude 回答');
    });
    const service = new SupportAssistantService({ completion: completion.port });
    const response = await service.ask({
      question: 'q',
      history: [],
      settings: customSettings({ customApiConfig: { customApiFormat: 'claude_messages' } }),
    });
    expect(response.reply).toBe('claude 回答');
    expect(completion.calls[0].api.customApiFormat).toBe('claude_messages');
    expect(completion.calls[1].messages.some((message) => message.role === 'tool')).toBe(false);
    expect(completion.calls[1].messages[completion.calls[1].messages.length - 1].content)
      .toContain('【知识库调阅结果】');
  });

  it('retries without tools once when a tools-enabled turn fails with HTTP 400', async () => {
    const completion = createFakeCompletion((request, index) => {
      if (index === 0 && request.tools) {
        throw new AiGatewayError({ kind: 'http', httpStatus: 400, message: 'tools not supported' });
      }
      return reply('不用工具也能回答');
    });
    const service = new SupportAssistantService({ completion: completion.port, presetResolver: makePresetResolver() });
    const response = await service.ask({ question: 'q', history: [], settings: makeSettings() });

    expect(response.reply).toBe('不用工具也能回答');
    expect(completion.calls).toHaveLength(2);
    expect(completion.calls[0].tools).toBeDefined();
    expect(completion.calls[1].tools).toBeUndefined();
    expect(completion.calls[1].messages).toEqual(completion.calls[0].messages);
  });

  it('propagates non-400 tool errors without retrying', async () => {
    const completion = createFakeCompletion(() => {
      throw new AiGatewayError({ kind: 'http', httpStatus: 500, message: 'server exploded' });
    });
    const service = new SupportAssistantService({ completion: completion.port, presetResolver: makePresetResolver() });
    await expect(service.ask({ question: 'q', history: [], settings: makeSettings() }))
      .rejects.toThrow('server exploded');
    expect(completion.calls).toHaveLength(1);
  });

  it('supports the <kb_lookup> text fallback protocol', async () => {
    const completion = createFakeCompletion((_request, index) => {
      if (index === 0) return reply('让我查一下 <kb_lookup>["troubleshooting"]</kb_lookup>');
      return reply('已查询故障排查手册。');
    });
    const service = new SupportAssistantService({ completion: completion.port, presetResolver: makePresetResolver() });
    const progress = vi.fn();
    const response = await service.ask({
      question: '报错了怎么办？',
      history: [],
      settings: makeSettings(),
      onProgress: progress,
    });

    expect(response.reply).toBe('已查询故障排查手册。');
    expect(response.matchedTopics.map((topic) => topic.id)).toEqual(['overview', 'troubleshooting']);
    expect(response.lookupRounds).toBe(1);
    expect(completion.calls).toHaveLength(2);

    const secondMessages = completion.calls[1].messages;
    const assistantMessage = secondMessages[secondMessages.length - 2];
    expect(assistantMessage.role).toBe('assistant');
    expect(assistantMessage.content).toContain('<kb_lookup>');
    const userReceipt = secondMessages[secondMessages.length - 1];
    expect(userReceipt.role).toBe('user');
    expect(userReceipt.content).toContain('【知识库调阅结果】');
    expect(userReceipt.content).toContain('=== 专题：全量故障排查手册（troubleshooting）===');
    expect(progress).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'reading_kb',
      topicTitles: ['全量故障排查手册'],
    }));
  });

  it('forces the final round to run without tools and strips leftover tags', async () => {
    const topics = ['api', 'plot', 'agent'];
    const completion = createFakeCompletion((_request, index) => {
      if (index < 3) {
        return reply('', {
          toolCalls: [{ id: `r${index}`, name: 'read_kb_topic', arguments: JSON.stringify({ topic_ids: [topics[index]] }) }],
        });
      }
      return reply('<kb_lookup>["troubleshooting"]</kb_lookup>最终综述');
    });
    const service = new SupportAssistantService({ completion: completion.port, presetResolver: makePresetResolver() });
    const response = await service.ask({ question: '大问题', history: [], settings: makeSettings() });

    expect(response.reply).toBe('最终综述');
    expect(response.lookupRounds).toBe(3);
    expect(response.matchedTopics.map((topic) => topic.id)).toEqual(['overview', 'api', 'plot', 'agent']);
    expect(completion.calls).toHaveLength(4);
    expect(completion.calls[0].tools).toBeDefined();
    expect(completion.calls[1].tools).toBeDefined();
    expect(completion.calls[2].tools).toBeDefined();
    expect(completion.calls[3].tools).toBeUndefined();
    // Penultimate round's last tool receipt nudges the model to answer next.
    const round2Messages = completion.calls[3].messages;
    expect(round2Messages[round2Messages.length - 1].content).toContain('请直接根据以上已调阅的全部资料向用户输出最终回答');
  });

  it('throws when the model returns empty final text', async () => {
    const completion = createFakeCompletion((_request, index) => {
      if (index === 0) {
        return reply('', {
          toolCalls: [{ id: 'c1', name: 'read_kb_topic', arguments: '{"topic_ids":["api"]}' }],
        });
      }
      return reply('   ');
    });
    const service = new SupportAssistantService({ completion: completion.port, presetResolver: makePresetResolver() });
    await expect(service.ask({ question: 'q', history: [], settings: makeSettings() }))
      .rejects.toThrow('AI 客服未返回正文内容');
  });

  it('denies inspect_runtime_diagnostics when diagnostics are not authorized', async () => {
    const collect = vi.fn(() => ({ text: 'should not be used' }));
    const diagnosticsPort: SupportDiagnosticsPort = { collect };
    const completion = createFakeCompletion((_request, index) => {
      if (index === 0) {
        return reply('', {
          toolCalls: [{ id: 'd1', name: 'inspect_runtime_diagnostics', arguments: '{}' }],
        });
      }
      return reply('根据知识库回答');
    });
    const service = new SupportAssistantService({
      completion: completion.port,
      presetResolver: makePresetResolver(),
      diagnostics: diagnosticsPort,
    });
    const response = await service.ask({
      question: '报错了',
      history: [],
      settings: makeSettings({ includeDiagnostics: false }),
    });

    expect(response.usedDiagnostics).toBe(false);
    expect(collect).not.toHaveBeenCalled();
    expect(completion.calls[0].messages[0].content).not.toContain('已授权附带脱敏诊断信息');
    const toolMessage = completion.calls[1].messages[completion.calls[1].messages.length - 1];
    expect(toolMessage.content).toContain('未获得附带脱敏诊断信息的授权');
    expect(toolMessage.content).not.toContain('should not be used');
  });

  it('serves sanitized diagnostics on demand when authorized (request override supported)', async () => {
    const collect = vi.fn(async (_context?: SupportDiagnosticsContext) => ({
      text: '诊断内容 XYZ：近期无 Error。',
      errorCount: 0,
      warnCount: 2,
    }));
    const diagnosticsPort: SupportDiagnosticsPort = { collect };
    const completion = createFakeCompletion((_request, index) => {
      if (index === 0 || index === 1) {
        return reply('', {
          toolCalls: [{ id: `diag-${index}`, name: 'inspect_runtime_diagnostics', arguments: '{}' }],
        });
      }
      return reply('已结合诊断回答');
    });
    const service = new SupportAssistantService({
      completion: completion.port,
      presetResolver: makePresetResolver({ Active: ACTIVE_PRESET }),
      diagnostics: diagnosticsPort,
    });
    const response = await service.ask({
      question: '接口一直报错',
      history: [],
      settings: makeSettings({ includeDiagnostics: false }),
      includeDiagnostics: true,
      uiModeLabel: '高手模式',
    });

    expect(response.usedDiagnostics).toBe(true);
    expect(collect).toHaveBeenCalledTimes(1);
    const context = collect.mock.calls[0][0] as SupportDiagnosticsContext;
    expect(context).toMatchObject({
      uiModeLabel: '高手模式',
      apiLabel: '主预设',
      model: 'preset-model',
      endpoint: 'https://api.example.com/v1',
      protocol: 'openai_compat',
      sendChannel: 'tavern',
      streamingEnabled: false,
      nonPrefillSupport: false,
      publicServiceMode: false,
    });
    expect(context.settings?.customApiConfig.apiKey).toBe('');

    expect(completion.calls[0].messages[0].content).toContain('用户已授权附带脱敏诊断信息');
    const firstTool = completion.calls[1].messages[completion.calls[1].messages.length - 1];
    expect(firstTool.content).toContain('【脱敏诊断信息（不含 API Key 与聊天正文）】');
    expect(firstTool.content).toContain('诊断内容 XYZ：近期无 Error。');
    const secondTool = completion.calls[2].messages[completion.calls[2].messages.length - 1];
    expect(secondTool.content).toContain('诊断内容 XYZ：近期无 Error。');
  });

  it('aborts cleanly before and during a tool loop', async () => {
    const neverCompletion = createFakeCompletion(() => reply('never'));
    const neverService = new SupportAssistantService({ completion: neverCompletion.port, presetResolver: makePresetResolver() });
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(neverService.ask({
      question: 'q',
      history: [],
      settings: makeSettings(),
      signal: preAborted.signal,
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(neverCompletion.calls).toHaveLength(0);

    const midController = new AbortController();
    const midCompletion = createFakeCompletion(() => {
      midController.abort();
      return reply('', {
        toolCalls: [{ id: 'c1', name: 'read_kb_topic', arguments: '{"topic_ids":["api"]}' }],
      });
    });
    const midService = new SupportAssistantService({ completion: midCompletion.port, presetResolver: makePresetResolver() });
    await expect(midService.ask({
      question: 'q',
      history: [],
      settings: makeSettings(),
      signal: midController.signal,
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(midCompletion.calls).toHaveLength(1);
  });

  it('ignores progress callback failures', async () => {
    const completion = createFakeCompletion(() => reply('照常回答'));
    const service = new SupportAssistantService({ completion: completion.port, presetResolver: makePresetResolver() });
    const response = await service.ask({
      question: 'q',
      history: [],
      settings: makeSettings(),
      onProgress: () => {
        throw new Error('progress listener crashed');
      },
    });
    expect(response.reply).toBe('照常回答');
  });
});

// ─── Additional regression coverage ────────────────────────────────────────

describe('Assistant regression fixes', () => {
  it('scrubs URL credentials and non-Bearer authorization headers from diagnostics text', () => {
    const scrubbed = scrubDiagnosticText(
      'Authorization: Token abc123secret proxy https://alice:hunter2@api.example.com/v1?x=1',
    );
    expect(scrubbed).not.toContain('abc123secret');
    expect(scrubbed).not.toContain('alice');
    expect(scrubbed).not.toContain('hunter2');
    expect(scrubbed).toContain('https://***@api.example.com/v1?x=1');
  });

  it('parses JSON string topic args and multiple kb_lookup tags', () => {
    expect(parseKbTopicToolArgs('"api"')).toEqual(['api']);
    expect(parseKbLookupTag('先查 <kb_lookup>["api"]</kb_lookup> 再查 <kb_lookup>["plot", "api"]</kb_lookup>'))
      .toEqual(['api', 'plot']);
  });

  it('returns a sanitized error receipt when the diagnostics collector throws', async () => {
    const diagnosticsPort: SupportDiagnosticsPort = {
      collect: vi.fn(async () => {
        throw new Error('collector failed with sk-abcdefgh12345678');
      }),
    };
    const completion = createFakeCompletion((_request, index) => {
      if (index === 0) {
        return reply('', {
          toolCalls: [{ id: 'd1', name: 'inspect_runtime_diagnostics', arguments: '{}' }],
        });
      }
      return reply('已降级回答');
    });
    const service = new SupportAssistantService({
      completion: completion.port,
      presetResolver: makePresetResolver(),
      diagnostics: diagnosticsPort,
    });
    const response = await service.ask({
      question: '报错了',
      history: [],
      settings: makeSettings({ includeDiagnostics: true }),
    });
    expect(response.reply).toBe('已降级回答');
    expect(response.usedDiagnostics).toBe(false);
    const toolMessage = completion.calls[1].messages[completion.calls[1].messages.length - 1];
    expect(toolMessage.content).toContain('读取脱敏运行诊断失败');
    expect(toolMessage.content).not.toContain('sk-abcdefgh12345678');
  });

  it('treats manual scope selections as missing when the host reports no worldbooks', async () => {
    const port = createFakeAgentPort({}, { primary: null, additional: [] }, []);
    const service = new AgentWorldbookService({ port });
    const index = await service.inspect({ source: 'manual', manualSelection: ['Ghost'] });
    expect(index.books).toEqual([]);
    expect(index.skippedBooks).toEqual([{ bookName: 'Ghost', reason: 'not_found' }]);
    expect(index.totalEntries).toBe(0);
  });

  it('returns isolated skill metadata objects from entry views', async () => {
    const service = new AgentWorldbookService({ port: createFakeAgentPort(makeAgentFixtures()) });
    await service.inspect({ source: 'character', manualSelection: [] });
    const view = service.readEntry('Book A', 1)!;
    view.skillMeta!.description = 'mutated';
    expect(service.readEntry('Book A', 1)?.skillMeta?.description).toBe('银骑士团的骑士，负责守护王都。');
  });

  it('aborts inspection when the signal aborts during a book read', async () => {
    const controller = new AbortController();
    const fixtures = makeAgentFixtures();
    const port = createFakeAgentPort(fixtures);
    (port.getBookEntries as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      controller.abort();
      return fixtures['Book A'];
    });
    const service = new AgentWorldbookService({ port });
    await expect(
      service.inspect({ source: 'character', manualSelection: [] }, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(service.getIndex()).toBeNull();
  });
});
