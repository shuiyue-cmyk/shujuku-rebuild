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
  'agentSkill',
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

function readStringFromSources(
  primary: Readonly<Record<string, unknown>>,
  nested: Readonly<Record<string, unknown>> | null,
  keys: readonly string[],
): string | undefined {
  const fromPrimary = readString(primary, keys);
  if (fromPrimary !== undefined) return fromPrimary;
  if (nested) return readString(nested, keys);
  return undefined;
}

function readFiniteNumberFromSources(
  primary: Readonly<Record<string, unknown>>,
  nested: Readonly<Record<string, unknown>> | null,
  keys: readonly string[],
): number | undefined {
  const fromPrimary = readFiniteNumber(primary, keys);
  if (fromPrimary !== undefined) return fromPrimary;
  if (nested) return readFiniteNumber(nested, keys);
  return undefined;
}

function readBooleanFromSources(
  primary: Readonly<Record<string, unknown>>,
  nested: Readonly<Record<string, unknown>> | null,
  keys: readonly string[],
): boolean | undefined {
  const fromPrimary = readBoolean(primary, keys);
  if (fromPrimary !== undefined) return fromPrimary;
  if (nested) return readBoolean(nested, keys);
  return undefined;
}

function protocolFromCustomApiFormat(format: string | undefined): ApiPresetConfig['protocol'] | undefined {
  if (!format) return undefined;
  const lower = format.trim().toLowerCase();
  if (lower === 'claude_messages') return 'anthropic';
  if (lower === 'gemini_interactions' || lower === 'gemini_generate_content') return 'gemini';
  if (lower === 'openai_compat' || lower === 'openai_responses') return 'openai';
  return undefined;
}

