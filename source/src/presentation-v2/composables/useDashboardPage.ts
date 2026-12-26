import {
  computed,
  onBeforeUnmount,
  onMounted,
  ref,
  type ComputedRef,
  type Ref,
} from 'vue';
import { isAiFloor } from '../../core/ai-floor';
import {
  matchesDDLColumnHeader,
  parseDDLColumnComments,
  parseDDLColumnInfos,
} from '../../core/sql-ddl';
import { getSortedSheets, type TableSheet } from '../../core/table-model';
import type { ApiPresetConfig } from '../../domain/contracts';
import { isLocalRecallActive, normalizeRecallSettings } from '../../domain/recall/recall-settings';
import { isSummaryOrChronicleSheet } from '../../domain/table/summary-timeline';
import {
  getUiBridge,
  getUiLogBuffer,
  getUiLogger,
  onTableFillRunEnded,
  readSectionFromSettings,
} from '../../ui-bridge/runtime-context';
import type { UiLogEntry } from '../../ui-bridge/log-buffer';
import { dashboardCopy } from '../copy/dashboard-copy';
import { setContentReplaceEnabledBySettings } from '../stores/content-replace-gate';
import { useToastStore } from '../stores/toast-store';
import { useDevOptions } from './useDevOptions';
import {
  CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU,
  isChatActionScopeCurrent_ACU,
  readManualFillProgress_ACU,
  type ChatActionScope_ACU,
} from './chat-action-scope';
import { deriveTrackedAiFloorBySheet } from './useManualUpdate';

type HealthKind = 'ok' | 'info' | 'warning' | 'error';
type BadgeVariant = 'neutral' | 'accent' | 'success' | 'warning' | 'danger';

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

export interface FlightModeTransitionResult_ACU {
  ok: boolean;
  reason?: string;
  error?: string;
  enabled?: boolean;
  visibleChronicleRowCount?: number;
}

export interface DashboardFlightModeOptions {
  confirmTemplateScopeChange?: boolean;
  scope?: ChatActionScope_ACU | null;
}

export type DashboardFlightModeResult =
  | FlightModeTransitionResult_ACU
  | { ok: false; reason: 'busy' | 'context_changed'; error: string };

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
  /** Resolves false when persistence failed (withWrite ok:false) so callers must not claim success. */
  setToggle: (key: string, value: boolean) => Promise<boolean>;
}

interface FlightTransitionService {
  transitionFlightMode(
    enabled: boolean,
    options?: { readonly messageIndex?: number; readonly confirmTemplateScopeChange?: boolean },
  ): Promise<{
    readonly ok: boolean;
    readonly state: { readonly enabled: boolean };
    readonly reason?: string;
    readonly visibleCount?: number;
  }>;
}

function safeHealthItem(
  key: string,
  title: string,
  builder: () => DashboardHealthItem,
): DashboardHealthItem {
  try {
    return builder();
  } catch {
    return makeHealthItem({
      key,
      title,
      badge: dashboardCopy.vectorHealth.readFailedBadge,
      kind: 'error',
      summary: '该项状态读取失败，请刷新页面后重试。',
    });
  }
}

let flightModeTransitionInFlight = false;

interface Snapshot {
  chatFileIdentifier: string;
  coreApisReady: boolean;
  isolationKey: string;
}

function safeReadSnapshot(): Snapshot {
  const bridge = getUiBridge();
  if (!bridge) {
    return { chatFileIdentifier: '', coreApisReady: false, isolationKey: '' };
  }
  return {
    chatFileIdentifier: String(bridge.runtime.services.host.getChatId() ?? ''),
    coreApisReady: true,
    isolationKey: String(bridge.runtime.services.settings.getActiveIsolationCode() ?? ''),
  };
}

function hasActiveChatContext(chatFileIdentifier: string): boolean {
  const normalized = String(chatFileIdentifier || '').trim();
  return !!normalized && normalized !== 'unknown_chat_init';
}

function countAiMessages(): number {
  const bridge = getUiBridge();
  if (!bridge) return 0;
  try {
    return bridge.runtime.services.host
      .getChat()
      .filter(msg => isAiFloor(msg) && msg.role !== 'system').length;
  } catch {
    return 0;
  }
}

function normalizePositiveInteger(value: unknown, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 1) return fallback;
  return Math.floor(num);
}

function normalizeNonNegativeInteger(value: unknown, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.floor(num);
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
    ok: 'success',
    info: 'neutral',
    warning: 'warning',
    error: 'danger',
  };
  const iconByKind: Record<HealthKind, string> = {
    ok: 'fa-solid fa-check',
    info: 'fa-solid fa-circle-info',
    warning: 'fa-solid fa-triangle-exclamation',
    error: 'fa-solid fa-circle-exclamation',
  };
  return {
    ...input,
    badgeVariant: badgeVariantByKind[input.kind],
    iconClass: input.iconClass || iconByKind[input.kind],
  };
}

interface ChatBoundApiPresetResolver {
  resolveChatBoundApiPreset?: (chatKey: string) => ApiPresetConfig | null | undefined;
}

