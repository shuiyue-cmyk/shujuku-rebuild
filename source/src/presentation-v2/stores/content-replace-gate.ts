import {
  getUiBridge,
  getUiLogger,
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

function writeSectionPatch(patch: Record<string, unknown>): Promise<boolean> {
  const previous: Record<string, unknown> = {};
  for (const key of Object.keys(patch)) previous[key] = memoryFallback[key];
  Object.assign(memoryFallback, patch);
  if (!getUiBridge()) return Promise.resolve(true);
  return writeSectionToSettings<Record<string, unknown>>(
    SECTION_KEY,
    current => ({ ...(current && typeof current === 'object' && !Array.isArray(current) ? current : {}), ...patch }),
    {},
  ).then(ok => {
    if (!ok) {
      // Never swallow a failed write: roll the in-memory fallback back to the
      // pre-patch values and leave a diagnosable trace. The bridge already
      // drops its optimistic overlay, so persisted reads stay truthful.
      for (const key of Object.keys(patch)) {
        if (previous[key] === undefined) delete memoryFallback[key];
        else memoryFallback[key] = previous[key];
      }
      getUiLogger().warn('[ACU-V2] 保存正文替换启用偏好失败，已回滚内存值。');
    }
    return ok;
  });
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

/**
 * Synchronously records the intended preference (router-store consumes the
 * return value synchronously). Persistence is async underneath; failures
 * roll back the fallback and log — callers that can await should prefer
 * {@link setContentReplaceEnabledBySettingsAsync}.
 */
export function setContentReplaceEnabledBySettings(enabled: boolean): boolean {
  const next = enabled === true;
  void writeSectionPatch({
    enabledSwitchTouched: true,
    enabledPreference: next,
    enabled: next,
  });
  return next;
}

export async function setContentReplaceEnabledBySettingsAsync(enabled: boolean): Promise<boolean> {
  const next = enabled === true;
  const ok = await writeSectionPatch({
    enabledSwitchTouched: true,
    enabledPreference: next,
    enabled: next,
  });
  return ok ? next : readUserEnabledPreference(readSectionObject());
}

export function syncContentReplaceAvailability(): boolean {
  const cfg = readSectionObject();
  const enabled = readUserEnabledPreference(cfg);
  if (cfg['enabled'] !== enabled) {
    void writeSectionPatch({ enabled });
  }
  return enabled;
}
