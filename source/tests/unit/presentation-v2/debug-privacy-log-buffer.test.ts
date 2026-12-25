/**
 * Debug export privacy + log-buffer hardening (W1-F): build-version dot
 * access, rich last-request body, settings snapshot completeness, safe log
 * tags, buffer capacity/clear-history, and remaining redaction gaps.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { NOOP_LOGGER } from '@core/contracts';
import { createUdbAppRuntime } from '@app/runtime';
import {
  DEFAULT_UI_LOG_BUFFER_CAPACITY,
  UiLogBuffer,
  maskSensitiveLogText,
} from '../../../src/ui-bridge/log-buffer';
import { bindUiBridge, getUiApiCallLogStore, unbindUiBridge } from '@ui-bridge';
import { buildDebugExportPayload_ACU } from '../../../src/presentation-v2/composables/useDebugPanel';
import { buildPrivateDebugSections } from '../../../src/presentation-v2/composables/debug-export-privacy';

function createHostWindow(chatId = 'debug-chat'): Record<string, unknown> {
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

describe('UiLogBuffer hardening', () => {
  it('defaults to 50000 capacity', () => {
    expect(DEFAULT_UI_LOG_BUFFER_CAPACITY).toBe(50000);
    const buffer = new UiLogBuffer();
    buffer.info('a');
    buffer.info('b');
    expect(buffer.getCount()).toBe(2);
  });

  it('warn capture defaults off until explicitly enabled', () => {
    const buffer = new UiLogBuffer({ capacity: 10 });
    expect(buffer.isWarnCaptureEnabled()).toBe(false);
    buffer.warn('suppressed');
    expect(buffer.getCount()).toBe(0);
    buffer.setWarnCaptureEnabled(true);
    buffer.warn('kept');
    expect(buffer.getCount()).toBe(1);
  });

  it('retains clear history with caller reason, capped at 20, across clears', () => {
    let now = 100;
    const buffer = new UiLogBuffer({ capacity: 10, clock: { now: () => now } });
    buffer.info('x');
    buffer.clear('logViewer.clearAll');
    now = 200;
    buffer.clear();
    const history = buffer.getClearHistory();
    expect(history).toEqual([
      { at: 100, reason: 'logViewer.clearAll' },
      { at: 200, reason: 'logBuffer.clear' },
    ]);
    for (let i = 0; i < 25; i += 1) buffer.clear(`r${i}`);
    expect(buffer.getClearHistory()).toHaveLength(20);
  });

  it('redacts short Basic/Bearer tokens, parenthesized session headers, and depth-6 nesting', () => {
    expect(maskSensitiveLogText('Authorization: Basic abc')).toContain('Basic ***');
    expect(maskSensitiveLogText('note (x-opencode-session: session-uuid-123) end')).not.toContain('session-uuid-123');
    expect(maskSensitiveLogText('bare Basic xy')).toBe('bare Basic ***');
    const deep6 = { a: { b: { c: { d: { e: { secret: 'sk-PLAINSECRET66666' } } } } } };
    const masked = maskSensitiveLogText(deep6);
    expect(masked).not.toContain('sk-PLAINSECRET66666');
    expect(masked).not.toContain('[Truncated]');
  });
});

describe('debug export payload', () => {
  let runtime: Awaited<ReturnType<typeof createUdbAppRuntime>> | null = null;

  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
    (globalThis as Record<string, unknown>)['__ACU_BUILD_VERSION__'] = '9.9.9-test';
    (globalThis as Record<string, unknown>)['__ACU_BUILD_STAMP__'] = '2026-01-02T03:04:05Z';
    (globalThis as Record<string, unknown>)['__ACU_TAURI_VERSION__'] = '2.4.1';
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    unbindUiBridge();
    delete (globalThis as Record<string, unknown>)['__ACU_BUILD_VERSION__'];
    delete (globalThis as Record<string, unknown>)['__ACU_BUILD_STAMP__'];
    delete (globalThis as Record<string, unknown>)['__ACU_TAURI_VERSION__'];
    delete (globalThis as Record<string, unknown>)['__ACU_DEBUG_LAST_WORLDBOOK__'];
    if (runtime) {
      await runtime.dispose();
      runtime = null;
    }
  });

  it('buildPrivateDebugSections keeps new safe log tags', () => {
    const sections = buildPrivateDebugSections(
      [
        { timestamp: 1, level: 'info', tag: '插件启动', message: 'started' },
        { timestamp: 2, level: 'warn', tag: 'SettingsDomain', message: 'slow' },
        { timestamp: 3, level: 'error', tag: 'HostEventRouter', message: 'failed HTTP 500' },
        { timestamp: 4, level: 'info', tag: '用户自由文本标签', message: 'x' },
      ],
      {},
      null,
      { messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }], stream: true },
      { entryCount: 12, triggeredCount: 3 },
    );
    expect(sections.logs.map(l => l.tag)).toEqual(['插件启动', 'SettingsDomain', 'HostEventRouter', undefined]);
    expect(sections.lastApiBody?.messageCount).toBe(2);
    expect(sections.lastApiBody?.stream).toBe(true);
    expect(sections.worldbookDebug?.entryCount).toBe(12);
  });

  it('payload carries real build/host versions, featurePresetIds+apiPresets, no-role active preset, rich lastApiBody', async () => {
    const win = createHostWindow();
    runtime = createUdbAppRuntime({ getWindow: () => win, mountGlobalApi: false, logger: NOOP_LOGGER });
    await runtime.start();
    bindUiBridge(runtime);
    const settings = runtime.services.settings;
    await settings.withWrite(draft => {
      const profile = draft.profiles['']!;
      profile.featurePresetIds = { table: 'fill-preset', plot: 'plot-preset' };
      profile.activeApiPresetId = 'plot-preset';
      profile.apiPresets = [
        {
          id: 'fill-preset',
          name: 'fill-preset',
          protocol: 'openai',
          endpoint: 'https://fill.example.com/v1',
          apiKey: 'fill-secret-key',
          model: 'fill-model',
          stream: false,
          temperature: 0.7,
          maxTokens: 1000,
          contextLimitTokens: 0,
          maxConcurrency: 0,
          customHeaders: {},
          extraPrompts: { scopeGuardTargets: [], safetyReviewTargets: [] },
          promptPostProcessing: 'strict',
          preserveMultipleSystem: true,
          sendChannel: 'tavern',
        },
        {
          id: 'plot-preset',
          name: 'plot-preset',
          protocol: 'openai',
          endpoint: 'https://plot.example.com/v1',
          apiKey: 'plot-secret-key',
          model: 'plot-model',
          stream: true,
          temperature: 0.9,
          maxTokens: 2000,
          contextLimitTokens: 0,
          maxConcurrency: 0,
          customHeaders: {},
          extraPrompts: { scopeGuardTargets: [], safetyReviewTargets: [] },
          promptPostProcessing: 'strict',
          preserveMultipleSystem: true,
          sendChannel: 'tavern',
        },
      ] as never;
    });

    const logStore = getUiApiCallLogStore();
    const logId = logStore.start({
      channel: 'tavern',
      source: 'fill',
      model: 'plot-model',
      stream: true,
      url: 'https://plot.example.com/v1',
      requestMessages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hello' },
      ],
      requestBody: { messages: [{ role: 'system' }, { role: 'user' }], stream: true, max_tokens: 42 },
    });
    logStore.finish(logId, { status: 'success', responseText: 'done' });

    (globalThis as Record<string, unknown>)['__ACU_DEBUG_LAST_WORLDBOOK__'] = {
      entryCount: 9,
      triggeredCount: 2,
      timestamp: 123,
    };

    const { useDebugPanel } = await import('../../../src/presentation-v2/composables/useDebugPanel');
    const { createApp } = await import('vue');
    const host = document.createElement('div');
    document.body.appendChild(host);
    let panel: ReturnType<typeof useDebugPanel> | null = null;
    const app = createApp({
      setup() {
        panel = useDebugPanel();
        return () => null;
      },
    });
    app.use(createPinia());
    app.mount(host);
    let payload: Record<string, unknown>;
    try {
      panel!.startDebug('full');
      payload = buildDebugExportPayload_ACU([
        { timestamp: Date.now(), level: 'info', tag: 'API预设', message: 'ok' },
      ]) as Record<string, unknown>;
    } finally {
      app.unmount();
      host.remove();
    }
    const meta = payload['meta'] as Record<string, unknown>;
    expect(meta['version']).toBe('9.9.9-test');
    expect(meta['buildStamp']).toBe('2026-01-02T03:04:05Z');
    expect(meta['hostVersion']).toBe('2.4.1');

    const env = payload['env'] as Record<string, unknown>;
    const apiConfig = env['apiConfig'] as Record<string, unknown>;
    // No-role resolution must yield the runtime-active (plot) preset, not the table-role one.
    expect(apiConfig['model']).toBe('plot-model');
    expect(JSON.stringify(payload)).not.toContain('plot-secret-key');

    const lastBody = payload['lastApiBody'] as Record<string, unknown> | null;
    expect(lastBody).not.toBeNull();
    expect(Array.isArray(lastBody?.['messages'])).toBe(true);
    expect((lastBody?.['messages'] as unknown[]).length).toBe(2);
    expect(lastBody?.['stream']).toBe(true);

    const snapshot = payload['settingsSnapshot'] as Record<string, unknown>;
    expect(snapshot['featurePresetIds']).toEqual({ table: 'fill-preset', plot: 'plot-preset' });
    expect(Array.isArray(snapshot['apiPresets'])).toBe(true);
    expect((snapshot['apiPresets'] as unknown[]).length).toBe(2);
    expect(JSON.stringify(snapshot)).not.toContain('fill-secret-key');

    const wb = payload['worldbookDebug'] as Record<string, unknown> | null;
    expect(wb?.['entryCount']).toBe(9);
  });
});