function readChatBoundPresetRef(
  sections: Readonly<Record<string, unknown>>,
  chatKey: string,
): string {
  const raw = sections['apiPresetBindingsByChat'];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return '';
  const entry = (raw as Record<string, unknown>)[chatKey];
  if (typeof entry === 'string') return entry.trim();
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const record = entry as Record<string, unknown>;
    for (const key of ['presetName', 'presetId', 'name', 'id']) {
      const value = record[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  }
  return '';
}

function buildApiHealthItem(coreReady: boolean, chatKey = ''): DashboardHealthItem {
  const action = { label: dashboardCopy.api.action, pageId: 'api' };
  const bridge = getUiBridge();
  if (!coreReady || !bridge) {
    return makeHealthItem({
      key: 'api',
      title: dashboardCopy.api.title,
      badge: dashboardCopy.api.unavailableBadge,
      kind: 'error',
      summary: dashboardCopy.api.unavailableSummary,
      action,
    });
  }
  // UI-13: the health card must reflect the preset the API page shows as
  // current — chat-bound preset first (master `resolveCurrentApiPreset`),
  // then the user's active preset (`profile.activeApiPresetId`) — not the
  // table-fill feature preset. The table preset is only the fallback when
  // no active preset is set/found.
  const settings = bridge.runtime.services.settings;
  let preset: ApiPresetConfig | null = null;
  if (chatKey) {
    try {
      const resolver = settings as unknown as ChatBoundApiPresetResolver;
      preset = resolver.resolveChatBoundApiPreset?.(chatKey) ?? null;
    } catch {
      preset = null;
    }
    if (!preset) {
      try {
        const boundRef = readChatBoundPresetRef(settings.getActiveProfile().sections, chatKey);
        if (boundRef) {
          preset = settings.listApiPresets().find(item => item.id === boundRef || item.name === boundRef) ?? null;
        }
      } catch {
        preset = null;
      }
    }
  }
  if (!preset) {
    try {
      const activeId = settings.getActiveProfile().activeApiPresetId?.trim() ?? '';
      if (activeId) {
        preset = settings.listApiPresets().find(item => item.id === activeId || item.name === activeId) ?? null;
      }
    } catch {
      preset = null;
    }
  }
  if (!preset) {
    try {
      preset = settings.resolveApiPreset('table');
    } catch {
      preset = null;
    }
  }
  const endpoint = (preset?.endpoint ?? '').trim();
  const model = (preset?.model ?? '').trim();
  if (!endpoint || !model) {
    const missing = [
      endpoint ? '' : dashboardCopy.api.endpointField,
      model ? '' : dashboardCopy.api.modelField,
    ].filter(Boolean).join('、');
    const issue = dashboardCopy.api.missingIssue(missing);
    return makeHealthItem({
      key: 'api',
      title: dashboardCopy.api.title,
      badge: dashboardCopy.api.unconfiguredBadge,
      kind: 'error',
      summary: preset?.name
        ? dashboardCopy.api.namedPresetNotReady(preset.name, issue)
        : dashboardCopy.api.noUsablePreset(issue),
      action,
    });
  }
  return makeHealthItem({
    key: 'api',
    title: dashboardCopy.api.title,
    badge: dashboardCopy.api.configuredBadge,
    kind: 'ok',
    summary: preset?.name
      ? dashboardCopy.api.namedPresetReady(preset.name, model)
      : dashboardCopy.api.configReadyWithoutPreset(model),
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
      key: 'tables',
      title: dashboardCopy.tableHealth.title,
      badge: dashboardCopy.tableHealth.noChatBadge,
      kind: 'info',
      summary: dashboardCopy.tableHealth.noChatSummary,
    });
  }
  if (!hasTables) {
    return makeHealthItem({
      key: 'tables',
      title: dashboardCopy.tableHealth.title,
      badge: dashboardCopy.tableHealth.notLoadedBadge,
      kind: 'info',
      summary: dashboardCopy.tableHealth.notLoadedSummary(totalAi),
      action: { label: dashboardCopy.tableHealth.updateSettingsAction, pageId: 'form-fill' },
    });
  }
  const activeRows = rows.filter(row => !row.disabled);
  const dueRows = activeRows.filter(row => row.ready && row.hasTrackedUpdate);
  const initialDueRows = activeRows.filter(row => row.ready && !row.hasTrackedUpdate);
  if (dueRows.length || initialDueRows.length) {
    const maxOverdue = dueRows.reduce(
      (max, row) => Math.max(max, row.effectiveUnrecorded - row.frequency),
      0,
    );
    const issueCount = dueRows.length + initialDueRows.length;
    const detailParts = [
      dueRows.length ? dashboardCopy.tableHealth.dueRowsDetail(dueRows.length) : '',
      initialDueRows.length ? dashboardCopy.tableHealth.initialDueRowsDetail(initialDueRows.length) : '',
      maxOverdue > 0 ? dashboardCopy.tableHealth.maxOverdueDetail(maxOverdue) : '',
    ].filter(Boolean);
    return makeHealthItem({
      key: 'tables',
      title: dashboardCopy.tableHealth.title,
      badge: dashboardCopy.tableHealth.overdueBadge,
      kind: 'info',
      summary: dashboardCopy.tableHealth.overdueSummary(issueCount, detailParts.join('；')),
      action: { label: dashboardCopy.tableHealth.statusAction, pageId: 'form-fill' },
    });
  }
  const disabledCount = rows.filter(row => row.disabled).length;
  return makeHealthItem({
    key: 'tables',
    title: dashboardCopy.tableHealth.title,
    badge: dashboardCopy.tableHealth.okBadge,
    kind: 'ok',
    summary: dashboardCopy.tableHealth.okSummary(activeRows.length, totalAi, disabledCount),
  });
}

