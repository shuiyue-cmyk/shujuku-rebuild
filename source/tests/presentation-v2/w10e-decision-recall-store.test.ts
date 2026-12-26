// @vitest-environment jsdom
/**
 * W10-E Wave 10: decision-recall store remediation (PW-17 endpoint errors,
 * PW-23 strict OpenRouter decisions filter + all-zero free pricing).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { NOOP_LOGGER } from '../../src/core/contracts';
import { createUdbAppRuntime } from '../../src/app/runtime';
import { bindUiBridge, unbindUiBridge } from '../../src/ui-bridge';
import { useDialogStore } from '../../src/presentation-v2/stores/dialog-store';
import {
  formatDecisionRecallTestOutput_ACU,
  useDecisionRecallStore,
} from '../../src/presentation-v2/stores/decision-recall-store';

function createHostWindow(chatId = 'w10e-chat'): Record<string, unknown> {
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

describe('W10-E decision recall store (PW-17/PW-23)', () => {
  let activeRuntime: Awaited<ReturnType<typeof createUdbAppRuntime>> | null = null;

  beforeEach(() => {
    setActivePinia(createPinia());
    try { localStorage.clear(); } catch { /* jsdom always provides it */ }
    useDialogStore().__resetForTests();
  });

  afterEach(async () => {
    useDialogStore().__resetForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    unbindUiBridge();
    if (activeRuntime) {
      await activeRuntime.dispose();
      activeRuntime = null;
    }
    setActivePinia(createPinia());
  });

  async function setupRuntime(): Promise<void> {
    const win = createHostWindow();
    const runtime = createUdbAppRuntime({
      getWindow: () => win,
      mountGlobalApi: false,
      logger: NOOP_LOGGER,
    });
    await runtime.start();
    bindUiBridge(runtime);
    activeRuntime = runtime;
  }

  it('formatter reports missing model/endpoint instead of 漏答 blame', () => {
    const missingModel = formatDecisionRecallTestOutput_ACU({
      status: 'ok',
      candidateSource: 'all',
      candidateCount: 5,
      batchCount: 0,
      missingKey: true,
      missingField: '模型名',
      selected: [{ row: { rowId: 'r10', indexCode: 'AM0010', summary: '最新一条' } }],
      fixed: [{ rowId: 'r10' }],
      scored: [],
    });
    expect(missingModel).toContain('还没填');
    expect(missingModel).toContain('模型名');
    expect(missingModel).not.toContain('漏答');

    const invalid = formatDecisionRecallTestOutput_ACU({
      status: 'ok',
      candidateSource: 'all',
      candidateCount: 5,
      batchCount: 0,
      missingKey: true,
      missingField: '接口地址',
      endpointError: '请把密钥填写在 Key 栏，不要写进接口地址。',
      selected: [{ row: { rowId: 'r10', indexCode: 'AM0010', summary: '最新一条' } }],
      fixed: [{ rowId: 'r10' }],
      scored: [],
    });
    expect(invalid).toContain('接口地址无效');
    expect(invalid).not.toContain('漏答');
  });

  it('loadModels keeps only explicit decisions models and marks only all-zero pricing free', async () => {
    await setupRuntime();
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        data: [
          { id: 'no-modalities', name: 'NoModalities', pricing: { prompt: '0', completion: '0' } },
          { id: 'empty-modalities', name: 'Empty', architecture: { output_modalities: [] }, pricing: { prompt: '0', completion: '0' } },
          { id: 'text-only', name: 'Text', architecture: { output_modalities: ['text'] }, pricing: { prompt: '0', completion: '0' } },
          { id: 'free-decision', name: 'FreeDecision', architecture: { output_modalities: ['decisions'] }, pricing: { prompt: '0', completion: '0' } },
          { id: 'request-fee', name: 'RequestFee', architecture: { output_modalities: ['decisions'] }, pricing: { prompt: '0', completion: '0', request: '0.001' } },
          { id: 'missing-completion', name: 'MissingCompletion', architecture: { output_modalities: ['decisions'] }, pricing: { prompt: '0' } },
        ],
      }),
    })));
    const store = useDecisionRecallStore();
    store.refreshFromSettings();
    await store.patch({ provider: 'openrouter' });
    await store.loadModels();
    expect(store.openrouterModels.map(m => m.id)).toEqual(['free-decision', 'request-fee', 'missing-completion']);
    expect(store.openrouterModels[0]?.free).toBe(true);
    expect(store.openrouterModels[1]?.free).toBe(false);
  });
});
