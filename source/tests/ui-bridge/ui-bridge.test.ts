// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TableSheet } from '@core/table-model';
import { NOOP_LOGGER } from '@core/contracts';
import { createUdbAppRuntime } from '@app/runtime';
import {
  ACU_HOST_SURFACE_CLASS,
  ACU_INSTANCE_FLAG,
  ACU_V2_STORAGE_KEY,
  BUILD_BADGE_ELEMENT_ID,
  DECISION_PROVIDER_LABELS,
  DECISION_RECALL_PROVIDER_LABELS,
  DEFAULT_AUTO_UPDATE_FREQUENCY,
  DEFAULT_AUTO_UPDATE_THRESHOLD,
  DEFAULT_AUTO_UPDATE_TOKEN_THRESHOLD,
  DEFAULT_TABLE_FILL_MIN_RESPONSE_LENGTH,
  SCOPE_GUARD_TARGET_KEYS,
  SUPPORT_CUSTOM_API_FORMAT_OPTIONS,
  TT_MOBILE_SURFACE,
  TT_MOBILE_SURFACE_ATTR,
  UiLogBuffer,
  UiSurfaceRegistry,
  applyTtMobileSurface,
  assertSafeHttpEndpoint,
  bindUiBridge,
  classifyErrorOrigin,
  createUiLogger,
  getCurrentChatId,
  getCurrentDecisionRecallWorldbookConfig,
  getSheetColumnProjection,
  getUiBridge,
  getUiLogBuffer,
  getUiLogger,
  installGlobalBuildBadge,
  isDecisionRecallStandaloneActive,
  isTauriRuntime,
  maskSensitiveLogText,
  normalizeDecisionRecallSettings,
  notifyTableFillRunEnded,
  onTableFillRunEnded,
  opencodeGoUsageUrl,
  parseDDLColumnNames,
  readFeatureGateSettings,
  readSectionFromSettings,
  readTokenSavingsSettings,
  readVisualizerSourceRevision,
  requireUiBridge,
  resolveDecisionRecallTotalTimeoutMs,
  resolveScopeGuardTarget,
  saveDecisionRecallWorldbookConfig,
  setGlobalBuildBadgeVisible,
  stopChronicleAutoCompression,
  unbindUiBridge,
  validateHttpEndpoint,
  waitForHostReady,
  writeSectionToSettings,
} from '@ui-bridge';

function createSampleSheet(overrides: Partial<TableSheet> = {}): TableSheet {
  return {
    uid: 'sheet_characters',
    name: 'Characters',
    content: [
      ['row_id', 'Name', 'Secret'],
      ['1', 'Alice', 'hidden-note'],
    ],
    sourceData: {
      note: '',
      initNode: '',
      deleteNode: '',
      updateNode: '',
      insertNode: '',
      ddl: 'CREATE TABLE characters (row_id INTEGER PRIMARY KEY, name TEXT, secret TEXT)',
    },
    updateConfig: {
      uiSentinel: -1,
      contextDepth: -1,
      updateFrequency: -1,
      batchSize: -1,
      skipFloors: -1,
    },
    exportConfig: {
      enabled: false,
      splitByRow: false,
      entryName: '',
      entryType: '',
      keywords: '',
      preventRecursion: false,
      injectionTemplate: '',
      extraIndexEnabled: false,
      extraIndexEntryName: '',
      extraIndexColumns: [],
      extraIndexColumnModes: {},
      extraIndexInjectionTemplate: '',
      entryPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
      extraIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
      fixedEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
      fixedIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
    },
    orderNo: 0,
    ...overrides,
  };
}

