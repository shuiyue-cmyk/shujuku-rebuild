/**
 * infra/migration/settings-migrator.ts — Strictly read-only migrator for
 * legacy `shujuku_v120_*` settings namespaces.
 *
 * Zero global state, zero mutation of input records (safe on deeply frozen data).
 */

import type { Logger } from '../../core/contracts';
import { NOOP_LOGGER } from '../../core/contracts';
import { createDefaultCharCardPromptSegments } from '../../domain/settings/defaults';
import {
  LEGACY_STORAGE_KEY_ALL_SETTINGS,
  LEGACY_STORAGE_KEY_CUSTOM_TEMPLATE,
  LEGACY_STORAGE_KEY_GLOBAL_META,
  LEGACY_STORAGE_KEY_PLOT_SETTINGS,
  LEGACY_STORAGE_KEY_PROFILE_PREFIX,
  LEGACY_STORAGE_KEY_TEMPLATE_PRESETS,
  decodeLegacyProfileKey,
  getLegacyProfileSettingsKey,
  getLegacyProfileTemplateKey,
  normalizeLegacyIsolationCode,
  type MigratedGlobalMeta,
  type MigratedProfileEntry,
  type MigratedSettingsBundle,
} from './legacy-types';

export interface LegacySettingsMigratorOptions {
  readonly logger?: Logger;
  /** Legacy hidden Agent worldbook entries (flat array or per-book map), read-only. */
  readonly agentWorldbookEntries?: unknown;
  readonly worldbookEntries?: unknown;
  readonly legacyAgentWorldbookEntries?: unknown;
  readonly agentWorldbookEntriesByBook?: Readonly<Record<string, unknown>>;
  readonly worldbookEntriesByBook?: Readonly<Record<string, unknown>>;
}

export interface LegacySettingsMigrationCallOptions {
  readonly agentWorldbookEntries?: unknown;
  readonly worldbookEntries?: unknown;
  readonly legacyAgentWorldbookEntries?: unknown;
  readonly agentWorldbookEntriesByBook?: Readonly<Record<string, unknown>>;
  readonly worldbookEntriesByBook?: Readonly<Record<string, unknown>>;
  readonly hostBookName?: string;
}

const KNOWN_GLOBAL_META_KEYS: ReadonlySet<string> = new Set([
  'version',
  'activeIsolationCode',
  'isolationCodeList',
  'migratedLegacySingleStore',
  'summaryVectorIndexModeGlobal',
  'plotEnabledGlobal',
  'vectorMemoryConfigGlobal',
]);

const MAX_JSON_UNWRAP_DEPTH = 4;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(obj: Readonly<Record<string, unknown>>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function deepCloneValue<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      // Fallback for records containing non-cloneable host values.
    }
  }
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    if (Array.isArray(value)) {
      return value.map(item => deepCloneValue(item)) as unknown as T;
    }
    const copy: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      copy[k] = deepCloneValue(v);
    }
    return copy as T;
  }
}

/** Baseline rollout gate: the V2 summary-index writer defaults on. */
function forceSummaryIndexV2WriteEnabled(cfg: Record<string, unknown>): void {
  if (cfg['summaryIndexV2WriteEnabled'] !== true) {
    cfg['summaryIndexV2WriteEnabled'] = true;
  }
}

function isLegacyAbsoluteZeroFillPrompt(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('Absolute zero');
  if (!Array.isArray(value)) return false;
  return value.some(segment =>
    isRecord(segment) && String(segment['content'] ?? '').includes('Absolute zero'),
  );
}

/**
 * Strip the legacy trailing SYSTEM review-requirement segment from an old
 * default content-optimization prompt. The exact pristine-default signature
 * check lives in the settings domain (which can import the current default);
 * migration applies the same tail rule to short/default-shaped prefixes and
 * leaves longer customized groups untouched.
 */
function stripLegacyReviewRequirementSegment(promptGroup: unknown[]): unknown[] | null {
  if (promptGroup.length < 2) return null;
  const tail = promptGroup[promptGroup.length - 1];
  if (!isRecord(tail)) return null;
  if (String(tail['role'] ?? '').toUpperCase() !== 'SYSTEM') return null;
  if (!String(tail['content'] ?? '').includes('审核要求')) return null;
  const prefix = promptGroup.slice(0, -1);
  // Only short legacy defaults are stripped here; full-length groups are
  // left for the settings domain's exact pristine-default signature check,
  // so a customized default-length prompt is never stripped by migration.
  return prefix.length <= 2 ? prefix.map(item => deepCloneValue(item)) : null;
}

/**
 * Legacy one-time profile refreshes from baseline settings load
 * (`d681465c` settings-service): threshold carry-over between
 * `tableFillMinResponseLength` and `autoUpdateTokenThreshold`, jailbreak
 * fill-prompt refresh, content-optimization review-segment strip, vector
 * V2-writer force-enable, and prompt-template force-enable. Applied to both
 * the flat legacy record and its `sections` mirror when present; the
 * settings domain re-applies the same rules with exact signatures.
 */
function applyLegacyProfileRefreshes(settings: Record<string, unknown>): void {
  const hasAutoToken = hasOwn(settings, 'autoUpdateTokenThreshold') && settings['autoUpdateTokenThreshold'] !== undefined;
  const hasTableFillMin = hasOwn(settings, 'tableFillMinResponseLength') && settings['tableFillMinResponseLength'] !== undefined;
  if (hasTableFillMin && !hasAutoToken) {
    settings['autoUpdateTokenThreshold'] = deepCloneValue(settings['tableFillMinResponseLength']);
  } else if (hasAutoToken && !hasTableFillMin) {
    settings['tableFillMinResponseLength'] = deepCloneValue(settings['autoUpdateTokenThreshold']);
  }

  const locations: Record<string, unknown>[] = [settings];
  if (isRecord(settings['sections'])) {
    locations.push(settings['sections'] as Record<string, unknown>);
  }

  for (const location of locations) {
    if (isLegacyAbsoluteZeroFillPrompt(location['charCardPrompt'])) {
      location['charCardPrompt'] = createDefaultCharCardPromptSegments();
    }

    const promptTemplateSettings = location['promptTemplateSettings'];
    if (isRecord(promptTemplateSettings)) {
      promptTemplateSettings['enabled'] = true;
    }

    for (const sectionKey of ['contentOptimizationSettings', 'contentOptimization'] as const) {
      const contentOpt = location[sectionKey];
      if (!isRecord(contentOpt) || !Array.isArray(contentOpt['promptGroup'])) continue;
      const stripped = stripLegacyReviewRequirementSegment(contentOpt['promptGroup']);
      if (stripped !== null) {
        contentOpt['promptGroup'] = stripped;
      }
    }

    for (const vectorKey of ['vectorMemoryConfig', 'vectorMemoryConfigGlobal'] as const) {
      const vectorCfg = location[vectorKey];
      if (isRecord(vectorCfg)) {
        forceSummaryIndexV2WriteEnabled(vectorCfg);
      }
    }
  }
}

interface ParsedResult<T> {
  readonly ok: boolean;
  readonly value: T | null;
  readonly error?: string;
}

/**
 * Parses a legacy value stored either as a plain object/array or as a
 * JSON string (including double-encoded JSON strings).
 */
