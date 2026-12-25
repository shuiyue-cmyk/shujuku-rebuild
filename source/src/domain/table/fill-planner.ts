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
  /** Optional total count of AI floors in chat (defaults to `latestFloorIndex`). */
  readonly totalAiFloorCount?: number;
  /** Per-sheet last tracked AI floor count (takes precedence over `lastFilledFloorIndex`). */
  readonly sheetLastTrackedAiFloorMap?: Readonly<Record<string, number>>;
  /** Optional explicit latest AI reply character count (defaults to `latestMessage.mes.trim().length`). */
  readonly latestAiReplyChars?: number;
  /** Legacy field retained for callers passing recent message aggregate chars; no longer drives `tokenThreshold`. */
  readonly recentMessageChars?: number;
  readonly settings: AutoFillSettings;
  readonly catalog: TableCatalog;
  readonly recentEchoFingerprint?: string | null;
  readonly lastEchoFingerprint?: string | null;
}

export interface BuildFillGroupPlansOptions {
  readonly defaultContextDepth?: number;
  readonly defaultBatchSize?: number;
  readonly presetIdBySheetName?: Readonly<Record<string, string>>;
  readonly fallbackPresetId?: string;
}

const DEFAULT_GROUP_BATCH_SIZE = 1;
const DEFAULT_GROUP_CONTEXT_DEPTH = 3;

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

function readSheetGroupId(sheet: TableSheet): string | undefined {
  const updateCfg = sheet.updateConfig as unknown as Record<string, unknown>;
  const rawUpdateGroup = updateCfg['groupId'];
  if (typeof rawUpdateGroup === 'number' && Number.isFinite(rawUpdateGroup) && rawUpdateGroup >= 0) {
    return String(Math.trunc(rawUpdateGroup));
  }
  if (typeof rawUpdateGroup === 'string' && rawUpdateGroup.trim().length > 0 && rawUpdateGroup.trim() !== '-1') {
    return rawUpdateGroup.trim();
  }
  const exportCfg = sheet.exportConfig as unknown as Record<string, unknown>;
  const rawExportGroup = exportCfg['groupId'];
  if (typeof rawExportGroup === 'number' && Number.isFinite(rawExportGroup) && rawExportGroup >= 0) {
    return String(Math.trunc(rawExportGroup));
  }
  if (typeof rawExportGroup === 'string' && rawExportGroup.trim().length > 0 && rawExportGroup.trim() !== '-1') {
    return rawExportGroup.trim();
  }
  return undefined;
}

