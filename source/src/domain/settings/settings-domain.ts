/**
 * domain/settings/settings-domain.ts — Stateful, dependency-injected Settings &
 * Presets domain service implementing `ISettingsDomain`.
 *
 * Guarantees:
 * - Zero global mutable state singletons.
 * - Serialized writes via `KeyedAsyncQueue` (prevents lost updates).
 * - Atomic rollback of in-memory snapshot when persistence fails.
 * - Strictly read-only first-boot migration from legacy settings namespace.
 */

import { KeyedAsyncQueue } from '../../core/concurrency';
import { NOOP_LOGGER, SYSTEM_CLOCK, type Clock, type Logger } from '../../core/contracts';
import type { SettingsStorageBridge } from '../../infra/host/storage-bridge';
import type { MigratedSettingsBundle } from '../../infra/migration/legacy-types';
import { LegacySettingsMigrator } from '../../infra/migration/settings-migrator';
import type {
  ApiPresetConfig,
  AutoFillSettings,
  FeaturePresetRole,
  GlobalMetaState,
  ISettingsDomain,
  MutableSettingsDraft,
  ProfileSettingsState,
  SettingsChangeListener,
  SettingsSnapshot,
  SettingsWriteResult,
  TableLockBucket,
  TemplatePresetRecord,
} from '../contracts';
import {
  FEATURE_PRESET_ROLES,
  buildLegacyApiConfigMirror,
  deleteApiPresetInProfile,
  findApiPresetByIdOrName,
  isFeaturePresetRole,
  makeUniqueApiPresetId,
  normalizeApiPreset,
  renameApiPresetInProfile,
  renameApiPresetReferenceInVectorConfig,
  resolveChatBoundApiPreset,
  resolveDefaultApiPreset,
  resolveEffectiveApiPreset,
  setDefaultApiPresetInProfile,
  upsertApiPresetInProfile,
} from './api-preset-manager';
import { DEFAULT_CONTENT_OPTIMIZATION_PROMPT_GROUP } from '../optimization/content-optimizer';
import {
  GLOBAL_META_VERSION,
  MAX_ISOLATION_CODE_HISTORY,
  PROFILE_SETTINGS_VERSION,
  SETTINGS_SNAPSHOT_VERSION,
  createDefaultAutoFillSettings,
  createDefaultCharCardPromptSegments,
  createDefaultGlobalMeta,
  createDefaultProfileSettings,
  createDefaultSettingsSnapshot,
  deepCloneValue,
  isPlainRecord,
  isReservedIsolationCode,
  normalizeIsolationCode,
  normalizeReasoningEffort,
  normalizeStoredTableLockBucket,
} from './defaults';
import { normalizeTemplatePreset, resolveActiveTemplateJson } from './template-preset-manager';

const SETTINGS_QUEUE_KEY = 'settings-write';

/**
 * One-shot legacy auto-heal marker, persisted in each profile's `sections`
 * under this key. Once stamped, startup never rescans the legacy namespace,
 * so user-deleted presets/templates/locks are never resurrected.
 */
export const LEGACY_AUTO_HEAL_MARKER_KEY = '__udbLegacyAutoHeal';
export const LEGACY_AUTO_HEAL_VERSION = 1;

function hasLegacyAutoHealDoneInSections(sections: Readonly<Record<string, unknown>>): boolean {
  const marker = sections[LEGACY_AUTO_HEAL_MARKER_KEY];
  if (!isPlainRecord(marker)) return false;
  const version = Number(marker['version']);
  return marker['done'] === true && Number.isFinite(version) && version >= LEGACY_AUTO_HEAL_VERSION;
}

function snapshotHasLegacyAutoHealDone(snapshot: SettingsSnapshot): boolean {
  return Object.values(snapshot.profiles).some(profile =>
    hasLegacyAutoHealDoneInSections(profile.sections),
  );
}

function stampLegacyAutoHealDone(snapshot: SettingsSnapshot): SettingsSnapshot {
  const profiles: Record<string, ProfileSettingsState> = {};
  for (const [code, profile] of Object.entries(snapshot.profiles)) {
    profiles[code] = hasLegacyAutoHealDoneInSections(profile.sections)
      ? profile
      : {
          ...profile,
          sections: {
            ...profile.sections,
            [LEGACY_AUTO_HEAL_MARKER_KEY]: { version: LEGACY_AUTO_HEAL_VERSION, done: true },
          },
        };
  }
  const activeProfile = profiles[snapshot.activeIsolationCode] ?? profiles['']!;
  return { ...snapshot, profile: activeProfile, profiles };
}

const KNOWN_LEGACY_PROFILE_KEYS: ReadonlySet<string> = new Set([
  'version',
  'apiPresets',
  'apiConfigPresets',
  'api_presets',
  'activeApiPresetId',
  'selectedApiPresetId',
  'currentApiPresetId',
  'featurePresetIds',
  'featureApiPresetIds',
  'rolePresetIds',
  'autoFill',
  'autoFillSettings',
  'autoUpdateSettings',
  'activeTemplatePresetName',
  'currentTemplatePresetName',
  'selectedTemplatePreset',
  'tableUpdateLocks',
  'specialIndexLocks',
  'sections',
]);

