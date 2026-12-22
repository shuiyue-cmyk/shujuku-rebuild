import { isLocalRecallActive_ACU } from "../../services/ui-bridge/plot-recall-bridge";
import {
  computed,
  onBeforeUnmount,
  onMounted,
  ref,
  type ComputedRef,
  type Ref,
} from "vue";
import {
  getChatArray_ACU
} from "../../services/ui-bridge/table-viz-bridge";
import {
  coreApisAreReady_ACU,
  currentChatFileIdentifier_ACU,
  getCurrentIsolationKey_ACU,
  onTableFillRunEnded_ACU,
  settings_ACU,
} from "../../services/ui-bridge/runtime-settings-bridge";
import {
  saveSettings_ACU,
  setDecisionRecallEnabled_ACU,
  setGlobalPlotEnabled_ACU,
  setSummaryVectorIndexMode_ACU,
} from "../../services/ui-bridge/runtime-settings-bridge";
import {
  resolveTableHistoryStatesFromChat_ACU
} from "../../services/ui-bridge/table-viz-bridge";
import {
  getCurrentTableDisplayData_ACU
} from "../../services/ui-bridge/runtime-settings-bridge";
import {
  getSortedSheetKeys_ACU
} from "../../services/ui-bridge/template-bridge";

import {
  disableFlightMode_ACU,
  enableFlightMode_ACU,
  type FlightModeTransitionResult_ACU,
} from "../../services/ui-bridge/plot-recall-bridge";
import {
  getCurrentFlightModeState_ACU
} from "../../services/ui-bridge/plot-recall-bridge";
import {
  getCurrentVectorMemoryConfig_ACU,
  validateSummaryVectorIndexConfig_ACU,
} from "../../services/ui-bridge/vector-opt-bridge";
import {
  validateDDLTextAgainstHeaders_ACU
} from "../../services/ui-bridge/core-bridge";
import {
  getLogCountsByLevel_ACU,
  getRecentLogs_ACU,
  subscribe,
  subscribeToClear,
  type LogEntry
} from "../../services/ui-bridge/core-bridge";
import {
  logError_ACU,
  isSummaryOrOutlineTable_ACU,
  normalizeNonNegativeInteger_ACU,
  normalizePositiveInteger_ACU,
} from "../../services/ui-bridge/core-bridge";
import {
  isContentReplaceEnabledBySettings,
  setContentReplaceEnabledBySettings,
  syncContentReplaceAvailability,
} from "../stores/content-replace-gate";
import {
  dashboardCopy
} from "../copy/dashboard-copy";
import {
  useDevOptions
} from "./useDevOptions";
import { countAiFloors_ACU } from '../../services/ui-bridge/core-bridge';
import { CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU, isChatActionScopeCurrent_ACU, type ChatActionScope_ACU } from './chat-action-scope';

type MessageKind = "info" | "success" | "warning" | "error";
type HealthKind = "ok" | "info" | "warning" | "error";
type BadgeVariant = "neutral" | "accent" | "success" | "warning" | "danger";

export interface DashboardTableStatusRow {
  key: string;
  name: string;
  frequency: number;
  skip: number;
  unrecorded: number;
  effectiveUnrecorded: number;
  lastUpdatedAiFloor: number;
  nextTriggerAiFloor: number | null;
  hasTrackedUpdate: boolean;
  hasAnyData: boolean;
  frequencyLabel: string;
  unrecordedLabel: string;
  lastUpdatedLabel: string;
  nextTriggerLabel: string;
  ready: boolean;
  disabled: boolean;
}

export interface DashboardToggleItem {
  key: string;
  label: string;
  description: string;
  value: boolean;
  disabled?: boolean;
}

export interface DashboardHealthAction {
  label: string;
  pageId: string;
}

export interface DashboardHealthItem {
  key: string;
  title: string;
  summary: string;
  badge: string;
  kind: HealthKind;
  badgeVariant: BadgeVariant;
  iconClass: string;
  action?: DashboardHealthAction;
}

export interface DashboardPageState {
  chatFileIdentifier: Ref<string>;
  aiMessageCount: ComputedRef<number>;
  coreApisReady: Ref<boolean>;
  isolationKey: Ref<string>;
  tableRows: ComputedRef<DashboardTableStatusRow[]>;
  hasTables: ComputedRef<boolean>;
  basicToggles: ComputedRef<DashboardToggleItem[]>;
  advancedToggles: ComputedRef<DashboardToggleItem[]>;
  healthItems: ComputedRef<DashboardHealthItem[]>;
  logHealthItem: ComputedRef<DashboardHealthItem>;
  contentReplaceGateEnabled: ComputedRef<boolean>;
  refresh: () => Promise<void>;
  setFlightMode: (enabled: boolean, options?: DashboardFlightModeOptions) => Promise<DashboardFlightModeResult>;
  setToggle: (key: string, value: boolean) => void;
}

export interface DashboardFlightModeOptions {
  confirmTemplateScopeChange?: boolean;
  /** 弹确认框前拍下的所属聊天；确认后聊天已切换就不执行。 */
  scope?: ChatActionScope_ACU | null;
}