/**
 * Evaluates whether auto-fill should trigger for the latest message and
 * returns the exact list of eligible `sheet_*` keys.
 *
 * Semantics aligned with `d681465c:update-scheduler.ts`:
 * - `floorThreshold` (`autoUpdateThreshold`) is the default context depth, NOT a floor gate.
 * - `tokenThreshold` (`autoUpdateTokenThreshold`) gates on latest single AI reply char count.
 * - `skipFloors` (`skipUpdateFloors`) skips the trailing N AI floors (`totalAi - skipFloors`).
 * - Each sheet independently tracks `lastTrackedAiFloor` in AI-floor units.
 * - `minResponseLength` (`tableFillMinResponseLength`) validates the fill AI's output in `table-domain.ts`.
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
  const latestAiReplyChars =
    input.latestAiReplyChars !== undefined && Number.isFinite(input.latestAiReplyChars)
      ? Math.max(0, Math.floor(input.latestAiReplyChars))
      : responseText.length;
  const tokenThreshold = Math.max(0, Math.floor(input.settings.tokenThreshold) || 0);
  if (tokenThreshold > 0 && latestAiReplyChars < tokenThreshold) {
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

  const totalAiFloorCount = Math.max(
    0,
    Math.floor(
      input.totalAiFloorCount !== undefined && Number.isFinite(input.totalAiFloorCount)
        ? input.totalAiFloorCount
        : input.latestFloorIndex,
    ) || 0,
  );

  const eligibleSheetKeys: string[] = [];
  let blockedByFrequency = false;
  let blockedBySkipFloors = false;

  for (const { sheetKey, sheet } of sortedSheets) {
    const frequency = resolveSheetUpdateFrequency(sheet, input.settings);
    if (frequency === 0) continue;

    const skipFloors = resolveSheetSkipFloors(sheet, input.settings);
    const effectiveAiFloorCount = Math.max(0, totalAiFloorCount - skipFloors);

    const perSheetLastRaw = input.sheetLastTrackedAiFloorMap?.[sheetKey];
    const sheetLastTrackedAiFloor =
      perSheetLastRaw !== undefined && Number.isFinite(perSheetLastRaw)
        ? Math.max(0, Math.floor(perSheetLastRaw))
        : Math.max(0, Math.floor(input.lastFilledFloorIndex) || 0);

    const effectiveDelta = Math.max(0, effectiveAiFloorCount - sheetLastTrackedAiFloor);
    if (effectiveDelta < frequency) {
      if (skipFloors > 0 && totalAiFloorCount - sheetLastTrackedAiFloor >= frequency) {
        blockedBySkipFloors = true;
      } else if (skipFloors > 0 && effectiveAiFloorCount === 0) {
        blockedBySkipFloors = true;
      } else {
        blockedByFrequency = true;
      }
      continue;
    }

    eligibleSheetKeys.push(sheetKey);
  }

  if (eligibleSheetKeys.length === 0) {
    const reason = blockedBySkipFloors && !blockedByFrequency
      ? 'within_skip_floors'
      : blockedByFrequency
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
 * Groups sheets cleanly by effective `updateConfig.batchSize`,
 * `updateConfig.contextDepth` (falling back to `floorThreshold` / default 3),
 * `groupId`, and resolved sheet-level `presetId` while preserving sorted sheet order.
 */
export function buildFillGroupPlans(
  catalog: TableCatalog,
  targetSheetKeys?: readonly string[],
  options: BuildFillGroupPlansOptions = {},
): FillGroupPlan[] {
  const targetSet =
    targetSheetKeys && targetSheetKeys.length > 0 ? new Set(targetSheetKeys) : null;
  const sortedSheets = getSortedSheets(catalog);

  const defaultBatch =
    options.defaultBatchSize !== undefined && Number.isFinite(options.defaultBatchSize) && options.defaultBatchSize > 0
      ? Math.floor(options.defaultBatchSize)
      : DEFAULT_GROUP_BATCH_SIZE;
  const defaultDepth =
    options.defaultContextDepth !== undefined && Number.isFinite(options.defaultContextDepth) && options.defaultContextDepth > 0
      ? Math.floor(options.defaultContextDepth)
      : DEFAULT_GROUP_CONTEXT_DEPTH;

  const groups = new Map<
    string,
    {
      batchSize: number;
      contextDepth: number;
      groupId?: string;
      presetId?: string;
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
        : defaultBatch;
    const contextDepth =
      Number.isFinite(rawDepth) && rawDepth > 0
        ? Math.floor(rawDepth)
        : defaultDepth;

    const groupId = readSheetGroupId(sheet);
    const overridePreset = options.presetIdBySheetName?.[sheet.name]?.trim();
    const fallbackPreset = options.fallbackPresetId?.trim();
    const presetId = (overridePreset && overridePreset.length > 0 ? overridePreset : fallbackPreset) || undefined;

    const keyParts = [`batch:${batchSize}`, `depth:${contextDepth}`];
    if (groupId !== undefined) keyParts.push(`group:${groupId}`);
    if (presetId !== undefined) keyParts.push(`preset:${presetId}`);
    const groupKey = keyParts.join('|');

    let group = groups.get(groupKey);
    if (!group) {
      group = {
        batchSize,
        contextDepth,
        ...(groupId !== undefined ? { groupId } : {}),
        ...(presetId !== undefined ? { presetId } : {}),
        sheetKeys: [],
      };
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
      ...(group.groupId !== undefined ? { groupId: group.groupId } : {}),
      ...(group.presetId !== undefined ? { presetId: group.presetId } : {}),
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
