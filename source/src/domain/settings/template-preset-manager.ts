/**
 * domain/settings/template-preset-manager.ts — Pure template preset helpers and
 * combined settings export/import with default API key redaction.
 */

import type {
  ApiPresetConfig,
  AutoFillSettings,
  FeaturePresetRole,
  MutableSettingsDraft,
  SettingsSnapshot,
  TableLockBucket,
  TemplatePresetRecord,
} from '../contracts';
import {
  findApiPresetByIdOrName,
  isFeaturePresetRole,
  makeUniqueApiPresetId,
  normalizeApiPreset,
  upsertApiPresetInProfile,
} from './api-preset-manager';
import {
  createDefaultAutoFillSettings,
  createDefaultProfileSettings,
  deepCloneValue,
  isPlainRecord,
  isReservedIsolationCode,
  normalizeIsolationCode,
  normalizeStoredTableLockBucket,
} from './defaults';
import { DEFAULT_TABLE_TEMPLATE_JSON } from './default-table-template';

/**
 * Unwraps up to 2 layers of JSON-string encoding (legacy `DEFAULT_TABLE_TEMPLATE_ACU`
 * and `templateStr` entries store `JSON.stringify(innerJson)`).
 */
export function unwrapTemplateJsonString(raw: string): string {
  let current = raw;
  for (let depth = 0; depth < 2; depth += 1) {
    const trimmed = current.trim();
    if (!trimmed) return '';
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === 'string') {
        current = parsed;
        continue;
      }
      break;
    } catch {
      break;
    }
  }
  return current;
}

export const COMBINED_SETTINGS_BUNDLE_FORMAT = 'udb_v3_combined_settings';

export interface ExportCombinedSettingsOptions {
  readonly includeApiKeys?: boolean;
}

export interface ImportCombinedSettingsResult {
  readonly importedPresets: number;
  readonly importedTemplates: number;
  readonly warnings: string[];
}

function readFiniteNonNegativeInt(value: unknown, fallback: number): number {
  const num = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.trunc(num));
}

function readAutoFillFromRecord(raw: unknown, fallback: AutoFillSettings): AutoFillSettings {
  if (!isPlainRecord(raw)) {
    return { ...fallback };
  }
  return {
    enabled:
      typeof raw['enabled'] === 'boolean'
        ? raw['enabled']
        : typeof raw['autoUpdateEnabled'] === 'boolean'
          ? raw['autoUpdateEnabled']
          : fallback.enabled,
    updateFrequency: readFiniteNonNegativeInt(
      raw['updateFrequency'] ?? raw['autoUpdateFrequency'],
      fallback.updateFrequency,
    ),
    floorThreshold: readFiniteNonNegativeInt(
      raw['floorThreshold'] ?? raw['autoUpdateThreshold'],
      fallback.floorThreshold,
    ),
    tokenThreshold: readFiniteNonNegativeInt(
      raw['tokenThreshold'] ?? raw['autoUpdateTokenThreshold'],
      fallback.tokenThreshold,
    ),
    minResponseLength: readFiniteNonNegativeInt(
      raw['minResponseLength'] ?? raw['tableFillMinResponseLength'],
      fallback.minResponseLength,
    ),
    skipFloors: readFiniteNonNegativeInt(
      raw['skipFloors'] ?? raw['skipUpdateFloors'],
      fallback.skipFloors,
    ),
    batchSize: Math.max(
      1,
      readFiniteNonNegativeInt(raw['batchSize'] ?? raw['updateBatchSize'], fallback.batchSize),
    ),
  };
}

function normalizeTableLockBucket(raw: unknown): TableLockBucket | null {
  return normalizeStoredTableLockBucket(raw);
}

function createMutableProfileDraft(): MutableSettingsDraft['profiles'][string] {
  const base = createDefaultProfileSettings();
  return {
    version: base.version,
    apiPresets: [],
    activeApiPresetId: '',
    featurePresetIds: {},
    autoFill: { ...createDefaultAutoFillSettings() },
    activeTemplatePresetName: '',
    tableUpdateLocks: {},
    specialIndexLocks: {},
    sections: {},
  };
}

const CREDENTIAL_HEADER_NAMES: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'api-key',
  'cookie',
  'set-cookie',
  'x-auth-token',
  'x-access-token',
  'x-session-token',
  'x-csrf-token',
]);

function normalizeKeyForMatch(key: string): string {
  return key.trim().toLowerCase().replace(/[-_\s]/g, '');
}

function isCredentialHeaderName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (CREDENTIAL_HEADER_NAMES.has(lower)) {
    return true;
  }
  return (
    /(^|[-_])(api[-_]?key|access[-_]?token|auth[-_]?token|secret|password|passwd|credential)([-_]|$)/.test(lower) ||
    lower.endsWith('-token') ||
    lower.endsWith('_token')
  );
}

/** True for field keys whose string values are credentials (apiKey, embeddingApiKey, *token, *secret, authorization, …). */
function isCredentialFieldKey(key: string): boolean {
  const normalized = normalizeKeyForMatch(key);
  if (normalized === 'apikey' || normalized.endsWith('apikey')) return true;
  if (normalized === 'authorization' || normalized === 'proxyauthorization') return true;
  if (normalized === 'cookie' || normalized === 'setcookie') return true;
  if (normalized === 'password' || normalized.endsWith('password') || normalized.endsWith('passwd')) return true;
  if (normalized.endsWith('secret')) return true;
  if (normalized.endsWith('token')) return true;
  return false;
}

/** True for request-body field keys (`custom_include_body`, `bodyParams`, `extraBody`, `requestBody`, …). */
export function isBodyFieldKey(key: string): boolean {
  const normalized = normalizeKeyForMatch(key);
  return normalized.endsWith('body') || normalized.endsWith('bodyparams');
}

