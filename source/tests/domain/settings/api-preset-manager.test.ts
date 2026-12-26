import { describe, expect, it } from 'vitest';
import {
  createDefaultApiPreset,
  createDefaultAutoFillSettings,
  createDefaultExtraPromptsConfig,
  createDefaultGlobalMeta,
  createDefaultProfileSettings,
  createDefaultSettingsSnapshot,
  deleteApiPresetInProfile,
  isReservedIsolationCode,
  normalizeApiPreset,
  normalizeApiProtocol,
  normalizeExtraPromptsConfig,
  normalizeIsolationCode,
  normalizeReasoningEffort,
  resolveEffectiveApiPreset,
  upsertApiPresetInProfile,
  validateHttpEndpoint,
  type MutableProfileDraft,
} from '../../../src/domain/settings';
import type { ProfileSettingsState } from '../../../src/domain/contracts';

function makeMutableProfile(): MutableProfileDraft {
  const base = createDefaultProfileSettings();
  return {
    version: base.version,
    apiPresets: [],
    activeApiPresetId: '',
    featurePresetIds: {},
    autoFill: { ...base.autoFill },
    activeTemplatePresetName: '',
    tableUpdateLocks: {},
    specialIndexLocks: {},
    sections: {},
  };
}

describe('defaults & primitive validators', () => {
  it('allocates fresh default instances on every call', () => {
    const gm1 = createDefaultGlobalMeta();
    const gm2 = createDefaultGlobalMeta();
    expect(gm1).toEqual(gm2);
    expect(gm1).not.toBe(gm2);
    expect(gm1.isolationCodeList).not.toBe(gm2.isolationCodeList);

    const ep1 = createDefaultExtraPromptsConfig();
    const ep2 = createDefaultExtraPromptsConfig();
    expect(ep1.scopeGuardTargets).not.toBe(ep2.scopeGuardTargets);
    expect(ep1.safetyReviewTargets).not.toBe(ep2.safetyReviewTargets);

    const p1 = createDefaultApiPreset();
    const p2 = createDefaultApiPreset();
    expect(p1).not.toBe(p2);
    expect(p1.customHeaders).not.toBe(p2.customHeaders);
    expect(p1.extraPrompts).not.toBe(p2.extraPrompts);

    const sharedHeaders = { 'X-Test': '1' };
    const overridden = createDefaultApiPreset({ customHeaders: sharedHeaders });
    sharedHeaders['X-Test'] = 'mutated';
    expect(overridden.customHeaders['X-Test']).toBe('1');

    expect(createDefaultAutoFillSettings()).not.toBe(createDefaultAutoFillSettings());
    expect(createDefaultProfileSettings()).not.toBe(createDefaultProfileSettings());

    const s1 = createDefaultSettingsSnapshot();
    const s2 = createDefaultSettingsSnapshot();
    expect(s1.profiles).not.toBe(s2.profiles);
    expect(s1.profile).not.toBe(s2.profile);
    expect(s1.profile).toBe(s1.profiles['']);
  });

  it('validates reserved isolation codes correctly', () => {
    expect(isReservedIsolationCode('')).toBe(false);
    expect(isReservedIsolationCode('   ')).toBe(false);
    expect(isReservedIsolationCode('slot-alpha')).toBe(false);
    expect(isReservedIsolationCode('角色A')).toBe(false);

    expect(isReservedIsolationCode('default')).toBe(true);
    expect(isReservedIsolationCode('DEFAULT')).toBe(true);
    expect(isReservedIsolationCode(' Default ')).toBe(true);
    expect(isReservedIsolationCode('__default__')).toBe(true);
    expect(isReservedIsolationCode('__DEFAULT__')).toBe(true);
  });

  it('normalizes isolation codes, reasoning efforts, and API protocols', () => {
    expect(normalizeIsolationCode('  story-1  ')).toBe('story-1');
    expect(normalizeIsolationCode(null)).toBe('');
    expect(normalizeIsolationCode(123)).toBe('');

    expect(normalizeReasoningEffort('HIGH')).toBe('high');
    expect(normalizeReasoningEffort('xhigh')).toBe('xhigh');
    expect(normalizeReasoningEffort(false)).toBe('false');
    expect(normalizeReasoningEffort('none')).toBe('false');
    // AI-01 master parity: unspecified/unknown reasoningEffort defaults to 'medium'.
    expect(normalizeReasoningEffort('unknown-value')).toBe('medium');
    expect(normalizeReasoningEffort(undefined)).toBe('medium');

    expect(normalizeApiProtocol('anthropic')).toBe('anthropic');
    expect(normalizeApiProtocol('claude')).toBe('anthropic');
    expect(normalizeApiProtocol('google')).toBe('gemini');
    expect(normalizeApiProtocol('openai-compatible')).toBe('openai');
    expect(normalizeApiProtocol('custom')).toBe('custom');
    expect(normalizeApiProtocol(undefined)).toBe('openai');
  });
});

