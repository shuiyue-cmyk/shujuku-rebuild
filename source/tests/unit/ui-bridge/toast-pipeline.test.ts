// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HOST_TOAST_CONTAINER_ID,
  HOST_TOAST_STYLE_ID,
  shouldShowToastByMutePolicy,
  showHostToastWithHandle,
} from '../../../src/ui-bridge/host-surface';
import { HostEventRouter } from '../../../src/app/runtime/host-event-router';
import { EpochGuard } from '../../../src/core/concurrency';
import { createDefaultSettingsSnapshot } from '../../../src/domain/settings';
import { formatMergedPlotInjection } from '../../../src/domain/plot/plot-tag-utils';
import type { ChatMessageRecord, IHostGateway } from '../../../src/core/contracts';
import type { ITableDomain, ISettingsDomain } from '../../../src/domain/contracts';
import type { IPlotDomain, IRecallDomain, IWorldbookDomain } from '../../../src/domain/m4-contracts';
import type { IContinuationDomain, IOptimizationDomain, IVectorDomain } from '../../../src/domain/m5-contracts';
import type { IPerformanceTracer, UdbNoticeHandle } from '../../../src/app/contracts';

afterEach(() => {
  document.getElementById(HOST_TOAST_CONTAINER_ID)?.remove();
  document.getElementById(HOST_TOAST_STYLE_ID)?.remove();
  vi.restoreAllMocks();
});

describe('Toast mute policy & host toast handle', () => {
  it('shows ALL toast kinds and categories when toastMuteEnabled is false (default)', () => {
    expect(shouldShowToastByMutePolicy({ kind: 'info', text: '普通提示' }, false)).toBe(true);
    expect(shouldShowToastByMutePolicy({ kind: 'success', text: '数据库已加载！', title: '数据库', muteable: true }, false)).toBe(true);
    expect(shouldShowToastByMutePolicy({ kind: 'warning', text: '一般提醒' }, false)).toBe(true);
    expect(shouldShowToastByMutePolicy({ kind: 'error', text: '错误' }, false)).toBe(true);
  });

  it('mutes non-core chatter when toastMuteEnabled is true while preserving core execution notices', () => {
    expect(shouldShowToastByMutePolicy({ kind: 'success', text: '数据库已加载！', title: '数据库', muteable: true }, true)).toBe(false);
    expect(shouldShowToastByMutePolicy({ kind: 'info', text: '普通提示', muteable: true }, true)).toBe(false);
    // Core notices still pass when muted:
    expect(shouldShowToastByMutePolicy({ kind: 'error', text: '失败' }, true)).toBe(true);
    expect(shouldShowToastByMutePolicy({ kind: 'info', text: '正在读取过往的记忆并分析...', category: 'planning' }, true)).toBe(true);
    expect(shouldShowToastByMutePolicy({ kind: 'success', text: '剧情规划成功，共完成 1 个任务。', category: 'plan_ok' }, true)).toBe(true);
    expect(shouldShowToastByMutePolicy({ kind: 'success', text: '数据库更新成功（已更新 1 个表格）。', category: 'table_ok' }, true)).toBe(true);
    expect(shouldShowToastByMutePolicy({ kind: 'info', text: '强制提示', muteable: false }, true)).toBe(true);
    expect(shouldShowToastByMutePolicy({ kind: 'info', text: '带按钮', action: { label: '终止', onClick: () => {} } }, true)).toBe(true);
  });

  it('renders themed host toast with title, action button, update(), and dismiss()', () => {
    const onAbort = vi.fn();
    const handle = showHostToastWithHandle(
      {
        kind: 'info',
        title: '剧情推进',
        text: '正在读取过往的记忆并分析，请稍后...',
        persistent: true,
        action: { label: '终止', onClick: onAbort },
      },
      document,
    );

    expect(handle).not.toBeNull();
    expect(document.getElementById(HOST_TOAST_STYLE_ID)).not.toBeNull();
    const container = document.getElementById(HOST_TOAST_CONTAINER_ID);
    expect(container?.childElementCount).toBe(1);
    expect(container?.textContent).toContain('剧情推进');
    expect(container?.textContent).toContain('正在读取过往的记忆并分析');

    handle!.update('第 2 阶段规划中...', 'warning');
    expect(container?.textContent).toContain('第 2 阶段规划中...');
    const toastEl = container?.firstElementChild as HTMLElement;
    expect(toastEl.dataset['kind']).toBe('warning');

    const actionBtn = container?.querySelector('.acu-toast-action') as HTMLButtonElement | null;
    expect(actionBtn?.textContent).toBe('终止');
    actionBtn?.click();
    expect(onAbort).toHaveBeenCalledTimes(1);
    expect(container?.childElementCount).toBe(0);
  });
});