/**
 * Scrubs credential-like values embedded in a request-body string: JSON
 * bodies are deep-redacted and re-serialized; non-JSON bodies (YAML-ish
 * `key: value` lines, header-like text, truncated JSON) get a regex
 * fallback that blanks values of credential-like keys while leaving all
 * other text untouched.
 */
export function scrubBodyText(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return JSON.stringify(redactSecretsDeep<unknown>(parsed));
    } catch {
      // Fall through to the regex fallback for malformed/partial JSON.
    }
  }
  const isSecretKey = (key: string): boolean =>
    isCredentialFieldKey(key) || isCredentialHeaderName(key);
  const valuePattern = String.raw`(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|(?:Bearer|Basic)\s+[^\s,;\]}]+|[^\s,;\]}]+)`;
  let scrubbed = text.replace(
    new RegExp(String.raw`(["'])([^"']+)\1(\s*[:=]\s*)(${valuePattern})`, 'gi'),
    (match, quote: string, key: string, sep: string) =>
      (isSecretKey(key) ? `${quote}${key}${quote}${sep}""` : match),
  );
  scrubbed = scrubbed.replace(
    new RegExp(String.raw`\b([A-Za-z0-9_-]+)(\s*[:=]\s*)(${valuePattern})`, 'gi'),
    (match, key: string, sep: string) => (isSecretKey(key) ? `${key}${sep}""` : match),
  );
  return scrubbed;
}

function isHeaderFieldKey(key: string): boolean {
  const normalized = normalizeKeyForMatch(key);
  return (
    normalized === 'customheaders' ||
    normalized === 'requestheaders' ||
    normalized === 'requestheadersraw' ||
    normalized === 'customincludeheaders' ||
    normalized === 'headers'
  );
}

function maskCredentialHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key] = isCredentialHeaderName(key) ? '' : value;
  }
  return out;
}

/** Line-wise credential scrubbing for raw `Key: Value` header text (also handles JSON-object header text). */
export function scrubHeaderText(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isPlainRecord(parsed)) {
        const scrubbed: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(parsed)) {
          scrubbed[key] = isCredentialHeaderName(key) ? '' : value;
        }
        return JSON.stringify(scrubbed);
      }
    } catch {
      // Fall through to line-wise scrubbing.
    }
  }
  return text
    .split(/\r?\n/)
    .map(line => {
      const clean = line.trim();
      if (!clean) return line;
      const jsonMatch = clean.match(/^"([^"]+)"\s*:\s*(.*)$/);
      if (jsonMatch && isCredentialHeaderName(jsonMatch[1]!)) {
        return `"${jsonMatch[1]}": ""`;
      }
      const colonIdx = clean.indexOf(':');
      if (colonIdx >= 1) {
        const key = clean.slice(0, colonIdx).replace(/^["']|["']$/g, '').trim();
        if (isCredentialHeaderName(key)) {
          return `${key}:`;
        }
      }
      return line;
    })
    .join('\n');
}

/**
 * Deep-clones a value while redacting credential-like string fields at any
 * depth: `*apiKey*`, `*token` (but not numeric thresholds), `*secret*`,
 * passwords, Authorization/Cookie fields, and credential headers inside
 * header records/raw header text. Used for `includeApiKeys: false` exports.
 */
export function redactSecretsDeep<T>(value: T): T {
  const seen = new WeakMap<object, unknown>();
  const scrub = (input: unknown): unknown => {
    if (input === null || typeof input !== 'object') {
      return input;
    }
    const obj = input as object;
    if (seen.has(obj)) {
      return seen.get(obj);
    }
    if (Array.isArray(input)) {
      const out: unknown[] = [];
      seen.set(obj, out);
      for (let i = 0; i < input.length; i += 1) {
        out.push(scrub(input[i]));
      }
      return out;
    }
    if (!isPlainRecord(input)) {
      return deepCloneValue(input, seen);
    }
    const out: Record<string, unknown> = {};
    seen.set(obj, out);
    for (const [key, entryValue] of Object.entries(input)) {
      if (isBodyFieldKey(key) && typeof entryValue === 'string') {
        out[key] = scrubBodyText(entryValue);
        continue;
      }
      if (isHeaderFieldKey(key)) {
        if (typeof entryValue === 'string') {
          out[key] = scrubHeaderText(entryValue);
          continue;
        }
        if (isPlainRecord(entryValue)) {
          const headers: Record<string, string> = {};
          for (const [headerKey, headerValue] of Object.entries(entryValue)) {
            headers[headerKey] = typeof headerValue === 'string' ? headerValue : String(headerValue ?? '');
          }
          out[key] = maskCredentialHeaders(headers);
          continue;
        }
      }
      if (
        isCredentialFieldKey(key) &&
        (typeof entryValue === 'string' || typeof entryValue === 'number')
      ) {
        out[key] = '';
        continue;
      }
      out[key] = scrub(entryValue);
    }
    return out;
  };
  return scrub(value) as T;
}

function redactApiPreset(preset: ApiPresetConfig, includeApiKeys: boolean): ApiPresetConfig {
  if (includeApiKeys) {
    return {
      ...preset,
      customHeaders: { ...preset.customHeaders },
      extraPrompts: {
        scopeGuardTargets: [...preset.extraPrompts.scopeGuardTargets],
        safetyReviewTargets: [...preset.extraPrompts.safetyReviewTargets],
      },
    };
  }
  return {
    ...preset,
    apiKey: '',
    customHeaders: maskCredentialHeaders({ ...preset.customHeaders }),
    ...(preset.requestHeadersRaw !== undefined
      ? { requestHeadersRaw: scrubHeaderText(preset.requestHeadersRaw) }
      : {}),
    ...(preset.bodyParams !== undefined ? { bodyParams: scrubBodyText(preset.bodyParams) } : {}),
    extraPrompts: {
      scopeGuardTargets: [...preset.extraPrompts.scopeGuardTargets],
      safetyReviewTargets: [...preset.extraPrompts.safetyReviewTargets],
    },
  };
}