export interface SettingsDomainServiceOptions {
  readonly storageBridge: SettingsStorageBridge;
  readonly legacyMigrator?: LegacySettingsMigrator;
  readonly clock?: Clock;
  readonly logger?: Logger;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function toFiniteNonNegativeInt(value: unknown, fallback: number): number {
  const num =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : NaN;
  if (!Number.isFinite(num)) {
    return fallback;
  }
  return Math.max(0, Math.trunc(num));
}

function normalizeAutoFill(raw: unknown, fallback?: AutoFillSettings): AutoFillSettings {
  const base = fallback ?? createDefaultAutoFillSettings();
  if (!isPlainRecord(raw)) {
    return { ...base };
  }
  return {
    enabled:
      typeof raw['enabled'] === 'boolean'
        ? raw['enabled']
        : typeof raw['autoUpdateEnabled'] === 'boolean'
          ? raw['autoUpdateEnabled']
          : base.enabled,
    updateFrequency: toFiniteNonNegativeInt(
      raw['updateFrequency'] ?? raw['autoUpdateFrequency'],
      base.updateFrequency,
    ),
    floorThreshold: toFiniteNonNegativeInt(
      raw['floorThreshold'] ?? raw['autoUpdateThreshold'],
      base.floorThreshold,
    ),
    tokenThreshold: toFiniteNonNegativeInt(
      raw['tokenThreshold'] ?? raw['autoUpdateTokenThreshold'],
      base.tokenThreshold,
    ),
    minResponseLength: toFiniteNonNegativeInt(
      raw['minResponseLength'] ?? raw['tableFillMinResponseLength'],
      base.minResponseLength,
    ),
    skipFloors: toFiniteNonNegativeInt(
      raw['skipFloors'] ?? raw['skipUpdateFloors'],
      base.skipFloors,
    ),
    batchSize: Math.max(
      1,
      toFiniteNonNegativeInt(raw['batchSize'] ?? raw['updateBatchSize'], base.batchSize),
    ),
  };
}

/**
 * Baseline rollout gate (`d681465c` settings load): the V2 summary-index
 * writer defaults on — a legacy vector config that is missing the flag or
 * still carries `false` from before the rollout is normalized to `true`,
 * without touching any other vector parameter.
 */
function forceSummaryIndexV2WriteEnabled(cfg: Record<string, unknown>): void {
  if (cfg['summaryIndexV2WriteEnabled'] !== true) {
    cfg['summaryIndexV2WriteEnabled'] = true;
  }
}

/** Legacy jailbreak fill prompt still carrying the `Absolute zero` tail/system segment. */
function isLegacyAbsoluteZeroFillPrompt(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('Absolute zero');
  if (!Array.isArray(value)) return false;
  return value.some(segment =>
    isPlainRecord(segment) && String(segment['content'] ?? '').includes('Absolute zero'),
  );
}

function promptGroupSignature(group: readonly unknown[]): string {
  return JSON.stringify(group.map(item => {
    if (!isPlainRecord(item)) return ['', String(item ?? '')];
    return [String(item['role'] ?? '').toUpperCase(), String(item['content'] ?? '')];
  }));
}

/**
 * Baseline `upgradeContentOptimizationDefaultPrompt_ACU`: the old default
 * carried a trailing SYSTEM review-requirement segment that has since been
 * removed. Strip that tail only when the remaining prefix is still the
 * pristine current default (customized prompts are preserved verbatim); a
 * short prefix with a review tail is a simplified legacy default and is
 * stripped the same way.
 */
function stripLegacyReviewRequirementSegment(promptGroup: unknown[]): unknown[] | null {
  if (promptGroup.length < 2) return null;
  const tail = promptGroup[promptGroup.length - 1];
  if (!isPlainRecord(tail)) return null;
  if (String(tail['role'] ?? '').toUpperCase() !== 'SYSTEM') return null;
  const tailContent = String(tail['content'] ?? '');
  if (!tailContent.includes('审核要求')) return null;
  const prefix = promptGroup.slice(0, -1);
  const defaultGroup: readonly unknown[] = DEFAULT_CONTENT_OPTIMIZATION_PROMPT_GROUP;
  if (prefix.length <= 2 || promptGroupSignature(prefix) === promptGroupSignature(defaultGroup)) {
    return prefix.map(item => deepCloneValue(item));
  }
  return null;
}

function parseFiniteNonNegative(value: unknown): number | null {
  const num = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number(value)
      : NaN;
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : null;
}

function normalizeTableLockBucket(raw: unknown): TableLockBucket | null {
  return normalizeStoredTableLockBucket(raw);
}

function normalizeTableUpdateLocks(
  raw: unknown,
): Record<string, Record<string, TableLockBucket>> {
  if (!isPlainRecord(raw)) {
    return {};
  }
  const result: Record<string, Record<string, TableLockBucket>> = {};
  for (const [scopeKey, rawSheetMap] of Object.entries(raw)) {
    if (!isPlainRecord(rawSheetMap)) continue;
    const sheetMap: Record<string, TableLockBucket> = {};
    for (const [sheetKey, rawBucket] of Object.entries(rawSheetMap)) {
      const bucket = normalizeTableLockBucket(rawBucket);
      if (bucket) {
        sheetMap[sheetKey] = bucket;
      }
    }
    if (Object.keys(sheetMap).length > 0) {
      result[scopeKey] = sheetMap;
    }
  }
  return result;
}

function normalizeSpecialIndexLocks(
  raw: unknown,
): Record<string, boolean | Record<string, boolean>> {
  if (!isPlainRecord(raw)) {
    return {};
  }
  const result: Record<string, boolean | Record<string, boolean>> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'boolean') {
      result[key] = value;
    } else if (isPlainRecord(value)) {
      // Legacy d681465c two-level structure: Record<scopeKey, Record<sheetKey, boolean>>
      const inner: Record<string, boolean> = {};
      for (const [sheetKey, locked] of Object.entries(value)) {
        if (typeof locked === 'boolean') {
          inner[sheetKey] = locked;
        }
      }
      if (Object.keys(inner).length > 0) {
        result[key] = inner;
      }
    }
  }
  return result;
}

function resolvePresetIdByRef(
  apiPresets: readonly ApiPresetConfig[],
  ref: unknown,
): string | null {
  if (typeof ref !== 'string') return null;
  const trimmed = ref.trim();
  if (!trimmed) return null;
  const matched = apiPresets.find(preset => preset.id === trimmed || preset.name === trimmed);
  return matched ? matched.id : null;
}

function backfillLegacyFeaturePresetIds(
  raw: Readonly<Record<string, unknown>>,
  apiPresets: readonly ApiPresetConfig[],
  featurePresetIds: Partial<Record<FeaturePresetRole, string>>,
): void {
  if (apiPresets.length === 0) return;

  const assignIfAbsent = (role: FeaturePresetRole, ref: unknown): void => {
    if (featurePresetIds[role]) return;
    const resolvedId = resolvePresetIdByRef(apiPresets, ref);
    if (resolvedId) {
      featurePresetIds[role] = resolvedId;
    }
  };

  assignIfAbsent('table', raw['tableApiPreset']);
  assignIfAbsent('plot', raw['plotApiPreset']);

  const contentOpt = isPlainRecord(raw['contentOptimizationSettings'])
    ? raw['contentOptimizationSettings']
    : null;
  if (contentOpt) {
    assignIfAbsent('optimization', contentOpt['apiPreset']);
  }

  const plotSettings = isPlainRecord(raw['plotSettings']) ? raw['plotSettings'] : null;
  const agentControl =
    plotSettings && isPlainRecord(plotSettings['agentWorldbookControl'])
      ? plotSettings['agentWorldbookControl']
      : null;
  if (agentControl) {
    assignIfAbsent('agent', agentControl['agentApiPreset']);
    assignIfAbsent('agentSkill', agentControl['agentSkillApiPreset']);
  }

  const supportSettings = isPlainRecord(raw['supportAssistantSettings'])
    ? raw['supportAssistantSettings']
    : null;
  if (supportSettings) {
    assignIfAbsent(
      'supportAssistant',
      supportSettings['apiPresetName'] ?? supportSettings['apiPreset'],
    );
  }
}

function normalizeFeaturePresetIds(raw: unknown): Partial<Record<FeaturePresetRole, string>> {
  if (!isPlainRecord(raw)) {
    return {};
  }
  const result: Partial<Record<FeaturePresetRole, string>> = {};
  for (const [role, value] of Object.entries(raw)) {
    if (!isFeaturePresetRole(role)) continue;
    if (typeof value === 'string' && value.trim()) {
      result[role] = value.trim();
    }
  }
  return result;
}

function normalizeGlobalMeta(raw: unknown, warnings?: string[]): GlobalMetaState {
  const base = createDefaultGlobalMeta();
  if (!isPlainRecord(raw)) {
    return base;
  }

  let activeIsolationCode = normalizeIsolationCode(raw['activeIsolationCode']);
  if (isReservedIsolationCode(activeIsolationCode)) {
    warnings?.push(`Reserved activeIsolationCode "${activeIsolationCode}" reset to default slot.`);
    activeIsolationCode = '';
  }

  const seen = new Set<string>();
  const isolationCodeList: string[] = [];
  if (Array.isArray(raw['isolationCodeList'])) {
    for (const item of raw['isolationCodeList']) {
      const code = normalizeIsolationCode(item);
      if (!code || seen.has(code)) continue;
      if (isReservedIsolationCode(code)) {
        warnings?.push(`Skipped reserved isolation code "${code}" from isolationCodeList.`);
        continue;
      }
      seen.add(code);
      isolationCodeList.push(code);
    }
  }
  if (activeIsolationCode && !seen.has(activeIsolationCode)) {
    isolationCodeList.unshift(activeIsolationCode);
  }

  const rawVersion = Number(raw['version']);
  const version =
    Number.isFinite(rawVersion) && rawVersion >= 1 ? Math.trunc(rawVersion) : GLOBAL_META_VERSION;

  const vectorCfg = isPlainRecord(raw['vectorMemoryConfigGlobal'])
    ? deepCloneValue(raw['vectorMemoryConfigGlobal'])
    : null;
  if (vectorCfg) {
    forceSummaryIndexV2WriteEnabled(vectorCfg);
  }

  return {
    version,
    activeIsolationCode,
    isolationCodeList,
    summaryVectorIndexModeGlobal: Boolean(raw['summaryVectorIndexModeGlobal']),
    plotEnabledGlobal:
      raw['plotEnabledGlobal'] === undefined
        ? base.plotEnabledGlobal
        : Boolean(raw['plotEnabledGlobal']),
    vectorMemoryConfigGlobal: vectorCfg,
  };
}

