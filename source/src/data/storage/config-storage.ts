/**
 * Profile configuration storage: global metadata, per-profile settings and
 * templates, corrupt-data backups, and the one-time legacy single-store
 * migration. Persisted key names and JSON field names match legacy installs.
 */

import {
  ALL_SETTINGS_KEY,
  CUSTOM_TEMPLATE_KEY,
  GLOBAL_META_KEY,
  getConfigBackupKey,
  getProfileSettingsBackupKey,
  getProfileSettingsKey,
  getProfileTemplateKey,
} from '../../core/constants';
import type { CharacterSettings, UnbirthSettings } from '../../core/types/settings';
import type { GlobalMetaRecord } from '../../core/types/storage';
import { deepClone, deepMerge, isPlainObject, safeJsonParse } from '../../core/utils/json';
import { logError, logWarn } from '../../core/utils/logger';
import { getCurrentCharacterScopeKey, normalizeIsolationHistory, normalizeIsolationKey } from './isolation-repo';
import { getConfigStorage } from './tavern-storage';

export type StoredProfileSettings = Partial<UnbirthSettings>;
export type ProfileSettingsPayload = Record<string, unknown>;

export function buildDefaultGlobalMeta(): GlobalMetaRecord {
  return {
    version: 1,
    activeIsolationCode: '',
    isolationCodeList: [],
    migratedLegacySingleStore: false,
    summaryVectorIndexModeGlobal: false,
    plotEnabledGlobal: true,
    vectorMemoryConfigGlobal: null,
  };
}

function backupRawBeforeDegradation(key: string, label: string, rawValue?: string | null): void {
  try {
    const store = getConfigStorage();
    const raw = typeof rawValue === 'string' ? rawValue : store.getItem(key);
    if (typeof raw !== 'string' || !raw.trim()) return;
    const backupKey = getConfigBackupKey(key);
    if (store.getItem(backupKey) === raw) return;
    store.setItem(backupKey, raw);
    logWarn(`${label}无法解析，已把原始内容备份到旁路键后再降级默认值：${backupKey}`);
  } catch (error) {
    logWarn(`${label}原始串旁路备份失败（继续按默认值降级）:`, error);
  }
}

// ── Global metadata ─────────────────────────────────────────────────────────

export function loadGlobalMeta(): GlobalMetaRecord {
  const store = getConfigStorage();
  const raw = store.getItem(GLOBAL_META_KEY);
  if (!raw) return buildDefaultGlobalMeta();
  const parsed = safeJsonParse<unknown>(raw, null);
  if (!isPlainObject(parsed)) {
    backupRawBeforeDegradation(GLOBAL_META_KEY, '[GlobalMeta] 全局元数据', raw);
    return buildDefaultGlobalMeta();
  }
  const partial = parsed as Partial<GlobalMetaRecord>;
  return {
    ...buildDefaultGlobalMeta(),
    ...partial,
    activeIsolationCode: normalizeIsolationKey(partial.activeIsolationCode),
    isolationCodeList: normalizeIsolationHistory(partial.isolationCodeList),
  };
}

export function saveGlobalMeta(meta: GlobalMetaRecord): boolean {
  try {
    const normalized: GlobalMetaRecord = {
      ...meta,
      activeIsolationCode: normalizeIsolationKey(meta.activeIsolationCode),
      isolationCodeList: normalizeIsolationHistory(meta.isolationCodeList),
    };
    const payload = JSON.stringify(normalized);
    if (payload === undefined) return false;
    return getConfigStorage().setItem(GLOBAL_META_KEY, payload) !== false;
  } catch (error) {
    logWarn('[GlobalMeta] Failed to save:', error);
    return false;
  }
}

// ── Profile settings ────────────────────────────────────────────────────────

export function readProfileSettings(code: string): StoredProfileSettings | null {
  const store = getConfigStorage();
  const raw = store.getItem(getProfileSettingsKey(code));
  if (!raw) return null;
  const parsed = safeJsonParse<unknown>(raw, null);
  if (isPlainObject(parsed)) return parsed as StoredProfileSettings;
  backupProfileSettingsRawBeforeDegradation(code, 'json_parse_failed');
  return null;
}

export function backupProfileSettingsRawBeforeDegradation(code: string, reason: string): void {
  try {
    const store = getConfigStorage();
    const key = getProfileSettingsKey(code);
    const raw = store.getItem(key);
    if (typeof raw !== 'string' || !raw.trim()) return;
    const backupKey = getProfileSettingsBackupKey(code);
    if (store.getItem(backupKey) === raw) return;
    store.setItem(backupKey, raw);
    logWarn(
      `[Profile] 设置数据无法可信读取（${reason}），已把原始内容备份到旁路键后再降级默认配置：${backupKey}`,
    );
  } catch (error) {
    logWarn('[Profile] 设置原始串旁路备份失败（继续按默认配置降级）:', error);
  }
}