const LEGACY_UPDATE_CONFIG_SENTINEL_FIELDS: readonly string[] = [
  'contextDepth',
  'updateFrequency',
  'batchSize',
  'skipFloors',
];

/**
 * Baseline `migrateTemplateUpdateConfigSentinel_ACU` (`d681465c`
 * settings-service): legacy templates used `0` for "inherit UI", the current
 * sentinel is `-1` (a literal `0` under the new marker means explicit
 * disable). When the template was not already migrated (no
 * `mate.updateConfigUiSentinel === -1` marker), convert each sheet's `0`
 * sentinel fields to `-1` and stamp `uiSentinel: -1`. Templates needing no
 * change are returned byte-for-byte so untouched presets round-trip exactly.
 */
function migrateLegacyTemplateUpdateConfigSentinels(templateJson: string): string {
  if (!templateJson.trim()) return templateJson;
  let parsed: unknown;
  try {
    parsed = JSON.parse(templateJson) as unknown;
  } catch {
    return templateJson;
  }
  if (!isPlainRecord(parsed)) return templateJson;
  const mate = isPlainRecord(parsed['mate']) ? parsed['mate'] : null;
  if (mate && mate['updateConfigUiSentinel'] === -1) return templateJson;

  let changed = false;
  for (const key of Object.keys(parsed)) {
    if (!key.startsWith('sheet_')) continue;
    const sheet = parsed[key];
    if (!isPlainRecord(sheet)) continue;
    const uc = sheet['updateConfig'];
    if (!isPlainRecord(uc)) continue;
    if (uc['uiSentinel'] !== -1) {
      uc['uiSentinel'] = -1;
      changed = true;
    }
    for (const field of LEGACY_UPDATE_CONFIG_SENTINEL_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(uc, field) && uc[field] === 0) {
        uc[field] = -1;
        changed = true;
      }
    }
  }
  if (!changed) return templateJson;

  if (mate) {
    mate['updateConfigUiSentinel'] = -1;
  } else {
    parsed['mate'] = { type: 'chatSheets', version: 1, updateConfigUiSentinel: -1 };
  }
  return JSON.stringify(parsed);
}

/**
 * Normalizes a template preset from either a `TemplatePresetRecord` object,
 * a legacy template preset object, or a raw template JSON string paired with
 * `fallbackName`.
 */
export function normalizeTemplatePreset(
  raw: unknown,
  fallbackName?: string,
): TemplatePresetRecord | null {
  const trimmedFallback = typeof fallbackName === 'string' ? fallbackName.trim() : '';

  if (typeof raw === 'string') {
    const unwrapped = unwrapTemplateJsonString(raw);
    if (!trimmedFallback || !unwrapped.trim()) {
      return null;
    }
    return {
      name: trimmedFallback,
      templateJson: migrateLegacyTemplateUpdateConfigSentinels(unwrapped),
      updatedAt: 0,
    };
  }

  if (!isPlainRecord(raw)) {
    return null;
  }

  const name =
    typeof raw['name'] === 'string' && raw['name'].trim()
      ? raw['name'].trim()
      : trimmedFallback;
  if (!name) {
    return null;
  }

  let templateJson = '';
  if (typeof raw['templateJson'] === 'string') {
    templateJson = unwrapTemplateJsonString(raw['templateJson']);
  } else if (typeof raw['template'] === 'string') {
    templateJson = unwrapTemplateJsonString(raw['template']);
  } else if (typeof raw['content'] === 'string') {
    templateJson = unwrapTemplateJsonString(raw['content']);
  } else if (isPlainRecord(raw['templateJson'])) {
    templateJson = JSON.stringify(raw['templateJson']);
  } else if (isPlainRecord(raw['template'])) {
    templateJson = JSON.stringify(raw['template']);
  } else if (typeof raw['templateStr'] === 'string') {
    templateJson = unwrapTemplateJsonString(raw['templateStr']);
  } else if (isPlainRecord(raw['templateStr'])) {
    templateJson = JSON.stringify(raw['templateStr']);
  }

  templateJson = migrateLegacyTemplateUpdateConfigSentinels(templateJson);

  if (!templateJson.trim()) {
    return null;
  }

  const rawUpdatedAt = raw['updatedAt'] ?? raw['updated_at'];
  const parsedUpdatedAt = typeof rawUpdatedAt === 'number' ? rawUpdatedAt : Number(rawUpdatedAt);
  const updatedAt =
    Number.isFinite(parsedUpdatedAt) && parsedUpdatedAt >= 0 ? Math.trunc(parsedUpdatedAt) : 0;

  const description =
    typeof raw['description'] === 'string' && raw['description'].trim()
      ? raw['description'].trim()
      : undefined;

  const record: TemplatePresetRecord = {
    name,
    templateJson,
    updatedAt,
  };

  if (description) {
    return { ...record, description };
  }
  return record;
}

/**
 * Resolves the active template JSON string using strict priority:
 * 1. Chat-scoped template override (when non-empty)
 * 2. Active template preset from `snapshot.templatePresets`
 * 3. Active profile's `customTemplates[snapshot.activeIsolationCode]`
 * 4. Built-in 8-sheet `DEFAULT_TABLE_TEMPLATE_JSON`
 */
export function resolveActiveTemplateJson(
  snapshot: SettingsSnapshot,
  chatScopedTemplateJson?: string | null,
): string {
  if (typeof chatScopedTemplateJson === 'string' && chatScopedTemplateJson.trim().length > 0) {
    const unwrapped = unwrapTemplateJsonString(chatScopedTemplateJson);
    if (unwrapped.trim().length > 0) {
      return unwrapped;
    }
  }

  const activePresetName = snapshot.profile.activeTemplatePresetName.trim();
  if (
    activePresetName &&
    Object.prototype.hasOwnProperty.call(snapshot.templatePresets, activePresetName)
  ) {
    const preset = snapshot.templatePresets[activePresetName];
    if (preset && preset.templateJson.trim().length > 0) {
      const unwrapped = unwrapTemplateJsonString(preset.templateJson);
      if (unwrapped.trim().length > 0) {
        return unwrapped;
      }
    }
  }

  const profileCustomTemplate = snapshot.customTemplates[snapshot.activeIsolationCode];
  if (typeof profileCustomTemplate === 'string' && profileCustomTemplate.trim().length > 0) {
    const unwrapped = unwrapTemplateJsonString(profileCustomTemplate);
    if (unwrapped.trim().length > 0) {
      return unwrapped;
    }
  }

  return DEFAULT_TABLE_TEMPLATE_JSON;
}