function normalizeProfileState(raw: unknown, preserveUnknownAsSections: boolean): ProfileSettingsState {
  const base = createDefaultProfileSettings();
  if (!isPlainRecord(raw)) {
    return base;
  }

  const rawPresets = raw['apiPresets'] ?? raw['apiConfigPresets'] ?? raw['api_presets'];
  const apiPresets: ApiPresetConfig[] = [];
  const seenIds = new Set<string>();
  // Legacy global fallbacks (baseline: preset inherits global streaming/reasoning when unset).
  const legacyStreamingEnabled =
    typeof raw['streamingEnabled'] === 'boolean' ? raw['streamingEnabled'] : undefined;
  const legacyReasoningRaw = raw['reasoningEffort'];
  if (Array.isArray(rawPresets)) {
    for (let i = 0; i < rawPresets.length; i += 1) {
      const item = rawPresets[i];
      if (!isPlainRecord(item)) continue;
      let preset = normalizeApiPreset(item, `preset_${i + 1}`);
      const nestedCfg = isPlainRecord(item['apiConfig']) ? item['apiConfig'] : null;
      const presetHasField = (keys: readonly string[]): boolean =>
        keys.some(key => key in item || (nestedCfg !== null && key in nestedCfg));
      if (
        legacyStreamingEnabled !== undefined &&
        !presetHasField(['stream', 'streaming', 'streamingEnabled'])
      ) {
        preset = { ...preset, stream: legacyStreamingEnabled };
      }
      if (
        legacyReasoningRaw !== undefined &&
        !presetHasField(['reasoningEffort', 'reasoning_effort'])
      ) {
        preset = { ...preset, reasoningEffort: normalizeReasoningEffort(legacyReasoningRaw) };
      }
      if (seenIds.has(preset.id)) {
        const existingIdx = apiPresets.findIndex(p => p.id === preset.id);
        const existing = existingIdx >= 0 ? apiPresets[existingIdx] : undefined;
        if (existing && existing.name === preset.name) {
          // Same preset re-normalized (idempotent rewrite): update in place.
          apiPresets[existingIdx] = preset;
        } else {
          // Distinct presets must never silently overwrite each other.
          const uniquePreset = { ...preset, id: makeUniqueApiPresetId(apiPresets, preset.id) };
          seenIds.add(uniquePreset.id);
          apiPresets.push(uniquePreset);
        }
      } else {
        seenIds.add(preset.id);
        apiPresets.push(preset);
      }
    }
  }

  const rawActiveId =
    raw['activeApiPresetId'] ??
    raw['selectedApiPresetId'] ??
    raw['currentApiPresetId'] ??
    raw['defaultApiPresetName'];
  let activeApiPresetId = typeof rawActiveId === 'string' ? rawActiveId.trim() : '';
  if (activeApiPresetId && !seenIds.has(activeApiPresetId)) {
    const matchedByName = apiPresets.find(preset => preset.name === activeApiPresetId);
    if (matchedByName) {
      activeApiPresetId = matchedByName.id;
    }
  }

  const featurePresetIds = normalizeFeaturePresetIds(
    raw['featurePresetIds'] ?? raw['featureApiPresetIds'] ?? raw['rolePresetIds'],
  );
  backfillLegacyFeaturePresetIds(raw, apiPresets, featurePresetIds);

  let autoFillSource: unknown = raw['autoFill'] ?? raw['autoFillSettings'] ?? raw['autoUpdateSettings'];
  if (!isPlainRecord(autoFillSource) && preserveUnknownAsSections) {
    const hasLegacyFlatAutoFill =
      'autoUpdateEnabled' in raw ||
      'autoUpdateFrequency' in raw ||
      'autoUpdateThreshold' in raw ||
      'autoUpdateTokenThreshold' in raw ||
      'updateBatchSize' in raw ||
      'skipUpdateFloors' in raw ||
      'tableFillMinResponseLength' in raw ||
      'updateFrequency' in raw;
    if (hasLegacyFlatAutoFill) {
      autoFillSource = raw;
    }
  }
  let autoFill = normalizeAutoFill(autoFillSource, base.autoFill);

  const rawTemplateName =
    raw['activeTemplatePresetName'] ??
    raw['currentTemplatePresetName'] ??
    raw['selectedTemplatePreset'];
  const activeTemplatePresetName =
    typeof rawTemplateName === 'string' ? rawTemplateName.trim() : '';

  const tableUpdateLocks = normalizeTableUpdateLocks(raw['tableUpdateLocks']);
  const specialIndexLocks = normalizeSpecialIndexLocks(raw['specialIndexLocks']);

  const sections: Record<string, unknown> = isPlainRecord(raw['sections'])
    ? deepCloneValue(raw['sections'])
    : {};

  if (preserveUnknownAsSections) {
    for (const [key, value] of Object.entries(raw)) {
      if (!KNOWN_LEGACY_PROFILE_KEYS.has(key)) {
        sections[key] = deepCloneValue(value);
      }
    }
    if (Array.isArray(rawPresets) && rawPresets.length > 0) {
      sections['apiPresets'] = deepCloneValue(rawPresets);
    }
  }

  // Canonical section defaults / legacy de-shadowing (single-source-of-truth):
  if (sections['discardUnauthorizedTableEditsEnabled'] === undefined) {
    sections['discardUnauthorizedTableEditsEnabled'] = true;
  }
  const sectionMinResponseRaw = sections['tableFillMinResponseLength'];
  if (sectionMinResponseRaw !== undefined) {
    const autoFillExplicit =
      isPlainRecord(autoFillSource) &&
      ('minResponseLength' in autoFillSource || 'tableFillMinResponseLength' in autoFillSource);
    const parsedSectionMin = parseFiniteNonNegative(sectionMinResponseRaw);
    if (!autoFillExplicit && parsedSectionMin !== null) {
      autoFill = { ...autoFill, minResponseLength: parsedSectionMin };
    }
    delete sections['tableFillMinResponseLength'];
  }

  // Legacy one-time threshold carry-over (baseline settings-service load):
  // whichever of `tableFillMinResponseLength` / `autoUpdateTokenThreshold`
  // an old profile actually saved seeds the other when that one is unset,
  // instead of silently falling back to the fresh-profile default (500).
  {
    const sourceRecord = isPlainRecord(autoFillSource) ? autoFillSource : null;
    const explicitTokenThreshold =
      (sourceRecord !== null && ('tokenThreshold' in sourceRecord || 'autoUpdateTokenThreshold' in sourceRecord))
      || 'autoUpdateTokenThreshold' in sections
      || 'tokenThreshold' in sections;
    const explicitMinResponse =
      (sourceRecord !== null && ('minResponseLength' in sourceRecord || 'tableFillMinResponseLength' in sourceRecord))
      || sectionMinResponseRaw !== undefined;
    const legacyTableFill = parseFiniteNonNegative(
      sectionMinResponseRaw ?? sourceRecord?.['tableFillMinResponseLength'] ?? sourceRecord?.['minResponseLength'],
    );
    const legacyAutoToken = parseFiniteNonNegative(
      sections['autoUpdateTokenThreshold'] ?? sections['tokenThreshold']
      ?? sourceRecord?.['autoUpdateTokenThreshold'] ?? sourceRecord?.['tokenThreshold'],
    );
    if (!explicitTokenThreshold && legacyTableFill !== null) {
      autoFill = { ...autoFill, tokenThreshold: legacyTableFill };
    }
    if (!explicitMinResponse && legacyAutoToken !== null) {
      autoFill = { ...autoFill, minResponseLength: legacyAutoToken };
    }
  }

  // Baseline load normalization (`d681465c` settings-service): the prompt
  // template switch was removed from the UI and conditional templates are
  // always on; a legacy persisted `enabled: false` must not disable
  // `$` variables / `<if>` / `<random>` expansion after upgrade.
  if (!isPlainRecord(sections['promptTemplateSettings'])) {
    sections['promptTemplateSettings'] = {};
  }
  (sections['promptTemplateSettings'] as Record<string, unknown>)['enabled'] = true;

  // Legacy one-time default refreshes: an untouched jailbreak-era fill
  // prompt (`Absolute zero ...`) is replaced by the current Chinese SQL
  // default, and the old default content-optimization prompt loses its
  // trailing review-requirement segment. Customized prompts are preserved
  // (the review strip only fires on the pristine default prefix).
  if (isLegacyAbsoluteZeroFillPrompt(sections['charCardPrompt'])) {
    sections['charCardPrompt'] = createDefaultCharCardPromptSegments();
  }
  for (const sectionKey of ['contentOptimizationSettings', 'contentOptimization'] as const) {
    const contentOpt = sections[sectionKey];
    if (!isPlainRecord(contentOpt) || !Array.isArray(contentOpt['promptGroup'])) continue;
    const stripped = stripLegacyReviewRequirementSegment(contentOpt['promptGroup']);
    if (stripped !== null) {
      contentOpt['promptGroup'] = stripped;
    }
  }
  for (const sectionKey of ['vectorMemoryConfig', 'vectorMemoryConfigGlobal'] as const) {
    const vectorSection = sections[sectionKey];
    if (isPlainRecord(vectorSection)) {
      forceSummaryIndexV2WriteEnabled(vectorSection);
    }
  }
  const topRetainLayers = sections['retainRecentLayers'];
  const dataManagementRaw = sections['dataManagement'];
  const dataManagement = isPlainRecord(dataManagementRaw) ? dataManagementRaw : null;
  const dmRetainLayers = dataManagement?.['retainRecentLayers'];
  if (typeof topRetainLayers === 'number' && Number.isFinite(topRetainLayers)) {
    if (typeof dmRetainLayers !== 'number' || !Number.isFinite(dmRetainLayers)) {
      sections['dataManagement'] = { ...(dataManagement ?? {}), retainRecentLayers: topRetainLayers };
    }
  } else if (typeof dmRetainLayers === 'number' && Number.isFinite(dmRetainLayers)) {
    sections['retainRecentLayers'] = dmRetainLayers;
  }

  const rawVersion = Number(raw['version']);
  const version =
    Number.isFinite(rawVersion) && rawVersion >= 1
      ? Math.trunc(rawVersion)
      : PROFILE_SETTINGS_VERSION;

  return {
    version,
    apiPresets,
    activeApiPresetId,
    featurePresetIds,
    autoFill,
    activeTemplatePresetName,
    tableUpdateLocks,
    specialIndexLocks,
    sections,
  };
}

