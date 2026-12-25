/**
 * infra/migration/settings-migrator.ts — Strictly read-only migrator for
 * legacy `shujuku_v120_*` settings namespaces.
 *
 * Zero global state, zero mutation of input records (safe on deeply frozen data).
 */

import type { Logger } from '../../core/contracts';
import { NOOP_LOGGER } from '../../core/contracts';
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

  constructor(options: LegacySettingsMigratorOptions = {}) {
    this.logger = options.logger ?? NOOP_LOGGER;
  }

  migrateFromRawNamespace(rawNamespace: Readonly<Record<string, unknown>> | null): MigratedSettingsBundle {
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

    // 1. Global Meta
    const globalMetaResult = extractGlobalMeta(rawNamespace, sourceKeysRead, warnings);
    for (const key of sourceKeysRead) seenSourceKeys.add(key);
    let anyLegacyKeyFound = globalMetaResult.found;
    const globalMeta = globalMetaResult.meta;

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

      // Default slot fallback to pre-profile single-store settings key
      if (isolationKey === '' && settings === null && hasAllSettingsV2) {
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
        } else if (isolationKey === '') {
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

      // Default slot fallback to pre-profile single-store template key
      if (isolationKey === '' && template === null && hasCustomTemplate) {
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

      // Deterministic collision-free preset ids + legacy Agent state migration.
      if (settings !== null) {
        applyLegacyGlobalPresetFallbacks(settings);
        const assignment = assignLegacyPresetIds(settings);
        if (assignment.changedCount > 0) {
          remapLegacyPresetReferences(settings, assignment);
          warnings.push(
            `Assigned deterministic unique ids to ${assignment.changedCount} legacy API preset(s) in slot "${isolationKey || 'default'}" (non-ASCII names would otherwise collide).`,
          );
        }
        migrateLegacyAgentSections(settings);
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