/**
 * Exports a detached, JSON-safe combined settings bundle.
 * API keys are redacted (`''`) by default unless `options.includeApiKeys === true`.
 */
export function exportCombinedSettingsBundle(
  snapshot: SettingsSnapshot,
  options?: ExportCombinedSettingsOptions,
): Record<string, unknown> {
  const includeApiKeys = options?.includeApiKeys === true;

  const profilesOut: Record<string, unknown> = {};
  for (const [code, profile] of Object.entries(snapshot.profiles)) {
    profilesOut[code] = {
      version: profile.version,
      apiPresets: profile.apiPresets.map(preset => redactApiPreset(preset, includeApiKeys)),
      activeApiPresetId: profile.activeApiPresetId,
      featurePresetIds: { ...profile.featurePresetIds },
      autoFill: { ...profile.autoFill },
      activeTemplatePresetName: profile.activeTemplatePresetName,
      tableUpdateLocks: deepCloneValue(profile.tableUpdateLocks),
      specialIndexLocks: deepCloneValue(profile.specialIndexLocks),
      sections: includeApiKeys ? deepCloneValue(profile.sections) : redactSecretsDeep(profile.sections),
    };
  }

  const templatePresetsOut: Record<string, TemplatePresetRecord> = {};
  for (const [name, preset] of Object.entries(snapshot.templatePresets)) {
    templatePresetsOut[name] = { ...preset };
  }

  return {
    format: COMBINED_SETTINGS_BUNDLE_FORMAT,
    version: snapshot.version,
    activeIsolationCode: snapshot.activeIsolationCode,
    apiKeysIncluded: includeApiKeys,
    globalMeta: includeApiKeys ? deepCloneValue(snapshot.globalMeta) : redactSecretsDeep(snapshot.globalMeta),
    profiles: profilesOut,
    customTemplates: { ...snapshot.customTemplates },
    templatePresets: templatePresetsOut,
  };
}

function isBlankSecretValue(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

function hasRestorableSecretValue(value: unknown): boolean {
  return (typeof value === 'string' && value !== '') || (typeof value === 'number' && Number.isFinite(value) && value !== 0);
}

/**
 * Restores existing local secrets into a redacted imported value, mirroring
 * baseline combined-import semantics (master only ever wrote prompt/template
 * fields, so section secrets could never be blanked by an import). Used when
 * a bundle does not carry keys (`apiKeysIncluded !== true`): credential
 * fields blanked to `''`/stripped, credential headers blanked, and request
 * bodies scrubbed by the exporter are all restored from the current draft,
 * while every non-secret imported value wins.
 */
function restoreSecretsFromExisting(existing: unknown, imported: unknown, keyHint: string): unknown {
  if (isPlainRecord(existing) && isPlainRecord(imported)) {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(imported)) {
      out[key] = Object.prototype.hasOwnProperty.call(existing, key)
        ? restoreSecretsFromExisting(existing[key], value, key)
        : deepCloneValue(value);
    }
    for (const [key, value] of Object.entries(existing)) {
      if (Object.prototype.hasOwnProperty.call(imported, key)) continue;
      const parentIsHeaders = isHeaderFieldKey(keyHint);
      if (
        isCredentialFieldKey(key)
        || isBodyFieldKey(key)
        || (parentIsHeaders && isCredentialHeaderName(key))
      ) {
        out[key] = deepCloneValue(value);
      }
    }
    return out;
  }

  if (Array.isArray(existing) && Array.isArray(imported)) {
    return imported.map((value, index) =>
      index < existing.length
        ? restoreSecretsFromExisting(existing[index], value, keyHint)
        : deepCloneValue(value),
    );
  }

  if (isBodyFieldKey(keyHint) && typeof existing === 'string' && typeof imported === 'string') {
    return scrubBodyText(existing) === imported ? existing : imported;
  }

  if (isHeaderFieldKey(keyHint) && typeof existing === 'string' && typeof imported === 'string') {
    return scrubHeaderText(existing) === imported ? existing : imported;
  }

  if (
    (isCredentialFieldKey(keyHint) || isCredentialHeaderName(keyHint))
    && isBlankSecretValue(imported)
    && hasRestorableSecretValue(existing)
  ) {
    return deepCloneValue(existing);
  }

  return deepCloneValue(imported);
}

