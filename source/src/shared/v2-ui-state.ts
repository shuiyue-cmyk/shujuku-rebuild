export const ACU_V2_STORAGE_KEY = 'acu_v2_ui_state';
export const ACU_V2_DEV_OPTIONS_SECTION_KEY = 'devOptions';
export const WARN_LOG_ENABLED_KEY = 'warnLogEnabled';
export const SCOPE_GUARD_PROMPT_KEY = 'scopeGuardPrompt';
export const SCOPE_GUARD_TARGETS_KEY = 'scopeGuardTargets';
export const EXTRA_PROMPTS_KEY = 'extraPrompts';

function readDevOptionValue(key: string): unknown {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return undefined;
    const raw = window.localStorage.getItem(ACU_V2_STORAGE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return undefined;
    const devOptions = (parsed as Record<string, unknown>)[ACU_V2_DEV_OPTIONS_SECTION_KEY];
    if (!devOptions || typeof devOptions !== 'object') return undefined;
    return (devOptions as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function readDevOptionFlag(key: string): boolean {
  return readDevOptionValue(key) === true;
}

export function readScopeGuardTargets(): Record<string, unknown> {
  const raw = readDevOptionValue(SCOPE_GUARD_TARGETS_KEY);
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : {};
}

export function readExtraPromptSelection(): Record<string, unknown> {
  const raw = readDevOptionValue(EXTRA_PROMPTS_KEY);
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : {};
}

export function readWarnLogEnabled(): boolean {
  return readDevOptionFlag(WARN_LOG_ENABLED_KEY);
}

export function readScopeGuardPromptEnabled(): boolean {
  return readDevOptionFlag(SCOPE_GUARD_PROMPT_KEY);
}
