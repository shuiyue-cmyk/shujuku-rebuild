/**
 * domain/settings/defaults.ts — Fresh default factories and primitive validators
 * for the vnext Settings & Presets domain.
 *
 * Pure functions only. Every factory returns freshly allocated objects/arrays
 * with zero shared mutable references.
 */

import type {
  ApiPresetConfig,
  ApiProtocolFormat,
  AutoFillSettings,
  ExtraPromptsConfig,
  GlobalMetaState,
  ProfileSettingsState,
  ReasoningEffort,
  ScopeGuardTarget,
  SettingsSnapshot,
} from '../contracts';
import { SCOPE_GUARD_TARGET_KEYS } from '../contracts';

export const SETTINGS_SNAPSHOT_VERSION = 1;
export const PROFILE_SETTINGS_VERSION = 1;
export const GLOBAL_META_VERSION = 1;
export const MAX_ISOLATION_CODE_HISTORY = 20;

const DEFAULT_ISOLATION_SLOT_MARKER = '__default__';

const VALID_REASONING_EFFORTS: ReadonlySet<string> = new Set<ReasoningEffort>([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'false',
  'auto',
]);

const VALID_API_PROTOCOLS: ReadonlySet<string> = new Set<ApiProtocolFormat>([
  'openai',
  'anthropic',
  'gemini',
  'custom',
]);

export const VALID_SCOPE_GUARD_TARGETS: ReadonlySet<string> = new Set<ScopeGuardTarget>(
  SCOPE_GUARD_TARGET_KEYS,
);

/** TT `custom_prompt_post_processing` whitelist (baseline d681465c). Explicit `''` = pass-through. */
export const VALID_PROMPT_POST_PROCESSING: ReadonlySet<string> = new Set<string>([
  '',
  'merge',
  'semi',
  'strict',
  'single',
  'merge_tools',
  'semi_tools',
  'strict_tools',
]);

export const DEFAULT_PROMPT_POST_PROCESSING = 'strict';

/**
 * Normalizes `promptPostProcessing` per baseline semantics: explicit `''`
 * preserved; missing / non-string / non-whitelisted values fall back to
 * `'strict'` (TT fail-fasts on illegal values, so the client must sanitize).
 */
export function normalizePromptPostProcessing(value: unknown): string {
  if (typeof value !== 'string') {
    return DEFAULT_PROMPT_POST_PROCESSING;
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    return '';
  }
  return VALID_PROMPT_POST_PROCESSING.has(trimmed) ? trimmed : DEFAULT_PROMPT_POST_PROCESSING;
}

/**
 * Canonical reader for the `discardUnauthorizedTableEditsEnabled` section
 * flag: default `true`, only an explicit `false` disables it (baseline
 * `!== false` semantics shared by UI and backend).
 */
export function isDiscardUnauthorizedTableEditsEnabled(sections: unknown): boolean {
  if (!isPlainRecord(sections)) {
    return true;
  }
  return sections['discardUnauthorizedTableEditsEnabled'] !== false;
}

/**
 * Recursively clones plain data structures without relying on ES2022-only
 * globals such as `structuredClone`. Preserves `undefined` properties inside
 * objects and handles nested arrays/objects safely.
 */
export function deepCloneValue<T>(value: T, seen = new WeakMap<object, unknown>()): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }

  const obj = value as object;
  if (seen.has(obj)) {
    return seen.get(obj) as T;
  }

  if (value instanceof Date) {
    return new Date(value.getTime()) as unknown as T;
  }

  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(obj, out);
    for (let i = 0; i < value.length; i += 1) {
      out.push(deepCloneValue(value[i], seen));
    }
    return out as unknown as T;
  }

  const out: Record<string, unknown> = {};
  seen.set(obj, out);
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = deepCloneValue(v, seen);
  }
  return out as T;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Normalizes an isolation code string (trimmed string, or `''` for non-strings).
 */
export function normalizeIsolationCode(code: unknown): string {
  return typeof code === 'string' ? code.trim() : '';
}

/**
 * Returns `true` when `code` is a reserved isolation code that must not be
 * used as a user profile identifier.
 *
 * - Rejects `'default'` (case-insensitive)
 * - Rejects `'__default__'` (case-insensitive)
 * - Rejects any code whose URI-encoded slot equals `'__default__'` (case-insensitive)
 * - Explicitly allows `''` (empty string) as the canonical default slot.
 */
