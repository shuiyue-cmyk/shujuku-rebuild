/**
 * domain/settings/index.ts — Public barrel exports for the vnext Settings &
 * Presets domain.
 */

export {
  GLOBAL_META_VERSION,
  MAX_ISOLATION_CODE_HISTORY,
  PROFILE_SETTINGS_VERSION,
  SETTINGS_SNAPSHOT_VERSION,
  VALID_SCOPE_GUARD_TARGETS,
  createDefaultApiPreset,
  createDefaultAutoFillSettings,
  createDefaultExtraPromptsConfig,
  createDefaultGlobalMeta,
  createDefaultProfileSettings,
  createDefaultSettingsSnapshot,
  isReservedIsolationCode,
  normalizeApiProtocol,
  normalizeIsolationCode,
  normalizeReasoningEffort,
} from './defaults';

export {
  FEATURE_PRESET_ROLES,
  deleteApiPresetInProfile,
  isFeaturePresetRole,
  normalizeApiPreset,
  normalizeExtraPromptsConfig,
  resolveEffectiveApiPreset,
  upsertApiPresetInProfile,
  validateHttpEndpoint,
  type MutableProfileDraft,
} from './api-preset-manager';

export {
  DEFAULT_TABLE_TEMPLATE_JSON,
  DEFAULT_TABLE_TEMPLATE_OBJECT,
  getDefaultTableTemplateJson,
} from './default-table-template';

export {
  COMBINED_SETTINGS_BUNDLE_FORMAT,
  exportCombinedSettingsBundle,
  importCombinedSettingsBundle,
  normalizeTemplatePreset,
  resolveActiveTemplateJson,
  unwrapTemplateJsonString,
  type ExportCombinedSettingsOptions,
  type ImportCombinedSettingsResult,
} from './template-preset-manager';

export {
  SettingsDomainService,
  type SettingsDomainServiceOptions,
} from './settings-domain';