function normalizeTemplatePresetsMap(raw: unknown): Record<string, TemplatePresetRecord> {
  if (!isPlainRecord(raw)) {
    return {};
  }
  // Legacy d681465c shape: { version: 1, presets: { [name]: { templateStr, updatedAt } } }
  const source = isPlainRecord(raw['presets']) ? raw['presets'] : raw;
  const result: Record<string, TemplatePresetRecord> = {};
  for (const [key, value] of Object.entries(source)) {
    const normalized = normalizeTemplatePreset(value, key);
    if (normalized) {
      result[normalized.name] = normalized;
    }
  }
  return result;
}

function normalizeCustomTemplatesMap(raw: unknown): Record<string, string> {
  if (!isPlainRecord(raw)) {
    return {};
  }
  const result: Record<string, string> = {};
  for (const [rawCode, value] of Object.entries(raw)) {
    const code = normalizeIsolationCode(rawCode);
    if (isReservedIsolationCode(code)) continue;
    if (typeof value === 'string') {
      result[code] = value;
    }
  }
  return result;
}

function normalizeVnextSnapshot(raw: Record<string, unknown>, warnings?: string[]): SettingsSnapshot {
  const globalMeta = normalizeGlobalMeta(raw['globalMeta'], warnings);
  const requestedActiveCode = normalizeIsolationCode(raw['activeIsolationCode']);
  const activeIsolationCode =
    !isReservedIsolationCode(requestedActiveCode) && requestedActiveCode !== ''
      ? requestedActiveCode
      : globalMeta.activeIsolationCode;

  const normalizedGlobalMeta: GlobalMetaState = {
    ...globalMeta,
    activeIsolationCode,
  };

  const profiles: Record<string, ProfileSettingsState> = {};
  if (isPlainRecord(raw['profiles'])) {
    for (const [rawCode, rawProfile] of Object.entries(raw['profiles'])) {
      const code = normalizeIsolationCode(rawCode);
      if (isReservedIsolationCode(code)) {
        warnings?.push(`Skipped reserved profile slot "${code}".`);
        continue;
      }
      profiles[code] = normalizeProfileState(rawProfile, false);
    }
  } else if (isPlainRecord(raw['profile'])) {
    profiles[activeIsolationCode] = normalizeProfileState(raw['profile'], false);
  }

  if (!profiles['']) {
    profiles[''] = createDefaultProfileSettings();
  }
  if (!profiles[activeIsolationCode]) {
    profiles[activeIsolationCode] = createDefaultProfileSettings();
  }

  const customTemplates = normalizeCustomTemplatesMap(raw['customTemplates']);
  const templatePresets = normalizeTemplatePresetsMap(raw['templatePresets']);

  const rawVersion = Number(raw['version']);
  const version =
    Number.isFinite(rawVersion) && rawVersion >= 1
      ? Math.trunc(rawVersion)
      : SETTINGS_SNAPSHOT_VERSION;

  const rawRevision = Number(raw['apiPresetRevision']);
  const apiPresetRevision =
    Number.isFinite(rawRevision) && rawRevision >= 0 ? Math.trunc(rawRevision) : 0;

  const normalizedSnapshot: SettingsSnapshot = {
    version,
    globalMeta: normalizedGlobalMeta,
    activeIsolationCode,
    profile: profiles[activeIsolationCode]!,
    profiles,
    customTemplates,
    templatePresets,
    apiPresetRevision,
    migratedFromLegacy: Boolean(raw['migratedFromLegacy']),
  };

  const rawHealVersion = Number(raw['legacyAutoHealVersion']);
  if (
    raw['legacyAutoHealDone'] === true ||
    (Number.isFinite(rawHealVersion) && rawHealVersion >= LEGACY_AUTO_HEAL_VERSION)
  ) {
    return stampLegacyAutoHealDone(normalizedSnapshot);
  }
  return normalizedSnapshot;
}

