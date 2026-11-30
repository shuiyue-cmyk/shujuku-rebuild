

import { buildDefaultDecisionGateSettings_ACU } from '../../shared/decision-gate-defaults';
import { buildDefaultDecisionRecallSettings_ACU } from '../../shared/decision-recall-defaults';
import { DEFAULT_CHAR_CARD_PROMPT_ACU, DEFAULT_PLOT_SETTINGS_ACU } from '../../shared/defaults-json.js';
import { DEFAULT_AUTO_UPDATE_FREQUENCY_ACU, DEFAULT_AUTO_UPDATE_THRESHOLD_ACU, DEFAULT_AUTO_UPDATE_TOKEN_THRESHOLD_ACU, DEFAULT_TABLE_FILL_MIN_RESPONSE_LENGTH_ACU } from '../../shared/defaults';
import { getChatArray_ACU } from '../../data/gateways/chat-gateway';
import { captureChatPositions_ACU } from '../../shared/chat-positions';
import { logDebug_ACU, logWarn_ACU } from '../../shared/utils';
import { logAutoFillSkip_ACU } from '../../shared/trigger-diagnostics';
import { getCurrentWorldbookConfig_ACU } from '../settings/settings-readers';
import { globalMeta_ACU } from '../../data/repositories/profile-repo';

export const NEW_MESSAGE_DEBOUNCE_DELAY_ACU = 500;

export const AI_MATERIALIZATION_MAX_RETRIES_ACU = 3;
export const AI_MATERIALIZATION_RETRY_DELAY_MS_ACU = 100;

export let pendingBaseStatePlacement_ACU = false;
export let suppressWorldbookInjectionInGreeting_ACU = false;

export const loopState_ACU = {
  isLooping: false,
  isRetrying: false,
  timerId: null as ReturnType<typeof setTimeout> | null,
  retryCount: 0,
  startTime: 0,
  totalDuration: 0,
  tickInterval: null as ReturnType<typeof setInterval> | null,
  awaitingReply: false,
};

export const planningGuard_ACU = {
  inProgress: false,
  ignoreNextGenerationEndedCount: 0,
};

export let abortController_ACU: any = null;
export let isProcessing_Plot_ACU = false;
export let tempPlotToSave_ACU: any = null;
export let pendingFinalGenerationGreenlights_ACU: any[] = [];

export const USER_SEND_TRIGGER_TTL_MS_ACU = 12000;
export const GENERATION_CONTEXT_TTL_MS_ACU = 60000;
export const FOREGROUND_GENERATION_CONTEXT_TTL_MS_ACU = 30 * 60_000;

export interface GenerationContext_ACU {
  seq: number;
  type: any;
  params: any;
  dryRun: any;
  at: number;
  preSignature?: AiFloorSignatureEx_ACU | null;
}

export interface AiFloorSignature_ACU {
  aiFloorCount: number;
  latestAiMessageId: number | null;
}

export interface AiFloorSignatureEx_ACU extends AiFloorSignature_ACU {
  latestContentHash: string | null;
}

export const generationGate_ACU = {
  lastUserMessageId: null as number | null,
  lastUserMessageText: '',
  lastUserMessageAt: 0,
  lastUserSendIntentAt: 0,
  lastGeneration: null as GenerationContext_ACU | null,
  generationSeq: 0,
  activeGenerations: [] as GenerationContext_ACU[],
  generationEndMatchQuarantineUntil_ACU: 0,
  lastEndedFloorSignature_ACU: null as AiFloorSignature_ACU | null,
  awaitingChatBaseline_ACU: false,
  awaitingChatBaselineUntil_ACU: 0,
};

const CHAT_BASELINE_WINDOW_MS_ACU = 10_000;

export function markChatChangedForEndedGate_ACU(): void {
  generationGate_ACU.awaitingChatBaseline_ACU = true;
  generationGate_ACU.awaitingChatBaselineUntil_ACU = Date.now() + CHAT_BASELINE_WINDOW_MS_ACU;
  generationGate_ACU.lastEndedFloorSignature_ACU = null;
}

export function markUserSendIntent_ACU() {
  generationGate_ACU.lastUserSendIntentAt = Date.now();
}

