import { computed, ref, type ComputedRef, type Ref } from 'vue';
import { isAiFloor } from '../../core/ai-floor';
import { getSortedSheets, type TableCatalog } from '../../core/table-model';
import type { AiChatMessage, FillGroupPlan } from '../../domain/contracts';
import type { WorldbookReadConfig } from '../../domain/m4-contracts';
import { buildManualCatchUpWaves } from '../../domain/table/fill-planner';
import {
  buildTableFillMessages,
  parseBoundaryRulePairs,
  parseCharCardPrompt,
} from '../../domain/table/fill-prompt-builder';
import {
  parseWorldbookReadConfigFromSection,
  type BuildFillMessagesOptions,
  type DeleteFloorRangeResult,
  type RunFillBatchRequest,
  type RunFillBatchResult,
} from '../../domain/table/table-domain';
import {
  decodeCatalogCompact,
  UDB_V3_MESSAGE_FIELD,
  type UdbV3SlotFrame,
} from '../../infra/persistence';
import { getUiBridge, getUiLogger, notifyTableFillRunEnded } from '../../ui-bridge/runtime-context';
import { formFillCopy } from '../copy/form-fill-copy';
import { useDialogStore } from '../stores/dialog-store';
import { useToastStore } from '../stores/toast-store';
import {
  CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU,
  MANUAL_FILL_PROGRESS_SECTION_ACU,
  captureChatActionScope_ACU,
  isChatActionScopeCurrent_ACU,
  manualFillProgressScopeKey_ACU,
  readManualFillProgress_ACU,
  type ChatActionScope_ACU,
} from './chat-action-scope';

interface RunnableTableDomain {
  runFillBatch(request?: RunFillBatchRequest): Promise<RunFillBatchResult>;
}

interface FillMessagesCapableTableDomain {
  buildFillMessages: (
    group: FillGroupPlan,
    catalog?: TableCatalog | null,
    options?: BuildFillMessagesOptions,
  ) => Promise<readonly AiChatMessage[]>;
  getHiddenChronicleRowIds?: () => readonly string[];
}

function hasRunFillBatch(table: unknown): table is RunnableTableDomain {
  return (
    table !== null
    && typeof table === 'object'
    && 'runFillBatch' in table
    && typeof (table as Record<string, unknown>)['runFillBatch'] === 'function'
  );
}

function asFillMessagesCapable(table: unknown): FillMessagesCapableTableDomain | null {
  if (
    table !== null
    && typeof table === 'object'
    && 'buildFillMessages' in table
    && typeof (table as Record<string, unknown>)['buildFillMessages'] === 'function'
  ) {
    return table as FillMessagesCapableTableDomain;
  }
  return null;
}

/** Structural view of the domain's floor-range deletion (clear-before-refill). */
interface RangeDeletableTableDomain {
  deleteDataInFloorRange(
    startFloor: number,
    endFloor: number,
    targetSheetKeys?: readonly string[],
  ): Promise<DeleteFloorRangeResult>;
}

function asRangeDeletableTableDomain(table: unknown): RangeDeletableTableDomain | null {
  if (
    table !== null
    && typeof table === 'object'
    && 'deleteDataInFloorRange' in table
    && typeof (table as Record<string, unknown>)['deleteDataInFloorRange'] === 'function'
  ) {
    return table as RangeDeletableTableDomain;
  }
  return null;
}

function readHiddenChronicleRowIds(table: unknown): readonly string[] {
  if (
    table !== null
    && typeof table === 'object'
    && 'getHiddenChronicleRowIds' in table
    && typeof (table as Record<string, unknown>)['getHiddenChronicleRowIds'] === 'function'
  ) {
    const value = (table as FillMessagesCapableTableDomain).getHiddenChronicleRowIds?.();
    return value ?? [];
  }
  return [];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const LEGACY_TRACKED_FIELDS_ACU: readonly string[] = [
  'TavernDB_ACU_IsolatedData',
  'TavernDB_ACU_IndependentData',
  'TavernDB_ACU_Data',
  'TavernDB_ACU_SummaryData',
  'TavernDB_ACU_ModifiedKeys',
  'TavernDB_ACU_UpdateGroupKeys',
];

function legacyValueMentionsSheet(value: unknown, sheetKey: string, depth: number): boolean {
  if (depth > 5 || value === null || value === undefined) return false;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return legacyValueMentionsSheet(JSON.parse(trimmed) as unknown, sheetKey, depth + 1);
      } catch {
        return false;
      }
    }
    return false;
  }
  if (Array.isArray(value)) {
    return value.some(item => item === sheetKey || legacyValueMentionsSheet(item, sheetKey, depth + 1));
  }
  if (isPlainRecord(value)) {
    for (const [key, entry] of Object.entries(value)) {
      if (key === sheetKey) return true;
      if (legacyValueMentionsSheet(entry, sheetKey, depth + 1)) return true;
    }
  }
  return false;
}

function readV3SlotFrameForKey(message: unknown, isolationKey: string): UdbV3SlotFrame | null {
  if (!isPlainRecord(message)) return null;
  const envelope = message[UDB_V3_MESSAGE_FIELD];
  if (!isPlainRecord(envelope)) return null;
  const raw = envelope[isolationKey.trim()];
  if (!isPlainRecord(raw)) return null;
  if (raw['kind'] === 'snap' || raw['kind'] === 'delta') {
    return raw as unknown as UdbV3SlotFrame;
  }
  return null;
}

/**
 * Derives each sheet's last tracked (actually filled) AI floor from the
 * chat's own table history — v3 frames touching the sheet (snapshots
 * containing it, delta added/changed/dropped sheets) plus legacy
 * `TavernDB_ACU_*` containers mentioning it. This is the v3 analogue of
 * master's `resolveTableHistoryStateFromChat_ACU`
 * (`lastTrackedUpdateAiFloor`, update-orchestrator.ts:4431): auto-fill
 * commits frames but never writes `manualFillProgressByScope`, so the
 * catch-up watermark must consult history or it re-fills already-filled
 * floors from floor 0 (TB-10).
 */
export function deriveTrackedAiFloorBySheet(
  chat: readonly unknown[],
  isolationKey: string,
  targetSheetKeys: readonly string[],
): { tracked: Map<string, number>; hasAnyFrame: boolean } {
  const tracked = new Map<string, number>();
  const targetSet = new Set(targetSheetKeys);
  let hasAnyFrame = false;
  let aiFloor = 0;
  const touch = (sheetKey: string): void => {
    if (!targetSet.has(sheetKey)) return;
    if (aiFloor > (tracked.get(sheetKey) ?? 0)) tracked.set(sheetKey, aiFloor);
  };
  for (const message of chat) {
    if (isPlainRecord(message) && isAiFloor(message)) aiFloor += 1;
    if (!isPlainRecord(message)) continue;
    const frame = readV3SlotFrameForKey(message, isolationKey);
    if (frame) {
      hasAnyFrame = true;
      if (frame.kind === 'snap') {
        try {
          for (const { sheetKey } of getSortedSheets(decodeCatalogCompact(frame.catalog))) {
            touch(sheetKey);
          }
        } catch {
          // Corrupt snapshot: other frames/legacy evidence still count.
        }
      } else {
        for (const compact of frame.delta.addedSheets ?? []) touch(compact.sheetKey);
        for (const sheetDelta of frame.delta.sheets ?? []) touch(sheetDelta.sheetKey);
        for (const sheetKey of frame.delta.droppedSheetKeys ?? []) touch(sheetKey);
      }
      for (const sheetKey of frame.changedSheetKeys ?? []) touch(sheetKey);
    }
    for (const sheetKey of targetSet) {
      for (const field of LEGACY_TRACKED_FIELDS_ACU) {
        if (Object.prototype.hasOwnProperty.call(message, field)
          && legacyValueMentionsSheet(message[field], sheetKey, 0)) {
          hasAnyFrame = true;
          touch(sheetKey);
          break;
        }
      }
    }
  }
  return { tracked, hasAnyFrame };
}

function buildWorldbookReadConfigFromSections(
  sections: Readonly<Record<string, unknown>>,
): WorldbookReadConfig {
  const parsed = parseWorldbookReadConfigFromSection(sections['worldbookConfig']);
  if (parsed) return parsed;
  const raw = isPlainRecord(sections['worldbookConfig']) ? sections['worldbookConfig'] : {};
  const rawSource = raw['source'];
  const sourceMode: WorldbookReadConfig['sourceMode'] =
    rawSource === 'manual' ? 'manual' : rawSource === 'active' ? 'chat' : 'character';
  const manualBookNames = Array.isArray(raw['manualSelection'])
    ? raw['manualSelection'].filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
  return {
    sourceMode,
    manualBookNames,
    includeConstantEntries: true,
    includeKeywordEntries: true,
    excludeDatabaseGenerated: true,
  };
}

