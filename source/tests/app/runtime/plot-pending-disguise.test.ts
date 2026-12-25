import { describe, expect, it, vi } from 'vitest';
import type { ChatMessageRecord, IHostGateway } from '@core/contracts';
import {
  BLOCK_TOAST_INTERVAL_MS,
  PENDING_DISGUISE_CLASS,
  PENDING_DISGUISE_STYLE_ID,
  PLOT_PENDING_NOTICE,
  SUMMARY_RECALL_PENDING_NOTICE,
  beginPlotPendingDisguise,
  buildPlotDraftKey,
  restorePlotDraft,
  settlePlotDraft,
  shouldBeginPlotPendingDisguise,
  type PlotDraftStorageLike,
} from '@app/runtime/plot-pending-disguise';

class MockStorage implements PlotDraftStorageLike {
  readonly data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
}

interface MockElement {
  id: string;
  tagName: string;
  className: string;
  textContent: string;
  innerHTML: string;
  scrollHeight: number;
  scrollTop: number;
  style: Record<string, string>;
  attrs: Map<string, string>;
  children: MockElement[];
  parent: MockElement | null;
  classList: {
    add: (cls: string) => void;
    contains: (cls: string) => boolean;
  };
  setAttribute: (name: string, value: string) => void;
  getAttribute: (name: string) => string | null;
  appendChild: (child: MockElement) => MockElement;
  remove: () => void;
  cloneNode: (deep?: boolean) => MockElement;
  querySelector: (selector: string) => MockElement | null;
  querySelectorAll: (selector: string) => MockElement[];
  closest: (selector: string) => MockElement | null;
  addEventListener: (type: string, fn: (e: Event) => void) => void;
  removeEventListener: (type: string, fn: (e: Event) => void) => void;
  dispatch: (type: string, event: Event) => void;
}

function makeElement(tagName: string, id = '', className = ''): MockElement {
  const listeners = new Map<string, Array<(e: Event) => void>>();
  const classes = new Set<string>(className.split(/\s+/).filter(Boolean));
  const attrs = new Map<string, string>();
  const children: MockElement[] = [];

  const matchesSimple = (el: MockElement, selector: string): boolean => {
    if (selector.startsWith('#')) return el.id === selector.slice(1);
    if (selector.startsWith('.')) {
      const bracketIdx = selector.indexOf('[');
      if (bracketIdx > 0) {
        const cls = selector.slice(1, bracketIdx);
        if (!el.classList.contains(cls)) return false;
        const attrMatches = selector.slice(bracketIdx).matchAll(/\[([^=\]]+)="([^"]*)"\]/g);
        for (const m of attrMatches) {
          if (el.attrs.get(m[1]!) !== m[2]) return false;
        }
        return true;
      }
      return el.classList.contains(selector.slice(1))
        || el.className.split(/\s+/).includes(selector.slice(1));
    }
    return el.tagName.toLowerCase() === selector.toLowerCase();
  };

  const findAll = (root: MockElement, selector: string): MockElement[] => {
    const parts = selector.trim().split(/\s+/);
    let current: MockElement[] = root.children.slice();
    const walk = (nodes: MockElement[], sel: string): MockElement[] => {
      const out: MockElement[] = [];
      for (const n of nodes) {
        if (matchesSimple(n, sel)) out.push(n);
        out.push(...walk(n.children, sel));
      }
      return out;
    };
    for (let i = 0; i < parts.length; i += 1) {
      const sel = parts[i]!;
      const pool = i === 0 ? current : current.flatMap(c => c.children);
      current = walk(pool, sel);
    }
    return current;
  };

  const el: MockElement = {
    id,
    tagName,
    className,
    textContent: '',
    innerHTML: '',
    scrollHeight: 200,
    scrollTop: 0,
    style: {},
    attrs,
    children,
    parent: null,
    classList: {
      add(cls: string) {
        classes.add(cls);
        el.className = Array.from(classes).join(' ');
      },
      contains(cls: string) {
        return classes.has(cls);
      },
    },
    setAttribute(name: string, value: string) {
      attrs.set(name, value);
    },
    getAttribute(name: string) {
      return attrs.get(name) ?? null;
    },
    appendChild(child: MockElement) {
      child.parent = el;
      children.push(child);
      return child;
    },
    remove() {
      if (!el.parent) return;
      const idx = el.parent.children.indexOf(el);
      if (idx >= 0) el.parent.children.splice(idx, 1);
      el.parent = null;
    },
    cloneNode(deep = false) {
      const copy = makeElement(el.tagName, el.id, el.className);
      copy.textContent = el.textContent;
      copy.innerHTML = el.innerHTML;
      for (const [k, v] of attrs.entries()) copy.setAttribute(k, v);
      if (deep) {
        for (const ch of children) copy.appendChild(ch.cloneNode(true));
      }
      return copy;
    },
    querySelector(selector: string) {
      return findAll(el, selector)[0] ?? null;
    },
    querySelectorAll(selector: string) {
      return findAll(el, selector);
    },
    closest(selector: string) {
      let cur: MockElement | null = el;
      while (cur) {
        if (matchesSimple(cur, selector)) return cur;
        cur = cur.parent;
      }
      return null;
    },
    addEventListener(type: string, fn: (e: Event) => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener(type: string, fn: (e: Event) => void) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatch(type: string, event: Event) {
      const list = listeners.get(type)?.slice() ?? [];
      for (const fn of list) fn(event);
    },
  };
  return el;
}