export function isRecentUserSendIntent_ACU() {
  if (!generationGate_ACU.lastUserSendIntentAt) return false;
  return (Date.now() - generationGate_ACU.lastUserSendIntentAt) <= USER_SEND_TRIGGER_TTL_MS_ACU;
}

export function recordLastUserSend_ACU(messageId: any) {
  try {
    const chat = getChatArray_ACU();
    const msg = (chat && typeof messageId === 'number') ? chat[messageId] : null;
    if (!msg || !msg.is_user) return;
    generationGate_ACU.lastUserMessageId = messageId;
    generationGate_ACU.lastUserMessageText = String(msg.mes || '');
    generationGate_ACU.lastUserMessageAt = Date.now();
  } catch (e) {
  }
}

function isForegroundGenerationContext_ACU(context: GenerationContext_ACU): boolean {
  return !context.dryRun && !isQuietLikeGeneration_ACU(context.type, context.params);
}

export function hasActiveForegroundGeneration_ACU(): boolean {
  removeExpiredGenerationContexts_ACU();
  return generationGate_ACU.activeGenerations.some(context => isForegroundGenerationContext_ACU(context)
    && !context.params?.automatic_trigger);
}

function removeExpiredGenerationContexts_ACU(now = Date.now()): void {
  generationGate_ACU.activeGenerations = generationGate_ACU.activeGenerations.filter(context => {
    const ttl = isForegroundGenerationContext_ACU(context) ? FOREGROUND_GENERATION_CONTEXT_TTL_MS_ACU : GENERATION_CONTEXT_TTL_MS_ACU;
    return context.at >= now - ttl;
  });
}

export function recordGenerationContext_ACU(type: any, params: any, dryRun: any, preSignature?: AiFloorSignatureEx_ACU | null): GenerationContext_ACU {
  const context: GenerationContext_ACU = {
    seq: ++generationGate_ACU.generationSeq,
    type,
    params,
    dryRun,
    at: Date.now(),
  };
  if (preSignature !== undefined) context.preSignature = preSignature;
  removeExpiredGenerationContexts_ACU(context.at);
  if (isForegroundGenerationContext_ACU(context)) {
    generationGate_ACU.activeGenerations = generationGate_ACU.activeGenerations
      .filter(existing => !isForegroundGenerationContext_ACU(existing));
  }
  generationGate_ACU.activeGenerations.push(context);
  generationGate_ACU.lastGeneration = context;
  return context;
}

function popUnclosedDryRunContexts_ACU(): GenerationContext_ACU | null {
  let context = generationGate_ACU.activeGenerations.pop() || null;
  while (context && context.dryRun) {
    logDebug_ACU('[状态管理] 丢弃未闭合的 dry-run 生成上下文（dry-run 只发 STARTED、不发 ENDED）');
    context = generationGate_ACU.activeGenerations.pop() || null;
  }
  return context;
}

export function discardLatestGenerationContext_ACU(): GenerationContext_ACU | null {
  removeExpiredGenerationContexts_ACU();
  return popUnclosedDryRunContexts_ACU();
}

export function isQuietLikeGeneration_ACU(type: any, params: any) {
  if (type === 'quiet') return true;
  if (params && typeof params.quiet_prompt === 'string' && params.quiet_prompt.trim().length > 0) return true;
  return false;
}

export function isRecentUserSend_ACU() {
  if (!generationGate_ACU.lastUserMessageAt) return false;
  return (Date.now() - generationGate_ACU.lastUserMessageAt) <= USER_SEND_TRIGGER_TTL_MS_ACU;
}

function hasFreshUserGenerationTrigger_ACU() {
  const chat = getChatArray_ACU();
  const id = generationGate_ACU.lastUserMessageId;
  const msg = (chat && typeof id === 'number') ? chat[id] : null;
  const hasFreshUserMessage = !!(msg && msg.is_user && id === (chat.length - 1) && isRecentUserSend_ACU());
  const hasFreshIntent = isRecentUserSendIntent_ACU();
  return { hasFreshUserMessage, hasFreshIntent, result: hasFreshUserMessage || hasFreshIntent };
}

let stoppedSendRetryChatKey_ACU: string | null = null;

