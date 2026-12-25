import {
  getUiBridge,
  readSectionFromSettings,
  writeSectionToSettings,
} from '../../ui-bridge';

const SECTION_KEY = 'contentOptimizationSettings';

const memoryFallback: Record<string, unknown> = {};

function readSectionObject(): Record<string, unknown> {
  if (!getUiBridge()) {
    return memoryFallback;
  }
  const raw = readSectionFromSettings<unknown>(SECTION_KEY, undefined);
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return { ...(raw as Record<string, unknown>) };
  }
  return {};
}

function writeSectionPatch(patch: Record<string, unknown>): void {
  Object.assign(memoryFallback, patch);
  if (!getUiBridge()) return;
  void writeSectionToSettings<Record<string, unknown>>(
    SECTION_KEY,
    current => ({ ...(current && typeof current === 'object' && !Array.isArray(current) ? current : {}), ...patch }),
    {},
  );
}

/**
 * 读取用户的启用偏好。未通过 v2 开关登记过偏好时回退到 legacy enabled 值：
 * 早期版本只写 enabled 不写偏好字段，功能转正后这些用户的已启用状态必须被尊重。
 */
function readUserEnabledPreference(cfg: Record<string, unknown>): boolean {
  if (cfg['enabledSwitchTouched'] !== true) return cfg['enabled'] === true;
  return cfg['enabledPreference'] === true;
}

export function isContentReplaceEnabledBySettings(): boolean {
  const cfg = readSectionObject();
  return cfg['enabled'] === true;
}

export function setContentReplaceEnabledBySettings(enabled: boolean): boolean {
  const next = enabled === true;
  writeSectionPatch({
    enabledSwitchTouched: true,
    enabledPreference: next,
    enabled: next,
  });
  return next;
}

export function syncContentReplaceAvailability(): boolean {
  const cfg = readSectionObject();
  const enabled = readUserEnabledPreference(cfg);
  if (cfg['enabled'] !== enabled) {
    writeSectionPatch({ enabled });
  }
  return enabled;
}