export type DashboardFlightModeResult =
  | FlightModeTransitionResult_ACU
  | { ok: false; reason: 'busy' | 'context_changed'; error: string };

/** 飞行模式切换（关闭时会硬删大总结表）全局只允许一个在途。 */
let flightModeTransitionInFlight_ACU = false;

interface Snapshot {
  chatFileIdentifier: string;
  coreApisReady: boolean;
  isolationKey: string;
}

let deferLogRefresh = false;

const reportedRenderFallbackCounts = new Map<string, number>();

function withRenderFallback<T>(label: string, fallback: T, build: () => T): T {
  // 同 label 多病因时放行前 3 次：首因必留证据，持续刷屏仍压住；
  // 成功求值即清零——瞬时抖动自愈后重 arm，长会话不衰减。
  try {
    const value = build();
    reportedRenderFallbackCounts.delete(label);
    return value;
  } catch (error) {
    const seen = (reportedRenderFallbackCounts.get(label) || 0) + 1;
    reportedRenderFallbackCounts.set(label, seen);
    if (seen <= 3) {
      logError_ACU(`[ACU-V2] dashboard ${label} 计算异常，已降级:`, error);
    } else if (seen === 4) {
      // 第 4 次起静默=证据缺口：留一条可数上限记录，读者能区分「无降级」与「已封顶」。
      logError_ACU(`[ACU-V2] dashboard ${label} 持续计算异常（已第 ${seen} 次降级），后续同类降级不再逐条记录，恢复成功后重新计数。`, error);
    }
    return fallback;
  }
}

function safeReadSnapshot(): Snapshot {
  try {
    return {
      chatFileIdentifier: String(currentChatFileIdentifier_ACU || ""),
      coreApisReady: coreApisAreReady_ACU === true,
      isolationKey: String(getCurrentIsolationKey_ACU?.() || ""),
    };
  } catch {
    return {
      chatFileIdentifier: "",
      coreApisReady: false,
      isolationKey: "",
    };
  }
}

function currentSheetKeys(): string[] {
  try {
    deferLogRefresh = true;
    try {
      return getSortedSheetKeys_ACU(getCurrentTableDisplayData_ACU() || {});
    } finally {
      deferLogRefresh = false;
    }
  } catch {
    return [];
  }
}

function countAiMessages(): number {
  try {
    return countAiFloors_ACU(getChatArray_ACU());
  } catch {
    return 0;
  }
}

function hasActiveChatContext(chatFileIdentifier: string): boolean {
  const normalized = String(chatFileIdentifier || "").trim();
  return !!normalized && normalized !== "unknown_chat_init";
}

function makeHealthItem(input: {
  key: string;
  title: string;
  summary: string;
  badge: string;
  kind: HealthKind;
  action?: DashboardHealthAction;
  iconClass?: string;
}): DashboardHealthItem {
  const badgeVariantByKind: Record<HealthKind, BadgeVariant> = {
    ok: "success",
    info: "neutral",
    warning: "warning",
    error: "danger",
  };
  const iconByKind: Record<HealthKind, string> = {
    ok: "fa-solid fa-check",
    info: "fa-solid fa-circle-info",
    warning: "fa-solid fa-triangle-exclamation",
    error: "fa-solid fa-circle-exclamation",
  };
  return {
    ...input,
    badgeVariant: badgeVariantByKind[input.kind],
    iconClass: input.iconClass || iconByKind[input.kind],
  };
}

function normalizeDashboardApiConfig(value: any): {
  url: string;
  apiKey: string;
  model: string;
  max_tokens: number;
  temperature: number;
} {
  const source =
    value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const maxTokens = Number(source.max_tokens ?? source.maxTokens ?? 60000);
  const temperature = Number(source.temperature ?? 1);
  return {
    url: typeof source.url === "string" ? source.url : "",
    apiKey: typeof source.apiKey === "string" ? source.apiKey : "",
    model: typeof source.model === "string" ? source.model : "",
    max_tokens:
      Number.isFinite(maxTokens) && maxTokens > 0
        ? Math.floor(maxTokens)
        : 60000,
    temperature: Number.isFinite(temperature) ? temperature : 1,
  };
}

function resolveApiConnectionStatus(input: {
  apiConfig: any;
}): { ready: boolean; label: string; issue: string } {
  const apiConfig = normalizeDashboardApiConfig(input.apiConfig);
  if (apiConfig.url.trim() && apiConfig.model.trim())
    return { ready: true, label: apiConfig.model.trim(), issue: "" };
  const missing = [
    apiConfig.url.trim() ? "" : dashboardCopy.api.endpointField,
    apiConfig.model.trim() ? "" : dashboardCopy.api.modelField,
  ]
    .filter(Boolean)
    .join("、");
  return {
    ready: false,
    label: dashboardCopy.api.customApiLabel,
    issue: dashboardCopy.api.missingIssue(missing),
  };
}

