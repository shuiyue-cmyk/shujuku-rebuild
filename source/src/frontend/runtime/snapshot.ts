import { countAiFloors_ACU } from '../../shared/ai-floor';
import { isLocalRecallActive_ACU } from '../../shared/decision-recall-defaults';
import { isDecisionRecallStandaloneActive_ACU } from '../../service/decision-recall/decision-recall-settings';
import { getLogCountsByLevel_ACU } from '../../shared/log-buffer';
import { isSummaryOrOutlineTable_ACU, normalizeNonNegativeInteger_ACU, normalizePositiveInteger_ACU } from '../../shared/utils';
import { getChatArray_ACU } from '../../service/chat/chat-service';
import {
  coreApisAreReady_ACU,
  currentChatFileIdentifier_ACU,
  getCurrentIsolationKey_ACU,
  settings_ACU,
} from '../../service/runtime/state-manager';
import { getCurrentTableDisplayData_ACU, hasRuntimeTableData_ACU } from '../../service/settings/settings-readers';
import { resolveDisplayedActiveApiPresetName_ACU } from '../../service/settings/api-preset-service';
import { readManualRefillSession_ACU } from '../../service/table/manual-refill-session';
import { resolveTableHistoryStatesFromChat_ACU } from '../../service/table/table-history';
import { getSortedSheetKeys_ACU } from '../../service/template/chat-scope';

export type HomeScenario =
  | 'settings_error'
  | 'interrupted'
  | 'sync_pending'
  | 'no_model'
  | 'no_chat'
  | 'unrecorded'
  | 'healthy';

export interface HomeTableSummary {
  sheetKey: string;
  name: string;
  rowCount: number;
  columnCount: number;
  lastUpdatedAiFloor: number;
  unrecordedFloors: number;
  deferredFloors: number;
  effectiveUnrecorded: number;
  frequency: number;
  skip: number;
  nextTriggerAiFloor: number | null;
  ready: boolean;
  disabled: boolean;
  previewRows: string[][];
  headers: string[];
}

export interface InterruptedTaskSummary {
  runId: string;
  sheetKeys: string[];
  remainingCount: number;
  canRestore: boolean;
  savedSummary: string;
  remainingSummary: string;
}

export interface HomeSnapshot {
  scenario: HomeScenario;
  stale: boolean;
  readErrorScope: string | null;
  readErrorMessage: string | null;
  coreApisReady: boolean;
  hasActiveChat: boolean;
  chatId: string;
  isolationKey: string;
  aiFloorCount: number;
  hasRuntimeTables: boolean;
  modelReady: boolean;
  activePresetName: string;
  activeModelName: string;
  skipUpdateFloors: number;
  globalFrequency: number;
  tables: HomeTableSummary[];
  unrecordedTables: HomeTableSummary[];
  deferredSummary: string;
  lastWriteSummary: string;
  nextTriggerSummary: string;
  interrupted: InterruptedTaskSummary | null;
  syncPendingDetail: string | null;
  plotPausedByRecall: boolean;
  errorCount: number;
  warnCount: number;
}

let lastKnownGoodSnapshot: HomeSnapshot | null = null;
let syncPendingMessage: string | null = null;

export function setFrontendSyncPending(detail: string | null): void {
  syncPendingMessage = detail;
}

export function getFrontendSyncPending(): string | null {
  return syncPendingMessage;
}

export function clearFrontendSnapshotCacheForTests(): void {
  lastKnownGoodSnapshot = null;
  syncPendingMessage = null;
}

function hasActiveChatContext(chatId: string): boolean {
  const value = String(chatId || '').trim();
  return Boolean(value && value !== 'unknown_chat_init');
}

function resolveModelStatus(): { ready: boolean; presetName: string; modelName: string } {
  const presetName = (() => {
    try {
      return resolveDisplayedActiveApiPresetName_ACU();
    } catch {
      return '';
    }
  })();
  const cfg = settings_ACU?.apiConfig;
  const url = typeof cfg?.url === 'string' ? cfg.url.trim() : '';
  const model = typeof cfg?.model === 'string' ? cfg.model.trim() : '';
  return {
    ready: Boolean(url && model),
    presetName,
    modelName: model,
  };
}

/**
 * 读取「当前聊天」首页快照。
 * 严格纯读取：不发起模型请求、不自动总结、不扫描修改聊天、不在失败时用空值覆盖配置。
 */
