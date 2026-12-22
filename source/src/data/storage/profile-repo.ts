/**
 * Isolation profile repository: list/get/save/rename/delete over the legacy
 * `shujuku_v120_profile_v1__<slot>__settings|template` keys plus active-profile
 * selection stored in `shujuku_v120_globalMeta_v1`.
 */

import {
  getIsolationSlot,
  getProfileSettingsBackupKey,
  getProfileSettingsKey,
  getProfileTemplateBackupKey,
  getProfileTemplateKey,
} from '../../core/constants';
import type { UnbirthSettings } from '../../core/types/settings';
import type { GlobalMetaRecord, ProfileMetadata, StorageBackend } from '../../core/types/storage';
import { isPlainObject, safeJsonParse } from '../../core/utils/json';
import { logDebug, logWarn } from '../../core/utils/logger';
import {
  loadGlobalMeta,
  loadProfileSettings,
  persistSettingsToStorage,
  readProfileSettings,
  readProfileTemplate,
  sanitizeSettingsForProfileSave,
  saveGlobalMeta,
  type LoadProfileSettingsOptions,
  type StoredProfileSettings,
} from './config-storage';
import {
  addIsolationHistoryCode,
  normalizeIsolationHistory,
  normalizeIsolationKey,
  validateIsolationCode,
} from './isolation-repo';
import { getConfigStorage } from './tavern-storage';

export {
  getProfileSettingsBackupKey,
  getProfileSettingsKey,
  getProfileTemplateBackupKey,
  getProfileTemplateKey,
};

export interface ProfileSnapshot {
  metadata: ProfileMetadata;
  settings: StoredProfileSettings | null;
  template: string | null;
}

export interface SaveProfileInput {
  settings?: UnbirthSettings | Record<string, unknown> | null;
  /** `undefined` leaves the stored template untouched; `null` removes it. */
  template?: string | null;
}

export interface SaveProfileOptions {
  activate?: boolean;
}

export interface RenameProfileOptions {
  overwrite?: boolean;
}

function buildProfileMetadata(code: string, activeCode: string): ProfileMetadata {
  return {
    code,
    slot: getIsolationSlot(code),
    displayName: code || '默认',
    isDefault: code === '',
    active: code === activeCode,
  };
}

function restoreRawEntry(store: StorageBackend, key: string, raw: string | null): void {
  try {
    if (raw === null) store.removeItem(key);
    else store.setItem(key, raw);
  } catch (error) {
    logWarn('[Profile] 回滚存储失败:', error);
  }
}

export function listProfiles(meta: GlobalMetaRecord = loadGlobalMeta()): ProfileMetadata[] {
  const activeCode = normalizeIsolationKey(meta.activeIsolationCode);
  const seen = new Set<string>(['']);
  const codes: string[] = [''];
  for (const code of normalizeIsolationHistory(meta.isolationCodeList)) {
    const normalized = normalizeIsolationKey(code);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    codes.push(normalized);
  }
  if (!seen.has(activeCode)) {
    seen.add(activeCode);
    codes.push(activeCode);
  }
  return codes.map((code) => buildProfileMetadata(code, activeCode));
}

export function getProfile(
  code: string,
  meta: GlobalMetaRecord = loadGlobalMeta(),
): ProfileSnapshot | null {
  const validation = validateIsolationCode(code);
  if (!validation.ok) return null;
  const normalized = validation.code;
  const store = getConfigStorage();
  const settingsKey = getProfileSettingsKey(normalized);
  const hasStoredSettings = store.getItem(settingsKey) !== null;
  const settings = hasStoredSettings ? readProfileSettings(normalized) : null;
  const template = readProfileTemplate(normalized);
  const activeCode = normalizeIsolationKey(meta.activeIsolationCode);
  const listed = normalized === ''
    || normalized === activeCode
    || normalizeIsolationHistory(meta.isolationCodeList).includes(normalized);
  if (!hasStoredSettings && template === null && !listed) return null;
  return {
    metadata: buildProfileMetadata(normalized, activeCode),
    settings,
    template,
  };
}

