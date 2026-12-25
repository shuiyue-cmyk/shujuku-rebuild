/**
 * @vitest-environment jsdom
 */
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT_WORLDBOOK_CONTROL_SECTION_KEY,
  AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY,
  embedSkillMeta,
  embedTakeoverMeta,
  WorldbookDomainService,
} from '../../src/domain/worldbook';
import { useAgentWorldbookEntries } from '../../src/presentation-v2/composables/useAgentWorldbookEntries';
import { usePlotWorldbookAgentControl } from '../../src/presentation-v2/composables/usePlotWorldbookAgentControl';
import {
  buildWorldbookEntryDisplayView_ACU,
  getStoredUiSkillMeta,
  isWorldbookEntryVisibleForPageUI_ACU,
  readAgentSnapshotFromSettings,
  resolveUiSkillMetaForEntry,
  resolveWorldbookEntryTakeoverState_ACU,
} from '../../src/presentation-v2/composables/worldbook-entry-display';
import { useToastStore } from '../../src/presentation-v2/stores/toast-store';
import type { UdbAppRuntime } from '../../src/app/contracts';
import { bindUiBridge, unbindUiBridge } from '../../src/ui-bridge/runtime-context';
import { createMockHost, createMockSettings, makeEntry } from '../domain/worldbook/test-helpers';

