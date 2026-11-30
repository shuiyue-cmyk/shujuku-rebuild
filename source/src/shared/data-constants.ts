
import { SCRIPT_ID_PREFIX_ACU } from './constants';

export const STORAGE_KEY_CUSTOM_TEMPLATE_ACU = `${SCRIPT_ID_PREFIX_ACU}_customTemplate`;
export const STORAGE_KEY_ALL_SETTINGS_ACU = `${SCRIPT_ID_PREFIX_ACU}_allSettings_v2`;
export const STORAGE_KEY_GLOBAL_META_ACU = `${SCRIPT_ID_PREFIX_ACU}_globalMeta_v1`;
export const STORAGE_KEY_PROFILE_PREFIX_ACU = `${SCRIPT_ID_PREFIX_ACU}_profile_v1`;
export const STORAGE_KEY_TEMPLATE_PRESETS_ACU = `${SCRIPT_ID_PREFIX_ACU}_templatePresets_v1`;
export const STORAGE_KEY_PLOT_SETTINGS_ACU = `${SCRIPT_ID_PREFIX_ACU}_plotSettings`;

export const DEFAULT_ISOLATION_SLOT_ACU = '__default__';

export function normalizeIsolationCode_ACU(code: string): string {
  return (typeof code === 'string') ? code.trim() : '';
}

export const RESERVED_ISOLATION_CODE_MESSAGE_ACU = '「default」与「__default__」是默认数据的保留名，不能用作隔离标识，请换一个名字。';

export function isReservedIsolationCode_ACU(code: string): boolean {
  const normalized = normalizeIsolationCode_ACU(code);
  if (normalized.toLowerCase() === 'default') return true;
  return !!normalized && getIsolationSlot_ACU(normalized) === DEFAULT_ISOLATION_SLOT_ACU;
}

export function getIsolationSlot_ACU(code: string): string {
  const c = normalizeIsolationCode_ACU(code);
  return c ? encodeURIComponent(c) : DEFAULT_ISOLATION_SLOT_ACU;
}

export function getProfileSettingsKey_ACU(code: string): string {
  return `${STORAGE_KEY_PROFILE_PREFIX_ACU}__${getIsolationSlot_ACU(code)}__settings`;
}

export function getProfileTemplateKey_ACU(code: string): string {
  return `${STORAGE_KEY_PROFILE_PREFIX_ACU}__${getIsolationSlot_ACU(code)}__template`;
}