export function isReservedIsolationCode(code: string): boolean {
  const trimmed = normalizeIsolationCode(code);
  if (trimmed === '') {
    return false;
  }

  const lower = trimmed.toLowerCase();
  if (lower === 'default' || lower === DEFAULT_ISOLATION_SLOT_MARKER) {
    return true;
  }

  try {
    const encoded = encodeURIComponent(trimmed).toLowerCase();
    if (encoded === DEFAULT_ISOLATION_SLOT_MARKER) {
      return true;
    }
  } catch {
    return true;
  }

  return false;
}

/**
 * Normalizes reasoning effort strings/booleans to a canonical `ReasoningEffort`.
 */
export function normalizeReasoningEffort(value: unknown): ReasoningEffort {
  if (value === false) {
    return 'false';
  }
  if (typeof value !== 'string') {
    return 'auto';
  }

  const normalized = value.trim().toLowerCase();
  if (!normalized) {
    return 'auto';
  }
  if (VALID_REASONING_EFFORTS.has(normalized)) {
    return normalized as ReasoningEffort;
  }
  if (normalized === 'none' || normalized === 'off' || normalized === 'disabled') {
    return 'false';
  }
  return 'auto';
}

/**
 * Normalizes API protocol identifiers to a canonical `ApiProtocolFormat`.
 */
export function normalizeApiProtocol(value: unknown): ApiProtocolFormat {
  if (typeof value !== 'string') {
    return 'openai';
  }

  const normalized = value.trim().toLowerCase();
  if (!normalized) {
    return 'openai';
  }
  if (VALID_API_PROTOCOLS.has(normalized)) {
    return normalized as ApiProtocolFormat;
  }
  if (normalized === 'claude') {
    return 'anthropic';
  }
  if (normalized === 'google' || normalized === 'google-gemini' || normalized === 'google_gemini') {
    return 'gemini';
  }
  if (
    normalized === 'openai-compatible' ||
    normalized === 'openai_compatible' ||
    normalized === 'openai-compat' ||
    normalized === 'oai'
  ) {
    return 'openai';
  }
  return 'openai';
}

export function createDefaultGlobalMeta(): GlobalMetaState {
  return {
    version: GLOBAL_META_VERSION,
    activeIsolationCode: '',
    isolationCodeList: [],
    summaryVectorIndexModeGlobal: false,
    plotEnabledGlobal: true,
    vectorMemoryConfigGlobal: null,
  };
}

export function createDefaultExtraPromptsConfig(): ExtraPromptsConfig {
  return {
    scopeGuardTargets: [],
    safetyReviewTargets: [],
  };
}

export function createDefaultApiPreset(overrides?: Partial<ApiPresetConfig>): ApiPresetConfig {
  const baseHeaders: Record<string, string> = {};
  if (overrides?.customHeaders) {
    for (const [key, value] of Object.entries(overrides.customHeaders)) {
      if (typeof value === 'string') {
        baseHeaders[key] = value;
      }
    }
  }

  const extraPrompts: ExtraPromptsConfig = overrides?.extraPrompts
    ? {
        scopeGuardTargets: [...overrides.extraPrompts.scopeGuardTargets],
        safetyReviewTargets: [...overrides.extraPrompts.safetyReviewTargets],
      }
    : createDefaultExtraPromptsConfig();

  const preset: ApiPresetConfig = {
    id: overrides?.id ?? 'preset_default',
    name: overrides?.name ?? 'Default',
    protocol: overrides?.protocol ? normalizeApiProtocol(overrides.protocol) : 'openai',
    endpoint: overrides?.endpoint ?? '',
    apiKey: overrides?.apiKey ?? '',
    model: overrides?.model ?? '',
    stream: overrides?.stream ?? false,
    reasoningEffort:
      overrides?.reasoningEffort !== undefined
        ? normalizeReasoningEffort(overrides.reasoningEffort)
        : 'auto',
    temperature: overrides?.temperature ?? 1.0,
    maxTokens: overrides?.maxTokens ?? 60000,
    contextLimitTokens: overrides?.contextLimitTokens ?? 0,
    maxConcurrency: overrides?.maxConcurrency ?? 0,
    rateLimitRpm: overrides?.rateLimitRpm ?? 0,
    customHeaders: baseHeaders,
    extraPrompts,
    sendChannel: overrides?.sendChannel ?? 'tavern',
    promptPostProcessing: normalizePromptPostProcessing(overrides?.promptPostProcessing),
  };

  return preset;
}

