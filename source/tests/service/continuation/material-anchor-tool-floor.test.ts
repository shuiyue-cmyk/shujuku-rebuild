import { describe, expect, it } from 'vitest';

import { __assertContinuationMaterialAnchorCurrentForTests_ACU, __resolveContinuationMaterialAnchorForTests_ACU } from '../../../src/service/continuation/continuation-orchestrator';
import { ContinuationValidationError_ACU } from '../../../src/service/continuation/model';

function toolFloor(mes = '{"tool":"result"}') {
  return { role: 'tool', name: 'exa_search', is_system: true, is_user: false, mes, tool_call_id: 'call_1', error: false };
}

describe('资料补足锚点（TT 2.3.0 一等工具楼）', () => {
  it('尾楼是工具楼时锚点前移到最近的 AI 楼，并带该楼真实 swipe_id', () => {
    const chat: any[] = [
      { mes: '用户输入', is_user: true },
      { mes: 'AI 正文', is_user: false, message_id: 7, swipe_id: 2 },
      toolFloor(),
    ];

    const anchor = __resolveContinuationMaterialAnchorForTests_ACU(chat, 'chat-a');

    expect(anchor.messageIndex).toBe(1);
    expect(anchor.messageKey).toBe('number:7');
    expect(anchor.swipeId).toBe('2');
    expect(anchor.chatLength).toBe(3);
  });

  it('被 /unhide 过的工具楼（is_system 已被宿主清掉）同样不得成为锚点', () => {
    const chat: any[] = [
      { mes: 'AI 正文', is_user: false, message_id: 1, swipe_id: 0 },
      { ...toolFloor(), is_system: false },
    ];

    expect(__resolveContinuationMaterialAnchorForTests_ACU(chat, 'chat-a').messageIndex).toBe(0);
  });

  it('隐藏楼（is_system）也不得成为锚点：资料要挂在用户看得见的正文楼上', () => {
    const chat: any[] = [
      { mes: 'AI 正文', is_user: false, message_id: 3, swipe_id: 0 },
      { mes: '（已隐藏）', is_user: false, is_system: true, message_id: 4, swipe_id: 0 },
    ];

    expect(__resolveContinuationMaterialAnchorForTests_ACU(chat, 'chat-a').messageIndex).toBe(0);
  });

  it('整条聊天没有 AI 楼时 fail-closed 拒绝，不写进用户楼', () => {
    const chat: any[] = [{ mes: '用户输入', is_user: true }, toolFloor()];

    expect(() => __resolveContinuationMaterialAnchorForTests_ACU(chat, 'chat-a'))
      .toThrow(ContinuationValidationError_ACU);
  });

  it('普通 AI 尾楼行为不变（锚点仍是物理尾楼）', () => {
    const chat: any[] = [
      { mes: '用户输入', is_user: true },
      { mes: 'AI 正文', is_user: false, message_id: 9, swipe_id: 1 },
    ];

    const anchor = __resolveContinuationMaterialAnchorForTests_ACU(chat, 'chat-a');
    expect(anchor.messageIndex).toBe(1);
    expect(anchor.swipeId).toBe('1');
    expect(anchor.contentDigest).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('资料补足锚点的时效校验', () => {
  it('锚点不是尾楼（尾楼是工具楼）时，同一聊天复读必须通过校验', () => {
    const chat: any[] = [
      { mes: 'AI 正文', is_user: false, message_id: 7, swipe_id: 2 },
      { role: 'tool', is_system: true, is_user: false, mes: '{"result":"x"}', tool_call_id: 'c1' },
    ];
    const anchor = __resolveContinuationMaterialAnchorForTests_ACU(chat, 'chat-a');
    expect(anchor.messageIndex).toBe(0);

    expect(() => __assertContinuationMaterialAnchorCurrentForTests_ACU(anchor, chat, 'chat-a')).not.toThrow();
  });

  it('期间追加楼层 / 锚点楼正文被改，仍必须拒写迟到结果', () => {
    const chat: any[] = [
      { mes: 'AI 正文', is_user: false, message_id: 7, swipe_id: 2 },
      { role: 'tool', is_system: true, is_user: false, mes: '{"result":"x"}', tool_call_id: 'c1' },
    ];
    const anchor = __resolveContinuationMaterialAnchorForTests_ACU(chat, 'chat-a');

    const grown = [...chat, { mes: '新楼层', is_user: false, message_id: 8, swipe_id: 0 }];
    expect(() => __assertContinuationMaterialAnchorCurrentForTests_ACU(anchor, grown, 'chat-a'))
      .toThrow(ContinuationValidationError_ACU);

    const edited = [{ ...chat[0], mes: 'AI 正文（被改写）' }, chat[1]];
    expect(() => __assertContinuationMaterialAnchorCurrentForTests_ACU(anchor, edited as any[], 'chat-a'))
      .toThrow(ContinuationValidationError_ACU);
  });
});
