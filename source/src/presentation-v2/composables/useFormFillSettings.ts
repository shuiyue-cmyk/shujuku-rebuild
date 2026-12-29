import { computed, ref, type ComputedRef, type Ref } from "vue";
import { settings_ACU } from "../../service/runtime/state-manager";
import { saveSettings_ACU } from "../../service/settings/settings-service";
import { setFeatureApiPreset_ACU } from "../../service/settings/feature-preset-reference-service";
import { setUpdateNumberFields_ACU, setTableContextRules_ACU, setCharCardPrompt_ACU } from "../../service/settings/settings-write-service";
import { findPresetByName_ACU, getCurrentChatKey_ACU, resolveDisplayedActiveApiPresetName_ACU } from "../../service/settings/api-preset-service";
import { getCurrentStorageMode } from "../../service/table/storage-mode";
import { buildTableFillDefaultPromptSegments_ACU } from "../../service/ai/prompt-builder/table-fill-tools";
import {
  DEFAULT_AUTO_UPDATE_FREQUENCY_ACU,
  DEFAULT_AUTO_UPDATE_THRESHOLD_ACU,
  DEFAULT_AUTO_UPDATE_TOKEN_THRESHOLD_ACU,
  DEFAULT_TABLE_FILL_MIN_RESPONSE_LENGTH_ACU,
} from "../../shared/defaults";
import {
  DEFAULT_CHAR_CARD_PROMPT_ACU,
  DEFAULT_CHAR_CARD_PROMPT_SQL_ACU,
} from "../../shared/defaults-json.js";
import {
  normalizeExcludeRules_ACU,
  normalizeExtractRules_ACU,
  normalizeNonNegativeInteger_ACU,
  normalizePositiveInteger_ACU,
} from "../../shared/utils";
import { useToastStore } from "../stores/toast-store";
import { downloadJsonToHost_ACU } from '../bootstrap/host-download';

type MessageKind = "info" | "success" | "warning" | "error";

export interface FormFillPromptSegment {
  role: string;
  content: string;
  deletable?: boolean;
  mainSlot?: "A" | "B" | "";
  isMain?: boolean;
  isMain2?: boolean;
}

export interface FormFillRulePair {
  start: string;
  end: string;
}

export interface FormFillNumberField {
  key: NumberSettingKey;
  label: string;
  value: number;
  min: number;
  step: number;
  hint: string;
}

export interface FormFillMessage {
  kind: MessageKind;
  text: string;
  scope: "settings" | "prompt";
}

export type NumberSettingKey =
  | "autoUpdateThreshold"
  | "autoUpdateFrequency"
  | "updateBatchSize"
  | "maxConcurrentGroups"
  | "skipUpdateFloors"
  | "retainRecentLayers"
  | "autoUpdateTokenThreshold"
  | "tableFillMinResponseLength"
  | "tableMaxRetries";

export type FormFillIntervalId = "1" | "3" | "5" | "custom";

export interface FormFillIntervalOption {
  value: "1" | "3" | "5";
  label: string;
}

export const FORM_FILL_INTERVAL_OPTIONS: readonly FormFillIntervalOption[] = [
  { value: "1", label: "每 1 层：最及时" },
  { value: "3", label: "每 3 层：均衡" },
  { value: "5", label: "每 5 层：低频省 API" },
];

export function contextDepthForInterval_ACU(interval: number): number {
  return interval <= 3 ? 3 : interval;
}

export function batchSizeForInterval_ACU(interval: number): number {
  return interval === 1 ? 3 : interval;
}

export interface FormFillIntervalSwitchChange {
  key: NumberSettingKey;
  label: string;
  before: number;
  after: number;
}

