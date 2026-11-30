
import { settings_ACU } from '../runtime/state-manager';
import { saveSettings_ACU, type SaveSettingsResult_ACU } from './settings-service';
import { getCurrentStorageMode } from '../table/storage-mode';
import {
  DEFAULT_CHAR_CARD_PROMPT_ACU,
  DEFAULT_CHAR_CARD_PROMPT_SQL_ACU,
  DEFAULT_MERGE_SUMMARY_PROMPT_ACU,
  DEFAULT_MERGE_SUMMARY_PROMPT_SQL_ACU,
} from '../../shared/defaults-json.js';
import { DEFAULT_AUTO_UPDATE_FREQUENCY_ACU, DEFAULT_AUTO_UPDATE_THRESHOLD_ACU, DEFAULT_AUTO_UPDATE_TOKEN_THRESHOLD_ACU, DEFAULT_TABLE_FILL_MIN_RESPONSE_LENGTH_ACU } from '../../shared/defaults';
import { normalizeExcludeRules_ACU, normalizeExtractRules_ACU, normalizeNonNegativeInteger_ACU, normalizePositiveInteger_ACU } from '../../shared/utils';


export interface SettingsWriteResult_ACU {
  ok: boolean;
  code: 'ok' | 'invalid_input' | 'save_failed' | 'settings_loading';
  changed: boolean;
  saveResult?: SaveSettingsResult_ACU;
  message?: string;
}


export type SettingsSnapshot_ACU = Record<string, unknown>;

export function snapshotSettingsFields_ACU(fields: string[]): SettingsSnapshot_ACU {
  const snapshot: SettingsSnapshot_ACU = {};
  for (const field of fields) {
    const value = (settings_ACU as Record<string, unknown>)[field];
    snapshot[field] =
      value && typeof value === 'object'
        ? JSON.parse(JSON.stringify(value))
        : value;
  }
  return snapshot;
}

export function restoreSettingsFields_ACU(snapshot: SettingsSnapshot_ACU): void {
  for (const [field, value] of Object.entries(snapshot)) {
    (settings_ACU as Record<string, unknown>)[field] =
      value && typeof value === 'object'
        ? JSON.parse(JSON.stringify(value))
        : value;
  }
}

export function withSettingsWrite_ACU(
  fields: string[],
  mutate: () => void,
  options: { message?: string } = {},
): SettingsWriteResult_ACU {
  const snapshot = snapshotSettingsFields_ACU(fields);
  let mutated = false;
  try {
    mutate();
    mutated = true;
  } catch (e) {
    restoreSettingsFields_ACU(snapshot);
    return {
      ok: false,
      code: 'invalid_input',
      changed: false,
      message: options.message || '设置写入失败：输入无效。',
    };
  }
  let saveResult;
  try {
    saveResult = saveSettings_ACU();
  } catch (e) {
    restoreSettingsFields_ACU(snapshot);
    return {
      ok: false,
      code: 'save_failed',
      changed: false,
      message: `设置保存失败：${e?.message || '未知错误'}，已回滚。`,
    };
  }
  if (!saveResult.saved) {
    restoreSettingsFields_ACU(snapshot);
    return {
      ok: false,
      code: saveResult.code === 'settings_loading' ? 'settings_loading' : 'save_failed',
      changed: mutated,
      saveResult,
      message: saveResult.warning || saveResult.error || '保存失败，已回滚。',
    };
  }
  return { ok: true, code: 'ok', changed: mutated, saveResult };
}


export type UpdateNumberSettingKey_ACU =
  | 'autoUpdateThreshold'
  | 'autoUpdateFrequency'
  | 'autoUpdateTokenThreshold'
  | 'tableFillMinResponseLength'
  | 'updateBatchSize'
  | 'maxConcurrentGroups'
  | 'skipUpdateFloors'
  | 'retainRecentLayers'
  | 'importSplitSize'
  | 'tableMaxRetries';