export function writeProfileSettings(
  code: string,
  settings: UnbirthSettings | StoredProfileSettings | Record<string, unknown>,
): boolean {
  try {
    const payload = JSON.stringify(settings);
    return payload !== undefined && getConfigStorage().setItem(getProfileSettingsKey(code), payload) !== false;
  } catch (error) {
    logWarn('[Profile] 保存设置失败:', error);
    return false;
  }
}

export function sanitizeSettingsForProfileSave(
  settings: UnbirthSettings | Record<string, unknown>,
): ProfileSettingsPayload {
  const cloned = JSON.parse(JSON.stringify(settings)) as Record<string, unknown>;
  delete cloned.dataIsolationHistory;
  delete cloned.dataIsolationEnabled;
  // Vector-memory config is global; its authoritative copy lives in globalMeta.
  delete cloned.vectorMemoryConfig;
  return cloned;
}

/**
 * Persists profile settings after stripping global-only fields and stamping
 * `dataIsolationCode` with the normalized profile code.
 */
export function persistSettingsToStorage(
  settings?: UnbirthSettings | Record<string, unknown> | null,
  isolationCode?: string | null,
): boolean {
  try {
    if (!settings) return false;
    const store = getConfigStorage();
    const rawCode = isolationCode !== undefined && isolationCode !== null
      ? isolationCode
      : (settings as Record<string, unknown>).dataIsolationCode;
    const code = normalizeIsolationKey(rawCode);
    const payloadObj = sanitizeSettingsForProfileSave(settings);
    payloadObj.dataIsolationCode = code;
    const payload = JSON.stringify(payloadObj);
    if (payload === undefined) return false;
    return store.setItem(getProfileSettingsKey(code), payload) !== false;
  } catch (error) {
    logError('Failed to persist settings to storage:', error);
    return false;
  }
}

// ── Profile templates ───────────────────────────────────────────────────────

export function readProfileTemplate(code: string): string | null {
  const raw = getConfigStorage().getItem(getProfileTemplateKey(code));
  return typeof raw === 'string' && raw.trim() ? raw : null;
}

export function backupProfileTemplateRawBeforeDegradation(code: string, reason: string): void {
  try {
    const store = getConfigStorage();
    const key = getProfileTemplateKey(code);
    const raw = store.getItem(key);
    if (typeof raw !== 'string' || !raw.trim()) return;
    const backupKey = getConfigBackupKey(key);
    if (store.getItem(backupKey) === raw) return;
    store.setItem(backupKey, raw);
    logWarn(
      `[Profile] 模板数据无法可信读取（${reason}），已把原始内容备份到旁路键后再降级默认模板：${backupKey}`,
    );
  } catch (error) {
    logWarn('[Profile] 模板原始串旁路备份失败（继续按默认模板降级）:', error);
  }
}

export function writeProfileTemplate(code: string, templateStr: string): boolean {
  try {
    return getConfigStorage().setItem(getProfileTemplateKey(code), String(templateStr || '')) !== false;
  } catch (error) {
    logWarn('[Profile] 保存模板失败:', error);
    return false;
  }
}

// ── Profile settings load + character-level overrides ───────────────────────

export interface LoadProfileSettingsOptions {
  /** Character card scope key for migrating a legacy top-level `worldbookConfig`. */
  characterScopeKey?: string;
}

/**
 * Moves the legacy top-level `worldbookConfig` into
 * `characterSettings[scopeKey]` and removes the legacy field.
 */
export function migrateLegacyCharacterSettings(
  settings: UnbirthSettings,
  characterScopeKey: string = getCurrentCharacterScopeKey(),
): boolean {
  const record = settings as unknown as Record<string, unknown>;
  if (!isPlainObject(record.worldbookConfig)) return false;
  const legacyWorldbookConfig = record.worldbookConfig;
  const characterSettings = isPlainObject(record.characterSettings)
    ? (record.characterSettings as Record<string, CharacterSettings>)
    : {};
  if (!isPlainObject(characterSettings[characterScopeKey])) {
    characterSettings[characterScopeKey] = {
      worldbookConfig: legacyWorldbookConfig as unknown as CharacterSettings['worldbookConfig'],
    };
  }
  record.characterSettings = characterSettings;
  delete record.worldbookConfig;
  return true;
}

function ensureCharacterSettingsMap(settings: UnbirthSettings): void {
  if (!isPlainObject(settings.characterSettings)) {
    settings.characterSettings = {};
  }
}

export function loadProfileSettings(
  code: string,
  defaults: UnbirthSettings,
  options: LoadProfileSettingsOptions = {},
): UnbirthSettings {
  const normalizedCode = normalizeIsolationKey(code);
  const stored = readProfileSettings(normalizedCode);
  const settings = stored
    ? (deepMerge(deepClone(defaults), stored) as UnbirthSettings)
    : deepClone(defaults);
  if (stored) {
    migrateLegacyCharacterSettings(
      settings,
      options.characterScopeKey ?? getCurrentCharacterScopeKey(),
    );
  }
  ensureCharacterSettingsMap(settings);
  // Profile identity is authoritative over whatever the payload carried.
  settings.dataIsolationCode = normalizedCode;
  settings.dataIsolationEnabled = normalizedCode !== '';
  return settings;
}

