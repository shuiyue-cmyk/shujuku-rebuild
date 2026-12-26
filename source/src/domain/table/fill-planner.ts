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
  /**
   * Legacy global watermark. Historically some callers stored a MESSAGE
   * index here while others stored an AI-floor count — ambiguous. Prefer
   * `sheetLastTrackedAiFloorMap` / `lastFilledAiFloorCount`. When a
   * per-sheet map is supplied (even empty), sheets without an entry are
   * treated as never tracked (start at 0) instead of falling back to this
   * field; the fallback to this field only applies to legacy callers that
   * supply no map at all.
   */
  readonly lastFilledFloorIndex: number;
  /** Global last-filled watermark expressed correctly in AI-floor units. */
  readonly lastFilledAiFloorCount?: number;
  /** Optional chat used to derive AI-floor counts when `totalAiFloorCount` is omitted. */
  readonly chat?: readonly ChatMessageRecord[];
  /** Optional total count of AI floors in chat (defaults to `latestFloorIndex`, or derived from `chat`). */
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

/**
 * PR-07 legacy sentinel compatibility (master `settings-service.ts`
 * `migrateTemplateUpdateConfigSentinel_ACU`): pre-migration sheets carry no
 * `updateConfig.uiSentinel === -1` marker, where `0` meant "inherit UI/global"
 * — NOT "explicitly disabled". Unmigrated `0` values therefore resolve
 * exactly like the modern `-1` sentinel. Sheets WITH the `-1` marker keep
 * the new semantics (`0` = explicit disable / literal zero).
 */
export function hasLegacyUpdateConfigSentinel(sheet: TableSheet): boolean {
  const raw: unknown = sheet.updateConfig?.uiSentinel;
  return raw !== -1;
}

/** Alias kept for readability at call sites. */
export const isLegacyUpdateConfigSheet = hasLegacyUpdateConfigSentinel;

export function resolveSheetUpdateFrequency(sheet: TableSheet, settings: AutoFillSettings): number {
  const perSheet = sheet.updateConfig.updateFrequency;
  if (perSheet > 0) return Math.floor(perSheet);
  if (perSheet === 0 && !hasLegacyUpdateConfigSentinel(sheet)) return 0; // Explicitly disabled for this sheet
  // Legacy `0` (unmigrated) and `-1` both mean "inherit UI/global".
  return Math.max(1, Math.floor(settings.updateFrequency) || 1);
}

export function resolveSheetSkipFloors(sheet: TableSheet, settings: AutoFillSettings): number {
  const perSheet = sheet.updateConfig.skipFloors;
  if (perSheet > 0) return Math.floor(perSheet);
  if (perSheet === 0 && !hasLegacyUpdateConfigSentinel(sheet)) return 0;
  // Legacy `0` (unmigrated) and `-1` both inherit the global skipFloors.
  return Math.max(0, Math.floor(settings.skipFloors) || 0);
}

/**
 * Effective per-sheet context depth: a positive value wins; legacy `0` and
 * `-1` both inherit the supplied fallback (global/floor-threshold depth).
 */