function importProfilePresetsAndFields(
  target: MutableSettingsDraft['profiles'][string],
  rawProfile: Readonly<Record<string, unknown>>,
  preserveExistingKeys: boolean,
  warnings: string[],
  label: string,
): number {
  let importedPresets = 0;

  if (Array.isArray(rawProfile['apiPresets'])) {
    const existingById = new Map<string, ApiPresetConfig>();
    const existingByName = new Map<string, ApiPresetConfig>();
    for (const existing of target.apiPresets) {
      existingById.set(existing.id, existing);
      if (existing.name && !existingByName.has(existing.name)) {
        existingByName.set(existing.name, existing);
      }
    }

    for (let i = 0; i < rawProfile['apiPresets'].length; i += 1) {
      const rawPreset = rawProfile['apiPresets'][i];
      if (!isPlainRecord(rawPreset)) {
        warnings.push(`Skipped invalid API preset at ${label}.apiPresets[${i}].`);
        continue;
      }
      let normalized = normalizeApiPreset(rawPreset, `preset_${i + 1}`);
      // Never let two distinct presets collapse onto one generated ID (e.g.
      // non-ASCII names). An explicitly imported ID matching an existing
      // preset is a rename/update of that preset, not a collision.
      const hasExplicitId = typeof rawPreset['id'] === 'string' && rawPreset['id'].trim() !== '';
      const idCollision = target.apiPresets.find(p => p.id === normalized.id);
      if (!hasExplicitId && idCollision && idCollision.name !== normalized.name) {
        normalized = { ...normalized, id: makeUniqueApiPresetId(target.apiPresets, normalized.id) };
      }
      if (preserveExistingKeys) {
        const existing = existingById.get(normalized.id) ?? existingByName.get(normalized.name);
        if (existing) {
          const mergedHeaders: Record<string, string> = { ...normalized.customHeaders };
          for (const [headerKey, headerValue] of Object.entries(existing.customHeaders)) {
            if (!isCredentialHeaderName(headerKey)) continue;
            const presentKey = Object.keys(mergedHeaders).find(
              key => key.toLowerCase() === headerKey.toLowerCase() && mergedHeaders[key],
            );
            if (!presentKey) {
              mergedHeaders[headerKey] = headerValue;
            }
          }
          const restoredRequestHeadersRaw =
            normalized.requestHeadersRaw !== undefined
            && existing.requestHeadersRaw !== undefined
            && scrubHeaderText(existing.requestHeadersRaw) === normalized.requestHeadersRaw
              ? existing.requestHeadersRaw
              : normalized.requestHeadersRaw;
          const restoredBodyParams =
            normalized.bodyParams !== undefined
            && existing.bodyParams !== undefined
            && scrubBodyText(existing.bodyParams) === normalized.bodyParams
              ? existing.bodyParams
              : normalized.bodyParams;
          normalized = {
            ...normalized,
            apiKey: normalized.apiKey || existing.apiKey,
            customHeaders: mergedHeaders,
            ...(restoredRequestHeadersRaw !== undefined
              ? { requestHeadersRaw: restoredRequestHeadersRaw }
              : existing.requestHeadersRaw !== undefined
                ? { requestHeadersRaw: existing.requestHeadersRaw }
                : {}),
            ...(restoredBodyParams !== undefined ? { bodyParams: restoredBodyParams } : {}),
            ...(normalized.topP !== undefined || existing.topP === undefined
              ? {}
              : { topP: existing.topP }),
          };
        }
      }
      upsertApiPresetInProfile(target, normalized);
      importedPresets += 1;
    }
  }

  if (typeof rawProfile['activeApiPresetId'] === 'string') {
    const candidate = rawProfile['activeApiPresetId'].trim();
    if (!candidate) {
      target.activeApiPresetId = '';
    } else {
      const matched = findApiPresetByIdOrName(target.apiPresets, candidate);
      if (matched) {
        target.activeApiPresetId = matched.id;
      } else {
        warnings.push(`Ignored unknown activeApiPresetId "${candidate}" in ${label}.`);
      }
    }
  }

  if (isPlainRecord(rawProfile['featurePresetIds'])) {
    for (const [role, id] of Object.entries(rawProfile['featurePresetIds'])) {
      if (!isFeaturePresetRole(role)) continue;
      if (typeof id === 'string' && id.trim()) {
        target.featurePresetIds[role as FeaturePresetRole] = id.trim();
      } else if (id === null || typeof id === 'string') {
        // Explicit empty/null means "unbind this role" on import.
        delete target.featurePresetIds[role as FeaturePresetRole];
      }
    }
  }

  if (isPlainRecord(rawProfile['autoFill'])) {
    target.autoFill = readAutoFillFromRecord(rawProfile['autoFill'], target.autoFill);
  }

  if (typeof rawProfile['activeTemplatePresetName'] === 'string') {
    target.activeTemplatePresetName = rawProfile['activeTemplatePresetName'].trim();
  }

  if (isPlainRecord(rawProfile['tableUpdateLocks'])) {
    const nextLocks: Record<string, Record<string, TableLockBucket>> = deepCloneValue(
      target.tableUpdateLocks,
    );
    for (const [scopeKey, sheetMap] of Object.entries(rawProfile['tableUpdateLocks'])) {
      if (!isPlainRecord(sheetMap)) continue;
      const normalizedSheetMap = nextLocks[scopeKey] ?? {};
      for (const [sheetKey, rawBucket] of Object.entries(sheetMap)) {
        const bucket = normalizeTableLockBucket(rawBucket);
        if (bucket) {
          normalizedSheetMap[sheetKey] = bucket;
        }
      }
      nextLocks[scopeKey] = normalizedSheetMap;
    }
    target.tableUpdateLocks = nextLocks;
  }

  if (isPlainRecord(rawProfile['specialIndexLocks'])) {
    for (const [key, value] of Object.entries(rawProfile['specialIndexLocks'])) {
      if (typeof value === 'boolean') {
        target.specialIndexLocks[key] = value;
      } else if (isPlainRecord(value)) {
        const inner: Record<string, boolean> = {};
        for (const [sheetKey, locked] of Object.entries(value)) {
          if (typeof locked === 'boolean') {
            inner[sheetKey] = locked;
          }
        }
        if (Object.keys(inner).length > 0) {
          target.specialIndexLocks[key] = inner;
        }
      }
    }
  }

  if (isPlainRecord(rawProfile['sections'])) {
    for (const [key, value] of Object.entries(rawProfile['sections'])) {
      // A redacted bundle must never blank secrets stored inside sections
      // (decision-recall keys, support-assistant key, decision-gate key,
      // legacy `apiConfig.apiKey`, ...): restore them from the current draft.
      target.sections[key] =
        preserveExistingKeys && Object.prototype.hasOwnProperty.call(target.sections, key)
          ? restoreSecretsFromExisting(target.sections[key], value, key)
          : deepCloneValue(value);
    }
  }

  return importedPresets;
}