function formatTableNameSamples(names: string[]): string {
  const visible = names.slice(0, 3).join('、');
  return dashboardCopy.sqlHealth.tableNameSamples(visible, names.length);
}

function buildSqlTemplateHealthItem(hasActiveChat: boolean, sheets: readonly TableSheet[]): DashboardHealthItem {
  const action = { label: dashboardCopy.sqlHealth.action, pageId: 'form-fill' };
  if (!hasActiveChat) {
    return makeHealthItem({
      key: 'sql-template',
      title: dashboardCopy.sqlHealth.title,
      badge: dashboardCopy.sqlHealth.noChatBadge,
      kind: 'info',
      summary: dashboardCopy.sqlHealth.noChatSummary(),
    });
  }
  if (sheets.length === 0) {
    return makeHealthItem({
      key: 'sql-template',
      title: dashboardCopy.sqlHealth.title,
      badge: dashboardCopy.sqlHealth.pendingBadge,
      kind: 'info',
      summary: dashboardCopy.sqlHealth.noTemplatesSummary(),
      action,
    });
  }
  const missingDdlNames: string[] = [];
  const invalidDdlNames: string[] = [];
  for (const sheet of sheets) {
    const ddl = String(sheet.sourceData?.ddl ?? '').trim();
    if (!ddl) {
      missingDdlNames.push(sheet.name || sheet.uid);
      continue;
    }
    const cols = parseDDLColumnInfos(ddl);
    const headers = sheet.content[0] ?? [];
    const comments = parseDDLColumnComments(ddl);
    const namesMatch = cols.length === headers.length
      && cols.every((col, index) =>
        matchesDDLColumnHeader(
          col.sqlName,
          comments.get(col.sqlName) ?? col.comment,
          String(headers[index] ?? ''),
        ),
      );
    if (!namesMatch) {
      invalidDdlNames.push(sheet.name || sheet.uid);
    }
  }
  if (missingDdlNames.length > 0) {
    return makeHealthItem({
      key: 'sql-template',
      title: dashboardCopy.sqlHealth.title,
      badge: dashboardCopy.sqlHealth.missingDdlBadge,
      kind: 'warning',
      summary: dashboardCopy.sqlHealth.missingDdlSummary(
        missingDdlNames.length,
        sheets.length,
        formatTableNameSamples(missingDdlNames),
      ),
      action,
    });
  }
  if (invalidDdlNames.length > 0) {
    return makeHealthItem({
      key: 'sql-template',
      title: dashboardCopy.sqlHealth.title,
      badge: dashboardCopy.sqlHealth.invalidDdlBadge,
      kind: 'error',
      summary: dashboardCopy.sqlHealth.invalidDdlSummary(
        invalidDdlNames.length,
        sheets.length,
        formatTableNameSamples(invalidDdlNames),
      ),
      action,
    });
  }
  return makeHealthItem({
    key: 'sql-template',
    title: dashboardCopy.sqlHealth.title,
    badge: dashboardCopy.sqlHealth.templateMatchBadge,
    kind: 'ok',
    summary: dashboardCopy.sqlHealth.templateMatchSummary(sheets.length),
  });
}

function buildVectorHealthItem(): DashboardHealthItem {
  const bridge = getUiBridge();
  const enabled = bridge?.runtime.services.settings.getSnapshot().globalMeta.summaryVectorIndexModeGlobal === true;
  if (!enabled) {
    return makeHealthItem({
      key: 'vector',
      title: dashboardCopy.vectorHealth.title,
      badge: dashboardCopy.vectorHealth.disabledBadge,
      kind: 'info',
      summary: dashboardCopy.vectorHealth.disabledSummary,
    });
  }
  let cfg: ReturnType<typeof bridge.runtime.services.vector.getConfig>;
  try {
    cfg = bridge.runtime.services.vector.getConfig();
  } catch (error) {
    return makeHealthItem({
      key: 'vector',
      title: dashboardCopy.vectorHealth.title,
      badge: dashboardCopy.vectorHealth.readFailedBadge,
      kind: 'error',
      summary: dashboardCopy.vectorHealth.readFailedSummary(
        error instanceof Error ? error.message : dashboardCopy.vectorHealth.readFailedFallback,
      ),
      action: { label: dashboardCopy.vectorHealth.configureAction, pageId: 'vector-index' },
    });
  }
  const errors: string[] = [];
  if (!cfg.embeddingEndpoint.trim()) errors.push(dashboardCopy.vectorHealth.missingEmbeddingEndpoint);
  if (!cfg.embeddingModel.trim()) errors.push(dashboardCopy.vectorHealth.missingEmbeddingModel);
  if (cfg.rerankEnabled && (!cfg.rerankEndpoint.trim() || !cfg.rerankModel.trim())) {
    errors.push(dashboardCopy.vectorHealth.rerankPairRequired);
  }
  if (errors.length > 0) {
    return makeHealthItem({
      key: 'vector',
      title: dashboardCopy.vectorHealth.title,
      badge: dashboardCopy.vectorHealth.incompleteBadge,
      kind: 'warning',
      summary: dashboardCopy.vectorHealth.incompleteSummary(errors),
      action: { label: dashboardCopy.vectorHealth.configureAction, pageId: 'vector-index' },
    });
  }
  return makeHealthItem({
    key: 'vector',
    title: dashboardCopy.vectorHealth.title,
    badge: dashboardCopy.vectorHealth.configuredBadge,
    kind: 'ok',
    summary: dashboardCopy.vectorHealth.configuredSummary,
  });
}

