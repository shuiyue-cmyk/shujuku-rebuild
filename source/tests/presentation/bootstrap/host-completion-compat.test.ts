import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SillyTavernAPI_Type } from '../../../src/shared/host-api';

const state = vi.hoisted(() => ({
  approvals: [] as { bookName: string; uid: number }[],
  blocked: vi.fn(async () => new Set<string>()),
  render: vi.fn((text: string) => text.replace('{[city]}', '北城')),
  settings: { promptTemplateSettings: { enabled: true } },
}));

vi.mock('../../../src/service/runtime/helpers-remaining', () => ({
  createPromptTemplateProcessor_ACU: () => state.render,
  resolveBlockedTextCompletionWorldbookEntries_ACU: state.blocked,
}));
vi.mock('../../../src/service/runtime/state-manager', () => ({
  get pendingFinalGenerationGreenlights_ACU() { return state.approvals; },
  settings_ACU: state.settings,
}));

import { installHostCompletionCompatibility_ACU } from '../../../src/presentation/bootstrap/host-completion-compat';

function createHost(mode = 'openai') {
  const listeners = new Map<string, (...args: any[]) => unknown>();
  const on = (event: string, listener: (...args: any[]) => unknown) => { listeners.set(event, listener); };
  const host = {
    mainApi: mode,
    chat: [{ is_user: true, mes: '往北走' }],
    groupId: null as string | null,
    getTokenCountAsync: vi.fn(async (text: string) => text.length),
    eventSource: { makeLast: on, on },
    eventTypes: {
      GENERATE_AFTER_DATA: 'afterData',
      MAIN_API_CHANGED: 'mode',
      WORLDINFO_SCAN_DONE: 'worldbooks',
      GROUP_WRAPPER_STARTED: 'groupStart',
      GROUP_WRAPPER_FINISHED: 'groupEnd',
    },
  };
  const abort = vi.fn();
  const stop = vi.fn((_message, abortHost?: (immediate: boolean) => void) => abortHost?.(true));
  const notify = vi.fn();
  const bridge = installHostCompletionCompatibility_ACU(host as unknown as SillyTavernAPI_Type, stop, notify)!;
  const emit = async (event: string, ...args: any[]) => listeners.get(event)?.(...args);
  const changeMode = async (mode: string) => { host.mainApi = mode; await emit('mode', { apiId: mode }); };
  const prepare = (type = 'normal', budget = 1_000) => (globalThis as any).unbirthDBPrepareCompletion([], budget, abort, type);
  const begin = (type = 'normal') => bridge.begin(type, () => true);
  return { host, begin, stop, notify, prepare, emit, changeMode, abort };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.approvals = [];
  state.blocked.mockResolvedValue(new Set());
  state.settings.promptTemplateSettings.enabled = true;
});

describe('正文补全切换', () => {
  it('切换至文本只展开本轮主提示词和负面提示词，切回后沿用聊天路径', async () => {
    const runtime = createHost();
    const chatPayload = { prompt: [{ role: 'user', content: '{[city]}' }] };
    runtime.begin();
    await runtime.prepare();
    await runtime.emit('afterData', chatPayload, false);
    await runtime.changeMode('textgenerationwebui');
    runtime.begin();
    await runtime.prepare();
    const textPayload = { type: 'normal', prompt: '### User\n{[city]}\n### Assistant\n', negative_prompt: '不要去{[city]}', stop: ['### User'] };
    await runtime.emit('afterData', textPayload, false);
    expect(textPayload).toEqual({ type: 'normal', prompt: '### User\n北城\n### Assistant\n', negative_prompt: '不要去北城', stop: ['### User'] });
    await runtime.changeMode('openai');
    runtime.begin();
    await runtime.prepare();
    await runtime.emit('afterData', chatPayload, false);
    expect(chatPayload.prompt[0].content).toBe('{[city]}');
    expect(state.render).toHaveBeenCalledTimes(2);
    expect(runtime.stop).not.toHaveBeenCalled();
  });

  it('按世界书与条目身份过滤实际生成，保留另一册同编号条目和预览', async () => {
    const runtime = createHost('textgenerationwebui');
    runtime.begin();
    state.approvals = [{ bookName: '城市', uid: 2 }];
    state.blocked.mockResolvedValue(new Set(['城市\u00001']));
    await runtime.prepare();
    expect(state.blocked).toHaveBeenCalledWith(state.approvals);
    const entries = new Map([
      ['城市.1', { world: '城市', uid: 1 }],
      ['城市.2', { world: '城市', uid: 2 }],
      ['人物.1', { world: '人物', uid: 1 }],
    ]);
    await runtime.emit('worldbooks', { trigger: 'normal', isDryRun: true, isFinal: true, activated: { entries } });
    await runtime.emit('worldbooks', { trigger: 'quiet', isDryRun: false, isFinal: true, activated: { entries } });
    expect(entries.size).toBe(3);
    await runtime.emit('worldbooks', { trigger: 'normal', isDryRun: false, isFinal: true, activated: { entries } });
    expect([...entries.keys()]).toEqual(['城市.2', '人物.1']);
    const preview = { prompt: '{[city]}' };
    await runtime.emit('afterData', preview, true);
    await runtime.emit('afterData', { type: 'quiet', prompt: '{[city]}' }, false);
    expect(preview.prompt).toBe('{[city]}');
    expect(state.render).not.toHaveBeenCalled();
  });

  it('同一用户楼层重新生成可以沿用放行，下一条消息不能沿用', async () => {
    const runtime = createHost();
    runtime.begin();
    state.approvals = [{ bookName: '城市', uid: 2 }];
    await runtime.prepare();
    await runtime.emit('afterData', { prompt: [] }, false);
    await runtime.changeMode('textgenerationwebui');
    runtime.begin('regenerate');
    await runtime.prepare('regenerate');
    expect(state.blocked).toHaveBeenLastCalledWith(state.approvals);
    await runtime.emit('afterData', { type: 'regenerate', prompt: '已通过南门' }, false);
    runtime.host.chat.push({ is_user: true, mes: '然后呢' });
    runtime.begin();
    await runtime.prepare();
    expect(state.blocked).toHaveBeenLastCalledWith([]);
  });

  it('准备期间切出再切回会终止旧轮；模型请求交接后切换不停止已发的那轮', async () => {
    const runtime = createHost();
    const changed = runtime.begin();
    await runtime.changeMode('textgenerationwebui');
    await runtime.changeMode('openai');
    expect(changed?.modeChanged()).toBe(true);
    expect(changed?.signal.aborted).toBe(true);
    expect(runtime.notify).toHaveBeenCalledTimes(1);
    await runtime.prepare();
    expect(runtime.abort).toHaveBeenCalledWith(true);
    runtime.begin();
    await runtime.prepare();
    await runtime.emit('afterData', { prompt: [] }, false);
    await runtime.changeMode('textgenerationwebui');
    expect(runtime.stop).toHaveBeenCalledTimes(1);
  });

  it('展开导致超限时停止原轮并保留原始请求', async () => {
    const runtime = createHost('textgenerationwebui');
    runtime.host.getTokenCountAsync.mockImplementation(async text => text.includes('北城') ? 101 : 90);
    runtime.begin();
    await runtime.prepare('normal', 100);
    const payload = { type: 'normal', prompt: '{[city]}' };
    await runtime.emit('afterData', payload, false);
    expect(runtime.stop).toHaveBeenCalledWith(expect.stringContaining('上下文上限'));
    expect(payload.prompt).toBe('{[city]}');
  });
});