describe('presentation-v2/agent-takeover-state regressions', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    unbindUiBridge();
    vi.restoreAllMocks();
  });

  it('resolves skill_ready -> taken_over even when snapshotEntry is missing by falling back to ACU_TAKEOVER_META', () => {
    const skillComment = embedSkillMeta('火焰魔法', {
      version: 1,
      skillName: '火焰魔法',
      summary: '火系法术设定',
      triggers: ['火焰'],
      updatedAt: 1000,
      updatedBy: 'ai',
    });

    const readyEntry = makeEntry({
      uid: 10,
      comment: skillComment,
      enabled: true,
      constant: false,
      keys: ['火焰'],
    });
    expect(resolveWorldbookEntryTakeoverState_ACU(readyEntry, true, undefined)).toBe('skill_ready');

    const takenOverComment = embedTakeoverMeta(skillComment, {
      version: 1,
      kind: 'agent_worldbook_takeover',
      originalEnabled: true,
      originalConstant: false,
      originalKeys: ['火焰'],
      takenOverAt: 2000,
    });
    const takenOverEntry = makeEntry({
      uid: 10,
      comment: takenOverComment,
      enabled: false,
      constant: false,
      keys: ['火焰'],
    });

    // Without snapshotEntry, valid ACU_TAKEOVER_META MUST yield 'taken_over' (never 'initial_disabled').
    expect(resolveWorldbookEntryTakeoverState_ACU(takenOverEntry, true, undefined)).toBe('taken_over');

    // Display view must restore original enabled/type/keys from ACU_TAKEOVER_META.
    const view = buildWorldbookEntryDisplayView_ACU(takenOverEntry, undefined);
    expect(view).toEqual({
      enabled: true,
      type: 'selective',
      keys: ['火焰'],
      isConstant: false,
      disabled: false,
    });

    // Final greenlight detection works with ACU_TAKEOVER_META alone too.
    const greenlightEntry = makeEntry({
      uid: 10,
      comment: takenOverComment,
      enabled: true,
      constant: true,
      keys: ['火焰'],
    });
    expect(resolveWorldbookEntryTakeoverState_ACU(greenlightEntry, true, undefined)).toBe('final_greenlight');

    // Page UI visibility keeps taken-over entry visible even without snapshot index.
    const emptySnapshotIndex = new Map<string, Map<string, { uid: number | string; previousEnabled: boolean; previousType: string; previousKeys: string[] }>>();
    expect(isWorldbookEntryVisibleForPageUI_ACU('Lore', takenOverEntry, emptySnapshotIndex)).toBe(true);

    // Sidecar takeover (clean comment, snapshot-only record) resolves the
    // same badges/originals without any embedded takeover block.
    const sidecarTakenEntry = makeEntry({
      uid: 10,
      comment: '火焰魔法',
      enabled: false,
      constant: false,
      keys: [],
    });
    const snapshotEntry = {
      uid: 10,
      takeoverStatus: 'applied',
      previousEnabled: true,
      previousType: 'selective',
      previousKeys: ['火焰'],
    };
    expect(sidecarTakenEntry.comment).not.toContain('ACU_AGENT_WORLDBOOK_TAKEOVER_META_START');
    expect(resolveWorldbookEntryTakeoverState_ACU(sidecarTakenEntry, true, snapshotEntry)).toBe('taken_over');
    expect(buildWorldbookEntryDisplayView_ACU(sidecarTakenEntry, snapshotEntry)).toEqual({
      enabled: true,
      type: 'selective',
      keys: ['火焰'],
      isConstant: false,
      disabled: false,
    });
    const sidecarGreenlit = makeEntry({
      uid: 10,
      comment: '火焰魔法',
      enabled: true,
      constant: true,
      keys: [],
    });
    expect(resolveWorldbookEntryTakeoverState_ACU(sidecarGreenlit, true, snapshotEntry)).toBe('final_greenlight');

    // Genuinely disabled entry without snapshotEntry or takeover meta remains 'initial_disabled'.
    const genuineDisabled = makeEntry({
      uid: 11,
      comment: '原本关闭的条目',
      enabled: false,
      constant: false,
      keys: ['关闭'],
    });
    expect(resolveWorldbookEntryTakeoverState_ACU(genuineDisabled, false, undefined)).toBe('initial_disabled');
  });

  it('transitions skill_ready -> taken_over -> skill_ready end-to-end, preserves settings, and does not warn on skipped non-takeover entries', async () => {
    const skillComment = embedSkillMeta('王国历史', {
      version: 1,
      skillName: '王国历史',
      summary: '建国三百年',
      triggers: ['王国'],
      updatedAt: 1000,
      updatedBy: 'ai',
    });
    const { host, state } = createMockHost({
      binding: { primary: 'MainBook', additional: [] },
      books: {
        MainBook: [
          makeEntry({ uid: 1, comment: skillComment, content: '建国三百年', enabled: true, constant: false, keys: ['王国'] }),
          makeEntry({ uid: 2, comment: '原生绿灯条目', content: '未Skill化', enabled: true, constant: false, keys: ['原生'] }),
          makeEntry({ uid: 3, comment: '蓝灯常驻', content: '常驻设定', enabled: true, constant: true, keys: [] }),
        ],
      },
    });
    const settings = createMockSettings({
      [AGENT_WORLDBOOK_CONTROL_SECTION_KEY]: {
        mode: 'disabled',
        enabled: false,
        worldbookScope: { source: 'manual', manualSelection: ['MainBook'] },
        agentApiPreset: '',
        agentSkillApiPreset: '',
        agentDecisionConcurrency: 2,
        maxSkillifyConcurrency: 3,
        contextSettings: { decisionWorldbookCandidateLimit: 60 },
      },
    });
    const worldbook = new WorldbookDomainService({
      host,
      settings,
      clock: { now: () => 5000 },
    });

    bindUiBridge({
      services: {
        host,
        settings,
        worldbook,
      },
      logger: {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    } as unknown as UdbAppRuntime);

    const toast = useToastStore();
    const warnSpy = vi.spyOn(toast, 'warning');
    const infoSpy = vi.spyOn(toast, 'info');

    const control = usePlotWorldbookAgentControl();
    await control.retryInitialization();

    const entriesApi = useAgentWorldbookEntries();
    await entriesApi.loadEntries();
    expect(entriesApi.groups.value[0]?.entries.find(e => e.uid === 1)?.agentTakeoverState).toBe('skill_ready');
    expect(entriesApi.groups.value[0]?.entries.find(e => e.uid === 2)?.agentTakeoverState).toBe('native');

    // Enable agent takeover
    await control.setMode('agent');
    expect(warnSpy).not.toHaveBeenCalled();

    // User config preserved
    const savedCtrl = settings.getActiveProfile().sections[AGENT_WORLDBOOK_CONTROL_SECTION_KEY] as Record<string, unknown>;
    expect(savedCtrl['mode']).toBe('agent');
    expect(savedCtrl['enabled']).toBe(true);
    expect(savedCtrl['worldbookScope']).toEqual({ source: 'manual', manualSelection: ['MainBook'] });
    expect(savedCtrl['agentDecisionConcurrency']).toBe(2);
    expect(savedCtrl['contextSettings']).toMatchObject({ decisionWorldbookCandidateLimit: 60 });

    // Snapshot synced into control ref and settings
    expect(control.snapshot.value.active).toBe(true);
    expect(readAgentSnapshotFromSettings().books['MainBook']).toHaveLength(1);

    // Sidecar takeover: the visible entry title stays clean (no embedded
    // Skill/Takeover markers) while meta lives in settings sidecar storage.
    const takenHostEntry = state.books.get('MainBook')?.find(e => e.uid === 1);
    expect(takenHostEntry?.comment).toBe('王国历史');
    expect(takenHostEntry?.comment).not.toContain('ACU_SKILL_META_START');
    expect(takenHostEntry?.comment).not.toContain('ACU_AGENT_WORLDBOOK_TAKEOVER_META_START');
    expect(getStoredUiSkillMeta('MainBook', 1)?.description).toBe('建国三百年');
    expect(resolveUiSkillMetaForEntry(' MainBook ', takenHostEntry)?.triggerWhen).toBe('王国');

    // UI shows taken_over, NOT initial_disabled; native & blue-light entries remain enabled
    await entriesApi.loadEntries();
    const takenUiEntry = entriesApi.groups.value[0]?.entries.find(e => e.uid === 1);
    expect(takenUiEntry?.agentTakeoverState).toBe('taken_over');
    expect(takenUiEntry?.hasSkill).toBe(true);
    expect(takenUiEntry?.skillMeta?.description).toBe('建国三百年');
    expect(takenUiEntry?.label).toBe('王国历史');
    expect(entriesApi.groups.value[0]?.entries.find(e => e.uid === 2)?.agentTakeoverState).toBe('native');
    expect(entriesApi.groups.value[0]?.entries.find(e => e.uid === 3)?.agentTakeoverState).toBe('native');
    expect(state.books.get('MainBook')?.find(e => e.uid === 2)?.enabled).toBe(true);
    expect(state.books.get('MainBook')?.find(e => e.uid === 3)?.enabled).toBe(true);

    // Disable agent takeover: skipped normal entries MUST NOT trigger warning toast
    warnSpy.mockClear();
    infoSpy.mockClear();
    await control.setMode('disabled');
    expect(warnSpy).not.toHaveBeenCalled();
    expect(infoSpy).toHaveBeenCalledTimes(1);

    // Entry restored to enabled=true and skill_ready, snapshot cleared
    expect(state.books.get('MainBook')?.find(e => e.uid === 1)?.enabled).toBe(true);
    expect(control.snapshot.value.active).toBe(false);
    expect(settings.getActiveProfile().sections[AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY]).toMatchObject({
      active: false,
      selectionSignature: '',
      books: {},
    });

    await entriesApi.loadEntries();
    const restoredUiEntry = entriesApi.groups.value[0]?.entries.find(e => e.uid === 1);
    expect(restoredUiEntry?.agentTakeoverState).toBe('skill_ready');
    // Skill meta still resolves from sidecar after restore; title is clean.
    expect(restoredUiEntry?.hasSkill).toBe(true);
    expect(restoredUiEntry?.skillMeta?.description).toBe('建国三百年');
    expect(state.books.get('MainBook')?.find(e => e.uid === 1)?.comment).toBe('王国历史');

    // When restore actually fails (failed > 0 / ok: false), warning toast IS emitted.
    await control.setMode('agent');
    warnSpy.mockClear();
    infoSpy.mockClear();
    state.failSetWorldbook = true;
    await control.setMode('disabled');
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(infoSpy).not.toHaveBeenCalled();

    worldbook.dispose();
  });

  it('keeps entries with valid ACU_TAKEOVER_META visible in useAgentWorldbookEntries even if content is empty', async () => {
    const takenComment = embedTakeoverMeta('空内容被接管条目', {
      version: 1,
      kind: 'agent_worldbook_takeover',
      originalEnabled: true,
      originalConstant: false,
      originalKeys: ['key'],
      takenOverAt: 3000,
    });
    const { host } = createMockHost({
      binding: { primary: 'BookX', additional: [] },
      books: {
        BookX: [
          makeEntry({ uid: 9, comment: takenComment, content: '   ', enabled: false, constant: false, keys: ['key'] }),
        ],
      },
    });
    const settings = createMockSettings();
    bindUiBridge({
      services: { host, settings },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as UdbAppRuntime);

    const entriesApi = useAgentWorldbookEntries();
    await entriesApi.loadEntries();
    const item = entriesApi.groups.value[0]?.entries.find(e => e.uid === 9);
    expect(item).toBeDefined();
    expect(item?.agentTakeoverState).toBe('taken_over');
  });
});