const UPDATE_NUMBER_DEFAULTS_ACU: Record<UpdateNumberSettingKey_ACU, number> = {
  autoUpdateThreshold: DEFAULT_AUTO_UPDATE_THRESHOLD_ACU,
  autoUpdateFrequency: DEFAULT_AUTO_UPDATE_FREQUENCY_ACU,
  autoUpdateTokenThreshold: DEFAULT_AUTO_UPDATE_TOKEN_THRESHOLD_ACU,
  tableFillMinResponseLength: DEFAULT_TABLE_FILL_MIN_RESPONSE_LENGTH_ACU,
  updateBatchSize: 3,
  maxConcurrentGroups: 1,
  skipUpdateFloors: 0,
  retainRecentLayers: 100,
  importSplitSize: 10000,
  tableMaxRetries: 3,
};

function normalizeUpdateNumber_ACU(key: UpdateNumberSettingKey_ACU, value: unknown): number | null {
  const fallback = UPDATE_NUMBER_DEFAULTS_ACU[key];
  const min = key === 'importSplitSize'
    ? 100
    : (key === 'autoUpdateThreshold' || key === 'autoUpdateTokenThreshold' || key === 'tableFillMinResponseLength' || key === 'skipUpdateFloors' || key === 'retainRecentLayers' ? 0 : 1);
  const normalized = min > 0
    ? normalizePositiveInteger_ACU(value, fallback)
    : normalizeNonNegativeInteger_ACU(value, fallback);
  return Math.max(min, normalized);
}

export function setUpdateNumberFields_ACU(
  patch: Partial<Record<UpdateNumberSettingKey_ACU, number | string>>,
): SettingsWriteResult_ACU {
  const keys = Object.keys(patch) as UpdateNumberSettingKey_ACU[];
  if (keys.length === 0) {
    return { ok: true, code: 'ok', changed: false };
  }
  const normalizedMap: Partial<Record<UpdateNumberSettingKey_ACU, number>> = {};
  for (const key of keys) {
    const normalized = normalizeUpdateNumber_ACU(key, patch[key]);
    if (normalized === null) {
      return { ok: false, code: 'invalid_input', changed: false, message: `字段 ${key} 数值无效。` };
    }
    normalizedMap[key] = normalized;
  }
  return withSettingsWrite_ACU(
    [...keys],
    () => {
      for (const [key, value] of Object.entries(normalizedMap) as Array<[UpdateNumberSettingKey_ACU, number]>) {
        settings_ACU[key] = value;
      }
    },
  );
}

export function setAutoUpdateEnabled_ACU(enabled: boolean): SettingsWriteResult_ACU {
  return withSettingsWrite_ACU(['autoUpdateEnabled'], () => {
    settings_ACU.autoUpdateEnabled = !!enabled;
  });
}


export function setCharCardPrompt_ACU(prompt: unknown): SettingsWriteResult_ACU {
  return withSettingsWrite_ACU(['charCardPrompt'], () => {
    settings_ACU.charCardPrompt = prompt && typeof prompt === 'object'
      ? JSON.parse(JSON.stringify(prompt))
      : prompt;
  });
}

function resolveCurrentPromptKey_ACU(_mode: 'native' | 'sqlite' = getCurrentStorageMode()): string {
  return 'charCardPrompt';
}

export function setCurrentPromptSegments_ACU(prompt: unknown): SettingsWriteResult_ACU {
  const key = resolveCurrentPromptKey_ACU();
  return withSettingsWrite_ACU([key], () => {
    (settings_ACU as Record<string, unknown>)[key] = prompt && typeof prompt === 'object'
      ? JSON.parse(JSON.stringify(prompt))
      : prompt;
  });
}

export function resetCurrentPromptToDefault_ACU(): SettingsWriteResult_ACU {
  const mode = getCurrentStorageMode();
  const key = resolveCurrentPromptKey_ACU(mode);
  const defaultValue = mode === 'sqlite' ? DEFAULT_CHAR_CARD_PROMPT_SQL_ACU : DEFAULT_CHAR_CARD_PROMPT_ACU;
  return withSettingsWrite_ACU([key], () => {
    (settings_ACU as Record<string, unknown>)[key] = JSON.parse(JSON.stringify(defaultValue));
  });
}

