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
  normalizePromptPostProcessing,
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

  // AI-16 (baseline d681465c scope-guard-prompt.ts): transitional shapes
  // carry NO implicit "all targets" meaning. A bare `true` or a bare
  // `{ enabled: true }` without explicit target flags enables nothing —
  // legacy configs reached through migration must not suddenly inject the
  // scope-guard/safety prompts into every feature.
  if (raw === true) {
    return [];
  }

  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string' && VALID_SCOPE_GUARD_TARGETS.has(item)) {
        found.add(item as ScopeGuardTarget);
      }
    }
  } else if (isPlainRecord(raw)) {
    const hasEnabled = 'enabled' in raw;
    const hasTargets = 'targets' in raw;
    if (hasEnabled || hasTargets) {
      // Transitional `{ enabled, targets }` shape (master semantics): only
      // `enabled === true` together with an explicit `targets` selection
      // counts; every other transitional form enables no targets.
      if (raw['enabled'] === true && (Array.isArray(raw['targets']) || isPlainRecord(raw['targets']))) {
        for (const target of collectScopeGuardTargets(raw['targets'])) {
          found.add(target);
        }
      }
    } else {
      for (const key of SCOPE_GUARD_TARGET_KEYS) {
        if (Object.prototype.hasOwnProperty.call(raw, key) && raw[key] === true) {
          found.add(key);
        }
      }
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
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/** Stable FNV-1a hash (hex) so distinct non-ASCII names never collide. */
function stableNameHash(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

const NON_ASCII_RE = /[^\x00-\x7F]/;

/**
 * Derives a preset ID from a display name. Pure-ASCII names keep the legacy
 * `preset_<sanitized>` form; names containing non-ASCII characters (e.g.
 * Chinese) get a stable hash suffix so distinct names never collapse to a
 * single `preset_default`.
 */
export function generateApiPresetIdFromName(name: string): string {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  const segment = sanitizePresetIdSegment(trimmed);
  if (segment && !NON_ASCII_RE.test(trimmed)) {
    return `preset_${segment}`;
  }
  if (segment) {
    return `preset_${segment}_${stableNameHash(trimmed)}`;
  }
  return `preset_p_${stableNameHash(trimmed || 'preset')}`;
}

/** Returns `desiredId`, or a `_2`/`_3`… suffixed variant not present in `presets`. */
export function makeUniqueApiPresetId(
  presets: readonly ApiPresetConfig[],
  desiredId: string,
): string {
  const taken = new Set(presets.map(preset => preset.id));
  if (!taken.has(desiredId)) {
    return desiredId;
  }
  for (let suffix = 2; suffix < 10000; suffix += 1) {
    const candidate = `${desiredId}_${suffix}`;
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
  return `${desiredId}_${stableNameHash(desiredId)}`;
}

/** Finds a preset by exact `id` first, then by exact `name` (case-accurate). */
export function findApiPresetByIdOrName(
  presets: readonly ApiPresetConfig[],
  ref: string | undefined | null,
): ApiPresetConfig | null {
  const trimmed = typeof ref === 'string' ? ref.trim() : '';
  if (!trimmed) {
    return null;
  }
  return presets.find(preset => preset.id === trimmed || preset.name === trimmed) ?? null;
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

  const id =
    rawId || trimmedFallbackId || (rawName ? generateApiPresetIdFromName(rawName) : 'preset_default');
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

  // Sampling top-p: preserve legacy `topP` / `top_p` instead of stripping it
  // (baseline normalization kept non-whitelist sampling fields; adapters fall
  // back to their default only when this is genuinely unset).
  const topP = readFiniteNumberFromSources(record, nested, ['topP', 'top_p']);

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

  const rawPromptPostProcessing =
    record['promptPostProcessing'] ??
    record['prompt_post_processing'] ??
    nested?.['promptPostProcessing'] ??
    nested?.['prompt_post_processing'];
  // Explicit '' means "unselected / pass-through" and MUST be preserved;
  // missing/non-string/illegal values fall back to 'strict' (TT fail-fast guard).
  const promptPostProcessing = normalizePromptPostProcessing(rawPromptPostProcessing);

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
    ...(topP !== undefined ? { topP } : {}),
  };

  return normalized;
}

export interface ResolveEffectiveApiPresetOptions {
  /** Chat key used to project the chat-bound preset (`sections.apiPresetBindingsByChat`). */
  readonly chatKey?: string;
}

/**
 * Reads the preset reference bound to `chatKey` from
 * `sections.apiPresetBindingsByChat` (string or `{presetName|presetId|id|name}`
 * entries), falling back to a singular `sections.chatApiPresetBinding` record.
 */
export function readChatBoundPresetRef(
  sections: Readonly<Record<string, unknown>>,
  chatKey: string | undefined | null,
): string | undefined {
  const key = typeof chatKey === 'string' ? chatKey.trim() : '';
  if (!key || !isPlainRecord(sections)) {
    return undefined;
  }
  const pickRef = (entry: unknown): string | undefined => {
    if (typeof entry === 'string') {
      const trimmed = entry.trim();
      return trimmed || undefined;
    }
    if (isPlainRecord(entry)) {
      for (const refKey of ['presetId', 'id', 'presetName', 'name']) {
        const value = entry[refKey];
        if (typeof value === 'string' && value.trim()) {
          return value.trim();
        }
      }
    }
    return undefined;
  };

  const bindings = sections['apiPresetBindingsByChat'];
  if (isPlainRecord(bindings) && Object.prototype.hasOwnProperty.call(bindings, key)) {
    const ref = pickRef(bindings[key]);
    if (ref) return ref;
  }

  const singular = sections['chatApiPresetBinding'];
  if (isPlainRecord(singular)) {
    const singularChatKey =
      typeof singular['chatKey'] === 'string' ? singular['chatKey'].trim() : '';
    if (!singularChatKey || singularChatKey === key) {
      return pickRef(singular);
    }
  }
  return undefined;
}

/** Resolves the preset bound to a chat, matched by both `id` and `name`. */
export function resolveChatBoundApiPreset(
  profile: ProfileSettingsState,
  chatKey: string | undefined | null,
): ApiPresetConfig | null {
  return findApiPresetByIdOrName(profile.apiPresets, readChatBoundPresetRef(profile.sections, chatKey));
}

/** Resolves the profile's star/default preset (`sections.defaultApiPresetName`) by id or name. */
export function resolveDefaultApiPreset(profile: ProfileSettingsState): ApiPresetConfig | null {
  const ref = profile.sections['defaultApiPresetName'];
  return findApiPresetByIdOrName(profile.apiPresets, typeof ref === 'string' ? ref : undefined);
}

/** Builds the loud missing-preset error for AI-03 (never fall back silently). */
export function createMissingApiPresetError(ref: string): Error {
  return new Error(`所选 API 预设「${ref}」已不存在，请重新选择。`);
}

function normalizePresetRef(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * AI-06 legacy fallback: builds a preset from the legacy current-config
 * mirror `sections.apiConfig` (master `resolveApiConfigByPreset('')`
 * returns the current `apiConfig`). Returns `null` unless the mirror is a
 * plain record carrying a non-empty endpoint — i.e. a usable legacy config.
 */
export function resolveLegacyApiConfigPreset(
  profile: ProfileSettingsState,
): ApiPresetConfig | null {
  const raw = profile.sections?.['apiConfig'];
  if (!isPlainRecord(raw)) {
    return null;
  }
  const preset = normalizeApiPreset(raw);
  if (!preset.endpoint.trim()) {
    return null;
  }
  return preset;
}

/**
 * AI-06: reads the legacy GLOBAL `sections.nonPrefillSupport` flag, used
 * only when a preset does not set `nonPrefillSupport` explicitly.
 */
export function readLegacyGlobalNonPrefillSupport(
  profile: ProfileSettingsState,
): boolean | undefined {
  const sections = profile.sections;
  if (!isPlainRecord(sections)) {
    return undefined;
  }
  return readBoolean(sections, ['nonPrefillSupport', 'non_prefill_support']);
}

function withLegacyNonPrefillSupport(
  profile: ProfileSettingsState,
  preset: ApiPresetConfig,
): ApiPresetConfig {
  if (preset.nonPrefillSupport !== undefined) {
    return preset;
  }
  const globalValue = readLegacyGlobalNonPrefillSupport(profile);
  if (globalValue === undefined) {
    return preset;
  }
  return { ...preset, nonPrefillSupport: globalValue };
}

/**
 * Resolves the effective API preset for an optional feature role or explicit
 * preset ID. Every reference (explicit, role, chat binding, active, default)
 * is matched by both `id` and `name` so callers storing either never miss.
 *
 * Resolution order:
 * 1. `explicitPresetId` (by id or name) — a non-empty explicit reference
 *    that does not exist FAILS LOUDLY (AI-03) instead of silently spending
 *    the wrong preset's key on an unrelated model.
 * 2. `profile.featurePresetIds[role]` — likewise, a dangling non-empty
 *    feature binding fails loudly.
 * 3. Chat-bound preset via `options.chatKey` — a dangling chat binding
 *    fails loudly too.
 * 4. `profile.activeApiPresetId` (when found; stale values fall through)
 * 5. `sections.defaultApiPresetName` (when found)
 * 6. First preset in `profile.apiPresets`
 * 7. Legacy `sections.apiConfig` current-config mirror (AI-06), when valid
 * 8. `null` when nothing usable exists.
 *
 * Presets that do not set `nonPrefillSupport` explicitly inherit the legacy
 * global `sections.nonPrefillSupport` (AI-06).
 */
export function resolveEffectiveApiPreset(
  profile: ProfileSettingsState,
  role?: FeaturePresetRole,
  explicitPresetId?: string,
  options?: ResolveEffectiveApiPresetOptions,
): ApiPresetConfig | null {
  const presets = profile.apiPresets ?? [];
  const finish = (preset: ApiPresetConfig): ApiPresetConfig =>
    withLegacyNonPrefillSupport(profile, preset);

  const explicitRef = normalizePresetRef(explicitPresetId);
  if (explicitRef) {
    const explicit = findApiPresetByIdOrName(presets, explicitRef);
    if (!explicit) {
      throw createMissingApiPresetError(explicitRef);
    }
    return finish(explicit);
  }

  if (role) {
    const roleRef = normalizePresetRef(profile.featurePresetIds?.[role]);
    if (roleRef) {
      const rolePreset = findApiPresetByIdOrName(presets, roleRef);
      if (!rolePreset) {
        throw createMissingApiPresetError(roleRef);
      }
      return finish(rolePreset);
    }
  }

  if (options?.chatKey) {
    const chatRef = normalizePresetRef(readChatBoundPresetRef(profile.sections, options.chatKey));
    if (chatRef) {
      const chatPreset = findApiPresetByIdOrName(presets, chatRef);
      if (!chatPreset) {
        throw createMissingApiPresetError(chatRef);
      }
      return finish(chatPreset);
    }
  }

  const active = findApiPresetByIdOrName(presets, profile.activeApiPresetId);
  if (active) return finish(active);

  const defaultPreset = resolveDefaultApiPreset(profile);
  if (defaultPreset) return finish(defaultPreset);

  const first = presets[0];
  if (first) return finish(first);

  const legacy = resolveLegacyApiConfigPreset(profile);
  return legacy ? finish(legacy) : null;
}

/** Convenience wrapper projecting the chat-bound preset into runtime resolution. */
export function resolveEffectiveApiPresetForChat(
  profile: ProfileSettingsState,
  chatKey: string,
  role?: FeaturePresetRole,
  explicitPresetId?: string,
): ApiPresetConfig | null {
  return resolveEffectiveApiPreset(profile, role, explicitPresetId, { chatKey });
}

export interface ApiPresetRefTarget {
  readonly id: string;
  readonly name: string;
}

function refValueMatches(value: unknown, target: ApiPresetRefTarget): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed !== '' && (trimmed === target.id || trimmed === target.name);
}

function remapRefValue(
  value: unknown,
  oldTarget: ApiPresetRefTarget,
  newTarget: ApiPresetRefTarget,
): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed === oldTarget.id) return newTarget.id;
  if (trimmed === oldTarget.name) return newTarget.name;
  return undefined;
}

type PresetRefPath = readonly string[];

const PRESET_REF_SECTION_PATHS: readonly PresetRefPath[] = [
  ['tableApiPreset'],
  ['plotApiPreset'],
  ['defaultApiPresetName'],
  ['contentOptimizationSettings', 'apiPreset'],
  ['supportAssistantSettings', 'apiPresetName'],
  ['supportAssistantSettings', 'apiPreset'],
  ['plotSettings', 'agentWorldbookControl', 'agentApiPreset'],
  ['plotSettings', 'agentWorldbookControl', 'agentSkillApiPreset'],
  ['tokenSavings', 'compressionPreset'],
  ['tokenSavings', 'auditPreset'],
];

function getSectionPathValue(sections: Readonly<Record<string, unknown>>, path: PresetRefPath): unknown {
  let current: unknown = sections;
  for (const key of path) {
    if (!isPlainRecord(current)) return undefined;
    current = current[key];
  }
  return current;
}

function setSectionPathValue(
  sections: Record<string, unknown>,
  path: PresetRefPath,
  value: unknown,
): boolean {
  let current: Record<string, unknown> = sections;
  for (let i = 0; i < path.length - 1; i += 1) {
    const next = current[path[i]!];
    if (!isPlainRecord(next)) return false;
    current = next;
  }
  current[path[path.length - 1]!] = value;
  return true;
}

/** Ref fields a chat-binding entry may carry (map entries and the legacy singular binding). */
function bindingEntryRefs(entry: unknown): unknown[] {
  return typeof entry === 'string'
    ? [entry]
    : isPlainRecord(entry)
      ? [entry['presetName'], entry['name'], entry['presetId'], entry['id']]
      : [];
}

/** Remaps ref fields present on a binding record onto `newTarget` when any of them points at `oldTarget`. */
function remapBindingRecord(
  entry: Record<string, unknown>,
  oldTarget: ApiPresetRefTarget,
  newTarget: ApiPresetRefTarget,
  now: number,
): Record<string, unknown> {
  const remappedName = remapRefValue(entry['presetName'] ?? entry['name'], oldTarget, newTarget);
  const remappedId = remapRefValue(entry['presetId'] ?? entry['id'], oldTarget, newTarget);
  const byName =
    remappedName !== undefined && (entry['presetName'] !== undefined || entry['name'] !== undefined);
  const byId =
    remappedId !== undefined && (entry['presetId'] !== undefined || entry['id'] !== undefined);
  if (!byName && !byId) return entry;
  return {
    ...entry,
    ...(entry['presetName'] !== undefined ? { presetName: newTarget.name } : {}),
    ...(entry['name'] !== undefined && entry['presetId'] === undefined ? { name: newTarget.name } : {}),
    ...(entry['presetId'] !== undefined ? { presetId: newTarget.id } : {}),
    ...(entry['id'] !== undefined && entry['presetId'] === undefined ? { id: newTarget.id } : {}),
    updatedAt: now,
  };
}

function remapBindings(
  sections: Record<string, unknown>,
  oldTarget: ApiPresetRefTarget,
  newTarget: ApiPresetRefTarget,
  now: number,
): void {
  const bindings = sections['apiPresetBindingsByChat'];
  if (isPlainRecord(bindings)) {
    const nextBindings: Record<string, unknown> = {};
    for (const [chatKey, entry] of Object.entries(bindings)) {
      if (typeof entry === 'string') {
        nextBindings[chatKey] = remapRefValue(entry, oldTarget, newTarget) ?? entry;
      } else if (isPlainRecord(entry)) {
        nextBindings[chatKey] = remapBindingRecord(entry, oldTarget, newTarget, now);
      } else {
        nextBindings[chatKey] = entry;
      }
    }
    sections['apiPresetBindingsByChat'] = nextBindings;
  }

  // Legacy singular binding (`sections.chatApiPresetBinding`) receives the
  // same rename cascade as the per-chat map.
  const singular = sections['chatApiPresetBinding'];
  if (typeof singular === 'string') {
    const remapped = remapRefValue(singular, oldTarget, newTarget);
    if (remapped !== undefined) {
      sections['chatApiPresetBinding'] = remapped;
    }
  } else if (isPlainRecord(singular)) {
    sections['chatApiPresetBinding'] = remapBindingRecord(singular, oldTarget, newTarget, now);
  }
}

function clearBindings(sections: Record<string, unknown>, target: ApiPresetRefTarget): void {
  const bindings = sections['apiPresetBindingsByChat'];
  if (isPlainRecord(bindings)) {
    const nextBindings: Record<string, unknown> = {};
    for (const [chatKey, entry] of Object.entries(bindings)) {
      if (!bindingEntryRefs(entry).some(ref => refValueMatches(ref, target))) {
        nextBindings[chatKey] = entry;
      }
    }
    sections['apiPresetBindingsByChat'] = nextBindings;
  }

  // Legacy singular binding: drop it entirely when it points at the target.
  const singular = sections['chatApiPresetBinding'];
  if (bindingEntryRefs(singular).some(ref => refValueMatches(ref, target))) {
    delete sections['chatApiPresetBinding'];
  }
}

function remapPresetMirrorArray(
  sections: Record<string, unknown>,
  oldTarget: ApiPresetRefTarget,
  newTarget: ApiPresetRefTarget,
): void {
  const mirror = sections['apiPresets'];
  if (!Array.isArray(mirror)) return;
  sections['apiPresets'] = mirror.map(entry => {
    if (!isPlainRecord(entry)) return entry;
    const idMatch = entry['id'] === oldTarget.id;
    const nameMatch = entry['name'] === oldTarget.name;
    if (!idMatch && !nameMatch) return entry;
    return {
      ...entry,
      ...(idMatch || entry['id'] === oldTarget.name ? { id: newTarget.id } : {}),
      ...(nameMatch || entry['name'] === oldTarget.id ? { name: newTarget.name } : {}),
    };
  });
}

function clearPresetMirrorArray(sections: Record<string, unknown>, target: ApiPresetRefTarget): void {
  const mirror = sections['apiPresets'];
  if (!Array.isArray(mirror)) return;
  sections['apiPresets'] = mirror.filter(entry => {
    if (!isPlainRecord(entry)) return true;
    return !(refValueMatches(entry['id'], target) || refValueMatches(entry['name'], target));
  });
}

/**
 * Remaps every section-level preset reference from `oldTarget` to `newTarget`
 * (legacy slots, nested agent/optimization/support paths, per-sheet/per-task
 * overrides, chat bindings, and the legacy `apiPresets` mirror).
 */
export function renameApiPresetReferencesInSections(
  sections: Record<string, unknown>,
  oldTarget: ApiPresetRefTarget,
  newTarget: ApiPresetRefTarget,
  now: number = Date.now(),
): void {
  for (const path of PRESET_REF_SECTION_PATHS) {
    const current = getSectionPathValue(sections, path);
    const remapped = remapRefValue(current, oldTarget, newTarget);
    if (remapped !== undefined) {
      setSectionPathValue(sections, path, remapped);
    }
  }
  for (const mapKey of ['tableApiPresetOverridesByName', 'plotTaskApiPresetOverridesById']) {
    const map = sections[mapKey];
    if (!isPlainRecord(map)) continue;
    const nextMap: Record<string, unknown> = {};
    for (const [entryKey, value] of Object.entries(map)) {
      nextMap[entryKey] = remapRefValue(value, oldTarget, newTarget) ?? value;
    }
    sections[mapKey] = nextMap;
  }
  remapBindings(sections, oldTarget, newTarget, now);
  remapPresetMirrorArray(sections, oldTarget, newTarget);
}

/**
 * Clears every section-level preset reference pointing at `target`
 * (single-value slots become `''`, override/binding entries are removed,
 * legacy mirror entries are dropped).
 */
export function clearApiPresetReferencesInSections(
  sections: Record<string, unknown>,
  target: ApiPresetRefTarget,
): void {
  for (const path of PRESET_REF_SECTION_PATHS) {
    if (refValueMatches(getSectionPathValue(sections, path), target)) {
      setSectionPathValue(sections, path, '');
    }
  }
  for (const mapKey of ['tableApiPresetOverridesByName', 'plotTaskApiPresetOverridesById']) {
    const map = sections[mapKey];
    if (!isPlainRecord(map)) continue;
    const nextMap: Record<string, unknown> = {};
    for (const [entryKey, value] of Object.entries(map)) {
      if (!refValueMatches(value, target)) {
        nextMap[entryKey] = value;
      }
    }
    sections[mapKey] = nextMap;
  }
  clearBindings(sections, target);
  clearPresetMirrorArray(sections, target);
}

/** Clears `keywordApiPreset` in a vector-memory config record when it points at `target`. */
export function clearApiPresetReferenceInVectorConfig(
  config: Record<string, unknown> | null | undefined,
  target: ApiPresetRefTarget,
): boolean {
  if (!config || !refValueMatches(config['keywordApiPreset'], target)) {
    return false;
  }
  config['keywordApiPreset'] = '';
  return true;
}

/** Remaps `keywordApiPreset` in a vector-memory config record on rename. */
export function renameApiPresetReferenceInVectorConfig(
  config: Record<string, unknown> | null | undefined,
  oldTarget: ApiPresetRefTarget,
  newTarget: ApiPresetRefTarget,
): boolean {
  if (!config) return false;
  const remapped = remapRefValue(config['keywordApiPreset'], oldTarget, newTarget);
  if (remapped === undefined) return false;
  config['keywordApiPreset'] = remapped;
  return true;
}

/** Builds the legacy `sections.apiConfig` mirror for a preset (runtime projection). */
export function buildLegacyApiConfigMirror(preset: ApiPresetConfig): Record<string, unknown> {
  const requestHeaders =
    preset.requestHeadersRaw !== undefined
      ? preset.requestHeadersRaw
      : Object.entries(preset.customHeaders)
          .map(([key, value]) => `${key}: ${value}`)
          .join('\n');
  return {
    url: preset.endpoint,
    apiKey: preset.apiKey,
    model: preset.model,
    max_tokens: preset.maxTokens,
    temperature: preset.temperature,
    ...(preset.customApiFormat ? { customApiFormat: preset.customApiFormat } : {}),
    sendChannel: preset.sendChannel ?? 'tavern',
    promptPostProcessing: preset.promptPostProcessing ?? 'strict',
    streamingEnabled: preset.stream,
    reasoningEffort: preset.reasoningEffort,
    ...(requestHeaders ? { requestHeaders } : {}),
    ...(preset.bodyParams ? { bodyParams: preset.bodyParams } : {}),
    ...(preset.excludeBodyParams ? { excludeBodyParams: preset.excludeBodyParams } : {}),
    ...(preset.topP !== undefined ? { topP: preset.topP, top_p: preset.topP } : {}),
  };
}

/**
 * Inserts or updates an API preset in a mutable profile draft. Updates match
 * by `id` first, then by exact `name` (preserving the existing ID so
 * `featurePresetIds`/`activeApiPresetId` references stay valid). Renaming via
 * upsert cascades section references. Automatically activates the first
 * inserted preset if none is active.
 */
export function upsertApiPresetInProfile(
  draftProfile: MutableProfileDraft,
  preset: ApiPresetConfig,
): { updated: boolean; preset: ApiPresetConfig } {
  const normalizedRaw = normalizeApiPreset(preset);
  let normalized = normalizedRaw;
  let existingIndex = draftProfile.apiPresets.findIndex(item => item.id === normalizedRaw.id);

  if (existingIndex === -1) {
    const byNameIndex = draftProfile.apiPresets.findIndex(item => item.name === normalizedRaw.name);
    if (byNameIndex >= 0) {
      existingIndex = byNameIndex;
      normalized = { ...normalizedRaw, id: draftProfile.apiPresets[byNameIndex]!.id };
    }
  }

  if (existingIndex >= 0) {
    const existing = draftProfile.apiPresets[existingIndex]!;
    draftProfile.apiPresets[existingIndex] = normalized;
    if (existing.name !== normalized.name) {
      const oldTarget: ApiPresetRefTarget = { id: existing.id, name: existing.name };
      const newTarget: ApiPresetRefTarget = { id: normalized.id, name: normalized.name };
      for (const role of FEATURE_PRESET_ROLES) {
        if (draftProfile.featurePresetIds[role] === existing.name) {
          draftProfile.featurePresetIds[role] = normalized.id;
        }
      }
      if (draftProfile.activeApiPresetId === existing.name) {
        draftProfile.activeApiPresetId = normalized.id;
      }
      renameApiPresetReferencesInSections(draftProfile.sections, oldTarget, newTarget);
    }
    return { updated: true, preset: normalized };
  }

  draftProfile.apiPresets.push(normalized);
  if (!draftProfile.activeApiPresetId.trim()) {
    draftProfile.activeApiPresetId = normalized.id;
  }
  return { updated: false, preset: normalized };
}

export interface RenameApiPresetResult {
  readonly renamed: boolean;
  readonly oldId: string;
  readonly oldName: string;
  readonly newId: string;
  readonly newName: string;
  readonly updatedRoles: FeaturePresetRole[];
}

/**
 * Renames a preset (matched by id or name) and atomically remaps every
 * reference: `activeApiPresetId`, `featurePresetIds`, section slots, chat
 * bindings, overrides, the legacy mirror, and optionally the vector config.
 * When the preset ID equals the old name (name-as-ID UI style), the ID follows
 * the new name so references stay consistent.
 */
export function renameApiPresetInProfile(
  draftProfile: MutableProfileDraft,
  presetRef: string,
  newName: string,
  options?: {
    readonly now?: number;
    readonly vectorMemoryConfig?: Record<string, unknown> | null;
  },
): RenameApiPresetResult {
  const trimmedNewName = typeof newName === 'string' ? newName.trim() : '';
  const target = findApiPresetByIdOrName(draftProfile.apiPresets, presetRef);
  if (!target || !trimmedNewName || trimmedNewName === target.name) {
    return {
      renamed: false,
      oldId: target?.id ?? '',
      oldName: target?.name ?? '',
      newId: target?.id ?? '',
      newName: trimmedNewName,
      updatedRoles: [],
    };
  }

  const oldTarget: ApiPresetRefTarget = { id: target.id, name: target.name };
  const newId = target.id === target.name ? trimmedNewName : target.id;
  const newTarget: ApiPresetRefTarget = { id: newId, name: trimmedNewName };

  const index = draftProfile.apiPresets.findIndex(item => item.id === target.id);
  draftProfile.apiPresets[index] = { ...target, id: newId, name: trimmedNewName };

  const remappedActive = remapRefValue(draftProfile.activeApiPresetId, oldTarget, newTarget);
  if (remappedActive !== undefined) {
    draftProfile.activeApiPresetId = remappedActive;
  }

  const updatedRoles: FeaturePresetRole[] = [];
  for (const role of FEATURE_PRESET_ROLES) {
    const remapped = remapRefValue(draftProfile.featurePresetIds[role], oldTarget, newTarget);
    if (remapped !== undefined) {
      draftProfile.featurePresetIds[role] = remapped;
      updatedRoles.push(role);
    }
  }

  renameApiPresetReferencesInSections(
    draftProfile.sections,
    oldTarget,
    newTarget,
    options?.now ?? Date.now(),
  );
  renameApiPresetReferenceInVectorConfig(options?.vectorMemoryConfig ?? null, oldTarget, newTarget);

  return { renamed: true, oldId: oldTarget.id, oldName: oldTarget.name, newId, newName: trimmedNewName, updatedRoles };
}

/**
 * Marks a preset (matched by id or name) as the star/default preset by writing
 * `sections.defaultApiPresetName`. Never touches `activeApiPresetId`.
 */
export function setDefaultApiPresetInProfile(
  draftProfile: MutableProfileDraft,
  presetRef: string,
): boolean {
  const target = findApiPresetByIdOrName(draftProfile.apiPresets, presetRef);
  if (!target) {
    return false;
  }
  draftProfile.sections['defaultApiPresetName'] = target.name;
  return true;
}

export interface DeleteApiPresetResult {
  readonly deleted: boolean;
  readonly clearedRoles: FeaturePresetRole[];
  readonly deletedPresetId?: string;
  readonly deletedPresetName?: string;
  readonly wasActive?: boolean;
}

/**
 * Deletes a preset (matched by id or name) from a mutable profile draft.
 * `activeApiPresetId` is only re-projected when the deleted preset was active
 * (falling back to the default preset, then the first remaining preset);
 * otherwise it is left untouched. All `featurePresetIds`, section, binding,
 * override, mirror, and (optionally) vector-config references are cleared.
 */
export function deleteApiPresetInProfile(
  draftProfile: MutableProfileDraft,
  presetRef: string,
  options?: { readonly vectorMemoryConfig?: Record<string, unknown> | null },
): DeleteApiPresetResult {
  const target = findApiPresetByIdOrName(draftProfile.apiPresets, presetRef);
  if (!target) {
    return { deleted: false, clearedRoles: [] };
  }

  const targetRef: ApiPresetRefTarget = { id: target.id, name: target.name };
  const wasActive = refValueMatches(draftProfile.activeApiPresetId, targetRef);
  const defaultRefRaw = draftProfile.sections['defaultApiPresetName'];
  const defaultRef = typeof defaultRefRaw === 'string' ? defaultRefRaw : '';

  const index = draftProfile.apiPresets.findIndex(item => item.id === target.id);
  draftProfile.apiPresets.splice(index, 1);

  const clearedRoles: FeaturePresetRole[] = [];
  for (const role of FEATURE_PRESET_ROLES) {
    if (refValueMatches(draftProfile.featurePresetIds[role], targetRef)) {
      delete draftProfile.featurePresetIds[role];
      clearedRoles.push(role);
    }
  }

  clearApiPresetReferencesInSections(draftProfile.sections, targetRef);
  clearApiPresetReferenceInVectorConfig(options?.vectorMemoryConfig ?? null, targetRef);

  const remaining = draftProfile.apiPresets;
  if (refValueMatches(defaultRef, targetRef)) {
    draftProfile.sections['defaultApiPresetName'] = remaining[0]?.name ?? '';
  }

  if (wasActive) {
    const fallback =
      findApiPresetByIdOrName(remaining, defaultRef) ?? remaining[0] ?? null;
    // `findApiPresetByIdOrName` may return the deleted preset's replacement only
    // when default pointed elsewhere; guard against a stale default ref.
    const safeFallback =
      fallback && fallback.id !== target.id && fallback.name !== target.name ? fallback : (remaining[0] ?? null);
    draftProfile.activeApiPresetId = safeFallback?.id ?? '';
    if (safeFallback) {
      draftProfile.sections['apiConfig'] = buildLegacyApiConfigMirror(safeFallback);
    } else {
      delete draftProfile.sections['apiConfig'];
    }
  }

  return {
    deleted: true,
    clearedRoles,
    deletedPresetId: target.id,
    deletedPresetName: target.name,
    wasActive,
  };
}

/**
 * Validates that an endpoint string is an `http:` or `https:` URL with a
 * non-empty hostname. Rejects empty strings and unsafe schemes (`javascript:`,
 * `data:`, `file:`, etc.).
 */
export function validateHttpEndpoint(url: string): { valid: boolean; reason?: string } {
  if (typeof url !== 'string') {
    return { valid: false, reason: '端点地址必须是字符串。' };
  }

  const trimmed = url.trim();
  if (!trimmed) {
    return { valid: false, reason: '端点地址不能为空。' };
  }

  if (trimmed.includes('\\')) {
    return { valid: false, reason: '端点地址不能包含反斜杠，请使用正斜杠。' };
  }

  if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
    return { valid: false, reason: '端点不能使用协议相对 URL（//host），请使用完整 http(s):// 地址。' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, reason: '端点地址无法解析，请填写完整 http(s):// 地址。' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      valid: false,
      reason: `端点仅支持 http:// 或 https://，检测到不支持的协议「${parsed.protocol}」。`,
    };
  }

  if (!parsed.hostname) {
    return { valid: false, reason: '端点地址缺少主机名。' };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, reason: '端点地址不能内嵌用户名/密码（凭据），请把密钥填入 API Key 栏。' };
  }

  return { valid: true };
}