export function markStoppedSendForRetry_ACU(): void {
  stoppedSendRetryChatKey_ACU = String(currentChatFileIdentifier_ACU ?? '');
}

export function clearStoppedSendRetry_ACU(): void {
  stoppedSendRetryChatKey_ACU = null;
}

export function isRetryOfStoppedSend_ACU(type: any): boolean {
  return type === 'regenerate'
    && stoppedSendRetryChatKey_ACU !== null
    && stoppedSendRetryChatKey_ACU === String(currentChatFileIdentifier_ACU ?? '');
}

export function shouldProcessPlotForGeneration_ACU(type: any, params: any, dryRun: any) {
  if (dryRun) return false;
  if (!settings_ACU?.plotSettings?.enabled) return false;
  if (isQuietLikeGeneration_ACU(type, params)) return false;
  if (params?.automatic_trigger) return false;
  if (isRetryOfStoppedSend_ACU(type)) return true;
  const fresh = hasFreshUserGenerationTrigger_ACU();
  logDebug_ACU(`[状态管理] shouldProcessPlot: type=${type}, dryRun=${dryRun}, freshMsg=${fresh.hasFreshUserMessage}, freshIntent=${fresh.hasFreshIntent}, result=${fresh.result}`);
  return fresh.result;
}

export function shouldProcessDecisionRecallForGeneration_ACU(type: any, params: any, dryRun: any) {
  if (dryRun) return false;
  const decisionRecall = settings_ACU?.decisionRecallSettings;
  if (decisionRecall?.enabled !== true || decisionRecall?.mode === 'plot_task') return false;
  if (isQuietLikeGeneration_ACU(type, params)) return false;
  if (params?.automatic_trigger) return false;
  if (isRetryOfStoppedSend_ACU(type)) return true;
  const fresh = hasFreshUserGenerationTrigger_ACU();
  logDebug_ACU(`[状态管理] shouldProcessDecisionRecall: type=${type}, freshMsg=${fresh.hasFreshUserMessage}, freshIntent=${fresh.hasFreshIntent}, result=${fresh.result}`);
  return fresh.result;
}

export function shouldProcessSummaryVectorIndexForGeneration_ACU(type: any, params: any, dryRun: any) {
  if (dryRun) return false;
  const retryOfStoppedSend = isRetryOfStoppedSend_ACU(type);
  if (type === 'regenerate' && !retryOfStoppedSend) return false;
  if (isQuietLikeGeneration_ACU(type, params)) return false;
  if (params?.automatic_trigger) return false;
  const worldbookConfig = getCurrentWorldbookConfig_ACU();
  const globalEnabled = globalMeta_ACU?.summaryVectorIndexModeGlobal === true;
  const worldbookProjectionEnabled = worldbookConfig.summaryVectorIndexModeEnabled === true;
  if (!globalEnabled) {
    logDebug_ACU(`[状态管理] shouldProcessSummaryVectorIndex: type=${type}, dryRun=${dryRun}, globalEnabled=false, worldbookProjection=${worldbookProjectionEnabled}, result=false`);
    return false;
  }
  if (retryOfStoppedSend) return true;
  const fresh = hasFreshUserGenerationTrigger_ACU();
  logDebug_ACU(`[状态管理] shouldProcessSummaryVectorIndex: type=${type}, dryRun=${dryRun}, globalEnabled=${globalEnabled}, worldbookProjection=${worldbookProjectionEnabled}, freshMsg=${fresh.hasFreshUserMessage}, freshIntent=${fresh.hasFreshIntent}, result=${fresh.result}`);
  return fresh.result;
}

export type GenerationEndedMatchStatus_ACU = 'matched' | 'none' | 'ambiguous';

export interface GenerationEndedMatchResult_ACU {
  status: GenerationEndedMatchStatus_ACU;
  context: GenerationContext_ACU | null;
}

function isGenerationEndMatchQuarantined_ACU(now = Date.now()): boolean {
  const until = generationGate_ACU.generationEndMatchQuarantineUntil_ACU;
  if (!until) return false;
  if (now < until) return true;
  generationGate_ACU.generationEndMatchQuarantineUntil_ACU = 0;
  return false;
}