function parseLegacyJsonRecord(raw: unknown): ParsedResult<Record<string, unknown>> {
  if (raw === null || raw === undefined) {
    return { ok: true, value: null };
  }
  if (isRecord(raw)) {
    return { ok: true, value: deepCloneValue(raw) };
  }
  if (typeof raw !== 'string') {
    return { ok: false, value: null, error: `Expected object or JSON string, received ${typeof raw}.` };
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }

  let current: unknown = trimmed;
  for (let depth = 0; depth < MAX_JSON_UNWRAP_DEPTH; depth += 1) {
    if (typeof current !== 'string') break;
    try {
      current = JSON.parse(current) as unknown;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, value: null, error: `Invalid JSON: ${msg}` };
    }
  }

  if (current === null) {
    return { ok: true, value: null };
  }
  if (isRecord(current)) {
    return { ok: true, value: current };
  }
  return { ok: false, value: null, error: `Decoded JSON is not an object (got ${Array.isArray(current) ? 'array' : typeof current}).` };
}

function parseLegacyTemplateString(raw: unknown): ParsedResult<string> {
  if (raw === null || raw === undefined) {
    return { ok: true, value: null };
  }
  if (typeof raw === 'string') {
    return { ok: true, value: raw.trim() ? raw : null };
  }
  if (isRecord(raw)) {
    try {
      return { ok: true, value: JSON.stringify(raw) };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, value: null, error: `Unable to serialize template object: ${msg}` };
    }
  }
  return { ok: false, value: null, error: `Expected template string or object, received ${typeof raw}.` };
}

function buildDefaultGlobalMeta(): MigratedGlobalMeta {
  return {
    version: 1,
    activeIsolationCode: '',
    isolationCodeList: [],
    migratedLegacySingleStore: false,
    summaryVectorIndexModeGlobal: false,
    plotEnabledGlobal: true,
    vectorMemoryConfigGlobal: null,
    extra: {},
  };
}

function normalizeIsolationCodeList(rawList: unknown): string[] {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of rawList) {
    const normalized = normalizeLegacyIsolationCode(item);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

function extractGlobalMeta(
  rawNamespace: Readonly<Record<string, unknown>>,
  sourceKeysRead: string[],
  warnings: string[],
): { meta: MigratedGlobalMeta; found: boolean } {
  if (!hasOwn(rawNamespace, LEGACY_STORAGE_KEY_GLOBAL_META)) {
    return { meta: buildDefaultGlobalMeta(), found: false };
  }

  sourceKeysRead.push(LEGACY_STORAGE_KEY_GLOBAL_META);
  const parsed = parseLegacyJsonRecord(rawNamespace[LEGACY_STORAGE_KEY_GLOBAL_META]);
  if (!parsed.ok) {
    warnings.push(`Failed to parse "${LEGACY_STORAGE_KEY_GLOBAL_META}": ${parsed.error ?? 'unknown error'}. Using defaults.`);
    return { meta: buildDefaultGlobalMeta(), found: true };
  }

  const obj = parsed.value;
  if (!obj) {
    return { meta: buildDefaultGlobalMeta(), found: true };
  }

  const activeIsolationCode = normalizeLegacyIsolationCode(obj['activeIsolationCode']);
  const isolationCodeList = normalizeIsolationCodeList(obj['isolationCodeList']);
  if (activeIsolationCode && !isolationCodeList.includes(activeIsolationCode)) {
    isolationCodeList.push(activeIsolationCode);
  }

  const versionNum = Number(obj['version']);
  const vectorCfg = obj['vectorMemoryConfigGlobal'];
  let normalizedVectorCfg: Readonly<Record<string, unknown>> | null = null;
  if (isRecord(vectorCfg)) {
    normalizedVectorCfg = deepCloneValue(vectorCfg);
  } else if (typeof vectorCfg === 'string') {
    const parsedVec = parseLegacyJsonRecord(vectorCfg);
    if (parsedVec.ok && parsedVec.value) {
      normalizedVectorCfg = parsedVec.value;
    }
  }
  if (normalizedVectorCfg) {
    forceSummaryIndexV2WriteEnabled(normalizedVectorCfg as Record<string, unknown>);
  }

  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!KNOWN_GLOBAL_META_KEYS.has(k)) {
      extra[k] = deepCloneValue(v);
    }
  }

  return {
    found: true,
    meta: {
      version: Number.isFinite(versionNum) && versionNum >= 1 ? Math.trunc(versionNum) : 1,
      activeIsolationCode,
      isolationCodeList,
      migratedLegacySingleStore: Boolean(obj['migratedLegacySingleStore']),
      summaryVectorIndexModeGlobal: Boolean(obj['summaryVectorIndexModeGlobal']),
      plotEnabledGlobal: obj['plotEnabledGlobal'] === undefined ? true : Boolean(obj['plotEnabledGlobal']),
      vectorMemoryConfigGlobal: normalizedVectorCfg,
      extra,
    },
  };
}

function unwrapLegacyTemplateStr(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    if (isRecord(raw)) {
      try {
        return JSON.stringify(raw);
      } catch {
        return null;
      }
    }
    return null;
  }
  let current = raw.trim();
  if (!current) return null;
  for (let depth = 0; depth < 2; depth += 1) {
    try {
      const parsed: unknown = JSON.parse(current);
      if (typeof parsed === 'string') {
        const next = parsed.trim();
        if (!next) return null;
        current = next;
        continue;
      }
      break;
    } catch {
      break;
    }
  }
  return current;
}

