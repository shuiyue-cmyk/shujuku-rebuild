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
  isDiscardUnauthorizedTableEditsEnabled,
  isReservedIsolationCode,
  normalizeApiProtocol,
  normalizeIsolationCode,
  normalizePromptPostProcessing,
  normalizeReasoningEffort,
} from './defaults';

export {
  FEATURE_PRESET_ROLES,
  buildLegacyApiConfigMirror,
  clearApiPresetReferenceInVectorConfig,
  clearApiPresetReferencesInSections,
  deleteApiPresetInProfile,
  findApiPresetByIdOrName,
  generateApiPresetIdFromName,
  isFeaturePresetRole,
  makeUniqueApiPresetId,
  normalizeApiPreset,
  normalizeExtraPromptsConfig,
  readChatBoundPresetRef,
  renameApiPresetInProfile,
  renameApiPresetReferenceInVectorConfig,
  renameApiPresetReferencesInSections,
  resolveChatBoundApiPreset,
  resolveDefaultApiPreset,
  resolveEffectiveApiPreset,
  resolveEffectiveApiPresetForChat,
  setDefaultApiPresetInProfile,
  upsertApiPresetInProfile,
  validateHttpEndpoint,
  type DeleteApiPresetResult,
  type MutableProfileDraft,
  type RenameApiPresetResult,
  type ResolveEffectiveApiPresetOptions,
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
  redactSecretsDeep,
  resolveActiveTemplateJson,
  scrubHeaderText,
  unwrapTemplateJsonString,
  type ExportCombinedSettingsOptions,
  type ImportCombinedSettingsResult,
} from './template-preset-manager';

export {
  LEGACY_AUTO_HEAL_MARKER_KEY,
  LEGACY_AUTO_HEAL_VERSION,
  SettingsDomainService,
  type SettingsDomainServiceOptions,
} from './settings-domain';
