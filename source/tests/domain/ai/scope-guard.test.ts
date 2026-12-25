import { describe, expect, it } from 'vitest';
import type { AiChatMessage, ExtraPromptsConfig } from '@domain/contracts';
import {
  SCOPE_GUARD_PROMPT,
  SAFETY_REVIEW_PROMPT,
  resolveScopeGuardTarget,
  applyExtraPrompts,
} from '@domain/ai';

describe('scope-guard', () => {
  describe('resolveScopeGuardTarget', () => {
    it('maps all known functional namespaces accurately', () => {
      expect(resolveScopeGuardTarget('table-fill')).toBe('fill');
      expect(resolveScopeGuardTarget('plot')).toBe('plot');
      expect(resolveScopeGuardTarget('agent-decision')).toBe('agent');
      expect(resolveScopeGuardTarget('agent-skillify')).toBe('agent');
      expect(resolveScopeGuardTarget('content-replace')).toBe('optimize');
      expect(resolveScopeGuardTarget('template-assistant')).toBe('template');
      expect(resolveScopeGuardTarget('summary')).toBe('summary');
      expect(resolveScopeGuardTarget('worldbook-ai')).toBe('worldbook');
      expect(resolveScopeGuardTarget('token-savings')).toBe('tokenSavings');
    });

    it('maps dynamic cont-* and token-savings:* namespaces accurately', () => {
      expect(resolveScopeGuardTarget('cont-123')).toBe('continuation');
      expect(resolveScopeGuardTarget('cont-abc-def')).toBe('continuation');
      expect(resolveScopeGuardTarget('token-savings:compress')).toBe('tokenSavings');
      expect(resolveScopeGuardTarget('token-savings:audit')).toBe('tokenSavings');
    });

    it('returns null for unknown, empty, omitted, or prototype-key namespaces', () => {
      expect(resolveScopeGuardTarget()).toBeNull();
      expect(resolveScopeGuardTarget('')).toBeNull();
      expect(resolveScopeGuardTarget('unknown-ns')).toBeNull();
      expect(resolveScopeGuardTarget('toString')).toBeNull();
      expect(resolveScopeGuardTarget('__proto__')).toBeNull();
    });
  });

  describe('applyExtraPrompts', () => {
    const baseMessages: AiChatMessage[] = [
      { role: 'system', content: 'sys-1' },
      { role: 'system', content: 'sys-2' },
      { role: 'user', content: 'hello' },
      { role: 'system', content: 'mid-sys' },
      { role: 'assistant', content: 'hi' },
    ];

    const bothEnabled: ExtraPromptsConfig = {
      scopeGuardTargets: ['fill', 'continuation'],
      safetyReviewTargets: ['fill'],
    };

    it('inserts scope guard then safety review immediately after leading contiguous system messages', () => {
      const result = applyExtraPrompts(baseMessages, bothEnabled, 'table-fill');

      expect(result).toHaveLength(7);
      expect(result[0]).toEqual({ role: 'system', content: 'sys-1' });
      expect(result[1]).toEqual({ role: 'system', content: 'sys-2' });
      expect(result[2]).toEqual({ role: 'system', content: SCOPE_GUARD_PROMPT });
      expect(result[3]).toEqual({ role: 'system', content: SAFETY_REVIEW_PROMPT });
      expect(result[4]).toEqual({ role: 'user', content: 'hello' });
      expect(result[5]).toEqual({ role: 'system', content: 'mid-sys' });
      expect(result[6]).toEqual({ role: 'assistant', content: 'hi' });

      // Pure / non-mutating check
      expect(baseMessages).toHaveLength(5);
    });

    it('inserts only scope guard when only scopeGuardTargets matches', () => {
      const result = applyExtraPrompts(baseMessages, bothEnabled, 'cont-999');

      expect(result).toHaveLength(6);
      expect(result[2]).toEqual({ role: 'system', content: SCOPE_GUARD_PROMPT });
      expect(result[3]).toEqual({ role: 'user', content: 'hello' });
    });

    it('inserts at index 0 when there are no leading system messages', () => {
      const userFirst: AiChatMessage[] = [{ role: 'user', content: 'hi' }];
      const config: ExtraPromptsConfig = {
        scopeGuardTargets: [],
        safetyReviewTargets: ['summary'],
      };

      const result = applyExtraPrompts(userFirst, config, 'summary');
      expect(result).toEqual([
        { role: 'system', content: SAFETY_REVIEW_PROMPT },
        { role: 'user', content: 'hi' },
      ]);
    });

    it('never modifies messages on connection tests or unknown namespaces', () => {
      expect(applyExtraPrompts(baseMessages, bothEnabled, 'table-fill', true)).toEqual(baseMessages);
      expect(applyExtraPrompts(baseMessages, bothEnabled, undefined)).toEqual(baseMessages);
      expect(applyExtraPrompts(baseMessages, bothEnabled, 'nonexistent')).toEqual(baseMessages);
      expect(applyExtraPrompts(baseMessages, bothEnabled, 'plot')).toEqual(baseMessages);
    });

    it('includes exact legacy prompt guidance', () => {
      expect(SCOPE_GUARD_PROMPT).toContain('【执行边界】');
      expect(SCOPE_GUARD_PROMPT).toContain('只做指令明确要求的事');
      expect(SAFETY_REVIEW_PROMPT).toContain('【审核要求】');
      expect(SAFETY_REVIEW_PROMPT).toContain('不受此约束');
    });
  });
});