function apiPresetMatchesCurrentConfig(preset: any): boolean {
  const presetConfig = normalizeDashboardApiConfig(preset?.apiConfig);
  const currentConfig = normalizeDashboardApiConfig(settings_ACU.apiConfig);
  return (
    presetConfig.url === currentConfig.url &&
    presetConfig.apiKey === currentConfig.apiKey &&
    presetConfig.model === currentConfig.model &&
    presetConfig.max_tokens === currentConfig.max_tokens &&
    presetConfig.temperature === currentConfig.temperature
  );
}

function resolveCurrentApiPreset(): {
  name: string;
  apiConfig: any;
} {
  const presets = Array.isArray(settings_ACU.apiPresets)
    ? settings_ACU.apiPresets.filter((item: any) =>
        String(item?.name || "").trim(),
      )
    : [];
  const findPreset = (name: string) =>
    presets.find(
      (item: any) => String(item?.name || "") === String(name || "").trim(),
    );
  const chatKey =
    String(currentChatFileIdentifier_ACU || "").trim() || "unknown_chat";
  const boundName = String(
    settings_ACU.apiPresetBindingsByChat?.[chatKey]?.presetName || "",
  ).trim();
  const defaultName = String(settings_ACU.defaultApiPresetName || "").trim();
  const preset =
    findPreset(boundName) ||
    findPreset(defaultName) ||
    presets.find(apiPresetMatchesCurrentConfig);
  if (preset) {
    return {
      name: String(preset.name || "").trim(),
      apiConfig: preset.apiConfig || {},
    };
  }
  return {
    name: "",
    apiConfig: settings_ACU.apiConfig || {},
  };
}

function buildApiHealthItem(coreReady: boolean): DashboardHealthItem {
  const action = { label: dashboardCopy.api.action, pageId: "api" };
  if (!coreReady) {
    return makeHealthItem({
      key: "api",
      title: dashboardCopy.api.title,
      badge: dashboardCopy.api.unavailableBadge,
      kind: "error",
      summary: dashboardCopy.api.unavailableSummary,
      action,
    });
  }
  const current = resolveCurrentApiPreset();
  const status = resolveApiConnectionStatus(current);
  if (!status.ready) {
    return makeHealthItem({
      key: "api",
      title: dashboardCopy.api.title,
      badge: dashboardCopy.api.unconfiguredBadge,
      kind: "error",
      summary: current.name
        ? dashboardCopy.api.namedPresetNotReady(current.name, status.issue)
        : dashboardCopy.api.noUsablePreset(status.issue),
      action,
    });
  }
  return makeHealthItem({
    key: "api",
    title: dashboardCopy.api.title,
    badge: dashboardCopy.api.configuredBadge,
    kind: "ok",
    summary: current.name
      ? dashboardCopy.api.namedPresetReady(current.name, status.label)
      : dashboardCopy.api.configReadyWithoutPreset(status.label),
  });
}

function buildTableHealthItem(
  rows: DashboardTableStatusRow[],
  hasTables: boolean,
  totalAi: number,
  hasActiveChat: boolean,
): DashboardHealthItem {
  if (!hasActiveChat) {
    return makeHealthItem({
      key: "tables",
      title: dashboardCopy.tableHealth.title,
      badge: dashboardCopy.tableHealth.noChatBadge,
      kind: "info",
      summary: dashboardCopy.tableHealth.noChatSummary,
    });
  }

  if (!hasTables) {
    return makeHealthItem({
      key: "tables",
      title: dashboardCopy.tableHealth.title,
      badge: dashboardCopy.tableHealth.notLoadedBadge,
      kind: "info",
      summary: dashboardCopy.tableHealth.notLoadedSummary(totalAi),
      action: {
        label: dashboardCopy.tableHealth.updateSettingsAction,
        pageId: "form-fill",
      },
    });
  }
  const activeRows = rows.filter((row) => !row.disabled);
  // 「就绪」也覆盖还没填过的表（下一轮自动填表会把它们一起补上），健康卡仍分开计数，各算一次。
  const dueRows = activeRows.filter((row) => row.ready && row.hasTrackedUpdate);
  const initialDueRows = activeRows.filter((row) => row.ready && !row.hasTrackedUpdate);
  if (dueRows.length || initialDueRows.length) {
    const maxOverdue = dueRows.reduce(
      (max, row) => Math.max(max, row.effectiveUnrecorded - row.frequency),
      0,
    );
    const issueCount = dueRows.length + initialDueRows.length;
    const detailParts = [
      dueRows.length
        ? dashboardCopy.tableHealth.dueRowsDetail(dueRows.length)
        : "",
      initialDueRows.length
        ? dashboardCopy.tableHealth.initialDueRowsDetail(
            initialDueRows.length,
          )
        : "",
      maxOverdue > 0
        ? dashboardCopy.tableHealth.maxOverdueDetail(maxOverdue)
        : "",
    ].filter(Boolean);
    return makeHealthItem({
      key: "tables",
      title: dashboardCopy.tableHealth.title,
      badge: dashboardCopy.tableHealth.overdueBadge,
      kind: "info",
      summary: dashboardCopy.tableHealth.overdueSummary(
        issueCount,
        detailParts.join("；"),
      ),
      action: {
        label: dashboardCopy.tableHealth.statusAction,
        pageId: "form-fill",
      },
    });
  }
  const disabledCount = rows.filter((row) => row.disabled).length;
  return makeHealthItem({
    key: "tables",
    title: dashboardCopy.tableHealth.title,
    badge: dashboardCopy.tableHealth.okBadge,
    kind: "ok",
    summary: dashboardCopy.tableHealth.okSummary(
      activeRows.length,
      totalAi,
      disabledCount,
    ),
  });
}