function interpretLogEntry(entry: UiLogEntry): string {
  const message = entry.message;
  if (/API未配置|API未就绪|API请求失败|endpoint|model/i.test(message)) return dashboardCopy.logs.apiIssue;
  if (/无法将更新后的数据库保存到聊天记录|保存到聊天记录失败|聊天记录.*保存失败|saveChat|Save failed|Save aborted/i.test(message)) return dashboardCopy.logs.saveIssue;
  if (/<tableEdit>|output format/i.test(message)) return dashboardCopy.logs.outputFormatIssue;
  if (/JSON parse|Malformed/i.test(message)) return dashboardCopy.logs.commandParseIssue;
  if (/SQL|no such table|no such column|UNIQUE constraint/i.test(message)) return dashboardCopy.logs.sqlIssue;
  return entry.level === 'error' ? dashboardCopy.logs.genericError : dashboardCopy.logs.genericWarning;
}

function logEntryTag(entry: UiLogEntry): string {
  const match = entry.message.match(/^\[([^\]]{1,32})\]/);
  return match?.[1] ?? 'UDB-V3';
}

interface DashboardLogCounts {
  errorCount: number;
  warnCount: number;
  latestError: UiLogEntry | null;
}

function buildLogHealthItem(
  showDeveloperDiagnostics: boolean,
  counts: DashboardLogCounts,
): DashboardHealthItem {
  const { errorCount, warnCount, latestError } = counts;
  if (errorCount === 0 || !latestError) {
    return makeHealthItem({
      key: 'logs',
      title: dashboardCopy.logs.title,
      badge: dashboardCopy.logs.noErrorBadge,
      kind: 'ok',
      summary: dashboardCopy.logs.noErrorSummary(showDeveloperDiagnostics ? warnCount : 0, showDeveloperDiagnostics),
    });
  }
  const latest = latestError;
  return makeHealthItem({
    key: 'logs',
    title: dashboardCopy.logs.title,
    badge: dashboardCopy.logs.errorBadge(errorCount),
    kind: 'error',
    summary: dashboardCopy.logs.errorSummary(
      interpretLogEntry(latest),
      errorCount,
      warnCount,
      logEntryTag(latest),
    ),
    action: { label: dashboardCopy.logs.action, pageId: 'advanced-tools' },
  });
}

function countAiFloorsUpTo(chat: readonly unknown[], maxIndex: number): number {
  if (!Array.isArray(chat) || maxIndex < 0) return 0;
  const end = Math.min(chat.length - 1, Math.trunc(maxIndex));
  let count = 0;
  for (let i = 0; i <= end; i += 1) {
    if (isAiFloor(chat[i])) {
      count += 1;
    }
  }
  return count;
}

function readSectionBool(sectionKey: string, prop: string, fallback: boolean): boolean {
  const bridge = getUiBridge();
  if (!bridge) return fallback;
  const raw = bridge.runtime.services.settings.getActiveProfile().sections[sectionKey];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fallback;
  const value = (raw as Record<string, unknown>)[prop];
  return typeof value === 'boolean' ? value : fallback;
}