function convertLegacyBundleToSnapshot(
  bundle: MigratedSettingsBundle,
  warnings: string[],
): SettingsSnapshot {
  const defaultProfileSettings = bundle.profiles['']?.settings;
  const fallbackVectorCfg =
    isPlainRecord(defaultProfileSettings) && isPlainRecord(defaultProfileSettings['vectorMemoryConfig'])
      ? defaultProfileSettings['vectorMemoryConfig']
      : null;

  const globalMeta = normalizeGlobalMeta(
    {
      version: bundle.globalMeta.version,
      activeIsolationCode: bundle.globalMeta.activeIsolationCode,
      isolationCodeList: bundle.globalMeta.isolationCodeList,
      summaryVectorIndexModeGlobal: bundle.globalMeta.summaryVectorIndexModeGlobal,
      plotEnabledGlobal: bundle.globalMeta.plotEnabledGlobal,
      vectorMemoryConfigGlobal: bundle.globalMeta.vectorMemoryConfigGlobal ?? fallbackVectorCfg,
    },
    warnings,
  );

  const profiles: Record<string, ProfileSettingsState> = {};
  const customTemplates: Record<string, string> = {};

  for (const [rawCode, entry] of Object.entries(bundle.profiles)) {
    const code = normalizeIsolationCode(rawCode);
    if (isReservedIsolationCode(code)) {
      warnings.push(`Skipped reserved legacy profile slot "${code}".`);
      continue;
    }

    profiles[code] = normalizeProfileState(entry.settings, true);
    if (typeof entry.template === 'string' && entry.template.trim().length > 0) {
      customTemplates[code] = entry.template;
    }
  }

  if (!profiles['']) {
    profiles[''] = createDefaultProfileSettings();
  }
  if (isPlainRecord(bundle.globalMeta.extra) && Object.keys(bundle.globalMeta.extra).length > 0) {
    profiles[''] = {
      ...profiles[''],
      sections: {
        ...profiles[''].sections,
        legacyGlobalMetaExtra: deepCloneValue(bundle.globalMeta.extra),
      },
    };
  }
  const activeCode = globalMeta.activeIsolationCode;
  if (!profiles[activeCode]) {
    profiles[activeCode] = createDefaultProfileSettings();
  }

  const templatePresets = normalizeTemplatePresetsMap(bundle.templatePresets);

  // First migration already reflects legacy state; mark heal as done so later
  // loads never resurrect entries the user deletes afterwards.
  return stampLegacyAutoHealDone({
    version: SETTINGS_SNAPSHOT_VERSION,
    globalMeta,
    activeIsolationCode: activeCode,
    profile: profiles[activeCode]!,
    profiles,
    customTemplates,
    templatePresets,
    apiPresetRevision: 0,
    migratedFromLegacy: true,
  });
}

function toMutableProfileDraft(profile: ProfileSettingsState): MutableSettingsDraft['profiles'][string] {
  return {
    version: profile.version,
    apiPresets: profile.apiPresets.map(preset => deepCloneValue(preset)),
    activeApiPresetId: profile.activeApiPresetId,
    featurePresetIds: { ...profile.featurePresetIds },
    autoFill: { ...profile.autoFill },
    activeTemplatePresetName: profile.activeTemplatePresetName,
    tableUpdateLocks: deepCloneValue(profile.tableUpdateLocks),
    specialIndexLocks: deepCloneValue(profile.specialIndexLocks),
    sections: deepCloneValue(profile.sections),
  };
}

function snapshotToDraft(snapshot: SettingsSnapshot): MutableSettingsDraft {
  const profiles: MutableSettingsDraft['profiles'] = {};
  for (const [code, profile] of Object.entries(snapshot.profiles)) {
    profiles[code] = toMutableProfileDraft(profile);
  }
  return {
    globalMeta: {
      version: snapshot.globalMeta.version,
      activeIsolationCode: snapshot.globalMeta.activeIsolationCode,
      isolationCodeList: [...snapshot.globalMeta.isolationCodeList],
      summaryVectorIndexModeGlobal: snapshot.globalMeta.summaryVectorIndexModeGlobal,
      plotEnabledGlobal: snapshot.globalMeta.plotEnabledGlobal,
      vectorMemoryConfigGlobal: snapshot.globalMeta.vectorMemoryConfigGlobal
        ? deepCloneValue(snapshot.globalMeta.vectorMemoryConfigGlobal)
        : null,
    },
    profiles,
    customTemplates: { ...snapshot.customTemplates },
    templatePresets: deepCloneValue(snapshot.templatePresets),
  };
}

function haveApiPresetsChanged(prev: SettingsSnapshot, next: SettingsSnapshot): boolean {
  const prevCodes = Object.keys(prev.profiles).sort();
  const nextCodes = Object.keys(next.profiles).sort();
  if (prevCodes.length !== nextCodes.length) {
    return true;
  }
  for (let i = 0; i < prevCodes.length; i += 1) {
    const code = prevCodes[i]!;
    if (code !== nextCodes[i]) {
      return true;
    }
    const prevProfile = prev.profiles[code]!;
    const nextProfile = next.profiles[code]!;
    const prevSig = JSON.stringify({
      apiPresets: prevProfile.apiPresets,
      activeApiPresetId: prevProfile.activeApiPresetId,
      featurePresetIds: prevProfile.featurePresetIds,
    });
    const nextSig = JSON.stringify({
      apiPresets: nextProfile.apiPresets,
      activeApiPresetId: nextProfile.activeApiPresetId,
      featurePresetIds: nextProfile.featurePresetIds,
    });
    if (prevSig !== nextSig) {
      return true;
    }
  }
  return false;
}

function profileNeedsApiPresetHeal(
  loadedProfile: ProfileSettingsState,
  legacyProfile: ProfileSettingsState,
): boolean {
  if (legacyProfile.apiPresets.length === 0) return false;
  if (!legacyProfile.apiPresets.some(preset => preset.endpoint.trim().length > 0)) {
    return false;
  }
  if (loadedProfile.apiPresets.length === 0) {
    return true;
  }
  return loadedProfile.apiPresets.some(preset => preset.endpoint.trim().length === 0);
}

function healMissingFeaturePresetIds(
  loadedProfile: ProfileSettingsState,
  legacyProfile: ProfileSettingsState,
  availablePresets: readonly ApiPresetConfig[],
): Partial<Record<FeaturePresetRole, string>> {
  const merged: Partial<Record<FeaturePresetRole, string>> = { ...loadedProfile.featurePresetIds };
  for (const role of FEATURE_PRESET_ROLES) {
    if (merged[role]) continue;
    const legacyRef = legacyProfile.featurePresetIds[role];
    if (!legacyRef) continue;
    const resolvedId = resolvePresetIdByRef(availablePresets, legacyRef);
    if (resolvedId) {
      merged[role] = resolvedId;
    }
  }
  return merged;
}

function healProfileApiPresetsFromLegacy(
  loadedProfile: ProfileSettingsState,
  legacyProfile: ProfileSettingsState,
): ProfileSettingsState {
  const healedPresets: ApiPresetConfig[] = [];
  const addedKeys = new Set<string>();

  for (const existing of loadedProfile.apiPresets) {
    const existingEndpoint = existing.endpoint.trim();
    const matchedLegacy = legacyProfile.apiPresets.find(
      lp => lp.id === existing.id || lp.name === existing.name,
    );
    if (!existingEndpoint && matchedLegacy && matchedLegacy.endpoint.trim().length > 0) {
      healedPresets.push(deepCloneValue(matchedLegacy));
      addedKeys.add(matchedLegacy.id);
      addedKeys.add(matchedLegacy.name);
    } else {
      healedPresets.push(existing);
      addedKeys.add(existing.id);
      addedKeys.add(existing.name);
    }
  }

  for (const legacyPreset of legacyProfile.apiPresets) {
    if (addedKeys.has(legacyPreset.id) || addedKeys.has(legacyPreset.name)) continue;
    if (legacyPreset.endpoint.trim().length > 0) {
      healedPresets.push(deepCloneValue(legacyPreset));
      addedKeys.add(legacyPreset.id);
      addedKeys.add(legacyPreset.name);
    }
  }

  const nextActiveId = loadedProfile.activeApiPresetId.trim()
    ? loadedProfile.activeApiPresetId
    : legacyProfile.activeApiPresetId;

  const nextSections: Record<string, unknown> = deepCloneValue(loadedProfile.sections);
  if (Array.isArray(legacyProfile.sections['apiPresets']) && legacyProfile.sections['apiPresets'].length > 0) {
    nextSections['apiPresets'] = deepCloneValue(legacyProfile.sections['apiPresets']);
  }
  if (
    (typeof nextSections['defaultApiPresetName'] !== 'string' || !nextSections['defaultApiPresetName'].trim()) &&
    typeof legacyProfile.sections['defaultApiPresetName'] === 'string' &&
    legacyProfile.sections['defaultApiPresetName'].trim()
  ) {
    nextSections['defaultApiPresetName'] = legacyProfile.sections['defaultApiPresetName'];
  }
  if (!isPlainRecord(nextSections['apiPresetBindingsByChat']) && isPlainRecord(legacyProfile.sections['apiPresetBindingsByChat'])) {
    nextSections['apiPresetBindingsByChat'] = deepCloneValue(legacyProfile.sections['apiPresetBindingsByChat']);
  }
  if (
    (!isPlainRecord(nextSections['apiConfig']) ||
      typeof nextSections['apiConfig']['url'] !== 'string' ||
      !nextSections['apiConfig']['url'].trim()) &&
    isPlainRecord(legacyProfile.sections['apiConfig'])
  ) {
    nextSections['apiConfig'] = deepCloneValue(legacyProfile.sections['apiConfig']);
  }

  return {
    ...loadedProfile,
    apiPresets: healedPresets,
    activeApiPresetId: nextActiveId,
    featurePresetIds: healMissingFeaturePresetIds(loadedProfile, legacyProfile, healedPresets),
    sections: nextSections,
  };
}