// ─── Legacy `d681465c` combined settings bundles ────────────────────────────
//
// The pre-rewrite combined export (`combined-settings-transfer.ts`) used a
// flat shape that is NOT the v3 `udb_v3_combined_settings` format:
//   { prompt, template, deleteStartFloor, deleteEndFloor }
// where `prompt` is the `charCardPrompt` segment array, `template` is the
// global table-template object, and the floors are the data-deletion range
// (`settings.deleteStartFloor` / `deleteEndFloor`). Older backups may carry
// the segment/template fields under the `promptGroup` / `tableTemplate`
// aliases, a `templateAssistantPromptSegments` field, or a
// `retainRecentLayers` value. These bundles must import completely into the
// active profile instead of being silently ignored (0 presets, 0 warnings).

const LEGACY_PROMPT_KEYS: readonly string[] = ['prompt', 'promptGroup', 'charCardPrompt', 'promptSegments'];
const LEGACY_TEMPLATE_KEYS: readonly string[] = ['template', 'tableTemplate', 'templateData'];
const LEGACY_COMBINED_KEYS: readonly string[] = [
  ...LEGACY_PROMPT_KEYS,
  ...LEGACY_TEMPLATE_KEYS,
  'templateAssistantPromptSegments',
  'deleteStartFloor',
  'deleteEndFloor',
  'retainRecentLayers',
];

export interface LegacyCombinedSettingsPlan {
  readonly promptSegments: readonly unknown[];
  readonly templateAssistantPromptSegments?: readonly Record<string, unknown>[];
  readonly hasDeleteRange: boolean;
  readonly deleteStartFloor: number | null;
  readonly deleteEndFloor: number | null;
  readonly retainRecentLayers?: number;
  readonly templateJson: string;
}

export interface ParseLegacyCombinedSettingsResult {
  readonly detected: boolean;
  readonly plan: LegacyCombinedSettingsPlan | null;
  readonly error: string | null;
}

function readFirstPresentKey(
  record: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): { readonly key: string; readonly value: unknown } | null {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined) {
      return { key, value: record[key] };
    }
  }
  return null;
}

/** Baseline `normalizeAssistantPromptRoleForImport_ACU` role mapping. */
function normalizeLegacyAssistantPromptRole(raw: unknown): string {
  const role = typeof raw === 'string' ? raw.trim() : '';
  if (role === 'assistant') return 'assistant';
  const upper = role.toUpperCase();
  if (upper === 'SYSTEM') return 'SYSTEM';
  if (upper === 'USER') return 'USER';
  if (upper === 'ASSISTANT') return 'assistant';
  return 'SYSTEM';
}

/**
 * Baseline `normalizeAssistantPromptSegmentsForImport_ACU`: maps segments to
 * `{role, content, deletable, pinned}` and drops segments with empty content.
 */
function normalizeLegacyAssistantPromptSegments(input: readonly unknown[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const item of input) {
    if (!isPlainRecord(item)) continue;
    const rawContent = item['content'];
    const content = typeof rawContent === 'string' ? rawContent : String(rawContent ?? '');
    if (!content.trim()) continue;
    out.push({
      role: normalizeLegacyAssistantPromptRole(item['role']),
      content,
      deletable: item['deletable'] !== false,
      pinned: item['pinned'] === true,
    });
  }
  return out;
}

/**
 * Floor normalization matching the v2 data-management reader (`<= 0` / empty /
 * non-numeric -> null). Structurally wrong types (boolean/object/array) are
 * 'invalid' so the whole legacy import can roll back atomically.
 */
function normalizeLegacyDeleteFloor(raw: unknown): number | null | 'invalid' {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'boolean' || Array.isArray(raw) || isPlainRecord(raw)) return 'invalid';
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.floor(num);
}

function normalizeLegacyRetainRecentLayers(raw: unknown): number | null | 'invalid' {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'boolean' || Array.isArray(raw) || isPlainRecord(raw)) return 'invalid';
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.floor(num);
}

/**
 * Detects and validates a legacy `d681465c` combined settings bundle without
 * touching any draft (validation-first, so callers can roll back atomically:
 * an invalid legacy bundle must not leave a half-applied import behind).
 */