export function saveProfile(
  code: string,
  input: SaveProfileInput,
  options: SaveProfileOptions = {},
): boolean {
  const validation = validateIsolationCode(code);
  if (!validation.ok) {
    logWarn('[Profile] 拒绝保存保留隔离标识:', validation.message);
    return false;
  }
  const normalized = validation.code;
  const store = getConfigStorage();
  const settingsKey = getProfileSettingsKey(normalized);
  const templateKey = getProfileTemplateKey(normalized);
  const previousSettings = store.getItem(settingsKey);
  const previousTemplate = store.getItem(templateKey);

  let settingsPayload: string | null = null;
  if (input.settings !== undefined && input.settings !== null) {
    try {
      const sanitized = sanitizeSettingsForProfileSave(input.settings);
      sanitized.dataIsolationCode = normalized;
      const serialized = JSON.stringify(sanitized);
      if (serialized === undefined) return false;
      settingsPayload = serialized;
    } catch (error) {
      logWarn('[Profile] 保存设置序列化失败:', error);
      return false;
    }
  }
  const hasTemplateInput = Object.prototype.hasOwnProperty.call(input, 'template')
    && input.template !== undefined;

  let wroteSettings = false;
  let wroteTemplate = false;
  const rollbackWrites = (): void => {
    if (wroteSettings) restoreRawEntry(store, settingsKey, previousSettings);
    if (wroteTemplate) restoreRawEntry(store, templateKey, previousTemplate);
  };

  try {
    if (settingsPayload !== null) {
      if (store.setItem(settingsKey, settingsPayload) === false) return false;
      wroteSettings = true;
    }
    if (hasTemplateInput) {
      const nextTemplate = input.template === null ? null : String(input.template);
      const accepted = nextTemplate === null
        ? store.removeItem(templateKey)
        : store.setItem(templateKey, nextTemplate);
      if (accepted === false) {
        rollbackWrites();
        return false;
      }
      wroteTemplate = true;
    }

    const meta = loadGlobalMeta();
    let nextMeta: GlobalMetaRecord | null = null;
    if (normalized) {
      const nextList = addIsolationHistoryCode(meta.isolationCodeList, normalized);
      const changed = nextList.length !== meta.isolationCodeList.length
        || nextList.some((item, index) => item !== meta.isolationCodeList[index]);
      if (changed) nextMeta = { ...meta, isolationCodeList: nextList };
    }
    const currentMeta = nextMeta ?? meta;
    if (options.activate === true && currentMeta.activeIsolationCode !== normalized) {
      nextMeta = { ...currentMeta, activeIsolationCode: normalized };
    }
    if (nextMeta && !saveGlobalMeta(nextMeta)) {
      rollbackWrites();
      return false;
    }
    return true;
  } catch (error) {
    rollbackWrites();
    logWarn('[Profile] 保存 profile 失败:', error);
    return false;
  }
}