interface SqlTemplateCheck {
  total: number;
  ddlCount: number;
  missingDdlNames: string[];
  invalidDdlNames: string[];
}

function readCurrentSqlTemplateCheck(): SqlTemplateCheck {
  const result: SqlTemplateCheck = {
    total: 0,
    ddlCount: 0,
    missingDdlNames: [],
    invalidDdlNames: [],
  };

  const displayData = getCurrentTableDisplayData_ACU();
  if (!displayData) return result;

  for (const key of currentSheetKeys()) {
    const table = displayData[key] as any;
    if (!table || typeof table !== "object") continue;
    result.total++;

    const name = String(table.name || key);
    const ddl = String(table.sourceData?.ddl || "").trim();
    if (!ddl) {
      result.missingDdlNames.push(name);
      continue;
    }

    result.ddlCount++;
    const headers = Array.isArray(table.content?.[0])
      ? table.content[0].map((item: any) => String(item ?? ""))
      : [];
    const validation = validateDDLTextAgainstHeaders_ACU(ddl, headers);
    if (!validation.valid) {
      result.invalidDdlNames.push(name);
    }
  }

  return result;
}

function readCurrentSqlTemplateCheckSafe(): SqlTemplateCheck {
  try {
    const check = readCurrentSqlTemplateCheck();
    reportedRenderFallbackCounts.delete("SQL 模板检查");
    return check;
  } catch (error) {
    const seen = (reportedRenderFallbackCounts.get("SQL 模板检查") || 0) + 1;
    reportedRenderFallbackCounts.set("SQL 模板检查", seen);
    if (seen <= 3) {
      logError_ACU("[ACU-V2] dashboard SQL 模板检查异常，已降级为空结果:", error);
    }
    return { total: 0, ddlCount: 0, missingDdlNames: [], invalidDdlNames: [] };
  }
}

function formatTableNameSamples(names: string[]): string {
  const visible = names.slice(0, 3).join("、");
  return dashboardCopy.sqlHealth.tableNameSamples(visible, names.length);
}

function buildSqlTemplateHealthItem(
  hasActiveChat: boolean,
): DashboardHealthItem {
  const action = { label: dashboardCopy.sqlHealth.action, pageId: "form-fill" };

  if (!hasActiveChat) {
    return makeHealthItem({
      key: "sql-template",
      title: dashboardCopy.sqlHealth.title,
      badge: dashboardCopy.sqlHealth.noChatBadge,
      kind: "info",
      summary: dashboardCopy.sqlHealth.noChatSummary(),
    });
  }

  const check = readCurrentSqlTemplateCheckSafe();

  if (!check.total) {
    return makeHealthItem({
      key: "sql-template",
      title: dashboardCopy.sqlHealth.title,
      badge: dashboardCopy.sqlHealth.pendingBadge,
      kind: "info",
      summary: dashboardCopy.sqlHealth.noTemplatesSummary(),
      action,
    });
  }

  if (check.missingDdlNames.length > 0) {
    return makeHealthItem({
      key: "sql-template",
      title: dashboardCopy.sqlHealth.title,
      badge: dashboardCopy.sqlHealth.missingDdlBadge,
      kind: "warning",
      summary: dashboardCopy.sqlHealth.missingDdlSummary(
        check.missingDdlNames.length,
        check.total,
        formatTableNameSamples(check.missingDdlNames),
      ),
      action,
    });
  }

  if (check.invalidDdlNames.length > 0) {
    return makeHealthItem({
      key: "sql-template",
      title: dashboardCopy.sqlHealth.title,
      badge: dashboardCopy.sqlHealth.invalidDdlBadge,
      kind: "error",
      summary: dashboardCopy.sqlHealth.invalidDdlSummary(
        check.invalidDdlNames.length,
        check.total,
        formatTableNameSamples(check.invalidDdlNames),
      ),
      action,
    });
  }

  return makeHealthItem({
    key: "sql-template",
    title: dashboardCopy.sqlHealth.title,
    badge: dashboardCopy.sqlHealth.templateMatchBadge,
    kind: "ok",
    summary: dashboardCopy.sqlHealth.templateMatchSummary(check.total),
  });
}