export function loadActiveProfileSettings(
  defaults: UnbirthSettings,
  options: LoadProfileSettingsOptions = {},
): UnbirthSettings {
  const meta = loadGlobalMeta();
  return loadProfileSettings(meta.activeIsolationCode, defaults, options);
}

export function getCharacterSettingsOverride(
  settings: UnbirthSettings,
  characterScopeKey: string,
): CharacterSettings | null {
  if (!isPlainObject(settings.characterSettings)) return null;
  const entry = settings.characterSettings[characterScopeKey];
  return isPlainObject(entry) ? (entry as CharacterSettings) : null;
}

export function setCharacterSettingsOverride(
  settings: UnbirthSettings,
  characterScopeKey: string,
  override: CharacterSettings,
): void {
  if (!isPlainObject(settings.characterSettings)) settings.characterSettings = {};
  settings.characterSettings[characterScopeKey] = override;
}

// ── One-time legacy single-store migration ──────────────────────────────────

export interface LegacySingleStoreMigrationResult {
  migrated: boolean;
  meta: GlobalMetaRecord;
}

/**
 * Migrates `shujuku_v120_allSettings_v2` / `shujuku_v120_customTemplate`
 * into the active profile and records the marker in global metadata.
 */
export function migrateLegacySingleStore(
  meta: GlobalMetaRecord = loadGlobalMeta(),
): LegacySingleStoreMigrationResult {
  if (meta.migratedLegacySingleStore) return { migrated: false, meta };
  const store = getConfigStorage();
  const legacySettingsRaw = store.getItem(ALL_SETTINGS_KEY);
  const legacyTemplateRaw = store.getItem(CUSTOM_TEMPLATE_KEY);
  const parsedSettings = legacySettingsRaw ? safeJsonParse<unknown>(legacySettingsRaw, null) : null;
  const legacySettings = isPlainObject(parsedSettings) ? parsedSettings : null;
  if (!legacySettings && !legacyTemplateRaw) return { migrated: false, meta };

  const targetCode = normalizeIsolationKey(legacySettings?.dataIsolationCode);
  const hasProfileSettings = readProfileSettings(targetCode) !== null;
  const hasProfileTemplate = readProfileTemplate(targetCode) !== null;
  const nextMeta: GlobalMetaRecord = {
    ...meta,
    isolationCodeList: normalizeIsolationHistory(meta.isolationCodeList),
  };
  const writeAccepted = (saved: boolean): boolean =>
    saved !== false && store.lastPersistenceStatus !== 'memory';

  try {
    if (!hasProfileSettings && legacySettings) {
      const toSave = sanitizeSettingsForProfileSave(legacySettings);
      toSave.dataIsolationCode = targetCode;
      if (!writeAccepted(writeProfileSettings(targetCode, toSave))) {
        throw new Error('迁移设置保存失败');
      }
    }
    if (
      !hasProfileTemplate
      && typeof legacyTemplateRaw === 'string'
      && legacyTemplateRaw.trim()
      && !writeAccepted(writeProfileTemplate(targetCode, legacyTemplateRaw))
    ) {
      throw new Error('迁移模板保存失败');
    }
    if (Array.isArray(legacySettings?.dataIsolationHistory)) {
      nextMeta.isolationCodeList = legacySettings.dataIsolationHistory as string[];
    }
    if (targetCode) {
      nextMeta.activeIsolationCode = targetCode;
      nextMeta.isolationCodeList = [targetCode, ...nextMeta.isolationCodeList];
    }
    nextMeta.isolationCodeList = normalizeIsolationHistory(nextMeta.isolationCodeList);
    nextMeta.migratedLegacySingleStore = true;
    if (!writeAccepted(saveGlobalMeta(nextMeta))) {
      throw new Error('迁移标记保存失败');
    }
    // Remove legacy keys only after the host confirms persistence.
    if (store.lastPersistenceStatus === 'saved') {
      const cleanupKeys: string[] = [];
      if (legacySettings) cleanupKeys.push(ALL_SETTINGS_KEY);
      if (legacyTemplateRaw) cleanupKeys.push(CUSTOM_TEMPLATE_KEY);
      for (const key of cleanupKeys) {
        try {
          store.removeItem(key);
        } catch (error) {
          logWarn('[Profile] 清理已迁移的旧配置失败:', error);
        }
      }
    }
    return { migrated: true, meta: nextMeta };
  } catch (error) {
    logWarn('[Profile] Legacy migration failed (will keep legacy keys):', error);
    return { migrated: false, meta };
  }
}