export function applyDefaultCharCardPrompt_ACU(mode: 'native' | 'sqlite'): SettingsWriteResult_ACU {
  const key = resolveCurrentPromptKey_ACU(mode);
  const defaultValue = mode === 'sqlite' ? DEFAULT_CHAR_CARD_PROMPT_SQL_ACU : DEFAULT_CHAR_CARD_PROMPT_ACU;
  return withSettingsWrite_ACU([key], () => {
    (settings_ACU as Record<string, unknown>)[key] = JSON.parse(JSON.stringify(defaultValue));
  });
}

export function resetFormFillPromptsToDefault_ACU(): SettingsWriteResult_ACU {
  return withSettingsWrite_ACU(
    ['charCardPrompt'],
    () => {
      const mode = getCurrentStorageMode();
      settings_ACU.charCardPrompt = JSON.parse(JSON.stringify(
        mode === 'sqlite' ? DEFAULT_CHAR_CARD_PROMPT_SQL_ACU : DEFAULT_CHAR_CARD_PROMPT_ACU,
      ));
    },
  );
}

export function resetAllPromptsToDefault_ACU(
  mode: 'native' | 'sqlite' = getCurrentStorageMode(),
  options: { save?: boolean } = {},
): SettingsWriteResult_ACU {
  if (mode !== 'native' && mode !== 'sqlite') {
    return { ok: false, code: 'invalid_input', changed: false, message: '存储模式无效。' };
  }
  const applyDefaults = () => {
    settings_ACU.charCardPrompt = JSON.parse(JSON.stringify(
      mode === 'sqlite' ? DEFAULT_CHAR_CARD_PROMPT_SQL_ACU : DEFAULT_CHAR_CARD_PROMPT_ACU,
    ));
    settings_ACU.mergeSummaryPrompt = JSON.parse(JSON.stringify(
      mode === 'sqlite' ? DEFAULT_MERGE_SUMMARY_PROMPT_SQL_ACU : DEFAULT_MERGE_SUMMARY_PROMPT_ACU,
    ));
  };
  if (options.save === false) {
    try {
      applyDefaults();
      return { ok: true, code: 'ok', changed: true };
    } catch (e) {
      return { ok: false, code: 'invalid_input', changed: false, message: '恢复默认提示词失败：输入无效。' };
    }
  }
  return withSettingsWrite_ACU(['charCardPrompt', 'mergeSummaryPrompt'], applyDefaults);
}

export function setMergeSummaryPrompt_ACU(prompt: unknown): SettingsWriteResult_ACU {
  return withSettingsWrite_ACU(['mergeSummaryPrompt'], () => {
    settings_ACU.mergeSummaryPrompt = prompt && typeof prompt === 'object'
      ? JSON.parse(JSON.stringify(prompt))
      : prompt;
  });
}

export function resetMergeSummaryPrompt_ACU(mode: 'native' | 'sqlite' = getCurrentStorageMode()): SettingsWriteResult_ACU {
  if (mode !== 'native' && mode !== 'sqlite') {
    return { ok: false, code: 'invalid_input', changed: false, message: '存储模式无效。' };
  }
  return withSettingsWrite_ACU(['mergeSummaryPrompt'], () => {
    settings_ACU.mergeSummaryPrompt = JSON.parse(JSON.stringify(
      mode === 'sqlite' ? DEFAULT_MERGE_SUMMARY_PROMPT_SQL_ACU : DEFAULT_MERGE_SUMMARY_PROMPT_ACU,
    ));
  });
}

export function setTableContextRules_ACU(
  kind: 'extract' | 'exclude',
  rules: Array<{ start: string; end: string }>,
): SettingsWriteResult_ACU {
  const field = kind === 'extract' ? 'tableContextExtractRules' : 'tableContextExcludeRules';
  const tagField = kind === 'extract' ? 'tableContextExtractTags' : 'tableContextExcludeTags';
  const normalized = (kind === 'extract'
    ? normalizeExtractRules_ACU(rules, '')
    : normalizeExcludeRules_ACU(rules, ''));
  return withSettingsWrite_ACU([field, tagField], () => {
    settings_ACU[field] = JSON.parse(JSON.stringify(normalized));
    settings_ACU[tagField] = '';
  });
}
