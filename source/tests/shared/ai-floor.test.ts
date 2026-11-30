import { describe, expect, it } from 'vitest';
import {
  isAiFloor_ACU,
  countAiFloors_ACU,
  isAiModelOutputFloor_ACU,
  countAiModelOutputFloors_ACU,
  isDataBearingMessage_ACU,
} from '../../src/shared/ai-floor';

const user = { is_user: true, mes: '用户' };
const ai = { is_user: false, mes: 'AI', name: '角色A' };
const narrator = { is_user: false, mes: '旁白', extra: { type: 'narrator' } };
const toolFloor = { role: 'tool', is_system: true, is_user: false, mes: '搜索结果', tool_call_id: 'call_1' };
const unhiddenToolFloor = { role: 'tool', is_system: false, is_user: false, mes: '搜索结果' };
const hiddenFloor = { is_user: false, is_system: true, mes: '隐藏楼' };

describe('isAiFloor_ACU（宽档：含 narrator，排除隐藏楼与工具楼）', () => {
  it('narrator 旁白计入（宽档既存口径）', () => expect(isAiFloor_ACU(narrator)).toBe(true));
  it('隐藏楼（is_system）不计入', () => expect(isAiFloor_ACU(hiddenFloor)).toBe(false));
  it('工具楼（role:tool + is_system）不计入', () => expect(isAiFloor_ACU(toolFloor)).toBe(false));
  it('被 /unhide 过的工具楼仍不计入（类型位独立生效）', () => {
    expect(isAiFloor_ACU(unhiddenToolFloor)).toBe(false);
  });
});

describe('countAiFloors_ACU（宽档计数）', () => {
  it('含 narrator，但排除隐藏楼与工具楼', () => {
    expect(countAiFloors_ACU([user, ai, narrator, ai])).toBe(3);
    expect(countAiFloors_ACU([user, ai, toolFloor, hiddenFloor, ai])).toBe(2);
  });
});

describe('isAiModelOutputFloor_ACU（窄档：再排除 narrator）', () => {
  it('narrator 旁白不计入', () => expect(isAiModelOutputFloor_ACU(narrator)).toBe(false));
  it('隐藏楼与工具楼不计入', () => {
    expect(isAiModelOutputFloor_ACU(hiddenFloor)).toBe(false);
    expect(isAiModelOutputFloor_ACU(toolFloor)).toBe(false);
  });
});

describe('countAiModelOutputFloors_ACU（窄档计数）', () => {
  it('排除用户、旁白、隐藏楼与工具楼', () => {
    expect(countAiModelOutputFloors_ACU([user, ai, narrator, ai])).toBe(2);
    expect(countAiModelOutputFloors_ACU([user, ai, toolFloor, hiddenFloor, ai])).toBe(2);
  });
});

describe('isDataBearingMessage_ACU（数据承载档：任意非 user 消息）', () => {
  it('隐藏楼仍视为可承载数据', () => expect(isDataBearingMessage_ACU(hiddenFloor)).toBe(true));
  it('工具楼仍视为可承载数据', () => expect(isDataBearingMessage_ACU(toolFloor)).toBe(true));
});

function withFilterSpy(chat: any[]) {
  const probe = { filterCalls: 0, resultSizes: [] as number[] };
  Object.defineProperty(chat, 'filter', {
    configurable: true,
    enumerable: false,
    writable: true,
    value: (predicate: (value: any, index: number, array: any[]) => unknown) => {
      probe.filterCalls += 1;
      const matched = Array.prototype.filter.call(chat, predicate);
      probe.resultSizes.push(matched.length);
      return matched;
    },
  });
  return probe;
}

function buildFloorChat(size: number): any[] {
  const chat: any[] = [];
  for (let index = 0; index < size; index += 1) {
    if (index % 4 === 0) chat.push({ is_user: true, mes: `用户 ${index}` });
    else if (index % 7 === 0) chat.push({ is_user: false, is_system: true, mes: `隐藏 ${index}` });
    else if (index % 11 === 0) chat.push({ role: 'tool', is_system: true, mes: `工具 ${index}` });
    else if (index % 13 === 0) chat.push({ is_user: false, mes: `旁白 ${index}`, extra: { type: 'narrator' } });
    else chat.push({ is_user: false, mes: `AI ${index}` });
  }
  return chat;
}

describe('计数函数不再为整条聊天数组分配拷贝（P2-1）', () => {
  it('宽档计数在 5000 楼聊天上零 filter 调用，计数与 filter 基线相等', () => {
    const chat = buildFloorChat(5000);
    const probe = withFilterSpy(chat);

    const count = countAiFloors_ACU(chat);

    expect(probe.filterCalls).toBe(0);
    expect(probe.resultSizes).toEqual([]);
    expect(count).toBe(chat.filter(isAiFloor_ACU).length);
    expect(count).toBeGreaterThan(0);
  });

  it('窄档计数同样零 filter 调用，计数与 filter 基线相等', () => {
    const chat = buildFloorChat(5000);
    const probe = withFilterSpy(chat);

    const count = countAiModelOutputFloors_ACU(chat);

    expect(probe.filterCalls).toBe(0);
    expect(count).toBe(buildFloorChat(5000).filter(isAiModelOutputFloor_ACU).length);
  });

  it('稀疏数组与非法入参下计数与旧 filter 实现一致', () => {
    const sparse = new Array(6);
    sparse[0] = { is_user: false, mes: 'AI' };
    sparse[3] = { is_user: false, mes: 'AI', extra: { type: 'narrator' } };
    sparse[5] = { is_user: true, mes: '用户' };
    expect(countAiFloors_ACU(sparse)).toBe(sparse.filter(isAiFloor_ACU).length);
    expect(countAiModelOutputFloors_ACU(sparse)).toBe(sparse.filter(isAiModelOutputFloor_ACU).length);
    expect(countAiFloors_ACU(null as any)).toBe(0);
    expect(countAiModelOutputFloors_ACU({ length: 3 } as any)).toBe(0);
  });
});
