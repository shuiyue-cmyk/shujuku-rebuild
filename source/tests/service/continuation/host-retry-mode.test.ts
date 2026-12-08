import { describe, expect, it } from 'vitest';

import { hostBoundaryFingerprint_ACU, hostMessageFingerprint_ACU, resolveHostRetryMode_ACU } from '../../../src/service/continuation/host-retry-mode';

function fingerprint(message: Record<string, unknown>): string {
  return hostMessageFingerprint_ACU(message);
}

const capture = { capturedAt: 1, capturedChatLength: 2, capturedAiFloorCount: 1, generationSeq: null, instructionIndex: 1, instructionFingerprint: fingerprint({ is_user: true, mes: '主 Agent 的指令' }) };
const opening = { is_user: false, mes: '开场' };
const instruction = { is_user: true, mes: '主 Agent 的指令' };
const reply = { is_user: false, mes: '本轮正文' };

describe('resolveHostRetryMode_ACU', () => {
  it('本轮正文已在末楼时 regenerate；正文尚未产出时对指令楼 generate', () => {
    expect(resolveHostRetryMode_ACU([opening, instruction, reply], capture)).toBe('regenerate');
    expect(resolveHostRetryMode_ACU([opening, instruction], capture)).toBe('generate');
  });

  it('用户删掉指令楼或更早正文后不再给出重试模式', () => {
    // 指令楼被删：末楼是上一轮正文，regenerate 会误删它。
    expect(resolveHostRetryMode_ACU([opening], capture)).toBeNull();
    // 连上一轮正文也被删。
    expect(resolveHostRetryMode_ACU([], capture)).toBeNull();
    // 正文之后用户又手动发了消息：本轮正文已不是末楼。
    expect(resolveHostRetryMode_ACU([opening, instruction, reply, { is_user: true, mes: '用户插话' }], capture)).toBeNull();
    // 只删除指令楼但保留坏正文：AI 数仍为基数+1，不能把坏正文当成当前轮。
    expect(resolveHostRetryMode_ACU([opening, reply], capture)).toBeNull();
    // 没有正文时用户又发送了另一条消息：generate 不能改投新用户楼。
    expect(resolveHostRetryMode_ACU([opening, instruction, { is_user: true, mes: '用户插话' }], capture)).toBeNull();
  });

  it('发送时按指令文本合成的指纹，能认出宿主带上用户名（persona）建出的真实指令楼', () => {
    // send() 在宿主建楼前只能按 { is_user, mes } 合成指纹；宿主真实楼带 name（如「用户」）
    const syntheticCapture = { ...capture, instructionFingerprint: hostMessageFingerprint_ACU({ is_user: true, mes: '主 Agent 的指令' }) };
    const hostInstruction = { is_user: true, mes: '主 Agent 的指令', name: '用户' };
    expect(resolveHostRetryMode_ACU([opening, hostInstruction, reply], syntheticCapture)).toBe('regenerate');
    expect(resolveHostRetryMode_ACU([opening, hostInstruction], syntheticCapture)).toBe('generate');
    expect(resolveHostRetryMode_ACU([opening, { ...hostInstruction, mes: '别的话' }], syntheticCapture)).toBeNull();
  });

  it('regenerate 重试预减过的快照同样适用', () => {
    // 桥在 regenerate 前把将被删的正文楼预减掉：基数仍是 1 层 AI。
    const predecremented = { ...capture, capturedChatLength: 2, capturedAiFloorCount: 1 };
    expect(resolveHostRetryMode_ACU([opening, instruction, reply], predecremented)).toBe('regenerate');
    // regenerate 自身失败没有新正文：对指令楼 generate。
    expect(resolveHostRetryMode_ACU([opening, instruction], predecremented)).toBe('generate');
  });
});

function legacyHostBoundaryFingerprint(chat: readonly unknown[]): string {
  const payload = JSON.stringify(chat.map(message => {
    const record = message && typeof message === 'object' && !Array.isArray(message) ? message as Record<string, unknown> : {};
    return {
      messageId: record.message_id ?? null,
      isUser: record.is_user === true,
      isSystem: record.is_system === true,
      role: String(record.role ?? ''),
      name: String(record.name ?? ''),
      mes: String(record.mes ?? ''),
      swipeId: String(record.swipe_id ?? ''),
    };
  }));
  let hash = 0x811c9dc5;
  for (let index = 0; index < payload.length; index += 1) {
    hash ^= payload.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `bf-${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

describe('hostBoundaryFingerprint_ACU 与旧实现逐位一致', () => {
  const sparse: unknown[] = [{ mes: 'a' }];
  sparse[2] = { mes: 'c' };
  const cases: Array<[string, readonly unknown[]]> = [
    ['空聊天', []],
    ['非对象楼层', [null, undefined, 'text', 42, [1, 2], true]],
    ['稀疏数组', sparse],
    ['unicode 与 emoji', [{ is_user: true, name: '用户', mes: '你好，世界 🌏👩‍👩‍👧 café', message_id: 1 }]],
    ['孤立代理项', [{ mes: 'a\ud800b' }, { mes: '\udc00' }, { mes: 'x\ud83d' }, { name: '\ude00\ud83d' }]],
    ['转义字符', [{ mes: 'q"uote\\back\nline\r\ttab\u0000\u001f\u2028\u2029</script>', name: '"\\' }]],
    ['字段缺失与 undefined', [{ mes: undefined, name: undefined, role: undefined, swipe_id: undefined, message_id: undefined }, {}, { is_user: 'true', is_system: 1 }]],
    ['非字符串字段', [{ message_id: 'm-1', role: 7, name: { toString: () => 'obj' }, mes: 12.5, swipe_id: 0 }, { message_id: { a: [1, 'x"'] }, mes: null }]],
    ['swipes 聊天', [
      { message_id: 0, is_user: false, mes: '开场', swipe_id: 0, swipes: ['开场', '备选'], swipe_info: [{}, {}], extra: { plugin: 'x' } },
      { message_id: 1, is_user: true, is_system: false, role: 'user', name: 'Alice', mes: '指令', swipe_id: 2 },
      { message_id: '2', is_user: false, mes: '回复'.repeat(500), swipe_id: 1, swipes: ['a', 'b'] },
    ]],
  ];

  it.each(cases)('%s', (_label, chat) => {
    expect(hostBoundaryFingerprint_ACU(chat)).toBe(legacyHostBoundaryFingerprint(chat));
  });

  it('大聊天下仍与旧实现一致', () => {
    const chat = Array.from({ length: 300 }, (_, index) => ({ message_id: index, is_user: index % 2 === 0, mes: `第 ${index} 楼 🙂 ${'x'.repeat(index)}`, swipe_id: index % 3 }));
    expect(hostBoundaryFingerprint_ACU(chat)).toBe(legacyHostBoundaryFingerprint(chat));
  });
});