function readInjectionTargetSetting(sections: Readonly<Record<string, unknown>>): string {
  const raw = isPlainRecord(sections['worldbookConfig']) ? sections['worldbookConfig'] : {};
  const target = typeof raw['injectionTarget'] === 'string' ? raw['injectionTarget'].trim() : '';
  return target || 'character';
}

/** Upper bound for resolving the character-bound primary book before a destructive confirm (UI-09). */
const INJECTION_TARGET_RESOLVE_TIMEOUT_MS = 1500;
const INJECTION_TARGET_RESOLVE_TIMEOUT: unique symbol = Symbol('injection-target-resolve-timeout');

/**
 * Confirmation-facing injection target description (master
 * `describeInjectionTargetForConfirm`): a manual refill can generate
 * hundreds of TavernDB entries at once, so the user must see the actual
 * target book before confirming. Resolution failure/timeout degrades to
 * a short hint instead of blocking the confirm.
 */
async function describeInjectionTargetForConfirm(
  sections: Readonly<Record<string, unknown>>,
): Promise<string> {
  const target = readInjectionTargetSetting(sections);
  if (target !== 'character') return target;
  const bridge = getUiBridge();
  if (!bridge) return '角色卡绑定世界书（未解析到主世界书）';
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  try {
    const primary = await Promise.race<string | null | typeof INJECTION_TARGET_RESOLVE_TIMEOUT>([
      bridge.runtime.services.host.getCharacterWorldbookBinding().then(binding => binding.primary || null),
      new Promise<typeof INJECTION_TARGET_RESOLVE_TIMEOUT>(resolve => {
        timeoutHandle = setTimeout(() => resolve(INJECTION_TARGET_RESOLVE_TIMEOUT), INJECTION_TARGET_RESOLVE_TIMEOUT_MS);
      }),
    ]);
    if (primary === INJECTION_TARGET_RESOLVE_TIMEOUT) return '角色卡绑定世界书（主世界书解析超时）';
    return primary ? `角色卡绑定世界书 · ${primary}` : '角色卡绑定世界书（未解析到主世界书）';
  } catch {
    return '角色卡绑定世界书（未解析到主世界书）';
  } finally {
    if (timeoutHandle !== null) clearTimeout(timeoutHandle);
  }
}

type MessageKind = 'info' | 'success' | 'warning' | 'error';
type ManualFillMode = 'manual' | 'catch_up' | 'resume';

export interface ManualUpdateState {
  selectedManualTableKeys: Ref<string[]>;
  manualContextDepth: Ref<number>;
  manualBatchSize: Ref<number>;
  manualExtraHint: Ref<string>;
  manualUpdateBusy: Ref<boolean>;
  catchUpBusy: Ref<boolean>;
  sheetKeys: ComputedRef<string[]>;
  sheetNames: ComputedRef<Record<string, string>>;
  runtimeReady: ComputedRef<boolean>;
  selectedSheetSummary: ComputedRef<string>;
  checkpointFloorsLabel: ComputedRef<string>;
  manualRefillRangeLabel: ComputedRef<string>;
  checkpointRiskMessage: ComputedRef<string>;
  vectorIndexWarning: ComputedRef<boolean>;
  refresh: (options?: { clearHint?: boolean }) => void;
  setManualContextDepth: (value: number | string) => void;
  setManualBatchSize: (value: number | string) => void;
  setManualSelectedKeys: (keys: string[]) => void;
  selectAllManualTables: () => void;
  selectNoManualTables: () => void;
  runManualUpdate: () => Promise<void>;
  runManualRefillResume: () => Promise<void>;
  canRestoreManualRefill: ComputedRef<boolean>;
  restoreManualRefill: () => Promise<void>;
  manualRefillResumeLabel: ComputedRef<string>;
  runManualCatchUp: () => Promise<void>;
}