/** cyrb53-style double hash -> deterministic hex suffix for non-ASCII names. */
function stablePresetHashHex(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(16).padStart(8, '0')}${(h1 >>> 0).toString(16).padStart(8, '0')}`;
}

function sanitizePresetSlug(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function presetFieldText(preset: Readonly<Record<string, unknown>>, field: string): string {
  const value = preset[field];
  return typeof value === 'string' ? value.trim() : '';
}

interface PresetIdAssignment {
  readonly byName: Map<string, string>;
  readonly byPreviousId: Map<string, string>;
  readonly changedCount: number;
}

/**
 * Assigns deterministic, collision-free ids to legacy API presets. Legacy
 * presets carry only a display `name` (often non-ASCII), which used to slug
 * to `preset_default` for every Chinese name and overwrite each other.
 * ASCII names keep a readable slug; non-ASCII/empty slugs get a stable hash
 * of name+endpoint+model; remaining collisions get deterministic `_2`… suffixes.
 */
function assignLegacyPresetIds(settings: Record<string, unknown>): PresetIdAssignment {
  const byName = new Map<string, string>();
  const byPreviousId = new Map<string, string>();
  const byIdentity = new Map<string, string>();
  const usedIds = new Set<string>();
  let changedCount = 0;

  const collections: unknown[] = [
    settings['apiPresets'],
    settings['apiConfigPresets'],
    settings['api_presets'],
    isRecord(settings['sections']) ? settings['sections']['apiPresets'] : undefined,
  ];

  collections.forEach((collection, collectionIndex) => {
    if (!Array.isArray(collection)) return;
    collection.forEach((item: unknown, index: number) => {
      if (!isRecord(item)) return;
      const name = presetFieldText(item, 'name') || presetFieldText(item, 'label') || presetFieldText(item, 'title');
      const nested = isRecord(item['apiConfig']) ? item['apiConfig'] : null;
      const endpoint = presetFieldText(item, 'endpoint') || (nested ? presetFieldText(nested, 'endpoint') : '');
      const model = presetFieldText(item, 'model') || (nested ? presetFieldText(nested, 'model') : '');
      const previousId = presetFieldText(item, 'id') || presetFieldText(item, 'presetId');
      const identityKey = `${name}|${endpoint}|${model}`;

      let assignedId: string;
      const mirroredId = collectionIndex > 0 ? byIdentity.get(identityKey) : undefined;
      if (mirroredId && (!previousId || previousId === mirroredId)) {
        // Sections mirror collections carry copies of the same presets:
        // reuse the id assigned in the primary collection for consistency.
        // Half-migrated configs already share that id in both collections —
        // preserve it instead of rewriting the mirror to a suffixed variant.
        assignedId = mirroredId;
      } else if (previousId && !usedIds.has(previousId)) {
        assignedId = previousId;
      } else {
        const slug = sanitizePresetSlug(name);
        const base = slug
          ? `preset_${slug}`
          : `preset_${stablePresetHashHex(`${name}|${endpoint}|${model}|${index}`)}`;
        assignedId = base;
        let suffix = 2;
        while (usedIds.has(assignedId)) {
          assignedId = `${base}_${suffix}`;
          suffix += 1;
        }
      }
      usedIds.add(assignedId);
      if (item['id'] !== assignedId) {
        item['id'] = assignedId;
        changedCount += 1;
      }
      if (name && !byName.has(name)) {
        byName.set(name, assignedId);
      }
      if (previousId && !byPreviousId.has(previousId)) {
        byPreviousId.set(previousId, assignedId);
      }
      if (!byIdentity.has(identityKey)) {
        byIdentity.set(identityKey, assignedId);
      }
    });
  });

  return { byName, byPreviousId, changedCount };
}

/**
 * Legacy global `streamingEnabled` / `reasoningEffort` fallbacks: presets
 * that never set them inherit the old profile-level values (baseline
 * `api-call.ts` semantics) instead of hard defaults.
 */
function applyLegacyGlobalPresetFallbacks(settings: Record<string, unknown>): void {
  const hasStreaming = hasOwn(settings, 'streamingEnabled');
  const hasReasoning = hasOwn(settings, 'reasoningEffort');
  if (!hasStreaming && !hasReasoning) return;
  const collections: unknown[] = [
    settings['apiPresets'],
    settings['apiConfigPresets'],
    settings['api_presets'],
  ];
  for (const collection of collections) {
    if (!Array.isArray(collection)) continue;
    for (const item of collection) {
      if (!isRecord(item)) continue;
      const nested = isRecord(item['apiConfig']) ? item['apiConfig'] : null;
      const hasStreamField = hasOwn(item, 'stream') || hasOwn(item, 'streaming') || hasOwn(item, 'streamingEnabled')
        || (nested !== null && (hasOwn(nested, 'stream') || hasOwn(nested, 'streaming') || hasOwn(nested, 'streamingEnabled')));
      if (hasStreaming && !hasStreamField) {
        item['streamingEnabled'] = deepCloneValue(settings['streamingEnabled']);
      }
      const hasReasoningField = hasOwn(item, 'reasoningEffort') || hasOwn(item, 'reasoning_effort')
        || (nested !== null && (hasOwn(nested, 'reasoningEffort') || hasOwn(nested, 'reasoning_effort')));
      if (hasReasoning && !hasReasoningField) {
        item['reasoningEffort'] = deepCloneValue(settings['reasoningEffort']);
      }
    }
  }
}

function remapPresetReference(value: unknown, assignment: PresetIdAssignment): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed) return value;
  return assignment.byPreviousId.get(trimmed) ?? assignment.byName.get(trimmed) ?? value;
}

/** Rewrites legacy preset name/id references to the newly assigned ids. */
function remapLegacyPresetReferences(settings: Record<string, unknown>, assignment: PresetIdAssignment): void {
  // `defaultApiPresetName` is intentionally NOT remapped: it is a
  // name-semantic legacy field preserved verbatim in sections downstream.
  for (const field of ['activeApiPresetId', 'selectedApiPresetId', 'currentApiPresetId'] as const) {
    if (hasOwn(settings, field)) {
      settings[field] = remapPresetReference(settings[field], assignment);
    }
  }
  for (const field of ['featurePresetIds', 'featureApiPresetIds', 'rolePresetIds'] as const) {
    const roles = settings[field];
    if (!isRecord(roles)) continue;
    for (const role of Object.keys(roles)) {
      roles[role] = remapPresetReference(roles[role], assignment);
    }
  }
  // Legacy name-based bindings (downstream resolves id-or-name).
  if (hasOwn(settings, 'tableApiPreset')) {
    settings['tableApiPreset'] = remapPresetReference(settings['tableApiPreset'], assignment);
  }
  if (hasOwn(settings, 'plotApiPreset')) {
    settings['plotApiPreset'] = remapPresetReference(settings['plotApiPreset'], assignment);
  }
  const contentOpt = settings['contentOptimizationSettings'];
  if (isRecord(contentOpt) && hasOwn(contentOpt, 'apiPreset')) {
    contentOpt['apiPreset'] = remapPresetReference(contentOpt['apiPreset'], assignment);
  }
  const support = settings['supportAssistantSettings'];
  if (isRecord(support)) {
    if (hasOwn(support, 'apiPresetName')) {
      support['apiPresetName'] = remapPresetReference(support['apiPresetName'], assignment);
    }
    if (hasOwn(support, 'apiPreset')) {
      support['apiPreset'] = remapPresetReference(support['apiPreset'], assignment);
    }
  }
  const plot = settings['plotSettings'];
  if (isRecord(plot)) {
    const agentControl = plot['agentWorldbookControl'];
    if (isRecord(agentControl)) {
      if (hasOwn(agentControl, 'agentApiPreset')) {
        agentControl['agentApiPreset'] = remapPresetReference(agentControl['agentApiPreset'], assignment);
      }
      if (hasOwn(agentControl, 'agentSkillApiPreset')) {
        agentControl['agentSkillApiPreset'] = remapPresetReference(agentControl['agentSkillApiPreset'], assignment);
      }
    }
  }
}

/**
 * Migrates legacy `d681465c` Agent state (`plotSettings.agentWorldbookControl*`,
 * prompt templates, top-level favorite worldbooks) into the vnext `sections`
 * keys current readers consult. Legacy keys are preserved untouched.
 */
function migrateLegacyAgentSections(settings: Record<string, unknown>): void {
  const plot = isRecord(settings['plotSettings']) ? settings['plotSettings'] : null;
  const hasAgentLegacy = plot !== null && (
    hasOwn(plot, 'agentWorldbookControl') ||
    hasOwn(plot, 'agentWorldbookControlSnapshot') ||
    hasOwn(plot, 'agentPromptTemplates') ||
    hasOwn(plot, 'agentPromptTemplateDefaults')
  );
  const favoritesSource = hasOwn(settings, 'agentFavoriteWorldbooks')
    ? settings['agentFavoriteWorldbooks']
    : hasOwn(settings, 'favoriteWorldbooks')
      ? settings['favoriteWorldbooks']
      : plot !== null && hasOwn(plot, 'agentFavoriteWorldbooks')
        ? plot['agentFavoriteWorldbooks']
        : undefined;
  if (!hasAgentLegacy && favoritesSource === undefined) {
    return;
  }

  const sections: Record<string, unknown> = isRecord(settings['sections'])
    ? settings['sections']
    : {};
  settings['sections'] = sections;

  const copyIfAbsent = (sectionKey: string, source: unknown): void => {
    if (source === undefined) return;
    if (hasOwn(sections, sectionKey) && sections[sectionKey] !== undefined) return;
    sections[sectionKey] = deepCloneValue(source);
  };

  if (plot !== null) {
    copyIfAbsent('agentWorldbookControl', plot['agentWorldbookControl']);
    copyIfAbsent('agentWorldbookControlSnapshot', plot['agentWorldbookControlSnapshot']);
    copyIfAbsent(
      'agentPromptTemplateDefaults',
      hasOwn(plot, 'agentPromptTemplates') ? plot['agentPromptTemplates'] : plot['agentPromptTemplateDefaults'],
    );
  }
  copyIfAbsent('favoriteWorldbooks', favoritesSource);
}

// ─── Legacy Agent worldbook hidden-entry migration (one-time, read-only) ────
//
// Pre-rewrite builds stored the per-card Agent worldbook state in hidden
// worldbook entries instead of settings:
//   - `TavernDB-ACU-AgentWorldbookConfig` — JSON meta discriminated by
//     `kind`: v2 `agent_worldbook_state` `{control, snapshot, identity}` or
//     v1 `agent_worldbook_config` `{control}` (legacy).
//   - `TavernDB-ACU-AgentWorldbookSnapshot` — takeover snapshot payloads
//     (direct snapshot object or wrapped `{snapshot}`).
//   - `TavernDB-ACU-AgentFinalGenerationGreenlights` — final-generation
//     greenlight refs `[{bookName, uid, reason?}]`.
// Extraction below is pure and read-only: legacy entries are never mutated,
// and the result is only copied into `sections` keys that have no migrated
// Agent state yet (per-key copy-if-absent, like `migrateLegacyAgentSections`).

export const LEGACY_AGENT_WORLDBOOK_CONFIG_COMMENT = 'TavernDB-ACU-AgentWorldbookConfig' as const;
export const LEGACY_AGENT_WORLDBOOK_SNAPSHOT_COMMENT = 'TavernDB-ACU-AgentWorldbookSnapshot' as const;
export const LEGACY_AGENT_FINAL_GENERATION_GREENLIGHTS_COMMENT =
  'TavernDB-ACU-AgentFinalGenerationGreenlights' as const;

export interface LegacyAgentWorldbookState {
  readonly control: Readonly<Record<string, unknown>> | null;
  readonly snapshot: Readonly<Record<string, unknown>> | null;
  readonly finalGenerationGreenlights: readonly Record<string, unknown>[];
  /** Alias of {@link LegacyAgentWorldbookState.finalGenerationGreenlights} (legacy naming). */
  readonly agentFinalGenerationGreenlights: readonly Record<string, unknown>[];
  readonly updatedAt: number;
  readonly hostBookName: string;
  readonly sourceBookName: string;
  readonly duplicateCount: number;
}

export interface ExtractLegacyAgentWorldbookStateOptions {
  readonly hostBookName?: string;
}

const LEGACY_AGENT_CONTROL_KEYS: ReadonlySet<string> = new Set([
  'mode',
  'enabled',
  'agentPlotExecutionMode',
  'worldbookScope',
  'scopeMode',
  'agentApiPreset',
  'agentSkillApiPreset',
  'skillMetadataPolicy',
  'managedEntryPrefix',
  'finalInjectionMode',
  'restoreOnDisable',
  'agentDecisionConcurrency',
  'maxSkillifyConcurrency',
  'contextSettings',
  'contextSettingsConfigured',
  'agentDecisionPromptSegments',
  'agentSkillifyPromptSegments',
  'maxEntriesPerChannel',
]);

interface FlatAgentEntry {
  readonly entry: Readonly<Record<string, unknown>>;
  readonly bookName: string;
  readonly index: number;
}

function isAgentEntryLike(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const hasContent = hasOwn(value, 'content');
  const hasComment = typeof value['comment'] === 'string';
  const hasName = typeof value['name'] === 'string';
  return (hasContent && (hasComment || hasName || hasOwn(value, 'uid')))
    || (hasComment && hasOwn(value, 'uid'));
}

function flattenAgentWorldbookEntries(input: unknown, bookContext = '', out: FlatAgentEntry[] = []): FlatAgentEntry[] {
  if (Array.isArray(input)) {
    for (const item of input) {
      if (isRecord(item) && Array.isArray(item['entries'])
        && (typeof item['name'] === 'string' || typeof item['bookName'] === 'string')) {
        const nestedBook = typeof item['bookName'] === 'string' && item['bookName'].trim()
          ? item['bookName'].trim()
          : String(item['name']).trim();
        flattenAgentWorldbookEntries(item['entries'], nestedBook, out);
      } else if (isAgentEntryLike(item)) {
        out.push({ entry: item, bookName: bookContext, index: out.length });
      }
    }
    return out;
  }
  if (isAgentEntryLike(input)) {
    out.push({ entry: input, bookName: bookContext, index: out.length });
    return out;
  }
  if (isRecord(input)) {
    // Per-book map: { [bookName]: entries[] | entry }
    for (const [bookName, value] of Object.entries(input)) {
      flattenAgentWorldbookEntries(value, bookName, out);
    }
  }
  return out;
}

function agentEntryComment(entry: Readonly<Record<string, unknown>>): string {
  if (typeof entry['comment'] === 'string' && entry['comment'].trim()) return entry['comment'].trim();
  if (typeof entry['name'] === 'string') return entry['name'].trim();
  return '';
}

function parseLegacyAgentEntryContent(raw: unknown): unknown {
  if (Array.isArray(raw)) return deepCloneValue(raw);
  if (isRecord(raw)) return deepCloneValue(raw);
  if (typeof raw !== 'string') return null;
  let current: unknown = raw.trim();
  if (current === '') return null;
  for (let depth = 0; depth < MAX_JSON_UNWRAP_DEPTH; depth += 1) {
    if (typeof current !== 'string') break;
    try {
      current = JSON.parse(current) as unknown;
    } catch {
      return null;
    }
  }
  return current === null ? null : current;
}

function hasValidAgentUid(uid: unknown): uid is string | number {
  return uid !== null && uid !== undefined && String(uid).trim() !== '';
}

function finiteUpdatedAt(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : 0;
}

function isUsableAgentSnapshot(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  if (value['active'] === true) return true;
  const books = value['books'];
  return isRecord(books) && Object.keys(books).length > 0;
}

interface AgentConfigCandidate {
  readonly control: Readonly<Record<string, unknown>>;
  readonly snapshot: Readonly<Record<string, unknown>> | null;
  readonly updatedAt: number;
  readonly score: number;
  readonly index: number;
  readonly hostBookName: string;
}

interface AgentSnapshotCandidate {
  readonly snapshot: Readonly<Record<string, unknown>>;
  readonly updatedAt: number;
  readonly score: number;
  readonly index: number;
}

function normalizeAgentGreenlightRefs(rawRefs: readonly unknown[], bookContext: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const rawRef of rawRefs) {
    if (!isRecord(rawRef)) continue;
    const uid = rawRef['uid'];
    if (!hasValidAgentUid(uid)) continue;
    const bookName = typeof rawRef['bookName'] === 'string' && rawRef['bookName'].trim()
      ? rawRef['bookName'].trim()
      : typeof rawRef['book'] === 'string' && rawRef['book'].trim()
        ? rawRef['book'].trim()
        : bookContext;
    const dedupeKey = `${bookName}\u0000${String(uid)}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const ref: Record<string, unknown> = {};
    if (bookName) ref['bookName'] = bookName;
    ref['uid'] = uid;
    if (typeof rawRef['reason'] === 'string' && rawRef['reason'].trim()) {
      ref['reason'] = rawRef['reason'].trim();
    }
    out.push(ref);
  }
  return out;
}