function isSameAiFloorSignatureEx_ACU(
  previous: AiFloorSignatureEx_ACU | null | undefined,
  current: AiFloorSignatureEx_ACU | null | undefined,
): boolean {
  return isSameAiFloorSignature_ACU(previous, current)
    && previous?.latestContentHash === current?.latestContentHash;
}

export function resolveGenerationContextForEnded_ACU(
  endedSignature?: AiFloorSignatureEx_ACU | null,
): GenerationEndedMatchResult_ACU {
  const now = Date.now();
  removeExpiredGenerationContexts_ACU(now);
  if (isGenerationEndMatchQuarantined_ACU(now)) {
    generationGate_ACU.activeGenerations = [];
    return { status: 'ambiguous', context: null };
  }

  const candidates = generationGate_ACU.activeGenerations.filter(context => !context.dryRun);
  generationGate_ACU.activeGenerations = candidates;
  if (candidates.length === 0) {
    const legacyContext = generationGate_ACU.generationSeq === 0 ? generationGate_ACU.lastGeneration : null;
    return legacyContext
      ? { status: 'matched', context: legacyContext }
      : { status: 'none', context: null };
  }
  if (candidates.length === 1) {
    const context = candidates[0];
    generationGate_ACU.activeGenerations = [];
    return { status: 'matched', context };
  }

  const changedSinceStart = candidates.filter(context => (
    context.preSignature
    && endedSignature
    && !isSameAiFloorSignatureEx_ACU(context.preSignature, endedSignature)
  )).length;
  generationGate_ACU.activeGenerations = [];
  generationGate_ACU.generationEndMatchQuarantineUntil_ACU = now + GENERATION_CONTEXT_TTL_MS_ACU;
  logDebug_ACU(
    `[状态管理] GENERATION_ENDED 配对歧义 fail closed: active=${candidates.length}`
    + `, preSignatureChanged=${changedSinceStart}, endedSignature=${endedSignature ? 'present' : 'missing'}`,
  );
  return { status: 'ambiguous', context: null };
}

export function consumeGenerationContextForEnded_ACU(
  endedSignature?: AiFloorSignatureEx_ACU | null,
): GenerationContext_ACU | null {
  return resolveGenerationContextForEnded_ACU(endedSignature).context;
}

function isSameAiFloorSignature_ACU(
  previous: AiFloorSignature_ACU | null | undefined,
  current: AiFloorSignature_ACU | null | undefined,
): boolean {
  if (!previous || !current) return false;
  return previous.aiFloorCount === current.aiFloorCount
    && previous.latestAiMessageId === current.latestAiMessageId;
}

function rememberEndedFloorSignature_ACU(current: AiFloorSignature_ACU | null | undefined): void {
  if (!current) return;
  if (typeof current.aiFloorCount !== 'number' || Number.isNaN(current.aiFloorCount)) return;
  generationGate_ACU.lastEndedFloorSignature_ACU = {
    aiFloorCount: current.aiFloorCount,
    latestAiMessageId: current.latestAiMessageId ?? null,
  };
}

function logUnpairedEndedWithoutNewFloor_ACU(current: AiFloorSignature_ACU): void {
  try {
    logAutoFillSkip_ACU('unpaired_ended_no_new_output', {
      aiFloorCount: current.aiFloorCount,
      latestAiMessageId: current.latestAiMessageId ?? null,
    });
  } catch (error) {
  }
}

