/**
 * domain/settings/api-preset-manager.ts — Pure normalization, resolution,
 * mutation, and endpoint validation helpers for API presets.
 */

import type {
  ApiPresetConfig,
  ExtraPromptsConfig,
  FeaturePresetRole,
  MutableSettingsDraft,
  ProfileSettingsState,
  ScopeGuardTarget,
} from '../contracts';
import { SCOPE_GUARD_TARGET_KEYS } from '../contracts';
import {
  VALID_SCOPE_GUARD_TARGETS,
  isPlainRecord,
  normalizeApiProtocol,
  normalizeReasoningEffort,
} from './defaults';

export const FEATURE_PRESET_ROLES: readonly FeaturePresetRole[] = [
  'table',
  'plot',
  'recall',
  'agent',
  'optimization',
  'continuation',
  'templateAssistant',
  'supportAssistant',
];

const FEATURE_PRESET_ROLE_SET: ReadonlySet<string> = new Set<FeaturePresetRole>(FEATURE_PRESET_ROLES);

export type MutableProfileDraft = MutableSettingsDraft['profiles'][string];

export function isFeaturePresetRole(value: string): value is FeaturePresetRole {
  return FEATURE_PRESET_ROLE_SET.has(value);
}

function readString(record: Readonly<Record<string, unknown>>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string') {
      return value;
    }
  }
  return undefined;
}

function readFiniteNumber(record: Readonly<Record<string, unknown>>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === 'string' && value.trim() !== '') {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  return undefined;
}

function readBoolean(record: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'boolean') {
      return value;
    }
    if (typeof value === 'string') {
      const lower = value.trim().toLowerCase();
      if (lower === 'true' || lower === '1') return true;
      if (lower === 'false' || lower === '0') return false;
    }
  }
  return undefined;
}

function collectScopeGuardTargets(raw: unknown): ScopeGuardTarget[] {
  const found = new Set<ScopeGuardTarget>();

  if (raw === true) {
    return [...SCOPE_GUARD_TARGET_KEYS];
  }

  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string' && VALID_SCOPE_GUARD_TARGETS.has(item)) {
        found.add(item as ScopeGuardTarget);
      }
    }
  } else if (isPlainRecord(raw)) {
    let sawExplicitTarget = false;
    if ('targets' in raw && (Array.isArray(raw['targets']) || isPlainRecord(raw['targets']))) {
      for (const target of collectScopeGuardTargets(raw['targets'])) {
        found.add(target);
        sawExplicitTarget = true;
      }
    }

    for (const key of SCOPE_GUARD_TARGET_KEYS) {
      if (Object.prototype.hasOwnProperty.call(raw, key)) {
        sawExplicitTarget = true;
        if (raw[key] === true) {
          found.add(key);
        }
      }
    }

    if (!sawExplicitTarget && raw['enabled'] === true) {
      return [...SCOPE_GUARD_TARGET_KEYS];
    }
  }

  return SCOPE_GUARD_TARGET_KEYS.filter(key => found.has(key));
}

function normalizeCustomHeaders(raw: unknown): Record<string, string> {
  let source: unknown = raw;
  if (typeof source === 'string') {
    const trimmed = source.trim();
    if (!trimmed) {
      return {};
    }
    try {
      source = JSON.parse(trimmed) as unknown;
    } catch {
      return {};
    }
  }

  if (!isPlainRecord(source)) {
    return {};
  }

  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    const trimmedKey = key.trim();
    if (!trimmedKey || value === null || value === undefined) {
      continue;
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      headers[trimmedKey] = String(value);
    }
  }
  return headers;
}

function sanitizePresetIdSegment(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'default';
}

/**
 * Normalizes extra prompt flags (scope guard & safety review targets) from
 * either vnext `ExtraPromptsConfig` or legacy `scopeGuardPrompt` /
 * `safetyReviewPrompt` shapes.
 */
