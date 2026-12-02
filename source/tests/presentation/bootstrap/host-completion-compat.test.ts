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
      WORLDINFO_ENTRIES_LOADED: 'worldbooks',
      GROUP_WRAPPER_STARTED: 'groupStart',
      GROUP_WRAPPER_FINISHED: 'groupEnd',
    },
  };
  const abort = vi.fn();
  const queueController = new AbortController();
  const stop = vi.fn((_message, abortHost?: (immediate: boolean) => void, stopQueue?: boolean) => {
    abortHost?.(true);
    if (stopQueue) queueController.abort();
  });
  const notify = vi.fn();
  const bridge = installHostCompletionCompatibility_ACU(host as unknown as SillyTavernAPI_Type, stop, notify)!;
  const emit = async (event: string, ...args: any[]) => listeners.get(event)?.(...args);
  const changeMode = async (mode: string) => { host.mainApi = mode; await emit('mode', { apiId: mode }); };
  const prepare = (type = 'normal', budget = 1_000) => (globalThis as any).unbirthDBPrepareCompletion([], budget, abort, type);
  const begin = (type = 'normal') => bridge.begin(type, () => true);
  return { host, begin, stop, notify, prepare, emit, changeMode, abort, queueController };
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

  it('在宿主扫描前过滤四种来源，保留不同册同编号的条目', async () => {
    const runtime = createHost('textgenerationwebui');
    const blocked = { world: '城市', uid: 1 };
    const allowed = { world: '城市', uid: 2 };
    const sameUid = { world: '人物', uid: 1 };
    const preview = { characterLore: [blocked, allowed] };
    await runtime.emit('worldbooks', preview);
    expect(preview.characterLore).toEqual([blocked, allowed]);
    runtime.begin();
    state.approvals = [{ bookName: '城市', uid: 2 }];
    state.blocked.mockResolvedValue(new Set(['城市\u00001']));
    await runtime.prepare();
    expect(state.blocked).toHaveBeenCalledWith(state.approvals);
    const books = {
      globalLore: [blocked], characterLore: [blocked, allowed], chatLore: [blocked], personaLore: [sameUid, blocked],
    };
    await runtime.emit('worldbooks', books);
    expect(books).toEqual({ globalLore: [], characterLore: [allowed], chatLore: [], personaLore: [sameUid] });
    const previewRequest = { prompt: '{[city]}' };
    await runtime.emit('afterData', previewRequest, true);
    await runtime.emit('afterData', { type: 'quiet', prompt: '{[city]}' }, false);
    expect(previewRequest.prompt).toBe('{[city]}');
    expect(state.render).not.toHaveBeenCalled();
  });

  it('读取接管记录失败或宿主没有执行扫描前过滤时停发', async () => {
    const runtime = createHost('textgenerationwebui');
    state.blocked.mockRejectedValueOnce(new Error('读取接管记录失败'));
    runtime.begin();
    await runtime.prepare();
    expect(runtime.abort).toHaveBeenCalledWith(true);
    expect(runtime.stop).toHaveBeenCalledWith(expect.stringContaining('放行范围'), expect.any(Function), false);

    state.blocked.mockResolvedValueOnce(new Set(['城市\u00001']));
    runtime.begin();
    await runtime.prepare();
    await runtime.emit('afterData', { type: 'normal', prompt: '{[city]}' }, false);
    expect(runtime.stop).toHaveBeenLastCalledWith(expect.stringContaining('放行范围'), undefined, false);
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

  it('群聊重生成使用宿主的 normal 类型，同一用户楼沿用放行，新用户楼不沿用', async () => {
    const runtime = createHost('textgenerationwebui');
    runtime.host.groupId = '第一组';
    const batch = { selected_group: '第一组', type: 'normal' };
    const approvals = [{ bookName: '城市', uid: 2 }];
    const runMember = async () => {
      runtime.begin();
      await runtime.prepare();
      await runtime.emit('afterData', { type: 'normal', prompt: '正文' }, false);
    };

    runtime.begin();
    state.approvals = approvals;
    await runtime.emit('groupStart', batch);
    await runMember();
    expect(state.blocked).toHaveBeenLastCalledWith(approvals);
    await runtime.emit('groupEnd', batch);

    await runtime.emit('groupStart', batch);
    await runMember();
    expect(state.blocked).toHaveBeenLastCalledWith(approvals);
    await runtime.emit('groupEnd', batch);

    await runtime.emit('groupStart', batch);
    runtime.host.chat.push({ is_user: true, mes: '新的一轮' });
    await runMember();
    expect(state.blocked).toHaveBeenLastCalledWith([]);
  });

  it('群聊成员准备时切换模式会中止成员和整组，迟到的成员也会被拦截', async () => {
    const runtime = createHost('textgenerationwebui');
    runtime.host.groupId = '第一组';
    const batch = { selected_group: '第一组', type: 'normal' };
    await runtime.emit('groupStart', batch);
    runtime.begin();
    await runtime.changeMode('openai');
    await runtime.prepare();
    expect(runtime.abort).toHaveBeenCalledTimes(1);
    expect(runtime.queueController.signal.aborted).toBe(true);
    expect(runtime.notify).toHaveBeenCalledTimes(1);

    runtime.begin();
    await runtime.prepare();
    expect(runtime.abort).toHaveBeenCalledTimes(2);
    await runtime.emit('groupEnd', batch);
    await runtime.emit('groupStart', batch);
    runtime.begin();
    await runtime.prepare();
    expect(runtime.abort).toHaveBeenCalledTimes(2);
  });

  it('群聊在已发送的请求之后切出再切回，会拦截下一位成员', async () => {
    const runtime = createHost('textgenerationwebui');
    runtime.host.groupId = '第一组';
    await runtime.emit('groupStart', { selected_group: '第一组', type: 'normal' });
    runtime.begin();
    await runtime.prepare();
    await runtime.emit('afterData', { type: 'normal', prompt: '正文' }, false);
    await runtime.changeMode('openai');
    await runtime.changeMode('textgenerationwebui');
    expect(runtime.stop).not.toHaveBeenCalled();

    runtime.begin();
    await runtime.prepare();
    expect(runtime.queueController.signal.aborted).toBe(true);
    expect(runtime.stop).toHaveBeenCalledWith(expect.stringContaining('已切换'), expect.any(Function), true);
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
    expect(runtime.stop).toHaveBeenCalledWith(expect.stringContaining('上下文上限'), undefined, false);
    expect(payload.prompt).toBe('{[city]}');
  });

  it.each(['openrouter', 'generic', 'vllm', 'featherless', 'infermaticai', 'togetherai', 'ollama'])(
    '%s 后端丢弃的负面提示词不展开也不计入上下文长度',
    async api_type => {
      const runtime = createHost('textgenerationwebui');
      runtime.begin();
      await runtime.prepare('normal', 4);
      const payload = { type: 'normal', api_type, prompt: '{[city]}', negative_prompt: '很长的负面提示词 {[city]}' };
      await runtime.emit('afterData', payload, false);
      expect(payload.prompt).toBe('北城');
      expect(payload.negative_prompt).toBe('很长的负面提示词 {[city]}');
      expect(runtime.host.getTokenCountAsync).toHaveBeenCalledTimes(1);
      expect(runtime.stop).not.toHaveBeenCalled();
    },
  );

  it('会发送负面提示词的后端仍检查展开后的负面上下文长度', async () => {
    const runtime = createHost('textgenerationwebui');
    runtime.host.getTokenCountAsync.mockImplementation(async text => text.includes('北城') ? 101 : 90);
    runtime.begin();
    await runtime.prepare('normal', 100);
    await runtime.emit('afterData', { type: 'normal', api_type: 'ooba', prompt: '普通正文', negative_prompt: '{[city]}' }, false);
    expect(runtime.stop).toHaveBeenCalledWith(expect.stringContaining('上下文上限'), undefined, false);
  });
});
