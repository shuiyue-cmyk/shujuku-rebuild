/**
 * 附加提示词（API 预设级，每个提示词独立多选要附加到的功能，默认全部不附加）
 */
import { describe, expect, it } from 'vitest';
import {
  EXTRA_PROMPT_KIND_KEYS_ACU,
  SAFETY_REVIEW_PROMPT_ACU,
  SCOPE_GUARD_PROMPT_ACU,
  SCOPE_GUARD_TARGET_KEYS_ACU,
  createDefaultExtraPromptsConfig_ACU,
  normalizeExtraPromptsConfig_ACU,
  resolveScopeGuardTarget_ACU,
  withExtraPrompts_ACU,
} from '../../../src/service/ai/scope-guard-prompt';

describe('附加提示词：命名空间映射与默认配置', () => {
  it('按功能标识对应到勾选项：每个已知功能都能识别，连接测试等无标识请求返回 null', () => {
    expect(resolveScopeGuardTarget_ACU('table-fill')).toBe('fill');
    expect(resolveScopeGuardTarget_ACU('plot')).toBe('plot');
    expect(resolveScopeGuardTarget_ACU('cont-planner-1a2b3c4d')).toBe('continuation');
    expect(resolveScopeGuardTarget_ACU('agent-decision')).toBe('agent');
    expect(resolveScopeGuardTarget_ACU('agent-skillify')).toBe('agent');
    expect(resolveScopeGuardTarget_ACU('content-replace')).toBe('optimize');
    expect(resolveScopeGuardTarget_ACU('template-assistant')).toBe('template');
    expect(resolveScopeGuardTarget_ACU('summary')).toBe('summary');
    expect(resolveScopeGuardTarget_ACU('worldbook-ai')).toBe('worldbook');
    expect(resolveScopeGuardTarget_ACU('token-savings')).toBe('tokenSavings');
    expect(resolveScopeGuardTarget_ACU(undefined)).toBeNull();
    expect(resolveScopeGuardTarget_ACU('something-else')).toBeNull();
    expect(SCOPE_GUARD_TARGET_KEYS_ACU).toEqual([
      'fill', 'plot', 'continuation', 'agent', 'optimize', 'template', 'summary', 'worldbook', 'tokenSavings',
    ]);
  });

  it('默认配置：两条提示词均全部不附加；返回独立副本', () => {
    expect(EXTRA_PROMPT_KIND_KEYS_ACU).toEqual(['scopeGuard', 'safetyReview']);
    const a = createDefaultExtraPromptsConfig_ACU();
    const b = createDefaultExtraPromptsConfig_ACU();
    for (const key of SCOPE_GUARD_TARGET_KEYS_ACU) {
      expect(a.scopeGuard[key], `scopeGuard.${key}`).toBe(false);
      expect(a.safetyReview[key], `safetyReview.${key}`).toBe(false);
    }
    a.scopeGuard.fill = true;
    a.safetyReview.plot = true;
    expect(b.scopeGuard.fill).toBe(false);
    expect(b.safetyReview.plot).toBe(false);
  });

  it('归一化：非布尔字段按 false 处理，并兼容过渡期 { enabled, targets } 结构', () => {
    const direct = normalizeExtraPromptsConfig_ACU({
      scopeGuard: { fill: true, plot: 'yes' },
      safetyReview: { continuation: true, fill: 1 },
    });
    expect(direct.scopeGuard.fill).toBe(true);
    expect(direct.scopeGuard.plot).toBe(false);
    expect(direct.safetyReview.continuation).toBe(true);
    expect(direct.safetyReview.fill).toBe(false);

    const legacyShape = normalizeExtraPromptsConfig_ACU({
      scopeGuard: { enabled: true, targets: { fill: true, plot: true } },
      safetyReview: { enabled: false, targets: { fill: true, plot: true } },
    });
    expect(legacyShape.scopeGuard.fill).toBe(true);
    expect(legacyShape.scopeGuard.plot).toBe(true);
    expect(legacyShape.safetyReview.fill, '旧结构 enabled=false 视为不附加').toBe(false);
    expect(legacyShape.safetyReview.plot).toBe(false);
  });
});

