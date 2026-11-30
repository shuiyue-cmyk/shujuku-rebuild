import { describe, expect, it, vi } from 'vitest';

const { mockTavernHelper, mockSillyTavern } = vi.hoisted(() => ({
  mockTavernHelper: {} as any,
  mockSillyTavern: {} as any,
}));

vi.mock('../../../src/shared/host-api', () => ({
  TavernHelper_API_ACU: mockTavernHelper,
  SillyTavern_API_ACU: mockSillyTavern,
}));

import { normalizeLorebookNameForMatch_ACU, resolveLorebookNameFromList_ACU } from '../../../src/data/gateways/worldbook-gateway';

const FE0F = '\uFE0F';
const FE0E = '\uFE0E';

describe('变体选择器名称归一化', () => {
  it('U+FE0F emoji presentation selector 被移除', () => {
    expect(normalizeLorebookNameForMatch_ACU(`书⚔${FE0F}`)).toBe('书⚔');
    expect(normalizeLorebookNameForMatch_ACU(`书⚔${FE0E}`)).toBe('书⚔');
  });

  it('宿主真实名称含变体选择器时唯一解析成功', () => {
    expect(resolveLorebookNameFromList_ACU('书⚔', [`书⚔${FE0F}`])).toBe(`书⚔${FE0F}`);
    expect(resolveLorebookNameFromList_ACU(`书⚔${FE0F}`, ['书⚔'])).toBe('书⚔');
    expect(resolveLorebookNameFromList_ACU(`书⚔${FE0E}`, [`书⚔${FE0F}`])).toBe(`书⚔${FE0F}`);
  });

  it('归一化后仍存在多个候选时拒绝猜测', () => {
    expect(resolveLorebookNameFromList_ACU('书⚔', ['书⚔', `书⚔${FE0F}`])).toBe('书⚔');
    expect(resolveLorebookNameFromList_ACU(`书⚔${FE0E}`, ['书⚔', `书⚔${FE0F}`])).toBeNull();
  });

  it('可见 emoji 本体不被移除', () => {
    expect(normalizeLorebookNameForMatch_ACU('书⚔')).toBe('书⚔');
    expect(normalizeLorebookNameForMatch_ACU('书⚔')).not.toBe('书');
  });
});