export function readHomeSnapshot(): HomeSnapshot {
  let stage = 'settings';
  try {
    if (!settings_ACU || typeof settings_ACU !== 'object') {
      throw new Error('设置对象不可用或尚未加载。');
    }

    const coreReady = coreApisAreReady_ACU === true;
    const chatId = String(currentChatFileIdentifier_ACU || '').trim();
    const hasActiveChat = hasActiveChatContext(chatId);
    const isolationKey = String(getCurrentIsolationKey_ACU?.() || '');
    const model = resolveModelStatus();
    const globalFrequency = normalizePositiveInteger_ACU(settings_ACU.autoUpdateFrequency, 1);
    const skipUpdateFloors = normalizeNonNegativeInteger_ACU(settings_ACU.skipUpdateFloors, 0);

    stage = 'chat';
    const chat = hasActiveChat ? getChatArray_ACU() : [];
    const aiFloorCount = hasActiveChat ? countAiFloors_ACU(chat) : 0;

    stage = 'tables';
    const runtimeReady = hasRuntimeTableData_ACU();
    const displayData = getCurrentTableDisplayData_ACU() || {};
    const sheetKeys = getSortedSheetKeys_ACU(displayData);

    const historyStates = hasActiveChat && sheetKeys.length > 0
      ? resolveTableHistoryStatesFromChat_ACU(
          chat,
          sheetKeys.map((sheetKey) => ({
            sheetKey,
            isSummaryTable: isSummaryOrOutlineTable_ACU(String(displayData[sheetKey]?.name || '')),
            isolationKey,
            settings: settings_ACU,
          })),
        )
      : new Map<string, { lastTrackedUpdateAiFloor?: number }>();

    const tables: HomeTableSummary[] = sheetKeys.map((sheetKey) => {
      const sheet = displayData[sheetKey] || {};
      const content: unknown[][] = Array.isArray(sheet.content) ? sheet.content : [];
      const headers = Array.isArray(content[0]) ? content[0].map((c) => String(c ?? '')) : [];
      const bodyRows = content.slice(1).filter((row) => Array.isArray(row));
      const previewRows = bodyRows.slice(-3).map((row) => row.map((c) => String(c ?? '')));
      const cfg = sheet.updateConfig && typeof sheet.updateConfig === 'object' ? sheet.updateConfig : {};
      const frequency = cfg.updateFrequency === 0
        ? 0
        : normalizePositiveInteger_ACU(cfg.updateFrequency, globalFrequency);
      const skip = normalizeNonNegativeInteger_ACU(cfg.skipFloors, skipUpdateFloors);
      const disabled = frequency === 0;
      const history = historyStates.get(sheetKey);
      const lastUpdated = history?.lastTrackedUpdateAiFloor ?? 0;
      const unrecorded = hasActiveChat ? Math.max(0, aiFloorCount - lastUpdated) : 0;
      const deferred = hasActiveChat ? Math.min(unrecorded, skip) : 0;
      const effectiveUnrecorded = Math.max(0, unrecorded - deferred);
      const ready = hasActiveChat && runtimeReady && !disabled && effectiveUnrecorded > 0;
      const nextTriggerAiFloor = hasActiveChat && !disabled
        ? lastUpdated + frequency + skip
        : null;
      return {
        sheetKey,
        name: String(sheet.name || sheetKey),
        rowCount: bodyRows.length,
        columnCount: headers.length,
        lastUpdatedAiFloor: lastUpdated,
        unrecordedFloors: unrecorded,
        deferredFloors: deferred,
        effectiveUnrecorded,
        frequency,
        skip,
        nextTriggerAiFloor,
        ready,
        disabled,
        previewRows,
        headers,
      };
    });

    const unrecordedTables = tables.filter((t) => t.ready && t.effectiveUnrecorded > 0);
    const maxDeferred = tables.reduce((max, t) => Math.max(max, t.deferredFloors), 0);
    const deferredSummary = maxDeferred > 0
      ? `另有最新 ${maxDeferred} 条 AI 回复按规则延后处理（自动跳过）`
      : '';

    const lastFloor = tables.reduce((max, t) => Math.max(max, t.lastUpdatedAiFloor), 0);
    const lastWriteSummary = !hasActiveChat
      ? '尚未打开聊天'
      : lastFloor > 0
        ? `最近写入：第 ${lastFloor} 条 AI 回复`
        : '还没有写入记录';

    const nextCandidate = tables
      .filter((t) => !t.disabled && t.nextTriggerAiFloor !== null)
      .sort((a, b) => (a.nextTriggerAiFloor ?? 0) - (b.nextTriggerAiFloor ?? 0))[0];
    const nextTriggerSummary = nextCandidate && nextCandidate.nextTriggerAiFloor !== null
      ? `下次自动填表：${nextCandidate.name} 于第 ${nextCandidate.nextTriggerAiFloor} 条 AI 回复（每 ${nextCandidate.frequency} 条，跳过最新 ${nextCandidate.skip} 条）`
      : '暂无待触发的自动填表';

    stage = 'session';
    let interrupted: InterruptedTaskSummary | null = null;
    if (hasActiveChat) {
      const session = readManualRefillSession_ACU(chat, chatId, isolationKey);
      if (session && !session.complete) {
        const remaining = session.sheetKeys.filter(
          (key) => (session.completedThroughBySheet[key] ?? -1) < session.rangeEnd,
        );
        const completedCount = session.sheetKeys.length - remaining.length;
        const canRestore = Boolean(session.recovery?.length)
          && Object.keys(session.completedThroughBySheet).length === 0
          && !session.boundarySaved;
        interrupted = {
          runId: session.runId,
          sheetKeys: session.sheetKeys.slice(),
          remainingCount: remaining.length,
          canRestore,
          savedSummary: completedCount > 0
            ? `已保存 ${completedCount} 张表的批次结果`
            : '尚未写入新批次，可恢复旧数据',
          remainingSummary: remaining.length > 0
            ? `剩余 ${remaining.length} 张表待处理`
            : '批次已保存，还需完成最终存档',
        };
      }
    }

    const logCounts = getLogCountsByLevel_ACU();
    const plotPausedByRecall = isLocalRecallActive_ACU(settings_ACU.decisionRecallSettings)
      || isDecisionRecallStandaloneActive_ACU(settings_ACU.decisionRecallSettings);

    // 严格优先级：恢复 / 同步挂起 / 无模型 / 无聊天 / 未记录 / 正常
    let scenario: HomeScenario = 'healthy';
    if (interrupted) scenario = 'interrupted';
    else if (syncPendingMessage) scenario = 'sync_pending';
    else if (!model.ready) scenario = 'no_model';
    else if (!hasActiveChat) scenario = 'no_chat';
    else if (unrecordedTables.length > 0) scenario = 'unrecorded';

    const snapshot: HomeSnapshot = {
      scenario,
      stale: false,
      readErrorScope: null,
      readErrorMessage: null,
      coreApisReady: coreReady,
      hasActiveChat,
      chatId,
      isolationKey,
      aiFloorCount,
      hasRuntimeTables: runtimeReady,
      modelReady: model.ready,
      activePresetName: model.presetName,
      activeModelName: model.modelName,
      skipUpdateFloors,
      globalFrequency,
      tables,
      unrecordedTables,
      deferredSummary,
      lastWriteSummary,
      nextTriggerSummary,
      interrupted,
      syncPendingDetail: syncPendingMessage,
      plotPausedByRecall,
      errorCount: logCounts.error || 0,
      warnCount: logCounts.warn || 0,
    };
    lastKnownGoodSnapshot = snapshot;
    return snapshot;
  } catch (error) {
    const scopeLabel = stage === 'settings' ? '设置读取' : stage === 'tables' ? '表格状态读取' : stage === 'chat' ? '聊天读取' : '任务状态读取';
    const message = error instanceof Error ? error.message : String(error);
    if (lastKnownGoodSnapshot) {
      return {
        ...lastKnownGoodSnapshot,
        scenario: 'settings_error',
        stale: true,
        readErrorScope: scopeLabel,
        readErrorMessage: message,
      };
    }
    return {
      scenario: 'settings_error',
      stale: false,
      readErrorScope: scopeLabel,
      readErrorMessage: message,
      coreApisReady: false,
      hasActiveChat: false,
      chatId: '',
      isolationKey: '',
      aiFloorCount: 0,
      hasRuntimeTables: false,
      modelReady: false,
      activePresetName: '',
      activeModelName: '',
      skipUpdateFloors: 0,
      globalFrequency: 1,
      tables: [],
      unrecordedTables: [],
      deferredSummary: '',
      lastWriteSummary: '',
      nextTriggerSummary: '',
      interrupted: null,
      syncPendingDetail: syncPendingMessage,
      plotPausedByRecall: false,
      errorCount: 0,
      warnCount: 0,
    };
  }
}