export function parseLegacyCombinedSettingsBundle(
  bundle: unknown,
): ParseLegacyCombinedSettingsResult {
  if (!isPlainRecord(bundle)) {
    return { detected: false, plan: null, error: null };
  }
  const detected = LEGACY_COMBINED_KEYS.some(key =>
    Object.prototype.hasOwnProperty.call(bundle, key),
  );
  if (!detected) {
    return { detected: false, plan: null, error: null };
  }

  const invalid = (message: string): ParseLegacyCombinedSettingsResult => ({
    detected: true,
    plan: null,
    error: `Invalid legacy combined settings bundle: ${message} Nothing was imported.`,
  });

  // Prompt segments (`prompt` in the master export; `charCardPrompt` is stored
  // verbatim there, so records are preserved as-is).
  const promptField = readFirstPresentKey(bundle, LEGACY_PROMPT_KEYS);
  if (!promptField) {
    return invalid('missing prompt segments ("prompt" / "promptGroup" / "charCardPrompt").');
  }
  let promptSegments: unknown[];
  if (Array.isArray(promptField.value)) {
    promptSegments = [];
    for (const item of promptField.value) {
      if (typeof item === 'string') {
        promptSegments.push({ role: 'USER', content: item });
      } else if (isPlainRecord(item)) {
        promptSegments.push(deepCloneValue(item));
      } else {
        return invalid(`"${promptField.key}" segment entries must be objects or strings.`);
      }
    }
  } else if (typeof promptField.value === 'string' && promptField.value.trim()) {
    // Master export conversion for string prompts: a single USER segment.
    promptSegments = [{ role: 'USER', content: promptField.value }];
  } else {
    return invalid(`"${promptField.key}" must be an array of prompt segments.`);
  }

  // Table template (global template object in the master export).
  const templateField = readFirstPresentKey(bundle, LEGACY_TEMPLATE_KEYS);
  if (!templateField) {
    return invalid('missing table template ("template" / "tableTemplate").');
  }
  let templateJson: string;
  if (isPlainRecord(templateField.value)) {
    if (Object.keys(templateField.value).length === 0) {
      return invalid(`"${templateField.key}" must be a non-empty template object.`);
    }
    try {
      templateJson = JSON.stringify(deepCloneValue(templateField.value));
    } catch {
      return invalid(`"${templateField.key}" could not be serialized as a template.`);
    }
  } else if (typeof templateField.value === 'string' && templateField.value.trim()) {
    const unwrapped = unwrapTemplateJsonString(templateField.value);
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(unwrapped) as unknown;
    } catch {
      parsed = null;
    }
    if (!isPlainRecord(parsed) || Object.keys(parsed).length === 0) {
      return invalid(`"${templateField.key}" must be a template object or a JSON string encoding one.`);
    }
    templateJson = JSON.stringify(parsed);
  } else {
    return invalid(`"${templateField.key}" must be a non-empty template object.`);
  }

  // Optional template-assistant prompt segments (normalized like master).
  let templateAssistantPromptSegments: Record<string, unknown>[] | undefined;
  if (Object.prototype.hasOwnProperty.call(bundle, 'templateAssistantPromptSegments')) {
    const rawAssistant = bundle['templateAssistantPromptSegments'];
    if (!Array.isArray(rawAssistant)) {
      return invalid('"templateAssistantPromptSegments" must be an array when present.');
    }
    templateAssistantPromptSegments = normalizeLegacyAssistantPromptSegments(rawAssistant);
  }

  // Optional deletion floor range: master sets BOTH floors (`value || null`)
  // whenever either field is present.
  const hasDeleteRange =
    Object.prototype.hasOwnProperty.call(bundle, 'deleteStartFloor') ||
    Object.prototype.hasOwnProperty.call(bundle, 'deleteEndFloor');
  let deleteStartFloor: number | null = null;
  let deleteEndFloor: number | null = null;
  if (hasDeleteRange) {
    const start = normalizeLegacyDeleteFloor(bundle['deleteStartFloor']);
    const end = normalizeLegacyDeleteFloor(bundle['deleteEndFloor']);
    if (start === 'invalid' || end === 'invalid') {
      return invalid('"deleteStartFloor" / "deleteEndFloor" must be positive floor numbers or null.');
    }
    deleteStartFloor = start;
    deleteEndFloor = end;
  }

  // Optional retain-recent-layers setting (mirrored top-level + dataManagement).
  let retainRecentLayers: number | undefined;
  if (Object.prototype.hasOwnProperty.call(bundle, 'retainRecentLayers')) {
    const retain = normalizeLegacyRetainRecentLayers(bundle['retainRecentLayers']);
    if (retain === 'invalid') {
      return invalid('"retainRecentLayers" must be a non-negative number.');
    }
    if (retain !== null) {
      retainRecentLayers = retain;
    }
  }

  const plan: LegacyCombinedSettingsPlan = {
    promptSegments,
    ...(templateAssistantPromptSegments !== undefined
      ? { templateAssistantPromptSegments }
      : {}),
    hasDeleteRange,
    deleteStartFloor,
    deleteEndFloor,
    ...(retainRecentLayers !== undefined ? { retainRecentLayers } : {}),
    templateJson,
  };
  return { detected: true, plan, error: null };
}

/** True when `bundle` carries legacy `d681465c` combined-settings fields. */
export function isLegacyCombinedSettingsBundle(bundle: unknown): boolean {
  return parseLegacyCombinedSettingsBundle(bundle).detected;
}

function applyLegacyCombinedSettingsPlan(
  draft: MutableSettingsDraft,
  plan: LegacyCombinedSettingsPlan,
): void {
  const activeCode = normalizeIsolationCode(draft.globalMeta.activeIsolationCode);
  const targetCode = isReservedIsolationCode(activeCode) ? '' : activeCode;
  if (!draft.profiles[targetCode]) {
    draft.profiles[targetCode] = createMutableProfileDraft();
  }
  const target = draft.profiles[targetCode]!;
  const sections = target.sections;

  sections['charCardPrompt'] = deepCloneValue(plan.promptSegments);
  if (plan.templateAssistantPromptSegments !== undefined) {
    sections['templateAssistantPromptSegments'] = deepCloneValue(
      plan.templateAssistantPromptSegments,
    );
  }

  if (plan.hasDeleteRange || plan.retainRecentLayers !== undefined) {
    const existingDm = isPlainRecord(sections['dataManagement'])
      ? sections['dataManagement']
      : {};
    const nextDm: Record<string, unknown> = { ...existingDm };
    if (plan.hasDeleteRange) {
      // Canonical vNext location is `dataManagement.*`; the top-level mirror
      // is the fallback reader location (and where master stored them).
      nextDm['deleteStartFloor'] = plan.deleteStartFloor;
      nextDm['deleteEndFloor'] = plan.deleteEndFloor;
      sections['deleteStartFloor'] = plan.deleteStartFloor;
      sections['deleteEndFloor'] = plan.deleteEndFloor;
    }
    if (plan.retainRecentLayers !== undefined) {
      nextDm['retainRecentLayers'] = plan.retainRecentLayers;
      sections['retainRecentLayers'] = plan.retainRecentLayers;
    }
    sections['dataManagement'] = nextDm;
  }

  // Master applies the template to the global scope, which is the active
  // profile's custom template slot in vNext (`customTemplates[activeCode]`).
  draft.customTemplates[targetCode] = plan.templateJson;
}

/**
 * Imports a combined settings bundle into a mutable settings draft, reporting
 * imported counts and non-fatal warnings.
 */
