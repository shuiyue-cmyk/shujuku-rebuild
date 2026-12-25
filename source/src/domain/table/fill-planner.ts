/**
 * domain/table/fill-planner.ts — Pure auto-fill eligibility gating,
 * group batch planning, and deterministic manual catch-up wave planning.
 *
 * Pure functions only. Zero global mutable state, zero legacy imports.
 */

import { isAiFloor } from '../../core/ai-floor';
import type { ChatMessageRecord } from '../../core/contracts';
import { getSortedSheets, type TableCatalog, type TableSheet } from '../../core/table-model';
import type {
  AutoFillSettings,
  FillGroupPlan,
  FillTriggerDecision,
  ManualFillWave,
} from '../contracts';

export interface AutoFillEvaluationInput {
  readonly enabled: boolean;
  readonly latestMessage: ChatMessageRecord | undefined;
  readonly latestFloorIndex: number;
  readonly lastFilledFloorIndex: number;
  readonly recentMessageChars: number;
  readonly settings: AutoFillSettings;
  readonly catalog: TableCatalog;
  readonly recentEchoFingerprint?: string | null;
  readonly lastEchoFingerprint?: string | null;
}

const DEFAULT_GROUP_BATCH_SIZE = 1;
const DEFAULT_GROUP_CONTEXT_DEPTH = 10;

function estimateTokensFromChars(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0;
  return Math.ceil(chars / 4);
}

function resolveSheetUpdateFrequency(sheet: TableSheet, settings: AutoFillSettings): number {
  const perSheet = sheet.updateConfig.updateFrequency;
  if (perSheet === 0) return 0; // Explicitly disabled for this sheet
  if (perSheet > 0) return Math.floor(perSheet);
  return Math.max(1, Math.floor(settings.updateFrequency) || 1);
}

function resolveSheetSkipFloors(sheet: TableSheet, settings: AutoFillSettings): number {
  const perSheet = sheet.updateConfig.skipFloors;
  if (perSheet >= 0) return Math.floor(perSheet);
  return Math.max(0, Math.floor(settings.skipFloors) || 0);
}

/**
 * Evaluates whether auto-fill should trigger for the latest message and
 * returns the exact list of eligible `sheet_*` keys.
 */
export function evaluateAutoFillEligibility(
  input: AutoFillEvaluationInput,
): FillTriggerDecision {
  if (!input.enabled || !input.settings.enabled) {
    return {
      shouldFill: false,
      reason: 'auto_fill_disabled',
      eligibleSheetKeys: [],
    };
  }

  const latest = input.latestMessage;
  if (!latest) {
    return {
      shouldFill: false,
      reason: 'no_latest_message',
      eligibleSheetKeys: [],
    };
  }

  if (!isAiFloor(latest)) {
    return {
      shouldFill: false,
      reason: 'non_ai_message',
      eligibleSheetKeys: [],
    };
  }

  const recentFp = input.recentEchoFingerprint?.trim() ?? '';
  const lastFp = input.lastEchoFingerprint?.trim() ?? '';
  if (recentFp.length > 0 && lastFp.length > 0 && recentFp === lastFp) {
    return {
      shouldFill: false,
      reason: 'echo_guard_duplicate',
      eligibleSheetKeys: [],
    };
  }

  const responseText = typeof latest.mes === 'string' ? latest.mes.trim() : '';
  const minResponseLength = Math.max(0, Math.floor(input.settings.minResponseLength) || 0);
  if (minResponseLength > 0 && responseText.length < minResponseLength) {
    return {
      shouldFill: false,
      reason: 'response_too_short',
      eligibleSheetKeys: [],
    };
  }

  const globalSkipFloors = Math.max(0, Math.floor(input.settings.skipFloors) || 0);
  if (globalSkipFloors > 0 && input.latestFloorIndex < globalSkipFloors) {
    return {
      shouldFill: false,
      reason: 'within_skip_floors',
      eligibleSheetKeys: [],
    };
  }

  const floorThreshold = Math.max(0, Math.floor(input.settings.floorThreshold) || 0);
  const floorDelta = Math.max(0, input.latestFloorIndex - input.lastFilledFloorIndex);
  if (floorThreshold > 0 && input.latestFloorIndex < floorThreshold) {
    return {
      shouldFill: false,
      reason: 'floor_threshold_not_met',
      eligibleSheetKeys: [],
    };
  }

  const tokenThreshold = Math.max(0, Math.floor(input.settings.tokenThreshold) || 0);
  const estimatedTokens = estimateTokensFromChars(input.recentMessageChars);
  if (tokenThreshold > 0 && estimatedTokens < tokenThreshold) {
    return {
      shouldFill: false,
      reason: 'token_threshold_not_met',
      eligibleSheetKeys: [],
    };
  }

  const sortedSheets = getSortedSheets(input.catalog);
  if (sortedSheets.length === 0) {
    return {
      shouldFill: false,
      reason: 'no_sheets_available',
      eligibleSheetKeys: [],
    };
  }

  const eligibleSheetKeys: string[] = [];
  let blockedByFrequency = false;
  let blockedBySkipFloors = false;

  for (const { sheetKey, sheet } of sortedSheets) {
    const frequency = resolveSheetUpdateFrequency(sheet, input.settings);
    if (frequency === 0) continue;

    const skipFloors = resolveSheetSkipFloors(sheet, input.settings);
    if (skipFloors > 0 && input.latestFloorIndex < skipFloors) {
      blockedBySkipFloors = true;
      continue;
    }

    if (floorDelta < frequency) {
      blockedByFrequency = true;
      continue;
    }

    eligibleSheetKeys.push(sheetKey);
  }

  if (eligibleSheetKeys.length === 0) {
    const reason = blockedByFrequency
      ? 'frequency_not_met'
      : blockedBySkipFloors
        ? 'within_skip_floors'
        : 'no_eligible_sheets';
    return {
      shouldFill: false,
      reason,
      eligibleSheetKeys: [],
    };
  }

  return {
    shouldFill: true,
    reason: 'eligible',
    eligibleSheetKeys,
  };
}

