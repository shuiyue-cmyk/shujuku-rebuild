import { settings_ACU } from '../../service/runtime/state-manager';

function ensureContentReplaceSettings(): Record<string, any> {
  if (!settings_ACU.contentOptimizationSettings || typeof settings_ACU.contentOptimizationSettings !== 'object') {
    settings_ACU.contentOptimizationSettings = {};
  }
  return settings_ACU.contentOptimizationSettings as Record<string, any>;
}

function readUserEnabledPreference(cfg: Record<string, any>): boolean {
  if (cfg.enabledSwitchTouched !== true) return cfg.enabled === true;
  return cfg.enabledPreference === true;
}

export function isContentReplaceEnabledBySettings(): boolean {
  return settings_ACU?.contentOptimizationSettings?.enabled === true;
}

export function setContentReplaceEnabledBySettings(enabled: boolean): boolean {
  const cfg = ensureContentReplaceSettings();
  cfg.enabledSwitchTouched = true;
  cfg.enabledPreference = enabled === true;
  cfg.enabled = cfg.enabledPreference === true;
  return cfg.enabled === true;
}

export function syncContentReplaceAvailability(): boolean {
  const cfg = ensureContentReplaceSettings();
  cfg.enabled = readUserEnabledPreference(cfg);
  return cfg.enabled;
}