function normalizeCustomHeaders(raw: unknown): Record<string, string> {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      return {};
    }
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isPlainRecord(parsed)) {
        return normalizeCustomHeaders(parsed);
      }
    } catch {
      // Fall through to newline-separated "Key: Value" header parsing.
    }
    const headers: Record<string, string> = {};
    for (const line of trimmed.split(/\r?\n/)) {
      const cleanLine = line.trim();
      if (!cleanLine) continue;
      const colonIdx = cleanLine.indexOf(':');
      if (colonIdx < 1) continue;
      const key = cleanLine.slice(0, colonIdx).trim();
      const value = cleanLine.slice(colonIdx + 1).trim();
      if (!key) continue;
      headers[key] = value;
    }
    return headers;
  }

  if (!isPlainRecord(raw)) {
    return {};
  }

  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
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
  const nested = isPlainRecord(record['apiConfig']) ? record['apiConfig'] : null;

  const rawId = readString(record, ['id', 'presetId'])?.trim() ?? '';
  const rawName = readString(record, ['name', 'label', 'title'])?.trim() ?? '';
  const trimmedFallbackId = typeof fallbackId === 'string' ? fallbackId.trim() : '';

  const id = rawId || trimmedFallbackId || (rawName ? `preset_${sanitizePresetIdSegment(rawName)}` : 'preset_default');
  const name = rawName || id;

  const customApiFormat = readStringFromSources(record, nested, [
    'customApiFormat',
    'custom_api_format',
  ])?.trim();

  const protocolRaw =
    record['protocol'] ??
    record['apiProtocol'] ??
    record['apiFormat'] ??
    record['format'] ??
    record['provider'] ??
    nested?.['protocol'] ??
    nested?.['apiProtocol'] ??
    nested?.['apiFormat'] ??
    nested?.['format'] ??
    nested?.['provider'];

  const derivedProtocol =
    protocolRaw !== undefined && protocolRaw !== null && String(protocolRaw).trim() !== ''
      ? normalizeApiProtocol(protocolRaw)
      : (protocolFromCustomApiFormat(customApiFormat) ?? normalizeApiProtocol(protocolRaw));

  const endpoint = (
    readStringFromSources(record, nested, [
      'endpoint',
      'apiUrl',
      'api_url',
      'url',
      'baseUrl',
      'base_url',
    ]) ?? ''
  ).trim();
  const apiKey = (readStringFromSources(record, nested, ['apiKey', 'api_key', 'key']) ?? '').trim();
  const model = (
    readStringFromSources(record, nested, ['model', 'modelName', 'model_name']) ?? ''
  ).trim();

  const stream =
    readBooleanFromSources(record, nested, ['stream', 'streaming', 'streamingEnabled']) ?? false;
  const reasoningEffort = normalizeReasoningEffort(
    record['reasoningEffort'] ??
      record['reasoning_effort'] ??
      nested?.['reasoningEffort'] ??
      nested?.['reasoning_effort'],
  );

  const rawTemp = readFiniteNumberFromSources(record, nested, ['temperature']);
  const temperature = rawTemp !== undefined ? Math.min(2, Math.max(0, rawTemp)) : 1.0;

  const rawMaxTokens = readFiniteNumberFromSources(record, nested, ['maxTokens', 'max_tokens']);
  const maxTokens = rawMaxTokens !== undefined ? Math.max(0, Math.trunc(rawMaxTokens)) : 60000;

  const rawContextLimit = readFiniteNumberFromSources(record, nested, [
    'contextLimitTokens',
    'context_limit_tokens',
    'contextLimit',
    'maxContextTokens',
  ]);
  const contextLimitTokens = rawContextLimit !== undefined ? Math.max(0, Math.trunc(rawContextLimit)) : 0;

  const rawConcurrency = readFiniteNumberFromSources(record, nested, [
    'maxConcurrency',
    'max_concurrency',
    'concurrency',
  ]);
  const maxConcurrency = rawConcurrency !== undefined ? Math.max(0, Math.trunc(rawConcurrency)) : 0;

  const rawRateLimit = readFiniteNumberFromSources(record, nested, [
    'rateLimitRpm',
    'rate_limit_rpm',
    'rpm',
  ]);
  const rateLimitRpm = rawRateLimit !== undefined ? Math.max(0, Math.trunc(rawRateLimit)) : 0;

  const headersSource =
    record['customHeaders'] ??
    record['custom_headers'] ??
    record['requestHeaders'] ??
    record['headers'] ??
    nested?.['requestHeaders'] ??
    nested?.['customHeaders'] ??
    nested?.['custom_headers'] ??
    nested?.['headers'];
  const customHeaders = normalizeCustomHeaders(headersSource);

  const explicitHeadersRaw = readStringFromSources(record, nested, ['requestHeadersRaw']);
  const requestHeadersRaw =
    explicitHeadersRaw !== undefined && explicitHeadersRaw.trim().length > 0
      ? explicitHeadersRaw
      : typeof headersSource === 'string' && headersSource.trim().length > 0
        ? headersSource
        : undefined;

  const primaryExtra = normalizeExtraPromptsConfig(
    record['extraPrompts'] ??
      record['extra_prompts'] ??
      nested?.['extraPrompts'] ??
      nested?.['extra_prompts'],
    record,
  );
  const extraPrompts =
    primaryExtra.scopeGuardTargets.length === 0 &&
    primaryExtra.safetyReviewTargets.length === 0 &&
    nested
      ? normalizeExtraPromptsConfig(nested['extraPrompts'] ?? nested['extra_prompts'], nested)
      : primaryExtra;

  const rawPromptPostProcessing = readStringFromSources(record, nested, [
    'promptPostProcessing',
    'prompt_post_processing',
  ]);
  // Explicit '' means "unselected / pass-through" and MUST be preserved; only undefined defaults to 'strict'.
  const promptPostProcessing =
    rawPromptPostProcessing !== undefined ? rawPromptPostProcessing.trim() : 'strict';

  const sendChannelRaw = readStringFromSources(record, nested, [
    'sendChannel',
    'send_channel',
  ])?.trim().toLowerCase();
  const sendChannel: 'tavern' | 'direct' = sendChannelRaw === 'direct' ? 'direct' : 'tavern';

  const bodyParams = readStringFromSources(record, nested, ['bodyParams', 'body_params']);
  const excludeBodyParams = readStringFromSources(record, nested, [
    'excludeBodyParams',
    'exclude_body_params',
  ]);
  const preserveMultipleSystem = readBooleanFromSources(record, nested, [
    'preserveMultipleSystem',
    'preserve_multiple_system',
  ]);
  const nonPrefillSupport = readBooleanFromSources(record, nested, [
    'nonPrefillSupport',
    'non_prefill_support',
  ]);
  const publicServiceMode = readBooleanFromSources(record, nested, [
    'publicServiceMode',
    'public_service_mode',
  ]);
  const jsonFormatOutput = readBooleanFromSources(record, nested, [
    'jsonFormatOutput',
    'json_format_output',
  ]);
  const uniqueSessionHeaderEnabled = readBooleanFromSources(record, nested, [
    'uniqueSessionHeaderEnabled',
    'unique_session_header_enabled',
  ]);
  const uniqueSessionHeaderName = readStringFromSources(record, nested, [
    'uniqueSessionHeaderName',
    'unique_session_header_name',
  ])?.trim();

  const normalized: ApiPresetConfig = {
    id,
    name,
    protocol: derivedProtocol,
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
    promptPostProcessing,
    sendChannel,
    ...(customApiFormat ? { customApiFormat } : {}),
    ...(bodyParams !== undefined && bodyParams.length > 0 ? { bodyParams } : {}),
    ...(excludeBodyParams !== undefined && excludeBodyParams.length > 0 ? { excludeBodyParams } : {}),
    ...(requestHeadersRaw !== undefined ? { requestHeadersRaw } : {}),
    ...(preserveMultipleSystem !== undefined ? { preserveMultipleSystem } : {}),
    ...(nonPrefillSupport !== undefined ? { nonPrefillSupport } : {}),
    ...(publicServiceMode !== undefined ? { publicServiceMode } : {}),
    ...(jsonFormatOutput !== undefined ? { jsonFormatOutput } : {}),
    ...(uniqueSessionHeaderEnabled !== undefined ? { uniqueSessionHeaderEnabled } : {}),
    ...(uniqueSessionHeaderName ? { uniqueSessionHeaderName } : {}),
  };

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

  const findByIdOrName = (target: string | undefined): ApiPresetConfig | null => {
    const trimmed = typeof target === 'string' ? target.trim() : '';
    if (!trimmed) return null;
    return presets.find(preset => preset.id === trimmed || preset.name === trimmed) ?? null;
  };

  if (explicitPresetId) {
    const explicit = findById(explicitPresetId);
    if (explicit) return explicit;
  }

  if (role) {
    const rolePreset = findByIdOrName(profile.featurePresetIds[role]);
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