function extractLegacyAgentWorldbookStateFromInputs(
  inputs: readonly unknown[],
  options: ExtractLegacyAgentWorldbookStateOptions = {},
): LegacyAgentWorldbookState | null {
  const flat: FlatAgentEntry[] = [];
  for (const input of inputs) {
    if (input !== undefined && input !== null) {
      flattenAgentWorldbookEntries(input, '', flat);
    }
  }
  if (flat.length === 0) return null;

  const optionHost = typeof options.hostBookName === 'string' ? options.hostBookName.trim() : '';
  const configCandidates: AgentConfigCandidate[] = [];
  const snapshotCandidates: AgentSnapshotCandidate[] = [];
  const greenlightRefs: Record<string, unknown>[] = [];
  const greenlightSeen = new Set<string>();

  for (const { entry, bookName, index } of flat) {
    const comment = agentEntryComment(entry);
    const isConfigComment = comment === LEGACY_AGENT_WORLDBOOK_CONFIG_COMMENT
      || comment.startsWith(LEGACY_AGENT_WORLDBOOK_CONFIG_COMMENT);
    const isSnapshotComment = comment === LEGACY_AGENT_WORLDBOOK_SNAPSHOT_COMMENT
      || comment.startsWith(LEGACY_AGENT_WORLDBOOK_SNAPSHOT_COMMENT);
    const isGreenlightComment = comment === LEGACY_AGENT_FINAL_GENERATION_GREENLIGHTS_COMMENT
      || comment.startsWith(LEGACY_AGENT_FINAL_GENERATION_GREENLIGHTS_COMMENT);
    const contextHost = optionHost || bookName;
    const parsed = parseLegacyAgentEntryContent(entry['content']);
    const content = isRecord(parsed) ? parsed : null;

    // ── Config / state meta candidates (master scoring: v2 > legacy comment
    //    match > identity host/uid agreement, then newest updatedAt) ──
    if (content !== null) {
      const kind = typeof content['kind'] === 'string' ? content['kind'] : '';
      const version = content['version'];
      let control: Readonly<Record<string, unknown>> | null = null;
      let metaSnapshot: Readonly<Record<string, unknown>> | null = null;
      let isV2State = false;
      let recognizedMeta = false;

      if (version === 2 && kind === 'agent_worldbook_state') {
        if (isRecord(content['control'])) {
          control = content['control'];
          metaSnapshot = isRecord(content['snapshot']) ? content['snapshot'] : null;
          isV2State = true;
          recognizedMeta = true;
        }
      } else if (version === 1 && kind === 'agent_worldbook_config') {
        if (isRecord(content['control'])) {
          control = content['control'];
          recognizedMeta = true;
        }
      } else if (isConfigComment) {
        // Direct/wrapped control payloads carried by a config-comment entry.
        if (isRecord(content['control']) && Object.keys(content['control']).length > 0) {
          control = content['control'];
          metaSnapshot = isRecord(content['snapshot']) ? content['snapshot'] : null;
          recognizedMeta = true;
        } else if (Object.keys(content).some(key => LEGACY_AGENT_CONTROL_KEYS.has(key))) {
          control = content;
          recognizedMeta = true;
        }
      }

      if (recognizedMeta && control !== null) {
        let score = 10;
        if (isV2State) score += 20;
        if (comment === LEGACY_AGENT_WORLDBOOK_CONFIG_COMMENT) score += 5;
        else if (isConfigComment) score += 2;
        let identityHost = '';
        const identity = isRecord(content['identity']) ? content['identity'] : null;
        if (identity !== null) {
          if (typeof identity['hostBookName'] === 'string') identityHost = identity['hostBookName'].trim();
          const identityUid = identity['stateEntryUid'];
          const entryUid = entry['uid'];
          if (identityUid !== undefined && hasValidAgentUid(identityUid) && hasValidAgentUid(entryUid)) {
            score += String(identityUid) === String(entryUid) ? 50 : -40;
          }
        }
        if (identityHost && contextHost && identityHost === contextHost) score += 30;
        configCandidates.push({
          control,
          snapshot: metaSnapshot,
          updatedAt: finiteUpdatedAt(content['updatedAt']),
          score,
          index,
          hostBookName: identityHost || contextHost,
        });
      }
    }

    // ── Standalone takeover snapshot candidates ──
    if (content !== null) {
      const kind = typeof content['kind'] === 'string' ? content['kind'] : '';
      const looksLikeSnapshot = isSnapshotComment
        || kind === 'agent_worldbook_snapshot'
        || isUsableAgentSnapshot(content)
        || (isRecord(content['snapshot']) && isUsableAgentSnapshot(content['snapshot']));
      if (looksLikeSnapshot) {
        const inner = isRecord(content['snapshot']) ? content['snapshot'] : content;
        if (isUsableAgentSnapshot(inner)) {
          let score = 10;
          if (comment === LEGACY_AGENT_WORLDBOOK_SNAPSHOT_COMMENT) score += 5;
          if (isRecord(content['snapshot'])) score += 5;
          snapshotCandidates.push({
            snapshot: inner,
            updatedAt: Math.max(finiteUpdatedAt(content['updatedAt']), finiteUpdatedAt(inner['updatedAt'])),
            score,
            index,
          });
        }
      }
    }

    // ── Final-generation greenlight refs ──
    if (isGreenlightComment) {
      let rawRefs: unknown[] = [];
      if (Array.isArray(parsed)) {
        rawRefs = parsed;
      } else if (content !== null) {
        for (const field of ['greenlights', 'refs', 'finalGenerationGreenlights', 'agentFinalGenerationGreenlights', 'items', 'entries'] as const) {
          if (Array.isArray(content[field])) {
            rawRefs = content[field] as unknown[];
            break;
          }
        }
        if (rawRefs.length === 0 && hasValidAgentUid(content['uid'])) {
          rawRefs = [content];
        }
      }
      for (const ref of normalizeAgentGreenlightRefs(rawRefs, contextHost)) {
        const key = `${String(ref['bookName'] ?? '')}\u0000${String(ref['uid'])}`;
        if (!greenlightSeen.has(key)) {
          greenlightSeen.add(key);
          greenlightRefs.push(ref);
        }
      }
    }
  }

  configCandidates.sort((a, b) => (b.score - a.score) || (b.updatedAt - a.updatedAt) || (a.index - b.index));
  snapshotCandidates.sort((a, b) => (b.score - a.score) || (b.updatedAt - a.updatedAt) || (a.index - b.index));

  const bestConfig = configCandidates[0] ?? null;
  const bestSnapshot = snapshotCandidates[0] ?? null;
  const configSnapshot = bestConfig?.snapshot ?? null;
  const effectiveSnapshot: Readonly<Record<string, unknown>> | null = isUsableAgentSnapshot(configSnapshot)
    ? configSnapshot
    : (bestSnapshot?.snapshot ?? configSnapshot);

  if (bestConfig === null && effectiveSnapshot === null && greenlightRefs.length === 0) {
    return null;
  }

  const refsCopy: Record<string, unknown>[] = greenlightRefs.map(ref => deepCloneValue(ref));
  return {
    control: bestConfig !== null ? deepCloneValue(bestConfig.control) : null,
    snapshot: effectiveSnapshot !== null ? deepCloneValue(effectiveSnapshot) : null,
    finalGenerationGreenlights: refsCopy,
    agentFinalGenerationGreenlights: refsCopy,
    updatedAt: Math.max(bestConfig?.updatedAt ?? 0, bestSnapshot?.updatedAt ?? 0),
    hostBookName: bestConfig?.hostBookName ?? optionHost,
    sourceBookName: bestConfig?.hostBookName ?? optionHost,
    duplicateCount: Math.max(0, configCandidates.length - (bestConfig !== null ? 1 : 0)),
  };
}