export function renameProfile(
  oldCode: string,
  newCode: string,
  options: RenameProfileOptions = {},
): boolean {
  const oldValidation = validateIsolationCode(oldCode);
  const newValidation = validateIsolationCode(newCode);
  if (!oldValidation.ok || !newValidation.ok) return false;
  const from = oldValidation.code;
  const to = newValidation.code;
  if (from === '' || to === '') return false;

  const store = getConfigStorage();
  const oldSettingsKey = getProfileSettingsKey(from);
  const oldTemplateKey = getProfileTemplateKey(from);
  const oldSettingsBackupKey = getProfileSettingsBackupKey(from);
  const oldTemplateBackupKey = getProfileTemplateBackupKey(from);
  const oldSettingsRaw = store.getItem(oldSettingsKey);
  const oldTemplateRaw = store.getItem(oldTemplateKey);
  const oldSettingsBackupRaw = store.getItem(oldSettingsBackupKey);
  const oldTemplateBackupRaw = store.getItem(oldTemplateBackupKey);
  const meta = loadGlobalMeta();
  const history = normalizeIsolationHistory(meta.isolationCodeList);
  const activeCode = normalizeIsolationKey(meta.activeIsolationCode);
  const sourceExists = oldSettingsRaw !== null
    || oldTemplateRaw !== null
    || oldSettingsBackupRaw !== null
    || oldTemplateBackupRaw !== null
    || history.includes(from)
    || activeCode === from;
  if (!sourceExists) return false;
  if (from === to) return true;

  const destSettingsKey = getProfileSettingsKey(to);
  const destTemplateKey = getProfileTemplateKey(to);
  const destSettingsBackupKey = getProfileSettingsBackupKey(to);
  const destTemplateBackupKey = getProfileTemplateBackupKey(to);
  const previousDestination = {
    settings: store.getItem(destSettingsKey),
    template: store.getItem(destTemplateKey),
    settingsBackup: store.getItem(destSettingsBackupKey),
    templateBackup: store.getItem(destTemplateBackupKey),
  };
  const destinationExists = previousDestination.settings !== null
    || previousDestination.template !== null
    || previousDestination.settingsBackup !== null
    || previousDestination.templateBackup !== null
    || history.includes(to)
    || activeCode === to;
  if (destinationExists && !options.overwrite) return false;

  let nextSettingsRaw = oldSettingsRaw;
  if (typeof oldSettingsRaw === 'string') {
    const parsed = safeJsonParse<unknown>(oldSettingsRaw, null);
    if (isPlainObject(parsed)) {
      parsed.dataIsolationCode = to;
      try {
        const serialized = JSON.stringify(parsed);
        if (serialized !== undefined) nextSettingsRaw = serialized;
      } catch {
        // Keep the raw payload when re-serialization fails.
      }
    }
  }

  const destinationEntries = [
    { key: destSettingsKey, next: nextSettingsRaw, previous: previousDestination.settings },
    { key: destTemplateKey, next: oldTemplateRaw, previous: previousDestination.template },
    { key: destSettingsBackupKey, next: oldSettingsBackupRaw, previous: previousDestination.settingsBackup },
    { key: destTemplateBackupKey, next: oldTemplateBackupRaw, previous: previousDestination.templateBackup },
  ];
  const touchedDestination: typeof destinationEntries = [];
  const rollbackDestination = (): void => {
    for (const entry of [...touchedDestination].reverse()) {
      restoreRawEntry(store, entry.key, entry.previous);
    }
  };
  const writeRaw = (key: string, raw: string | null): boolean => {
    try {
      return raw === null ? store.removeItem(key) : store.setItem(key, raw);
    } catch (error) {
      logWarn('[Profile] 重命名写入失败:', error);
      return false;
    }
  };

  for (const entry of destinationEntries) {
    if (entry.next === entry.previous) continue;
    if (!writeRaw(entry.key, entry.next)) {
      rollbackDestination();
      return false;
    }
    touchedDestination.push(entry);
  }

  const sourceEntries = [
    { key: oldSettingsKey, raw: oldSettingsRaw },
    { key: oldTemplateKey, raw: oldTemplateRaw },
    { key: oldSettingsBackupKey, raw: oldSettingsBackupRaw },
    { key: oldTemplateBackupKey, raw: oldTemplateBackupRaw },
  ];
  const removedSource: Array<{ key: string; raw: string }> = [];
  const rollbackSource = (): void => {
    for (const entry of [...removedSource].reverse()) {
      restoreRawEntry(store, entry.key, entry.raw);
    }
  };
  for (const entry of sourceEntries) {
    if (entry.raw === null) continue;
    let removed = false;
    try {
      removed = store.removeItem(entry.key);
    } catch (error) {
      logWarn('[Profile] 重命名清理旧键失败:', error);
    }
    if (!removed) {
      rollbackSource();
      rollbackDestination();
      return false;
    }
    removedSource.push({ key: entry.key, raw: entry.raw });
  }

  const nextActive = activeCode === from ? to : activeCode;
  let nextList = normalizeIsolationHistory(
    history.map((code) => (code === from ? to : code)),
  );
  if (!nextList.includes(to)) {
    nextList = normalizeIsolationHistory([to, ...nextList]);
  }
  if (nextActive && !nextList.includes(nextActive)) {
    nextList = normalizeIsolationHistory([nextActive, ...nextList]);
  }
  const nextMeta: GlobalMetaRecord = {
    ...meta,
    activeIsolationCode: nextActive,
    isolationCodeList: nextList,
  };
  if (!saveGlobalMeta(nextMeta)) {
    rollbackSource();
    rollbackDestination();
    return false;
  }
  logDebug(`[Profile] 重命名隔离标识: ${from} -> ${to}`);
  return true;
}