export interface FormFillSettingsState {
  numberFields: ComputedRef<FormFillNumberField[]>;
  tableApiPreset: Ref<string>;
  tableEditLastPairOnly: Ref<boolean>;
  discardUnauthorizedTableEditsEnabled: Ref<boolean>;
  nativeToolsEnabled: Ref<boolean>;
  /**
   * 工具开关的锁定原因（非空即 UI 应置灰）。提示词被手动编辑过时返回说明文案：
   * 自定义主段不会被工具版覆盖（运行时只逐字替换默认主段），开着工具等于要求模型
   * 调用一个用户提示词里根本没提的东西。
   */
  nativeToolsLockedReason: ComputedRef<string>;
  /** UI 置灰判据：锁定且当前是关闭态（已开启时必须留可关的出口）。 */
  nativeToolsDisabled: ComputedRef<boolean>;
  /** 当前填表所用预设是否启用了流式输出（流式开启时原生工具提交暂不可用）。 */
  isEffectiveStreamingEnabled: ComputedRef<boolean>;
  /** 集中维护的快捷档位判断、自定义判定与摘要，供基础配置 / 填表工作台 / 设置区共用。 */
  selectedUpdateInterval: ComputedRef<FormFillIntervalId>;
  isAdvancedCustomized: ComputedRef<boolean>;
  isTriggerCustomized: ComputedRef<boolean>;
  isBatchRetryCustomized: ComputedRef<boolean>;
  cadenceSummary: ComputedRef<string>;
  triggerSummary: ComputedRef<string>;
  batchRetrySummary: ComputedRef<string>;
  describeIntervalSwitchChanges: (interval: number) => FormFillIntervalSwitchChange[];
  applyUpdateInterval: (interval: number) => void;
  extractRules: Ref<FormFillRulePair[]>;
  excludeRules: Ref<FormFillRulePair[]>;
  promptSegments: Ref<FormFillPromptSegment[]>;
  promptTemplateMode: ComputedRef<"default" | "custom">;
  message: Ref<FormFillMessage | null>;
  promptDirty: Ref<boolean>;
  refresh: () => void;
  setTableApiPreset: (value: string) => void;
  setNumber: (key: NumberSettingKey, value: number | string) => void;
  setNumbers: (
    patch: Partial<Record<NumberSettingKey, number | string>>,
  ) => void;
  setTableEditLastPairOnly: (value: boolean) => void;
  setDiscardUnauthorizedTableEditsEnabled: (value: boolean) => void;
  setNativeToolsEnabled: (value: boolean) => void;
  setExtractRules: (rules: FormFillRulePair[]) => void;
  setExcludeRules: (rules: FormFillRulePair[]) => void;
  addPromptSegment: (position: "top" | "bottom") => void;
  deletePromptSegment: (index: number) => void;
  updatePromptSegment: (
    index: number,
    patch: Partial<FormFillPromptSegment>,
  ) => void;
  savePrompt: () => void;
  resetPrompt: () => void;
  importPromptFile: (file: File) => Promise<void>;
  exportPrompt: () => void;
}

const NUMBER_FIELD_META: Array<Omit<FormFillNumberField, "value">> = [
  {
    key: "autoUpdateThreshold",
    label: "填表上下文层数",
    min: 0,
    step: 1,
    hint: "自动填表触发时最多处理最近 N 层 AI 回复。",
  },
  {
    key: "autoUpdateFrequency",
    label: "自动填表频率",
    min: 1,
    step: 1,
    hint: "每N层AI回复更新一次。",
  },
  {
    key: "updateBatchSize",
    label: "批处理层数",
    min: 1,
    step: 1,
    hint: "每次填表合并处理 N 层 AI 回复。",
  },
  {
    key: "maxConcurrentGroups",
    label: "最大并发更新组数",
    min: 1,
    step: 1,
    hint: "同时填表的表格分组数，默认 1。大于 1 时多个分组会同时调用填表 API，越大越快，但 API 压力和排查难度也越高。",
  },
  {
    key: "skipUpdateFloors",
    label: "跳过最新回复数",
    min: 0,
    step: 1,
    hint: "忽略最新N层回复，避免未稳定内容写入。",
  },
  {
    key: "retainRecentLayers",
    label: "保留数据层数",
    min: 0,
    step: 1,
    hint: "清理超出保留范围的数据，影响文件大小和楼层回溯，不影响聊天记录与数据呈现。",
  },
  {
    key: "autoUpdateTokenThreshold",
    label: "正文回复最小长度",
    min: 0,
    step: 1,
    hint: "最新一条 AI 正文短于此值时，跳过这一层的自动填表。0 为不限制。",
  },
  {
    key: "tableFillMinResponseLength",
    label: "填表 AI 回复最小长度",
    min: 0,
    step: 1,
    hint: "从填表回复正文提取修改时，短于此值会重试。0 为不限制。原生工具提交按操作和完成回执校验。",
  },
  {
    key: "tableMaxRetries",
    label: "填表最大重试",
    min: 1,
    step: 1,
    hint: "失败时重试次数上限。",
  },
];