function createTestHostWindow(chatId = 'ui-bridge-chat'): Record<string, unknown> {
  const store: Record<string, unknown> = {};
  return {
    SillyTavern: {
      getContext: () => ({
        chat: [],
        chatId,
        extensionSettings: store,
        eventSource: { on: () => {}, removeListener: () => {}, emit: () => {} },
        eventTypes: {
          CHAT_CHANGED: 'chat_id_changed',
          MAIN_API_CHANGED: 'apiChanged',
          GENERATION_AFTER_COMMANDS: 'gac',
          CHAT_COMPLETION_SETTINGS_READY: 'ccsr',
          GENERATE_AFTER_DATA: 'gad',
        },
        saveSettingsDebounced: () => {},
        saveChat: async () => {},
      }),
    },
  };
}

describe('ui-bridge constants', () => {
  it('exposes canonical constants and provider labels', () => {
    expect(ACU_HOST_SURFACE_CLASS).toBe('acu-host-surface');
    expect(ACU_V2_STORAGE_KEY).toBe('acu_v2_ui_state');
    expect(ACU_INSTANCE_FLAG).toBe('__ACU_STAR_DB_III_LOADED__');
    expect(TT_MOBILE_SURFACE_ATTR).toBe('data-tt-mobile-surface');
    expect(DEFAULT_AUTO_UPDATE_FREQUENCY).toBe(1);
    expect(DEFAULT_AUTO_UPDATE_THRESHOLD).toBe(3);
    expect(DEFAULT_AUTO_UPDATE_TOKEN_THRESHOLD).toBe(500);
    expect(DEFAULT_TABLE_FILL_MIN_RESPONSE_LENGTH).toBe(500);
    expect(DECISION_PROVIDER_LABELS.openrouter).toBe('OpenRouter');
    expect(DECISION_RECALL_PROVIDER_LABELS.aihubmix).toBe('AIHubMix');
    expect(SUPPORT_CUSTOM_API_FORMAT_OPTIONS.length).toBeGreaterThanOrEqual(5);
  });

  it('applies TT mobile surface attribute safely', () => {
    expect(applyTtMobileSurface(null)).toBe(false);
    const el = document.createElement('div');
    expect(applyTtMobileSurface(el)).toBe(true);
    expect(el.getAttribute(TT_MOBILE_SURFACE_ATTR)).toBe(TT_MOBILE_SURFACE.FullscreenWindow);
    expect(applyTtMobileSurface(el, TT_MOBILE_SURFACE.Backdrop)).toBe(true);
    expect(el.getAttribute(TT_MOBILE_SURFACE_ATTR)).toBe('backdrop');
  });
});

describe('UiLogBuffer', () => {
  it('maintains bounded ring buffer, debug gate, subscriptions, and secret masking', () => {
    const buffer = new UiLogBuffer({ capacity: 3, clock: { now: () => 1234 } });
    const received: string[] = [];
    const unsub = buffer.subscribe(entry => received.push(entry.message));

    expect(buffer.isDebugEnabled()).toBe(false);
    buffer.debug('hidden-debug');
    expect(buffer.getCount()).toBe(0);

    buffer.setDebugEnabled(true);
    expect(buffer.isDebugEnabled()).toBe(true);
    buffer.debug('d1');
    buffer.info('i1', { apiKey: 'sk-1234567890abcdef1234' });
    buffer.warn('w1');
    buffer.error('e1', 'Bearer sk-9999999999abcdef9999');

    // warnCaptureEnabled=false suppresses warn when debugEnabled=false
    const warnGated = new UiLogBuffer({ capacity: 10 });
    warnGated.setWarnCaptureEnabled(false);
    warnGated.warn('suppressed-warn');
    expect(warnGated.getCount()).toBe(0);
    warnGated.setDebugEnabled(true);
    warnGated.warn('debug-session-warn');
    expect(warnGated.getCount()).toBe(1);
    warnGated.setDebugEnabled(false);
    warnGated.setWarnCaptureEnabled(true);
    warnGated.warn('enabled-warn');
    expect(warnGated.getCount()).toBe(2);

    // Ring capacity is 3 -> d1 evicted
    const entries = buffer.getEntries();
    expect(entries.map(e => e.message)).toEqual(['i1', 'w1', 'e1']);
    expect(entries[0]?.detail).toContain('"apiKey":"***"');
    expect(entries[0]?.detail).not.toContain('sk-1234567890abcdef1234');
    expect(entries[2]?.detail).toContain('Bearer ***');
    expect(entries[0]?.timestamp).toBe(1234);
    expect(received).toEqual(['d1', 'i1', 'w1', 'e1']);

    expect(maskSensitiveLogText('Authorization: Bearer supersecret123456')).toContain('***');

    unsub();
    buffer.info('after-unsub');
    expect(received).toHaveLength(4);

    const clearSpy = vi.fn();
    buffer.subscribeToClear(clearSpy);
    buffer.clear();
    expect(buffer.getCount()).toBe(0);
    expect(buffer.getEntries()).toEqual([]);
    expect(clearSpy).toHaveBeenCalledTimes(1);

    const logger = createUiLogger(buffer);
    logger.warn('via-logger');
    expect(buffer.getEntries()[0]?.message).toBe('via-logger');
  });
});