/**
 * Dependency-injected Settings & Presets domain service.
 */
export class SettingsDomainService implements ISettingsDomain {
  private readonly storageBridge: SettingsStorageBridge;
  private readonly legacyMigrator: LegacySettingsMigrator;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly writeQueue = new KeyedAsyncQueue();
  private readonly listeners = new Set<SettingsChangeListener>();

  private snapshot: SettingsSnapshot = createDefaultSettingsSnapshot();
  private disposed = false;

  constructor(options: SettingsDomainServiceOptions) {
    this.storageBridge = options.storageBridge;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.legacyMigrator = options.legacyMigrator ?? new LegacySettingsMigrator({ logger: this.logger });
  }

  async load(): Promise<SettingsSnapshot> {
    return this.writeQueue.enqueue(SETTINGS_QUEUE_KEY, async () => {
      if (this.disposed) {
        return this.snapshot;
      }

      const warnings: string[] = [];

      // 1. Try existing vnext settings
      const existingRaw = await this.storageBridge.readVnextSettings<unknown>();
      if (isPlainRecord(existingRaw)) {
        let loaded = normalizeVnextSnapshot(existingRaw, warnings);

        // One-shot auto-heal for legacy-migrated snapshots damaged by earlier
        // builds. Guarded by a persisted marker: once stamped, startup never
        // rescans legacy, so user-deleted entries are never resurrected.
        if (loaded.migratedFromLegacy && !snapshotHasLegacyAutoHealDone(loaded)) {
          let healedAny = false;
          let healedApiPresets = false;
          const healedProfiles: Record<string, ProfileSettingsState> = { ...loaded.profiles };
          let nextTemplatePresets = loaded.templatePresets;

          const legacyRaw = await this.storageBridge.readLegacySettingsRaw();
          if (legacyRaw !== null) {
            const migrated = this.legacyMigrator.migrateFromRawNamespace(legacyRaw);
            if (migrated.found) {
              const legacySnapshot = convertLegacyBundleToSnapshot(migrated, warnings);

              if (
                Object.keys(loaded.templatePresets).length === 0 &&
                Object.keys(legacySnapshot.templatePresets).length > 0
              ) {
                nextTemplatePresets = deepCloneValue(legacySnapshot.templatePresets);
                healedAny = true;
              }

              for (const [code, legacyProfile] of Object.entries(legacySnapshot.profiles)) {
                const currentProfile = healedProfiles[code];
                if (!currentProfile) {
                  if (legacyProfile.apiPresets.some(preset => preset.endpoint.trim().length > 0)) {
                    healedProfiles[code] = deepCloneValue(legacyProfile);
                    healedAny = true;
                    healedApiPresets = true;
                  }
                  continue;
                }
                let updatedProfile = currentProfile;
                if (profileNeedsApiPresetHeal(updatedProfile, legacyProfile)) {
                  updatedProfile = healProfileApiPresetsFromLegacy(updatedProfile, legacyProfile);
                  healedAny = true;
                  healedApiPresets = true;
                } else {
                  const mergedFeatureIds = healMissingFeaturePresetIds(
                    updatedProfile,
                    legacyProfile,
                    updatedProfile.apiPresets,
                  );
                  if (JSON.stringify(mergedFeatureIds) !== JSON.stringify(updatedProfile.featurePresetIds)) {
                    updatedProfile = { ...updatedProfile, featurePresetIds: mergedFeatureIds };
                    healedAny = true;
                    healedApiPresets = true;
                  }
                }
                if (
                  Object.keys(updatedProfile.specialIndexLocks).length === 0 &&
                  Object.keys(legacyProfile.specialIndexLocks).length > 0
                ) {
                  updatedProfile = {
                    ...updatedProfile,
                    specialIndexLocks: deepCloneValue(legacyProfile.specialIndexLocks),
                  };
                  healedAny = true;
                }
                const legacyActiveTemplateName = legacyProfile.activeTemplatePresetName.trim();
                if (!updatedProfile.activeTemplatePresetName.trim() && legacyActiveTemplateName) {
                  const legacyTemplate = legacySnapshot.templatePresets[legacyActiveTemplateName];
                  if (legacyTemplate || nextTemplatePresets[legacyActiveTemplateName]) {
                    if (!nextTemplatePresets[legacyActiveTemplateName] && legacyTemplate) {
                      nextTemplatePresets = {
                        ...nextTemplatePresets,
                        [legacyActiveTemplateName]: deepCloneValue(legacyTemplate),
                      };
                    }
                    updatedProfile = {
                      ...updatedProfile,
                      activeTemplatePresetName: legacyActiveTemplateName,
                    };
                    healedAny = true;
                  }
                }
                healedProfiles[code] = updatedProfile;
              }
            }
          }

          const activeProfile =
            healedProfiles[loaded.activeIsolationCode] ?? createDefaultProfileSettings();
          healedProfiles[loaded.activeIsolationCode] = activeProfile;
          loaded = stampLegacyAutoHealDone({
            ...loaded,
            profile: activeProfile,
            profiles: healedProfiles,
            templatePresets: nextTemplatePresets,
            apiPresetRevision: healedApiPresets
              ? loaded.apiPresetRevision + 1
              : loaded.apiPresetRevision,
          });
          try {
            const persisted = await this.storageBridge.writeVnextSettings(loaded);
            if (!persisted) {
              this.logger.warn('[SettingsDomain] Failed to persist auto-healed vnext settings.');
            }
          } catch (error: unknown) {
            this.logger.warn(
              '[SettingsDomain] Error persisting auto-healed vnext settings:',
              errorMessage(error),
            );
          }
          if (healedAny) {
            this.logger.warn('[SettingsDomain] Auto-healed legacy-migrated settings from read-only legacy namespace.');
          }
        }

        if (warnings.length > 0) {
          this.logger.warn('[SettingsDomain] Normalized vnext settings with warnings:', warnings);
        }
        this.snapshot = loaded;
        this.notifyListeners(loaded);
        return loaded;
      }

      // 2. Fallback: read-only migration from legacy settings namespace
      const legacyRaw = await this.storageBridge.readLegacySettingsRaw();
      if (legacyRaw !== null) {
        const migrated = this.legacyMigrator.migrateFromRawNamespace(legacyRaw);
        warnings.push(...migrated.warnings);
        if (migrated.found) {
          const nextSnapshot = convertLegacyBundleToSnapshot(migrated, warnings);
          if (warnings.length > 0) {
            this.logger.warn('[SettingsDomain] Migrated legacy settings with warnings:', warnings);
          }

          try {
            const persisted = await this.storageBridge.writeVnextSettings(nextSnapshot);
            if (!persisted) {
              this.logger.warn('[SettingsDomain] Failed to persist migrated vnext settings.');
            }
          } catch (error: unknown) {
            this.logger.warn(
              '[SettingsDomain] Error persisting migrated vnext settings:',
              errorMessage(error),
            );
          }

          this.snapshot = nextSnapshot;
          this.notifyListeners(nextSnapshot);
          return nextSnapshot;
        }
      }

      // 3. Fresh defaults
      const fresh = createDefaultSettingsSnapshot();
      this.snapshot = fresh;
      return fresh;
    });
  }