export function deleteProfile(code: string): boolean {
  const validation = validateIsolationCode(code);
  if (!validation.ok) return false;
  const normalized = validation.code;
  if (normalized === '') return false;

  const store = getConfigStorage();
  const meta = loadGlobalMeta();
  const history = normalizeIsolationHistory(meta.isolationCodeList);
  const activeCode = normalizeIsolationKey(meta.activeIsolationCode);
  const entries = [
    { key: getProfileSettingsKey(normalized), raw: store.getItem(getProfileSettingsKey(normalized)) },
    { key: getProfileTemplateKey(normalized), raw: store.getItem(getProfileTemplateKey(normalized)) },
    {
      key: getProfileSettingsBackupKey(normalized),
      raw: store.getItem(getProfileSettingsBackupKey(normalized)),
    },
    {
      key: getProfileTemplateBackupKey(normalized),
      raw: store.getItem(getProfileTemplateBackupKey(normalized)),
    },
  ];
  const listed = history.includes(normalized) || activeCode === normalized;
  if (!listed && entries.every((entry) => entry.raw === null)) return false;

  const removed: Array<{ key: string; raw: string }> = [];
  const rollback = (): void => {
    for (const entry of [...removed].reverse()) {
      restoreRawEntry(store, entry.key, entry.raw);
    }
  };
  for (const entry of entries) {
    if (entry.raw === null) continue;
    let accepted = false;
    try {
      accepted = store.removeItem(entry.key);
    } catch (error) {
      logWarn('[Profile] 删除 profile 数据失败:', error);
    }
    if (!accepted) {
      rollback();
      return false;
    }
    removed.push({ key: entry.key, raw: entry.raw });
  }

  const nextMeta: GlobalMetaRecord = {
    ...meta,
    isolationCodeList: history.filter((item) => item !== normalized),
    activeIsolationCode: activeCode === normalized ? '' : activeCode,
  };
  if (!saveGlobalMeta(nextMeta)) {
    rollback();
    return false;
  }
  logDebug(`[Profile] 已删除隔离标识: ${normalized || '(default)'}`);
  return true;
}

// ── Active profile ──────────────────────────────────────────────────────────

export function getActiveProfileCode(): string {
  return normalizeIsolationKey(loadGlobalMeta().activeIsolationCode);
}

export function getActiveProfileSettingsKey(): string {
  return getProfileSettingsKey(getActiveProfileCode());
}

export function setActiveProfileCode(code: string): boolean {
  const validation = validateIsolationCode(code);
  if (!validation.ok) {
    logWarn('[Profile] 拒绝切换到保留隔离标识:', validation.message);
    return false;
  }
  const normalized = validation.code;
  const meta = loadGlobalMeta();
  const nextMeta: GlobalMetaRecord = {
    ...meta,
    activeIsolationCode: normalized,
    isolationCodeList: normalized
      ? addIsolationHistoryCode(meta.isolationCodeList, normalized)
      : normalizeIsolationHistory(meta.isolationCodeList),
  };
  if (!saveGlobalMeta(nextMeta)) return false;
  logDebug(`[Profile] 切换活动隔离标识: ${normalized || '(default)'}`);
  return true;
}

export function getActiveProfile(): ProfileSnapshot | null {
  const meta = loadGlobalMeta();
  return getProfile(meta.activeIsolationCode, meta);
}

export interface SwitchProfileResult {
  ok: boolean;
  code: string;
  settings: UnbirthSettings | null;
}

/**
 * Saves the current runtime settings into their profile, switches the active
 * profile code, and loads the target profile merged over `defaults`.
 */
export function switchProfile(
  currentSettings: UnbirthSettings | null,
  nextCode: string,
  defaults: UnbirthSettings,
  options: LoadProfileSettingsOptions = {},
): SwitchProfileResult {
  const validation = validateIsolationCode(nextCode);
  if (!validation.ok) {
    logWarn('[Profile] 拒绝切换到保留隔离标识:', validation.message);
    return { ok: false, code: validation.code, settings: null };
  }
  const targetCode = validation.code;
  if (currentSettings) {
    const currentCode = normalizeIsolationKey(currentSettings.dataIsolationCode) || getActiveProfileCode();
    if (!persistSettingsToStorage(currentSettings, currentCode)) {
      return { ok: false, code: targetCode, settings: null };
    }
  }
  if (!setActiveProfileCode(targetCode)) {
    return { ok: false, code: targetCode, settings: null };
  }
  return {
    ok: true,
    code: targetCode,
    settings: loadProfileSettings(targetCode, defaults, options),
  };
}