describe('api-preset-manager', () => {
  it('normalizes vnext API preset fields cleanly', () => {
    const preset = normalizeApiPreset({
      id: 'preset_vnext',
      name: 'Main OpenAI',
      protocol: 'openai',
      endpoint: 'https://api.example.com/v1/chat/completions',
      apiKey: 'sk-test-123',
      model: 'gpt-4o',
      stream: false,
      reasoningEffort: 'medium',
      temperature: 0.4,
      maxTokens: 2048,
      contextLimitTokens: 128000,
      maxConcurrency: 3,
      rateLimitRpm: 60,
      customHeaders: { 'X-Custom': 'abc', 'X-Num': 42 },
      extraPrompts: {
        scopeGuardTargets: ['fill', 'plot', 'invalid-key'],
        safetyReviewTargets: ['summary'],
      },
      promptPostProcessing: 'merge',
    });

    expect(preset).toEqual({
      id: 'preset_vnext',
      name: 'Main OpenAI',
      protocol: 'openai',
      endpoint: 'https://api.example.com/v1/chat/completions',
      apiKey: 'sk-test-123',
      model: 'gpt-4o',
      stream: false,
      reasoningEffort: 'medium',
      temperature: 0.4,
      maxTokens: 2048,
      contextLimitTokens: 128000,
      maxConcurrency: 3,
      rateLimitRpm: 60,
      customHeaders: { 'X-Custom': 'abc', 'X-Num': '42' },
      extraPrompts: {
        scopeGuardTargets: ['fill', 'plot'],
        safetyReviewTargets: ['summary'],
      },
      promptPostProcessing: 'merge',
      sendChannel: 'tavern',
    });
  });

  it('normalizes legacy API preset fields and scopeGuardPrompt flags', () => {
    const preset = normalizeApiPreset(
      {
        name: 'Legacy Claude',
        provider: 'claude',
        apiUrl: 'https://legacy.example.com/v1/messages',
        api_key: ' sk-legacy ',
        model_name: 'claude-sonnet-4',
        stream: 'true',
        reasoning_effort: 'high',
        temperature: 99,
        max_tokens: 8192.7,
        maxContextTokens: 200000,
        concurrency: 0,
        rpm: -5,
        headers: JSON.stringify({ 'anthropic-version': '2023-06-01' }),
        scopeGuardPrompt: { fill: true, plot: false, agent: true },
        safetyReviewPrompt: { enabled: true },
        prompt_post_processing: 'semi',
      },
      'legacy_fallback_1',
    );

    expect(preset.id).toBe('legacy_fallback_1');
    expect(preset.protocol).toBe('anthropic');
    expect(preset.endpoint).toBe('https://legacy.example.com/v1/messages');
    expect(preset.apiKey).toBe('sk-legacy');
    expect(preset.model).toBe('claude-sonnet-4');
    expect(preset.stream).toBe(true);
    expect(preset.reasoningEffort).toBe('high');
    expect(preset.temperature).toBe(2);
    expect(preset.maxTokens).toBe(8192);
    expect(preset.contextLimitTokens).toBe(200000);
    expect(preset.maxConcurrency).toBe(0);
    expect(preset.rateLimitRpm).toBe(0);
    expect(preset.customHeaders).toEqual({ 'anthropic-version': '2023-06-01' });
    expect(preset.extraPrompts.scopeGuardTargets).toEqual(['fill', 'agent']);
    // AI-16 master parity: transitional `{ enabled: true }` without explicit target flags enables none.
    expect(preset.extraPrompts.safetyReviewTargets).toEqual([]);
    expect(preset.promptPostProcessing).toBe('semi');
  });

  it('normalizes boolean scopeGuardPrompt and handles invalid inputs safely', () => {
    // AI-16 master parity: bare boolean `true` without explicit targets enables none.
    const extra = normalizeExtraPromptsConfig(null, { scopeGuardPrompt: true });
    expect(extra.scopeGuardTargets).toEqual([]);
    expect(extra.safetyReviewTargets).toEqual([]);

    const fallback = normalizeApiPreset(null, 'fallback_id');
    expect(fallback.id).toBe('fallback_id');
    expect(fallback.name).toBe('fallback_id');
    expect(fallback.protocol).toBe('openai');
    expect(fallback.temperature).toBe(1);
    expect(fallback.maxTokens).toBe(60000);
    expect(fallback.maxConcurrency).toBe(0);
    expect(fallback.stream).toBe(false);
    expect(fallback.sendChannel).toBe('tavern');
    expect(fallback.promptPostProcessing).toBe('strict');
  });

  it('aligns default API preset bounds with d681465c and preserves explicit empty promptPostProcessing', () => {
    const def = createDefaultApiPreset();
    expect(def.stream).toBe(false);
    expect(def.temperature).toBe(1.0);
    expect(def.maxTokens).toBe(60000);
    expect(def.maxConcurrency).toBe(0);
    expect(def.sendChannel).toBe('tavern');
    expect(def.promptPostProcessing).toBe('strict');

    const explicitEmpty = normalizeApiPreset({
      name: 'Passthrough',
      promptPostProcessing: '',
      maxConcurrency: '',
    });
    expect(explicitEmpty.promptPostProcessing).toBe('');
    expect(explicitEmpty.maxConcurrency).toBe(0);
    expect(explicitEmpty.stream).toBe(false);
    expect(explicitEmpty.sendChannel).toBe('tavern');

    const defaultEmpty = createDefaultApiPreset({ promptPostProcessing: '' });
    expect(defaultEmpty.promptPostProcessing).toBe('');
  });

  it('resolves effective API preset by explicit id, role, active id, and fallback', () => {
    const p1 = createDefaultApiPreset({ id: 'p1', name: 'First' });
    const p2 = createDefaultApiPreset({ id: 'p2', name: 'Active' });
    const p3 = createDefaultApiPreset({ id: 'p3', name: 'Plot Role' });
    const p4 = createDefaultApiPreset({ id: 'p4', name: 'Explicit' });

    const profile: ProfileSettingsState = {
      ...createDefaultProfileSettings(),
      apiPresets: [p1, p2, p3, p4],
      activeApiPresetId: 'p2',
      featurePresetIds: { plot: 'p3' },
    };

    expect(resolveEffectiveApiPreset(profile, 'plot', 'p4')?.id).toBe('p4');
    // AI-03 master parity: explicit non-existent preset fails loudly instead of silently switching.
    expect(() => resolveEffectiveApiPreset(profile, 'plot', 'missing')).toThrow(/已不存在/);
    expect(resolveEffectiveApiPreset(profile, 'plot')?.id).toBe('p3');
    expect(resolveEffectiveApiPreset(profile, 'recall')?.id).toBe('p2');
    expect(resolveEffectiveApiPreset(profile)?.id).toBe('p2');

    const profileWithStaleActive: ProfileSettingsState = {
      ...profile,
      activeApiPresetId: 'gone',
    };
    expect(resolveEffectiveApiPreset(profileWithStaleActive, 'agent')?.id).toBe('p1');

    const profileWithNameRole: ProfileSettingsState = {
      ...profile,
      featurePresetIds: { plot: 'Plot Role' },
    };
    expect(resolveEffectiveApiPreset(profileWithNameRole, 'plot')?.id).toBe('p3');

    expect(resolveEffectiveApiPreset(createDefaultProfileSettings())).toBeNull();
  });

  it('upserts and deletes API presets while cleaning orphan references', () => {
    const draft = makeMutableProfile();

    const insert1 = upsertApiPresetInProfile(
      draft,
      createDefaultApiPreset({ id: 'a', name: 'Alpha', endpoint: 'https://a.example.com' }),
    );
    expect(insert1.updated).toBe(false);
    expect(draft.activeApiPresetId).toBe('a');

    const insert2 = upsertApiPresetInProfile(
      draft,
      createDefaultApiPreset({ id: 'b', name: 'Beta', endpoint: 'https://b.example.com' }),
    );
    expect(insert2.updated).toBe(false);
    expect(draft.activeApiPresetId).toBe('a');

    const update1 = upsertApiPresetInProfile(
      draft,
      createDefaultApiPreset({ id: 'a', name: 'Alpha Updated', endpoint: 'https://a2.example.com' }),
    );
    expect(update1.updated).toBe(true);
    expect(draft.apiPresets).toHaveLength(2);
    expect(draft.apiPresets[0]?.name).toBe('Alpha Updated');

    draft.featurePresetIds.table = 'a';
    draft.featurePresetIds.plot = 'a';
    draft.featurePresetIds.recall = 'b';

    const missing = deleteApiPresetInProfile(draft, 'nonexistent');
    expect(missing).toEqual({ deleted: false, clearedRoles: [] });

    const deleted = deleteApiPresetInProfile(draft, 'a');
    expect(deleted.deleted).toBe(true);
    expect(deleted.clearedRoles).toEqual(['table', 'plot']);
    // Deleting the active preset re-projects to the first remaining preset.
    expect(draft.activeApiPresetId).toBe('b');
    expect(draft.featurePresetIds.table).toBeUndefined();
    expect(draft.featurePresetIds.plot).toBeUndefined();
    expect(draft.featurePresetIds.recall).toBe('b');
    expect(draft.apiPresets.map(p => p.id)).toEqual(['b']);
  });

  it('normalizes nested legacy apiConfig losslessly including headers, format, and channel', () => {
    const preset = normalizeApiPreset({
      name: 'Nested Claude',
      apiMode: 'custom',
      nonPrefillSupport: true,
      publicServiceMode: true,
      jsonFormatOutput: true,
      apiConfig: {
        url: 'https://relay.example.com/v1',
        apiKey: 'sk-relay-key',
        model: 'claude-sonnet-4-5',
        customApiFormat: 'claude_messages',
        sendChannel: 'tavern',
        max_tokens: 16384,
        temperature: 0.3,
        bodyParams: 'top_k: 40',
        excludeBodyParams: 'top_p, presence_penalty',
        requestHeaders: 'X-Custom-One: alpha\nX-Custom-Two: beta:gamma',
        promptPostProcessing: 'strict',
        preserveMultipleSystem: false,
        uniqueSessionHeaderEnabled: true,
        uniqueSessionHeaderName: 'x-my-session',
        streamingEnabled: false,
        reasoningEffort: 'high',
        extraPrompts: {
          scopeGuard: { fill: true, plot: false },
          safetyReview: { summary: true },
        },
      },
    });

    expect(preset.protocol).toBe('anthropic');
    expect(preset.endpoint).toBe('https://relay.example.com/v1');
    expect(preset.apiKey).toBe('sk-relay-key');
    expect(preset.model).toBe('claude-sonnet-4-5');
    expect(preset.customApiFormat).toBe('claude_messages');
    expect(preset.sendChannel).toBe('tavern');
    expect(preset.maxTokens).toBe(16384);
    expect(preset.temperature).toBe(0.3);
    expect(preset.stream).toBe(false);
    expect(preset.reasoningEffort).toBe('high');
    expect(preset.bodyParams).toBe('top_k: 40');
    expect(preset.excludeBodyParams).toBe('top_p, presence_penalty');
    expect(preset.requestHeadersRaw).toBe('X-Custom-One: alpha\nX-Custom-Two: beta:gamma');
    expect(preset.customHeaders).toEqual({
      'X-Custom-One': 'alpha',
      'X-Custom-Two': 'beta:gamma',
    });
    expect(preset.promptPostProcessing).toBe('strict');
    expect(preset.preserveMultipleSystem).toBe(false);
    expect(preset.nonPrefillSupport).toBe(true);
    expect(preset.publicServiceMode).toBe(true);
    expect(preset.jsonFormatOutput).toBe(true);
    expect(preset.uniqueSessionHeaderEnabled).toBe(true);
    expect(preset.uniqueSessionHeaderName).toBe('x-my-session');
    expect(preset.extraPrompts.scopeGuardTargets).toEqual(['fill']);
    expect(preset.extraPrompts.safetyReviewTargets).toEqual(['summary']);
  });

  it('validates HTTP/HTTPS endpoints and rejects unsafe schemes', () => {
    expect(validateHttpEndpoint('https://api.openai.com/v1/chat/completions')).toEqual({ valid: true });
    expect(validateHttpEndpoint('http://localhost:8080/v1')).toEqual({ valid: true });
    expect(validateHttpEndpoint('  https://example.com  ')).toEqual({ valid: true });

    expect(validateHttpEndpoint('').valid).toBe(false);
    expect(validateHttpEndpoint('   ').valid).toBe(false);
    expect(validateHttpEndpoint('javascript:alert(1)').valid).toBe(false);
    expect(validateHttpEndpoint('data:text/plain,hello').valid).toBe(false);
    expect(validateHttpEndpoint('file:///etc/passwd').valid).toBe(false);
    expect(validateHttpEndpoint('not-a-url').valid).toBe(false);
  });
});
