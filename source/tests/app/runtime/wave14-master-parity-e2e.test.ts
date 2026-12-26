// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NOOP_LOGGER, type ChatMessageRecord } from '../../../src/core/contracts';
import { createUdbApp } from '../../../src/app';
import { createUdbAppRuntime } from '../../../src/app/runtime/bootstrap-container';
import type { UdbAppRuntime } from '../../../src/app/contracts';
import { LEGACY_SETTINGS_NAMESPACE } from '../../../src/infra/host/storage-bridge';
import {
  LEGACY_STORAGE_KEY_GLOBAL_META,
  getLegacyProfileSettingsKey,
} from '../../../src/infra/migration/legacy-types';
import {
  bindUiBridge,
  parseTableCheckpointFile,
  unbindUiBridge,
} from '../../../src/ui-bridge';
import {
  DEFAULT_AGENT_ROLE_PROMPTS_V39,
  DEFAULT_CONTINUATION_OUTLINE_PROMPT_SEGMENTS,
} from '../../../src/domain/continuation/default-prompts-v39';
import type { IAiGateway } from '../../../src/domain/contracts';

function createRealHostWindow(options?: {
  chatId?: string;
  chat?: ChatMessageRecord[];
  extensionSettings?: Record<string, unknown>;
  characterAvatar?: string;
}) {
  const listeners = new Map<string, Set<(...args: unknown[]) => unknown>>();
  const chat: ChatMessageRecord[] = options?.chat ?? [];
  const extensionSettings: Record<string, unknown> = options?.extensionSettings ?? {};
  const saveChat = vi.fn(async () => {});
  const saveSettingsDebounced = vi.fn();
  let textarea = '';

  const eventSource = {
    on: vi.fn((event: string, cb: (...args: unknown[]) => unknown) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(cb);
    }),
    removeListener: vi.fn((event: string, cb: (...args: unknown[]) => unknown) => {
      listeners.get(event)?.delete(cb);
    }),
    emit: vi.fn(async (event: string, ...args: unknown[]) => {
      const set = listeners.get(event);
      if (!set) return;
      for (const fn of Array.from(set)) {
        await fn(...args);
      }
    }),
  };

  const eventTypes = {
    CHAT_CHANGED: 'chat_id_changed',
    CHAT_DELETED: 'chat_deleted',
    GROUP_CHAT_DELETED: 'group_chat_deleted',
    CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
    GENERATION_STARTED: 'generation_started',
    GENERATION_AFTER_COMMANDS: 'generation_after_commands',
    GENERATION_ENDED: 'generation_ended',
    GENERATION_STOPPED: 'generation_stopped',
    MESSAGE_SENT: 'message_sent',
    MESSAGE_DELETED: 'message_deleted',
    MESSAGE_SWIPED: 'message_swiped',
    MESSAGE_EDITED: 'message_edited',
    MAIN_API_CHANGED: 'main_api_changed',
    GENERATE_AFTER_DATA: 'generate_after_data',
  };

  const context = {
    chat,
    chatId: options?.chatId ?? 'fresh-chat-e2e',
    characterId: 0,
    characters: [{ name: 'Hero', avatar: options?.characterAvatar ?? 'hero.png' }],
    extensionSettings,
    eventSource,
    eventTypes,
    saveChat,
    saveSettingsDebounced,
    stopGeneration: vi.fn(),
    deleteLastMessage: vi.fn(async () => {
      chat.pop();
    }),
    mainApi: 'openai',
  };

  const sendBox = document.createElement('textarea');
  sendBox.id = 'send_textarea';
  sendBox.value = textarea;
  document.body.appendChild(sendBox);

  const win: Record<string, unknown> = {
    SillyTavern: { getContext: () => context },
    document,
    addEventListener: window.addEventListener.bind(window),
    removeEventListener: window.removeEventListener.bind(window),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };

  return {
    win,
    context,
    chat,
    extensionSettings,
    eventSource,
    eventTypes,
    saveChat,
    sendBox,
    setTextarea(val: string) {
      textarea = val;
      sendBox.value = val;
    },
    getTextarea() {
      return sendBox.value;
    },
    cleanup() {
      sendBox.remove();
    },
  };
}

