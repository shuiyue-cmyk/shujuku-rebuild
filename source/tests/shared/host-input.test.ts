import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ jquery: vi.fn(), host: {} as any }));

vi.mock('../../src/shared/host-api', () => ({
  get jQuery_API_ACU() { return h.jquery; },
  get SillyTavern_API_ACU() { return h.host; },
}));

import {
  clickRegenerateButton_ACU,
  clickSendButton_ACU,
  getSendTextareaValue_ACU,
  setSendTextareaValue_ACU,
  triggerHostGenerate_ACU,
} from '../../src/shared/host-input';

describe('host input helpers', () => {
  const textarea = { val: vi.fn(), trigger: vi.fn(), length: 1 };
  const sendButton = { click: vi.fn(), length: 1 };

  beforeEach(() => {
    vi.clearAllMocks();
    h.jquery.mockImplementation((selector: string) => selector === '#send_textarea' ? textarea : sendButton);
  });

  it('读取、写入宿主发送框；无可用原生元素时回落到 jQuery trigger', () => {
    textarea.val.mockReturnValue('原始输入');

    expect(getSendTextareaValue_ACU()).toBe('原始输入');
    expect(setSendTextareaValue_ACU('下一条消息')).toBe(true);

    expect(textarea.val).toHaveBeenCalledWith('下一条消息');
    expect(textarea.trigger).toHaveBeenCalledWith('input');
  });

  it('写入发送框后派发原生 input 事件，宿主原生监听器必须收到', () => {
    const listeners = new Map<string, Array<(e: Event) => void>>();
    const element = {
      dispatchEvent: vi.fn((event: Event) => {
        (listeners.get(event.type) || []).forEach(fn => fn(event));
        return true;
      }),
      addEventListener: vi.fn((type: string, fn: (e: Event) => void) => {
        listeners.set(type, [...(listeners.get(type) || []), fn]);
      }),
      ownerDocument: { defaultView: { Event: class extends Event {} } },
    };
    const jqueryLike = { val: vi.fn(), trigger: vi.fn(), length: 1, 0: element };
    h.jquery.mockImplementation((selector: string) => (selector === '#send_textarea' ? jqueryLike : sendButton));

    const nativeCalls: Event[] = [];
    listeners.set('input', [event => nativeCalls.push(event)]);

    expect(setSendTextareaValue_ACU('清空伪装')).toBe(true);

    expect(element.dispatchEvent, '必须派发原生事件，不能只 jQuery trigger').toHaveBeenCalledTimes(1);
    expect(jqueryLike.trigger, '原生事件 bubbles 已覆盖 jQuery 处理器，再 trigger 会双触发').not.toHaveBeenCalled();
    expect(nativeCalls, '宿主原生 addEventListener("input") 监听器必须被唤起').toHaveLength(1);
    expect(nativeCalls[0].type).toBe('input');
    expect(nativeCalls[0].bubbles, '原生事件须冒泡，jQuery 委托才能收到').toBe(true);
  });

  it('拿不到原生元素时回落到 jQuery trigger，不静默失败', () => {
    const jqueryOnly = { val: vi.fn(), trigger: vi.fn(), length: 1 };
    h.jquery.mockImplementation((selector: string) => (selector === '#send_textarea' ? jqueryOnly : sendButton));

    expect(setSendTextareaValue_ACU('回落路径')).toBe(true);

    expect(jqueryOnly.val).toHaveBeenCalledWith('回落路径');
    expect(jqueryOnly.trigger).toHaveBeenCalledWith('input');
  });

  it('选择器命中空集（length:0）时报不可用且不执行副作用', () => {
    const emptyTextarea = { val: vi.fn(), trigger: vi.fn(), length: 0 };
    const emptyButton = { click: vi.fn(), length: 0 };
    h.jquery.mockImplementation((selector: string) => selector === '#send_textarea' ? emptyTextarea : emptyButton);

    expect(setSendTextareaValue_ACU('消息')).toBe(false);
    expect(emptyTextarea.val).not.toHaveBeenCalled();
    expect(emptyTextarea.trigger).not.toHaveBeenCalled();
    expect(clickSendButton_ACU()).toBe(false);
    expect(emptyButton.click).not.toHaveBeenCalled();
  });

  it('宿主 jQuery 不可用时安全降级', () => {
    h.jquery.mockImplementation(() => { throw new Error('host unavailable'); });

    expect(getSendTextareaValue_ACU()).toBe('');
    expect(() => setSendTextareaValue_ACU('ignored')).not.toThrow();
    expect(() => clickSendButton_ACU()).not.toThrow();
  });

  it('重新生成优先点 #option_regenerate，命中空集才回落 Generate("regenerate")', () => {
    const generate = vi.fn();
    h.host = { generate };
    const regenerateButton = { trigger: vi.fn(), length: 1 };
    h.jquery.mockImplementation((selector: string) => selector === '#option_regenerate' ? regenerateButton : sendButton);

    expect(clickRegenerateButton_ACU()).toBe(true);
    expect(regenerateButton.trigger).toHaveBeenCalledWith('click');
    expect(generate).not.toHaveBeenCalled();

    const emptyButton = { trigger: vi.fn(), length: 0 };
    h.jquery.mockImplementation((selector: string) => selector === '#option_regenerate' ? emptyButton : sendButton);
    expect(clickRegenerateButton_ACU()).toBe(true);
    expect(emptyButton.trigger).not.toHaveBeenCalled();
    expect(generate).toHaveBeenCalledWith('regenerate');
  });

  it('Generate 不可用时报告失败，宿主 Generate 抛错也被吞掉', () => {
    h.host = {};
    h.jquery.mockImplementation(() => ({ trigger: vi.fn(), length: 0 }));
    expect(triggerHostGenerate_ACU('normal')).toBe(false);
    expect(clickRegenerateButton_ACU()).toBe(false);

    h.host = { generate: vi.fn(() => { throw new Error('host busy'); }) };
    expect(triggerHostGenerate_ACU('normal')).toBe(false);
  });
});