export function normalizeExtraPromptsConfig(
  raw: unknown,
  legacySource?: Readonly<Record<string, unknown>>,
): ExtraPromptsConfig {
  const scopeSet = new Set<ScopeGuardTarget>();
  const safetySet = new Set<ScopeGuardTarget>();

  if (isPlainRecord(raw)) {
    const scopeInput = raw['scopeGuardTargets'] ?? raw['scopeGuard'] ?? raw['scopeGuardPrompt'];
    const safetyInput = raw['safetyReviewTargets'] ?? raw['safetyReview'] ?? raw['safetyReviewPrompt'];

    for (const target of collectScopeGuardTargets(scopeInput)) {
      scopeSet.add(target);
    }
    for (const target of collectScopeGuardTargets(safetyInput)) {
      safetySet.add(target);
    }
  }

  if (legacySource) {
    const legacyScope =
      legacySource['scopeGuardPrompt'] ??
      legacySource['scopeGuardTargets'] ??
      legacySource['scopeGuard'];
    const legacySafety =
      legacySource['safetyReviewPrompt'] ??
      legacySource['safetyReviewTargets'] ??
      legacySource['safetyReview'];

    if (scopeSet.size === 0 && legacyScope !== undefined) {
      for (const target of collectScopeGuardTargets(legacyScope)) {
        scopeSet.add(target);
      }
    }
    if (safetySet.size === 0 && legacySafety !== undefined) {
      for (const target of collectScopeGuardTargets(legacySafety)) {
        safetySet.add(target);
      }
    }
  }

  return {
    scopeGuardTargets: SCOPE_GUARD_TARGET_KEYS.filter(key => scopeSet.has(key)),
    safetyReviewTargets: SCOPE_GUARD_TARGET_KEYS.filter(key => safetySet.has(key)),
  };
}

/**
 * Normalizes an API preset record from either vnext or legacy formats into a
 * fresh, validated `ApiPresetConfig`.
 */
export function normalizeApiPreset(raw: unknown, fallbackId?: string): ApiPresetConfig {
  const record = isPlainRecord(raw) ? raw : {};

  const rawId = readString(record, ['id', 'presetId'])?.trim() ?? '';
  const rawName = readString(record, ['name', 'label', 'title'])?.trim() ?? '';
  const trimmedFallbackId = typeof fallbackId === 'string' ? fallbackId.trim() : '';

  const id = rawId || trimmedFallbackId || (rawName ? `preset_${sanitizePresetIdSegment(rawName)}` : 'preset_default');
  const name = rawName || id;

  const protocolRaw =
    record['protocol'] ??
    record['apiProtocol'] ??
    record['apiFormat'] ??
    record['format'] ??
    record['provider'];

  const endpoint = (readString(record, ['endpoint', 'apiUrl', 'api_url', 'url', 'baseUrl', 'base_url']) ?? '').trim();
  const apiKey = (readString(record, ['apiKey', 'api_key', 'key']) ?? '').trim();
  const model = (readString(record, ['model', 'modelName', 'model_name']) ?? '').trim();

  const stream = readBoolean(record, ['stream', 'streaming']) ?? true;
  const reasoningEffort = normalizeReasoningEffort(
    record['reasoningEffort'] ?? record['reasoning_effort'],
  );

  const rawTemp = readFiniteNumber(record, ['temperature']);
  const temperature = rawTemp !== undefined ? Math.min(2, Math.max(0, rawTemp)) : 0.7;

  const rawMaxTokens = readFiniteNumber(record, ['maxTokens', 'max_tokens']);
  const maxTokens = rawMaxTokens !== undefined ? Math.max(0, Math.trunc(rawMaxTokens)) : 4096;

  const rawContextLimit = readFiniteNumber(record, [
    'contextLimitTokens',
    'context_limit_tokens',
    'contextLimit',
    'maxContextTokens',
  ]);
  const contextLimitTokens = rawContextLimit !== undefined ? Math.max(0, Math.trunc(rawContextLimit)) : 0;

  const rawConcurrency = readFiniteNumber(record, ['maxConcurrency', 'max_concurrency', 'concurrency']);
  const maxConcurrency = rawConcurrency !== undefined ? Math.max(1, Math.trunc(rawConcurrency)) : 4;

  const rawRateLimit = readFiniteNumber(record, ['rateLimitRpm', 'rate_limit_rpm', 'rpm']);
  const rateLimitRpm = rawRateLimit !== undefined ? Math.max(0, Math.trunc(rawRateLimit)) : 0;

  const customHeaders = normalizeCustomHeaders(
    record['customHeaders'] ?? record['custom_headers'] ?? record['headers'],
  );

  const extraPrompts = normalizeExtraPromptsConfig(
    record['extraPrompts'] ?? record['extra_prompts'],
    record,
  );

  const promptPostProcessing = readString(record, [
    'promptPostProcessing',
    'prompt_post_processing',
  ])?.trim();

  const normalized: ApiPresetConfig = {
    id,
    name,
    protocol: normalizeApiProtocol(protocolRaw),
    endpoint,
    apiKey,
    model,
    stream,
    reasoningEffort,
    temperature,
    maxTokens,
    contextLimitTokens,
    maxConcurrency,
    rateLimitRpm,
    customHeaders,
    extraPrompts,
  };

  if (promptPostProcessing) {
    return {
      ...normalized,
      promptPostProcessing,
    };
  }

  return normalized;
}