export const FORM_FILL_ADVANCED_DEFAULTS: Readonly<Record<NumberSettingKey, number>> = Object.freeze({
  autoUpdateThreshold: DEFAULT_AUTO_UPDATE_THRESHOLD_ACU,
  autoUpdateFrequency: DEFAULT_AUTO_UPDATE_FREQUENCY_ACU,
  updateBatchSize: 3,
  maxConcurrentGroups: 1,
  skipUpdateFloors: 0,
  retainRecentLayers: 100,
  autoUpdateTokenThreshold: DEFAULT_AUTO_UPDATE_TOKEN_THRESHOLD_ACU,
  tableFillMinResponseLength: DEFAULT_TABLE_FILL_MIN_RESPONSE_LENGTH_ACU,
  tableMaxRetries: 3,
});

const FALLBACKS: Record<NumberSettingKey, number> = { ...FORM_FILL_ADVANCED_DEFAULTS };

const INTERVAL_LINKED_KEYS = new Set<NumberSettingKey>([
  "autoUpdateThreshold",
  "autoUpdateFrequency",
  "updateBatchSize",
]);

const TRIGGER_GROUP_KEYS: readonly NumberSettingKey[] = [
  "autoUpdateThreshold",
  "autoUpdateFrequency",
  "skipUpdateFloors",
  "autoUpdateTokenThreshold",
];

const BATCH_RETRY_GROUP_KEYS: readonly NumberSettingKey[] = [
  "updateBatchSize",
  "maxConcurrentGroups",
  "tableMaxRetries",
  "tableFillMinResponseLength",
];

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value ?? null));
}

function normalizeNumber(key: NumberSettingKey, value: unknown): number {
  const meta = NUMBER_FIELD_META.find((item) => item.key === key);
  const fallback = FALLBACKS[key];
  const normalized =
    (meta?.min ?? 0) > 0
      ? normalizePositiveInteger_ACU(value, fallback)
      : normalizeNonNegativeInteger_ACU(value, fallback);
  return Math.max(meta?.min ?? 0, normalized);
}

function normalizeRules(
  rules: unknown,
  legacy = "",
  kind: "extract" | "exclude",
): FormFillRulePair[] {
  const normalized =
    kind === "extract"
      ? normalizeExtractRules_ACU(rules, legacy)
      : normalizeExcludeRules_ACU(rules, legacy);
  return normalized.map((rule: any) => ({
    start: String(rule.start || ""),
    end: String(rule.end || ""),
  }));
}

function coerceRulePairs(rules: unknown): FormFillRulePair[] {
  return Array.isArray(rules)
    ? rules.map((rule: any) => ({
        start: String(rule?.start ?? ""),
        end: String(rule?.end ?? ""),
      }))
    : [];
}

function normalizeRole(raw: unknown): string {
  const role = String(raw || "USER").trim();
  if (role === "assistant") return "assistant";
  if (role.toUpperCase() === "SYSTEM") return "SYSTEM";
  if (role.toUpperCase() === "USER") return "USER";
  if (role.toUpperCase() === "ASSISTANT") return "assistant";
  return role || "USER";
}

function normalizePromptSegment(raw: any): FormFillPromptSegment {
  const slot =
    raw?.mainSlot === "A" || raw?.isMain === true
      ? "A"
      : raw?.mainSlot === "B" || raw?.isMain2 === true
        ? "B"
        : "";
  return {
    role: normalizeRole(raw?.role),
    content: String(raw?.content ?? ""),
    deletable: slot ? false : raw?.deletable !== false,
    mainSlot: slot,
    isMain: slot === "A",
    isMain2: slot === "B",
  };
}

function normalizePromptSegments(input: unknown): FormFillPromptSegment[] {
  const source = Array.isArray(input)
    ? input
    : typeof input === "string" && input.trim()
      ? [{ role: "USER", content: input }]
      : DEFAULT_CHAR_CARD_PROMPT_ACU;
  const segments = source.map(normalizePromptSegment);
  return ensureUniqueSlots(segments);
}

function ensureUniqueSlots(
  segments: FormFillPromptSegment[],
): FormFillPromptSegment[] {
  const next = segments.map((seg) => ({ ...seg }));
  for (const slot of ["A", "B"] as const) {
    let first = -1;
    for (let i = 0; i < next.length; i += 1) {
      if (next[i].mainSlot !== slot) continue;
      if (first === -1) {
        first = i;
        next[i].deletable = false;
        next[i].isMain = slot === "A";
        next[i].isMain2 = slot === "B";
      } else {
        next[i].mainSlot = "";
        next[i].isMain = false;
        next[i].isMain2 = false;
        next[i].deletable = next[i].deletable !== false;
      }
    }
  }
  return next;
}

