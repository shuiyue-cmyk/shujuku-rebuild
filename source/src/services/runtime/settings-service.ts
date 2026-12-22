/**
 * Headless settings authority wrapping profile storage and defaults.
 *
 * Every write is snapshot/rollback transactional: memory is restored whenever
 * persistence fails, and writes are refused until the initial load completes.
 */

import { createDefaultSettings, mergeWithDefaultSettings } from '../../core/defaults/settings';
import type { UnbirthSettings } from '../../core/types/settings';
import type { GlobalMetaRecord } from '../../core/types/storage';
import { deepClone, isPlainObject, stableStringify } from '../../core/utils/json';
import { logWarn } from '../../core/utils/logger';
import {
  loadGlobalMeta,
  migrateLegacyCharacterSettings,
  migrateLegacySingleStore,
  persistSettingsToStorage,
  readProfileSettings,
  sanitizeSettingsForProfileSave,
  saveGlobalMeta,
} from '../../data/storage/config-storage';
import { getCurrentCharacterScopeKey, normalizeIsolationKey } from '../../data/storage/isolation-repo';
import {
  getActiveProfileCode,
  switchProfile as switchStoredProfile,
  type SwitchProfileResult,
} from '../../data/storage/profile-repo';
import { initTavernSettingsBridge } from '../../data/storage/tavern-storage';

export interface SettingsWriteResult {
  ok: boolean;
  code?: 'settings_loading' | 'save_failed' | 'stale_revision' | 'unknown';
  changed: string[];
  message?: string;
  warning?: string;
  postCommitWarnings: string[];
}

export interface SaveSettingsResult {
  saved: boolean;
  code?: string;
  error?: string;
  warning?: string;
  blockers?: string[];
  destructiveConfirmation?: { token: string; message: string };
}

export interface ImportSettingsResult {
  ok: boolean;
  error?: string;
  settings?: UnbirthSettings;
  saved?: boolean;
}

export interface SettingsChangeMeta {
  source: string;
  revision: number;
  changedFields: string[];
}

export type SettingsListener = (settings: UnbirthSettings, meta: SettingsChangeMeta) => void;

export interface SettingsServiceOptions {
  defaults?: UnbirthSettings;
  characterScopeKey?: () => string;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error ?? '').trim() || '未知错误';
}

export class SettingsService {
  private readonly defaults: UnbirthSettings;
  private readonly characterScopeKey?: () => string;
  private settings: UnbirthSettings;
  private loaded = false;
  private revision = 0;
  private readonly listeners = new Set<SettingsListener>();
  private disposed = false;