/**
 * Pure, read-only extraction of legacy Agent worldbook state from hidden
 * worldbook entries (flat entry array, per-book map, or a single entry).
 * Returns `null` when no config/snapshot/greenlight state is present.
 * Inputs are never mutated.
 */
export function extractLegacyAgentWorldbookState(
  entries: unknown,
  options: ExtractLegacyAgentWorldbookStateOptions = {},
): LegacyAgentWorldbookState | null {
  return extractLegacyAgentWorldbookStateFromInputs([entries], options);
}

/** Alias matching the legacy `readAgentWorldbookStateFromWorldbooks` naming. */
export const extractLegacyAgentStateFromWorldbookEntries = extractLegacyAgentWorldbookState;

/**
 * Copies extracted legacy Agent state into a profile `settings` object's
 * `sections`, per-key copy-if-absent: existing migrated Agent state always
 * wins and legacy `plotSettings` keys are left untouched. Returns whether
 * any section was written.
 */
export function applyLegacyAgentWorldbookStateToSettings(
  settings: Record<string, unknown>,
  state: LegacyAgentWorldbookState | null,
): boolean {
  if (state === null) return false;
  const sections: Record<string, unknown> = isRecord(settings['sections'])
    ? settings['sections']
    : {};
  settings['sections'] = sections;

  let changed = false;
  const copyIfAbsent = (sectionKey: string, source: unknown): void => {
    if (source === undefined || source === null) return;
    if (hasOwn(sections, sectionKey) && sections[sectionKey] !== undefined) return;
    sections[sectionKey] = deepCloneValue(source);
    changed = true;
  };

  copyIfAbsent('agentWorldbookControl', state.control ?? undefined);
  copyIfAbsent('agentWorldbookControlSnapshot', state.snapshot ?? undefined);
  if (state.finalGenerationGreenlights.length > 0) {
    copyIfAbsent('finalGenerationGreenlights', state.finalGenerationGreenlights);
    copyIfAbsent('agentFinalGenerationGreenlights', state.agentFinalGenerationGreenlights);
  }
  return changed;
}