function preparePromptForSave(
  segments: FormFillPromptSegment[],
): FormFillPromptSegment[] {
  return ensureUniqueSlots(segments).map((seg) => ({
    role: normalizeRole(seg.role),
    content: String(seg.content || ""),
    deletable: seg.mainSlot ? false : seg.deletable !== false,
    mainSlot: seg.mainSlot || "",
    isMain: seg.mainSlot === "A",
    isMain2: seg.mainSlot === "B",
  }));
}

/** 按开关取两套默认提示词之一。toolEnabled 为 true 时主段切换为要求调用 table_sql 的工具版。 */
function currentDefaultPromptSegmentsFor_ACU(toolEnabled: boolean): FormFillPromptSegment[] {
  const defaults =
    getCurrentStorageMode() === "sqlite"
      ? DEFAULT_CHAR_CARD_PROMPT_SQL_ACU
      : DEFAULT_CHAR_CARD_PROMPT_ACU;
  return normalizePromptSegments(
    buildTableFillDefaultPromptSegments_ACU(defaults as any[], toolEnabled),
  );
}

function currentDefaultPromptSegments(): FormFillPromptSegment[] {
  // 正文/工具两套默认主段必须随填表工具开关对齐：开关关着时编辑器若展示要求调用
  // 工具的默认提示词，用户看到的与实际发出的不一致（上游同批修正此项）。
  return currentDefaultPromptSegmentsFor_ACU(settings_ACU.tableFillNativeToolsEnabled === true);
}

/**
 * 设置里持久化的提示词可能是「另一套开关状态」下的默认（用户开关前后保存过一次）。
 * 整份逐段指纹等于另一套默认时按当前开关归一，否则一律视为用户自定义。
 * 不归一会让开关开启后每次重载都误判「已自定义」，切换开关也不再跟随默认。
 * 只比对整份、不只看主段：只看主段会吞掉用户对 B 段/追加段的改写。
 */
function normalizeStoredPromptAgainstCurrentDefault_ACU(value: unknown): unknown {
  if (!Array.isArray(value) || value.length === 0) return value;
  const toolEnabled = settings_ACU.tableFillNativeToolsEnabled === true;
  // 整份逐段比对：只看主段会吞掉用户对 B 段或新增段的改写（判据命中后整份被替换）。
  const bodyDefaultFingerprint = JSON.stringify(
    preparePromptForSave(currentDefaultPromptSegmentsFor_ACU(false)),
  );
  const toolDefaultFingerprint = JSON.stringify(
    preparePromptForSave(currentDefaultPromptSegmentsFor_ACU(true)),
  );
  const storedFingerprint = JSON.stringify(preparePromptForSave(normalizePromptSegments(value)));
  const otherFingerprint = toolEnabled ? bodyDefaultFingerprint : toolDefaultFingerprint;
  // 存储值逐字等于「与当前开关不一致的那套默认」→ 用户没改写，只是开关变了，按当前开关归一。
  return storedFingerprint === otherFingerprint
    ? currentDefaultPromptSegments()
    : value;
}

function currentPromptSource(): unknown {
  const value = settings_ACU.charCardPrompt;
  if (!Array.isArray(value) || value.length === 0) return currentDefaultPromptSegments();
  return normalizeStoredPromptAgainstCurrentDefault_ACU(value);
}

function promptFingerprint(segments: FormFillPromptSegment[]): string {
  return JSON.stringify(preparePromptForSave(segments));
}