export function shouldProcessAutoTableUpdateForGenerationEnded_ACU(
  context?: GenerationContext_ACU | null,
  currentSignature?: AiFloorSignature_ACU | null,
) {
  const g = context === undefined ? consumeGenerationContextForEnded_ACU() : context;
  if (isGenerationEndMatchQuarantined_ACU()) return false;
  if (!g) {
    if (generationGate_ACU.awaitingChatBaseline_ACU && Date.now() > generationGate_ACU.awaitingChatBaselineUntil_ACU) {
      generationGate_ACU.awaitingChatBaseline_ACU = false;
    }
    if (currentSignature && generationGate_ACU.awaitingChatBaseline_ACU) {
      generationGate_ACU.awaitingChatBaseline_ACU = false;
      rememberEndedFloorSignature_ACU(currentSignature);
      logUnpairedEndedWithoutNewFloor_ACU(currentSignature);
      return false;
    }
    if (currentSignature && isSameAiFloorSignature_ACU(generationGate_ACU.lastEndedFloorSignature_ACU, currentSignature)) {
      logUnpairedEndedWithoutNewFloor_ACU(currentSignature);
      return false;
    }
    rememberEndedFloorSignature_ACU(currentSignature);
    return true;
  }
  if (g.dryRun) return false;
  if (isQuietLikeGeneration_ACU(g.type, g.params)) return false;
  if (g.params?.automatic_trigger) return false;
  generationGate_ACU.awaitingChatBaseline_ACU = false;
  rememberEndedFloorSignature_ACU(currentSignature);
  return true;
}

export let coreApisAreReady_ACU = false;
export let allChatMessages_ACU: any[] = [];
export let lastTotalAiMessages_ACU = 0;
export let currentChatFileIdentifier_ACU: any = 'unknown_chat_init';
export let currentJsonTableData_ACU: any = null;
export let independentTableStates_ACU: any = {};

export let settings_ACU: any = {
    apiConfig: { url: '', apiKey: '', model: '', max_tokens: 60000, temperature: 1.0, promptPostProcessing: 'strict', customApiFormat: 'openai_compat' },
    apiMode: 'custom',
    tavernProfile: '',
    streamingEnabled: false,
    apiPresets: [],
    defaultApiPresetName: '',
    apiPresetBindingsByChat: {},
    tableApiPreset: '',
    plotApiPreset: '',
    discardUnauthorizedTableEditsEnabled: true,
    tableFillNativeToolsEnabled: false,
    plotTaskApiPresetOverridesById: {} as Record<string, string>,
    tableApiPresetOverridesByName: {} as Record<string, string>,
    charCardPrompt: DEFAULT_CHAR_CARD_PROMPT_ACU,
    templateAssistantPromptSegments: [] as any[],
    autoUpdateThreshold: DEFAULT_AUTO_UPDATE_THRESHOLD_ACU,
    autoUpdateFrequency: DEFAULT_AUTO_UPDATE_FREQUENCY_ACU,
    autoUpdateTokenThreshold: DEFAULT_AUTO_UPDATE_TOKEN_THRESHOLD_ACU,
    tableFillMinResponseLength: DEFAULT_TABLE_FILL_MIN_RESPONSE_LENGTH_ACU,
    updateBatchSize: 3,
    maxConcurrentGroups: 1,
    autoUpdateEnabled: true,
    standardizedTableFillEnabled: true,
    toastMuteEnabled: false,
    plotSettings: JSON.parse(JSON.stringify(DEFAULT_PLOT_SETTINGS_ACU)),
    plotPresetBindings: {},
    currentTemplatePresetName: '',
    tableTemplateDefaultsRefreshVersion: '',
    tableFillPromptForceDefaultVersion: '',
    templateAssistantPromptForceDefaultVersion: '',
    tableContextExtractTags: '',
    tableContextExtractRules: [],
    tableContextExcludeTags: '',
    tableContextExcludeRules: [],
    tableEditLastPairOnly: true,
    tableMaxRetries: 3,
    importSplitSize: 10000,
    skipUpdateFloors: 0,
    retainRecentLayers: 100,
    tableKeyOrder: [],
    manualSelectedTables: [],
    hasManualSelection: false,
    importSelectedTables: [],
    hasImportTableSelection: false,
    tableUpdateLocks: {},
    specialIndexLocks: {},
    importWorldbookTarget: '',
    importPromptExcludeImportedWorldbookEntries: true,
    zeroTkOccupyModeDefault: false,
    dataIsolationEnabled: false,
    dataIsolationCode: '',
    dataIsolationHistory: [],
    promptTemplateSettings: {
      enabled: true,
      maxNestingDepth: 10,
      debugMode: false
    },
    tokenSavings: { enabled: false, autoChronicle: false, concurrency: 2 },
    contentOptimizationSettings: {
      enabled: false,
      apiPreset: '',
      seamlessMode: true,
      autoApply: true,
      showDiff: true,
      ignoreMvuUpdate: false,
      decisionGate: buildDefaultDecisionGateSettings_ACU(),
      minLength: 100,
      maxOptimizations: 10,
      loopCount: 1,
      retryCount: 3,
      promptGroup: [],
    },
    decisionRecallSettings: buildDefaultDecisionRecallSettings_ACU(),
    characterSettings: {},
};