export function createDefaultAutoFillSettings(): AutoFillSettings {
  return {
    enabled: true,
    updateFrequency: 1,
    floorThreshold: 3,
    tokenThreshold: 500,
    minResponseLength: 500,
    skipFloors: 0,
    batchSize: 3,
  };
}

export interface LegacyTableLockData {
  readonly rows: readonly number[];
  readonly cols: readonly number[];
  readonly cells: readonly string[];
}

export type StoredTableLockBucket = {
  readonly v: 2;
  readonly rowIds: readonly string[];
  readonly colNames: readonly string[];
  readonly cells: readonly (readonly [string, string])[];
  readonly legacy?: LegacyTableLockData;
};

function extractLegacyLockData(raw: Readonly<Record<string, unknown>>): LegacyTableLockData | null {
  const rowSeen = new Set<number>();
  const rows: number[] = [];
  if (Array.isArray(raw['rows'])) {
    for (const item of raw['rows']) {
      const idx = Number(item);
      if (Number.isInteger(idx) && idx >= 0 && !rowSeen.has(idx)) {
        rowSeen.add(idx);
        rows.push(idx);
      }
    }
  }

  const colSeen = new Set<number>();
  const cols: number[] = [];
  if (Array.isArray(raw['cols'])) {
    for (const item of raw['cols']) {
      const idx = Number(item);
      if (Number.isInteger(idx) && idx >= 0 && !colSeen.has(idx)) {
        colSeen.add(idx);
        cols.push(idx);
      }
    }
  }

  const cellSeen = new Set<string>();
  const cells: string[] = [];
  if (Array.isArray(raw['cells'])) {
    for (const item of raw['cells']) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!/^\d+:\d+$/.test(trimmed) || cellSeen.has(trimmed)) continue;
      cellSeen.add(trimmed);
      cells.push(trimmed);
    }
  }

  if (rows.length === 0 && cols.length === 0 && cells.length === 0) {
    return null;
  }
  return { rows, cols, cells };
}

/**
 * Normalizes a persisted table lock bucket while preserving legacy positional
 * lock fields (`rows`, `cols`, string `"r:c"` `cells`) in an optional `legacy`
 * property until `table-lock-manager` lazily migrates them with `TableSheet`.
 */
export function normalizeStoredTableLockBucket(raw: unknown): StoredTableLockBucket | null {
  if (!isPlainRecord(raw)) {
    return null;
  }

  const rowIds = Array.isArray(raw['rowIds'])
    ? raw['rowIds'].filter((item): item is string => typeof item === 'string')
    : [];
  const colNames = Array.isArray(raw['colNames'])
    ? raw['colNames'].filter((item): item is string => typeof item === 'string')
    : [];
  const cells: [string, string][] = [];
  if (Array.isArray(raw['cells'])) {
    for (const pair of raw['cells']) {
      if (
        Array.isArray(pair) &&
        pair.length >= 2 &&
        typeof pair[0] === 'string' &&
        typeof pair[1] === 'string'
      ) {
        cells.push([pair[0], pair[1]]);
      }
    }
  }

  let legacy: LegacyTableLockData | null = null;
  if (raw['v'] === 2) {
    if (isPlainRecord(raw['legacy'])) {
      legacy = extractLegacyLockData(raw['legacy']);
    }
  } else {
    legacy = extractLegacyLockData(raw);
  }

  if (legacy) {
    return { v: 2, rowIds, colNames, cells, legacy };
  }
  return { v: 2, rowIds, colNames, cells };
}

export function createDefaultProfileSettings(): ProfileSettingsState {
  return {
    version: PROFILE_SETTINGS_VERSION,
    apiPresets: [],
    activeApiPresetId: '',
    featurePresetIds: {},
    autoFill: createDefaultAutoFillSettings(),
    activeTemplatePresetName: '',
    tableUpdateLocks: {},
    specialIndexLocks: {},
    // Baseline default: discard unauthorized table edits is ON unless explicitly disabled.
    sections: { discardUnauthorizedTableEditsEnabled: true },
  };
}

export function createDefaultSettingsSnapshot(): SettingsSnapshot {
  const defaultProfile = createDefaultProfileSettings();
  return {
    version: SETTINGS_SNAPSHOT_VERSION,
    globalMeta: createDefaultGlobalMeta(),
    activeIsolationCode: '',
    profile: defaultProfile,
    profiles: { '': defaultProfile },
    customTemplates: {},
    templatePresets: {},
    apiPresetRevision: 0,
    migratedFromLegacy: false,
  };
}