function buildVectorHealthItem(): DashboardHealthItem {
  const enabled = settings_ACU.summaryVectorIndexModeDefault === true;
  if (!enabled) {
    return makeHealthItem({
      key: "vector",
      title: dashboardCopy.vectorHealth.title,
      badge: dashboardCopy.vectorHealth.disabledBadge,
      kind: "info",
      summary: dashboardCopy.vectorHealth.disabledSummary,
    });
  }
  try {
    const validation = validateSummaryVectorIndexConfig_ACU(
      getCurrentVectorMemoryConfig_ACU(),
    );
    if (!validation.valid) {
      const readableErrors = formatVectorConfigErrors(validation.errors);
      return makeHealthItem({
        key: "vector",
        title: dashboardCopy.vectorHealth.title,
        badge: dashboardCopy.vectorHealth.incompleteBadge,
        kind: "warning",
        summary: dashboardCopy.vectorHealth.incompleteSummary(readableErrors),
        action: {
          label: dashboardCopy.vectorHealth.configureAction,
          pageId: "vector-index",
        },
      });
    }
    return makeHealthItem({
      key: "vector",
      title: dashboardCopy.vectorHealth.title,
      badge: dashboardCopy.vectorHealth.configuredBadge,
      kind: "ok",
      summary: dashboardCopy.vectorHealth.configuredSummary,
    });
  } catch (error: any) {
    return makeHealthItem({
      key: "vector",
      title: dashboardCopy.vectorHealth.title,
      badge: dashboardCopy.vectorHealth.readFailedBadge,
      kind: "error",
      summary: dashboardCopy.vectorHealth.readFailedSummary(
        error?.message || dashboardCopy.vectorHealth.readFailedFallback,
      ),
      action: {
        label: dashboardCopy.vectorHealth.configureAction,
        pageId: "vector-index",
      },
    });
  }
}

function formatVectorConfigErrors(errors: string[]): string[] {
  return errors.map((error) => {
    if (error.includes("embeddingEndpoint")) {
      return dashboardCopy.vectorHealth.missingEmbeddingEndpoint;
    }
    if (error.includes("embeddingModel")) {
      return dashboardCopy.vectorHealth.missingEmbeddingModel;
    }
    if (error.includes("rerankEndpoint") || error.includes("rerankModel")) {
      return dashboardCopy.vectorHealth.rerankPairRequired;
    }
    return error;
  });
}

function interpretLogEntry(entry: LogEntry): string {
  const message = String(entry.message || "");
  if (
    /API未配置|API未就绪|API请求失败|自定义API的URL或模型未配置|TavernHelper\.generateRaw|未选择酒馆连接预设|无法找到ID为|没有配置API|没有选择预设/.test(
      message,
    )
  ) {
    return dashboardCopy.logs.apiIssue;
  }
  if (
    /AI响应中未找到完整有效的 <tableEdit>|No recognizable table edit block|AI回复过短|解析或应用AI更新时出错/.test(
      message,
    )
  ) {
    return dashboardCopy.logs.outputFormatIssue;
  }
  if (
    /Primary JSON parse failed|JSON sanitization pipeline failed|Sanitized JSON parse failed|Failed to parse command line|Skipping malformed/.test(
      message,
    )
  ) {
    return dashboardCopy.logs.commandParseIssue;
  }
  if (
    /\[SQL Mode\] SQL 执行失败|no such table|no such column|UNIQUE constraint|\[SQL\] 表达式执行失败|\[ORM\]/.test(
      message,
    )
  ) {
    return dashboardCopy.logs.sqlIssue;
  }
  if (
    /无法将更新后的数据库保存到聊天记录|saveChat|setChatMessages|Save failed|Save aborted|聊天记录为空/.test(
      message,
    )
  ) {
    return dashboardCopy.logs.saveIssue;
  }
  return entry.level === "error"
    ? dashboardCopy.logs.genericError
    : dashboardCopy.logs.genericWarning;
}

function buildLogHealthItem(showDeveloperDiagnostics: boolean): DashboardHealthItem {
  // 健康卡只要「各级别条数」与「最近一条错误」：用 O(1) 增量计数 + 尾部只读，
  // 不再整表拷贝 5 万条再过滤两遍（日志持续写入时那是逐条 O(n) 的卡顿源）。
  const counts = getLogCountsByLevel_ACU();
  const errorCount = counts.error || 0;
  const warnCount = counts.warn || 0;
  const recentErrors = errorCount > 0
    ? getRecentLogs_ACU(200).filter((entry) => entry.level === "error")
    : [];
  if (!errorCount || recentErrors.length === 0) {
    return makeHealthItem({
      key: "logs",
      title: dashboardCopy.logs.title,
      badge: dashboardCopy.logs.noErrorBadge,
      kind: "ok",
      summary: dashboardCopy.logs.noErrorSummary(
        showDeveloperDiagnostics ? warnCount : 0,
        showDeveloperDiagnostics,
      ),
    });
  }
  const latest = recentErrors[recentErrors.length - 1];
  return makeHealthItem({
    key: "logs",
    title: dashboardCopy.logs.title,
    badge: dashboardCopy.logs.errorBadge(errorCount),
    kind: "error",
    summary: dashboardCopy.logs.errorSummary(
      interpretLogEntry(latest),
      errorCount,
      warnCount,
      latest.tag,
    ),
    action: { label: dashboardCopy.logs.action, pageId: "advanced-tools" },
  });
}