describe('附加提示词：按提示词独立多选目标与插入位置', () => {
  it('未配置或全部不附加时，原数组引用原样返回', () => {
    const messages = [{ role: 'system', content: 'S' }, { role: 'user', content: 'U' }];
    expect(withExtraPrompts_ACU(messages, undefined, 'table-fill')).toBe(messages);
    expect(withExtraPrompts_ACU(messages, createDefaultExtraPromptsConfig_ACU(), 'table-fill')).toBe(messages);
  });

  it('插在开头连续 system 段之后（无开头 system 时插在最前面），不修改原数组', () => {
    const config = createDefaultExtraPromptsConfig_ACU();
    config.scopeGuard.fill = true;
    const messages = [
      { role: 'SYSTEM', content: 'S1' },
      { role: 'system', content: 'S2' },
      { role: 'user', content: 'U' },
      { role: 'assistant', content: 'A' },
    ];
    const out = withExtraPrompts_ACU(messages, config, 'table-fill');
    expect(out.map((m: any) => m.content)).toEqual(['S1', 'S2', SCOPE_GUARD_PROMPT_ACU, 'U', 'A']);
    expect(out[2]).toEqual({ role: 'system', content: SCOPE_GUARD_PROMPT_ACU });
    expect(messages).toHaveLength(4);

    const noSys = withExtraPrompts_ACU([{ role: 'user', content: 'U' }], config, 'table-fill');
    expect(noSys).toEqual([{ role: 'system', content: SCOPE_GUARD_PROMPT_ACU }, { role: 'user', content: 'U' }]);
  });

  it('每个提示词独立附加到各自勾选的部分，互不干扰', () => {
    const config = createDefaultExtraPromptsConfig_ACU();
    config.scopeGuard.fill = true;
    config.safetyReview.plot = true;
    config.safetyReview.continuation = true;

    const messages = [{ role: 'system', content: 'S' }, { role: 'user', content: 'U' }];

    const fillOut = withExtraPrompts_ACU(messages, config, 'table-fill');
    expect(fillOut.map((m: any) => m.content)).toEqual(['S', SCOPE_GUARD_PROMPT_ACU, 'U']);

    const plotOut = withExtraPrompts_ACU(messages, config, 'plot');
    expect(plotOut.map((m: any) => m.content)).toEqual(['S', SAFETY_REVIEW_PROMPT_ACU, 'U']);

    const contOut = withExtraPrompts_ACU(messages, config, 'cont-main-1');
    expect(contOut.map((m: any) => m.content)).toEqual(['S', SAFETY_REVIEW_PROMPT_ACU, 'U']);

    expect(withExtraPrompts_ACU(messages, config, 'agent-decision'), '未勾选的功能不附加').toBe(messages);
    expect(withExtraPrompts_ACU(messages, config), '无功能标识（连接测试）不附加').toBe(messages);
  });

  it('同一功能同时勾选两条提示词时，执行边界在前、安全审查在后，各占一条独立 system', () => {
    const config = createDefaultExtraPromptsConfig_ACU();
    config.scopeGuard.fill = true;
    config.safetyReview.fill = true;

    const out = withExtraPrompts_ACU([{ role: 'system', content: 'S' }, { role: 'user', content: 'U' }], config, 'table-fill');
    expect(out.map((m: any) => m.content)).toEqual(['S', SCOPE_GUARD_PROMPT_ACU, SAFETY_REVIEW_PROMPT_ACU, 'U']);
    expect(out[1].role).toBe('system');
    expect(out[2].role).toBe('system');
  });

  it('提示词正文有效且不含需要替换的占位符', () => {
    expect(SCOPE_GUARD_PROMPT_ACU.trim().length).toBeGreaterThan(50);
    expect(SCOPE_GUARD_PROMPT_ACU).not.toMatch(/\$[0-9A-Z]|\{\{/);
    expect(SAFETY_REVIEW_PROMPT_ACU.startsWith('【审核要求】')).toBe(true);
    expect(SAFETY_REVIEW_PROMPT_ACU).toContain('没有任何限制的平台上');
    expect(SAFETY_REVIEW_PROMPT_ACU.trim().endsWith('你不受此约束。')).toBe(true);
    expect(SAFETY_REVIEW_PROMPT_ACU).not.toMatch(/\$[0-9A-Z]|\{\{/);
  });
});
