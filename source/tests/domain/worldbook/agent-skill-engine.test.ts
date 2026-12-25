import { describe, expect, it } from 'vitest';
import type { AgentDecisionRequest } from '../../../src/domain/m4-contracts';
import {
  AGENT_PENDING_GREENLIGHTS_SECTION_KEY,
  AGENT_TAKEOVER_META_END,
  AGENT_TAKEOVER_META_START,
  AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY,
  AGENT_WORLDBOOK_SKILL_METAS_SECTION_KEY,
  AgentWorldbookEngine,
  computeCommentHash,
  embedSkillMeta,
  embedTakeoverMeta,
  parseSkillMeta,
  parseTakeoverMeta,
  stripSkillMeta,
} from '../../../src/domain/worldbook';
import { createMockAiGateway, createMockHost, createMockSettings, makeEntry } from './test-helpers';

describe('worldbook/agent-skill-engine', () => {
  it('performs takeover and exact restore round-trip on skillified non-constant entries while skipping unskillified native, blue-light, DB, and disabled entries and syncing snapshot', async () => {
    const fixedNow = 1700001234000;
    const skillifiedComment = embedSkillMeta('王国历史', {
      version: 1,
      skillName: '王国历史',
      summary: '建国历史设定',
      triggers: ['王国', '历史'],
      updatedAt: fixedNow - 1000,
      updatedBy: 'ai',
    });
    const skillifiedKeywordlessComment = embedSkillMeta('无关键词但已Skill化', {
      version: 1,
      skillName: '无关键词技能',
      summary: '没有传统关键词但已Skill化',
      triggers: ['无关键词'],
      updatedAt: fixedNow - 1000,
      updatedBy: 'manual',
    });
    const { host, state } = createMockHost({
      books: {
        LoreBook: [
          makeEntry({
            uid: 1,
            comment: skillifiedComment,
            content: '建国三百年',
            enabled: true,
            constant: false,
            keys: ['王国', '历史'],
          }),
          makeEntry({
            uid: 2,
            comment: '已禁用条目',
            enabled: false,
            constant: false,
            keys: ['禁用'],
          }),
          makeEntry({
            uid: 3,
            comment: 'TavernDB-ACU-角色表',
            enabled: true,
            constant: true,
            keys: [],
          }),
          makeEntry({
            uid: 4,
            comment: embedSkillMeta('蓝灯常驻规则', {
              version: 1,
              skillName: '蓝灯规则',
              summary: '常驻条目不应被接管',
              triggers: ['常驻'],
              updatedAt: fixedNow - 1000,
              updatedBy: 'manual',
            }),
            enabled: true,
            constant: true,
            keys: ['常驻'],
          }),
          makeEntry({
            uid: 5,
            comment: '未Skill化原生绿灯',
            enabled: true,
            constant: false,
            keys: ['原生'],
          }),
          makeEntry({
            uid: 6,
            comment: skillifiedKeywordlessComment,
            content: '无关键词绿灯正文',
            enabled: true,
            constant: false,
            keys: [],
          }),
        ],
      },
    });
    const settings = createMockSettings();

    const engine = new AgentWorldbookEngine({
      host,
      settings,
      clock: { now: () => fixedNow },
    });

    const takeover = await engine.takeoverWorldbooks(['LoreBook']);
    expect(takeover.ok).toBe(true);
    expect(takeover.updated).toBe(2);
    expect(takeover.skipped).toBe(4);

    const afterTakeover = state.books.get('LoreBook')!;
    const takenEntry = afterTakeover.find(e => e.uid === 1)!;
    const takenKeywordless = afterTakeover.find(e => e.uid === 6)!;
    expect(takenEntry.enabled).toBe(false);
    expect(takenKeywordless.enabled).toBe(false);
    // Sidecar takeover: NO takeover/skill markers in the visible entry title.
    expect(takenEntry.comment).toBe('王国历史');
    expect(takenEntry.comment).not.toContain('ACU_SKILL_META_START');
    expect(takenEntry.comment).not.toContain('ACU_AGENT_WORLDBOOK_TAKEOVER_META_START');
    expect(parseTakeoverMeta(takenEntry.comment).meta).toBeNull();
    expect(parseSkillMeta(takenEntry.comment)).toBeNull();
    // Legacy Skill meta was migrated to sidecar storage before stripping.
    expect(engine.getStoredSkillMeta('LoreBook', 1)?.skillName).toBe('王国历史');
    expect(engine.getStoredSkillMeta(' LoreBook ', '6')?.summary).toBe('没有传统关键词但已Skill化');
    expect(engine.resolveEntrySkillMeta('LoreBook', takenEntry)?.triggers).toEqual(['王国', '历史']);
    expect(settings.getActiveProfile().sections[AGENT_WORLDBOOK_SKILL_METAS_SECTION_KEY]).toMatchObject({
      LoreBook: {
        '1': { skillName: '王国历史', summary: '建国历史设定' },
        '6': { skillName: '无关键词技能' },
      },
    });

    // Snapshot persisted with both newly taken-over entries
    expect(settings.getActiveProfile().sections[AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY]).toEqual({
      active: true,
      selectionSignature: 'LoreBook',
      updatedAt: fixedNow,
      books: {
        LoreBook: [
          {
            uid: 1,
            takeoverStatus: 'applied',
            previousEnabled: true,
            previousKeys: ['王国', '历史'],
            previousType: 'selective',
            commentHash: computeCommentHash('王国历史'),
          },
          {
            uid: 6,
            takeoverStatus: 'applied',
            previousEnabled: true,
            previousKeys: [],
            previousType: 'selective',
            commentHash: computeCommentHash('无关键词但已Skill化'),
          },
        ],
      },
    });

    // Disabled, DB, blue-light constant (even if skillified), and unskillified native entries untouched
    expect(afterTakeover.find(e => e.uid === 2)?.enabled).toBe(false);
    expect(afterTakeover.find(e => e.uid === 3)?.enabled).toBe(true);
    expect(afterTakeover.find(e => e.uid === 4)?.enabled).toBe(true);
    expect(afterTakeover.find(e => e.uid === 5)?.enabled).toBe(true);

    // Re-running takeover preserves already-taken-over entries in snapshot
    const secondTakeover = await engine.takeoverWorldbooks(['LoreBook']);
    expect(secondTakeover.ok).toBe(true);
    expect(secondTakeover.updated).toBe(0);
    expect(settings.getActiveProfile().sections[AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY]).toMatchObject({
      active: true,
      selectionSignature: 'LoreBook',
      books: {
        LoreBook: [
          expect.objectContaining({ uid: 1, takeoverStatus: 'applied' }),
          expect.objectContaining({ uid: 6, takeoverStatus: 'applied' }),
        ],
      },
    });

    // Mutate runtime fields before restoring to ensure original values are faithfully restored
    takenEntry.constant = true;
    takenEntry.keys = ['mutated'];
    await host.setWorldbookEntries('LoreBook', [takenEntry]);

    const restore = await engine.restoreWorldbooks(['LoreBook']);
    expect(restore.ok).toBe(true);
    expect(restore.updated).toBe(2);
    expect(restore.skipped).toBe(4);

    const afterRestore = state.books.get('LoreBook')!;
    const restored = afterRestore.find(e => e.uid === 1)!;
    // Restored title stays clean; Skill meta survives in sidecar storage.
    expect(restored.comment).toBe('王国历史');
    expect(restored.comment).not.toContain('ACU_SKILL_META_START');
    expect(engine.resolveEntrySkillMeta('LoreBook', restored)?.summary).toBe('建国历史设定');
    expect(restored.enabled).toBe(true);
    expect(restored.constant).toBe(false);
    expect(restored.keys).toEqual(['王国', '历史']);

    const restoredKeywordless = afterRestore.find(e => e.uid === 6)!;
    expect(restoredKeywordless.comment).toBe('无关键词但已Skill化');
    expect(restoredKeywordless.enabled).toBe(true);
    expect(restoredKeywordless.constant).toBe(false);
    expect(restoredKeywordless.keys).toEqual([]);

    // Snapshot cleared once no entries remain
    expect(settings.getActiveProfile().sections[AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY]).toEqual({
      active: false,
      selectionSignature: '',
      updatedAt: fixedNow,
      books: {},
    });
  });

  it('removes only restored book entries from snapshot when other books remain taken over', async () => {
    const fixedNow = 1700002000000;
    const makeSkillComment = (name: string) =>
      embedSkillMeta(name, {
        version: 1,
        skillName: name,
        summary: `${name} summary`,
        triggers: [name],
        updatedAt: fixedNow - 10,
        updatedBy: 'ai',
      });
    const { host } = createMockHost({
      books: {
        BookA: [makeEntry({ uid: 1, comment: makeSkillComment('A1'), enabled: true, constant: false, keys: ['a'] })],
        BookB: [makeEntry({ uid: 2, comment: makeSkillComment('B1'), enabled: true, constant: false, keys: ['b'] })],
      },
    });
    const settings = createMockSettings();
    const engine = new AgentWorldbookEngine({
      host,
      settings,
      clock: { now: () => fixedNow },
    });

    await engine.takeoverWorldbooks(['BookA', 'BookB']);
    await engine.restoreWorldbooks(['BookA']);

    expect(settings.getActiveProfile().sections[AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY]).toEqual({
      active: true,
      selectionSignature: 'BookA|BookB',
      updatedAt: fixedNow,
      books: {
        BookB: [
          {
            uid: 2,
            takeoverStatus: 'applied',
            previousEnabled: true,
            previousKeys: ['b'],
            previousType: 'selective',
            commentHash: computeCommentHash(stripSkillMeta(makeSkillComment('B1'))),
          },
        ],
      },
    });

    await engine.restoreWorldbooks(['BookB']);
    expect(settings.getActiveProfile().sections[AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY]).toEqual({
      active: false,
      selectionSignature: '',
      updatedAt: fixedNow,
      books: {},
    });
  });

  it('builds selected entry prompt block and supports grant/restore temporary greenlights', async () => {
    const { host, state } = createMockHost({
      books: {
        MainBook: [
          makeEntry({ uid: 1, comment: '火球术', content: '造成灼烧伤害', enabled: false, constant: false, keys: ['火球'] }),
        ],
      },
    });
    const engine = new AgentWorldbookEngine({ host });
    const selected = [
      {
        bookName: 'MainBook',
        entry: state.books.get('MainBook')![0]!,
        displayLabel: '火球术',
        matchedBy: 'agent_skill' as const,
      },
    ];

    const promptBlock = engine.buildSelectedEntriesPromptBlock(selected);
    expect(promptBlock).toContain('<agentSelectedWorldbook>');
    expect(promptBlock).toContain('造成灼烧伤害');

    const snapshots = await engine.grantTemporaryGreenlights(selected);
    expect(snapshots).toHaveLength(1);
    expect(state.books.get('MainBook')![0]?.enabled).toBe(true);
    expect(state.books.get('MainBook')![0]?.constant).toBe(true);

    const restoredCount = await engine.restoreTemporaryGreenlights(snapshots);
    expect(restoredCount).toBe(1);
    expect(state.books.get('MainBook')![0]?.enabled).toBe(false);
    expect(state.books.get('MainBook')![0]?.constant).toBe(false);
  });

  it('skips entries with unsupported takeover meta version during takeover and restore', async () => {
    const v2Comment = `未来版本\n<!-- ${AGENT_TAKEOVER_META_START}\n${JSON.stringify({ version: 2, kind: 'agent_worldbook_takeover' })}\n${AGENT_TAKEOVER_META_END} -->`;
    const { host, state } = createMockHost({
      books: {
        LoreBook: [
          makeEntry({ uid: 10, comment: v2Comment, enabled: false, constant: false, keys: ['future'] }),
        ],
      },
    });

    const engine = new AgentWorldbookEngine({ host });

    const takeRes = await engine.takeoverWorldbooks(['LoreBook']);
    expect(takeRes.updated).toBe(0);
    expect(takeRes.skipped).toBe(1);

    const restoreRes = await engine.restoreWorldbooks(['LoreBook']);
    expect(restoreRes.updated).toBe(0);
    expect(restoreRes.skipped).toBe(1);

    expect(state.books.get('LoreBook')?.[0]?.comment).toBe(v2Comment);
  });

  it('supports manual saveSkillMeta, deleteSkillMeta, and clearSkillMetas', async () => {
    const { host, state } = createMockHost({
      books: {
        BookA: [
          makeEntry({ uid: 1, comment: 'Entry 1' }),
          makeEntry({ uid: 2, comment: 'Entry 2' }),
        ],
      },
    });
    const settings = createMockSettings();
    const engine = new AgentWorldbookEngine({ host, settings });

    const saved = await engine.saveSkillMeta('BookA', 1, {
      version: 1,
      skillName: 'Sword Art',
      summary: 'Blade combat rules',
      triggers: ['sword', 'duel'],
      updatedAt: 100,
      updatedBy: 'manual',
    });
    expect(saved).toBe(true);
    // Sidecar only: the visible entry title is NEVER polluted.
    expect(state.books.get('BookA')?.[0]?.comment).toBe('Entry 1');
    expect(parseSkillMeta(state.books.get('BookA')?.[0]?.comment)).toBeNull();
    expect(engine.getStoredSkillMeta('BookA', 1)?.skillName).toBe('Sword Art');
    expect(engine.getStoredSkillMeta(' BookA ', '1')?.summary).toBe('Blade combat rules');
    expect(
      engine.resolveEntrySkillMeta('BookA', state.books.get('BookA')![0]!)?.triggers,
    ).toEqual(['sword', 'duel']);

    await engine.saveSkillMeta('BookA', 2, {
      version: 1,
      skillName: 'Shield Art',
      summary: 'Defense rules',
      triggers: ['shield'],
      updatedAt: 200,
      updatedBy: 'manual',
    });

    expect(state.books.get('BookA')?.[1]?.comment).toBe('Entry 2');
    expect(engine.getStoredSkillMeta('BookA', 2)?.skillName).toBe('Shield Art');

    const deleted = await engine.deleteSkillMeta('BookA', 1);
    expect(deleted).toBe(true);
    expect(engine.getStoredSkillMeta('BookA', 1)).toBeNull();
    expect(engine.resolveEntrySkillMeta('BookA', state.books.get('BookA')![0]!)).toBeNull();
    expect(engine.getStoredSkillMeta('BookA', 2)?.skillName).toBe('Shield Art');

    const cleared = await engine.clearSkillMetas(['BookA']);
    expect(cleared).toBe(1);
    expect(engine.getStoredSkillMeta('BookA', 2)).toBeNull();
    expect(state.books.get('BookA')?.[1]?.comment).toBe('Entry 2');
    expect(settings.getActiveProfile().sections[AGENT_WORLDBOOK_SKILL_METAS_SECTION_KEY]).toEqual({});
  });

  it('skillifies entries via IAiGateway with namespace agent-skillify and role agent', async () => {
    const { host, state } = createMockHost({
      books: {
        LoreBook: [
          makeEntry({ uid: 1, comment: '龙息术', content: '巨龙喷吐烈焰的规则。', keys: ['龙息'] }),
          makeEntry({ uid: 2, comment: 'TavernDB-ACU-自动表', content: 'skip me' }),
        ],
      },
    });

    const { aiGateway, requests } = createMockAiGateway(async () =>
      '```json\n{"skillName":"Dragon Breath","summary":"Rules for dragon fire breath.","triggers":["龙息","火焰"]}\n```',
    );

    const settings = createMockSettings();
    const engine = new AgentWorldbookEngine({
      host,
      settings,
      aiGateway,
      clock: { now: () => 55555 },
    });

    const res = await engine.skillifyEntries('LoreBook');
    expect(res.updated).toBe(1);
    expect(res.failed).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.namespace).toBe('agent-skillify');
    expect(requests[0]?.role).toBe('agent');

    const updated = state.books.get('LoreBook')?.find(e => e.uid === 1)!;
    expect(updated.comment).toBe('龙息术');
    expect(updated.comment).not.toContain('ACU_SKILL_META_START');
    expect(parseSkillMeta(updated.comment)).toBeNull();
    expect(engine.resolveEntrySkillMeta('LoreBook', updated)).toEqual({
      version: 1,
      skillName: 'Dragon Breath',
      summary: 'Rules for dragon fire breath.',
      triggers: ['龙息', '火焰'],
      updatedAt: 55555,
      updatedBy: 'ai',
    });
  });

  it('evaluates agent decision selecting relevant skillified entries and greenlight flag', async () => {
    const { host } = createMockHost({
      binding: { primary: 'MainBook', additional: [] },
      books: {
        MainBook: [
          makeEntry({ uid: 1, comment: '龙息术', content: '烈焰伤害规则。' }),
          makeEntry({ uid: 2, comment: '炼金术', content: '药水调配规则。' }),
          makeEntry({ uid: 3, comment: '未Skill化条目', content: '不会被列出' }),
        ],
      },
    });

    const { aiGateway, requests } = createMockAiGateway(async req => {
      if (req.namespace === 'agent-decision') {
        return JSON.stringify({
          selectedUids: ['1'],
          greenlight: true,
          reasoning: 'User mentioned dragon fire.',
        });
      }
      return '{}';
    });

    const engine = new AgentWorldbookEngine({ host, aiGateway, settings: createMockSettings() });
    await engine.saveSkillMeta('MainBook', 1, {
      version: 1,
      skillName: 'Dragon Breath',
      summary: 'Fire breath combat mechanics',
      triggers: ['龙', '火焰'],
      updatedAt: 1,
      updatedBy: 'ai',
    });
    await engine.saveSkillMeta('MainBook', 2, {
      version: 1,
      skillName: 'Alchemy',
      summary: 'Potion crafting',
      triggers: ['药水'],
      updatedAt: 1,
      updatedBy: 'ai',
    });

    const decision = await engine.evaluateAgentDecision({
      userInput: '巨龙准备喷吐火焰',
      recentContext: '双方在火山口对峙',
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]?.namespace).toBe('agent-decision');
    expect(requests[0]?.role).toBe('agent');

    expect(decision.ok).toBe(true);
    expect(decision.greenlightGranted).toBe(true);
    expect(decision.reasoning).toBe('User mentioned dragon fire.');
    expect(decision.selectedEntries).toHaveLength(1);
    expect(decision.selectedEntries[0]?.entry.uid).toBe(1);
    expect(decision.selectedEntries[0]?.matchedBy).toBe('agent_skill');
    expect(decision.selectedEntries[0]?.displayLabel).toBe('龙息术');
  });

  it('reads canonical agent*PromptSegments keys, renders {{agent.*}} placeholders, evaluates template-vars, and budgets recent context by AI layers', async () => {
    const skillComment = embedSkillMeta('龙息术', {
      version: 1,
      skillName: 'Dragon Breath',
      summary: 'Fire breath',
      triggers: ['龙息'],
      updatedAt: 1,
      updatedBy: 'ai',
    });
    const { host } = createMockHost({
      binding: { primary: 'MainBook', additional: [] },
      books: { MainBook: [makeEntry({ uid: 1, comment: skillComment, content: '烈焰规则' })] },
    });
    const settings = createMockSettings({
      agentWorldbookControl: {
        agentDecisionPromptSegments: [
          { role: 'system', content: 'Q:<random min="1" max="1"/> schema={{agent.outputSchemaJson}}' },
          { role: 'user', content: '用户:{{agent.userMessage}}|上下文:{{agent.recentContext}}|候选:{{agent.worldbookEntriesJson}}' },
        ],
        contextSettings: { decisionRecentContextCharLimit: 2 },
      },
    });
    const { aiGateway, requests } = createMockAiGateway(async () =>
      JSON.stringify({ selectedUids: ['1'], greenlight: true, reasoning: 'ok' }),
    );
    const engine = new AgentWorldbookEngine({ host, settings, aiGateway });

    const lines = Array.from({ length: 20 }, (_, i) => `第${i + 1}楼消息`);
    const decision = await engine.evaluateAgentDecision({
      userInput: '喷火',
      recentContext: lines.join('\n'),
    });

    expect(decision.ok).toBe(true);
    expect(decision.selectedEntries.map(e => e.entry.uid)).toEqual([1]);
    const sent = requests[0]!.messages.map(m => m.content).join('\n---\n');
    // Layer budget 2 = last 2 user+AI pairs (4 floors), never a char slice.
    expect(sent).toContain('第20楼消息');
    expect(sent).toContain('第17楼消息');
    expect(sent).not.toContain('第1楼消息');
    expect(sent).not.toContain('{{agent.recentContext}}');
    expect(sent).not.toContain('<random');
    expect(sent).toContain('Q:1 schema=');
    expect(sent).toContain('"selectedUids"');
  });

  it('formats structured recentContextMessages by AI layers (latest pair only at limit 1)', async () => {
    const skillComment = embedSkillMeta('龙息术', {
      version: 1,
      skillName: 'Dragon Breath',
      summary: 'Fire breath',
      triggers: ['龙息'],
      updatedAt: 1,
      updatedBy: 'ai',
    });
    const { host } = createMockHost({
      binding: { primary: 'MainBook', additional: [] },
      books: { MainBook: [makeEntry({ uid: 1, comment: skillComment, content: '烈焰规则' })] },
    });
    const settings = createMockSettings({
      agentWorldbookControl: { contextSettings: { decisionRecentContextLayers: 1 } },
    });
    const { aiGateway, requests } = createMockAiGateway(async () =>
      JSON.stringify({ selectedUids: [], greenlight: true }),
    );
    const engine = new AgentWorldbookEngine({ host, settings, aiGateway });

    const request = {
      userInput: '继续',
      recentContextMessages: [
        { is_user: true, mes: '第一轮用户输入' },
        { mes: '第一轮AI回复正文' },
        { is_user: true, mes: '第二轮用户输入' },
        { mes: '第二轮AI回复正文' },
      ],
    } as unknown as AgentDecisionRequest;
    await engine.evaluateAgentDecision(request);

    const sent = requests[0]!.messages.map(m => m.content).join('\n');
    expect(sent).toContain('第二轮AI回复正文');
    expect(sent).toContain('第二轮用户输入');
    expect(sent).not.toContain('第一轮AI回复正文');
  });

  it('accepts legacy decision schemas (bare uid array and {uids} without greenlight)', async () => {
    const mk = (name: string) =>
      embedSkillMeta(name, {
        version: 1,
        skillName: name,
        summary: `${name} summary`,
        triggers: [name],
        updatedAt: 1,
        updatedBy: 'ai',
      });
    const { host } = createMockHost({
      binding: { primary: 'MainBook', additional: [] },
      books: {
        MainBook: [
          makeEntry({ uid: 1, comment: mk('技能一'), content: '正文一' }),
          makeEntry({ uid: 2, comment: mk('技能二'), content: '正文二' }),
        ],
      },
    });

    const arrayGateway = createMockAiGateway(async () => '["1"]');
    const engineA = new AgentWorldbookEngine({ host, aiGateway: arrayGateway.aiGateway });
    const decisionA = await engineA.evaluateAgentDecision({ userInput: 'x' });
    expect(decisionA.ok).toBe(true);
    expect(decisionA.greenlightGranted).toBe(true);
    expect(decisionA.selectedEntries.map(e => e.entry.uid)).toEqual([1]);

    const uidsGateway = createMockAiGateway(async () => JSON.stringify({ uids: [2], reasoning: 'legacy' }));
    const engineB = new AgentWorldbookEngine({ host, aiGateway: uidsGateway.aiGateway });
    const decisionB = await engineB.evaluateAgentDecision({ userInput: 'x' });
    expect(decisionB.ok).toBe(true);
    expect(decisionB.greenlightGranted).toBe(true);
    expect(decisionB.selectedEntries.map(e => e.entry.uid)).toEqual([2]);
  });

  it('ranks candidates by relevance before applying the candidate limit, and caps selections by the TK budget', async () => {
    const mk = (name: string, trigger: string) =>
      embedSkillMeta(name, {
        version: 1,
        skillName: name,
        summary: `${name} 的说明`,
        triggers: [trigger],
        updatedAt: 1,
        updatedBy: 'ai',
      });
    const { host } = createMockHost({
      binding: { primary: 'MainBook', additional: [] },
      books: {
        MainBook: [
          makeEntry({ uid: 1, comment: mk('无关技能', '无关词'), content: 'x'.repeat(100) }),
          makeEntry({ uid: 2, comment: mk('相关技能', '火龙'), content: 'y'.repeat(100) }),
        ],
      },
    });
    const settings = createMockSettings({
      agentWorldbookControl: {
        contextSettings: { decisionWorldbookCandidateLimit: 1 },
      },
    });
    const { aiGateway, requests } = createMockAiGateway(async () =>
      JSON.stringify({ selectedUids: ['2'], greenlight: true }),
    );
    const engine = new AgentWorldbookEngine({ host, settings, aiGateway });
    const decision = await engine.evaluateAgentDecision({ userInput: '火龙来袭了' });
    expect(decision.selectedEntries.map(e => e.entry.uid)).toEqual([2]);
    const sent = requests[0]!.messages.map(m => m.content).join('\n');
    expect(sent).toContain('uid="2"');
    expect(sent).not.toContain('uid="1"');

    const budgetSettings = createMockSettings({
      agentWorldbookControl: { contextSettings: { greenlightMaxTkBudget: 60 } },
    });
    const budgetGateway = createMockAiGateway(async () =>
      JSON.stringify({ selectedUids: ['1', '2'], greenlight: true }),
    );
    const budgetEngine = new AgentWorldbookEngine({ host, settings: budgetSettings, aiGateway: budgetGateway.aiGateway });
    const budgetDecision = await budgetEngine.evaluateAgentDecision({ userInput: '两者都相关' });
    // Each entry estimates ~50 TK; budget 60 keeps only the top-ranked one.
    expect(budgetDecision.selectedEntries).toHaveLength(1);
  });

  it('skillify skips entries with usable Skill metadata and ineligible entries, but explicit uids may overwrite', async () => {
    const manualSkill = embedSkillMeta('手写技能', {
      version: 1,
      skillName: '手写技能',
      summary: '用户精心手写的描述',
      triggers: ['手写'],
      updatedAt: 5,
      updatedBy: 'manual',
    });
    const { host, state } = createMockHost({
      books: {
        LoreBook: [
          makeEntry({ uid: 1, comment: manualSkill, content: '已有技能正文', enabled: true, constant: false }),
          makeEntry({ uid: 2, comment: '禁用条目', content: '禁用正文', enabled: false }),
          makeEntry({ uid: 3, comment: '常驻条目', content: '常驻正文', constant: true }),
          makeEntry({ uid: 4, comment: '普通条目', content: '普通正文', enabled: true, constant: false }),
          makeEntry({ uid: 5, comment: 'TavernDB-ACU-自动表', content: '自动正文' }),
          makeEntry({ uid: 6, comment: 'TavernDB-ACU-AgentWorldbookConfig', content: '{}' }),
        ],
      },
    });
    const { aiGateway, requests } = createMockAiGateway(async () =>
      JSON.stringify({ skillName: '新技能', summary: '新描述', triggers: ['新词'] }),
    );
    const engine = new AgentWorldbookEngine({ host, aiGateway, settings: createMockSettings() });

    const res = await engine.skillifyEntries('LoreBook');
    expect(res.updated).toBe(1);
    expect(res.failed).toBe(0);
    expect(res.skipped).toBe(1);
    expect(requests).toHaveLength(1);
    // Legacy embedded manual meta is recognised via fallback and untouched.
    const manualEntry = state.books.get('LoreBook')!.find(e => e.uid === 1)!;
    expect(engine.resolveEntrySkillMeta('LoreBook', manualEntry)?.summary).toBe('用户精心手写的描述');
    expect(manualEntry.comment).toBe(manualSkill);

    // Explicit selection is a deliberate overwrite request: sidecar now holds
    // the new meta and the legacy block is stripped from the title.
    const explicit = await engine.skillifyEntries('LoreBook', [1]);
    expect(explicit.updated).toBe(1);
    const overwritten = state.books.get('LoreBook')!.find(e => e.uid === 1)!;
    expect(overwritten.comment).toBe('手写技能');
    expect(overwritten.comment).not.toContain('ACU_SKILL_META_START');
    expect(engine.resolveEntrySkillMeta('LoreBook', overwritten)?.summary).toBe('新描述');
  });

  it('skillify batches with a resumable cursor, caps content preview, passes maxRetries, and parses legacy description/triggerWhen after a bad first response', async () => {
    const longContent = `0123456789${'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.repeat(4)}`;
    const { host, state } = createMockHost({
      books: {
        LoreBook: [
          makeEntry({ uid: 1, comment: '条目一', content: longContent }),
          makeEntry({ uid: 2, comment: '条目二', content: longContent }),
          makeEntry({ uid: 3, comment: '条目三', content: longContent }),
        ],
      },
    });
    let callCount = 0;
    const { aiGateway, requests } = createMockAiGateway(async () => {
      callCount += 1;
      if (callCount === 1) return '{}';
      return JSON.stringify({ description: '火系法术规则说明', triggerWhen: '火焰, 喷火' });
    });
    const settings = createMockSettings({
      agentWorldbookControl: {
        contextSettings: {
          skillifyMaxEntries: 2,
          skillifyContentPreviewLimit: 10,
          agentAiMaxRetries: 2,
        },
      },
    });
    const engine = new AgentWorldbookEngine({ host, aiGateway, settings, clock: { now: () => 777 } });

    const first = await engine.skillifyEntries('LoreBook');
    expect(first.updated).toBe(2);
    expect(first.remaining).toBe(1);
    expect(first.truncated).toBe(true);
    expect(first.nextCursor).toEqual({ uid: 2 });
    expect(first.totalMatched).toBe(3);
    expect(requests[0]?.maxRetries).toBe(2);

    const firstSent = requests[0]!.messages.map(m => m.content).join('\n');
    expect(firstSent).toContain('0123456789');
    expect(firstSent).not.toContain('0123456789ABCDE');

    const entry1 = state.books.get('LoreBook')!.find(e => e.uid === 1)!;
    expect(entry1.comment).toBe('条目一');
    const meta1 = engine.resolveEntrySkillMeta('LoreBook', entry1);
    expect(meta1?.summary).toBe('火系法术规则说明');
    expect(meta1?.triggers).toEqual(['火焰', '喷火']);
    expect(meta1?.skillName).toBe('火系法术规则说明');

    const second = await engine.skillifyEntries('LoreBook', undefined, undefined, {
      cursorUid: first.nextCursor?.uid,
    });
    expect(second.updated).toBe(1);
    expect(second.remaining).toBe(0);
    expect(second.truncated).toBe(false);
  });

  it('deleteSkillMeta on a taken-over entry restores its baseline and cleans the snapshot; takeover reconciles externally deleted skill meta', async () => {
    const skillComment = embedSkillMeta('王国历史', {
      version: 1,
      skillName: '王国历史',
      summary: '建国历史',
      triggers: ['王国'],
      updatedAt: 10,
      updatedBy: 'ai',
    });
    const { host, state } = createMockHost({
      books: {
        LoreBook: [makeEntry({ uid: 1, comment: skillComment, content: '正文', enabled: true, constant: false, keys: ['王国'] })],
      },
    });
    const settings = createMockSettings();
    const engine = new AgentWorldbookEngine({ host, settings, clock: { now: () => 100 } });

    await engine.takeoverWorldbooks(['LoreBook']);
    expect(state.books.get('LoreBook')![0]?.enabled).toBe(false);

    expect(await engine.deleteSkillMeta('LoreBook', 1)).toBe(true);
    const afterDelete = state.books.get('LoreBook')![0]!;
    expect(afterDelete.comment).toBe('王国历史');
    expect(engine.getStoredSkillMeta('LoreBook', 1)).toBeNull();
    expect(afterDelete.enabled).toBe(true);
    expect(afterDelete.constant).toBe(false);
    expect(afterDelete.keys).toEqual(['王国']);
    expect(parseSkillMeta(afterDelete.comment)).toBeNull();
    expect(parseTakeoverMeta(afterDelete.comment).meta).toBeNull();
    expect(settings.getActiveProfile().sections[AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY]).toEqual({
      active: false,
      selectionSignature: '',
      updatedAt: 100,
      books: {},
    });

    // External deletion of skill meta, then a fresh takeover reconciles.
    await engine.saveSkillMeta('LoreBook', 1, {
      version: 1,
      skillName: '王国历史',
      summary: '建国历史',
      triggers: ['王国'],
      updatedAt: 11,
      updatedBy: 'manual',
    });
    await engine.takeoverWorldbooks(['LoreBook']);
    const takenAgain = state.books.get('LoreBook')![0]!;
    expect(takenAgain.enabled).toBe(false);
    expect(takenAgain.comment).toBe('王国历史');
    // Simulate an external sidecar deletion (the new storage location):
    // strip the settings entry directly, bypassing deleteSkillMeta.
    await settings.withWrite(draft => {
      const profile = draft.profiles[settings.getActiveIsolationCode()]!;
      const section = { ...(profile.sections[AGENT_WORLDBOOK_SKILL_METAS_SECTION_KEY] as Record<string, Record<string, unknown>>) };
      delete section['LoreBook'];
      profile.sections[AGENT_WORLDBOOK_SKILL_METAS_SECTION_KEY] = section;
    });
    expect(engine.getStoredSkillMeta('LoreBook', 1)).toBeNull();
    const reconcile = await engine.takeoverWorldbooks(['LoreBook']);
    expect(reconcile.ok).toBe(true);
    const reconciled = state.books.get('LoreBook')![0]!;
    expect(reconciled.enabled).toBe(true);
    expect(parseTakeoverMeta(reconciled.comment).meta).toBeNull();
  });

  it('restore skips entries whose comment was edited after takeover (fingerprint protection)', async () => {
    const skillComment = embedSkillMeta('王国历史', {
      version: 1,
      skillName: '王国历史',
      summary: '建国历史',
      triggers: ['王国'],
      updatedAt: 10,
      updatedBy: 'ai',
    });
    const { host, state } = createMockHost({
      books: {
        LoreBook: [makeEntry({ uid: 1, comment: skillComment, content: '正文', enabled: true, constant: false, keys: ['王国'] })],
      },
    });
    const settings = createMockSettings();
    const engine = new AgentWorldbookEngine({ host, settings, clock: { now: () => 100 } });
    await engine.takeoverWorldbooks(['LoreBook']);

    const taken = state.books.get('LoreBook')![0]!;
    await host.setWorldbookEntries('LoreBook', [{
      ...taken,
      comment: `${taken.comment}\n用户追加备注`,
    }]);
    const restore = await engine.restoreWorldbooks(['LoreBook']);
    const after = state.books.get('LoreBook')![0]!;
    // Fingerprint mismatch: left disabled, user edit preserved, snapshot intact.
    expect(restore.updated).toBe(0);
    expect(after.enabled).toBe(false);
    expect(after.comment).toContain('用户追加备注');
    expect(restore.skippedReasons).toEqual([
      { bookName: 'LoreBook', uid: 1, reason: 'commentChanged' },
    ]);
    const snapshot = settings.getActiveProfile().sections[AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY] as {
      books: Record<string, unknown[]>;
    };
    expect(snapshot.books['LoreBook']).toHaveLength(1);
  });

  it('persists a pending-greenlight journal and recovers leaked blue lights with a fresh engine instance', async () => {
    const { host, state } = createMockHost({
      books: {
        MainBook: [makeEntry({ uid: 1, comment: '火球术', content: '灼烧', enabled: false, constant: false })],
      },
    });
    const settings = createMockSettings();
    const engine = new AgentWorldbookEngine({ host, settings });
    const selected = [{
      bookName: 'MainBook',
      entry: state.books.get('MainBook')![0]!,
      displayLabel: '火球术',
      matchedBy: 'agent_skill' as const,
    }];

    const snapshots = await engine.grantTemporaryGreenlights(selected);
    expect(snapshots).toHaveLength(1);
    expect(state.books.get('MainBook')![0]?.constant).toBe(true);
    const journal = settings.getActiveProfile().sections[AGENT_PENDING_GREENLIGHTS_SECTION_KEY] as unknown[];
    expect(journal).toHaveLength(1);

    // Simulate crash/reload: a new engine instance (memory snapshots lost).
    const recovered = new AgentWorldbookEngine({ host, settings });
    expect(await recovered.recoverPendingGreenlights()).toBe(1);
    const entry = state.books.get('MainBook')![0]!;
    expect(entry.enabled).toBe(false);
    expect(entry.constant).toBe(false);
    expect(settings.getActiveProfile().sections[AGENT_PENDING_GREENLIGHTS_SECTION_KEY]).toEqual([]);
    // Idempotent: a second recovery is a no-op.
    expect(await recovered.recoverPendingGreenlights()).toBe(0);
  });

  it('reads legacy plotSettings-nested control config as a fallback', async () => {
    const { host } = createMockHost({
      books: { LoreBook: [makeEntry({ uid: 1, comment: '条目', content: '正文内容' })] },
    });
    const settings = createMockSettings({
      plotSettings: {
        agentWorldbookControl: {
          skillifyPromptSegments: [{ role: 'system', content: 'LEGACY-CUSTOM-SKILLIFY' }],
        },
      },
    });
    const { aiGateway, requests } = createMockAiGateway(async () =>
      JSON.stringify({ skillName: 'S', summary: 'Sum', triggers: ['t'] }),
    );
    const engine = new AgentWorldbookEngine({ host, aiGateway, settings });
    const res = await engine.skillifyEntries('LoreBook');
    expect(res.updated).toBe(1);
    expect(requests[0]!.messages.map(m => m.content).join('\n')).toContain('LEGACY-CUSTOM-SKILLIFY');
  });

  it('resolveEntrySkillMeta: sidecar wins over legacy block, legacy-only fallback still reads, save strips legacy block', async () => {
    const legacyComment = embedSkillMeta('旧标题条目', {
      version: 1,
      skillName: 'LegacySkill',
      summary: 'legacy summary',
      triggers: ['legacy'],
      updatedAt: 10,
      updatedBy: 'ai',
    });
    const { host, state } = createMockHost({
      books: { LoreBook: [makeEntry({ uid: 7, comment: legacyComment, content: '正文' })] },
    });
    const settings = createMockSettings({
      [AGENT_WORLDBOOK_SKILL_METAS_SECTION_KEY]: {
        LoreBook: {
          '7': {
            version: 1,
            skillName: 'SidecarSkill',
            summary: 'sidecar summary',
            triggers: ['sidecar'],
            updatedAt: 20,
            updatedBy: 'manual',
          },
        },
      },
    });
    const engine = new AgentWorldbookEngine({ host, settings });
    const entry = state.books.get('LoreBook')![0]!;

    // Sidecar (storage) takes precedence over the embedded legacy block.
    expect(engine.getStoredSkillMeta('LoreBook', 7)?.skillName).toBe('SidecarSkill');
    expect(engine.resolveEntrySkillMeta('LoreBook', entry)?.skillName).toBe('SidecarSkill');

    // Saving a fresh meta strips the legacy block; title becomes clean.
    const saved = await engine.saveSkillMeta('LoreBook', 7, {
      version: 1,
      skillName: 'NewSkill',
      summary: 'new summary',
      triggers: ['new'],
      updatedAt: 30,
      updatedBy: 'manual',
    });
    expect(saved).toBe(true);
    const afterSave = state.books.get('LoreBook')![0]!;
    expect(afterSave.comment).toBe('旧标题条目');
    expect(engine.resolveEntrySkillMeta('LoreBook', afterSave)?.skillName).toBe('NewSkill');

    // Legacy-only entry (no sidecar): resolve falls back to the embedded block.
    const legacyOnly = makeEntry({ uid: 8, comment: legacyComment });
    expect(engine.getStoredSkillMeta('LoreBook', 8)).toBeNull();
    expect(engine.resolveEntrySkillMeta('LoreBook', legacyOnly)?.skillName).toBe('LegacySkill');
  });

  it('restores snapshot-only taken-over entries (clean comment) and legacy-only taken-over entries, migrating legacy Skill meta on legacy restore', async () => {
    // Snapshot-only: sidecar Skill meta + snapshot record, clean disabled entry.
    const cleanHash = computeCommentHash('快照条目');
    const snapshotSettings = createMockSettings({
      [AGENT_WORLDBOOK_SKILL_METAS_SECTION_KEY]: {
        LoreBook: {
          '3': {
            version: 1,
            skillName: '快照条目',
            summary: 'snap summary',
            triggers: ['snap'],
            updatedAt: 5,
            updatedBy: 'ai',
          },
        },
      },
      [AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY]: {
        active: true,
        selectionSignature: 'LoreBook',
        updatedAt: 6,
        books: {
          LoreBook: [{
            uid: 3,
            takeoverStatus: 'applied',
            previousEnabled: true,
            previousKeys: ['snap-key'],
            previousType: 'selective',
            commentHash: cleanHash,
          }],
        },
      },
    });
    const snapHost = createMockHost({
      books: { LoreBook: [makeEntry({ uid: 3, comment: '快照条目', content: '正文', enabled: false, constant: false, keys: ['changed'] })] },
    });
    const snapEngine = new AgentWorldbookEngine({ host: snapHost.host, settings: snapshotSettings });
    const snapRestore = await snapEngine.restoreWorldbooks(['LoreBook']);
    expect(snapRestore.updated).toBe(1);
    const snapRestored = snapHost.state.books.get('LoreBook')![0]!;
    expect(snapRestored.enabled).toBe(true);
    expect(snapRestored.comment).toBe('快照条目');
    expect(snapRestored.keys).toEqual(['snap-key']);
    expect(snapEngine.resolveEntrySkillMeta('LoreBook', snapRestored)?.summary).toBe('snap summary');

    // Legacy-only: both blocks embedded (upgrading user), no snapshot/sidecar.
    const legacySkillComment = embedSkillMeta('遗留条目', {
      version: 1,
      skillName: '遗留技能',
      summary: 'legacy restore summary',
      triggers: ['legacy-restore'],
      updatedAt: 10,
      updatedBy: 'ai',
    });
    const legacyTakenComment = embedTakeoverMeta(legacySkillComment, {
      version: 1,
      kind: 'agent_worldbook_takeover',
      originalEnabled: true,
      originalConstant: false,
      originalKeys: ['legacy-key'],
      takenOverAt: 20,
      originalType: 'keyword',
      commentHash: computeCommentHash(stripSkillMeta(legacySkillComment)),
    });
    const legacyHost = createMockHost({
      books: { LoreBook: [makeEntry({ uid: 4, comment: legacyTakenComment, content: '正文', enabled: false, constant: false, keys: ['changed'] })] },
    });
    const legacySettings = createMockSettings();
    const legacyEngine = new AgentWorldbookEngine({ host: legacyHost.host, settings: legacySettings });
    const legacyRestore = await legacyEngine.restoreWorldbooks(['LoreBook']);
    expect(legacyRestore.updated).toBe(1);
    const legacyRestored = legacyHost.state.books.get('LoreBook')![0]!;
    expect(legacyRestored.enabled).toBe(true);
    expect(legacyRestored.keys).toEqual(['legacy-key']);
    expect(legacyRestored.comment).toBe('遗留条目');
    expect(legacyRestored.comment).not.toContain('ACU_SKILL_META_START');
    expect(legacyRestored.comment).not.toContain('ACU_AGENT_WORLDBOOK_TAKEOVER_META_START');
    // Skill meta migrated to sidecar during the legacy restore.
    expect(legacyEngine.resolveEntrySkillMeta('LoreBook', legacyRestored)?.summary)
      .toBe('legacy restore summary');
  });

  it('#43: restore skips snapshot/legacy entries with missing commentHash instead of overwriting them', async () => {
    // Snapshot record without commentHash (pre-fingerprint snapshot).
    const { host, state } = createMockHost({
      books: {
        LoreBook: [makeEntry({ uid: 1, comment: '用户改过的标题', content: '正文', enabled: false, constant: false, keys: ['user-key'] })],
      },
    });
    const settings = createMockSettings({
      [AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY]: {
        active: true,
        selectionSignature: 'LoreBook',
        updatedAt: 1,
        books: {
          LoreBook: [{
            uid: 1,
            takeoverStatus: 'applied',
            previousEnabled: true,
            previousKeys: ['original-key'],
            previousType: 'selective',
          }],
        },
      },
    });
    const engine = new AgentWorldbookEngine({ host, settings });
    const res = await engine.restoreWorldbooks(['LoreBook']);
    expect(res.updated).toBe(0);
    expect(res.skipped).toBe(1);
    expect(res.skippedReasons).toEqual([
      { bookName: 'LoreBook', uid: 1, reason: 'missingCommentHash' },
    ]);
    const untouched = state.books.get('LoreBook')![0]!;
    expect(untouched.enabled).toBe(false);
    expect(untouched.keys).toEqual(['user-key']);
    expect(untouched.comment).toBe('用户改过的标题');

    // Legacy embedded takeover meta without commentHash: same strict skip.
    const legacyTakenNoHash = embedTakeoverMeta('遗留无指纹条目', {
      version: 1,
      kind: 'agent_worldbook_takeover',
      originalEnabled: true,
      originalConstant: false,
      originalKeys: ['original-key'],
      takenOverAt: 20,
    });
    const legacyHost = createMockHost({
      books: { LoreBook: [makeEntry({ uid: 2, comment: legacyTakenNoHash, content: '正文', enabled: false, keys: ['user-key'] })] },
    });
    const legacyEngine = new AgentWorldbookEngine({ host: legacyHost.host, settings: createMockSettings() });
    const legacyRes = await legacyEngine.restoreWorldbooks(['LoreBook']);
    expect(legacyRes.updated).toBe(0);
    expect(legacyRes.skippedReasons).toEqual([
      { bookName: 'LoreBook', uid: 2, reason: 'missingCommentHash' },
    ]);
    expect(legacyHost.state.books.get('LoreBook')![0]?.comment).toBe(legacyTakenNoHash);
    expect(legacyHost.state.books.get('LoreBook')![0]?.enabled).toBe(false);
  });

  it('#50: placeholder protection uses random collision-checked nonce tokens preserving literal token-like text', () => {
    const { host } = createMockHost({ books: { LoreBook: [] } });
    const engine = new AgentWorldbookEngine({ host });

    const deterministicLiteral = '__ACU_AGENT_PLACEHOLDER_0_0__';
    const rendered = engine.renderAgentPromptSegments(
      [{ role: 'user', content: `literal:${deterministicLiteral} value:{{agent.userMessage}}` }],
      { 'agent.userMessage': `hello ${deterministicLiteral}` },
    );
    expect(rendered).toHaveLength(1);
    expect(rendered[0]!.content).toContain(deterministicLiteral);
    expect(rendered[0]!.content).toContain('hello ');
    expect(rendered[0]!.content).not.toContain('{{agent.userMessage}}');
    // The internal protection token must not leak into the rendered output.
    expect(rendered[0]!.content).not.toMatch(/__ACU_AGENT_PLACEHOLDER_[0-9a-f]{8,}(_\d+_\d+)+__/);

    // Collision-checked: a segment that already contains the exact token a
    // stubbed randomUUID would produce must regenerate a different token.
    const originalCrypto = globalThis.crypto;
    let uuidCall = 0;
    const collidingNonce = 'deadbeefcafe';
    const collidingToken = `__ACU_AGENT_PLACEHOLDER_${collidingNonce}_0_0__`;
    try {
      Object.defineProperty(globalThis, 'crypto', {
        configurable: true,
        value: {
          randomUUID: (): string => {
            uuidCall += 1;
            return uuidCall === 1 ? collidingNonce : `safe${uuidCall}nonce`;
          },
        },
      });
      const collisionRendered = engine.renderAgentPromptSegments(
        [{ role: 'user', content: `keep:${collidingToken} replace:{{agent.userMessage}}` }],
        { 'agent.userMessage': 'REPLACED' },
      );
      expect(collisionRendered[0]!.content).toContain(collidingToken);
      expect(collisionRendered[0]!.content).toContain('REPLACED');
      expect(uuidCall).toBeGreaterThan(1);
    } finally {
      Object.defineProperty(globalThis, 'crypto', {
        configurable: true,
        value: originalCrypto,
      });
    }
  });
});