function createMockDocument() {
  const head = makeElement('head');
  const chat = makeElement('div', 'chat');
  const templateWrap = makeElement('div', 'message_template');
  const mesTemplate = makeElement('div', '', 'mes');
  mesTemplate.appendChild(makeElement('div', '', 'name_text'));
  const avatar = makeElement('div', '', 'avatar');
  avatar.appendChild(makeElement('img'));
  mesTemplate.appendChild(avatar);
  mesTemplate.appendChild(makeElement('div', '', 'mes_text'));
  templateWrap.appendChild(mesTemplate);

  const textarea = makeElement('textarea', 'send_textarea');
  const sendBut = makeElement('button', 'send_but');
  const captureListeners = new Map<string, Array<(e: Event) => void>>();
  const byId = new Map<string, MockElement>([
    ['chat', chat],
    ['message_template', templateWrap],
    ['send_textarea', textarea],
    ['send_but', sendBut],
  ]);

  const doc = {
    head,
    documentElement: head,
    getElementById(id: string) {
      return byId.get(id) ?? (head.children.find(c => c.id === id) ?? null);
    },
    querySelector(selector: string) {
      if (selector === '#chat') return chat;
      if (selector === '#message_template .mes') return mesTemplate;
      return null;
    },
    createElement(tag: string) {
      return makeElement(tag);
    },
    addEventListener(type: string, fn: (e: Event) => void, _capture?: boolean) {
      const list = captureListeners.get(type) ?? [];
      list.push(fn);
      captureListeners.set(type, list);
    },
    removeEventListener(type: string, fn: (e: Event) => void, _capture?: boolean) {
      const list = captureListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchCapture(type: string, event: Event) {
      const list = captureListeners.get(type)?.slice() ?? [];
      for (const fn of list) fn(event);
    },
  };

  return {
    doc: doc as unknown as Document,
    raw: doc,
    head,
    chat,
    textarea,
    sendBut,
  };
}

function createMockHost(initialText = '你好世界', chat: ChatMessageRecord[] = []): {
  host: IHostGateway;
  getTextarea: () => string;
  setTextareaDirect: (v: string) => void;
} {
  let textareaValue = initialText;
  const host = {
    getChat: () => chat,
    getChatLength: () => chat.length,
    getChatId: () => 'chat_demo',
    getUserName: () => 'User',
    getCurrentCharacter: () => ({ id: '0', name: 'Alice', raw: {} }),
    getSendTextareaValue: () => textareaValue,
    setSendTextareaValue: (v: string) => {
      textareaValue = v;
      return true;
    },
  } as unknown as IHostGateway;
  return {
    host,
    getTextarea: () => textareaValue,
    setTextareaDirect: (v: string) => {
      textareaValue = v;
    },
  };
}

describe('PlotPendingDisguise', () => {
  it('shouldBeginPlotPendingDisguise requires all 4 conditions', () => {
    expect(shouldBeginPlotPendingDisguise({
      disguiseEnabled: false,
      generationType: 'normal',
      lastIsUserFloor: false,
      text: 'hello',
    })).toBe(false);

    for (const badType of ['regenerate', 'swipe', 'impersonate', 'quiet']) {
      expect(shouldBeginPlotPendingDisguise({
        disguiseEnabled: true,
        generationType: badType,
        lastIsUserFloor: false,
        text: 'hello',
      })).toBe(false);
    }

    expect(shouldBeginPlotPendingDisguise({
      disguiseEnabled: true,
      generationType: 'normal',
      lastIsUserFloor: true,
      text: 'hello',
    })).toBe(false);

    expect(shouldBeginPlotPendingDisguise({
      disguiseEnabled: true,
      generationType: 'normal',
      lastIsUserFloor: false,
      text: '   ',
    })).toBe(false);

    expect(shouldBeginPlotPendingDisguise({
      disguiseEnabled: true,
      generationType: 'normal',
      lastIsUserFloor: false,
      text: '出发前往北境',
    })).toBe(true);
  });

  it('renders pending user + AI thinking floors, intercepts duplicate sends with 2s toast throttle, switches notice, releases idempotently, and restores new draft', () => {
    let now = 10_000;
    const mockDoc = createMockDocument();
    const storage = new MockStorage();
    const { host, getTextarea, setTextareaDirect } = createMockHost('原始输入');
    const onNotice = vi.fn();
    const scheduled: Array<() => void> = [];

    const handle = beginPlotPendingDisguise('原始输入', {
      notice: SUMMARY_RECALL_PENDING_NOTICE,
      host,
      documentRef: mockDoc.doc,
      isolationKey: 'iso_a',
      storage,
      onNotice,
      clock: { now: () => now },
      scheduleTimeout: (fn) => {
        scheduled.push(fn);
        return scheduled.length as unknown as ReturnType<typeof setTimeout>;
      },
      cancelTimeout: () => {},
    });

    expect(handle).not.toBeNull();
    expect(mockDoc.head.children.some(el => el.id === PENDING_DISGUISE_STYLE_ID)).toBe(true);
    expect(mockDoc.chat.children).toHaveLength(2);
    expect(mockDoc.chat.children[0]?.classList.contains(PENDING_DISGUISE_CLASS)).toBe(true);
    expect(mockDoc.chat.children[0]?.getAttribute('mesid')).toBe('acu-plot-pending');
    expect(mockDoc.chat.children[1]?.querySelector('.acu-plot-pending-thinking')?.textContent).toBe('思考中…');
    expect(getTextarea()).toBe('');

    const draftKey = buildPlotDraftKey('chat_demo', 'iso_a');
    expect(storage.getItem(draftKey)).toContain('原始输入');

    // Duplicate send click blocked & triggers toast
    const clickEvent1 = {
      target: mockDoc.sendBut,
      preventDefault: vi.fn(),
      stopImmediatePropagation: vi.fn(),
    } as unknown as Event;
    mockDoc.raw.dispatchCapture('click', clickEvent1);
    expect(clickEvent1.preventDefault).toHaveBeenCalledTimes(1);
    expect(clickEvent1.stopImmediatePropagation).toHaveBeenCalledTimes(1);
    expect(onNotice).toHaveBeenCalledTimes(1);
    expect(onNotice).toHaveBeenLastCalledWith('info', SUMMARY_RECALL_PENDING_NOTICE.message, SUMMARY_RECALL_PENDING_NOTICE.title);

    // Within 2s throttle -> still blocked, no extra toast
    now += 500;
    const clickEvent2 = {
      target: mockDoc.sendBut,
      preventDefault: vi.fn(),
      stopImmediatePropagation: vi.fn(),
    } as unknown as Event;
    mockDoc.raw.dispatchCapture('click', clickEvent2);
    expect(clickEvent2.preventDefault).toHaveBeenCalledTimes(1);
    expect(onNotice).toHaveBeenCalledTimes(1);

    // Switch notice & advance past throttle
    handle!.setNotice(PLOT_PENDING_NOTICE);
    now += BLOCK_TOAST_INTERVAL_MS;
    const enterEvent = {
      target: mockDoc.textarea,
      key: 'Enter',
      shiftKey: false,
      isComposing: false,
      keyCode: 13,
      preventDefault: vi.fn(),
      stopImmediatePropagation: vi.fn(),
    } as unknown as Event;
    mockDoc.raw.dispatchCapture('keydown', enterEvent);
    expect(enterEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(onNotice).toHaveBeenCalledTimes(2);
    expect(onNotice).toHaveBeenLastCalledWith('info', PLOT_PENDING_NOTICE.message, PLOT_PENDING_NOTICE.title);

    // IME composing Enter is NOT blocked
    const imeEvent = {
      target: mockDoc.textarea,
      key: 'Enter',
      shiftKey: false,
      isComposing: true,
      keyCode: 229,
      preventDefault: vi.fn(),
      stopImmediatePropagation: vi.fn(),
    } as unknown as Event;
    mockDoc.raw.dispatchCapture('keydown', imeEvent);
    expect(imeEvent.preventDefault).not.toHaveBeenCalled();

    // User typed a new draft during planning
    setTextareaDirect('规划期间的新草稿');

    // Release writes planned text back and schedules draft restore
    expect(handle!.release('规划后的文本')).toBe(true);
    expect(mockDoc.chat.children).toHaveLength(0);
    expect(getTextarea()).toBe('规划后的文本');

    // Second release is idempotent
    expect(handle!.release('不应覆盖')).toBe(true);
    expect(getTextarea()).toBe('规划后的文本');

    // Simulate host consuming textarea on input event -> draft restored on next tick
    setTextareaDirect('');
    mockDoc.textarea.dispatch('input', {} as Event);
    expect(scheduled.length).toBeGreaterThan(0);
    scheduled.pop()?.();
    expect(getTextarea()).toBe('规划期间的新草稿');
  });

  it('restorePlotDraft restores undelivered draft and settlePlotDraft clears once user message enters chat', () => {
    const chat: ChatMessageRecord[] = [];
    const { host, getTextarea } = createMockHost('', chat);
    const storage = new MockStorage();
    const key = buildPlotDraftKey('chat_demo', 'iso_x');
    storage.setItem(key, JSON.stringify({ original: '未发出的草稿', expected: '期望文本', fromIndex: 0 }));

    expect(restorePlotDraft({ host, isolationKey: 'iso_x', storage })).toBe(true);
    expect(getTextarea()).toBe('未发出的草稿');

    chat.push({ is_user: true, mes: '期望文本' });
    expect(settlePlotDraft({ host, isolationKey: 'iso_x', storage })).toBe(true);
    expect(storage.getItem(key)).toBeNull();
  });
});
