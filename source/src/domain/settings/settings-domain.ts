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
  deleteApiPresetInProfile,
  isFeaturePresetRole,
  normalizeApiPreset,
  resolveEffectiveApiPreset,
  upsertApiPresetInProfile,
} from './api-preset-manager';
import {
  GLOBAL_META_VERSION,
  MAX_ISOLATION_CODE_HISTORY,
  PROFILE_SETTINGS_VERSION,
  SETTINGS_SNAPSHOT_VERSION,
  createDefaultAutoFillSettings,
  createDefaultGlobalMeta,
  createDefaultProfileSettings,
  createDefaultSettingsSnapshot,
  deepCloneValue,
  isPlainRecord,
  isReservedIsolationCode,
  normalizeIsolationCode,
  normalizeStoredTableLockBucket,
} from './defaults';
import { normalizeTemplatePreset, resolveActiveTemplateJson } from './template-preset-manager';

const SETTINGS_QUEUE_KEY = 'settings-write';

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
  if (Array.isArray(rawPresets)) {
    for (let i = 0; i < rawPresets.length; i += 1) {
      const item = rawPresets[i];
      if (!isPlainRecord(item)) continue;
      const preset = normalizeApiPreset(item, `preset_${i + 1}`);
      if (seenIds.has(preset.id)) {
        const existingIdx = apiPresets.findIndex(p => p.id === preset.id);
        if (existingIdx >= 0) {
          apiPresets[existingIdx] = preset;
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
  const autoFill = normalizeAutoFill(autoFillSource, base.autoFill);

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

  return {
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

  return {
    version: SETTINGS_SNAPSHOT_VERSION,
    globalMeta,
    activeIsolationCode: activeCode,
    profile: profiles[activeCode]!,
    profiles,
    customTemplates,
    templatePresets,
    apiPresetRevision: 0,
    migratedFromLegacy: true,
  };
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

        // Auto-heal legacy-migrated snapshots whose API presets, templatePresets, or
        // two-level specialIndexLocks were lost on an earlier build.
        if (loaded.migratedFromLegacy) {
          const legacyRaw = await this.storageBridge.readLegacySettingsRaw();
          if (legacyRaw !== null) {
            const migrated = this.legacyMigrator.migrateFromRawNamespace(legacyRaw);
            if (migrated.found) {
              const legacySnapshot = convertLegacyBundleToSnapshot(migrated, warnings);
              let healedAny = false;
              let healedApiPresets = false;
              const healedProfiles: Record<string, ProfileSettingsState> = { ...loaded.profiles };
              let nextTemplatePresets = loaded.templatePresets;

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
                healedProfiles[code] = updatedProfile;
              }

              if (
                Object.keys(loaded.templatePresets).length === 0 &&
                Object.keys(legacySnapshot.templatePresets).length > 0
              ) {
                nextTemplatePresets = deepCloneValue(legacySnapshot.templatePresets);
                healedAny = true;
              }

              if (healedAny) {
                const activeProfile =
                  healedProfiles[loaded.activeIsolationCode] ?? createDefaultProfileSettings();
                healedProfiles[loaded.activeIsolationCode] = activeProfile;
                loaded = {
                  ...loaded,
                  profile: activeProfile,
                  profiles: healedProfiles,
                  templatePresets: nextTemplatePresets,
                  apiPresetRevision: healedApiPresets
                    ? loaded.apiPresetRevision + 1
                    : loaded.apiPresetRevision,
                };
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
                this.logger.warn('[SettingsDomain] Auto-healed legacy-migrated settings from read-only legacy namespace.');
              }
            }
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

  listApiPresets(): readonly ApiPresetConfig[] {
    return this.snapshot.profile.apiPresets;
  }

  async upsertApiPreset(preset: ApiPresetConfig): Promise<SettingsWriteResult> {
    const normalized = normalizeApiPreset(preset);
    return this.withWrite(draft => {
      const code = normalizeIsolationCode(draft.globalMeta.activeIsolationCode);
      if (!draft.profiles[code]) {
        draft.profiles[code] = toMutableProfileDraft(createDefaultProfileSettings());
      }
      upsertApiPresetInProfile(draft.profiles[code]!, normalized);
    });
  }

  async deleteApiPreset(presetId: string): Promise<SettingsWriteResult> {
    return this.withWrite(draft => {
      const code = normalizeIsolationCode(draft.globalMeta.activeIsolationCode);
      const profile = draft.profiles[code];
      if (!profile) return;
      deleteApiPresetInProfile(profile, presetId);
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