export function useDashboardPage(): DashboardPageState {
  const {
    developerOptionsEnabled,
    setDeveloperOptionsEnabled,
    refresh: refreshDevOptions,
  } = useDevOptions();
  const logger = getUiLogger();
  let toastStore: ReturnType<typeof useToastStore> | null = null;
  try {
    toastStore = useToastStore();
  } catch {
    toastStore = null;
  }
  const initial = safeReadSnapshot();
  const chatFileIdentifier = ref(initial.chatFileIdentifier);
  const coreApisReady = ref(initial.coreApisReady);
  const isolationKey = ref(initial.isolationKey);
  const dataRefreshTick = ref(0);
  const logRefreshTick = ref(0);
  let unsubscribeLogs: (() => void) | null = null;
  let unsubscribeLogsClear: (() => void) | null = null;
  let unsubscribeFillRunEnded: (() => void) | null = null;
  // UI-13: O(1) incremental log counters. The buffer is scanned once to
  // seed the counters (per bound buffer); afterwards each recorded entry
  // updates them in O(1) instead of re-copying/filtering the whole ring
  // buffer on every log line. A bound-buffer swap (rebind) re-seeds.
  let logCountsBuffer: ReturnType<typeof getUiLogBuffer> | null = null;
  let logCountsSeeded = false;
  let incrementalErrorCount = 0;
  let incrementalWarnCount = 0;
  let latestErrorEntry: UiLogEntry | null = null;

  function seedLogCounts(buffer: ReturnType<typeof getUiLogBuffer>): void {
    let errors = 0;
    let warns = 0;
    let latest: UiLogEntry | null = null;
    for (const entry of buffer.getEntries()) {
      if (entry.level === 'error') {
        errors += 1;
        latest = entry;
      } else if (entry.level === 'warn') {
        warns += 1;
      }
    }
    incrementalErrorCount = errors;
    incrementalWarnCount = warns;
    latestErrorEntry = latest;
    logCountsSeeded = true;
  }

  function ensureLogSubscription(): void {
    const buffer = getUiLogBuffer();
    if (logCountsBuffer !== buffer) {
      unsubscribeLogs?.();
      unsubscribeLogsClear?.();
      unsubscribeLogs = null;
      unsubscribeLogsClear = null;
      logCountsBuffer = buffer;
      logCountsSeeded = false;
      seedLogCounts(buffer);
      unsubscribeLogs = buffer.subscribe(entry => {
        if (entry.level === 'error') {
          incrementalErrorCount += 1;
          latestErrorEntry = entry;
        } else if (entry.level === 'warn') {
          incrementalWarnCount += 1;
        }
        if (entry.level !== 'debug') {
          logRefreshTick.value += 1;
        }
      });
      unsubscribeLogsClear = buffer.subscribeToClear(() => {
        incrementalErrorCount = 0;
        incrementalWarnCount = 0;
        latestErrorEntry = null;
        logRefreshTick.value += 1;
      });
      return;
    }
    if (!logCountsSeeded) {
      seedLogCounts(buffer);
    }
  }

  const sortedSheets = computed(() => {
    void dataRefreshTick.value;
    const bridge = getUiBridge();
    const catalog = bridge?.runtime.services.table.getCatalog();
    return catalog ? getSortedSheets(catalog) : [];
  });

  const hasTables = computed(() => sortedSheets.value.length > 0);
  const aiMessageCount = computed(() => {
    void dataRefreshTick.value;
    return countAiMessages();
  });

  const tableRows = computed<DashboardTableStatusRow[]>(() => {
    void dataRefreshTick.value;
    const bridge = getUiBridge();
    if (!bridge) return [];
    const profile = bridge.runtime.services.settings.getActiveProfile();
    const session = bridge.runtime.services.table.getSessionState();
    const totalAi = aiMessageCount.value;
    const hasActiveChat = hasActiveChatContext(chatFileIdentifier.value);
    const globalFrequency = normalizePositiveInteger(profile.autoFill.updateFrequency, 1);
    const globalSkip = normalizeNonNegativeInteger(profile.autoFill.skipFloors, 0);
    let globalLastTracked = 0;
    if (session.lastFrameMessageIndex !== null && session.lastFrameMessageIndex >= 0) {
      try {
        globalLastTracked = countAiFloorsUpTo(
          bridge.runtime.services.host.getChat(),
          session.lastFrameMessageIndex,
        );
      } catch {
        globalLastTracked = 0;
      }
    }
    // Per-sheet watermarks recorded by manual/catch-up fills for THIS chat.
    // When a record exists for the chat, a sheet missing from it was never
    // filled (new/imported sheet) and must not inherit the global frame
    // watermark; only chats with no record at all use the global fallback.
    const perSheetProgress = readManualFillProgress_ACU(
      profile.sections,
      chatFileIdentifier.value,
      isolationKey.value,
    );
    // UI-13: per-sheet watermarks from the chat's real table history
    // (v3 frames + legacy containers). Auto-fill commits frames without
    // writing the manual progress record, so manual-only rows misreported
    // auto-filled sheets as never updated.
    let trackedHistory: ReturnType<typeof deriveTrackedAiFloorBySheet> = {
      tracked: new Map<string, number>(),
      hasAnyFrame: false,
    };
    try {
      trackedHistory = deriveTrackedAiFloorBySheet(
        bridge.runtime.services.host.getChat(),
        isolationKey.value,
        sortedSheets.value.map(item => item.sheetKey),
      );
    } catch {
      trackedHistory = { tracked: new Map<string, number>(), hasAnyFrame: false };
    }

    return sortedSheets.value.map(({ sheetKey, sheet }) => {
      const cfg = sheet.updateConfig;
      const rawFrequency = cfg && Number.isFinite(cfg.updateFrequency) ? Math.trunc(cfg.updateFrequency) : -1;
      const rawSkip = cfg && Number.isFinite(cfg.skipFloors) ? Math.trunc(cfg.skipFloors) : -1;
      const frequency = rawFrequency === -1 ? globalFrequency : rawFrequency;
      const skip = Math.max(0, rawSkip === -1 ? globalSkip : rawSkip);
      const disabled = frequency <= 0;
      const hasAnyData = sheet.content.length > 1;
      const recordedFloor = perSheetProgress?.[sheetKey];
      const historyFloor = trackedHistory.tracked.get(sheetKey);
      const trackedCandidates = [recordedFloor, historyFloor].filter(
        (value): value is number => value !== undefined,
      );
      const sheetLastTracked = trackedCandidates.length > 0
        ? Math.max(...trackedCandidates)
        : perSheetProgress !== null || trackedHistory.hasAnyFrame
          ? 0
          : globalLastTracked;
      const hasTrackedUpdate = sheetLastTracked > 0
        && (hasAnyData || recordedFloor !== undefined || historyFloor !== undefined);
      const lastFloor = hasTrackedUpdate ? sheetLastTracked : 0;

      if (disabled) {
        return {
          key: sheetKey,
          name: sheet.name || sheetKey,
          frequency,
          skip,
          unrecorded: hasTrackedUpdate ? Math.max(0, totalAi - lastFloor) : 0,
          effectiveUnrecorded: hasTrackedUpdate
            ? Math.max(0, totalAi - skip - lastFloor)
            : Math.max(0, totalAi - skip),
          lastUpdatedAiFloor: lastFloor,
          nextTriggerAiFloor: null as number | null,
          hasTrackedUpdate,
          hasAnyData,
          frequencyLabel: dashboardCopy.tableStatus.none,
          unrecordedLabel: hasTrackedUpdate ? String(Math.max(0, totalAi - lastFloor)) : '—',
          lastUpdatedLabel: hasTrackedUpdate ? String(lastFloor) : dashboardCopy.tableStatus.notInitialized,
          nextTriggerLabel: dashboardCopy.tableStatus.none,
          ready: false,
          disabled: true,
        };
      }

      const effectiveUnrecorded = hasTrackedUpdate
        ? Math.max(0, totalAi - skip - lastFloor)
        : Math.max(0, totalAi - skip);
      const nextTriggerAiFloor = hasTrackedUpdate ? lastFloor + frequency + skip : null;
      return {
        key: sheetKey,
        name: sheet.name || sheetKey,
        frequency,
        skip,
        unrecorded: hasTrackedUpdate ? Math.max(0, totalAi - lastFloor) : (hasActiveChat ? totalAi : 0),
        effectiveUnrecorded,
        lastUpdatedAiFloor: lastFloor,
        nextTriggerAiFloor,
        hasTrackedUpdate,
        hasAnyData,
        frequencyLabel: String(frequency),
        unrecordedLabel: hasTrackedUpdate
          ? String(Math.max(0, totalAi - lastFloor))
          : (hasActiveChat ? String(totalAi) : '—'),
        lastUpdatedLabel: hasTrackedUpdate ? String(lastFloor) : dashboardCopy.tableStatus.notInitialized,
        nextTriggerLabel: hasTrackedUpdate
          ? String(lastFloor + frequency + skip)
          : dashboardCopy.tableStatus.pendingInitial,
        ready: hasActiveChat && effectiveUnrecorded >= frequency,
        disabled: false,
      };
    });
  });

  const basicToggles = computed<DashboardToggleItem[]>(() => {
    void dataRefreshTick.value;
    const bridge = getUiBridge();
    const profile = bridge?.runtime.services.settings.getActiveProfile();
    const hasActiveChat = hasActiveChatContext(chatFileIdentifier.value);
    // Per-chat isolation: without a bridge there is no chat-scoped flight
    // state to read, so report disabled instead of falling back to the
    // global sections.flightMode value.
    const flightEnabled = bridge
      ? bridge.runtime.services.table.getFlightModeState().enabled === true
      : false;
    const uiPrefsRaw = readSectionFromSettings<unknown>('uiPreferences', undefined);
    const uiPrefsObj = uiPrefsRaw && typeof uiPrefsRaw === 'object' && !Array.isArray(uiPrefsRaw)
      ? (uiPrefsRaw as Record<string, unknown>)
      : undefined;
    const toastMute = typeof uiPrefsObj?.['toastMuteEnabled'] === 'boolean'
      ? uiPrefsObj['toastMuteEnabled']
      : readSectionFromSettings<unknown>('toastMuteEnabled', false) === true;
    return [
      {
        key: 'flightMode',
        label: dashboardCopy.toggles.flightMode.label,
        description: dashboardCopy.toggles.flightMode.description,
        value: flightEnabled,
        disabled: !hasActiveChat,
      },
      {
        key: 'autoUpdateEnabled',
        label: dashboardCopy.toggles.autoUpdate.label,
        description: dashboardCopy.toggles.autoUpdate.description,
        value: profile ? profile.autoFill.enabled : true,
      },
      {
        key: 'toastMuteEnabled',
        label: dashboardCopy.toggles.toastMute.label,
        description: dashboardCopy.toggles.toastMute.description,
        value: toastMute,
      },
    ];
  });

  const advancedToggles = computed<DashboardToggleItem[]>(() => {
    void dataRefreshTick.value;
    const bridge = getUiBridge();
    const snapshot = bridge?.runtime.services.settings.getSnapshot();
    const recallRaw = snapshot?.profile.sections.decisionRecallSettings;
    const recall = normalizeRecallSettings(recallRaw);
    const continuationRaw = readSectionFromSettings<unknown>('continuationSettings', undefined);
    const continuationObj = continuationRaw && typeof continuationRaw === 'object' && !Array.isArray(continuationRaw)
      ? (continuationRaw as Record<string, unknown>)
      : undefined;
    const continuationEnabled = typeof continuationObj?.['enabled'] === 'boolean'
      ? continuationObj['enabled']
      : readSectionFromSettings<unknown>('continuationPageEnabled', true) !== false;
    const contentReplaceEnabled = readSectionBool('contentOptimizationSettings', 'enabled', false);

    return [
      {
        key: 'plotEnabled',
        label: dashboardCopy.toggles.plot.label,
        description: dashboardCopy.toggles.plot.description,
        value: snapshot?.globalMeta.plotEnabledGlobal === true,
      },
      {
        key: 'decisionRecallEnabled',
        label: dashboardCopy.toggles.decisionRecall.label,
        description: dashboardCopy.toggles.decisionRecall.description,
        value: recall.enabled,
      },
      {
        key: 'continuationPageEnabled',
        label: dashboardCopy.toggles.continuation.label,
        description: dashboardCopy.toggles.continuation.description,
        value: continuationEnabled,
      },
      {
        key: 'contentReplaceEnabled',
        label: dashboardCopy.toggles.contentReplace.label,
        description: dashboardCopy.toggles.contentReplace.description,
        value: contentReplaceEnabled,
      },
      {
        key: 'summaryVectorIndexModeEnabled',
        label: dashboardCopy.toggles.vector.label,
        description: isLocalRecallActive(recall)
          ? '本地召回生效期间暂停交火自动检索和索引更新，原设置保留。'
          : dashboardCopy.toggles.vector.description,
        value: snapshot?.globalMeta.summaryVectorIndexModeGlobal === true,
      },
      {
        key: 'developerOptionsEnabled',
        label: dashboardCopy.developerToggle.label,
        description: dashboardCopy.developerToggle.description,
        value: developerOptionsEnabled.value,
      },
    ];
  });

  const healthItems = computed<DashboardHealthItem[]>(() => {
    void dataRefreshTick.value;
    const hasActiveChat = hasActiveChatContext(chatFileIdentifier.value);
    const sheets = sortedSheets.value.map(item => item.sheet);
    void sheets.filter(isSummaryOrChronicleSheet);
    // Per-card fallback: one failing health check renders a failure card
    // instead of crashing the whole dashboard.
    return [
      safeHealthItem('api', dashboardCopy.api.title, () =>
        buildApiHealthItem(coreApisReady.value, chatFileIdentifier.value)),
      safeHealthItem('tables', dashboardCopy.tableHealth.title, () =>
        buildTableHealthItem(tableRows.value, hasTables.value, aiMessageCount.value, hasActiveChat)),
      safeHealthItem('sql-template', dashboardCopy.sqlHealth.title, () =>
        buildSqlTemplateHealthItem(hasActiveChat, sheets)),
      safeHealthItem('vector', dashboardCopy.vectorHealth.title, () => buildVectorHealthItem()),
    ];
  });

  const logHealthItem = computed<DashboardHealthItem>(() => {
    void logRefreshTick.value;
    ensureLogSubscription();
    return safeHealthItem('logs', dashboardCopy.logs.title, () =>
      buildLogHealthItem(developerOptionsEnabled.value === true, {
        errorCount: incrementalErrorCount,
        warnCount: incrementalWarnCount,
        latestError: latestErrorEntry,
      }));
  });

  const contentReplaceGateEnabled = computed(() => {
    void dataRefreshTick.value;
    return readSectionBool('contentOptimizationSettings', 'enabled', false);
  });

  onMounted(() => {
    ensureLogSubscription();
    unsubscribeFillRunEnded = onTableFillRunEnded(() => {
      dataRefreshTick.value += 1;
    });
  });

  onBeforeUnmount(() => {
    unsubscribeLogs?.();
    unsubscribeLogs = null;
    unsubscribeLogsClear?.();
    unsubscribeLogsClear = null;
    logCountsBuffer = null;
    logCountsSeeded = false;
    unsubscribeFillRunEnded?.();
    unsubscribeFillRunEnded = null;
  });

  async function refresh(): Promise<void> {
    refreshDevOptions();
    const next = safeReadSnapshot();
    chatFileIdentifier.value = next.chatFileIdentifier;
    coreApisReady.value = next.coreApisReady;
    isolationKey.value = next.isolationKey;
    dataRefreshTick.value += 1;
  }

  async function setFlightMode(
    enabled: boolean,
    options: DashboardFlightModeOptions = {},
  ): Promise<DashboardFlightModeResult> {
    if (flightModeTransitionInFlight) {
      return { ok: false, reason: 'busy', error: '飞行模式正在切换，请等当前操作完成。' };
    }
    if (!isChatActionScopeCurrent_ACU(options.scope)) {
      return { ok: false, reason: 'context_changed', error: CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU };
    }
    const bridge = getUiBridge();
    if (!bridge) {
      return { ok: false, reason: 'unavailable', error: '运行时未绑定。' };
    }
    flightModeTransitionInFlight = true;
    try {
      const tableService = bridge.runtime.services.table as unknown as Partial<FlightTransitionService>;
      if (typeof tableService.transitionFlightMode !== 'function') {
        return { ok: false, reason: 'unavailable', error: '运行时未绑定。' };
      }
      // Forward the template-scope confirmation: the domain returns
      // `template_scope_changed` (without touching any sheets) until the
      // user confirms overwriting template edits made during flight mode.
      const transition = await tableService.transitionFlightMode(enabled === true, {
        confirmTemplateScopeChange: options.confirmTemplateScopeChange === true,
      });
      if (!transition.ok) {
        return {
          ok: false,
          reason: transition.reason || 'commit_failed',
          ...(transition.visibleCount !== undefined
            ? { visibleChronicleRowCount: transition.visibleCount }
            : {}),
          error:
            transition.reason === 'too_many_visible_chronicle_rows'
              ? `飞行模式未开启：当前有 ${transition.visibleCount ?? 0} 条可见纪要，最多允许 15 条。`
              : transition.reason === 'chronicle_not_found'
                ? '未找到纪要表，无法开启飞行模式。'
                : transition.reason === 'catalog_unavailable'
                  ? '当前聊天没有可用的表格数据。'
                  : transition.reason || '飞行模式切换失败。',
        };
      }
      // Flight state lives in per-chat meta inside the table domain only;
      // writing a profile-level `sections.flightMode` mirror here would be
      // a dead field (and a cross-chat contamination source).
      return { ok: true, enabled: transition.state.enabled === true };
    } catch (error) {
      return {
        ok: false,
        reason: 'commit_failed',
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      try {
        await refresh();
      } finally {
        flightModeTransitionInFlight = false;
      }
    }
  }

  async function setToggle(key: string, value: boolean): Promise<boolean> {
    const next = Boolean(value);
    if (key === 'developerOptionsEnabled') {
      setDeveloperOptionsEnabled(next);
      dataRefreshTick.value += 1;
      return true;
    }
    if (key === 'contentReplaceEnabled') {
      // Canonical three-field write (touched/preference/enabled) via the
      // content-replace gate; writing only `enabled` here would be
      // overwritten by the stored preference on the next sync.
      setContentReplaceEnabledBySettings(next);
      dataRefreshTick.value += 1;
      return true;
    }

    const bridge = getUiBridge();
    if (!bridge) return false;
    const settings = bridge.runtime.services.settings;
    const activeCode = settings.getActiveIsolationCode();

    try {
      const result = await settings.withWrite(draft => {
        const profile = draft.profiles[activeCode];
        if (!profile) return;
        if (key === 'autoUpdateEnabled') {
          profile.autoFill.enabled = next;
        } else if (key === 'plotEnabled') {
          draft.globalMeta.plotEnabledGlobal = next;
          const current = profile.sections.plotSettings;
          const obj = current && typeof current === 'object' && !Array.isArray(current)
            ? { ...(current as Record<string, unknown>) }
            : {};
          obj.enabled = next;
          profile.sections.plotSettings = obj;
        } else if (key === 'summaryVectorIndexModeEnabled') {
          draft.globalMeta.summaryVectorIndexModeGlobal = next;
          const currentVec = draft.globalMeta.vectorMemoryConfigGlobal;
          const vecObj = currentVec && typeof currentVec === 'object' && !Array.isArray(currentVec)
            ? { ...(currentVec as Record<string, unknown>) }
            : {};
          vecObj['enabled'] = next;
          draft.globalMeta.vectorMemoryConfigGlobal = vecObj;
        } else if (key === 'decisionRecallEnabled') {
          const current = profile.sections.decisionRecallSettings;
          const obj = current && typeof current === 'object' && !Array.isArray(current)
            ? { ...(current as Record<string, unknown>) }
            : {};
          obj.enabled = next;
          profile.sections.decisionRecallSettings = obj;
        } else if (key === 'continuationPageEnabled') {
          const current = profile.sections.continuationSettings;
          const obj = current && typeof current === 'object' && !Array.isArray(current)
            ? { ...(current as Record<string, unknown>) }
            : {};
          obj.enabled = next;
          profile.sections.continuationSettings = obj;
          profile.sections.continuationPageEnabled = next;
        } else if (key === 'toastMuteEnabled') {
          const current = profile.sections.uiPreferences;
          const obj = current && typeof current === 'object' && !Array.isArray(current)
            ? { ...(current as Record<string, unknown>) }
            : {};
          obj.toastMuteEnabled = next;
          profile.sections.uiPreferences = obj;
          profile.sections.toastMuteEnabled = next;
        }
      });
      if (!result.ok) {
        // withWrite failures return ok:false instead of throwing; the
        // settings snapshot was rolled back, so surface the failure and
        // let the refresh below repaint the persisted (old) value.
        logger.warn('[UDB-V3] dashboard toggle persist failed', result.error);
        toastStore?.error(
          `开关保存失败：${result.error ?? '设置写入失败'}，已恢复为保存前状态。`,
          { muteable: false },
        );
        return false;
      }
      return true;
    } catch (error) {
      logger.warn('[UDB-V3] dashboard toggle persist failed', error);
      toastStore?.error(
        `开关保存失败：${error instanceof Error ? error.message : '未知错误'}，已恢复为保存前状态。`,
        { muteable: false },
      );
      return false;
    } finally {
      dataRefreshTick.value += 1;
    }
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