export function useFormFillSettings(): FormFillSettingsState {
  const toast = useToastStore();
  const values = ref<Record<NumberSettingKey, number>>({ ...FALLBACKS });
  const tableApiPreset = ref(String(settings_ACU.tableApiPreset || ""));
  const tableEditLastPairOnly = ref(
    settings_ACU.tableEditLastPairOnly !== false,
  );
  const discardUnauthorizedTableEditsEnabled = ref(
    settings_ACU.discardUnauthorizedTableEditsEnabled !== false,
  );
  const nativeToolsEnabled = ref(
    settings_ACU.tableFillNativeToolsEnabled === true,
  );
  const extractRules = ref<FormFillRulePair[]>([]);
  const excludeRules = ref<FormFillRulePair[]>([]);
  const promptSegments = ref<FormFillPromptSegment[]>([]);
  const message = ref<FormFillMessage | null>(null);
  const promptDirty = ref(false);

  const numberFields = computed<FormFillNumberField[]>(() =>
    NUMBER_FIELD_META.map((meta) => ({
      ...meta,
      value: values.value[meta.key],
    })),
  );
  const promptTemplateMode = computed<"default" | "custom">(() =>
    promptFingerprint(promptSegments.value) ===
    promptFingerprint(currentDefaultPromptSegments())
      ? "default"
      : "custom",
  );
  const nativeToolsLockedReason = computed<string>(() => {
    if (promptTemplateMode.value === "default") return "";
    // 只锁「开启」方向：已开启时必须允许用户关掉，否则改写过提示词就会卡在
    // 「开着工具但改不了提示词、也关不掉工具」的死角。
    // 正常路径下保存自定义提示词会自动关闭开关，走不到「已开启 + 自定义」这一支；
// 但旧版本已把开关开着落盘的设置仍会进来（加载时），必须在这里给出出路。
    return nativeToolsEnabled.value
      ? "提示词已自定义，可关闭本开关；如需开启，请在「表格」页载入默认提示词并保存。"
      : "提示词已自定义，开关不可用；如需开启，请在「表格」页载入默认提示词并保存。";
  });
  const nativeToolsDisabled = computed<boolean>(
    () => promptTemplateMode.value !== "default" && nativeToolsEnabled.value !== true,
  );
  const refreshEpoch = ref(0);
  const isEffectiveStreamingEnabled = computed<boolean>(() => {
    void refreshEpoch.value;
    try {
      const presets = Array.isArray(settings_ACU.apiPresets) ? settings_ACU.apiPresets : [];
      const chosenName = tableApiPreset.value || resolveDisplayedActiveApiPresetName_ACU(getCurrentChatKey_ACU());
      const preset = chosenName ? findPresetByName_ACU(presets as any, chosenName) : null;
      if (typeof preset?.apiConfig?.streamingEnabled === "boolean") {
        return preset.apiConfig.streamingEnabled === true;
      }
      if (typeof settings_ACU.apiConfig?.streamingEnabled === "boolean") {
        return settings_ACU.apiConfig.streamingEnabled === true;
      }
      return settings_ACU.streamingEnabled === true;
    } catch {
      return settings_ACU.streamingEnabled === true;
    }
  });

  const selectedUpdateInterval = computed<FormFillIntervalId>(() => {
    for (const id of ["1", "3", "5"] as const) {
      const interval = Number(id);
      if (
        values.value.autoUpdateThreshold === contextDepthForInterval_ACU(interval)
        && values.value.autoUpdateFrequency === interval
        && values.value.updateBatchSize === batchSizeForInterval_ACU(interval)
      ) {
        return id;
      }
    }
    return "custom";
  });

  const isTriggerCustomized = computed<boolean>(() => {
    if (selectedUpdateInterval.value === "custom") return true;
    for (const key of TRIGGER_GROUP_KEYS) {
      if (INTERVAL_LINKED_KEYS.has(key)) continue;
      if (key === "skipUpdateFloors" && values.value[key] === 1) continue;
      if (values.value[key] !== FORM_FILL_ADVANCED_DEFAULTS[key]) return true;
    }
    return false;
  });

  const isBatchRetryCustomized = computed<boolean>(() => {
    if (selectedUpdateInterval.value === "custom") return true;
    for (const key of BATCH_RETRY_GROUP_KEYS) {
      if (INTERVAL_LINKED_KEYS.has(key)) continue;
      if (values.value[key] !== FORM_FILL_ADVANCED_DEFAULTS[key]) return true;
    }
    return false;
  });

  const isAdvancedCustomized = computed<boolean>(
    () => isTriggerCustomized.value || isBatchRetryCustomized.value,
  );

  const cadenceSummary = computed<string>(() => {
    const freq = values.value.autoUpdateFrequency;
    const skip = values.value.skipUpdateFloors;
    const skipText = skip > 0 ? `跳过最新 ${skip} 层` : "不跳过最新层";
    return `每 ${freq} 层 · ${skipText}`;
  });

  const triggerSummary = computed<string>(() => {
    const threshold = values.value.autoUpdateThreshold;
    const skip = values.value.skipUpdateFloors;
    const minLen = values.value.autoUpdateTokenThreshold;
    const parts = [`上下文 ${threshold} 层`, skip > 0 ? `跳过最新 ${skip} 层` : "不跳过最新层"];
    if (minLen !== FORM_FILL_ADVANCED_DEFAULTS.autoUpdateTokenThreshold) {
      parts.push(`最小正文 ${minLen}`);
    }
    return parts.join(" · ");
  });

  const batchRetrySummary = computed<string>(() => {
    const concurrent = values.value.maxConcurrentGroups;
    const retries = values.value.tableMaxRetries;
    return `并发 ${concurrent} 组 · 最多重试 ${retries} 次`;
  });

  function describeIntervalSwitchChanges(interval: number): FormFillIntervalSwitchChange[] {
    if (!Number.isFinite(interval) || interval < 1) return [];
    const targets: Array<{ key: NumberSettingKey; label: string; after: number }> = [
      { key: "autoUpdateThreshold", label: "填表上下文层数", after: contextDepthForInterval_ACU(interval) },
      { key: "autoUpdateFrequency", label: "自动填表频率", after: interval },
      { key: "updateBatchSize", label: "批处理层数", after: batchSizeForInterval_ACU(interval) },
    ];
    return targets
      .map(item => ({ ...item, before: values.value[item.key] }))
      .filter(item => item.before !== item.after);
  }

  function applyUpdateInterval(interval: number): void {
    if (!Number.isFinite(interval) || interval < 1) return;
    setNumbers({
      autoUpdateThreshold: contextDepthForInterval_ACU(interval),
      autoUpdateFrequency: interval,
      updateBatchSize: batchSizeForInterval_ACU(interval),
    });
  }

  function refresh(): void {
    const nextValues = { ...FALLBACKS } as Record<NumberSettingKey, number>;
    for (const key of Object.keys(FALLBACKS) as NumberSettingKey[]) {
      const normalized = normalizeNumber(key, settings_ACU[key]);
      nextValues[key] = normalized;
      settings_ACU[key] = normalized;
    }
    values.value = nextValues;
    tableApiPreset.value = String(settings_ACU.tableApiPreset || "");
    tableEditLastPairOnly.value = settings_ACU.tableEditLastPairOnly !== false;
    discardUnauthorizedTableEditsEnabled.value = settings_ACU.discardUnauthorizedTableEditsEnabled !== false;
    nativeToolsEnabled.value = settings_ACU.tableFillNativeToolsEnabled === true;
    extractRules.value = normalizeRules(
      settings_ACU.tableContextExtractRules,
      settings_ACU.tableContextExtractTags || "",
      "extract",
    );
    excludeRules.value = normalizeRules(
      settings_ACU.tableContextExcludeRules,
      settings_ACU.tableContextExcludeTags || "",
      "exclude",
    );
    // 提示词是全局设置；切聊天等页面级 refresh 不得把未保存的编辑换回已保存版本
    // （dirty 被清零后关闭守卫也会失效）。放弃编辑走 resetPrompt / 关闭页面。
    if (!promptDirty.value) {
      promptSegments.value = normalizePromptSegments(currentPromptSource());
    }
    refreshEpoch.value += 1;
  }

  function setTableApiPreset(value: string): void {
    const result = setFeatureApiPreset_ACU("table", String(value || ""));
    if (!result.ok) {
      message.value = { kind: "error", text: result.message || "API 预设更新失败。", scope: "settings" };
      return;
    }
    tableApiPreset.value = String(value || "");
    message.value = null;
  }

  function setNumber(key: NumberSettingKey, rawValue: number | string): void {
    const normalized = normalizeNumber(key, rawValue);
    const result = setUpdateNumberFields_ACU({ [key]: normalized });
    if (!result.ok) {
      message.value = { kind: "error", text: result.message || "设置保存失败。", scope: "settings" };
      return;
    }
    values.value = { ...values.value, [key]: normalized };
    message.value = null;
  }

  function setNumbers(
    patch: Partial<Record<NumberSettingKey, number | string>>,
  ): void {
    const nextValues = { ...values.value };
    const normalizedPatch: Partial<Record<NumberSettingKey, number>> = {};
    for (const key of Object.keys(patch) as NumberSettingKey[]) {
      const normalized = normalizeNumber(key, patch[key]);
      nextValues[key] = normalized;
      normalizedPatch[key] = normalized;
    }
    const result = setUpdateNumberFields_ACU(normalizedPatch);
    if (!result.ok) {
      message.value = { kind: "error", text: result.message || "设置保存失败。", scope: "settings" };
      return;
    }
    values.value = nextValues;
    message.value = null;
  }


  function setTableEditLastPairOnly(value: boolean): void {
    tableEditLastPairOnly.value = !!value;
    settings_ACU.tableEditLastPairOnly = tableEditLastPairOnly.value;
    saveSettings_ACU();
    message.value = null;
  }

  function setDiscardUnauthorizedTableEditsEnabled(value: boolean): void {
    discardUnauthorizedTableEditsEnabled.value = !!value;
    settings_ACU.discardUnauthorizedTableEditsEnabled = discardUnauthorizedTableEditsEnabled.value;
    saveSettings_ACU();
    message.value = null;
  }

  function setNativeToolsEnabled(value: boolean): void {
    // 提示词已自定义时不允许「开启」：自定义主段不会被工具版覆盖，等于要求模型调用
    // 一个用户提示词里没提的东西。关闭方向不拦——否则「开着工具 + 改写过提示词」
    // 会变成既改不了提示词也关不掉工具的死角。UI 已置灰，这里再挡程序化调用。
    if (value === true && nativeToolsDisabled.value) {
      message.value = { kind: "warning", text: nativeToolsLockedReason.value, scope: "settings" };
      return;
    }
    // 先按切换前的默认判定是否仍是默认提示词，再改开关：比对基准变了就判不准。
    const wasDefault = promptTemplateMode.value === "default";
    nativeToolsEnabled.value = value === true;
    settings_ACU.tableFillNativeToolsEnabled = nativeToolsEnabled.value;
    // 仍用默认提示词时跟随切换到对应默认主段；用户改写过的提示词原样保留。
    if (wasDefault) {
      promptSegments.value = currentDefaultPromptSegments();
      promptDirty.value = false;
    }
    saveSettings_ACU();
    message.value = null;
  }

  function setExtractRules(rules: FormFillRulePair[]): void {
    extractRules.value = coerceRulePairs(rules);
    const result = setTableContextRules_ACU(
      "extract",
      normalizeRules(extractRules.value, "", "extract"),
    );
    if (!result.ok) {
      message.value = { kind: "error", text: result.message || "规则保存失败。", scope: "settings" };
      return;
    }
    message.value = null;
  }

  function setExcludeRules(rules: FormFillRulePair[]): void {
    excludeRules.value = coerceRulePairs(rules);
    const result = setTableContextRules_ACU(
      "exclude",
      normalizeRules(excludeRules.value, "", "exclude"),
    );
    if (!result.ok) {
      message.value = { kind: "error", text: result.message || "规则保存失败。", scope: "settings" };
      return;
    }
    message.value = null;
  }

  function addPromptSegment(position: "top" | "bottom"): void {
    const seg: FormFillPromptSegment = {
      role: "USER",
      content: "",
      deletable: true,
      mainSlot: "",
    };
    const next = promptSegments.value.slice();
    if (position === "top") next.unshift(seg);
    else next.push(seg);
    promptSegments.value = next;
    promptDirty.value = true;
  }

  function deletePromptSegment(index: number): void {
    const target = promptSegments.value[index];
    if (!target || target.deletable === false) return;
    const next = promptSegments.value.slice();
    next.splice(index, 1);
    promptSegments.value = next;
    promptDirty.value = true;
  }

  function updatePromptSegment(
    index: number,
    patch: Partial<FormFillPromptSegment>,
  ): void {
    if (!promptSegments.value[index]) return;
    const next = promptSegments.value.map(
      (seg: FormFillPromptSegment, i: number): FormFillPromptSegment => {
        if (i !== index) {
          if (
            (patch.mainSlot === "A" || patch.mainSlot === "B") &&
            seg.mainSlot === patch.mainSlot
          ) {
            return {
              ...seg,
              mainSlot: "",
              isMain: false,
              isMain2: false,
              deletable: true,
            };
          }
          return { ...seg };
        }
        const updated = { ...seg, ...patch };
        if (updated.mainSlot === "A" || updated.mainSlot === "B") {
          updated.deletable = false;
          updated.isMain = updated.mainSlot === "A";
          updated.isMain2 = updated.mainSlot === "B";
        } else {
          updated.mainSlot = "";
          updated.isMain = false;
          updated.isMain2 = false;
          updated.deletable = true;
        }
        return normalizePromptSegment(updated);
      },
    );
    promptSegments.value = ensureUniqueSlots(next);
    promptDirty.value = true;
  }

  function savePrompt(): void {
    // 工具版默认主段不得落进设置：运行时只在开关开启时按 mainSlot A 替换主段，
    // 一旦把「必须调用 table_sql」写进 charCardPrompt，关掉开关后提示词仍在要求
    // 调用未挂载的工具 → 填表退化。用户在工具版下改写过主段则原样保留（用户负责）。
    //
    // 判据按内容而非开关：导出→关开关→导入 的路径会让缓冲区带着工具版主段进入保存，
    // 此时开关已是关闭态，若用开关门控就会原样落盘。
    const prepared = preparePromptForSave(promptSegments.value);
    let bufferAfterSave = prepared;
    const bodyDefaultMain = currentDefaultPromptSegmentsFor_ACU(false).find(
      (segment: FormFillPromptSegment) => segment.mainSlot === "A" || segment.isMain,
    );
    const toolDefaultMain = currentDefaultPromptSegmentsFor_ACU(true).find(
      (segment: FormFillPromptSegment) => segment.mainSlot === "A" || segment.isMain,
    );
    const mainIndex = prepared.findIndex(
      (segment: FormFillPromptSegment) => segment.mainSlot === "A" || segment.isMain,
    );
    if (bodyDefaultMain && toolDefaultMain && mainIndex >= 0
      && prepared[mainIndex].content === String(toolDefaultMain.content ?? '')) {
      // 落盘：主段回落正文版（其余段保留用户的改写/追加）。
      const persisted = prepared.map((segment, index) => (index === mainIndex ? { ...bodyDefaultMain } : segment));
      // 缓冲区：主段换回当前开关下的工具版，其余段保持用户编辑后的内容。
      bufferAfterSave = prepared.map((segment, index) => (
        index === mainIndex
          ? { ...toolDefaultMain }
          : { ...segment }
      ));
      prepared.length = 0;
      prepared.push(...persisted);
    }
    const result = setCharCardPrompt_ACU(clone(prepared));
    if (!result.ok) {
      message.value = { kind: "error", text: result.message || "提示词保存失败。", scope: "prompt" };
      return;
    }
    // 缓冲区回填「当前开关下的生效提示词」，不是刚落盘的正文版：否则编辑器显示的
    // 与实际发出的不一致，且 mode 翻成 custom 后切开关不再跟随默认。
    promptSegments.value = bufferAfterSave;
    promptDirty.value = false;
    // 自定义提示词与工具提交互斥（自定义主段不会被工具版覆盖）。与其留一个亮着
    // 又点不动的开关，不如在保存这一刻直接把开关落到关闭——用户看到的是「开关已关
    // 且因提示词已自定义而不可用」，而不是「开关还开着却灰了」这种自相矛盾的状态。
    if (
      nativeToolsEnabled.value
      && settings_ACU.tableFillNativeToolsEnabled === true
      && promptTemplateMode.value !== "default"
    ) {
      nativeToolsEnabled.value = false;
      settings_ACU.tableFillNativeToolsEnabled = false;
      saveSettings_ACU();
    }
    message.value = null;
    toast.success("提示词已保存");
  }

  function resetPrompt(): void {
    promptSegments.value = currentDefaultPromptSegments();
    promptDirty.value = true;
    message.value = {
      kind: "warning",
      text: "已载入当前存储模式默认提示词，保存后生效。",
      scope: "prompt",
    };
  }

  async function importPromptFile(file: File): Promise<void> {
    try {
      const parsed = JSON.parse(await file.text());
      if (!Array.isArray(parsed)) throw new Error("提示词 JSON 必须是数组。");
      promptSegments.value = normalizePromptSegments(parsed);
      promptDirty.value = true;
      message.value = null;
      toast.success("提示词 JSON 已载入，保存后生效");
    } catch (error: any) {
      message.value = {
        kind: "error",
        text: error?.message || "提示词 JSON 读取失败。",
        scope: "prompt",
      };
    }
  }

  function exportPrompt(): void {
    try {
      downloadJsonToHost_ACU("acu-form-fill-prompt.json", preparePromptForSave(promptSegments.value));
      message.value = null;
      toast.success("提示词 JSON 已导出");
    } catch (error: any) {
      message.value = {
        kind: "error",
        text: error?.message || "提示词导出失败。",
        scope: "prompt",
      };
    }
  }

  refresh();

  return {
    numberFields,
    tableApiPreset,
    tableEditLastPairOnly,
    discardUnauthorizedTableEditsEnabled,
    nativeToolsEnabled,
    extractRules,
    excludeRules,
    promptSegments,
    promptTemplateMode,
    nativeToolsLockedReason,
    nativeToolsDisabled,
    isEffectiveStreamingEnabled,
    selectedUpdateInterval,
    isAdvancedCustomized,
    isTriggerCustomized,
    isBatchRetryCustomized,
    cadenceSummary,
    triggerSummary,
    batchRetrySummary,
    describeIntervalSwitchChanges,
    applyUpdateInterval,
    message,
    promptDirty,
    refresh,
    setTableApiPreset,
    setNumber,
    setNumbers,
    setTableEditLastPairOnly,
    setDiscardUnauthorizedTableEditsEnabled,
    setNativeToolsEnabled,
    setExtractRules,
    setExcludeRules,
    addPromptSegment,
    deletePromptSegment,
    updatePromptSegment,
    savePrompt,
    resetPrompt,
    importPromptFile,
    exportPrompt,
  };
}