  getSnapshot(): SettingsSnapshot {
    return this.snapshot;
  }

  getActiveProfile(): ProfileSettingsState {
    return this.snapshot.profile;
  }

  getActiveIsolationCode(): string {
    return this.snapshot.activeIsolationCode;
  }

  async withWrite(mutator: (draft: MutableSettingsDraft) => void): Promise<SettingsWriteResult> {
    if (this.disposed) {
      return {
        ok: false,
        persisted: false,
        snapshot: this.snapshot,
        error: 'SettingsDomainService has been disposed.',
      };
    }

    return this.writeQueue.enqueue(SETTINGS_QUEUE_KEY, async () => {
      const previousSnapshot = this.snapshot;
      if (this.disposed) {
        return {
          ok: false,
          persisted: false,
          snapshot: previousSnapshot,
          error: 'SettingsDomainService has been disposed.',
        };
      }

      const draft = snapshotToDraft(previousSnapshot);
      try {
        mutator(draft);
      } catch (error: unknown) {
        return {
          ok: false,
          persisted: false,
          snapshot: previousSnapshot,
          error: errorMessage(error),
        };
      }

      const normalizedActiveCode = normalizeIsolationCode(draft.globalMeta.activeIsolationCode);
      if (isReservedIsolationCode(normalizedActiveCode)) {
        return {
          ok: false,
          persisted: false,
          snapshot: previousSnapshot,
          error: `Reserved isolation code "${normalizedActiveCode}" is not allowed.`,
        };
      }

      const warnings: string[] = [];
      const nextGlobalMeta = normalizeGlobalMeta(
        {
          ...draft.globalMeta,
          activeIsolationCode: normalizedActiveCode,
        },
        warnings,
      );

      const nextProfiles: Record<string, ProfileSettingsState> = {};
      for (const [rawCode, rawProfile] of Object.entries(draft.profiles)) {
        const code = normalizeIsolationCode(rawCode);
        if (isReservedIsolationCode(code)) {
          warnings.push(`Skipped reserved profile slot "${code}" during write.`);
          continue;
        }
        nextProfiles[code] = normalizeProfileState(rawProfile, false);
      }
      if (!nextProfiles['']) {
        nextProfiles[''] = createDefaultProfileSettings();
      }
      if (!nextProfiles[nextGlobalMeta.activeIsolationCode]) {
        nextProfiles[nextGlobalMeta.activeIsolationCode] = createDefaultProfileSettings();
      }

      const nextCustomTemplates = normalizeCustomTemplatesMap(draft.customTemplates);
      const nextTemplatePresets = normalizeTemplatePresetsMap(draft.templatePresets);

      const provisional: SettingsSnapshot = {
        version: SETTINGS_SNAPSHOT_VERSION,
        globalMeta: nextGlobalMeta,
        activeIsolationCode: nextGlobalMeta.activeIsolationCode,
        profile: nextProfiles[nextGlobalMeta.activeIsolationCode]!,
        profiles: nextProfiles,
        customTemplates: nextCustomTemplates,
        templatePresets: nextTemplatePresets,
        apiPresetRevision: previousSnapshot.apiPresetRevision,
        migratedFromLegacy: previousSnapshot.migratedFromLegacy,
      };

      const apiPresetRevision = haveApiPresetsChanged(previousSnapshot, provisional)
        ? previousSnapshot.apiPresetRevision + 1
        : previousSnapshot.apiPresetRevision;

      const nextSnapshot: SettingsSnapshot =
        apiPresetRevision === provisional.apiPresetRevision
          ? provisional
          : { ...provisional, apiPresetRevision };

      let persisted = false;
      try {
        persisted = await this.storageBridge.writeVnextSettings(nextSnapshot);
      } catch (error: unknown) {
        this.snapshot = previousSnapshot;
        return {
          ok: false,
          persisted: false,
          snapshot: previousSnapshot,
          error: errorMessage(error),
        };
      }

      if (!persisted) {
        this.snapshot = previousSnapshot;
        return {
          ok: false,
          persisted: false,
          snapshot: previousSnapshot,
          error: 'Failed to persist vnext settings.',
        };
      }

      if (warnings.length > 0) {
        this.logger.warn('[SettingsDomain] Write completed with warnings:', warnings);
      }

      this.snapshot = nextSnapshot;
      this.notifyListeners(nextSnapshot);
      return {
        ok: true,
        persisted: true,
        snapshot: nextSnapshot,
      };
    });
  }

  resolveApiPreset(role?: FeaturePresetRole, explicitPresetId?: string): ApiPresetConfig | null {
    return resolveEffectiveApiPreset(this.snapshot.profile, role, explicitPresetId);
  }

  /**
   * Resolves the effective preset for a specific chat, projecting the
   * chat-bound preset (`sections.apiPresetBindingsByChat`) into runtime
   * resolution after explicit/feature bindings. Matches by id or name.
   */
  resolveApiPresetForChat(
    chatKey: string,
    role?: FeaturePresetRole,
    explicitPresetId?: string,
  ): ApiPresetConfig | null {
    return resolveEffectiveApiPreset(this.snapshot.profile, role, explicitPresetId, { chatKey });
  }

  /** Returns the preset bound to `chatKey`, or `null` when unbound/unknown. */
  resolveChatBoundApiPreset(chatKey: string): ApiPresetConfig | null {
    return resolveChatBoundApiPreset(this.snapshot.profile, chatKey);
  }

  /** Returns the star/default preset (`sections.defaultApiPresetName`), if any. */
  resolveDefaultApiPreset(): ApiPresetConfig | null {
    return resolveDefaultApiPreset(this.snapshot.profile);
  }

  listApiPresets(): readonly ApiPresetConfig[] {
    return this.snapshot.profile.apiPresets;
  }

  /**
   * Projects the chat-bound preset (falling back to the star/default preset)
   * onto `activeApiPresetId` + the legacy `sections.apiConfig` mirror, so
   * runtime resolution and legacy readers agree after a chat switch.
   * No-op (no write) when nothing is bound or already projected.
   */
  async projectChatBoundApiPreset(chatKey: string): Promise<SettingsWriteResult> {
    const profile = this.snapshot.profile;
    const target =
      resolveChatBoundApiPreset(profile, chatKey) ?? resolveDefaultApiPreset(profile);
    if (!target) {
      return { ok: true, persisted: false, snapshot: this.snapshot };
    }
    const mirror = buildLegacyApiConfigMirror(target);
    const currentMirror = profile.sections['apiConfig'];
    const mirrorMatches =
      isPlainRecord(currentMirror) &&
      currentMirror['url'] === mirror['url'] &&
      currentMirror['model'] === mirror['model'];
    if (profile.activeApiPresetId === target.id && mirrorMatches) {
      return { ok: true, persisted: false, snapshot: this.snapshot };
    }
    return this.withWrite(draft => {
      const code = normalizeIsolationCode(draft.globalMeta.activeIsolationCode);
      const draftProfile = draft.profiles[code];
      if (!draftProfile) return;
      draftProfile.activeApiPresetId = target.id;
      draftProfile.sections['apiConfig'] = mirror;
    });
  }