export function resolveSheetContextDepth(sheet: TableSheet, fallbackDepth: number): number {
  const fallback = Number.isFinite(fallbackDepth) && fallbackDepth > 0
    ? Math.floor(fallbackDepth)
    : DEFAULT_GROUP_CONTEXT_DEPTH;
  const perSheet = sheet.updateConfig.contextDepth;
  if (perSheet > 0) return Math.floor(perSheet);
  if (perSheet === 0 && !hasLegacyUpdateConfigSentinel(sheet)) {
    return fallback;
  }
  return fallback;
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

/** Message indices of every AI floor in `chat` up to an optional bound. */
export function getAiMessageIndices(
  chat: readonly ChatMessageRecord[],
  upToMessageIndex?: number,
): number[] {
  const upper = upToMessageIndex !== undefined && Number.isInteger(upToMessageIndex)
    ? Math.min(upToMessageIndex, chat.length - 1)
    : chat.length - 1;
  const indices: number[] = [];
  for (let i = 0; i <= upper; i += 1) {
    if (isAiFloor(chat[i])) indices.push(i);
  }
  return indices;
}

/** Total AI-floor count in `chat` up to an optional message-index bound. */
export function countAiFloorsInChat(
  chat: readonly ChatMessageRecord[],
  upToMessageIndex?: number,
): number {
  return getAiMessageIndices(chat, upToMessageIndex).length;
}

/**
 * Message index of the Nth AI floor (1-based count), or -1 when the chat
 * has fewer AI floors. Used to cap fill context at `total - skipFloors`
 * so skipped trailing floors never enter the prompt.
 */
export function getMessageIndexAtAiFloorCount(
  chat: readonly ChatMessageRecord[],
  aiFloorCount: number,
): number {
  const count = Math.floor(aiFloorCount);
  if (!Number.isFinite(count) || count <= 0) return -1;
  let seen = 0;
  for (let i = 0; i < chat.length; i += 1) {
    if (isAiFloor(chat[i])) {
      seen += 1;
      if (seen === count) return i;
    }
  }
  return -1;
}

/** Effective AI-floor count after excluding trailing skipped floors. */
export function resolveEffectiveAiFloorCount(totalAiFloorCount: number, skipFloors: number): number {
  const total = Number.isFinite(totalAiFloorCount) ? Math.max(0, Math.floor(totalAiFloorCount)) : 0;
  const skip = Number.isFinite(skipFloors) ? Math.max(0, Math.floor(skipFloors)) : 0;
  return Math.max(0, total - skip);
}

/**
 * Extended trigger decision: superset of `FillTriggerDecision` carrying the
 * per-sheet skip-adjusted watermarks the host must persist after a
 * successful fill (persist `effectiveAiFloorCountBySheet`, NEVER the raw
 * total, or skipped floors would be permanently marked as filled).
 */
export interface AutoFillEligibilityDecision extends FillTriggerDecision {
  readonly effectiveAiFloorCountBySheet: Readonly<Record<string, number>>;
  readonly sheetLastTrackedAiFloorBySheet: Readonly<Record<string, number>>;
  readonly unfilledAiFloorCountBySheet: Readonly<Record<string, number>>;
}

function emptyDecisionRecords(): {
  effectiveAiFloorCountBySheet: Record<string, number>;
  sheetLastTrackedAiFloorBySheet: Record<string, number>;
  unfilledAiFloorCountBySheet: Record<string, number>;
} {
  return {
    effectiveAiFloorCountBySheet: {},
    sheetLastTrackedAiFloorBySheet: {},
    unfilledAiFloorCountBySheet: {},
  };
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
): AutoFillEligibilityDecision {
  if (!input.enabled || !input.settings.enabled) {
    return {
      shouldFill: false,
      reason: 'auto_fill_disabled',
      eligibleSheetKeys: [],
      ...emptyDecisionRecords(),
    };
  }

  const latest = input.latestMessage;
  if (!latest) {
    return {
      shouldFill: false,
      reason: 'no_latest_message',
      eligibleSheetKeys: [],
      ...emptyDecisionRecords(),
    };
  }

  if (!isAiFloor(latest)) {
    return {
      shouldFill: false,
      reason: 'non_ai_message',
      eligibleSheetKeys: [],
      ...emptyDecisionRecords(),
    };
  }

  const recentFp = input.recentEchoFingerprint?.trim() ?? '';
  const lastFp = input.lastEchoFingerprint?.trim() ?? '';
  if (recentFp.length > 0 && lastFp.length > 0 && recentFp === lastFp) {
    return {
      shouldFill: false,
      reason: 'echo_guard_duplicate',
      eligibleSheetKeys: [],
      ...emptyDecisionRecords(),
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
      ...emptyDecisionRecords(),
    };
  }

  const sortedSheets = getSortedSheets(input.catalog);
  if (sortedSheets.length === 0) {
    return {
      shouldFill: false,
      reason: 'no_sheets_available',
      eligibleSheetKeys: [],
      ...emptyDecisionRecords(),
    };
  }

  const derivedTotal = input.chat
    ? countAiFloorsInChat(input.chat, input.latestFloorIndex)
    : undefined;
  const totalAiFloorCount = Math.max(
    0,
    Math.floor(
      input.totalAiFloorCount !== undefined && Number.isFinite(input.totalAiFloorCount)
        ? input.totalAiFloorCount
        : derivedTotal !== undefined
          ? derivedTotal
          : input.latestFloorIndex,
    ) || 0,
  );

  const eligibleSheetKeys: string[] = [];
  let blockedByFrequency = false;
  let blockedBySkipFloors = false;
  const records = emptyDecisionRecords();

  for (const { sheetKey, sheet } of sortedSheets) {
    const frequency = resolveSheetUpdateFrequency(sheet, input.settings);
    if (frequency === 0) continue;

    const skipFloors = resolveSheetSkipFloors(sheet, input.settings);
    const effectiveAiFloorCount = resolveEffectiveAiFloorCount(totalAiFloorCount, skipFloors);

    // Watermark resolution (see `AutoFillEvaluationInput.lastFilledFloorIndex`):
    // per-sheet entry wins; a supplied map with no entry means the sheet was
    // never tracked (new/imported sheet) and starts at 0 — the legacy global
    // field mixes message indices with AI-floor counts and must not be
    // compared against `totalAiFloorCount` for such sheets.
    const perSheetLastRaw = input.sheetLastTrackedAiFloorMap?.[sheetKey];
    let sheetLastTrackedAiFloor: number;
    if (perSheetLastRaw !== undefined && Number.isFinite(perSheetLastRaw)) {
      sheetLastTrackedAiFloor = Math.max(0, Math.floor(perSheetLastRaw));
    } else if (input.lastFilledAiFloorCount !== undefined && Number.isFinite(input.lastFilledAiFloorCount)) {
      sheetLastTrackedAiFloor = Math.max(0, Math.floor(input.lastFilledAiFloorCount));
    } else if (input.sheetLastTrackedAiFloorMap !== undefined) {
      sheetLastTrackedAiFloor = 0;
    } else {
      sheetLastTrackedAiFloor = Math.max(0, Math.floor(input.lastFilledFloorIndex) || 0);
    }

    records.effectiveAiFloorCountBySheet[sheetKey] = effectiveAiFloorCount;
    records.sheetLastTrackedAiFloorBySheet[sheetKey] = sheetLastTrackedAiFloor;
    records.unfilledAiFloorCountBySheet[sheetKey] = Math.max(
      0,
      effectiveAiFloorCount - sheetLastTrackedAiFloor,
    );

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
      ...records,
    };
  }

  return {
    shouldFill: true,
    reason: 'eligible',
    eligibleSheetKeys,
    ...records,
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
    const batchSize =
      Number.isFinite(rawBatch) && rawBatch > 0
        ? Math.floor(rawBatch)
        : defaultBatch;
    // Legacy `contextDepth: 0` (no uiSentinel:-1 marker) means "inherit
    // UI/global", identical to the modern `-1` sentinel (PR-07).
    const contextDepth = resolveSheetContextDepth(sheet, defaultDepth);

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
  /**
   * Trailing AI floors (of the full `aiMessageIndices` list) to exclude —
   * mirrors auto-fill `skipFloors` so catch-up never writes the newest
   * unstable floors the user asked to skip. Defaults to 0.
   */
  readonly skipFloors?: number;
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

  const sortedUnique = Array.from(
    new Set(
      input.aiMessageIndices.filter(idx => Number.isInteger(idx)),
    ),
  ).sort((a, b) => a - b);
  const skip = input.skipFloors !== undefined && Number.isFinite(input.skipFloors)
    ? Math.max(0, Math.floor(input.skipFloors))
    : 0;
  const effectiveIndices = skip > 0
    ? sortedUnique.slice(0, Math.max(0, sortedUnique.length - skip))
    : sortedUnique;
  const validIndices = effectiveIndices.filter(idx => idx >= start && idx <= end);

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