describe('Plot replacement injection & runtime notice lifecycle', () => {
  it('formatMergedPlotInjection replaces template variables without duplicating userInput and uses rawFallbackText when tags are empty', () => {
    const directive = '以下是用户的本轮输入：\n<本轮用户输入>\n$8\n</本轮用户输入>\n\n[指令]';
    const rendered = formatMergedPlotInjection(
      { recall: 'AM0001' },
      directive,
      { userInput: '推开石门', appendUnreferenced: true },
    );
    expect(rendered).toContain('<本轮用户输入>\n推开石门\n</本轮用户输入>');
    expect(rendered).toContain('<recall>\nAM0001\n</recall>');
    // User input appears exactly once (inside the directive shell, never duplicated).
    expect(rendered.match(/推开石门/g)?.length).toBe(1);

    const fallbackRendered = formatMergedPlotInjection(
      {},
      directive,
      { userInput: '推开石门', appendUnreferenced: true, rawFallbackText: '原始规划文本' },
    );
    expect(fallbackRendered).toContain('原始规划文本');
  });

  it('HostEventRouter emits progress + completion notices and uses replacement injection for plot progression', async () => {
    const dismissSpies: Array<ReturnType<typeof vi.fn>> = [];
    const notices: Array<{ level: string; message: string; title: string; hasAction: boolean }> = [];
    const onNotice = vi.fn((level: string, message: string, title: string, opts?: { action?: unknown }): UdbNoticeHandle => {
      notices.push({ level, message, title, hasAction: Boolean(opts?.action) });
      const dismiss = vi.fn();
      dismissSpies.push(dismiss);
      return { dismiss };
    });

    const chat: ChatMessageRecord[] = [{ name: 'AI', is_user: false, mes: '上一轮' }];
    let textarea = '我要推门进去';
    const host = {
      getChat: () => chat,
      getChatId: () => 'chat_toast_1',
      getSendTextareaValue: () => textarea,
      setSendTextareaValue: vi.fn((v: string) => {
        textarea = v;
        return true;
      }),
      onHostEvent: vi.fn(() => () => {}),
      stopGeneration: vi.fn(),
      deleteLastMessage: vi.fn(async () => {}),
      saveChat: vi.fn(async () => {}),
      setChatMessages: vi.fn(async () => {}),
      getWorldbookEntries: vi.fn(async () => []),
      getCharacterWorldbookBinding: vi.fn(async () => ({ primary: null, additional: [] })),
    } as unknown as IHostGateway;

    const baseSnap = createDefaultSettingsSnapshot();
    const snap = {
      ...baseSnap,
      globalMeta: { ...baseSnap.globalMeta, plotEnabledGlobal: true },
    };
    const settings = {
      getSnapshot: () => snap,
      getActiveProfile: () => snap.profile,
      getActiveIsolationCode: () => '',
    } as unknown as ISettingsDomain;

    const table = {
      getCatalog: () => null,
      getSessionState: () => ({ ready: false, chatId: 'chat_toast_1', isolationKey: '' }),
      getFlightModeState: () => ({ enabled: false, active: false }),
    } as unknown as ITableDomain;

    const plot = {
      runPlotProgression: vi.fn(async () => ({
        status: 'ok' as const,
        presetName: 'default',
        taskResults: [{ taskId: 't1', taskName: '记忆召回', stage: 1, status: 'ok' as const, rawResponse: '<recall>A</recall>', extractedTags: { recall: 'A' }, durationMs: 5 }],
        mergedTags: { recall: 'A' },
        finalInjectionText: '以下是用户的本轮输入：\n<本轮用户输入>\n我要推门进去\n</本轮用户输入>\n\n<recall>\nA\n</recall>',
        durationMs: 5,
      })),
      abortActiveRun: vi.fn(),
    } as unknown as IPlotDomain;

    const router = new HostEventRouter({
      host,
      table,
      settings,
      worldbook: { getAgentControlMode: () => 'passive' } as unknown as IWorldbookDomain,
      recall: { isStandaloneActive: () => false, shouldPauseVectorAutoRecall: () => false } as unknown as IRecallDomain,
      plot,
      vector: { getConfig: () => ({ enabled: false }) } as unknown as IVectorDomain,
      optimization: { getOptimizationSettings: () => ({ enabled: false }), getTokenSavingsSettings: () => ({ enabled: false }) } as unknown as IOptimizationDomain,
      continuation: {} as unknown as IContinuationDomain,
      epochGuard: new EpochGuard(),
      tracer: {
        startSpan: () => ({ id: 's1', runId: 'r1', end: () => ({ id: 's1', runId: 'r1', name: 'x', startedAt: 0 }) }),
        getRecentSpans: () => [],
        getRun: () => [],
        clearSpans: () => {},
      } as IPerformanceTracer,
      onNotice,
    });

    const params: Record<string, unknown> = {};
    await router.handleGenerationAfterCommands('normal', params, false);

    // 1. Replacement injection (user input NOT prepended twice!)
    expect(textarea).toBe('以下是用户的本轮输入：\n<本轮用户输入>\n我要推门进去\n</本轮用户输入>\n\n<recall>\nA\n</recall>');
    expect(textarea.match(/我要推门进去/g)?.length).toBe(1);
    expect(params['prompt']).toBe(textarea);

    // 2. Progress toast emitted with abort action and dismissed in finally,
    //    followed by tag aggregation info + planning success toast.
    expect(notices[0]).toMatchObject({ level: 'info', title: '剧情推进', hasAction: true });
    expect(dismissSpies[0]).toHaveBeenCalledTimes(1);
    expect(notices.some(n => n.level === 'info' && n.title === '标签摘取' && n.message.includes('recall'))).toBe(true);
    expect(notices.some(n => n.level === 'success' && n.title === '规划成功' && n.message.includes('1 个任务'))).toBe(true);
  });
});