describe('UiSurfaceRegistry & host-surface helpers', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('delegates toast to registered handler and falls back to styled DOM toast', () => {
    const registry = new UiSurfaceRegistry();
    const showToastSpy = vi.fn();
    const unreg = registry.register({ showToast: showToastSpy });

    expect(registry.showToast({ kind: 'success', text: 'saved' })).toBe(true);
    expect(showToastSpy).toHaveBeenCalledWith({ kind: 'success', text: 'saved' });

    unreg();
    expect(registry.getHandler()).toBeNull();

    // DOM fallback
    expect(registry.showToast({ kind: 'info', text: 'fallback toast', durationMs: 0 }, document)).toBe(true);
    const toastContainer = document.getElementById('acu-host-toast-container');
    expect(toastContainer?.getAttribute(TT_MOBILE_SURFACE_ATTR)).toBe(TT_MOBILE_SURFACE.Backdrop);
    const toastEl = document.querySelector(`.acu-toast.${ACU_HOST_SURFACE_CLASS}`);
    expect(toastEl).not.toBeNull();
    expect(toastEl?.textContent).toContain('fallback toast');
  });

  it('installs and toggles build badge visibility', () => {
    expect(installGlobalBuildBadge(document, 'test-stamp')).toBe(true);
    const badge = document.getElementById(BUILD_BADGE_ELEMENT_ID);
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toBe('UnbirthDB·test-stamp');
    expect(badge?.style.display).toBe('none');

    setGlobalBuildBadgeVisible(true, document);
    expect(badge?.style.display).toBe('');

    setGlobalBuildBadgeVisible(false, document);
    expect(badge?.style.display).toBe('none');
  });

  it('detects Tauri runtime and awaits host readiness cleanly', async () => {
    expect(isTauriRuntime({})).toBe(false);
    expect(isTauriRuntime({ __TAURITAVERN__: {} })).toBe(true);

    const stWindow = createTestHostWindow('ready-chat');
    expect(await waitForHostReady(stWindow, 200)).toBe(true);

    const notReadyWindow: Record<string, unknown> = {};
    expect(await waitForHostReady(notReadyWindow, 50)).toBe(false);

    const ttWindow = {
      ...createTestHostWindow('tt-chat'),
      __TAURITAVERN__: {
        ready: new Promise<void>(resolve => setTimeout(resolve, 10)),
      },
    };
    expect(await waitForHostReady(ttWindow, 500)).toBe(true);
  });

  it('classifies global error origin accurately', () => {
    const ownUrl = 'https://host.local/extensions/unbirthdb/index.js';
    const ownStack = 'Error: boom\n    at foo (https://host.local/extensions/unbirthdb/index.js?v=2:12:4)';
    const foreignStack = 'Error: other\n    at bar (https://host.local/scripts/core.js:99:1)';
    expect(classifyErrorOrigin(ownStack, ownUrl)).toBe('own');
    expect(classifyErrorOrigin(foreignStack, ownUrl)).toBe('foreign');
    expect(classifyErrorOrigin('Error: no stack', ownUrl)).toBe('unknown');
  });
});

