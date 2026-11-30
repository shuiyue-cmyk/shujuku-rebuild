import { logDebug_ACU, logWarn_ACU } from './utils';

const AUTO_FILL_SKIP_WARN_REASONS_ACU = new Set<AutoFillSkipReason_ACU>([
  'ambiguous_generated_ai_message',
  'generated_ai_message_not_materialized',
  'resolved_message_not_ai',
]);

export type AutoFillSkipReason_ACU =
  | 'quiet_or_background_generation'
  | 'user_aborted'
  | 'core_apis_not_ready'
  | 'empty_chat'
  | 'last_message_not_ai'
  | 'generated_ai_message_not_materialized'
  | 'ambiguous_generated_ai_message'
  | 'resolved_message_not_ai'
  | 'different_character'
  | 'message_evaluation_skipped'
  | 'chat_changed'
  | 'auto_update_coalesced'
  | 'preconditions_failed'
  | 'no_tables_due'
  | 'reply_below_threshold'
  | 'execution_failed'
  | 'request_failed'
  | 'input_preparation_failed'
  | 'commit_failed'
  | 'staging_runner_unavailable'
  | 'refresh_failed'
  | 'duplicate_auto_fill_ended'
  | 'unpaired_ended_no_new_output'
  | 'paired_ended_no_new_output'
  | 'generation_changed'
  | 'generation_in_progress'
  | 'generation_stopped';

export interface AutoFillSkipContext_ACU {
  eventType?: string;
  messageId?: unknown;
  eventMessageId?: unknown;
  chatKey?: string;
  isolationKey?: string;
  liveIsolationKey?: string;
  lastGenerationType?: unknown;
  aiFloorCount?: number;
  latestAiMessageId?: number | null;
  capturedChatLength?: number;
  capturedAiFloorCount?: number;
  liveChatLength?: number;
  liveAiFloorCount?: number;
  resolvedMessageIndex?: number;
  candidateIndexes?: number[];
  inFlight?: boolean;
  preconditionReason?: string;
  runId?: string;
  queueId?: number;
  stage?: string;
  groupCount?: number;
  sheetCount?: number;
  failedGroupCount?: number;
  batchNumber?: number;
  attempt?: number;
  replyLength?: number;
  threshold?: number;
  diagnosticCode?: string;
  errorCategory?: string;
  apiMode?: string;
  apiSource?: 'current' | 'fixed' | 'snapshot';
  success?: boolean;
}

export function logAutoFillStage_ACU(stage: string, context: AutoFillSkipContext_ACU = {}): void {
  logDebug_ACU('[AutoFill] Stage', { ...pickTriggerContext_ACU(context), stage });
}

export function logAutoFillSkip_ACU(
  reason: AutoFillSkipReason_ACU,
  context: AutoFillSkipContext_ACU = {},
): void {
  const log = AUTO_FILL_SKIP_WARN_REASONS_ACU.has(reason) ? logWarn_ACU : logDebug_ACU;
  log('[AutoFill] Trigger skipped', {
    reason,
    ...pickTriggerContext_ACU(context),
  });
}

function pickTriggerContext_ACU(context: AutoFillSkipContext_ACU): AutoFillSkipContext_ACU {
  const {
    eventType,
    messageId,
    eventMessageId,
    chatKey,
    isolationKey,
    liveIsolationKey,
    lastGenerationType,
    aiFloorCount,
    capturedChatLength,
    capturedAiFloorCount,
    liveChatLength,
    liveAiFloorCount,
    resolvedMessageIndex,
    candidateIndexes,
    inFlight,
    preconditionReason,
    latestAiMessageId,
    runId,
    queueId,
    stage,
    groupCount,
    sheetCount,
    failedGroupCount,
    batchNumber,
    attempt,
    replyLength,
    threshold,
    diagnosticCode,
    errorCategory,
    apiMode,
    apiSource,
    success,
  } = context;
  return {
    eventType,
    messageId,
    eventMessageId,
    chatKey,
    isolationKey,
    liveIsolationKey,
    lastGenerationType,
    aiFloorCount,
    capturedChatLength,
    capturedAiFloorCount,
    liveChatLength,
    liveAiFloorCount,
    resolvedMessageIndex,
    candidateIndexes,
    inFlight,
    preconditionReason,
    latestAiMessageId,
    runId,
    queueId,
    stage,
    groupCount,
    sheetCount,
    failedGroupCount,
    batchNumber,
    attempt,
    replyLength,
    threshold,
    diagnosticCode,
    errorCategory,
    apiMode,
    apiSource,
    success,
  };
}
