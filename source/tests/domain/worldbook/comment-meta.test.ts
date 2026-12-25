import { describe, expect, it } from 'vitest';
import type { AgentSkillMeta, AgentTakeoverMeta } from '../../../src/domain/m4-contracts';
import {
  ACU_SKILL_META_END,
  ACU_SKILL_META_START,
  AGENT_TAKEOVER_META_END,
  AGENT_TAKEOVER_META_START,
  buildWorldbookEntryDisplayLabel,
  computeCommentHash,
  createAgentTakeoverMetaPattern,
  createSkillMetaPattern,
  DB_GENERATED_ENTRY_PREFIXES,
  doesTakeoverCommentHashMatch,
  embedSkillMeta,
  embedTakeoverMeta,
  getEntryIsolationKey,
  isDatabaseGeneratedEntry,
  isEntryExplicitlySelected,
  isOutlineTableEntry,
  isProtectedAgentEntry,
  isSummaryIndexEntry,
  isWorldbookEntryBlockedByDefault,
  parseSkillMeta,
  parseTakeoverMeta,
  stripSkillMeta,
  stripTakeoverMetaLoose,
  stripTakeoverMetaStrict,
} from '../../../src/domain/worldbook';

describe('worldbook/comment-meta', () => {
  it('exports exact byte-for-byte compatible marker constants', () => {
    expect(AGENT_TAKEOVER_META_START).toBe('ACU_AGENT_WORLDBOOK_TAKEOVER_META_START');
    expect(AGENT_TAKEOVER_META_END).toBe('ACU_AGENT_WORLDBOOK_TAKEOVER_META_END');
    expect(ACU_SKILL_META_START).toBe('ACU_SKILL_META_START');
    expect(ACU_SKILL_META_END).toBe('ACU_SKILL_META_END');
    expect(DB_GENERATED_ENTRY_PREFIXES).toEqual(['TavernDB-ACU-']);
  });

  it('creates fresh RegExp instances without shared lastIndex state', () => {
    const p1 = createAgentTakeoverMetaPattern();
    const p2 = createAgentTakeoverMetaPattern();
    expect(p1).not.toBe(p2);
    expect(p1.global).toBe(true);
    expect(p1.lastIndex).toBe(0);
    p1.lastIndex = 99;
    expect(p2.lastIndex).toBe(0);

    const s1 = createSkillMetaPattern();
    const s2 = createSkillMetaPattern();
    expect(s1).not.toBe(s2);
    expect(s1.global).toBe(true);
  });

  it('round-trips valid v1 takeover meta and strips strictly vs loosely', () => {
    const meta: AgentTakeoverMeta = {
      version: 1,
      kind: 'agent_worldbook_takeover',
      originalEnabled: true,
      originalConstant: false,
      originalKeys: ['dragon', 'wyrm'],
      takenOverAt: 1700000000000,
    };

    const embedded = embedTakeoverMeta('龙族设定\n详细说明', meta);
    const parsed = parseTakeoverMeta(embedded);
    expect(parsed.unsupportedVersion).toBe(false);
    expect(parsed.meta).toEqual(meta);

    expect(stripTakeoverMetaStrict(embedded)).toBe('龙族设定\n详细说明');
    expect(stripTakeoverMetaLoose(embedded)).toBe('龙族设定\n详细说明');
  });

  it('preserves unknown takeover meta versions under strict strip while removing under loose strip', () => {
    const unknownBlock = `<!-- ${AGENT_TAKEOVER_META_START}\n${JSON.stringify({ version: 2, kind: 'agent_worldbook_takeover', future: true })}\n${AGENT_TAKEOVER_META_END} -->`;
    const comment = `魔法体系\n${unknownBlock}`;

    const parsed = parseTakeoverMeta(comment);
    expect(parsed.meta).toBeNull();
    expect(parsed.unsupportedVersion).toBe(true);

    expect(stripTakeoverMetaStrict(comment)).toContain(unknownBlock);
    expect(stripTakeoverMetaLoose(comment)).toBe('魔法体系');
  });

  it('preserves malformed JSON takeover block under strict strip and flags unsupportedVersion', () => {
    const badBlock = `<!-- ${AGENT_TAKEOVER_META_START}\n{not-valid-json\n${AGENT_TAKEOVER_META_END} -->`;
    const comment = `条目标题\n${badBlock}`;

    expect(parseTakeoverMeta(comment)).toEqual({ meta: null, unsupportedVersion: true });
    expect(stripTakeoverMetaStrict(comment)).toContain('{not-valid-json');
    expect(stripTakeoverMetaLoose(comment)).toBe('条目标题');
  });

  it('replaces existing v1 takeover block when re-embedding without duplicating blocks', () => {
    const meta1: AgentTakeoverMeta = {
      version: 1,
      kind: 'agent_worldbook_takeover',
      originalEnabled: true,
      originalConstant: true,
      originalKeys: [],
      takenOverAt: 100,
    };
    const meta2: AgentTakeoverMeta = {
      version: 1,
      kind: 'agent_worldbook_takeover',
      originalEnabled: false,
      originalConstant: false,
      originalKeys: ['k1'],
      takenOverAt: 200,
    };

    const once = embedTakeoverMeta('Base', meta1);
    const twice = embedTakeoverMeta(once, meta2);
    expect(parseTakeoverMeta(twice).meta).toEqual(meta2);
    const matches = twice.match(createAgentTakeoverMetaPattern());
    expect(matches).toHaveLength(1);
  });

  it('round-trips skill metadata cleanly and replaces prior blocks', () => {
    const skill1: AgentSkillMeta = {
      version: 1,
      skillName: 'Fire Magic',
      summary: 'Rules for casting fire spells.',
      triggers: ['fireball', 'flame'],
      updatedAt: 1700000001000,
      updatedBy: 'ai',
    };
    const skill2: AgentSkillMeta = {
      version: 1,
      skillName: 'Pyromancy',
      summary: 'Updated pyromancy rules.',
      triggers: ['ember', 'inferno', ''],
      updatedAt: 1700000002000,
      updatedBy: 'manual',
    };

    const embedded1 = embedSkillMeta('火焰魔法', skill1);
    expect(parseSkillMeta(embedded1)).toEqual(skill1);

    const embedded2 = embedSkillMeta(embedded1, skill2);
    expect(parseSkillMeta(embedded2)).toEqual({
      ...skill2,
      triggers: ['ember', 'inferno'],
    });
    expect(stripSkillMeta(embedded2)).toBe('火焰魔法');
    expect(embedded2.match(createSkillMetaPattern())).toHaveLength(1);
  });

  it('returns null for invalid or wrong-version skill meta', () => {
    const bad = `<!-- ${ACU_SKILL_META_START}\n${JSON.stringify({ version: 2, skillName: 'X', summary: '', triggers: [], updatedAt: 0, updatedBy: 'ai' })}\n${ACU_SKILL_META_END} -->`;
    expect(parseSkillMeta(bad)).toBeNull();
    expect(parseSkillMeta('Plain comment')).toBeNull();
  });

  it('builds single-line display labels stripping both v1 takeover and skill meta', () => {
    const takeover: AgentTakeoverMeta = {
      version: 1,
      kind: 'agent_worldbook_takeover',
      originalEnabled: true,
      originalConstant: false,
      originalKeys: ['a'],
      takenOverAt: 1,
    };
    const skill: AgentSkillMeta = {
      version: 1,
      skillName: 'Hero',
      summary: 'Hero lore',
      triggers: ['hero'],
      updatedAt: 2,
      updatedBy: 'ai',
    };

    const comment = embedSkillMeta(embedTakeoverMeta('第一行\n  第二行   说明', takeover), skill);
    expect(buildWorldbookEntryDisplayLabel({ comment, uid: 42 })).toBe('第一行 第二行 说明');

    const onlyMeta = embedTakeoverMeta('', takeover);
    expect(buildWorldbookEntryDisplayLabel({ comment: onlyMeta, uid: 7 })).toBe('条目 7');
  });

  it('detects DB-generated entries across TavernDB-ACU, udb-table, and isolation keys while excluding 外部导入- and Agent meta', () => {
    expect(isDatabaseGeneratedEntry({ comment: 'TavernDB-ACU-角色表', keys: [] })).toBe(true);
    expect(isDatabaseGeneratedEntry({ comment: '外部导入-事件', keys: [] })).toBe(false);
    // Legacy d681465c: Agent internal entries ARE DB-owned, except AgentGreenlight*.
    expect(isDatabaseGeneratedEntry({ comment: 'TavernDB-ACU-AgentWorldbookConfig', keys: [] })).toBe(true);
    expect(isDatabaseGeneratedEntry({ comment: 'TavernDB-ACU-AgentWorldbookSnapshot', keys: [] })).toBe(true);
    expect(isDatabaseGeneratedEntry({ comment: 'TavernDB-ACU-AgentFinalGenerationGreenlights', keys: [] })).toBe(true);
    expect(isDatabaseGeneratedEntry({ comment: 'TavernDB-ACU-AgentGreenlight-plot', keys: [] })).toBe(false);
    expect(isDatabaseGeneratedEntry({ comment: 'ACU-[slotA]-TavernDB-ACU-AgentMeta', keys: [] })).toBe(true);
    expect(isDatabaseGeneratedEntry({ comment: 'ACU-[slotA]-TavernDB-ACU-AgentMeta', keys: [] }, 'slotA')).toBe(true);
    expect(isDatabaseGeneratedEntry({ comment: 'ACU-[slotA]-TavernDB-ACU-AgentMeta', keys: [] }, 'slotB')).toBe(false);
    // Bare legacy summary/person rows have no raw flag (bare TT) — comment text is identity.
    expect(isDatabaseGeneratedEntry({ comment: '总结条目1', keys: [] })).toBe(true);
    expect(isDatabaseGeneratedEntry({ comment: '小总结条目2', keys: [] })).toBe(true);
    expect(isDatabaseGeneratedEntry({ comment: '重要人物条目3', keys: [] })).toBe(true);
    expect(isDatabaseGeneratedEntry({ comment: 'ACU-[slotA]-总结条目1', keys: [] }, 'slotA')).toBe(true);
    expect(isDatabaseGeneratedEntry({ comment: 'ACU-[slotA]-总结条目1', keys: [] }, 'slotB')).toBe(false);
    expect(isDatabaseGeneratedEntry({ comment: 'ACU-[slotA]-总结条目1', keys: [] }, '')).toBe(false);
    expect(isDatabaseGeneratedEntry({ comment: '外部导入-总结条目-1', keys: [] })).toBe(false);
    expect(isDatabaseGeneratedEntry({ comment: 'udb-table-items', keys: [] })).toBe(true);
    expect(isDatabaseGeneratedEntry({ comment: 'Items', keys: ['udb-table-items'] })).toBe(true);
    expect(isDatabaseGeneratedEntry({ comment: 'Custom', keys: [], raw: { udbManaged: true } })).toBe(true);
    expect(isDatabaseGeneratedEntry({ comment: '用户手写世界书', keys: ['剑'] })).toBe(false);

    // Isolation scoping: canonical ACU-[iso]- AND legacy TavernDB-ACU-iso-
    const slotACanon = { comment: 'ACU-[slotA]-TavernDB-ACU-角色表', keys: [] };
    const slotA = { comment: 'TavernDB-ACU-slotA-角色表', keys: [], raw: { udbManaged: true, udbIsolationKey: 'slotA' } };
    const slotB = { comment: 'TavernDB-ACU-slotB-角色表', keys: [], raw: { udbManaged: true, udbIsolationKey: 'slotB' } };
    expect(isDatabaseGeneratedEntry(slotACanon, 'slotA')).toBe(true);
    expect(isDatabaseGeneratedEntry(slotACanon, 'slotB')).toBe(false);
    expect(isDatabaseGeneratedEntry(slotACanon, '')).toBe(false);
    expect(isDatabaseGeneratedEntry(slotA, 'slotA')).toBe(true);
    expect(isDatabaseGeneratedEntry(slotA, 'slotB')).toBe(false);
    expect(isDatabaseGeneratedEntry(slotA, '')).toBe(false);
    expect(isDatabaseGeneratedEntry(slotB, 'slotB')).toBe(true);
    expect(isDatabaseGeneratedEntry(slotB)).toBe(true);
  });

  it('parses legacy d681465c skill and takeover metadata formats', () => {
    const legacyTakeover = `<!-- ${AGENT_TAKEOVER_META_START}\n${JSON.stringify({
      version: 1,
      kind: 'agent_worldbook_takeover',
      previousEnabled: true,
      previousKeys: ['magic'],
      previousType: 'keyword',
      createdAt: 12345,
      selectionSignature: 'sig',
      commentHash: 'hash',
    })}\n${AGENT_TAKEOVER_META_END} -->`;
    expect(parseTakeoverMeta(legacyTakeover)).toEqual({
      meta: {
        version: 1,
        kind: 'agent_worldbook_takeover',
        originalEnabled: true,
        originalConstant: false,
        originalKeys: ['magic'],
        takenOverAt: 12345,
        originalType: 'keyword',
        commentHash: 'hash',
      },
      unsupportedVersion: false,
    });

    const legacySkill = `<!-- ${ACU_SKILL_META_START}\n${JSON.stringify({
      version: 1,
      description: 'Elemental magic rules',
      triggerWhen: 'fire, ice',
      tk: 120,
      updatedAt: 99999,
      updatedBy: 'agent-skillify',
    })}\n${ACU_SKILL_META_END} -->`;
    expect(parseSkillMeta(legacySkill)).toEqual({
      version: 1,
      skillName: 'Elemental magic rules',
      summary: 'Elemental magic rules',
      triggers: ['fire', 'ice'],
      updatedAt: 99999,
      updatedBy: 'ai',
    });
  });

  it('classifies protected Agent entries, outline/index matchers, and isolation keys', () => {
    expect(isProtectedAgentEntry({ comment: 'TavernDB-ACU-AgentWorldbookConfig' })).toBe(true);
    expect(isProtectedAgentEntry({ comment: 'TavernDB-ACU-AgentGreenlight-x' })).toBe(true);
    expect(isProtectedAgentEntry('ACU-[s1]-TavernDB-ACU-AgentWorldbookSnapshot')).toBe(true);
    expect(isProtectedAgentEntry({ comment: '普通条目' })).toBe(false);

    expect(isOutlineTableEntry({ comment: 'TavernDB-ACU-OutlineTable' })).toBe(true);
    expect(isOutlineTableEntry({ comment: 'ACU-[s1]-TavernDB-ACU-OutlineTable' })).toBe(true);
    expect(isOutlineTableEntry({ comment: 'TavernDB-ACU-s1-OutlineTable' })).toBe(true);
    expect(isOutlineTableEntry({ comment: '我的大纲' })).toBe(false);
    expect(isSummaryIndexEntry({ comment: 'TavernDB-ACU-CustomExport-纪要索引' })).toBe(true);
    expect(isSummaryIndexEntry({ comment: 'ACU-[s1]-TavernDB-ACU-CustomExport-纪要索引' })).toBe(true);
    expect(isSummaryIndexEntry({ comment: 'TavernDB-ACU-s1-CustomExport-纪要索引' })).toBe(true);
    expect(isSummaryIndexEntry({ comment: '纪要索引' })).toBe(false);

    expect(getEntryIsolationKey({ comment: 'ACU-[s1]-TavernDB-ACU-X' })).toBe('s1');
    expect(getEntryIsolationKey({ comment: 'X', raw: { udbIsolationKey: 's2' } })).toBe('s2');
    expect(getEntryIsolationKey({ comment: 'X' })).toBeNull();
  });

  it('applies legacy blocked-word rules with English whole-word matching', () => {
    expect(isWorldbookEntryBlockedByDefault({ comment: '系统规则' })).toBe(true);
    expect(isWorldbookEntryBlockedByDefault({ comment: '思维链设定' })).toBe(true);
    expect(isWorldbookEntryBlockedByDefault({ comment: '角色状态栏' })).toBe(true);
    expect(isWorldbookEntryBlockedByDefault({ comment: 'cot_prompt' })).toBe(true);
    expect(isWorldbookEntryBlockedByDefault({ comment: 'COT思维链' })).toBe(true);
    expect(isWorldbookEntryBlockedByDefault({ comment: '[Rules] 输出要求' })).toBe(true);
    expect(isWorldbookEntryBlockedByDefault({ comment: 'Status bar' })).toBe(true);
    expect(isWorldbookEntryBlockedByDefault({ comment: 'MVU变量' })).toBe(true);
    expect(isWorldbookEntryBlockedByDefault({ comment: 'InitVar' })).toBe(true);
    expect(isWorldbookEntryBlockedByDefault({ comment: 'Scott 的档案' })).toBe(false);
    expect(isWorldbookEntryBlockedByDefault({ comment: 'Escort mission' })).toBe(false);
    expect(isWorldbookEntryBlockedByDefault({ comment: 'cottage' })).toBe(false);
    expect(isWorldbookEntryBlockedByDefault({ comment: 'Ruler of the north' })).toBe(false);
    expect(isWorldbookEntryBlockedByDefault({ comment: '普通世界观设定' })).toBe(false);

    expect(isEntryExplicitlySelected({ Book: [] }, 'Book', 1)).toBe(false);
    expect(isEntryExplicitlySelected({ Book: [1] }, 'Book', 1)).toBe(true);
    expect(isEntryExplicitlySelected({ Book: ['1'] }, ' Book ', '1')).toBe(true);
    expect(isEntryExplicitlySelected(undefined, 'Book', 1)).toBe(false);
  });

  it('round-trips takeover fingerprints and matches comment hashes across meta blocks', () => {
    const base = '龙族设定';
    const hash = computeCommentHash(base);
    expect(hash).not.toBe('');
    expect(computeCommentHash('')).toBe('');
    expect(computeCommentHash(' 龙族设定\r\n')).toBe(hash);

    const embedded = embedTakeoverMeta(base, {
      version: 1,
      kind: 'agent_worldbook_takeover',
      originalEnabled: true,
      originalConstant: false,
      originalKeys: ['dragon'],
      takenOverAt: 42,
      originalType: 'vectorized',
      commentHash: hash,
    });
    expect(parseTakeoverMeta(embedded).meta).toMatchObject({
      originalType: 'vectorized',
      commentHash: hash,
    });
    expect(doesTakeoverCommentHashMatch(hash, embedded)).toBe(true);
    expect(doesTakeoverCommentHashMatch(hash, `${embedded}\n用户改过的备注`)).toBe(false);
    expect(doesTakeoverCommentHashMatch(undefined, 'anything')).toBe(true);
  });
});