export function importCombinedSettingsBundle(
  draft: MutableSettingsDraft,
  bundle: unknown,
): ImportCombinedSettingsResult {
  const warnings: string[] = [];
  if (!isPlainRecord(bundle)) {
    warnings.push('Settings bundle must be a plain object.');
    return { importedPresets: 0, importedTemplates: 0, warnings };
  }

  // Legacy `d681465c` combined bundles are validated BEFORE any mutation so
  // an invalid one rolls back atomically (master semantics: validate -> write
  // settings -> apply template, with full rollback on failure) instead of
  // leaving a half-applied import or silently doing nothing.
  const legacy = parseLegacyCombinedSettingsBundle(bundle);
  if (legacy.detected && legacy.error) {
    warnings.push(legacy.error);
    return { importedPresets: 0, importedTemplates: 0, warnings };
  }

  // Conservative: only a bundle explicitly flagged `apiKeysIncluded: true`
  // may overwrite existing keys with empty values; missing/false preserves them.
  const preserveExistingKeys = bundle['apiKeysIncluded'] !== true;
  let importedPresets = 0;
  let importedTemplates = 0;
  let recognized = false;

  if (isPlainRecord(bundle['globalMeta'])) {
    recognized = true;
    const gm = bundle['globalMeta'];
    if (typeof gm['summaryVectorIndexModeGlobal'] === 'boolean') {
      draft.globalMeta.summaryVectorIndexModeGlobal = gm['summaryVectorIndexModeGlobal'];
    }
    if (typeof gm['plotEnabledGlobal'] === 'boolean') {
      draft.globalMeta.plotEnabledGlobal = gm['plotEnabledGlobal'];
    }
    if (gm['vectorMemoryConfigGlobal'] === null) {
      draft.globalMeta.vectorMemoryConfigGlobal = null;
    } else if (isPlainRecord(gm['vectorMemoryConfigGlobal'])) {
      const existingVector = draft.globalMeta.vectorMemoryConfigGlobal;
      draft.globalMeta.vectorMemoryConfigGlobal =
        preserveExistingKeys && isPlainRecord(existingVector)
          ? restoreSecretsFromExisting(existingVector, gm['vectorMemoryConfigGlobal'], 'vectorMemoryConfigGlobal') as Record<string, unknown>
          : deepCloneValue(gm['vectorMemoryConfigGlobal']) as Record<string, unknown>;
    }
    if (Array.isArray(gm['isolationCodeList'])) {
      const merged = new Set<string>(draft.globalMeta.isolationCodeList);
      for (const rawCode of gm['isolationCodeList']) {
        const normalized = normalizeIsolationCode(rawCode);
        if (!normalized) continue;
        if (isReservedIsolationCode(normalized)) {
          warnings.push(`Skipped reserved isolation code "${normalized}" in globalMeta.isolationCodeList.`);
          continue;
        }
        merged.add(normalized);
      }
      draft.globalMeta.isolationCodeList = Array.from(merged);
    }
  }

  if (isPlainRecord(bundle['profiles'])) {
    recognized = true;
    for (const [rawCode, rawProfile] of Object.entries(bundle['profiles'])) {
      const code = normalizeIsolationCode(rawCode);
      if (isReservedIsolationCode(code)) {
        warnings.push(`Skipped reserved profile isolation code "${code}".`);
        continue;
      }
      if (!isPlainRecord(rawProfile)) {
        warnings.push(`Skipped invalid profile payload for isolation code "${code || '__default__'}".`);
        continue;
      }
      if (!draft.profiles[code]) {
        draft.profiles[code] = createMutableProfileDraft();
      }
      importedPresets += importProfilePresetsAndFields(
        draft.profiles[code]!,
        rawProfile,
        preserveExistingKeys,
        warnings,
        `profiles["${code}"]`,
      );
    }
  } else if (Array.isArray(bundle['apiPresets'])) {
    recognized = true;
    const activeCode = normalizeIsolationCode(draft.globalMeta.activeIsolationCode);
    const targetCode = isReservedIsolationCode(activeCode) ? '' : activeCode;
    if (!draft.profiles[targetCode]) {
      draft.profiles[targetCode] = createMutableProfileDraft();
    }
    importedPresets += importProfilePresetsAndFields(
      draft.profiles[targetCode]!,
      bundle,
      preserveExistingKeys,
      warnings,
      'root',
    );
  }

  if (isPlainRecord(bundle['templatePresets'])) {
    recognized = true;
    for (const [key, rawPreset] of Object.entries(bundle['templatePresets'])) {
      const normalized = normalizeTemplatePreset(rawPreset, key);
      if (!normalized) {
        warnings.push(`Skipped invalid template preset "${key}".`);
        continue;
      }
      draft.templatePresets[normalized.name] = normalized;
      importedTemplates += 1;
    }
  }

  if (isPlainRecord(bundle['customTemplates'])) {
    recognized = true;
    for (const [rawCode, rawTemplate] of Object.entries(bundle['customTemplates'])) {
      const code = normalizeIsolationCode(rawCode);
      if (isReservedIsolationCode(code)) {
        warnings.push(`Skipped reserved customTemplates slot "${code}".`);
        continue;
      }
      if (typeof rawTemplate !== 'string') {
        warnings.push(`Skipped non-string custom template for slot "${code || '__default__'}".`);
        continue;
      }
      draft.customTemplates[code] = rawTemplate;
    }
  }

  // Legacy combined fields apply last so they win over any sections carried
  // by a mixed modern bundle for the active profile.
  if (legacy.detected && legacy.plan) {
    applyLegacyCombinedSettingsPlan(draft, legacy.plan);
    importedTemplates += 1;
    recognized = true;
  }

  if (!recognized) {
    warnings.push(
      'Unrecognized settings bundle: no recognizable settings fields (profiles, apiPresets, '
      + 'templatePresets, customTemplates, globalMeta, or legacy prompt/template) were found; nothing was imported.',
    );
  }

  return { importedPresets, importedTemplates, warnings };
}