/**
 * Groups sheets cleanly by effective `updateConfig.batchSize` and
 * `updateConfig.contextDepth` while preserving sorted sheet order.
 */
export function buildFillGroupPlans(
  catalog: TableCatalog,
  targetSheetKeys?: readonly string[],
): FillGroupPlan[] {
  const targetSet =
    targetSheetKeys && targetSheetKeys.length > 0 ? new Set(targetSheetKeys) : null;
  const sortedSheets = getSortedSheets(catalog);

  const groups = new Map<
    string,
    {
      batchSize: number;
      contextDepth: number;
      sheetKeys: string[];
    }
  >();

  for (const { sheetKey, sheet } of sortedSheets) {
    if (targetSet && !targetSet.has(sheetKey)) continue;

    const rawBatch = sheet.updateConfig.batchSize;
    const rawDepth = sheet.updateConfig.contextDepth;
    const batchSize =
      Number.isFinite(rawBatch) && rawBatch > 0
        ? Math.floor(rawBatch)
        : DEFAULT_GROUP_BATCH_SIZE;
    const contextDepth =
      Number.isFinite(rawDepth) && rawDepth > 0
        ? Math.floor(rawDepth)
        : DEFAULT_GROUP_CONTEXT_DEPTH;

    const groupKey = `batch:${batchSize}|depth:${contextDepth}`;
    let group = groups.get(groupKey);
    if (!group) {
      group = { batchSize, contextDepth, sheetKeys: [] };
      groups.set(groupKey, group);
    }
    group.sheetKeys.push(sheetKey);
  }

  const plans: FillGroupPlan[] = [];
  for (const [groupKey, group] of groups.entries()) {
    plans.push({
      groupKey,
      sheetKeys: group.sheetKeys,
      batchSize: group.batchSize,
      contextDepth: group.contextDepth,
    });
  }
  return plans;
}

export interface ManualCatchUpWaveInput {
  readonly startMessageIndex: number;
  readonly endMessageIndex: number;
  readonly sheetKeys: readonly string[];
  readonly batchSize: number;
  readonly aiMessageIndices: readonly number[];
}

/**
 * Deterministic wave planner for manual catch-up fills across historical AI floors.
 */
export function buildManualCatchUpWaves(
  input: ManualCatchUpWaveInput,
): ManualFillWave[] {
  const uniqueSheetKeys = Array.from(new Set(input.sheetKeys.filter(Boolean)));
  if (uniqueSheetKeys.length === 0) {
    return [];
  }

  const start = Math.min(input.startMessageIndex, input.endMessageIndex);
  const end = Math.max(input.startMessageIndex, input.endMessageIndex);
  const chunkSize = Math.max(1, Math.floor(input.batchSize) || 1);

  const validIndices = Array.from(
    new Set(
      input.aiMessageIndices.filter(
        idx => Number.isInteger(idx) && idx >= start && idx <= end,
      ),
    ),
  ).sort((a, b) => a - b);

  if (validIndices.length === 0) {
    return [];
  }

  const waves: ManualFillWave[] = [];
  for (let i = 0; i < validIndices.length; i += chunkSize) {
    const chunk = validIndices.slice(i, i + chunkSize);
    waves.push({
      waveIndex: waves.length,
      startMessageIndex: chunk[0]!,
      endMessageIndex: chunk[chunk.length - 1]!,
      sheetKeys: uniqueSheetKeys.slice(),
    });
  }

  return waves;
}