  /**
   * Binds a preset to a chat (`sections.apiPresetBindingsByChat[chatKey]`)
   * and projects it as the active preset. Matched by id or name.
   */
  async setActiveApiPresetForChat(
    chatKey: string,
    presetRef: string,
  ): Promise<SettingsWriteResult> {
    const key = typeof chatKey === 'string' ? chatKey.trim() : '';
    const target = findApiPresetByIdOrName(this.snapshot.profile.apiPresets, presetRef);
    if (!key) {
      return {
        ok: false,
        persisted: false,
        snapshot: this.snapshot,
        error: 'Chat key is required to bind an API preset.',
      };
    }
    if (!target) {
      return {
        ok: false,
        persisted: false,
        snapshot: this.snapshot,
        error: `API preset "${presetRef}" was not found.`,
      };
    }
    const now = this.clock.now();
    return this.withWrite(draft => {
      const code = normalizeIsolationCode(draft.globalMeta.activeIsolationCode);
      const draftProfile = draft.profiles[code];
      if (!draftProfile) return;
      const existingBindings = isPlainRecord(draftProfile.sections['apiPresetBindingsByChat'])
        ? (draftProfile.sections['apiPresetBindingsByChat'] as Record<string, unknown>)
        : {};
      draftProfile.sections['apiPresetBindingsByChat'] = {
        ...existingBindings,
        [key]: { presetName: target.name, presetId: target.id, updatedAt: now },
      };
      draftProfile.activeApiPresetId = target.id;
      draftProfile.sections['apiConfig'] = buildLegacyApiConfigMirror(target);
    });
  }

  /**
   * Sets the star/default preset (`sections.defaultApiPresetName`) without
   * touching `activeApiPresetId` or the current chat's projection.
   */
  async setDefaultApiPreset(presetRef: string): Promise<SettingsWriteResult> {
    if (!findApiPresetByIdOrName(this.snapshot.profile.apiPresets, presetRef)) {
      return {
        ok: false,
        persisted: false,
        snapshot: this.snapshot,
        error: `API preset "${presetRef}" was not found.`,
      };
    }
    return this.withWrite(draft => {
      const code = normalizeIsolationCode(draft.globalMeta.activeIsolationCode);
      const profile = draft.profiles[code];
      if (!profile) return;
      setDefaultApiPresetInProfile(profile, presetRef);
    });
  }

  /** Alias for {@link setDefaultApiPreset}. */
  async setDefaultPreset(presetRef: string): Promise<SettingsWriteResult> {
    return this.setDefaultApiPreset(presetRef);
  }

  /**
   * Renames a preset (by id or name) and cascade-updates `featurePresetIds`,
   * section slots, chat bindings, overrides, the legacy mirror, and the
   * vector-memory `keywordApiPreset` reference.
   */
  async renameApiPreset(presetRef: string, newName: string): Promise<SettingsWriteResult> {
    const target = findApiPresetByIdOrName(this.snapshot.profile.apiPresets, presetRef);
    if (!target) {
      return {
        ok: false,
        persisted: false,
        snapshot: this.snapshot,
        error: `API preset "${presetRef}" was not found.`,
      };
    }
    const trimmedNewName = typeof newName === 'string' ? newName.trim() : '';
    if (!trimmedNewName) {
      return {
        ok: false,
        persisted: false,
        snapshot: this.snapshot,
        error: 'New API preset name cannot be empty.',
      };
    }
    if (trimmedNewName === target.name) {
      return { ok: true, persisted: false, snapshot: this.snapshot };
    }
    const now = this.clock.now();
    return this.withWrite(draft => {
      const code = normalizeIsolationCode(draft.globalMeta.activeIsolationCode);
      const profile = draft.profiles[code];
      if (!profile) return;
      renameApiPresetInProfile(profile, presetRef, trimmedNewName, {
        now,
        vectorMemoryConfig: draft.globalMeta.vectorMemoryConfigGlobal,
      });
    });
  }

  async upsertApiPreset(preset: ApiPresetConfig): Promise<SettingsWriteResult> {
    const normalized = normalizeApiPreset(preset);
    return this.withWrite(draft => {
      const code = normalizeIsolationCode(draft.globalMeta.activeIsolationCode);
      if (!draft.profiles[code]) {
        draft.profiles[code] = toMutableProfileDraft(createDefaultProfileSettings());
      }
      const profile = draft.profiles[code]!;
      const existing =
        profile.apiPresets.find(item => item.id === normalized.id) ??
        profile.apiPresets.find(item => item.name === normalized.name);
      const result = upsertApiPresetInProfile(profile, normalized);
      if (existing && result.updated && existing.name !== result.preset.name) {
        renameApiPresetReferenceInVectorConfig(
          draft.globalMeta.vectorMemoryConfigGlobal,
          { id: existing.id, name: existing.name },
          { id: result.preset.id, name: result.preset.name },
        );
      }
    });
  }

  /**
   * Deletes a preset (by id or name). `activeApiPresetId` is only re-projected
   * when the deleted preset was active; otherwise it is preserved. Stale
   * feature/section/binding/vector references are cleared.
   */
  async deleteApiPreset(presetId: string): Promise<SettingsWriteResult> {
    return this.withWrite(draft => {
      const code = normalizeIsolationCode(draft.globalMeta.activeIsolationCode);
      const profile = draft.profiles[code];
      if (!profile) return;
      deleteApiPresetInProfile(profile, presetId, {
        vectorMemoryConfig: draft.globalMeta.vectorMemoryConfigGlobal,
      });
    });
  }

  async switchIsolationCode(code: string): Promise<SettingsWriteResult> {
    const normalized = normalizeIsolationCode(code);
    if (isReservedIsolationCode(normalized)) {
      return {
        ok: false,
        persisted: false,
        snapshot: this.snapshot,
        error: `Reserved isolation code "${normalized}" is not allowed.`,
      };
    }

    return this.withWrite(draft => {
      draft.globalMeta.activeIsolationCode = normalized;

      const filteredHistory = draft.globalMeta.isolationCodeList.filter(
        item => item !== '' && item !== normalized && !isReservedIsolationCode(item),
      );
      if (normalized !== '') {
        draft.globalMeta.isolationCodeList = [normalized, ...filteredHistory].slice(
          0,
          MAX_ISOLATION_CODE_HISTORY,
        );
      } else {
        draft.globalMeta.isolationCodeList = filteredHistory.slice(0, MAX_ISOLATION_CODE_HISTORY);
      }

      if (!draft.profiles[normalized]) {
        draft.profiles[normalized] = toMutableProfileDraft(createDefaultProfileSettings());
      }
    });
  }

  listTemplatePresets(): readonly TemplatePresetRecord[] {
    return Object.values(this.snapshot.templatePresets);
  }

  async upsertTemplatePreset(preset: TemplatePresetRecord): Promise<SettingsWriteResult> {
    const normalized = normalizeTemplatePreset(preset, preset.name);
    if (!normalized) {
      return {
        ok: false,
        persisted: false,
        snapshot: this.snapshot,
        error: 'Invalid template preset: name and non-empty templateJson are required.',
      };
    }
    const stamped: TemplatePresetRecord = {
      ...normalized,
      updatedAt: normalized.updatedAt > 0 ? normalized.updatedAt : this.clock.now(),
    };
    return this.withWrite(draft => {
      draft.templatePresets[stamped.name] = stamped;
    });
  }

  async deleteTemplatePreset(name: string): Promise<SettingsWriteResult> {
    const trimmed = name.trim();
    return this.withWrite(draft => {
      if (!trimmed) return;
      delete draft.templatePresets[trimmed];
      for (const profile of Object.values(draft.profiles)) {
        if (profile.activeTemplatePresetName === trimmed) {
          profile.activeTemplatePresetName = '';
        }
      }
    });
  }

  getActiveTemplateJson(chatScopedTemplateJson?: string | null): string {
    return resolveActiveTemplateJson(this.snapshot, chatScopedTemplateJson);
  }

  subscribe(listener: SettingsChangeListener): () => void {
    if (this.disposed) {
      return () => {};
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
  }

  private notifyListeners(snapshot: SettingsSnapshot): void {
    if (this.disposed || this.listeners.size === 0) {
      return;
    }
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(snapshot);
      } catch (error: unknown) {
        this.logger.warn('[SettingsDomain] Subscriber threw an error:', errorMessage(error));
      }
    }
  }
}
