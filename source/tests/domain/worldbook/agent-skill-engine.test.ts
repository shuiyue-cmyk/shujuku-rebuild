import { describe, expect, it } from 'vitest';
import {
  AGENT_TAKEOVER_META_END,
  AGENT_TAKEOVER_META_START,
  AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY,
  AgentWorldbookEngine,
  embedSkillMeta,
  parseSkillMeta,
  parseTakeoverMeta,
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
    expect(parseTakeoverMeta(takenEntry.comment).meta).toEqual({
      version: 1,
      kind: 'agent_worldbook_takeover',
      originalEnabled: true,
      originalConstant: false,
      originalKeys: ['王国', '历史'],
      takenOverAt: fixedNow,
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
          },
          {
            uid: 6,
            takeoverStatus: 'applied',
            previousEnabled: true,
            previousKeys: [],
            previousType: 'selective',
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
    expect(restored.comment).toBe(skillifiedComment);
    expect(restored.enabled).toBe(true);
    expect(restored.constant).toBe(false);
    expect(restored.keys).toEqual(['王国', '历史']);

    const restoredKeywordless = afterRestore.find(e => e.uid === 6)!;
    expect(restoredKeywordless.comment).toBe(skillifiedKeywordlessComment);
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
    const engine = new AgentWorldbookEngine({ host });

    const saved = await engine.saveSkillMeta('BookA', 1, {
      version: 1,
      skillName: 'Sword Art',
      summary: 'Blade combat rules',
      triggers: ['sword', 'duel'],
      updatedAt: 100,
      updatedBy: 'manual',
    });
    expect(saved).toBe(true);
    expect(parseSkillMeta(state.books.get('BookA')?.[0]?.comment)?.skillName).toBe('Sword Art');

    await engine.saveSkillMeta('BookA', 2, {
      version: 1,
      skillName: 'Shield Art',
      summary: 'Defense rules',
      triggers: ['shield'],
      updatedAt: 200,
      updatedBy: 'manual',
    });

    const deleted = await engine.deleteSkillMeta('BookA', 1);
    expect(deleted).toBe(true);
    expect(parseSkillMeta(state.books.get('BookA')?.[0]?.comment)).toBeNull();
    expect(parseSkillMeta(state.books.get('BookA')?.[1]?.comment)?.skillName).toBe('Shield Art');

    const cleared = await engine.clearSkillMetas(['BookA']);
    expect(cleared).toBe(1);
    expect(parseSkillMeta(state.books.get('BookA')?.[1]?.comment)).toBeNull();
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

    const engine = new AgentWorldbookEngine({
      host,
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
    expect(parseSkillMeta(updated.comment)).toEqual({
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

    const engine = new AgentWorldbookEngine({ host, aiGateway });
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
});