export function getCurrentIsolationKey_ACU() {
    return settings_ACU.dataIsolationEnabled ? (settings_ACU.dataIsolationCode || '') : '';
}

export function _set_settings_ACU(v: any) { settings_ACU = v; }
export function _set_currentJsonTableData_ACU(v: any) { currentJsonTableData_ACU = v; }
export function _set_currentChatFileIdentifier_ACU(v: any) {
  logDebug_ACU(`[状态管理] 切换聊天标识: ${currentChatFileIdentifier_ACU} -> ${v}`);
  currentChatFileIdentifier_ACU = v;
}
export function _set_coreApisAreReady_ACU(v: any) {
  logDebug_ACU(`[状态管理] coreApisAreReady: ${v}`);
  coreApisAreReady_ACU = v;
}
export function _set_allChatMessages_ACU(v: any) { allChatMessages_ACU = v; }
export function _set_lastTotalAiMessages_ACU(v: any) { lastTotalAiMessages_ACU = v; }
export function _set_isProcessing_Plot_ACU(v: any) { isProcessing_Plot_ACU = v; }
export function _set_abortController_ACU(v: any) { abortController_ACU = v; }
export function _set_tempPlotToSave_ACU(v: any) { tempPlotToSave_ACU = v; }
export function _set_pendingFinalGenerationGreenlights_ACU(v: any) { pendingFinalGenerationGreenlights_ACU = Array.isArray(v) ? v : []; }
export function _set_pendingBaseStatePlacement_ACU(v: any) { pendingBaseStatePlacement_ACU = v; }
export function _set_suppressWorldbookInjectionInGreeting_ACU(v: any) { suppressWorldbookInjectionInGreeting_ACU = v; }
export function _set_independentTableStates_ACU(v: any) { independentTableStates_ACU = v; }

export let isAutoUpdatingCard_ACU = false;
export let wasStoppedByUser_ACU = false;
let autoFillStopEpoch_ACU = 0;
export let autoFillDebounceTimer_ACU: any = null;
export let chatMutationDebounceTimer_ACU: any = null;
export let currentAbortController_ACU: any = null;
export let activeAbortControllers_ACU = new Set<any>();
export let manualExtraHint_ACU = '';

const plotOwnedAbortControllers_ACU = new WeakSet<object>();

export function trackAbortController_ACU(controller: any, owner?: 'plot') {
    if (!controller) return;
    activeAbortControllers_ACU.add(controller);
    if (owner === 'plot' && typeof controller === 'object') plotOwnedAbortControllers_ACU.add(controller);
}
export function untrackAbortController_ACU(controller: any) {
    if (controller) activeAbortControllers_ACU.delete(controller);
}
export function abortAllActiveRequests_ACU(options: { keepPlot?: boolean } = {}) {
    const targets = [...activeAbortControllers_ACU].filter(controller =>
        !(options.keepPlot && typeof controller === 'object' && plotOwnedAbortControllers_ACU.has(controller)));
    logWarn_ACU(`[状态管理] abortAllActiveRequests: 中止 ${targets.length} 个活跃请求${options.keepPlot ? '（保留剧情推进请求）' : ''}`);
    targets.forEach(controller => {
        try { controller.abort(); } catch (e) {}
        activeAbortControllers_ACU.delete(controller);
    });
}

let chatMutationAbortController_ACU: AbortController | null = null;

export function getChatMutationAbortSignal_ACU(): AbortSignal | null {
    if (typeof AbortController === 'undefined') return null;
    if (!chatMutationAbortController_ACU) chatMutationAbortController_ACU = new AbortController();
    return chatMutationAbortController_ACU.signal;
}