  constructor(options: SettingsServiceOptions = {}) {
    this.defaults = options.defaults ?? createDefaultSettings();
    this.characterScopeKey = options.characterScopeKey;
    this.settings = deepClone(this.defaults);
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  getRevision(): number {
    return this.revision;
  }

  getSettings(): UnbirthSettings {
    return this.settings;
  }

  /** Loads the active profile synchronously; tavern bridge discovery runs eagerly. */
  load(): UnbirthSettings {
    void initTavernSettingsBridge();
    this.settings = this.readSettingsFromStorage();
    this.loaded = true;
    this.revision += 1;
    this.emit('load', Object.keys(this.settings));
    return this.settings;
  }

  reload(): UnbirthSettings {
    const next = this.readSettingsFromStorage();
    this.settings = next;
    this.loaded = true;
    this.revision += 1;
    this.emit('reload', []);
    return this.settings;
  }

  save(): SaveSettingsResult {
    if (!this.loaded) {
      return { saved: false, code: 'settings_loading', error: '设置尚未加载完成，暂不能保存。' };
    }
    const result = this.writeToStorage();
    if (!result.saved) return result;
    this.revision += 1;
    this.emit('save', []);
    return result;
  }

  transact(
    fields: readonly string[],
    mutate: (settings: UnbirthSettings) => void,
    source = 'transact',
  ): SettingsWriteResult {
    if (!this.loaded) {
      return {
        ok: false,
        code: 'settings_loading',
        changed: [],
        message: '设置尚未加载完成，暂不能写入。',
        postCommitWarnings: [],
      };
    }

    const uniqueFields = Array.from(new Set(fields));
    const snapshot = new Map<string, unknown>();
    const record = this.settings as unknown as Record<string, unknown>;
    for (const field of uniqueFields) snapshot.set(field, deepClone(record[field]));
    const before = uniqueFields.map((field) => stableStringify(record[field]));

    try {
      mutate(this.settings);
    } catch (error) {
      this.restoreFields(snapshot);
      return {
        ok: false,
        code: 'unknown',
        changed: [],
        message: errorMessage(error),
        postCommitWarnings: [],
      };
    }

    const changed = uniqueFields.filter((field, index) => stableStringify(record[field]) !== before[index]);
    const saved = this.writeToStorage();
    if (!saved.saved) {
      this.restoreFields(snapshot);
      return {
        ok: false,
        code: saved.code === 'settings_loading' ? 'settings_loading' : 'save_failed',
        changed: [],
        message: saved.error ?? '保存设置失败。',
        postCommitWarnings: [],
      };
    }

    this.revision += 1;
    this.emit(source, changed);
    return { ok: true, changed, postCommitWarnings: [] };
  }

  updateSettings(
    patch: Record<string, unknown>,
    options: { source?: string } = {},
  ): SettingsWriteResult {
    if (!isPlainObject(patch)) {
      return {
        ok: false,
        code: 'unknown',
        changed: [],
        message: '设置补丁必须是对象。',
        postCommitWarnings: [],
      };
    }
    const fields = Object.keys(patch);
    const cloned = deepClone(patch);
    return this.transact(
      fields,
      (settings) => {
        const target = settings as unknown as Record<string, unknown>;
        for (const field of fields) target[field] = deepClone(cloned[field]);
      },
      options.source ?? 'update',
    );
  }

  switchProfile(code: string): SwitchProfileResult {
    const result = switchStoredProfile(
      this.loaded ? this.settings : null,
      code,
      this.defaults,
      { characterScopeKey: this.resolveCharacterScopeKey() },
    );
    if (!result.ok || !result.settings) return result;
    this.applyGlobalProjection(result.settings);
    this.settings = result.settings;
    this.loaded = true;
    this.revision += 1;
    this.emit('profile-switch', ['dataIsolationCode', 'dataIsolationEnabled']);
    return result;
  }

  exportSettingsJson(): string {
    return JSON.stringify(sanitizeSettingsForProfileSave(this.settings), null, 2);
  }

  importSettingsJson(json: string): ImportSettingsResult {
    let parsed: unknown;
    try {
      parsed = JSON.parse(String(json ?? ''));
    } catch {
      return { ok: false, error: '设置 JSON 无法解析。' };
    }
    if (!isPlainObject(parsed)) return { ok: false, error: '设置 JSON 必须是对象。' };
    const source = isPlainObject(parsed.settings) ? parsed.settings : parsed;
    const previous = this.settings;
    const previousLoaded = this.loaded;

    const merged = mergeWithDefaultSettings(source);
    const activeCode = this.getActiveCode();
    merged.dataIsolationCode = activeCode;
    merged.dataIsolationEnabled = activeCode !== '';
    this.applyGlobalProjection(merged);
    this.settings = merged;
    this.loaded = true;

    const saved = this.writeToStorage();
    if (!saved.saved) {
      this.settings = previous;
      this.loaded = previousLoaded;
      return { ok: false, error: saved.error ?? '保存导入设置失败。' };
    }

    this.revision += 1;
    this.emit('import', Object.keys(source));
    return { ok: true, settings: this.settings, saved: true };
  }

  subscribe(listener: SettingsListener): () => void {
    if (this.disposed) return () => undefined;
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.listeners.clear();
  }

  private resolveCharacterScopeKey(): string {
    try {
      return this.characterScopeKey?.() ?? getCurrentCharacterScopeKey();
    } catch {
      return 'default';
    }
  }

  private getActiveCode(): string {
    return normalizeIsolationKey(this.settings.dataIsolationCode) || getActiveProfileCode();
  }

  private readSettingsFromStorage(): UnbirthSettings {
    const initialMeta = loadGlobalMeta();
    const migration = migrateLegacySingleStore(initialMeta);
    const meta = migration.migrated ? migration.meta : initialMeta;
    const activeCode = normalizeIsolationKey(meta.activeIsolationCode);
    const stored = readProfileSettings(activeCode);
    const merged = mergeWithDefaultSettings(stored as Record<string, unknown> | null);
    migrateLegacyCharacterSettings(merged, this.resolveCharacterScopeKey());
    merged.dataIsolationCode = activeCode;
    merged.dataIsolationEnabled = activeCode !== '';
    if (!isPlainObject(merged.characterSettings)) merged.characterSettings = {};
    this.applyGlobalProjection(merged, meta);
    return merged;
  }

  private applyGlobalProjection(settings: UnbirthSettings, metaOverride?: GlobalMetaRecord): void {
    let meta = metaOverride;
    if (!meta) {
      try {
        meta = loadGlobalMeta();
      } catch {
        meta = undefined;
      }
    }
    if (meta) {
      settings.dataIsolationHistory = [...meta.isolationCodeList];
      if (meta.vectorMemoryConfigGlobal) {
        settings.vectorMemoryConfig = deepClone(meta.vectorMemoryConfigGlobal);
      }
    }
    if (!isPlainObject(settings.characterSettings)) settings.characterSettings = {};
  }

  private persistGlobalProjection(): void {
    try {
      const meta = loadGlobalMeta();
      const next: GlobalMetaRecord = {
        ...meta,
        summaryVectorIndexModeGlobal: this.settings.summaryVectorIndexModeDefault === true,
        plotEnabledGlobal: this.settings.plotSettings?.enabled !== false,
        vectorMemoryConfigGlobal: this.settings.vectorMemoryConfig
          ? deepClone(this.settings.vectorMemoryConfig)
          : null,
      };
      if (stableStringify(next) !== stableStringify(meta)) saveGlobalMeta(next);
    } catch (error) {
      logWarn('[RuntimeSettings] 全局元数据同步失败:', error);
    }
  }

  private writeToStorage(): SaveSettingsResult {
    if (!this.loaded) {
      return { saved: false, code: 'settings_loading', error: '设置尚未加载完成，暂不能保存。' };
    }
    try {
      const code = this.getActiveCode();
      if (!persistSettingsToStorage(this.settings, code)) {
        return { saved: false, code: 'save_failed', error: '保存设置失败。' };
      }
      this.persistGlobalProjection();
      return { saved: true };
    } catch (error) {
      return { saved: false, code: 'save_failed', error: errorMessage(error) };
    }
  }

  private restoreFields(snapshot: Map<string, unknown>): void {
    const record = this.settings as unknown as Record<string, unknown>;
    for (const [field, value] of snapshot) record[field] = value;
  }

  private emit(source: string, changedFields: string[]): void {
    const meta: SettingsChangeMeta = { source, revision: this.revision, changedFields };
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(this.settings, meta);
      } catch (error) {
        logWarn('[RuntimeSettings] 设置监听器执行失败:', error);
      }
    }
  }
}