function normalizeLegacyTemplatePresetsContainer(
  raw: Record<string, unknown>,
): Record<string, unknown> {
  if (!hasOwn(raw, 'presets') || !isRecord(raw['presets'])) {
    return raw;
  }
  const rawPresets = raw['presets'];
  const normalizedPresets: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(rawPresets)) {
    const trimmedName = name.trim();
    if (!trimmedName) continue;
    if (typeof entry === 'string') {
      const unwrapped = unwrapLegacyTemplateStr(entry);
      if (unwrapped !== null) {
        normalizedPresets[trimmedName] = { templateStr: unwrapped, updatedAt: 0 };
      }
      continue;
    }
    if (!isRecord(entry)) continue;
    const clonedEntry = deepCloneValue(entry);
    if (hasOwn(clonedEntry, 'templateStr')) {
      const unwrapped = unwrapLegacyTemplateStr(clonedEntry['templateStr']);
      if (unwrapped !== null) {
        clonedEntry['templateStr'] = unwrapped;
      }
    } else if (hasOwn(clonedEntry, 'templateJson')) {
      const unwrapped = unwrapLegacyTemplateStr(clonedEntry['templateJson']);
      if (unwrapped !== null) {
        clonedEntry['templateJson'] = unwrapped;
      }
    } else if (hasOwn(clonedEntry, 'template')) {
      const unwrapped = unwrapLegacyTemplateStr(clonedEntry['template']);
      if (unwrapped !== null) {
        clonedEntry['template'] = unwrapped;
      }
    }
    normalizedPresets[trimmedName] = clonedEntry;
  }
  return {
    ...raw,
    presets: normalizedPresets,
  };
}

/**
 * Strictly read-only migrator for legacy `shujuku_v120_*` settings storage.
 */
export class LegacySettingsMigrator {
  private readonly logger: Logger;
  private readonly constructorAgentEntries: readonly unknown[];

  constructor(options: LegacySettingsMigratorOptions = {}) {
    this.logger = options.logger ?? NOOP_LOGGER;
    this.constructorAgentEntries = [
      options.agentWorldbookEntries,
      options.worldbookEntries,
      options.legacyAgentWorldbookEntries,
      options.agentWorldbookEntriesByBook,
      options.worldbookEntriesByBook,
    ];
  }

