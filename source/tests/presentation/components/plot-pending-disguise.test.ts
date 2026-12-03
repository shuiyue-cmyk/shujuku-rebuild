// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const chat = vi.hoisted(() => ({ messages: [] as any[] }));
vi.mock('../../../src/data/gateways/chat-gateway', () => ({ getChatArray_ACU: () => chat.messages }));
vi.mock('../../../src/service/runtime/state-manager', () => ({
  currentChatFileIdentifier_ACU: 'test-chat', getCurrentIsolationKey_ACU: () => '',
}));
vi.mock('../../../src/shared/host-api', () => ({ jQuery_API_ACU: undefined, SillyTavern_API_ACU: undefined }));
vi.mock('../../../src/shared/host-input', () => ({
  getSendTextareaValue_ACU: vi.fn(() => ''),
  setSendTextareaValue_ACU: vi.fn(() => false),
}));
vi.mock('../../../src/shared/utils', () => ({ logDebug_ACU: vi.fn(), logWarn_ACU: vi.fn() }));
vi.mock('../../../src/presentation/theme/toast', () => ({ showToastr_ACU: vi.fn() }));

import { setSendTextareaValue_ACU } from '../../../src/shared/host-input';
import {
  restorePlotDraft_ACU,
  beginPlotPendingDisguise_ACU,
  isPendingDisguiseGenerationType_ACU,
  shouldBeginPlotPendingDisguise_ACU,
} from '../../../src/presentation/components/plot-pending-disguise';

describe('伪装发送楼层（可选项，默认关闭）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    chat.messages = [];
  });

  it.each(['regenerate', 'swipe', 'impersonate', 'quiet'])('%s 不把发送框当用户楼层发送，不得伪装', type => {
    expect(isPendingDisguiseGenerationType_ACU(type)).toBe(false);
  });

  it.each([['send' as const], ['normal' as const], [undefined], ['']])('type=%s 允许伪装', type => {
    expect(isPendingDisguiseGenerationType_ACU(type)).toBe(true);
  });

  it('总开关关闭时一律不伪装（可选项语义：默认关闭、用户显式开启才生效）', () => {
    expect(shouldBeginPlotPendingDisguise_ACU({
      disguiseEnabled: false,
      generationType: 'send',
      lastIsUserFloor: false,
      text: '继续推进剧情',
    })).toBe(false);
  });

  it('末楼已是用户楼层（/send 先入楼路径）时不伪装，避免与真实楼层并存', () => {
    expect(shouldBeginPlotPendingDisguise_ACU({
      disguiseEnabled: true,
      generationType: 'send',
      lastIsUserFloor: true,
      text: '继续推进剧情',
    })).toBe(false);
  });

  it('重开时恢复未入楼的原文，已入楼则清除草稿', () => {
    const key = 'unbirthdb.plot-draft.' + JSON.stringify(['test-chat', '']);
    localStorage.setItem(key, JSON.stringify({ original: '继续', expected: '生成用提示词', fromIndex: 1 }));
    chat.messages.push({ is_user: true, mes: '继续' });
    restorePlotDraft_ACU();
    expect(setSendTextareaValue_ACU).toHaveBeenCalledWith('继续');
    vi.clearAllMocks();
    chat.messages.push({ is_user: true, mes: '生成用提示词' });
    restorePlotDraft_ACU();
    expect(setSendTextareaValue_ACU).not.toHaveBeenCalled();
    expect(localStorage.getItem(key)).toBeNull();
  });

  it('无 jQuery（宿主环境不可用）时返回 null，调用方保持原有行为', () => {
    expect(beginPlotPendingDisguise_ACU('继续推进剧情')).toBeNull();
  });
});