describe('runtime-context & v3-facades', () => {
  afterEach(() => {
    unbindUiBridge();
  });

  it('binds/unbinds bridge, notifies fill-run-ended listeners, and reads/writes settings sections', async () => {
    expect(getUiBridge()).toBeNull();
    expect(() => requireUiBridge()).toThrow();
    expect(getCurrentChatId()).toBe('');
    expect(readSectionFromSettings('customKey', 'default')).toBe('default');
    expect(await writeSectionToSettings('customKey', () => 'next', 'default')).toBe(false);

    // Headless fallback buffer works when unbound
    const headlessBuffer = getUiLogBuffer();
    expect(headlessBuffer).toBeInstanceOf(UiLogBuffer);
    getUiLogger().info('headless-msg');
    expect(headlessBuffer.getEntries().some(e => e.message === 'headless-msg')).toBe(true);

    const win = createTestHostWindow('bound-chat-1');
    const runtime = createUdbAppRuntime({
      getWindow: () => win,
      mountGlobalApi: false,
      logger: NOOP_LOGGER,
    });
    await runtime.start();

    const binding = bindUiBridge(runtime);
    expect(requireUiBridge()).toBe(binding);
    expect(getCurrentChatId()).toBe('bound-chat-1');

    const badListener = vi.fn(() => {
      throw new Error('listener boom');
    });
    const goodListener = vi.fn();
    const offBad = onTableFillRunEnded(badListener);
    const offGood = onTableFillRunEnded(goodListener);
    notifyTableFillRunEnded();
    expect(badListener).toHaveBeenCalledTimes(1);
    expect(goodListener).toHaveBeenCalledTimes(1);
    offBad();
    offGood();
    notifyTableFillRunEnded();
    expect(goodListener).toHaveBeenCalledTimes(1);

    // Settings section write/read round-trip
    expect(await writeSectionToSettings('tokenSavings', () => ({
      enabled: true,
      autoChronicle: true,
      concurrency: 4,
      compressionPreset: 'fast',
      auditPreset: 'strict',
    }), {
      enabled: false,
      autoChronicle: false,
      concurrency: 2,
      compressionPreset: '',
      auditPreset: '',
    })).toBe(true);

    const ts = readTokenSavingsSettings();
    expect(ts).toEqual({
      enabled: true,
      autoChronicle: true,
      concurrency: 4,
      compressionPreset: 'fast',
      auditPreset: 'strict',
    });

    // stopChronicleAutoCompression delegates safely
    const stopSpy = vi.spyOn(runtime.services.optimization, 'stopAutoCompression');
    stopChronicleAutoCompression();
    expect(stopSpy).toHaveBeenCalledTimes(1);

    // Decision recall facade checks
    expect(isDecisionRecallStandaloneActive({ enabled: true, mode: 'standalone' })).toBe(true);
    expect(isDecisionRecallStandaloneActive({ enabled: true, mode: 'plot_task' })).toBe(false);
    expect(normalizeDecisionRecallSettings({ recallCount: 15 }).maxRecallCount).toBe(15);
    expect(resolveDecisionRecallTotalTimeoutMs(3)).toBe(270_000);

    // Visualizer source revision includes chatId and updates deterministically
    const rev1 = readVisualizerSourceRevision();
    expect(rev1).toContain('bound-chat-1::');

    unbindUiBridge();
    expect(getUiBridge()).toBeNull();
    expect(readVisualizerSourceRevision()).toBe('::#0');
    await runtime.dispose();
  });

  it('provides accurate opencodeGoUsageUrl, assertSafeHttpEndpoint, DDL/scope facades, and column projection', () => {
    expect(opencodeGoUsageUrl('https://opencode.ai/zen/go/v1/chat/completions')).toBe(
      'https://opencode.ai/inference/go/v1/usage',
    );
    expect(opencodeGoUsageUrl('https://api.openai.com/v1/chat/completions')).toBeNull();
    expect(opencodeGoUsageUrl('http://opencode.ai/zen/go/v1/chat/completions')).toBeNull();

    expect(() => assertSafeHttpEndpoint('https://api.example.com/v1')).not.toThrow();
    expect(() => assertSafeHttpEndpoint('http://localhost:8080/v1')).not.toThrow();
    expect(() => assertSafeHttpEndpoint('/api/relative')).not.toThrow();
    // W7-E LAN relaxation: plain http:// and LAN private hosts are allowed.
    expect(() => assertSafeHttpEndpoint('http://api.example.com/v1')).not.toThrow();
    expect(() => assertSafeHttpEndpoint('https://192.168.1.5/v1')).not.toThrow();
    expect(() => assertSafeHttpEndpoint('javascript:alert(1)')).toThrow();
    expect(validateHttpEndpoint('https://api.example.com/v1').valid).toBe(true);
    expect(validateHttpEndpoint('ftp://example.com').valid).toBe(false);

    expect(SCOPE_GUARD_TARGET_KEYS).toContain('fill');
    expect(resolveScopeGuardTarget('table-fill')).toBe('fill');
    expect(resolveScopeGuardTarget('cont-abc')).toBe('continuation');
    expect(resolveScopeGuardTarget('unknown')).toBeNull();

    expect(parseDDLColumnNames('CREATE TABLE t (row_id INTEGER PRIMARY KEY, name TEXT)')).toEqual([
      'row_id',
      'name',
    ]);

    const visibleSheet = createSampleSheet();
    const proj1 = getSheetColumnProjection(visibleSheet);
    expect(proj1.columns).toHaveLength(3);
    expect(proj1.visibleColumns).toHaveLength(3);

    const hiddenSheet = createSampleSheet({
      sourceData: {
        ...visibleSheet.sourceData,
        hiddenPhysicalColumns: ['secret'],
      },
    });
    const proj2 = getSheetColumnProjection(hiddenSheet);
    expect(proj2.visibleColumns.map(c => c.physicalName)).toEqual(['row_id', 'name']);
    expect(proj2.visibleColumns.map(c => c.sourceIndex)).toEqual([0, 1]);

    expect(() => getSheetColumnProjection(createSampleSheet({
      sourceData: {
        ...visibleSheet.sourceData,
        hiddenPhysicalColumns: ['row_id'],
      },
    }))).toThrow();

    expect(() => getSheetColumnProjection(createSampleSheet({
      sourceData: {
        ...visibleSheet.sourceData,
        hiddenPhysicalColumns: ['does_not_exist'],
      },
    }))).toThrow();

    expect(() => getSheetColumnProjection(createSampleSheet({
      sourceData: {
        ...visibleSheet.sourceData,
        hiddenPhysicalColumns: ['name', 'NAME'],
      },
    }))).toThrow();
  });

  it('merges concurrent writeSectionToSettings subfield updates without lost updates', async () => {
    const win = createTestHostWindow('concurrent-section-chat');
    const runtime = createUdbAppRuntime({
      getWindow: () => win,
      mountGlobalApi: false,
      logger: NOOP_LOGGER,
    });
    await runtime.start();
    bindUiBridge(runtime);

    try {
      await Promise.all([
        writeSectionToSettings<Record<string, unknown>>('mergedCfg', cur => ({ ...cur, a: 1 }), {}),
        writeSectionToSettings<Record<string, unknown>>('mergedCfg', cur => ({ ...cur, b: 2 }), {}),
      ]);
      expect(readSectionFromSettings<Record<string, unknown>>('mergedCfg', {})).toEqual({
        a: 1,
        b: 2,
      });
    } finally {
      unbindUiBridge();
      await runtime.dispose();
    }
  });

  it('aligns readFeatureGateSettings and keys decisionRecallWorldbookConfig by character with legacy chatId fallback', async () => {
    let activeChatId = 'chat-A';
    let activeAvatar = 'char-A.png';
    const store: Record<string, unknown> = {};
    const win: Record<string, unknown> = {
      SillyTavern: {
        getContext: () => ({
          chat: [],
          get chatId() {
            return activeChatId;
          },
          characterId: 0,
          characters: [{ avatar: activeAvatar, name: 'Test' }],
          extensionSettings: store,
          eventSource: { on: () => {}, removeListener: () => {}, emit: () => {} },
          eventTypes: {
            CHAT_CHANGED: 'chat_id_changed',
            MAIN_API_CHANGED: 'apiChanged',
            GENERATION_AFTER_COMMANDS: 'gac',
            CHAT_COMPLETION_SETTINGS_READY: 'ccsr',
            GENERATE_AFTER_DATA: 'gad',
          },
          saveSettingsDebounced: () => {},
          saveChat: async () => {},
        }),
      },
    };
    const runtime = createUdbAppRuntime({
      getWindow: () => win,
      mountGlobalApi: false,
      logger: NOOP_LOGGER,
    });
    await runtime.start();
    bindUiBridge(runtime);

    try {
      await runtime.services.settings.withWrite(draft => {
        draft.globalMeta.summaryVectorIndexModeGlobal = false;
        draft.profiles['']!.sections['summaryVectorIndexModeDefault'] = true;
        draft.profiles['']!.sections['continuationPageEnabled'] = true;
        draft.profiles['']!.sections['continuationSettings'] = { enabled: false };
      });
      const gates = readFeatureGateSettings();
      expect(gates.continuationPageEnabled).toBe(false);
      expect(gates.summaryVectorIndexModeDefault).toBe(false);

      // Reading must NOT trigger hidden write to characterSettings
      const cfgA = getCurrentDecisionRecallWorldbookConfig();
      expect(cfgA).toEqual({ source: 'active', manualSelection: [], enabledEntries: {} });
      expect(readSectionFromSettings<unknown>('characterSettings', undefined)).toBeUndefined();

      await saveDecisionRecallWorldbookConfig({
        source: 'manual',
        manualSelection: ['BookA'],
        enabledEntries: { BookA: [1, 2] },
      });

      // Same character across a different chat shares its character-scoped config
      activeChatId = 'chat-A2';
      expect(getCurrentDecisionRecallWorldbookConfig()).toEqual({
        source: 'manual',
        manualSelection: ['BookA'],
        enabledEntries: { BookA: [1, 2] },
      });

      // Different character must not leak char-A's config
      activeAvatar = 'char-B.png';
      activeChatId = 'chat-B';
      expect(getCurrentDecisionRecallWorldbookConfig()).toEqual({
        source: 'active',
        manualSelection: [],
        enabledEntries: {},
      });

      // Legacy chatId entry serves as read-only fallback when character key is absent
      await runtime.services.settings.withWrite(draft => {
        draft.profiles['']!.sections['characterSettings'] = {
          ...(draft.profiles['']!.sections['characterSettings'] as Record<string, unknown>),
          'legacy-chat-C': {
            decisionRecallWorldbookConfig: {
              source: 'character',
              manualSelection: ['LegacyBook'],
              enabledEntries: { LegacyBook: [9] },
            },
          },
        };
      });
      activeAvatar = 'char-C.png';
      activeChatId = 'legacy-chat-C';
      expect(getCurrentDecisionRecallWorldbookConfig()).toEqual({
        source: 'character',
        manualSelection: ['LegacyBook'],
        enabledEntries: { LegacyBook: [9] },
      });
    } finally {
      unbindUiBridge();
      await runtime.dispose();
    }
  });
});