  migrateFromRawNamespace(
    rawNamespace: Readonly<Record<string, unknown>> | null,
    callOptions: LegacySettingsMigrationCallOptions = {},
  ): MigratedSettingsBundle {
    if (!rawNamespace || !isRecord(rawNamespace)) {
      return {
        found: false,
        globalMeta: buildDefaultGlobalMeta(),
        profiles: {},
        templatePresets: null,
        standalonePlotSettings: null,
        sourceKeysRead: [],
        warnings: [],
      };
    }

    const sourceKeysRead: string[] = [];
    const warnings: string[] = [];
    const seenSourceKeys = new Set<string>();
    const recordSourceKey = (key: string): void => {
      if (!seenSourceKeys.has(key)) {
        seenSourceKeys.add(key);
        sourceKeysRead.push(key);
      }
    };

    // 0. Legacy Agent worldbook hidden entries (read-only; constructor/call
    //    options first, then entries embedded in the raw namespace itself).
    const agentEntryInputs: unknown[] = [
      callOptions.agentWorldbookEntries,
      callOptions.worldbookEntries,
      callOptions.legacyAgentWorldbookEntries,
      callOptions.agentWorldbookEntriesByBook,
      callOptions.worldbookEntriesByBook,
      ...this.constructorAgentEntries,
    ];
    const agentSourceKeys: string[] = [];
    const embeddedAgentKeys: string[] = [
      'agentWorldbookEntries',
      'legacyAgentWorldbookEntries',
      'worldbookEntries',
      'agentEntries',
      LEGACY_AGENT_WORLDBOOK_CONFIG_COMMENT,
      LEGACY_AGENT_WORLDBOOK_SNAPSHOT_COMMENT,
      LEGACY_AGENT_FINAL_GENERATION_GREENLIGHTS_COMMENT,
    ];
    for (const key of Object.keys(rawNamespace)) {
      const lowerKey = key.toLowerCase();
      const isEmbeddedAgentKey = embeddedAgentKeys.includes(key)
        || ((lowerKey.includes('agentworldbook') || lowerKey.includes('agententries'))
          && lowerKey.includes('entr'));
      if (!isEmbeddedAgentKey) continue;
      const embeddedValue = rawNamespace[key];
      if (embeddedValue === undefined || embeddedValue === null) continue;
      agentSourceKeys.push(key);
      // A bare meta/content value stored directly under a hidden-entry
      // comment key is wrapped as a single entry carrying that comment.
      if (embeddedAgentKeys.includes(key)
        && (key === LEGACY_AGENT_WORLDBOOK_CONFIG_COMMENT
          || key === LEGACY_AGENT_WORLDBOOK_SNAPSHOT_COMMENT
          || key === LEGACY_AGENT_FINAL_GENERATION_GREENLIGHTS_COMMENT)
        && !Array.isArray(embeddedValue)
        && !isAgentEntryLike(embeddedValue)) {
        agentEntryInputs.push([{ comment: key, content: embeddedValue }]);
      } else {
        agentEntryInputs.push(embeddedValue);
      }
    }
    const extractedAgentState = extractLegacyAgentWorldbookStateFromInputs(agentEntryInputs, {
      ...(typeof callOptions.hostBookName === 'string' ? { hostBookName: callOptions.hostBookName } : {}),
    });

    // 1. Global Meta
    const globalMetaResult = extractGlobalMeta(rawNamespace, sourceKeysRead, warnings);
    for (const key of sourceKeysRead) seenSourceKeys.add(key);
    let anyLegacyKeyFound = globalMetaResult.found;
    if (agentSourceKeys.length > 0 || extractedAgentState !== null) {
      anyLegacyKeyFound = true;
      for (const key of agentSourceKeys) recordSourceKey(key);
    }
    let globalMeta = globalMetaResult.meta;

    // Era1 single-store (`shujuku_v120_allSettings_v2`) carried its own
    // `dataIsolationCode`; baseline load treated that code as the target
    // isolation profile (and active code) when no globalMeta existed.
    // Propagate it so the migrated profile lands under that isolation key
    // instead of the default slot. Reserved slot names are not propagated.
    let singleStoreSlot = '';
    if (
      (!globalMetaResult.found || !globalMeta.activeIsolationCode)
      && hasOwn(rawNamespace, LEGACY_STORAGE_KEY_ALL_SETTINGS)
    ) {
      const parsedSingle = parseLegacyJsonRecord(rawNamespace[LEGACY_STORAGE_KEY_ALL_SETTINGS]);
      if (parsedSingle.ok && parsedSingle.value) {
        const era1Code = normalizeLegacyIsolationCode(parsedSingle.value['dataIsolationCode']);
        const era1Lower = era1Code.toLowerCase();
        if (era1Code && era1Lower !== 'default' && era1Lower !== '__default__') {
          singleStoreSlot = era1Code;
          const isolationCodeList: string[] = [];
          const pushCode = (code: string): void => {
            if (code && !isolationCodeList.includes(code)) isolationCodeList.push(code);
          };
          pushCode(era1Code);
          for (const code of globalMeta.isolationCodeList) pushCode(code);
          const history = parsedSingle.value['dataIsolationHistory'];
          if (Array.isArray(history)) {
            for (const item of history) {
              const historyCode = normalizeLegacyIsolationCode(item);
              const historyLower = historyCode.toLowerCase();
              if (!historyCode || historyLower === 'default' || historyLower === '__default__') continue;
              pushCode(historyCode);
            }
          }
          globalMeta = {
            ...globalMeta,
            activeIsolationCode: era1Code,
            isolationCodeList,
          };
        }
      }
    }

    // 2. Standalone plotSettings
    let standalonePlotSettings: Record<string, unknown> | null = null;
    if (hasOwn(rawNamespace, LEGACY_STORAGE_KEY_PLOT_SETTINGS)) {
      anyLegacyKeyFound = true;
      recordSourceKey(LEGACY_STORAGE_KEY_PLOT_SETTINGS);
      const parsedPlot = parseLegacyJsonRecord(rawNamespace[LEGACY_STORAGE_KEY_PLOT_SETTINGS]);
      if (!parsedPlot.ok) {
        warnings.push(`Failed to parse "${LEGACY_STORAGE_KEY_PLOT_SETTINGS}": ${parsedPlot.error ?? 'unknown error'}.`);
      } else {
        standalonePlotSettings = parsedPlot.value;
      }
    }

    // 3. Template presets
    let templatePresets: Record<string, unknown> | null = null;
    if (hasOwn(rawNamespace, LEGACY_STORAGE_KEY_TEMPLATE_PRESETS)) {
      anyLegacyKeyFound = true;
      recordSourceKey(LEGACY_STORAGE_KEY_TEMPLATE_PRESETS);
      const parsedPresets = parseLegacyJsonRecord(rawNamespace[LEGACY_STORAGE_KEY_TEMPLATE_PRESETS]);
      if (!parsedPresets.ok) {
        warnings.push(`Failed to parse "${LEGACY_STORAGE_KEY_TEMPLATE_PRESETS}": ${parsedPresets.error ?? 'unknown error'}.`);
      } else if (parsedPresets.value !== null) {
        templatePresets = normalizeLegacyTemplatePresetsContainer(parsedPresets.value);
      }
    }

    // 4. Discover all profile slots
    const slotOrder: string[] = [];
    const slotSet = new Set<string>();
    const addSlot = (code: string): void => {
      const normalized = normalizeLegacyIsolationCode(code);
      if (!slotSet.has(normalized)) {
        slotSet.add(normalized);
        slotOrder.push(normalized);
      }
    };

    addSlot('');
    if (globalMeta.activeIsolationCode) {
      addSlot(globalMeta.activeIsolationCode);
    }
    for (const code of globalMeta.isolationCodeList) {
      addSlot(code);
    }

    // Scan namespace keys for any extra profile entries (even unlisted ones)
    const discoveredSettingsKeysBySlot = new Map<string, string[]>();
    const discoveredTemplateKeysBySlot = new Map<string, string[]>();

    for (const key of Object.keys(rawNamespace)) {
      if (!key.startsWith(`${LEGACY_STORAGE_KEY_PROFILE_PREFIX}__`)) continue;
      const decoded = decodeLegacyProfileKey(key);
      if (!decoded) continue;

      anyLegacyKeyFound = true;
      if (decoded.decodeWarning) {
        warnings.push(decoded.decodeWarning);
      }
      addSlot(decoded.isolationKey);

      const targetMap = decoded.kind === 'settings' ? discoveredSettingsKeysBySlot : discoveredTemplateKeysBySlot;
      const existing = targetMap.get(decoded.isolationKey) ?? [];
      existing.push(key);
      targetMap.set(decoded.isolationKey, existing);
    }

    // Detect legacy single-store keys
    const hasAllSettingsV2 = hasOwn(rawNamespace, LEGACY_STORAGE_KEY_ALL_SETTINGS);
    const hasCustomTemplate = hasOwn(rawNamespace, LEGACY_STORAGE_KEY_CUSTOM_TEMPLATE);
    if (hasAllSettingsV2 || hasCustomTemplate) {
      anyLegacyKeyFound = true;
    }

    // 5. Extract each profile slot
    const profiles: Record<string, MigratedProfileEntry> = {};

    for (const isolationKey of slotOrder) {
      const entrySourceKeys: string[] = [];
      let settings: Record<string, unknown> | null = null;
      let template: string | null = null;
      let usedSingleStoreFallback = false;
      let mergedStandalonePlotSettings = false;

      // Profile settings key(s): canonical key first, then any discovered alias key (e.g. unencoded slot)
      const canonicalSettingsKey = getLegacyProfileSettingsKey(isolationKey);
      const settingsCandidates = [
        canonicalSettingsKey,
        ...(discoveredSettingsKeysBySlot.get(isolationKey) ?? []).filter(k => k !== canonicalSettingsKey),
      ];

      for (const settingsKey of settingsCandidates) {
        if (!hasOwn(rawNamespace, settingsKey)) continue;
        anyLegacyKeyFound = true;
        entrySourceKeys.push(settingsKey);
        recordSourceKey(settingsKey);

        const parsedSettings = parseLegacyJsonRecord(rawNamespace[settingsKey]);
        if (!parsedSettings.ok) {
          warnings.push(`Failed to parse "${settingsKey}": ${parsedSettings.error ?? 'unknown error'}.`);
          continue;
        }
        if (parsedSettings.value !== null) {
          settings = parsedSettings.value;
          break;
        }
      }

      // Single-store slot fallback to pre-profile single-store settings key
      // (the Era1 isolation slot when propagated, otherwise the default slot)
      if (isolationKey === singleStoreSlot && settings === null && hasAllSettingsV2) {
        entrySourceKeys.push(LEGACY_STORAGE_KEY_ALL_SETTINGS);
        recordSourceKey(LEGACY_STORAGE_KEY_ALL_SETTINGS);
        const parsedLegacy = parseLegacyJsonRecord(rawNamespace[LEGACY_STORAGE_KEY_ALL_SETTINGS]);
        if (!parsedLegacy.ok) {
          warnings.push(`Failed to parse "${LEGACY_STORAGE_KEY_ALL_SETTINGS}": ${parsedLegacy.error ?? 'unknown error'}.`);
        } else if (parsedLegacy.value !== null) {
          settings = parsedLegacy.value;
          usedSingleStoreFallback = true;
        }
      }

      // Merge standalone plotSettings if missing on profile settings
      if (standalonePlotSettings !== null) {
        if (settings !== null) {
          if (!hasOwn(settings, 'plotSettings') || settings['plotSettings'] === undefined || settings['plotSettings'] === null) {
            settings['plotSettings'] = deepCloneValue(standalonePlotSettings);
            mergedStandalonePlotSettings = true;
            if (!entrySourceKeys.includes(LEGACY_STORAGE_KEY_PLOT_SETTINGS)) {
              entrySourceKeys.push(LEGACY_STORAGE_KEY_PLOT_SETTINGS);
            }
          }
        } else if (isolationKey === singleStoreSlot) {
          settings = { plotSettings: deepCloneValue(standalonePlotSettings) };
          mergedStandalonePlotSettings = true;
          usedSingleStoreFallback = true;
          if (!entrySourceKeys.includes(LEGACY_STORAGE_KEY_PLOT_SETTINGS)) {
            entrySourceKeys.push(LEGACY_STORAGE_KEY_PLOT_SETTINGS);
          }
        }
      }

      // Profile template key(s)
      const canonicalTemplateKey = getLegacyProfileTemplateKey(isolationKey);
      const templateCandidates = [
        canonicalTemplateKey,
        ...(discoveredTemplateKeysBySlot.get(isolationKey) ?? []).filter(k => k !== canonicalTemplateKey),
      ];

      for (const templateKey of templateCandidates) {
        if (!hasOwn(rawNamespace, templateKey)) continue;
        anyLegacyKeyFound = true;
        entrySourceKeys.push(templateKey);
        recordSourceKey(templateKey);

        const parsedTemplate = parseLegacyTemplateString(rawNamespace[templateKey]);
        if (!parsedTemplate.ok) {
          warnings.push(`Failed to parse "${templateKey}": ${parsedTemplate.error ?? 'unknown error'}.`);
          continue;
        }
        if (parsedTemplate.value !== null) {
          template = parsedTemplate.value;
          break;
        }
      }

      // Single-store slot fallback to pre-profile single-store template key
      if (isolationKey === singleStoreSlot && template === null && hasCustomTemplate) {
        entrySourceKeys.push(LEGACY_STORAGE_KEY_CUSTOM_TEMPLATE);
        recordSourceKey(LEGACY_STORAGE_KEY_CUSTOM_TEMPLATE);
        const parsedLegacyTpl = parseLegacyTemplateString(rawNamespace[LEGACY_STORAGE_KEY_CUSTOM_TEMPLATE]);
        if (!parsedLegacyTpl.ok) {
          warnings.push(`Failed to parse "${LEGACY_STORAGE_KEY_CUSTOM_TEMPLATE}": ${parsedLegacyTpl.error ?? 'unknown error'}.`);
        } else if (parsedLegacyTpl.value !== null) {
          template = parsedLegacyTpl.value;
          usedSingleStoreFallback = true;
        }
      }

      // One-time Agent state from hidden worldbook entries: synthesize a
      // default-slot settings shell only when no settings exist at all, so
      // the extracted state has somewhere read-only-migrated to land.
      const agentStateHasData = extractedAgentState !== null && (
        extractedAgentState.control !== null
        || extractedAgentState.snapshot !== null
        || extractedAgentState.finalGenerationGreenlights.length > 0
      );
      if (settings === null && isolationKey === singleStoreSlot && agentStateHasData) {
        settings = {};
        usedSingleStoreFallback = true;
        for (const key of agentSourceKeys) {
          if (!entrySourceKeys.includes(key)) entrySourceKeys.push(key);
        }
      }

      // Deterministic collision-free preset ids + legacy Agent state migration.
      if (settings !== null) {
        applyLegacyProfileRefreshes(settings);
        applyLegacyGlobalPresetFallbacks(settings);
        const assignment = assignLegacyPresetIds(settings);
        if (assignment.changedCount > 0) {
          remapLegacyPresetReferences(settings, assignment);
          warnings.push(
            `Assigned deterministic unique ids to ${assignment.changedCount} legacy API preset(s) in slot "${isolationKey || 'default'}" (non-ASCII names would otherwise collide).`,
          );
        }
        migrateLegacyAgentSections(settings);
        // Hidden-entry Agent state fills only sections with no migrated
        // Agent state yet (legacy entries themselves are never mutated).
        if (extractedAgentState !== null) {
          applyLegacyAgentWorldbookStateToSettings(settings, extractedAgentState);
        }
      }

      // Only emit profile entries that have data or were explicitly listed in globalMeta
      const isListed =
        isolationKey === '' ||
        isolationKey === globalMeta.activeIsolationCode ||
        globalMeta.isolationCodeList.includes(isolationKey) ||
        entrySourceKeys.length > 0;

      if (isListed && (settings !== null || template !== null || entrySourceKeys.length > 0)) {
        profiles[isolationKey] = {
          isolationKey,
          settings,
          template,
          usedSingleStoreFallback,
          mergedStandalonePlotSettings,
          sourceKeys: entrySourceKeys,
        };
      }
    }

    if (warnings.length > 0) {
      this.logger.warn(`[LegacySettingsMigrator] Completed with ${warnings.length} warning(s).`);
    }

    return {
      found: anyLegacyKeyFound,
      globalMeta,
      profiles,
      templatePresets,
      standalonePlotSettings,
      sourceKeysRead,
      warnings,
    };
  }
}