export function useDashboardPage(): DashboardPageState {
  const {
    developerOptionsEnabled,
    setDeveloperOptionsEnabled,
    refresh: refreshDevOptions,
  } = useDevOptions();
  const initial = safeReadSnapshot();
  const chatFileIdentifier = ref(initial.chatFileIdentifier);
  const coreApisReady = ref(initial.coreApisReady);
  const isolationKey = ref(initial.isolationKey);
  const dataRefreshTick = ref(0);
  const logRefreshTick = ref(0);
  let unsubscribeLogs: (() => void) | null = null;
  let unsubscribeLogsClear: (() => void) | null = null;
  let unsubscribeFillRunEnded: (() => void) | null = null;
  let logRefreshQueued = false;

  const sheetKeys = computed(() => {
    void dataRefreshTick.value;
    return currentSheetKeys();
  });

  const hasTables = computed(() => sheetKeys.value.length > 0);
  const aiMessageCount = computed(() => {
    void dataRefreshTick.value;
    return countAiMessages();
  });

  const tableRows = computed<DashboardTableStatusRow[]>(() => withRenderFallback("表格状态行",
    [] as DashboardTableStatusRow[],
    (): DashboardTableStatusRow[] => {
      void dataRefreshTick.value;
      const displayData = getCurrentTableDisplayData_ACU();
      if (!displayData) return [];
      const chat = getChatArray_ACU();
      const currentIsolationKey = getCurrentIsolationKey_ACU();

      // 批量解析所有表的历史状态（单次扫描 chat），避免每表各自全量逆序扫描
      const historyStates = resolveTableHistoryStatesFromChat_ACU(
        chat,
        sheetKeys.value.map((key) => {
          const table = displayData[key] || {};
          return {
            sheetKey: key,
            isSummaryTable: isSummaryOrOutlineTable_ACU(
              String(table.name || ""),
            ),
            isolationKey: currentIsolationKey,
            settings: settings_ACU,
          };
        }),
      );

      const totalAi = aiMessageCount.value;
      // 没打开聊天时宿主消息数组里可能只剩欢迎页消息：不能算成待填楼层，不标「就绪」。
      const hasActiveChat = hasActiveChatContext(chatFileIdentifier.value);
      const globalFrequency = normalizePositiveInteger_ACU(
        settings_ACU.autoUpdateFrequency,
        1,
      );
      const globalSkip = normalizeNonNegativeInteger_ACU(
        settings_ACU.skipUpdateFloors,
        0,
      );

      return sheetKeys.value.map((key) => {
        const table = displayData[key] || {};
        const config = table.updateConfig || {};
        const rawFrequency = Number.isFinite(config.updateFrequency)
          ? Math.trunc(config.updateFrequency)
          : -1;
        const rawSkip = Number.isFinite(config.skipFloors)
          ? Math.trunc(config.skipFloors)
          : -1;
        const frequency = rawFrequency === -1 ? globalFrequency : rawFrequency;
        const skip = Math.max(0, rawSkip === -1 ? globalSkip : rawSkip);
        const disabled = frequency <= 0;
        const history = historyStates.get(key) || {
          latestAiMessageIndex: -1,
          latestDataMessageIndex: -1,
          lastTrackedUpdateMessageIndex: -1,
          latestDataAiFloor: 0,
          lastTrackedUpdateAiFloor: 0,
          hasAnyData: false,
          hasTrackedUpdate: false,
        };
        const lastFloor = history.lastTrackedUpdateAiFloor;
        const found = history.hasTrackedUpdate;

        if (disabled) {
          return {
            key,
            name: String(table.name || key),
            frequency,
            skip,
            unrecorded: found ? Math.max(0, totalAi - lastFloor) : 0,
            effectiveUnrecorded: found
              ? Math.max(0, totalAi - skip - lastFloor)
              : Math.max(0, totalAi - skip),
            lastUpdatedAiFloor: lastFloor,
            nextTriggerAiFloor: null as number | null,
            hasTrackedUpdate: found,
            hasAnyData: history.hasAnyData,
            frequencyLabel: dashboardCopy.tableStatus.none,
            unrecordedLabel: found
              ? String(Math.max(0, totalAi - lastFloor))
              : "—",
            lastUpdatedLabel: found
              ? String(lastFloor)
              : dashboardCopy.tableStatus.notInitialized,
            nextTriggerLabel: dashboardCopy.tableStatus.none,
            ready: false,
            disabled: true,
          };
        }

        const effectiveUnrecorded = found
          ? Math.max(0, totalAi - skip - lastFloor)
          : 0;
        const effectiveInitialUnrecorded = found
          ? effectiveUnrecorded
          : Math.max(0, totalAi - skip);
        const nextTriggerAiFloor = found ? lastFloor + frequency + skip : null;
        return {
          key,
          name: String(table.name || key),
          frequency,
          skip,
          unrecorded: found ? Math.max(0, totalAi - lastFloor) : (hasActiveChat ? totalAi : 0),
          effectiveUnrecorded: effectiveInitialUnrecorded,
          lastUpdatedAiFloor: lastFloor,
          nextTriggerAiFloor,
          hasTrackedUpdate: found,
          hasAnyData: history.hasAnyData,
          frequencyLabel: String(frequency),
          unrecordedLabel: found
            ? String(Math.max(0, totalAi - lastFloor))
            : (hasActiveChat ? String(totalAi) : "—"),
          lastUpdatedLabel: found
            ? String(lastFloor)
            : dashboardCopy.tableStatus.notInitialized,
          nextTriggerLabel: found
            ? String(lastFloor + frequency + skip)
            : dashboardCopy.tableStatus.pendingInitial,
          // 与自动填表的触发判断同口径：还没填过的表，未记录楼数达到频率时这一轮同样会填，一样标「就绪」。
          ready: hasActiveChat && effectiveInitialUnrecorded >= frequency,
          disabled: false,
        };
      });
  }));

  /** 基础设置 — 同一聊天里时不时开关的功能。 */
  const basicToggles = computed<DashboardToggleItem[]>(() => withRenderFallback("基础开关",
    [] as DashboardToggleItem[],
    (): DashboardToggleItem[] => {
      void dataRefreshTick.value;
      const flightMode = getCurrentFlightModeState_ACU();
      const hasActiveChat = hasActiveChatContext(chatFileIdentifier.value);
      return [
        {
          key: "flightMode",
          label: dashboardCopy.toggles.flightMode.label,
          description: dashboardCopy.toggles.flightMode.description,
          value: flightMode.enabled,
          disabled: !hasActiveChat,
        },
        {
          key: "autoUpdateEnabled",
          label: dashboardCopy.toggles.autoUpdate.label,
          description: dashboardCopy.toggles.autoUpdate.description,
          value: settings_ACU.autoUpdateEnabled !== false,
        },
        {
          key: "toastMuteEnabled",
          label: dashboardCopy.toggles.toastMute.label,
          description: dashboardCopy.toggles.toastMute.description,
          value: settings_ACU.toastMuteEnabled === true,
        },
      ];
  }));

  /** 高级设置 — 配置后基本不动；动了出问题是正常的。 */
  const advancedToggles = computed<DashboardToggleItem[]>(() => withRenderFallback("高级开关",
    [] as DashboardToggleItem[],
    (): DashboardToggleItem[] => {
      void dataRefreshTick.value;
      const items: DashboardToggleItem[] = [
        {
          key: "plotEnabled",
          label: dashboardCopy.toggles.plot.label,
          description: dashboardCopy.toggles.plot.description,
          value: settings_ACU.plotSettings?.enabled === true,
        },
        {
          key: "decisionRecallEnabled",
          label: dashboardCopy.toggles.decisionRecall.label,
          description: dashboardCopy.toggles.decisionRecall.description,
          value: settings_ACU.decisionRecallSettings?.enabled === true,
        },
        {
          key: "continuationPageEnabled",
          label: dashboardCopy.toggles.continuation.label,
          description: dashboardCopy.toggles.continuation.description,
          value: settings_ACU.continuationPageEnabled !== false,
        },
      ];
      items.push({
        key: "contentReplaceEnabled",
        label: dashboardCopy.toggles.contentReplace.label,
        description: dashboardCopy.toggles.contentReplace.description,
        value: isContentReplaceEnabledBySettings(),
      });
      items.push(
        {
          key: "summaryVectorIndexModeEnabled",
          label: dashboardCopy.toggles.vector.label,
          description: isLocalRecallActive_ACU(settings_ACU.decisionRecallSettings)
            ? "本地召回生效期间暂停交火自动检索和索引更新，原设置保留。"
            : dashboardCopy.toggles.vector.description,
          value: settings_ACU.summaryVectorIndexModeDefault === true,
        },
        {
          key: "developerOptionsEnabled",
          label: dashboardCopy.developerToggle.label,
          description: dashboardCopy.developerToggle.description,
          value: developerOptionsEnabled.value,
        },
      );
      return items;
  }));

  const healthItems = computed<DashboardHealthItem[]>(() => withRenderFallback("运行概览",
    [
      makeHealthItem({
        key: "dashboard-fallback",
        title: "运行日志",
        badge: "暂不可用",
        kind: "error",
        summary: "运行概览暂不可用，已记录诊断，请去高级工具查看运行日志。",
        action: { label: "查看运行日志", pageId: "advanced-tools" },
      }),
    ],
    (): DashboardHealthItem[] => {
      void dataRefreshTick.value;
      const hasActiveChat = hasActiveChatContext(chatFileIdentifier.value);
      return [
        buildApiHealthItem(coreApisReady.value),
        buildTableHealthItem(
          tableRows.value,
          hasTables.value,
          aiMessageCount.value,
          hasActiveChat,
        ),
        buildSqlTemplateHealthItem(
          hasActiveChat,
        ),
        buildVectorHealthItem(),
      ];
  }));

  const logHealthItem = computed<DashboardHealthItem>(() => withRenderFallback("运行日志卡",
    makeHealthItem({
      key: "dashboard-log-fallback",
      title: "运行日志",
      badge: "暂不可用",
      kind: "error",
      summary: "运行日志卡暂不可用，已记录诊断，请去高级工具查看运行日志。",
      action: { label: "查看运行日志", pageId: "advanced-tools" },
    }),
    (): DashboardHealthItem => {
      void logRefreshTick.value;
      return buildLogHealthItem(developerOptionsEnabled.value === true);
    }));

  const contentReplaceGateEnabled = computed(() => {
    void dataRefreshTick.value;
    return isContentReplaceEnabledBySettings();
  });

  onMounted(() => {
    unsubscribeLogs = subscribe((entry) => {
      if (entry.level === "debug") return;
      if (!deferLogRefresh) {
        logRefreshTick.value++;
        return;
      }
      if (!logRefreshQueued) {
        logRefreshQueued = true;
        queueMicrotask(() => {
          logRefreshQueued = false;
          logRefreshTick.value++;
        });
      }
    });
    // 清空不产日志条目：健康卡片的「N 个错误」必须跟着清空走，否则会一直显示已清掉的旧计数。
    unsubscribeLogsClear = subscribeToClear(() => {
      logRefreshTick.value++;
    });
    // 页面开着时一轮填表结束：表格状态当场从「就绪」变成新的上次更新楼层，不用切走再切回来。
    unsubscribeFillRunEnded = onTableFillRunEnded_ACU(() => {
      dataRefreshTick.value++;
    });
  });

  onBeforeUnmount(() => {
    unsubscribeLogs?.();
    unsubscribeLogs = null;
    unsubscribeLogsClear?.();
    unsubscribeLogsClear = null;
    unsubscribeFillRunEnded?.();
    unsubscribeFillRunEnded = null;
  });

  async function refresh(): Promise<void> {
    refreshDevOptions();
    syncContentReplaceAvailability();
    const next = safeReadSnapshot();
    chatFileIdentifier.value = next.chatFileIdentifier;
    coreApisReady.value = next.coreApisReady;
    isolationKey.value = next.isolationKey;
    dataRefreshTick.value++;
  }

  async function setFlightMode(
    enabled: boolean,
    options: DashboardFlightModeOptions = {},
  ): Promise<DashboardFlightModeResult> {
    if (flightModeTransitionInFlight_ACU) {
      return { ok: false, reason: "busy", error: "飞行模式正在切换，请等当前操作完成。" };
    }
    if (!isChatActionScopeCurrent_ACU(options.scope)) {
      return { ok: false, reason: "context_changed", error: CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU };
    }
    flightModeTransitionInFlight_ACU = true;
    try {
      return enabled
        ? await enableFlightMode_ACU()
        : await disableFlightMode_ACU({ confirmTemplateScopeChange: options.confirmTemplateScopeChange });
    } catch (error: any) {
      return {
        ok: false,
        reason: "commit_failed",
        error: error?.message || String(error || "飞行模式切换失败。"),
      };
    } finally {
      try {
        await refresh();
      } finally {
        flightModeTransitionInFlight_ACU = false;
      }
    }
  }

  function setToggle(key: string, value: boolean): void {
    if (key === "plotEnabled") {
      const next = !!value;
      try {
        setGlobalPlotEnabled_ACU(next);
      } catch {
        if (
          !settings_ACU.plotSettings ||
          typeof settings_ACU.plotSettings !== "object"
        ) {
          settings_ACU.plotSettings = {};
        }
        settings_ACU.plotSettings.enabled = next;
      }
      saveSettings_ACU();
    } else if (key === "decisionRecallEnabled") {
      setDecisionRecallEnabled_ACU(!!value);
      saveSettings_ACU();
    } else if (key === "summaryVectorIndexModeEnabled") {
      setSummaryVectorIndexMode_ACU(!!value);
    } else if (key === "continuationPageEnabled") {
      settings_ACU[key] = !!value;
      saveSettings_ACU();
    } else if (key === "developerOptionsEnabled") {
      setDeveloperOptionsEnabled(!!value);
    } else if (key === "contentReplaceEnabled") {
      setContentReplaceEnabledBySettings(!!value);
      saveSettings_ACU();
    } else if (key === "autoUpdateEnabled" || key === "toastMuteEnabled") {
      settings_ACU[key] = !!value;
      saveSettings_ACU();
    }
    dataRefreshTick.value++;
  }

  return {
    chatFileIdentifier,
    aiMessageCount,
    coreApisReady,
    isolationKey,
    tableRows,
    hasTables,
    basicToggles,
    advancedToggles,
    healthItems,
    logHealthItem,
    contentReplaceGateEnabled,
    refresh,
    setFlightMode,
    setToggle,
  };
}