describe('Wave 14 Master Parity E2E Golden Suite (BEHAVIOR-DIFF §5)', () => {
  const runtimes: UdbAppRuntime[] = [];
  const cleanups: Array<() => void> = [];

  afterEach(async () => {
    unbindUiBridge();
    while (runtimes.length > 0) {
      await runtimes.pop()!.dispose();
    }
    while (cleanups.length > 0) {
      cleanups.pop()!();
    }
    vi.restoreAllMocks();
  });

  it('P0-01 + P0-02 + P0-03 + P0-04 + P0-10: fresh chat auto-materializes default catalog, uses Chinese default fill prompt, shares single continuation bridge, and keeps V39 prompts', async () => {
    const h = createRealHostWindow({
      chatId: 'fresh-chat-01',
      chat: [{ name: 'AI', is_user: false, mes: '开场白：冒险开始。' }],
    });
    cleanups.push(h.cleanup);

    const aiStub: IAiGateway = {
      complete: vi.fn(async () => ({
        content: 'ok',
        model: 'mock-model',
        protocol: 'openai' as const,
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        finishReason: 'stop',
        durationMs: 1,
        logId: 'log-1',
      })),
      testConnection: vi.fn(async () => ({ ok: true, latencyMs: 1, model: 'mock-model' })),
      fetchOpencodeGoUsage: vi.fn(async () => null),
      getCallLogs: () => [],
      clearCallLogs: () => {},
      dispose: () => {},
    };

    const runtime = createUdbApp({
      getWindow: () => h.win,
      logger: NOOP_LOGGER,
      mountGlobalApi: false,
      overrides: { ai: aiStub },
    });
    runtimes.push(runtime);
    await runtime.start();

    // P0-02: fresh chat automatically materializes a ready header-only default catalog
    expect(runtime.services.table.getSessionState().ready).toBe(true);
    const catalog = runtime.services.table.getCatalog();
    expect(catalog).not.toBeNull();
    const sheetKeys = Object.keys(catalog ?? {}).filter(k => k.startsWith('sheet_'));
    expect(sheetKeys.length).toBeGreaterThanOrEqual(5);

    // P0-10: fresh profile comes with authentic Chinese SQL default charCardPrompt
    const defaultPrompt = runtime.services.settings.getActiveProfile().sections['charCardPrompt'];
    expect(Array.isArray(defaultPrompt)).toBe(true);
    expect(JSON.stringify(defaultPrompt)).toContain('SQL');

    // P0-01: bootstrap + router + continuationDomain share ONE live bridge instance
    expect(runtime.services.continuationBridge).toBeDefined();
    const attachedBridge = (runtime.services.continuation as unknown as {
      getHostGenerationBridge?: () => unknown;
    }).getHostGenerationBridge?.();
    expect(attachedBridge).toBe(runtime.services.continuationBridge);

    // P0-03: V39 default Chinese prompts are full multi-segment prompts (not 1-line stubs)
    expect(DEFAULT_CONTINUATION_OUTLINE_PROMPT_SEGMENTS.length).toBeGreaterThanOrEqual(2);
    expect(DEFAULT_AGENT_ROLE_PROMPTS_V39.main.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(DEFAULT_AGENT_ROLE_PROMPTS_V39.main).length).toBeGreaterThan(200);

    // PR-35: all 115 public API methods including the 3 legacy aliases are exposed
    const pubApi = runtime.getPublicApi() as unknown as Record<string, unknown>;
    expect(Object.keys(pubApi).length).toBeGreaterThanOrEqual(115);
    expect(typeof pubApi['skillifyWorldbookEntries']).toBe('function');
    expect(typeof pubApi['saveWorldbookEntrySkillMeta']).toBe('function');
    expect(typeof pubApi['deleteWorldbookEntrySkillMeta']).toBe('function');
  });

  it('P0-08 + PW-08: plot progression performs replacement injection (never duplicating userInput) and emits progress+completion toasts', async () => {
    const h = createRealHostWindow({
      chatId: 'plot-e2e-chat',
      chat: [{ name: 'AI', is_user: false, mes: '上一轮AI回复。' }],
    });
    cleanups.push(h.cleanup);

    const notices: Array<{ level: string; message: string; title: string }> = [];
    const runtime = createUdbAppRuntime({
      getWindow: () => h.win,
      logger: NOOP_LOGGER,
      mountGlobalApi: false,
      onNotice: (level, message, title) => {
        notices.push({ level, message, title });
        return { dismiss: vi.fn() };
      },
      overrides: {
        ai: {
          complete: vi.fn(async () => ({
            content: '<recall>AM0001 | 刚刚 | 推门前的线索</recall>',
            model: 'mock',
            protocol: 'openai' as const,
            finishReason: 'stop',
            durationMs: 1,
            logId: 'log-plot-1',
          })),
          testConnection: vi.fn(async () => ({ ok: true, latencyMs: 1, model: 'mock' })),
          fetchOpencodeGoUsage: vi.fn(async () => null),
          getCallLogs: () => [],
          clearCallLogs: () => {},
          dispose: () => {},
        },
      },
    });
    runtimes.push(runtime);
    await runtime.start();

    await runtime.services.settings.withWrite(draft => {
      draft.globalMeta.plotEnabledGlobal = true;
      draft.profiles['']!.apiPresets = [{
        id: 'p_plot',
        name: 'PlotPreset',
        protocol: 'openai',
        endpoint: 'https://api.example.com/v1',
        apiKey: 'sk-test',
        model: 'gpt-test',
        stream: false,
        reasoningEffort: 'medium',
        temperature: 1,
        maxTokens: 2000,
        contextLimitTokens: 0,
        maxConcurrency: 0,
        rateLimitRpm: 0,
        customHeaders: {},
        extraPrompts: { scopeGuardTargets: [], safetyReviewTargets: [] },
        promptPostProcessing: 'strict',
        sendChannel: 'tavern',
      }];
      draft.profiles['']!.activeApiPresetId = 'p_plot';
    });

    h.setTextarea('我推开沉重的铁门');
    const params: Record<string, unknown> = {};
    await h.eventSource.emit(h.eventTypes.GENERATION_AFTER_COMMANDS, 'normal', params, false);

    // Replacement injection: user input appears ONCE inside the directive shell, NEVER prepended twice!
    const finalText = h.getTextarea();
    expect(finalText).toContain('我推开沉重的铁门');
    expect(finalText.match(/我推开沉重的铁门/g)?.length).toBe(1);
    expect(finalText).toContain('AM0001');
    expect(params['prompt']).toBe(finalText);

    // Progress + completion notices fired cleanly
    expect(notices.some(n => n.level === 'info' && n.title === '剧情推进')).toBe(true);
    expect(notices.some(n => n.level === 'success' && n.title === '规划成功')).toBe(true);
  });

  it('P0-11 + P0-16 + P0-21 + PR-08 + PR-10: real legacy master settings upgrade preserves per-char worldbook, topP, forces promptTemplate enabled, and rejects bare JSON as checkpoint', async () => {
    const legacyExt: Record<string, unknown> = {
      [LEGACY_SETTINGS_NAMESPACE]: {
        [LEGACY_STORAGE_KEY_GLOBAL_META]: JSON.stringify({
          version: 1,
          activeIsolationCode: '',
          isolationCodeList: [],
          plotEnabledGlobal: true,
        }),
        [getLegacyProfileSettingsKey('')]: JSON.stringify({
          promptTemplateSettings: { enabled: false },
          tableFillMinResponseLength: 320,
          characterSettings: {
            'hero.png': {
              worldbookConfig: { source: 'manual', manualSelection: ['HeroLore'] },
            },
          },
          apiPresets: [
            {
              name: '旧预设',
              apiConfig: {
                url: 'https://api.example.com/v1',
                apiKey: 'sk-old',
                model: 'gpt-old',
                top_p: 0.77,
              },
            },
          ],
        }),
      },
    };

    const h = createRealHostWindow({
      chatId: 'legacy-upgrade-chat',
      chat: [{ name: 'AI', is_user: false, mes: '旧聊天内容' }],
      extensionSettings: legacyExt,
      characterAvatar: 'hero.png',
    });
    cleanups.push(h.cleanup);

    const runtime = createUdbAppRuntime({
      getWindow: () => h.win,
      logger: NOOP_LOGGER,
      mountGlobalApi: false,
    });
    runtimes.push(runtime);
    await runtime.start();
    bindUiBridge(runtime);

    const snap = runtime.services.settings.getSnapshot();
    // P0-21: promptTemplateSettings.enabled forced to true on migration/load
    const pts = snap.profile.sections['promptTemplateSettings'] as Record<string, unknown>;
    expect(pts?.['enabled']).toBe(true);

    // PR-08: legacy tableFillMinResponseLength migrated into autoUpdateTokenThreshold
    expect(snap.profile.autoFill.tokenThreshold).toBe(320);

    // PR-10: topP preserved on migrated preset
    const migratedPreset = snap.profile.apiPresets.find(p => p.name === '旧预设');
    expect(migratedPreset).toBeDefined();
    expect(migratedPreset?.topP).toBe(0.77);

    // P0-11: legacy characterSettings preserved for per-character worldbook config
    const charSettings = snap.profile.sections['characterSettings'] as Record<string, unknown>;
    expect(charSettings?.['hero.png']).toBeDefined();

    // P0-16: plain template / bare sheet JSON is strictly rejected as checkpoint before any purge
    expect(() => parseTableCheckpointFile({
      mate: { type: 'chatSheets', version: 1 },
      sheet_fake: { uid: 'sheet_fake', name: 'Fake', content: [['row_id', 'x']] },
    })).toThrow();
  });
});
