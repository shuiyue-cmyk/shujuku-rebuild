import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../src/shared/utils', () => ({
  logDebug_ACU: vi.fn(),
  logWarn_ACU: vi.fn(),
}));

import { validateLoopTags_ACU } from '../../../src/service/loop/loop-evaluator';

describe('validateLoopTags_ACU', () => {
  it('中文逗号分隔', () => {
    expect(validateLoopTags_ACU('<plot>剧情</plot><action>动作</action>', 'plot，action')).toBe(true);
  });
});