function normalizeNonNegativeInteger(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

function normalizePositiveInteger(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.floor(n);
}

function firstDefined(...values: unknown[]): unknown {
  for (const value of values) {
    if (value !== undefined) return value;
  }
  return undefined;
}

function readStringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

interface ManualSettingsSnapshot {
  contextDepth: number;
  batchSize: number;
  selectedKeys: string[];
  hasSelection: boolean;
}

/**
 * Reads manual-fill settings from the canonical nested `manualUpdate`
 * section, falling back to the legacy flat keys (`manualUpdateContextDepth`,
 * `manualUpdateBatchSize`, `manualSelectedTables`, `hasManualSelection`)
 * that migration preserves at the top level of `sections`. Defaults follow
 * legacy semantics: context depth falls back to the auto-fill threshold
 * (default 3), batch size defaults to 3.
 */
function readManualSettingsFromSections(
  sections: Readonly<Record<string, unknown>>,
  autoFillFloorThreshold: unknown,
): ManualSettingsSnapshot {
  const record = isPlainRecord(sections['manualUpdate']) ? sections['manualUpdate'] : {};
  const threshold = Number(autoFillFloorThreshold);
  const depthFallback = Number.isFinite(threshold) && threshold > 0 ? Math.floor(threshold) : 3;
  const flatSelected = sections['manualSelectedTables'];
  const selectedKeys = Array.isArray(record['selectedKeys'])
    ? readStringList(record['selectedKeys'])
    : readStringList(flatSelected);
  const hasSelectionRaw = firstDefined(record['hasSelection'], sections['hasManualSelection']);
  const hasSelection = typeof hasSelectionRaw === 'boolean'
    ? hasSelectionRaw
    : Array.isArray(flatSelected) && record['selectedKeys'] === undefined
      ? flatSelected.length > 0
      : false;
  return {
    contextDepth: normalizeNonNegativeInteger(
      firstDefined(record['contextDepth'], sections['manualUpdateContextDepth']),
      depthFallback,
    ),
    batchSize: normalizePositiveInteger(
      firstDefined(record['batchSize'], sections['manualUpdateBatchSize']),
      3,
    ),
    selectedKeys,
    hasSelection,
  };
}

function readManualSettings(): ManualSettingsSnapshot {
  const bridge = getUiBridge();
  if (!bridge) {
    return { contextDepth: 3, batchSize: 3, selectedKeys: [], hasSelection: false };
  }
  const profile = bridge.runtime.services.settings.getActiveProfile();
  return readManualSettingsFromSections(profile.sections, profile.autoFill.floorThreshold);
}

function runtimeExecutionSheetKeys(): string[] {
  const bridge = getUiBridge();
  const catalog = bridge?.runtime.services.table.getCatalog();
  if (!catalog) return [];
  return getSortedSheets(catalog).map(item => item.sheetKey);
}

const MANUAL_REFILL_SESSIONS_SECTION = 'manualRefillSessionsByScope';

interface ManualRefillSessionRecord {
  chatId: string;
  isolationKey: string;
  rangeStartAiFloor: number;
  rangeEndAiFloor: number;
  targetSheetKeys: string[];
  completedThroughBySheet: Record<string, number>;
  backupCatalog: TableCatalog | null;
  updatedAt: number;
}

interface BoundRefillBackup {
  scope: ChatActionScope_ACU;
  catalog: TableCatalog;
}

function cloneCatalog(catalog: TableCatalog): TableCatalog {
  return JSON.parse(JSON.stringify(catalog)) as TableCatalog;
}

function readRefillSession(
  sections: Readonly<Record<string, unknown>> | undefined,
  scope: ChatActionScope_ACU,
): ManualRefillSessionRecord | null {
  if (!sections) return null;
  const raw = sections[MANUAL_REFILL_SESSIONS_SECTION];
  if (!isPlainRecord(raw)) return null;
  const record = raw[manualFillProgressScopeKey_ACU(scope.chatIdentity, scope.isolationKey)];
  if (!isPlainRecord(record)) return null;
  const completedRaw = isPlainRecord(record['completedThroughBySheet'])
    ? (record['completedThroughBySheet'] as Record<string, unknown>)
    : {};
  const completedThroughBySheet: Record<string, number> = {};
  for (const [sheetKey, value] of Object.entries(completedRaw)) {
    const num = Number(value);
    if (Number.isFinite(num) && num >= 0) completedThroughBySheet[sheetKey] = Math.floor(num);
  }
  const backupRaw = record['backupCatalog'];
  return {
    chatId: typeof record['chatId'] === 'string' ? record['chatId'] : scope.chatIdentity,
    isolationKey: typeof record['isolationKey'] === 'string' ? record['isolationKey'] : scope.isolationKey,
    rangeStartAiFloor: normalizePositiveInteger(record['rangeStartAiFloor'], 1),
    rangeEndAiFloor: normalizeNonNegativeInteger(record['rangeEndAiFloor'], 0),
    targetSheetKeys: readStringList(record['targetSheetKeys']),
    completedThroughBySheet,
    backupCatalog: isPlainRecord(backupRaw) ? (backupRaw as unknown as TableCatalog) : null,
    updatedAt: normalizeNonNegativeInteger(record['updatedAt'], 0),
  };
}

function isSessionComplete(session: ManualRefillSessionRecord): boolean {
  return session.targetSheetKeys.length > 0
    && session.targetSheetKeys.every(key => (session.completedThroughBySheet[key] ?? 0) >= session.rangeEndAiFloor);
}

function persistScopedManualState(
  mutator: (sections: Record<string, unknown>) => void,
  failureContext: string,
): void {
  const bridge = getUiBridge();
  if (!bridge) return;
  const settings = bridge.runtime.services.settings;
  const activeCode = settings.getActiveIsolationCode();
  void settings.withWrite(draft => {
    const profile = draft.profiles[activeCode];
    if (!profile) return;
    mutator(profile.sections as Record<string, unknown>);
  }).then(result => {
    if (!result.ok) {
      getUiLogger().warn(`[UDB-V3] ${failureContext} 保存失败:`, result.error);
    }
  }).catch((error: unknown) => {
    getUiLogger().warn(`[UDB-V3] ${failureContext} 保存异常:`, error);
  });
}

function persistManualProgress(scope: ChatActionScope_ACU, updates: Record<string, number>): void {
  if (Object.keys(updates).length === 0) return;
  const scopeKey = manualFillProgressScopeKey_ACU(scope.chatIdentity, scope.isolationKey);
  persistScopedManualState(sections => {
    const existing = isPlainRecord(sections[MANUAL_FILL_PROGRESS_SECTION_ACU])
      ? { ...(sections[MANUAL_FILL_PROGRESS_SECTION_ACU] as Record<string, unknown>) }
      : {};
    const current = isPlainRecord(existing[scopeKey]) ? { ...(existing[scopeKey] as Record<string, unknown>) } : {};
    for (const [sheetKey, value] of Object.entries(updates)) {
      current[sheetKey] = Math.max(
        typeof current[sheetKey] === 'number' ? current[sheetKey] : 0,
        Math.floor(value),
      );
    }
    existing[scopeKey] = current;
    sections[MANUAL_FILL_PROGRESS_SECTION_ACU] = existing;
  }, '手动填表 per-sheet 进度');
}

function persistRefillSession(scope: ChatActionScope_ACU, session: ManualRefillSessionRecord | null): void {
  const scopeKey = manualFillProgressScopeKey_ACU(scope.chatIdentity, scope.isolationKey);
  persistScopedManualState(sections => {
    const existing = isPlainRecord(sections[MANUAL_REFILL_SESSIONS_SECTION])
      ? { ...(sections[MANUAL_REFILL_SESSIONS_SECTION] as Record<string, unknown>) }
      : {};
    if (session) {
      existing[scopeKey] = { ...session };
    } else {
      delete existing[scopeKey];
    }
    sections[MANUAL_REFILL_SESSIONS_SECTION] = existing;
  }, session ? '手动重填会话' : '手动重填会话清理');
}

function saveManualSection(patch: Record<string, unknown>): void {
  const bridge = getUiBridge();
  if (!bridge) return;
  const settings = bridge.runtime.services.settings;
  const activeCode = settings.getActiveIsolationCode();
  void settings.withWrite(draft => {
    const profile = draft.profiles[activeCode];
    if (!profile) return;
    const sections = profile.sections as Record<string, unknown>;
    const effective = readManualSettingsFromSections(sections, profile.autoFill.floorThreshold);
    const base: Record<string, unknown> = {
      contextDepth: effective.contextDepth,
      batchSize: effective.batchSize,
      selectedKeys: effective.selectedKeys.slice(),
      hasSelection: effective.hasSelection,
      ...patch,
    };
    sections['manualUpdate'] = base;
    // Canonical `manualUpdate` now carries the values; drop the legacy flat
    // keys so no reader can resurrect stale values over newer UI writes.
    delete sections['manualUpdateContextDepth'];
    delete sections['manualUpdateBatchSize'];
    delete sections['manualSelectedTables'];
    delete sections['hasManualSelection'];
  }).then(result => {
    if (!result.ok) {
      getUiLogger().warn('[UDB-V3] 保存手动填表设置失败:', result.error);
    }
  }).catch((error: unknown) => {
    getUiLogger().warn('[UDB-V3] 保存手动填表设置异常:', error);
  });
}

function resolveManualSelection(keys: string[]): string[] {
  if (!keys.length) return [];
  const cfg = readManualSettings();
  if (!cfg.hasSelection) return keys.slice();
  const valid = new Set(keys);
  return cfg.selectedKeys.filter(key => valid.has(key));
}

function formatAiFloorRange(startAiFloor: number, endAiFloor: number): string {
  return startAiFloor === endAiFloor
    ? `第 ${startAiFloor} 条 AI 回复`
    : `第 ${startAiFloor}~${endAiFloor} 条 AI 回复`;
}

interface FillChunk {
  sheetKeys: string[];
  aiMessageIndices: number[];
  filledThroughAiFloorCount: number;
}

export function useManualUpdate(): ManualUpdateState {
  const dialogStore = useDialogStore();
  const toast = useToastStore();
  const logger = getUiLogger();
  const initialCfg = readManualSettings();
  const selectedManualTableKeys = ref<string[]>(resolveManualSelection(runtimeExecutionSheetKeys()));
  const manualContextDepth = ref(initialCfg.contextDepth);
  const manualBatchSize = ref(initialCfg.batchSize);
  const manualExtraHint = ref('');
  const manualUpdateBusy = ref(false);
  const catchUpBusy = ref(false);
  const refreshTick = ref(0);
  // Backup is bound to the (chatId, isolationKey) scope it was taken in; it
  // must never be restored into a different chat.
  const refillBackup = ref<BoundRefillBackup | null>(null);
  const refillSession = ref<ManualRefillSessionRecord | null>(null);
  let abortController: AbortController | null = null;
  let progressToastId: string | null = null;
  // UI-09: worldbook sync left pending by a finished fill/catch-up. The
  // retry re-runs only the worldbook sync (no AI fill) via this closure.
  let syncRetryAction: (() => Promise<{ ok: boolean; warning: string }>) | null = null;
  let syncRetryInFlight = false;

  function finishToast(kind: MessageKind, text: string): void {
    if (progressToastId) {
      if (toast.update(progressToastId, kind, text, { muteable: false })) {
        progressToastId = null;
        return;
      }
      progressToastId = null;
    }
    toast[kind](text, { muteable: false });
  }

  function progressToastOptions(): {
    durationMs: number;
    muteable: boolean;
    dismissible: boolean;
    action: { label: string; variant: 'danger'; dismissOnClick: boolean; onClick: () => void };
  } {
    return {
      durationMs: 0,
      muteable: false,
      dismissible: false,
      action: {
        label: '终止',
        variant: 'danger',
        dismissOnClick: false,
        onClick: () => abortController?.abort(),
      },
    };
  }

  /** UI-08: live-update the persistent progress toast across batch/wave steps. */
  function notifyProgress(text: string): void {
    if (abortController?.signal.aborted) return;
    if (progressToastId && toast.update(progressToastId, 'info', text, progressToastOptions())) return;
    progressToastId = toast.info(text, progressToastOptions());
  }

  function showSyncPendingWarning(text: string): void {
    const options = {
      durationMs: 0,
      muteable: false,
      dismissible: true,
      action: {
        label: formFillCopy.panels.manual.syncRetryLabel,
        dismissOnClick: false,
        onClick: retrySyncOnly,
      },
    };
    if (progressToastId && toast.update(progressToastId, 'warning', text, options)) return;
    progressToastId = toast.warning(text, options);
  }

  /** UI-09: retry only the pending worldbook sync; never re-runs AI fill. */
  async function retrySyncOnly(): Promise<void> {
    if (syncRetryInFlight) return;
    const retry = syncRetryAction;
    if (!retry) return;
    syncRetryInFlight = true;
    try {
      if (progressToastId) {
        toast.update(progressToastId, 'info', '正在仅重试世界书同步，不会再次调用 AI...', {
          durationMs: 0,
          muteable: false,
          dismissible: false,
        });
      }
      const result = await retry();
      if (result.ok) {
        syncRetryAction = null;
        finishToast('success', '世界书同步已完成；没有再次调用 AI。');
      } else {
        showSyncPendingWarning(result.warning);
      }
    } catch (error) {
      showSyncPendingWarning(`世界书同步失败：${error instanceof Error ? error.message : '未知错误'}`);
    } finally {
      syncRetryInFlight = false;
    }
  }

  const sheetKeys = computed(() => {
    void refreshTick.value;
    return runtimeExecutionSheetKeys();
  });

  const runtimeReady = computed<boolean>(() => {
    void refreshTick.value;
    return runtimeExecutionSheetKeys().length > 0;
  });

  const sheetNames = computed<Record<string, string>>(() => {
    void refreshTick.value;
    const bridge = getUiBridge();
    const catalog = bridge?.runtime.services.table.getCatalog();
    const names: Record<string, string> = {};
    if (!catalog) return names;
    for (const { sheetKey, sheet } of getSortedSheets(catalog)) {
      names[sheetKey] = sheet.name || sheetKey;
    }
    return names;
  });

  const selectedSheetSummary = computed<string>(() => {
    const keys = selectedManualTableKeys.value;
    if (!keys.length) return '未选择表格';
    const names = sheetNames.value;
    return keys.map(key => `${names[key] || key}（${key}）`).join('、');
  });

  function effectiveManualDepth(): number {
    const bridge = getUiBridge();
    const threshold = Number(bridge?.runtime.services.settings.getActiveProfile().autoFill.floorThreshold);
    const fallback = Number.isFinite(threshold) && threshold > 0 ? Math.floor(threshold) : 3;
    const depth = manualContextDepth.value;
    return depth > 0 ? Math.floor(depth) : fallback;
  }

  const checkpointFloorsLabel = computed<string>(() => {
    void refreshTick.value;
    const bridge = getUiBridge();
    if (!bridge) return '还没有记录过进度';
    const lastIdx = bridge.runtime.services.table.getSessionState().lastFrameMessageIndex ?? null;
    if (lastIdx === null || lastIdx < 0) return '还没有记录过进度';
    let aiCount = 0;
    try {
      const chat = bridge.runtime.services.host.getChat();
      for (let i = 0; i <= Math.min(lastIdx, chat.length - 1); i += 1) {
        if (isAiFloor(chat[i])) aiCount += 1;
      }
    } catch {
      return '还没有记录过进度';
    }
    return aiCount > 0 ? `第 ${aiCount} 条 AI 回复` : '还没有记录过进度';
  });

  const manualRefillRangeLabel = computed<string>(() => {
    void refreshTick.value;
    const bridge = getUiBridge();
    if (!bridge) return '暂无可重填的 AI 回复';
    const aiCount = bridge.runtime.services.host
      .getChat()
      .filter(msg => isAiFloor(msg)).length;
    if (aiCount === 0) return '暂无可重填的 AI 回复';
    const depth = effectiveManualDepth();
    const start = Math.max(1, aiCount - depth + 1);
    return formatAiFloorRange(start, aiCount);
  });

  const checkpointRiskMessage = computed<string>(() => {
    void refreshTick.value;
    if (canRestoreManualRefill.value) {
      return '已保留本次重填执行前的表格备份（仅当前聊天内有效）；恢复会覆盖当前表格数据，请先核对范围。';
    }
    const session = refillSession.value;
    if (session && !isSessionComplete(session)) {
      return '上次手动重填未完成：已处理的部分已写入表格，未处理部分可继续重填；执行前备份仅在当前聊天内有效。';
    }
    return '';
  });

  const vectorIndexWarning = computed<boolean>(() => {
    void refreshTick.value;
    return getUiBridge()?.runtime.services.settings.getSnapshot().globalMeta.summaryVectorIndexModeGlobal === true;
  });

  const canRestoreManualRefill = computed(() => {
    const backup = refillBackup.value;
    return backup !== null && isChatActionScopeCurrent_ACU(backup.scope);
  });

  const manualRefillResumeLabel = computed<string>(() => {
    void refreshTick.value;
    const session = refillSession.value;
    if (!session || isSessionComplete(session)) return '';
    const remaining = session.targetSheetKeys.filter(
      key => (session.completedThroughBySheet[key] ?? 0) < session.rangeEndAiFloor,
    );
    if (!remaining.length) return '';
    const names = sheetNames.value;
    const labels = remaining.map(key => names[key] || key).join('、');
    return `上次手动重填未完成（原范围 ${formatAiFloorRange(session.rangeStartAiFloor, session.rangeEndAiFloor)}）：还剩「${labels}」未处理完，可继续从未完成处重填，不会重复已完成部分。`;
  });

  function refresh(options?: { clearHint?: boolean }): void {
    const cfg = readManualSettings();
    selectedManualTableKeys.value = resolveManualSelection(runtimeExecutionSheetKeys());
    manualContextDepth.value = cfg.contextDepth;
    manualBatchSize.value = cfg.batchSize;
    if (options?.clearHint === true) {
      manualExtraHint.value = '';
    }
    const scope = captureChatActionScope_ACU();
    if (refillBackup.value && !isChatActionScopeCurrent_ACU(refillBackup.value.scope)) {
      // The backup belongs to another chat; dropping it here is the guard
      // that prevents restoring Chat A's tables into Chat B.
      refillBackup.value = null;
    }
    const bridge = getUiBridge();
    const session = bridge
      ? readRefillSession(bridge.runtime.services.settings.getActiveProfile().sections, scope)
      : null;
    refillSession.value = session && !isSessionComplete(session) ? session : null;
    if (session?.backupCatalog && !refillBackup.value && isSessionComplete(session) === false) {
      refillBackup.value = {
        scope: { chatIdentity: session.chatId, isolationKey: session.isolationKey },
        catalog: session.backupCatalog,
      };
    }
    refreshTick.value += 1;
  }

  function setManualContextDepth(value: number | string): void {
    const normalized = normalizeNonNegativeInteger(value, manualContextDepth.value);
    manualContextDepth.value = normalized;
    saveManualSection({ contextDepth: normalized });
  }

  function setManualBatchSize(value: number | string): void {
    const normalized = normalizePositiveInteger(value, manualBatchSize.value);
    manualBatchSize.value = normalized;
    saveManualSection({ batchSize: normalized });
  }

  function setManualSelectedKeys(keys: string[]): void {
    const valid = new Set(runtimeExecutionSheetKeys());
    const filtered = keys.filter(key => valid.has(key));
    selectedManualTableKeys.value = filtered;
    if (valid.size > 0) {
      saveManualSection({ selectedKeys: filtered, hasSelection: true });
    }
    refreshTick.value += 1;
  }

  function selectAllManualTables(): void {
    setManualSelectedKeys(runtimeExecutionSheetKeys());
  }

  function selectNoManualTables(): void {
    setManualSelectedKeys([]);
  }

  function resolveSheetSkipFloors(
    sheetKeysToResolve: readonly string[],
    catalog: TableCatalog,
    globalSkip: number,
  ): number {
    let skip = Math.max(0, Math.floor(globalSkip) || 0);
    const byKey = new Map(getSortedSheets(catalog).map(entry => [entry.sheetKey, entry.sheet]));
    for (const key of sheetKeysToResolve) {
      const sheetSkip = byKey.get(key)?.updateConfig.skipFloors;
      if (typeof sheetSkip === 'number' && Number.isFinite(sheetSkip) && sheetSkip >= 0) {
        skip = Math.max(skip, Math.floor(sheetSkip));
      }
    }
    return skip;
  }

  function buildCatchUpChunks(
    targetKeys: string[],
    aiMessageIndices: number[],
    catalog: TableCatalog,
    scope: ChatActionScope_ACU,
  ): FillChunk[] {
    const bridge = getUiBridge();
    const profile = bridge?.runtime.services.settings.getActiveProfile();
    const globalSkip = profile ? Number(profile.autoFill.skipFloors) : 0;
    const skip = resolveSheetSkipFloors(targetKeys, catalog, Number.isFinite(globalSkip) ? globalSkip : 0);
    const effectiveIndices = skip > 0
      ? aiMessageIndices.slice(0, Math.max(0, aiMessageIndices.length - skip))
      : aiMessageIndices.slice();
    if (!effectiveIndices.length) return [];

    const progress = profile
      ? readManualFillProgress_ACU(profile.sections, scope.chatIdentity, scope.isolationKey)
      : null;
    let globalStartOrdinal = 0;
    const lastFrameIdx = bridge?.runtime.services.table.getSessionState().lastFrameMessageIndex ?? null;
    if (lastFrameIdx !== null && lastFrameIdx >= 0) {
      globalStartOrdinal = aiMessageIndices.filter(idx => idx <= lastFrameIdx).length;
    }

    // TB-10: auto-fill commits chat frames but never writes the manual
    // progress record, so the watermark also consults the actual chat
    // table history (`lastTrackedUpdateAiFloor` analogue). A sheet only
    // ever auto-filled must not restart from floor 0 just because a
    // manual record exists for another sheet.
    const historyChat = bridge?.runtime.services.host.getChat() ?? [];
    const trackedHistory = deriveTrackedAiFloorBySheet(
      historyChat,
      scope.isolationKey,
      targetKeys,
    );

    const ordinalByMessageIndex = new Map<number, number>();
    aiMessageIndices.forEach((messageIndex, ordinal) => {
      ordinalByMessageIndex.set(messageIndex, ordinal + 1);
    });

    const startBySheet = new Map<string, number>();
    for (const sheetKey of targetKeys) {
      const recorded = progress?.[sheetKey];
      const historyTracked = trackedHistory.tracked.get(sheetKey);
      const candidates = [recorded, historyTracked].filter(
        (value): value is number => value !== undefined,
      );
      if (candidates.length > 0) {
        startBySheet.set(sheetKey, Math.max(...candidates));
      } else {
        // Never filled by either path: start at 0 when any progress/frame
        // evidence exists (new/imported sheet); only chats with no
        // evidence at all fall back to the global frame watermark.
        startBySheet.set(
          sheetKey,
          progress !== null || trackedHistory.hasAnyFrame ? 0 : globalStartOrdinal,
        );
      }
    }

    const sheetsByStart = new Map<number, string[]>();
    for (const [sheetKey, start] of startBySheet.entries()) {
      const group = sheetsByStart.get(start) ?? [];
      group.push(sheetKey);
      sheetsByStart.set(start, group);
    }

    const chunks: FillChunk[] = [];
    const sortedStarts = Array.from(sheetsByStart.keys()).sort((a, b) => a - b);
    for (const startOrdinal of sortedStarts) {
      const groupKeys = sheetsByStart.get(startOrdinal)!;
      const startMessageIndex = startOrdinal > 0 && startOrdinal <= effectiveIndices.length
        ? effectiveIndices[startOrdinal]!
        : 0;
      const waves = buildManualCatchUpWaves({
        startMessageIndex,
        endMessageIndex: effectiveIndices[effectiveIndices.length - 1]!,
        sheetKeys: groupKeys,
        batchSize: manualBatchSize.value,
        aiMessageIndices: effectiveIndices,
        skipFloors: 0,
      });
      for (const wave of waves) {
        chunks.push({
          sheetKeys: wave.sheetKeys.slice(),
          aiMessageIndices: aiMessageIndices.filter(idx => idx >= wave.startMessageIndex && idx <= wave.endMessageIndex),
          filledThroughAiFloorCount: ordinalByMessageIndex.get(wave.endMessageIndex) ?? 0,
        });
      }
    }
    return chunks;
  }

  function buildResumeChunks(session: ManualRefillSessionRecord, aiMessageIndices: number[]): FillChunk[] {
    const chunks: FillChunk[] = [];
    const sheetsByCompleted = new Map<number, string[]>();
    for (const sheetKey of session.targetSheetKeys) {
      const completed = session.completedThroughBySheet[sheetKey] ?? session.rangeStartAiFloor - 1;
      if (completed >= session.rangeEndAiFloor) continue;
      const group = sheetsByCompleted.get(completed) ?? [];
      group.push(sheetKey);
      sheetsByCompleted.set(completed, group);
    }
    const batchSize = Math.max(1, Math.floor(manualBatchSize.value) || 1);
    for (const [completedThrough, keys] of sheetsByCompleted.entries()) {
      const remaining = aiMessageIndices.slice(
        completedThrough,
        Math.min(session.rangeEndAiFloor, aiMessageIndices.length),
      );
      for (let i = 0; i < remaining.length; i += batchSize) {
        const slice = remaining.slice(i, i + batchSize);
        chunks.push({
          sheetKeys: keys.slice(),
          aiMessageIndices: slice,
          filledThroughAiFloorCount: completedThrough + slice.length,
        });
      }
    }
    return chunks;
  }

  async function executeAiFill(
    targetKeys: string[],
    mode: ManualFillMode,
    options?: { session?: ManualRefillSessionRecord | null },
  ): Promise<void> {
    const bridge = getUiBridge();
    if (!bridge) {
      finishToast('error', '运行时未绑定，无法执行手动填表。');
      return;
    }
    const tableDomain = bridge.runtime.services.table;
    let catalog = tableDomain.getCatalog();
    if (!catalog) {
      finishToast('warning', '当前表格运行时未就绪。');
      return;
    }
    const host = bridge.runtime.services.host;
    const chat = host.getChat();
    const profile = bridge.runtime.services.settings.getActiveProfile();
    const sections = profile.sections;
    const scope = captureChatActionScope_ACU();
    const extra = manualExtraHint.value.trim();
    // The run has actually started (validation + confirmation already
    // passed in the callers): the one-shot hint is consumed now, not on
    // cancel/validation failure.
    manualExtraHint.value = '';

    const aiMessageIndices: number[] = [];
    for (let i = 0; i < chat.length; i += 1) {
      if (isAiFloor(chat[i])) aiMessageIndices.push(i);
    }

    let chunks: FillChunk[] = [];
    if (mode === 'catch_up') {
      chunks = buildCatchUpChunks(targetKeys, aiMessageIndices, catalog, scope);
    } else if (mode === 'resume' && options?.session) {
      chunks = buildResumeChunks(options.session, aiMessageIndices);
      if (!chunks.length) {
        finishToast('info', '当前没有未完成的重填任务。');
        return;
      }
    } else {
      const depth = effectiveManualDepth();
      const rangeIndices = aiMessageIndices.slice(-depth);
      const batchSize = Math.max(1, Math.floor(manualBatchSize.value) || 1);
      for (let i = 0; i < rangeIndices.length; i += batchSize) {
        const slice = rangeIndices.slice(i, i + batchSize);
        chunks.push({
          sheetKeys: targetKeys.slice(),
          aiMessageIndices: slice,
          filledThroughAiFloorCount: aiMessageIndices.indexOf(slice[slice.length - 1]!) + 1,
        });
      }
    }

    if (mode === 'catch_up' && chunks.length === 0) {
      finishToast('info', '当前已追平到最新 AI 楼层，无需补填。');
      return;
    }

    // Legacy local prompt assembly is only a last-resort fallback for table
    // domains exposing neither runFillBatch nor buildFillMessages.
    const buildLegacyMessages = (
      group: FillGroupPlan,
      activeCatalog: TableCatalog,
      maxContextMessageIndex?: number,
    ): AiChatMessage[] => {
      const wbConfig = buildWorldbookReadConfigFromSections(sections);
      void wbConfig;
      const charCardPrompt = parseCharCardPrompt(sections['charCardPrompt']);
      const extractRules = parseBoundaryRulePairs(
        sections['tableContextExtractRules'],
        sections['tableContextExtractTags'],
      );
      const excludeRules = parseBoundaryRulePairs(
        sections['tableContextExcludeRules'],
        sections['tableContextExcludeTags'],
      );
      return buildTableFillMessages({
        group,
        catalog: activeCatalog,
        chat,
        contextDepth: group.contextDepth,
        tableContextExtractRules: extractRules,
        tableContextExcludeRules: excludeRules,
        charCardPrompt,
        worldbookText: '',
        extraHint: extra,
        userName: host.getUserName(),
        personaDescription: host.getPersonaDescription?.(),
        characterDescription: host.getCurrentCharacter()?.description,
        hiddenChronicleRowIds: readHiddenChronicleRowIds(tableDomain),
        maxContextMessageIndex,
      });
    };

    abortController = new AbortController();
    const signal = abortController.signal;
    notifyProgress(
      mode === 'catch_up'
        ? `开始追平（共 ${chunks.length} 波）…`
        : `手动填表开始（共 ${chunks.length} 批）…`,
    );

    let totalStatements = 0;
    let totalChanges = 0;
    let backupSnapshot: TableCatalog | null = null;
    let sessionRecord: ManualRefillSessionRecord | null = null;
    const completedThrough: Record<string, number> = {};
    if (mode === 'manual' || mode === 'resume') {
      backupSnapshot = mode === 'resume' && options?.session?.backupCatalog
        ? cloneCatalog(options.session.backupCatalog)
        : cloneCatalog(catalog);
      refillBackup.value = { scope, catalog: backupSnapshot };
      const firstChunk = chunks[0];
      const lastChunk = chunks[chunks.length - 1];
      const rangeStartAiFloor = mode === 'resume' && options?.session
        ? options.session.rangeStartAiFloor
        : firstChunk
          ? aiMessageIndices.indexOf(firstChunk.aiMessageIndices[0]!) + 1
          : 1;
      const rangeEndAiFloor = mode === 'resume' && options?.session
        ? options.session.rangeEndAiFloor
        : lastChunk
          ? lastChunk.filledThroughAiFloorCount
          : 0;
      for (const key of targetKeys) {
        completedThrough[key] = mode === 'resume' && options?.session
          ? (options.session.completedThroughBySheet[key] ?? rangeStartAiFloor - 1)
          : rangeStartAiFloor - 1;
      }
      sessionRecord = {
        chatId: scope.chatIdentity,
        isolationKey: scope.isolationKey,
        rangeStartAiFloor,
        rangeEndAiFloor,
        targetSheetKeys: targetKeys.slice(),
        completedThroughBySheet: { ...completedThrough },
        // Persist the pre-refill backup from the start (master
        // ManualRefillSession parity): after clear-before-refill a crash
        // or reload must still find the backup to restore/resume from,
        // not a session whose backup only appears on graceful failure.
        backupCatalog: backupSnapshot ? cloneCatalog(backupSnapshot) : null,
        updatedAt: Date.now(),
      };
      refillSession.value = sessionRecord;
      persistRefillSession(scope, sessionRecord);
    }

    const persistIncompleteSession = (_withBackup: boolean): void => {
      if (!sessionRecord) return;
      const next: ManualRefillSessionRecord = {
        ...sessionRecord,
        completedThroughBySheet: { ...completedThrough },
        // The pre-refill backup rides along on every persisted incomplete
        // session (range was already cleared, so partial progress still
        // needs the backup for manual restore after a reload).
        backupCatalog: backupSnapshot ? cloneCatalog(backupSnapshot) : null,
        updatedAt: Date.now(),
      };
      sessionRecord = next;
      refillSession.value = next;
      persistRefillSession(scope, next);
    };

    const restoreBackupIfNeeded = async (): Promise<boolean> => {
      if ((mode !== 'manual' && mode !== 'resume') || !backupSnapshot || totalStatements > 0 || totalChanges > 0) {
        return false;
      }
      if (!isChatActionScopeCurrent_ACU(scope)) {
        // Never write one chat's backup into a different chat.
        return false;
      }
      try {
        for (const { sheetKey, sheet } of getSortedSheets(backupSnapshot)) {
          await tableDomain.upsertSheet(sheetKey, sheet);
        }
        refillBackup.value = null;
        sessionRecord = null;
        refillSession.value = null;
        persistRefillSession(scope, null);
        return true;
      } catch (restoreErr) {
        logger.warn('[UDB-V3] manual refill backup restore failed', restoreErr);
        return false;
      }
    };

    const finishTerminated = async (): Promise<void> => {
      const restored = await restoreBackupIfNeeded();
      if (!restored && totalStatements + totalChanges > 0) {
        persistIncompleteSession(true);
      }
      finishToast(
        'warning',
        restored
          ? '手动填表任务已终止，已恢复执行前备份。'
          : mode === 'catch_up'
            ? '追平任务已由用户终止。'
            : '手动填表任务已由用户终止。',
      );
    };

    try {
      // P0-24 clear-before-refill (master `clearBeforeUpdate: true`,
      // update-orchestrator.ts:5612,5764): a fresh manual refill first
      // deletes the target tables' old data inside the refill range
      // (pre-range data stays as the refill baseline), then refills onto
      // the cleared state. Without this, stale rows/errors from the old
      // fill survive underneath the new one. Resume skips the clear (the
      // original run already cleared; completed sheets hold fresh data).
      // Zero-commit failures after the clear roll back via the persisted
      // pre-refill backup in `restoreBackupIfNeeded`.
      if (mode === 'manual' && sessionRecord && sessionRecord.rangeEndAiFloor >= sessionRecord.rangeStartAiFloor
        && sessionRecord.rangeEndAiFloor > 0 && chunks.length > 0) {
        if (signal.aborted) {
          await finishTerminated();
          return;
        }
        const rangeDeletable = asRangeDeletableTableDomain(tableDomain);
        if (rangeDeletable) {
          notifyProgress('准备上下文：清理本次重填范围内选中表的旧数据…');
          let clearError = '';
          try {
            const clearResult = await rangeDeletable.deleteDataInFloorRange(
              sessionRecord.rangeStartAiFloor,
              sessionRecord.rangeEndAiFloor,
              targetKeys,
            );
            if (!clearResult.ok) clearError = '范围数据清理被拒绝。';
          } catch (error) {
            clearError = error instanceof Error ? error.message : '范围数据清理失败。';
          }
          if (!isChatActionScopeCurrent_ACU(scope)) {
            persistIncompleteSession(true);
            finishToast('warning', CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU);
            return;
          }
          if (clearError) {
            const restored = await restoreBackupIfNeeded();
            if (!restored) persistIncompleteSession(true);
            finishToast(
              'error',
              restored
                ? `手动重填前清理范围数据失败：${clearError}（已自动恢复执行前备份）`
                : `手动重填前清理范围数据失败：${clearError}`,
            );
            return;
          }
          catalog = tableDomain.getCatalog() ?? catalog;
        }
      }
      const fillMessagesCapable = asFillMessagesCapable(tableDomain);
      for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx += 1) {
        const chunk = chunks[chunkIdx]!;
        if (signal.aborted) {
          await finishTerminated();
          return;
        }
        if (!isChatActionScopeCurrent_ACU(scope)) {
          persistIncompleteSession(true);
          finishToast('warning', CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU);
          return;
        }
        const chunkEndMessageIndex = chunk.aiMessageIndices[chunk.aiMessageIndices.length - 1]!;
        const group: FillGroupPlan = {
          groupKey: `${mode}:${chunkIdx}`,
          sheetKeys: chunk.sheetKeys.slice(),
          batchSize: Math.max(1, Math.floor(manualBatchSize.value) || 1),
          contextDepth: Math.max(1, chunk.aiMessageIndices.length),
        };
        const batchPrefix = `批次 ${chunkIdx + 1}/${chunks.length} · `;

        let chunkOk = false;
        let chunkError: string | undefined;
        let aborted = false;
        if (hasRunFillBatch(tableDomain)) {
          // Route through the unified Wave-2 fill pipeline (no custom
          // buildMessages): persona, $6 plot history, $9 non-DB worldbook,
          // physical table names, legacy extract/exclude tags, flight-mode
          // hidden rows and native tools all behave exactly like auto-fill.
          notifyProgress(`${batchPrefix}准备上下文并调用 AI…`);
          const fillResult = await tableDomain.runFillBatch({
            mode: mode === 'catch_up' ? 'catch_up' : 'manual',
            groups: [group],
            targetSheetKeys: chunk.sheetKeys,
            messageIndex: chunkEndMessageIndex,
            source: mode === 'catch_up' ? 'auto_fill' : 'manual_fill',
            signal,
            extraHint: extra || undefined,
            contextDepth: Math.max(1, chunk.aiMessageIndices.length),
          });
          for (const res of fillResult.results) {
            totalStatements += res.statementsExecuted;
            totalChanges += res.totalChanges;
          }
          chunkOk = fillResult.ok;
          aborted = fillResult.aborted === true || signal.aborted;
          chunkError = fillResult.results.find(r => !r.ok)?.error
            ?? (chunkOk ? undefined : `手动填表第 ${chunkIdx + 1} 批失败。`);
        } else if (fillMessagesCapable) {
          notifyProgress(`${batchPrefix}准备上下文…`);
          const messages = await fillMessagesCapable.buildFillMessages(group, catalog, {
            extraHint: extra || undefined,
            contextDepth: Math.max(1, chunk.aiMessageIndices.length),
            maxContextMessageIndex: chunkEndMessageIndex,
            minContextMessageIndex: chunk.aiMessageIndices[0],
          });
          notifyProgress(`${batchPrefix}调用 AI…`);
          const completion = await bridge.runtime.services.ai.complete({
            namespace: 'table-fill',
            role: 'table',
            signal,
            messages: messages.slice(),
          });
          notifyProgress(`${batchPrefix}解析填表结果…`);
          const applyResult = await tableDomain.applyAiFillResponse(completion.content, {
            targetSheetKeys: chunk.sheetKeys,
            messageIndex: chunkEndMessageIndex,
            source: mode === 'catch_up' ? 'auto_fill' : 'manual_fill',
          });
          totalStatements += applyResult.statementsExecuted;
          totalChanges += applyResult.totalChanges;
          chunkOk = applyResult.ok;
          aborted = signal.aborted;
          chunkError = applyResult.error;
        } else {
          notifyProgress(`${batchPrefix}准备上下文…`);
          const legacyMessages = buildLegacyMessages(group, catalog, chunkEndMessageIndex);
          notifyProgress(`${batchPrefix}调用 AI…`);
          const completion = await bridge.runtime.services.ai.complete({
            namespace: 'table-fill',
            role: 'table',
            signal,
            messages: legacyMessages,
          });
          notifyProgress(`${batchPrefix}解析填表结果…`);
          const applyResult = await tableDomain.applyAiFillResponse(completion.content, {
            targetSheetKeys: chunk.sheetKeys,
            messageIndex: chunkEndMessageIndex,
            source: mode === 'catch_up' ? 'auto_fill' : 'manual_fill',
          });
          totalStatements += applyResult.statementsExecuted;
          totalChanges += applyResult.totalChanges;
          chunkOk = applyResult.ok;
          aborted = signal.aborted;
          chunkError = applyResult.error;
        }

        if (aborted) {
          await finishTerminated();
          return;
        }
        if (!isChatActionScopeCurrent_ACU(scope)) {
          persistIncompleteSession(true);
          finishToast('warning', CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU);
          return;
        }
        if (!chunkOk) {
          const restored = await restoreBackupIfNeeded();
          if (!restored && totalStatements + totalChanges > 0) {
            persistIncompleteSession(true);
          }
          finishToast(
            'error',
            restored
              ? `${chunkError || '手动填表失败'}（已自动恢复执行前备份）`
              : (chunkError || `手动填表第 ${chunkIdx + 1} 批失败。`),
          );
          return;
        }

        notifyProgress(`${batchPrefix}解析完成，表格数据已保存（累计执行 ${totalStatements} 条 SQL）…`);
        const progressUpdates: Record<string, number> = {};
        for (const sheetKey of chunk.sheetKeys) {
          progressUpdates[sheetKey] = chunk.filledThroughAiFloorCount;
          completedThrough[sheetKey] = chunk.filledThroughAiFloorCount;
        }
        persistManualProgress(scope, progressUpdates);
        if (sessionRecord) {
          persistIncompleteSession(false);
        }
      }

      if (mode === 'manual' || mode === 'resume') {
        refillBackup.value = null;
        sessionRecord = null;
        refillSession.value = null;
        persistRefillSession(scope, null);
      }

      // Sync updated catalog to the target worldbook and the vector index,
      // reporting sync failures separately instead of claiming full success.
      const syncWarnings: string[] = [];
      let worldbookSyncFailed = false;
      const updatedCatalog = tableDomain.getCatalog();
      // UI-09: the worldbook sync is factored into a retryable action so a
      // post-fill sync failure can be retried from the warning toast's
      // 「仅同步重试」 button without re-running AI fill. It re-reads the
      // latest catalog/book binding at click time and stays scoped to the
      // chat the fill ran in.
      const syncWorldbookOnly = async (): Promise<{ ok: boolean; warning: string }> => {
        if (!isChatActionScopeCurrent_ACU(scope)) {
          return { ok: false, warning: CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU };
        }
        const latestCatalog = tableDomain.getCatalog() ?? updatedCatalog;
        if (!latestCatalog) {
          return { ok: false, warning: '世界书同步未执行：当前表格目录不可用' };
        }
        if (!host.isWorldbookAvailable()) {
          return { ok: false, warning: '世界书同步跳过：宿主世界书当前不可用' };
        }
        try {
          const freshSections = bridge.runtime.services.settings.getActiveProfile().sections;
          const rawTarget = readInjectionTargetSetting(freshSections);
          const resolvedBook = rawTarget === 'character'
            ? (await host.getCharacterWorldbookBinding()).primary
            : rawTarget;
          if (!resolvedBook) {
            return { ok: false, warning: '世界书同步未执行：未解析到目标世界书（角色卡可能未绑定世界书）' };
          }
          const syncOptions: { isolationKey: string } & { hiddenChronicleRowIds: readonly string[] } = {
            isolationKey: scope.isolationKey,
            hiddenChronicleRowIds: readHiddenChronicleRowIds(tableDomain),
          };
          const syncResult = await bridge.runtime.services.worldbook.syncCatalogToWorldbook(
            latestCatalog,
            resolvedBook,
            syncOptions,
          );
          if (!syncResult.ok) {
            return {
              ok: false,
              warning: `世界书同步失败${syncResult.skippedReason ? `（${syncResult.skippedReason}）` : ''}，表格条目可能仍是旧版本`,
            };
          }
          return { ok: true, warning: '' };
        } catch (syncErr) {
          logger.warn('[UDB-V3] worldbook sync after manual fill failed', syncErr);
          return {
            ok: false,
            warning: `世界书同步失败：${syncErr instanceof Error ? syncErr.message : '未知错误'}`,
          };
        }
      };
      syncRetryAction = null;
      if (updatedCatalog && isChatActionScopeCurrent_ACU(scope)) {
        const isolationKey = scope.isolationKey;
        notifyProgress('正在同步世界书…');
        const worldbookResult = await syncWorldbookOnly();
        if (!worldbookResult.ok) {
          worldbookSyncFailed = true;
          syncWarnings.push(worldbookResult.warning);
          syncRetryAction = syncWorldbookOnly;
        }
        const chatId = host.getChatId() ?? '';
        if (chatId) {
          notifyProgress('正在同步向量索引…');
          try {
            const vecResult = await bridge.runtime.services.vector.syncChronicleIndex({
              chatId,
              isolationKey,
              catalog: updatedCatalog,
            });
            if (!vecResult.ok) {
              syncWarnings.push('向量索引同步失败，纪要召回可能读到旧索引');
            }
          } catch (vecErr) {
            logger.warn('[UDB-V3] vector sync after manual fill failed', vecErr);
            syncWarnings.push(`向量索引同步失败：${vecErr instanceof Error ? vecErr.message : '未知错误'}`);
          }
        }
      }

      const successText = mode === 'catch_up'
        ? `追平完成（${chunks.length} 波），共执行 ${totalStatements} 条 SQL（${totalChanges} 行受影响）。`
        : `手动填表完成，共执行 ${totalStatements} 条 SQL（${totalChanges} 行受影响）。`;
      if (syncWarnings.length > 0) {
        const warningText = `${successText}但${syncWarnings.join('；')}。`;
        if (worldbookSyncFailed) {
          showSyncPendingWarning(warningText);
        } else {
          finishToast('warning', warningText);
        }
      } else {
        syncRetryAction = null;
        finishToast('success', successText);
      }
    } catch (error) {
      if (!isChatActionScopeCurrent_ACU(scope)) {
        persistIncompleteSession(true);
        finishToast('warning', CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU);
        return;
      }
      if (signal.aborted) {
        await finishTerminated();
        return;
      }
      const restored = await restoreBackupIfNeeded();
      if (!restored && totalStatements + totalChanges > 0) {
        persistIncompleteSession(true);
      }
      logger.error('[UDB-V3] manual update failed', error);
      const msg = error instanceof Error ? error.message : '手动填表执行异常。';
      finishToast('error', restored ? `${msg}（已自动恢复执行前备份）` : msg);
    } finally {
      abortController = null;
      notifyTableFillRunEnded();
    }
  }

  function validateRequestedKeys(requestedKeys: string[]): boolean {
    const validSet = new Set(runtimeExecutionSheetKeys());
    return validSet.size > 0 && requestedKeys.every(key => validSet.has(key));
  }

  async function runManualUpdate(): Promise<void> {
    if (manualUpdateBusy.value || catchUpBusy.value) return;
    const requestedKeys = selectedManualTableKeys.value.slice();
    if (!requestedKeys.length) {
      toast.warning('未选择需要手动填表的表格。');
      return;
    }
    if (!validateRequestedKeys(requestedKeys)) {
      toast.warning('当前表格运行时未就绪，无法执行手动填表。');
      return;
    }
    const bridge = getUiBridge();
    const sections = bridge?.runtime.services.settings.getActiveProfile().sections ?? {};
    const scope = captureChatActionScope_ACU();
    manualUpdateBusy.value = true;
    try {
      const injectionTarget = await describeInjectionTargetForConfirm(sections);
      if (!isChatActionScopeCurrent_ACU(scope)) {
        toast.warning(CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU);
        return;
      }
      const confirmed = await dialogStore.confirm({
        title: '执行手动填表',
        message: `即将执行手动填表。\n\n完整存档位置：${checkpointFloorsLabel.value}\n本次重填范围：${manualRefillRangeLabel.value}\n选中表：${selectedSheetSummary.value}\n世界书注入目标：${injectionTarget}（填表结果会写入该世界书的 TavernDB 条目）`,
        dangerMessage: `系统会先删除本次重填范围内选中表的 checkpoint 与增量数据，再以清理后的状态作为填表基底重新填写，最后写入新的存档。范围外的 checkpoint、范围外聊天记录的表格数据和未选中的表不会被删除；如果被删除的存档是这些表唯一的数据基线，此前楼层的表格数据将无法恢复。失败且尚未写入任何新数据时会自动恢复执行前备份；已部分写入时会保留备份，可在当前聊天内手动恢复或继续重填。${checkpointRiskMessage.value ? ` ${checkpointRiskMessage.value}` : ''}`,
        confirmLabel: '确认并继续',
        cancelLabel: '取消',
        confirmVariant: 'danger',
      });
      if (!confirmed) return;
      if (!isChatActionScopeCurrent_ACU(scope)) {
        toast.warning(CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU);
        return;
      }
      if (!validateRequestedKeys(requestedKeys)) {
        toast.warning('确认期间表格已变化，本次手动填表未执行；请重新选择表格后确认。');
        return;
      }
      await executeAiFill(requestedKeys, 'manual');
    } finally {
      manualUpdateBusy.value = false;
      refresh();
    }
  }

  async function runManualRefillResume(): Promise<void> {
    if (manualUpdateBusy.value || catchUpBusy.value) return;
    const scope = captureChatActionScope_ACU();
    const bridge = getUiBridge();
    const session = refillSession.value
      ?? (bridge ? readRefillSession(bridge.runtime.services.settings.getActiveProfile().sections, scope) : null);
    if (!session || isSessionComplete(session)) {
      toast.info('当前没有未完成的重填任务。');
      return;
    }
    const validSet = new Set(runtimeExecutionSheetKeys());
    const requestedKeys = session.targetSheetKeys.filter(
      key => validSet.has(key) && (session.completedThroughBySheet[key] ?? 0) < session.rangeEndAiFloor,
    );
    if (!requestedKeys.length) {
      toast.warning('未完成的重填目标表已不在当前表格中，无法继续上次重填。');
      return;
    }
    const remainingLabel = manualRefillResumeLabel.value
      || `上次手动重填未完成（原范围 ${formatAiFloorRange(session.rangeStartAiFloor, session.rangeEndAiFloor)}），可继续处理剩余部分。`;
    manualUpdateBusy.value = true;
    try {
      const confirmed = await dialogStore.confirm({
        title: '继续上次重填',
        message: `${remainingLabel}\n\n选中表：${requestedKeys.map(key => sheetNames.value[key] || key).join('、')}`,
        dangerMessage: '继续重填只处理尚未完成的部分；已完成部分不会重复执行。',
        confirmLabel: '继续重填',
        cancelLabel: '取消',
      });
      if (!confirmed) return;
      if (!isChatActionScopeCurrent_ACU(scope)) {
        toast.warning(CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU);
        return;
      }
      if (!validateRequestedKeys(requestedKeys)) {
        toast.warning('确认期间表格已变化，本次继续重填未执行；请重新确认。');
        return;
      }
      await executeAiFill(requestedKeys, 'resume', { session });
    } finally {
      manualUpdateBusy.value = false;
      refresh();
    }
  }

  async function restoreManualRefill(): Promise<void> {
    if (manualUpdateBusy.value || catchUpBusy.value) return;
    const backup = refillBackup.value;
    if (!backup) {
      toast.info('当前没有可恢复的重填状态。');
      return;
    }
    if (!isChatActionScopeCurrent_ACU(backup.scope)) {
      toast.warning(CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU);
      refillBackup.value = null;
      refresh();
      return;
    }
    const bridge = getUiBridge();
    if (!bridge) {
      toast.error('运行时未绑定，无法恢复备份。');
      return;
    }
    const scope = captureChatActionScope_ACU();
    const confirmed = await dialogStore.confirm({
      title: '恢复重填前状态',
      message: '将用本次手动重填执行前的备份覆盖当前全部表格数据。当前表格中备份之后的新修改会丢失。',
      dangerMessage: '确认后立即整表写回，操作不可自动撤销。',
      confirmLabel: '确认恢复',
      cancelLabel: '取消',
      confirmVariant: 'danger',
    });
    if (!confirmed) return;
    if (!isChatActionScopeCurrent_ACU(scope) || !isChatActionScopeCurrent_ACU(backup.scope)) {
      toast.warning(CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU);
      return;
    }
    manualUpdateBusy.value = true;
    try {
      const tableDomain = bridge.runtime.services.table;
      for (const { sheetKey, sheet } of getSortedSheets(backup.catalog)) {
        await tableDomain.upsertSheet(sheetKey, sheet);
      }
      refillBackup.value = null;
      refillSession.value = null;
      persistRefillSession(scope, null);
      refresh();
      toast.success('已恢复手动重填前的表格备份。', { muteable: false });
    } catch (error) {
      logger.error('[UDB-V3] restoreManualRefill failed', error);
      toast.error(`恢复重填备份失败：${error instanceof Error ? error.message : '未知错误'}`, { muteable: false });
    } finally {
      manualUpdateBusy.value = false;
    }
  }

  async function runManualCatchUp(): Promise<void> {
    if (manualUpdateBusy.value || catchUpBusy.value) return;
    const requestedKeys = selectedManualTableKeys.value.slice();
    if (!requestedKeys.length) {
      toast.warning('请先选择要补填的表格。');
      return;
    }
    if (!validateRequestedKeys(requestedKeys)) {
      toast.warning('当前表格运行时未就绪，无法执行一键追平。');
      return;
    }
    const bridge = getUiBridge();
    const scope = captureChatActionScope_ACU();
    let previewText = '';
    let skipFloors = 0;
    let confirmSections: Readonly<Record<string, unknown>> = {};
    if (bridge) {
      const catalog = bridge.runtime.services.table.getCatalog();
      const profile = bridge.runtime.services.settings.getActiveProfile();
      confirmSections = profile.sections;
      const chat = bridge.runtime.services.host.getChat();
      const aiIndices: number[] = [];
      for (let i = 0; i < chat.length; i += 1) {
        if (isAiFloor(chat[i])) aiIndices.push(i);
      }
      if (catalog) {
        skipFloors = resolveSheetSkipFloors(
          requestedKeys,
          catalog,
          Number(profile.autoFill.skipFloors) || 0,
        );
        const previewChunks = buildCatchUpChunks(requestedKeys, aiIndices, catalog, scope);
        const destination = previewChunks.length
          ? previewChunks[previewChunks.length - 1]!.filledThroughAiFloorCount
          : aiIndices.length;
        const waveSummary = previewChunks
          .map((chunk, index) => {
            const startOrdinal = chunk.aiMessageIndices.length > 0
              ? aiIndices.indexOf(chunk.aiMessageIndices[0]!) + 1
              : chunk.filledThroughAiFloorCount;
            const names = chunk.sheetKeys.map(key => sheetNames.value[key] || key).join('、');
            return `第 ${index + 1} 波：${formatAiFloorRange(startOrdinal, chunk.filledThroughAiFloorCount)}；${names}`;
          })
          .join('\n');
        previewText = `\n预计波次：${previewChunks.length} 波；目标 AI 楼层：第 ${destination} 条 AI 回复${skipFloors > 0 ? `（已跳过最新 ${skipFloors} 条不稳定回复）` : ''}\n完整存档位置：${checkpointFloorsLabel.value}${waveSummary ? `\n各波次目标：\n${waveSummary}` : ''}`;
      }
    }
    catchUpBusy.value = true;
    try {
      const injectionTarget = await describeInjectionTargetForConfirm(confirmSections);
      if (!isChatActionScopeCurrent_ACU(scope)) {
        toast.warning(CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU);
        return;
      }
      const confirmed = await dialogStore.confirm({
        title: '一键追平还没填的内容',
        message: `将补齐所选表格自上次填完之后的新内容。\n\n选中表：${selectedSheetSummary.value}\n世界书注入目标：${injectionTarget}（填表结果会写入该世界书的 TavernDB 条目）${previewText}`,
        dangerMessage: '追平按每张表各自的上次完成进度补填；某张表从未填过时会从最早的 AI 回复开始补。已完成波次不会因后续波次失败而回滚。',
        confirmLabel: '开始追平',
        cancelLabel: '取消',
      });
      if (!confirmed) return;
      if (!isChatActionScopeCurrent_ACU(scope)) {
        toast.warning(CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU);
        return;
      }
      if (!validateRequestedKeys(requestedKeys)) {
        toast.warning('确认期间表格已变化，本次追平未执行；请重新确认。');
        return;
      }
      await executeAiFill(requestedKeys, 'catch_up');
    } finally {
      catchUpBusy.value = false;
      refresh();
    }
  }

  return {
    selectedManualTableKeys,
    manualContextDepth,
    manualBatchSize,
    manualExtraHint,
    manualUpdateBusy,
    catchUpBusy,
    sheetKeys,
    sheetNames,
    runtimeReady,
    selectedSheetSummary,
    checkpointFloorsLabel,
    manualRefillRangeLabel,
    checkpointRiskMessage,
    vectorIndexWarning,
    refresh,
    setManualContextDepth,
    setManualBatchSize,
    setManualSelectedKeys,
    selectAllManualTables,
    selectNoManualTables,
    runManualUpdate,
    runManualRefillResume,
    canRestoreManualRefill,
    restoreManualRefill,
    manualRefillResumeLabel,
    runManualCatchUp,
  };
}