export function abortOnChatMutation_ACU() {
    logWarn_ACU('[状态管理] 切换聊天：中止在飞的依赖楼层 API 调用');
    if (chatMutationAbortController_ACU) {
        try { chatMutationAbortController_ACU.abort(); } catch (e) {}
        chatMutationAbortController_ACU = null;
    }
    abortAllActiveRequests_ACU();
}

export function _set_currentAbortController_ACU(v: any) { currentAbortController_ACU = v; }
export function _set_isAutoUpdatingCard_ACU(v: any) {
  if (v && !isAutoUpdatingCard_ACU) {
    fillRunSeq_ACU += 1;
    fillRunChatPositions_ACU = captureChatPositions_ACU(getChatArray_ACU() || []);
  }
  const runEnded = !v && !!isAutoUpdatingCard_ACU;
  if (!v) {
    tableFillStopLatched_ACU = false;
    fillRunChatPositions_ACU = null;
  }
  isAutoUpdatingCard_ACU = v;
  if (runEnded) notifyTableFillRunEnded_ACU();
}

let fillRunChatPositions_ACU: ((lastIndex?: number) => boolean) | null = null;

export function fillRunTargetsStillInPlace_ACU(lastIndex: number): boolean {
  return !fillRunChatPositions_ACU || fillRunChatPositions_ACU(lastIndex);
}

const tableFillRunEndedListeners_ACU = new Set<() => void>();

export function onTableFillRunEnded_ACU(listener: () => void): () => void {
  tableFillRunEndedListeners_ACU.add(listener);
  return () => { tableFillRunEndedListeners_ACU.delete(listener); };
}

function notifyTableFillRunEnded_ACU(): void {
  for (const listener of [...tableFillRunEndedListeners_ACU]) {
    try { listener(); } catch (error) { logWarn_ACU('[状态管理] 填表结束订阅者出错:', error); }
  }
}

let tableFillStopLatched_ACU = false;
let fillRunSeq_ACU = 0;
let tableFillStopSeq_ACU = 0;
const TABLE_FILL_STOP_FORCE_RELEASE_MS_ACU = 30_000;

export function requestTableFillStop_ACU(): void {
  tableFillStopSeq_ACU += 1;
  _set_wasStoppedByUser_ACU(true);
  if (isAutoUpdatingCard_ACU) tableFillStopLatched_ACU = true;
  abortAllActiveRequests_ACU({ keepPlot: true });
  const runSeqAtStop = fillRunSeq_ACU;
  setTimeout(() => {
    if (isAutoUpdatingCard_ACU && fillRunSeq_ACU === runSeqAtStop) {
      logWarn_ACU('[状态管理] 终止填表后本轮迟迟未结束，已强制放开「正在填表」状态。');
      _set_isAutoUpdatingCard_ACU(false);
    }
  }, TABLE_FILL_STOP_FORCE_RELEASE_MS_ACU);
}

export function getTableFillStopSeq_ACU(): number {
  return tableFillStopSeq_ACU;
}

export function latchTableFillStopRequestedSince_ACU(seq: number): void {
  if (isAutoUpdatingCard_ACU && tableFillStopSeq_ACU !== seq) tableFillStopLatched_ACU = true;
}

export function isTableFillStopRequested_ACU(): boolean {
  return wasStoppedByUser_ACU || tableFillStopLatched_ACU;
}
export function _set_manualExtraHint_ACU(v: any) { manualExtraHint_ACU = v; }
export function getAutoFillStopEpoch_ACU(): number { return autoFillStopEpoch_ACU; }
export function _set_wasStoppedByUser_ACU(v: any) {
  wasStoppedByUser_ACU = v;
  if (v === true) autoFillStopEpoch_ACU += 1;
}
export function _set_autoFillDebounceTimer_ACU(v: any) { autoFillDebounceTimer_ACU = v; }
export function clearAutoFillDebounce_ACU(): void {
  if (autoFillDebounceTimer_ACU !== null && autoFillDebounceTimer_ACU !== undefined) {
    try { clearTimeout(autoFillDebounceTimer_ACU); } catch {  }
    _set_autoFillDebounceTimer_ACU(null);
  }
}
export function _set_chatMutationDebounceTimer_ACU(v: any) { chatMutationDebounceTimer_ACU = v; }