/**
 * Resolves the effective API preset for an optional feature role or explicit
 * preset ID.
 *
 * Resolution order:
 * 1. `explicitPresetId` (when found)
 * 2. `profile.featurePresetIds[role]` (when found)
 * 3. `profile.activeApiPresetId` (when found)
 * 4. First preset in `profile.apiPresets`, or `null` when empty.
 */
export function resolveEffectiveApiPreset(
  profile: ProfileSettingsState,
  role?: FeaturePresetRole,
  explicitPresetId?: string,
): ApiPresetConfig | null {
  const presets = profile.apiPresets;
  if (presets.length === 0) {
    return null;
  }

  const findById = (id: string | undefined): ApiPresetConfig | null => {
    const trimmed = typeof id === 'string' ? id.trim() : '';
    if (!trimmed) return null;
    return presets.find(preset => preset.id === trimmed) ?? null;
  };

  if (explicitPresetId) {
    const explicit = findById(explicitPresetId);
    if (explicit) return explicit;
  }

  if (role) {
    const rolePreset = findById(profile.featurePresetIds[role]);
    if (rolePreset) return rolePreset;
  }

  const active = findById(profile.activeApiPresetId);
  if (active) return active;

  return presets[0] ?? null;
}

/**
 * Inserts or updates an API preset in a mutable profile draft.
 * Automatically activates the first inserted preset if none is active.
 */
export function upsertApiPresetInProfile(
  draftProfile: MutableProfileDraft,
  preset: ApiPresetConfig,
): { updated: boolean; preset: ApiPresetConfig } {
  const normalized = normalizeApiPreset(preset);
  const existingIndex = draftProfile.apiPresets.findIndex(item => item.id === normalized.id);

  if (existingIndex >= 0) {
    draftProfile.apiPresets[existingIndex] = normalized;
    return { updated: true, preset: normalized };
  }

  draftProfile.apiPresets.push(normalized);
  if (!draftProfile.activeApiPresetId.trim()) {
    draftProfile.activeApiPresetId = normalized.id;
  }
  return { updated: false, preset: normalized };
}

/**
 * Deletes an API preset from a mutable profile draft and cleanly removes any
 * orphaned `activeApiPresetId` and `featurePresetIds` references.
 */
export function deleteApiPresetInProfile(
  draftProfile: MutableProfileDraft,
  presetId: string,
): { deleted: boolean; clearedRoles: FeaturePresetRole[] } {
  const targetId = presetId.trim();
  const index = draftProfile.apiPresets.findIndex(item => item.id === targetId);
  if (index === -1) {
    return { deleted: false, clearedRoles: [] };
  }

  draftProfile.apiPresets.splice(index, 1);

  if (draftProfile.activeApiPresetId === targetId) {
    draftProfile.activeApiPresetId = '';
  }

  const clearedRoles: FeaturePresetRole[] = [];
  for (const role of FEATURE_PRESET_ROLES) {
    if (draftProfile.featurePresetIds[role] === targetId) {
      delete draftProfile.featurePresetIds[role];
      clearedRoles.push(role);
    }
  }

  return { deleted: true, clearedRoles };
}

/**
 * Validates that an endpoint string is an `http:` or `https:` URL with a
 * non-empty hostname. Rejects empty strings and unsafe schemes (`javascript:`,
 * `data:`, `file:`, etc.).
 */
export function validateHttpEndpoint(url: string): { valid: boolean; reason?: string } {
  if (typeof url !== 'string') {
    return { valid: false, reason: 'Endpoint URL must be a string.' };
  }

  const trimmed = url.trim();
  if (!trimmed) {
    return { valid: false, reason: 'Endpoint URL cannot be empty.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, reason: 'Endpoint URL is not a valid absolute URL.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      valid: false,
      reason: `Unsupported URL protocol "${parsed.protocol}". Only http: and https: are allowed.`,
    };
  }

  if (!parsed.hostname) {
    return { valid: false, reason: 'Endpoint URL must include a hostname.' };
  }

  return { valid: true };
}
