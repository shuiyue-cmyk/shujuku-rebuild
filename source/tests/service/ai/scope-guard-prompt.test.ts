/**
 * 附加提示词（API 预设级，每个提示词独立开关并选择附加到的功能）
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

  it('默认配置：两条提示词均关闭；执行边界默认勾填表，安全审查默认全不勾；返回独立副本', () => {
    expect(EXTRA_PROMPT_KIND_KEYS_ACU).toEqual(['scopeGuard', 'safetyReview']);
    const a = createDefaultExtraPromptsConfig_ACU();
    const b = createDefaultExtraPromptsConfig_ACU();
    expect(a.scopeGuard.enabled).toBe(false);
    expect(a.safetyReview.enabled).toBe(false);
    for (const key of SCOPE_GUARD_TARGET_KEYS_ACU) {
      expect(a.scopeGuard.targets[key], `scopeGuard.${key}`).toBe(key === 'fill');
      expect(a.safetyReview.targets[key], `safetyReview.${key}`).toBe(false);
    }
    a.scopeGuard.enabled = true;
    a.scopeGuard.targets.plot = true;
    expect(b.scopeGuard.enabled).toBe(false);
    expect(b.scopeGuard.targets.plot).toBe(false);
  });

  it('归一化：缺失与非布尔字段按默认回退，合法配置完整保留', () => {
    const normalized = normalizeExtraPromptsConfig_ACU({
      scopeGuard: { enabled: true, targets: { fill: false, plot: true, agent: 'yes' } },
      safetyReview: { enabled: 'true', targets: { continuation: true, fill: 1 } },
    });
    expect(normalized.scopeGuard.enabled).toBe(true);
    expect(normalized.scopeGuard.targets.fill).toBe(false);
    expect(normalized.scopeGuard.targets.plot).toBe(true);
    expect(normalized.scopeGuard.targets.agent).toBe(false);
    expect(normalized.safetyReview.enabled, 'enabled 非布尔视为关闭').toBe(false);
    expect(normalized.safetyReview.targets.continuation).toBe(true);
    expect(normalized.safetyReview.targets.fill).toBe(false);
  });
});

describe('附加提示词：按提示词独立选择目标与插入位置', () => {
  it('未配置或全部关闭时，原数组引用原样返回', () => {
    const messages = [{ role: 'system', content: 'S' }, { role: 'user', content: 'U' }];
    expect(withExtraPrompts_ACU(messages, undefined, 'table-fill')).toBe(messages);
    expect(withExtraPrompts_ACU(messages, createDefaultExtraPromptsConfig_ACU(), 'table-fill')).toBe(messages);
  });

  it('插在开头连续 system 段之后（无开头 system 时插在最前面），不修改原数组', () => {
    const config = createDefaultExtraPromptsConfig_ACU();
    config.scopeGuard.enabled = true;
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
    config.scopeGuard.enabled = true;
    config.scopeGuard.targets.fill = true;
    config.scopeGuard.targets.plot = false;
    config.safetyReview.enabled = true;
    config.safetyReview.targets.plot = true;
    config.safetyReview.targets.continuation = true;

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
    config.scopeGuard.enabled = true;
    config.safetyReview.enabled = true;
    config.safetyReview.targets.fill = true;

    const out = withExtraPrompts_ACU([{ role: 'system', content: 'S' }, { role: 'user', content: 'U' }], config, 'table-fill');
    expect(out.map((m: any) => m.content)).toEqual(['S', SCOPE_GUARD_PROMPT_ACU, SAFETY_REVIEW_PROMPT_ACU, 'U']);
    expect(out[1].role).toBe('system');
    expect(out[2].role).toBe('system');
  });

  it('提示词开启但未勾选任何功能时，原数组引用原样返回', () => {
    const config = createDefaultExtraPromptsConfig_ACU();
    config.safetyReview.enabled = true;
    const messages = [{ role: 'user', content: 'U' }];
    expect(withExtraPrompts_ACU(messages, config, 'table-fill')).toBe(messages);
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
