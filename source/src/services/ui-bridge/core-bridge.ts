/**
 * UI compatibility bridge for core/host/logging/DDL/identity helpers.
 *
 * Bridges legacy presentation-v2/v3 signatures to the rewritten `core/`,
 * `data/`, and `services/` modules. Only the DOM-facing helpers (build badge,
 * TT mobile surface marker, host toast) touch the host document/window.
 */

import type {
  AgentContextSettings,
  PlotSettings,
  PromptSegmentConfig,
  TagRule,
  VectorMemoryConfig,
} from '../../core/types/settings';
import type { SqlQueryResult } from '../../core/types/table';
import {
  BUILD_BADGE_ID,
  DEFAULT_AUTO_UPDATE_FREQUENCY,
  DEFAULT_AUTO_UPDATE_THRESHOLD,
  DEFAULT_AUTO_UPDATE_TOKEN_THRESHOLD,
  DEFAULT_TABLE_FILL_MIN_RESPONSE_LENGTH,
  HOST_SURFACE_CLASS,
  PANEL_RUNTIME_PROFILE_KEY,
  TABLE_ORDER_FIELD,
  TAURI_VERSION_GLOBAL,
  UI_STATE_DEV_OPTIONS_SECTION,
  UI_STATE_STORAGE_KEY,
  UI_STATE_WARN_LOG_ENABLED_KEY,
  readBuildStamp,
  readBuildVersion,
} from '../../core/constants';
import {
  createDefaultContentOptimizationPrompt,
  createDefaultFillPromptSegments,
} from '../../core/defaults/fill-prompt';
import {
  createDefaultPlotSettings,
  createDefaultVectorMemoryConfig,
} from '../../core/defaults/settings';
import {
  DEFAULT_TEMPLATE_PRESET,
  createDefaultTemplate,
} from '../../core/defaults/templates';
import {
  awaitTauriReady,
  getHostWindow,
  getSillyTavernContext,
  isTauriRuntime,
} from '../../core/host/bridge';
import { safeJsonParse } from '../../core/utils/json';
import {
  clearLogs,
  getClearHistory,
  getKnownTags,
  getLogCount,
  getLogCountsByLevel,
  getLogEntries,
  getRecentLogs,
  isDebugEnabled,
  logDebug,
  logError,
  logWarn,
  maskSensitiveText,
  setDebugEnabled,
  setWarnLogEnabled,
  setWarnLogEnabledByDebugCapture,
  subscribeLogs,
  subscribeLogClear,
  type LogEntry,
  type LogLevel,
  type LogSubscriber,
} from '../../core/utils/logger';
import { parseDdlColumns, toSqlIdentifier } from '../../core/utils/sql-utils';
import { countAiFloors, isAiFloor } from '../../core/utils/text';
import { assertSafeHttpEndpoint } from '../assistant/support-assistant';
import { normalizeBoundaryRules, stripMvuUpdateBlocks } from '../optimization/optimization-service';
import { isSummaryOrOutlineSheet } from '../table/row-normalizer';
import {
  allocateStableSheetKeys,
  canonicalizeDisplayName,
  type ExistingSheetIdentity,
  type SheetKeyAllocationResult,
  type StableSheetKeyAllocationOptions,
} from '../table/sheet-identity';
import { getSheetColumnProjection } from '../worldbook/formatter';

export type { LogEntry, LogLevel };
export type { SqlQueryResult };

// ── Constants & defaults ────────────────────────────────────────────────────

export const ACU_HOST_SURFACE_CLASS_ACU = HOST_SURFACE_CLASS;
export const ACU_V2_STORAGE_KEY = UI_STATE_STORAGE_KEY;
export const TABLE_ORDER_FIELD_ACU = TABLE_ORDER_FIELD;

export const DEFAULT_AUTO_UPDATE_THRESHOLD_ACU = DEFAULT_AUTO_UPDATE_THRESHOLD;
export const DEFAULT_AUTO_UPDATE_FREQUENCY_ACU = DEFAULT_AUTO_UPDATE_FREQUENCY;
export const DEFAULT_AUTO_UPDATE_TOKEN_THRESHOLD_ACU = DEFAULT_AUTO_UPDATE_TOKEN_THRESHOLD;
export const DEFAULT_TABLE_FILL_MIN_RESPONSE_LENGTH_ACU = DEFAULT_TABLE_FILL_MIN_RESPONSE_LENGTH;

export const DEFAULT_CHAR_CARD_PROMPT_ACU: PromptSegmentConfig[] = createDefaultFillPromptSegments();
export const DEFAULT_CHAR_CARD_PROMPT_SQL_ACU: PromptSegmentConfig[] = createDefaultFillPromptSegments();

export const DEFAULT_PLOT_SETTINGS_ACU: PlotSettings = createDefaultPlotSettings();
export const defaultVectorMemoryConfig_ACU: VectorMemoryConfig = createDefaultVectorMemoryConfig();

export function buildDefaultContentOptimizationPromptGroup_ACU(): any[] {
  return createDefaultContentOptimizationPrompt();
}

export const AGENT_CONTEXT_SETTINGS_LIMITS_ACU: Record<keyof AgentContextSettings, { min: number }> = {
  decisionRecentContextCharLimit: { min: 1 },
  decisionPreviousPlotCharLimit: { min: 1 },
  decisionWorldbookContentPreviewLimit: { min: 200 },
  decisionWorldbookCandidateLimit: { min: 1 },
  skillifyContentPreviewLimit: { min: 200 },
  skillifyMaxEntries: { min: 1 },
  plotWorldbookScanMessageLimit: { min: 1 },
  agentAiMaxRetries: { min: 1 },
  greenlightMinTkBudget: { min: 0 },
  greenlightMaxTkBudget: { min: 1 },
};

// ── Logging (delegates to core/utils/logger) ────────────────────────────────

export const logDebug_ACU = logDebug;
export const logError_ACU = logError;
export const logWarn_ACU = logWarn;
export const maskSensitiveText_ACU = maskSensitiveText;
export { clearLogs, getKnownTags, getLogCount };

export function getAllLogs(): LogEntry[] {
  return getLogEntries();
}

export function getClearHistory_ACU(): Array<{ at: string; caller: string }> {
  return getClearHistory();
}

export function getLogCountsByLevel_ACU(): Partial<Record<LogLevel, number>> {
  return getLogCountsByLevel();
}

export function getRecentLogs_ACU(limit: number): LogEntry[] {
  return getRecentLogs(limit);
}

export function isDebugLogEnabled(): boolean {
  return isDebugEnabled();
}

export function setDebugLogEnabled(enabled: boolean): void {
  setDebugEnabled(enabled);
}

export function setWarnLogEnabledByDevOption_ACU(enabled: boolean): void {
  setWarnLogEnabled(enabled);
}

export function setWarnLogEnabledByDebugCapture_ACU(enabled: boolean): void {
  setWarnLogEnabledByDebugCapture(enabled);
}

export function subscribe(callback: LogSubscriber): () => void {
  return subscribeLogs(callback);
}

export function subscribeToClear(callback: () => void): () => void {
  return subscribeLogClear(callback);
}

// Legacy log-buffer read the persisted dev-option warn flag at module load so
// early startup warns are captured before the Pinia store is first instantiated.
(function initializePersistedWarnLogEnabled(): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    const raw = window.localStorage.getItem(UI_STATE_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    const devOptions = parsed?.[UI_STATE_DEV_OPTIONS_SECTION];
    if (devOptions && typeof devOptions === 'object'
      && (devOptions as Record<string, unknown>)[UI_STATE_WARN_LOG_ENABLED_KEY] === true) {
      setWarnLogEnabled(true);
    }
  } catch {
    // Unreadable storage falls back to the default disabled state.
  }
})();

// ── Host detection, build info & panel runtime snapshot ─────────────────────

export type AcuHostKind = 'tauritavern' | 'luker' | 'sillytavern';

export function getAcuHostKind(): AcuHostKind {
  const hostWindow = getHostWindow() as unknown as {
    __TAURITAVERN__?: unknown;
    Luker?: { getContext?: unknown };
  };
  if (hostWindow.__TAURITAVERN__) return 'tauritavern';
  if (hostWindow.Luker?.getContext) return 'luker';
  return 'sillytavern';
}

export function isAcuTauriRuntime(): boolean {
  return isTauriRuntime();
}

export async function awaitAcuTauriReady_ACU(timeoutMs: number): Promise<boolean> {
  return awaitTauriReady(timeoutMs);
}

export function readAcuBuildVersion_ACU(): string {
  return readBuildVersion();
}

export function readAcuBuildStamp_ACU(): string {
  return readBuildStamp();
}

export function readCachedAcuTauriVersion_ACU(): string {
  try {
    const version = (globalThis as unknown as Record<string, unknown>)[TAURI_VERSION_GLOBAL];
    return typeof version === 'string' && version ? version : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

export function readPanelRuntimeSnapshot_ACU(): { profile: string; manager: string } {
  let profile = 'unavailable';
  try {
    const stored = (globalThis as any).localStorage?.getItem?.(PANEL_RUNTIME_PROFILE_KEY);
    if (typeof stored === 'string' && stored) profile = stored;
  } catch {
    profile = 'unreadable';
  }
  let manager = 'absent';
  try {
    const runtime = (globalThis as any).__TAURITAVERN_PANEL_RUNTIME__;
    if (runtime) {
      const count = runtime.parkedCount ?? runtime.activeCount ?? null;
      manager = count === null ? 'present' : `present (count=${String(count)})`;
    }
  } catch {
    manager = 'unreadable';
  }
  return { profile, manager };
}

export const topLevelWindow_ACU: Window = getHostWindow();

/**
 * Live host API facade. Every property read resolves through the current
 * `SillyTavern.getContext()` snapshot, matching the legacy live Proxy facade.
 */
export const SillyTavern_API_ACU: typeof SillyTavern = new Proxy({} as typeof SillyTavern, {
  get(_target, property) {
    const context = getSillyTavernContext();
    if (context === undefined || context === null) return undefined;
    try {
      return (context as unknown as Record<PropertyKey, unknown>)[property];
    } catch {
      return undefined;
    }
  },
  has(_target, property) {
    const context = getSillyTavernContext();
    if (context === undefined || context === null) return false;
    try {
      return property in context;
    } catch {
      return false;
    }
  },
});

// ── Build badge (DOM) ───────────────────────────────────────────────────────

export const BUILD_BADGE_ELEMENT_ID_ACU = BUILD_BADGE_ID;

export function readBuildStamp_ACU(): string {
  return readBuildStamp();
}

export function installGlobalBuildBadge_ACU(): boolean {
  try {
    const doc = (globalThis as any).document;
    if (!doc) return false;
    if (doc.getElementById(BUILD_BADGE_ELEMENT_ID_ACU)) return true;
    const badge = doc.createElement('div');
    badge.id = BUILD_BADGE_ELEMENT_ID_ACU;
    badge.textContent = `UnbirthDB·${readBuildStamp_ACU()}`;
    badge.style.cssText = 'position:fixed;bottom:calc(2px + env(safe-area-inset-bottom, 0px));right:calc(6px + env(safe-area-inset-right, 0px));z-index:2147483600;font-size:10px;line-height:1;opacity:0.55;pointer-events:none;color:#9a9a9a;mix-blend-mode:difference;user-select:none;font-family:monospace;display:none;';
    (doc.body || doc.documentElement).appendChild(badge);
    return true;
  } catch {
    return false;
  }
}

export function setGlobalBuildBadgeVisible_ACU(visible: boolean): void {
  try {
    const badge = (globalThis as any).document?.getElementById(BUILD_BADGE_ELEMENT_ID_ACU);
    if (badge) badge.style.display = visible ? '' : 'none';
  } catch {
    // Badge is diagnostic-only; failures must not affect UI open/close.
  }
}

// ── TauriTavern mobile surface marker (DOM) ─────────────────────────────────

export const TT_MOBILE_SURFACE_ATTR_ACU = 'data-tt-mobile-surface';

export const TT_MOBILE_SURFACE_ACU = {
  Backdrop: 'backdrop',
  FullscreenWindow: 'fullscreen-window',
  FreeWindow: 'free-window',
  ViewportHost: 'viewport-host',
  EdgeWindow: 'edge-window',
  None: 'none',
} as const;

export type TtMobileSurfaceKind_ACU =
  (typeof TT_MOBILE_SURFACE_ACU)[keyof typeof TT_MOBILE_SURFACE_ACU];

const VALID_TT_SURFACES_ACU: ReadonlySet<string> = new Set(Object.values(TT_MOBILE_SURFACE_ACU));

export function applyTtMobileSurface_ACU(
  element: Element | null | undefined,
  surface: TtMobileSurfaceKind_ACU,
): boolean {
  if (!element) return false;
  if (!VALID_TT_SURFACES_ACU.has(surface)) return false;
  element.setAttribute(TT_MOBILE_SURFACE_ATTR_ACU, surface);
  return true;
}

// ── UI surface registry & host toast ────────────────────────────────────────

export interface UiToastAction_ACU {
  label: string;
  onClick: () => void | Promise<void>;
}

export interface UiToastPayload_ACU {
  kind: 'info' | 'success' | 'warning' | 'error';
  text: string;
  action?: UiToastAction_ACU;
}

export interface UiSurfaceHandlers_ACU {
  openSettings: () => Promise<boolean>;
  openVisualizer: () => Promise<boolean>;
  refreshVisualizer: () => Promise<void>;
  isVisualizerActive?: () => boolean;
  showToast?: (payload: UiToastPayload_ACU) => void;
}

let registeredUiSurface_ACU: UiSurfaceHandlers_ACU | null = null;
let hostToastRenderer_ACU: ((payload: UiToastPayload_ACU) => void) | null = null;

export function registerHostToastRenderer_ACU(renderer: (payload: UiToastPayload_ACU) => void): void {
  hostToastRenderer_ACU = renderer;
}

export function registerUiSurface_ACU(handlers: UiSurfaceHandlers_ACU): void {
  registeredUiSurface_ACU = handlers;
}

export function getUiSurface_ACU(): UiSurfaceHandlers_ACU | null {
  return registeredUiSurface_ACU;
}

export function showHostToast_ACU(payload: UiToastPayload_ACU): boolean {
  try {
    if (hostToastRenderer_ACU) {
      hostToastRenderer_ACU(payload);
      return true;
    }
  } catch {
    // Fall through to the host toastr channel.
  }
  try {
    const toastr = (getHostWindow() as any)?.toastr;
    if (toastr && typeof toastr[payload.kind] === 'function') {
      toastr[payload.kind](payload.text, undefined, payload.action
        ? { onclick: () => { void payload.action!.onClick(); } }
        : undefined);
      return true;
    }
  } catch {
    // Toast channel is best-effort; never break callers.
  }
  return false;
}

export function showUiSurfaceToast_ACU(payload: UiToastPayload_ACU): void {
  try {
    const handler = registeredUiSurface_ACU?.showToast;
    if (handler) {
      handler(payload);
      return;
    }
  } catch {
    // Fall back to the host toast channel.
  }
  showHostToast_ACU(payload);
}

// ── Chat floor / naming / integer helpers ───────────────────────────────────

export function isAiFloor_ACU(message: unknown): boolean {
  return isAiFloor(message);
}

export function countAiFloors_ACU(chat: unknown): number {
  return countAiFloors(Array.isArray(chat) ? chat : null);
}

export function cleanChatName_ACU(fileName: string): string {
  if (!fileName || typeof fileName !== 'string') return 'unknown_chat_source';
  let cleanedName = fileName;
  if (fileName.includes('/') || fileName.includes('\\')) {
    const parts = fileName.split(/[\\/]/);
    cleanedName = parts[parts.length - 1];
  }
  return cleanedName.replace(/\.jsonl$/, '').replace(/\.json$/, '');
}

export function normalizeNonNegativeInteger_ACU(value: unknown, fallbackValue: number = 0): number {
  const num = Number(value);
  if (Number.isFinite(num) && num >= 0) return Math.floor(num);
  const fallback = Number(fallbackValue);
  return Number.isFinite(fallback) && fallback >= 0 ? Math.floor(fallback) : 0;
}

export function normalizePositiveInteger_ACU(value: unknown, fallbackValue: number = 1): number {
  const num = Math.floor(Number(value));
  if (Number.isFinite(num) && num > 0) return num;
  const fallback = Math.floor(Number(fallbackValue));
  return Number.isFinite(fallback) && fallback > 0 ? fallback : 1;
}

export function isSummaryOrOutlineTable_ACU(tableName: string): boolean {
  if (!tableName || typeof tableName !== 'string') return false;
  return isSummaryOrOutlineSheet(tableName);
}

export function isEntryBlocked_ACU(entry: any): boolean {
  if (!entry) return false;
  const name = String(entry.comment || entry.name || '');
  const blockedChineseKeywords = ['规则', '思维链', '变量', '状态', '检定', '判断', '叙事', '文风', '格式'];
  if (blockedChineseKeywords.some(keyword => name.includes(keyword))) return true;
  return /(?<![A-Za-z])(?:cot|mvu|status|rules?|initvar)(?![A-Za-z])/i.test(name);
}

// ── JSON / rules / text / endpoint helpers ──────────────────────────────────

export function safeJsonParse_ACU(str: string, fallback: any = null): any {
  return safeJsonParse(str, fallback);
}

export function assertSafeHttpEndpoint_ACU(endpoint: string): void {
  assertSafeHttpEndpoint(endpoint);
}

function normalizeLegacyRuleTags(legacyTags: string): string {
  if (typeof legacyTags !== 'string') return '';
  return legacyTags
    .split(/[,，\s]+/)
    .map(tag => tag.trim().replace(/[<>]/g, ''))
    .filter(Boolean)
    .join(',');
}

export function normalizeExcludeRules_ACU(excludeRulesInput: unknown, legacyExcludeTags = ''): TagRule[] {
  const rules = Array.isArray(excludeRulesInput) ? excludeRulesInput : undefined;
  return normalizeBoundaryRules(rules, normalizeLegacyRuleTags(legacyExcludeTags));
}

export function normalizeExtractRules_ACU(extractRulesInput: unknown, legacyExtractTags = ''): TagRule[] {
  return normalizeExcludeRules_ACU(extractRulesInput, legacyExtractTags);
}

export function stripMvuUpdateBlocks_ACU(text: string): string {
  return stripMvuUpdateBlocks(text);
}

export function formatPostCommitWarnings_ACU(
  warnings?: readonly (string | { code?: string; message?: string })[] | null,
): string {
  const messages = (warnings || [])
    .map(warning => (typeof warning === 'string' ? warning : String(warning?.message ?? '')))
    .filter(Boolean);
  return [...new Set(messages)].join('\n');
}

// ── Sheet identity & ordering ───────────────────────────────────────────────

export type ExistingSheetIdentity_ACU = ExistingSheetIdentity;
export type StableSheetKeyAllocationOptions_ACU = StableSheetKeyAllocationOptions;
export type StableSheetKeyAllocation_ACU = SheetKeyAllocationResult;

export function allocateStableSheetKeys_ACU(
  displayNames: readonly unknown[],
  options: StableSheetKeyAllocationOptions_ACU = {},
): SheetKeyAllocationResult {
  return allocateStableSheetKeys(displayNames, options);
}

export function canonicalizeDisplayName_ACU(value: unknown): string {
  return canonicalizeDisplayName(value);
}

export function applySheetOrderNumbers_ACU(dataObj: Record<string, any>, orderedKeys: string[]): boolean {
  if (!dataObj || typeof dataObj !== 'object') return false;
  const keys = Array.isArray(orderedKeys) ? orderedKeys : [];
  let changed = false;
  keys.forEach((key, index) => {
    const sheet = dataObj[key];
    if (!sheet || typeof sheet !== 'object') return;
    if (sheet[TABLE_ORDER_FIELD_ACU] !== index) {
      sheet[TABLE_ORDER_FIELD_ACU] = index;
      changed = true;
    }
  });
  return changed;
}

export function ensureSheetOrderNumbers_ACU(
  dataObj: Record<string, any>,
  { baseOrderKeys = null as string[] | null, forceRebuild = false } = {},
): boolean {
  if (!dataObj || typeof dataObj !== 'object') return false;
  const sheetKeys = Array.isArray(baseOrderKeys) && baseOrderKeys.length
    ? baseOrderKeys.filter(key => key && key.startsWith('sheet_') && dataObj[key])
    : Object.keys(dataObj).filter(key => key.startsWith('sheet_'));
  if (sheetKeys.length === 0) return false;

  const seen = new Set<number>();
  let needRebuild = !!forceRebuild;
  for (const key of sheetKeys) {
    const value = dataObj?.[key]?.[TABLE_ORDER_FIELD_ACU];
    if (!Number.isFinite(value)) { needRebuild = true; break; }
    const intValue = Math.trunc(value);
    if (seen.has(intValue)) { needRebuild = true; break; }
    seen.add(intValue);
  }
  if (!needRebuild) return false;
  return applySheetOrderNumbers_ACU(dataObj, sheetKeys);
}

// ── Template JSON parsing & canonical row normalization ─────────────────────

export function parseTableTemplateJson_ACU(
  { stripSeedRows = false }: { stripSeedRows?: boolean; templateId?: string; chatId?: string } = {},
): Record<string, any> | null {
  const template = createDefaultTemplate(DEFAULT_TEMPLATE_PRESET) as Record<string, any>;
  if (stripSeedRows) {
    Object.keys(template).forEach(key => {
      if (!key.startsWith('sheet_')) return;
      const sheet = template[key];
      if (!sheet || !Array.isArray(sheet.content) || sheet.content.length === 0) return;
      sheet.content = [sheet.content[0]];
    });
  }
  return template;
}

export interface CanonicalRowIssue_ACU {
  sheetKey: string;
  rowIndex: number;
  reason: 'empty_row_id' | 'invalid_row' | 'duplicate_row_id';
}

export interface CanonicalRowNormalizationResult_ACU {
  changedSheetKeys: string[];
  removedRows: CanonicalRowIssue_ACU[];
  errors: CanonicalRowIssue_ACU[];
}

function isEmptyCanonicalRowId_ACU(value: unknown): boolean {
  return value === null || value === undefined || (typeof value === 'string' && value.trim() === '');
}

function normalizeCanonicalRows_ACU(
  rows: unknown[],
  sheetKey: string,
  startIndex: number,
  result: CanonicalRowNormalizationResult_ACU,
): boolean {
  const usedRowIds = new Set<string>();
  let nextIndex = startIndex;
  let changed = false;
  for (let rowIndex = startIndex; rowIndex < rows.length; rowIndex += 1) {
    if (!(rowIndex in rows)) continue;
    const row = rows[rowIndex];
    if (!Array.isArray(row)) {
      result.errors.push({ sheetKey, rowIndex, reason: 'invalid_row' });
      changed = true;
      continue;
    }
    if (isEmptyCanonicalRowId_ACU(row[0])) {
      result.removedRows.push({ sheetKey, rowIndex, reason: 'empty_row_id' });
      changed = true;
      continue;
    }
    const rowId = String(row[0]).trim();
    if (usedRowIds.has(rowId)) {
      result.errors.push({ sheetKey, rowIndex, reason: 'duplicate_row_id' });
    } else {
      usedRowIds.add(rowId);
    }
    if (row[0] !== rowId) {
      row[0] = rowId;
      changed = true;
    }
    if (nextIndex !== rowIndex) rows[nextIndex] = row;
    nextIndex += 1;
  }
  if (nextIndex !== rows.length) rows.length = nextIndex;
  return changed;
}

/**
 * In-place canonical row cleanup used by template-save preflight. Kept separate
 * from `services/table/row-normalizer` because the caller relies on mutating the
 * original sheet objects and on the legacy `{ changedSheetKeys, removedRows, errors }`
 * shape (row cells other than `row_id` must stay byte-identical).
 */
export function normalizeCanonicalTableRows_ACU(
  data: Record<string, any> | null | undefined,
): CanonicalRowNormalizationResult_ACU {
  const result: CanonicalRowNormalizationResult_ACU = { changedSheetKeys: [], removedRows: [], errors: [] };
  if (!data || typeof data !== 'object') return result;
  Object.entries(data).forEach(([sheetKey, sheet]) => {
    if (!sheetKey.startsWith('sheet_') || !sheet || typeof sheet !== 'object') return;
    const content = (sheet as any).content;
    if (!Array.isArray(content) || content.length === 0 || !Array.isArray(content[0])) return;
    let changed = false;
    if (content[0][0] === null) {
      content[0][0] = 'row_id';
      changed = true;
    }
    if (normalizeCanonicalRows_ACU(content, sheetKey, 1, result)) changed = true;
    if (Array.isArray((sheet as any).seedRows)) {
      const seedRows = (sheet as any).seedRows.slice();
      if (normalizeCanonicalRows_ACU(seedRows, sheetKey, 0, result)) changed = true;
      (sheet as any).seedRows = seedRows;
    }
    if (changed) result.changedSheetKeys.push(sheetKey);
  });
  return result;
}

// ── DDL parsing / validation / editing ──────────────────────────────────────

export interface SheetColumnProjectionItem_ACU {
  sourceIndex: number;
  physicalName: string;
  header: string;
  hidden: boolean;
}

export function parseDDLColumnNames(ddl: string): string[] {
  if (!ddl) return [];
  return parseDdlColumns(String(ddl)).columns.map(column => column.name);
}

export function getSheetColumnProjection_ACU(sheet: any): {
  columns: SheetColumnProjectionItem_ACU[];
  visibleColumns: SheetColumnProjectionItem_ACU[];
  hiddenPhysicalColumns: string[];
} {
  const projection = getSheetColumnProjection(sheet);
  const rawHidden = sheet?.sourceData?.hiddenPhysicalColumns;
  const hiddenPhysicalColumns = Array.isArray(rawHidden)
    ? rawHidden.map((value: unknown) => String(value ?? '').trim()).filter(Boolean)
    : [];
  return {
    columns: projection.columns.map(column => ({
      sourceIndex: column.sourceIndex,
      physicalName: column.physicalName,
      header: column.header,
      hidden: column.hidden,
    })),
    visibleColumns: projection.visibleColumns.map(column => ({
      sourceIndex: column.sourceIndex,
      physicalName: column.physicalName,
      header: column.header,
      hidden: column.hidden,
    })),
    hiddenPhysicalColumns,
  };
}

function isAsciiOnly_ACU(value: string): boolean {
  return /^[\x00-\x7F]+$/.test(String(value || ''));
}

export function validateDDLTextAgainstHeaders_ACU(
  ddlText: string,
  tableHeaders: readonly unknown[],
): { valid: boolean; message: string } {
  const rawHeaders = Array.isArray(tableHeaders) ? tableHeaders : [];
  const trimmed = String(ddlText || '').trim();
  if (!trimmed) return { valid: false, message: '⚠ DDL 为空' };
  if (!/CREATE\s+TABLE/i.test(trimmed)) {
    return { valid: false, message: '✗ 不是有效的 CREATE TABLE 语句' };
  }
  const columnInfos = parseDdlColumns(trimmed).columns || [];
  const firstColumn = columnInfos[0];
  if (!firstColumn
    || firstColumn.name.toLowerCase() !== 'row_id'
    || String(firstColumn.declaredType || '').toUpperCase() !== 'INTEGER'
    || !firstColumn.isPrimaryKey) {
    return { valid: false, message: '✗ 缺少 row_id INTEGER PRIMARY KEY 列（必须作为第一列）' };
  }
  if (rawHeaders.length === 0) {
    return { valid: false, message: '✗ 表头为空，无法校验 DDL' };
  }
  const firstRawHeader = rawHeaders[0];
  const isNullRowIdPlaceholder = firstRawHeader === null || firstRawHeader === undefined;
  const normalizedHeaders = rawHeaders.map(item => String(item ?? '').normalize('NFKC').trim());
  const firstHeader = normalizedHeaders[0];
  if (!(firstHeader === 'row_id' || firstHeader === '行号' || isNullRowIdPlaceholder)) {
    return { valid: false, message: '✗ 表头第一列必须为 row_id（或 行号 / 不可编辑的 row_id 占位）' };
  }
  const comparableHeaders = normalizedHeaders.slice(1);
  const seenCanonical = new Set<string>();
  const headerIssues: string[] = [];
  normalizedHeaders.forEach((header, index) => {
    if (index === 0) {
      if (header) seenCanonical.add(header.toLocaleLowerCase('en-US').replace(/\s+/g, ' '));
      return;
    }
    if (!header) {
      headerIssues.push(`第 ${index + 1} 列表头为空`);
      return;
    }
    const canonical = header.toLocaleLowerCase('en-US').replace(/\s+/g, ' ');
    if (seenCanonical.has(canonical)) headerIssues.push(`第 ${index + 1} 列表头「${header}」重复`);
    seenCanonical.add(canonical);
  });
  if (headerIssues.length > 0) {
    return { valid: false, message: `⚠ DDL 表头不合法：${headerIssues.join('；')}` };
  }

  const comparableColumns = columnInfos.filter(column => column.name.toLowerCase() !== 'row_id');
  const issues: string[] = [];
  if (comparableColumns.length !== comparableHeaders.length) {
    issues.push(`列数不匹配：DDL 有 ${comparableColumns.length} 列，表头有 ${comparableHeaders.length} 列`);
  }
  const compareLength = Math.min(comparableColumns.length, comparableHeaders.length);
  for (let index = 0; index < compareLength; index += 1) {
    const ddlColumn = comparableColumns[index];
    const header = comparableHeaders[index];
    const sqlName = ddlColumn.name;
    const comment = ddlColumn.comment || null;
    const matches = header === sqlName || (!!comment && header === comment);
    if (!matches) {
      issues.push(comment
        ? `第 ${index + 1} 列不匹配：DDL 列名为「${sqlName}」，注释为「${comment}」，表头为「${header}」`
        : `第 ${index + 1} 列不匹配：DDL 列名为「${sqlName}」，表头为「${header}」`);
      continue;
    }
    if (!isAsciiOnly_ACU(header) && !isAsciiOnly_ACU(sqlName)) {
      issues.push(
        `第 ${index + 1} 列不匹配：表头为「${header}」时，DDL 物理列名必须使用英文/ASCII，当前 DDL 列名为「${sqlName}」，注释为「${comment}」`,
      );
    }
  }
  if (issues.length > 0) {
    return { valid: false, message: `⚠ DDL 列名与表头不完全匹配：${issues.join('；')}` };
  }
  return { valid: true, message: '✓ DDL 格式正确，列名与表头匹配' };
}

function canonicalSqlIdentifier(value: string): string {
  const raw = String(value || '').trim();
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) return raw.slice(1, -1).replace(/""/g, '"').toLowerCase();
  if (raw.startsWith('`') && raw.endsWith('`') && raw.length >= 2) return raw.slice(1, -1).replace(/``/g, '`').toLowerCase();
  if (raw.startsWith('[') && raw.endsWith(']') && raw.length >= 2) return raw.slice(1, -1).replace(/\]\]/g, ']').toLowerCase();
  return raw.toLowerCase();
}

function skipSqlTrivia(sql: string, start: number): number {
  let index = start;
  while (index < sql.length) {
    if (/\s/.test(sql[index])) { index += 1; continue; }
    if (sql[index] === '-' && sql[index + 1] === '-') {
      index += 2;
      while (index < sql.length && sql[index] !== '\n' && sql[index] !== '\r') index += 1;
      continue;
    }
    if (sql[index] === '/' && sql[index + 1] === '*') {
      const end = sql.indexOf('*/', index + 2);
      if (end < 0) return sql.length;
      index = end + 2;
      continue;
    }
    break;
  }
  return index;
}

interface DdlBounds_ACU {
  openingIndex: number;
  closingIndex: number;
}

function findCreateTableBounds(sql: string): DdlBounds_ACU | null {
  let index = skipSqlTrivia(sql, 0);
  if (!/^CREATE\b/i.test(sql.slice(index))) return null;
  index = skipSqlTrivia(sql, index + 6);
  const tempMatch = /^(?:TEMP|TEMPORARY)\b/i.exec(sql.slice(index));
  if (tempMatch) index = skipSqlTrivia(sql, index + tempMatch[0].length);
  if (!/^TABLE\b/i.test(sql.slice(index))) return null;
  index = skipSqlTrivia(sql, index + 5);
  const ifNotExists = /^IF\s+NOT\s+EXISTS\b/i.exec(sql.slice(index));
  if (ifNotExists) index = skipSqlTrivia(sql, index + ifNotExists[0].length);

  const opener = sql[index];
  if (opener === '"' || opener === '`' || opener === '[') {
    const close = opener === '[' ? ']' : opener;
    index += 1;
    while (index < sql.length) {
      if (sql[index] === close) {
        if (opener !== '[' && sql[index + 1] === close) { index += 2; continue; }
        index += 1;
        break;
      }
      index += 1;
    }
  } else {
    while (index < sql.length && !/[\s,(]/.test(sql[index])) index += 1;
  }
  index = skipSqlTrivia(sql, index);
  if (sql[index] !== '(') return null;

  const openingIndex = index;
  let depth = 0;
  let quote: string | null = null;
  for (; index < sql.length; index += 1) {
    const char = sql[index];
    if (quote) {
      if (quote === ']' ? char === ']' : char === quote) {
        if (quote !== ']' && sql[index + 1] === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (char === '-' && sql[index + 1] === '-') {
      index = skipSqlTrivia(sql, index) - 1;
      continue;
    }
    if (char === '/' && sql[index + 1] === '*') {
      index = skipSqlTrivia(sql, index) - 1;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') { quote = char; continue; }
    if (char === '[') { quote = ']'; continue; }
    if (char === '(') depth += 1;
    else if (char === ')' && --depth === 0) return { openingIndex, closingIndex: index };
  }
  return null;
}

function splitTopLevelDefinitions(body: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: string | null = null;
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (quote) {
      if (quote === ']' ? char === ']' : char === quote) {
        if (quote !== ']' && body[index + 1] === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (char === '-' && body[index + 1] === '-') {
      const lineEnd = body.indexOf('\n', index + 2);
      index = lineEnd < 0 ? body.length : lineEnd;
      continue;
    }
    if (char === '/' && body[index + 1] === '*') {
      const blockEnd = body.indexOf('*/', index + 2);
      index = blockEnd < 0 ? body.length : blockEnd + 1;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') { quote = char; continue; }
    if (char === '[') { quote = ']'; continue; }
    if (char === '(') depth += 1;
    else if (char === ')') depth = Math.max(0, depth - 1);
    else if (char === ',' && depth === 0) {
      parts.push(body.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(body.slice(start));
  return parts;
}

function findLineCommentStart(line: string): number {
  let quote: string | null = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote) {
      if (quote === ']' ? char === ']' : char === quote) {
        if (quote !== ']' && line[index + 1] === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"' || char === '`') { quote = char; continue; }
    if (char === '[') { quote = ']'; continue; }
    if (char === '-' && line[index + 1] === '-') return index;
  }
  return -1;
}

function stripSqlLineComment(line: string): string {
  const commentStart = findLineCommentStart(line);
  return commentStart >= 0 ? line.slice(0, commentStart) : line;
}

function hasTableLevelConstraint(body: string): boolean {
  return splitTopLevelDefinitions(body).some(definition =>
    /^(?:PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK|CONSTRAINT)\b/i.test(stripSqlLineComment(definition).trim()));
}

export function removeDDLColumnAtIndex_ACU(ddl: string, sourceIndex: number): string {
  const value = String(ddl || '');
  const targetIndex = Math.trunc(Number(sourceIndex));
  const bounds = findCreateTableBounds(value);
  if (!bounds) throw new Error('无法解析 CREATE TABLE 语句，不能安全删除列。');
  const columns = parseDdlColumns(value).columns;
  if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= columns.length) {
    throw new Error('目标列不在可解析的 DDL 列定义中。');
  }
  const target = columns[targetIndex];
  if (!target || target.name.toLowerCase() === 'row_id') throw new Error('row_id 不允许删除。');

  const body = value.slice(bounds.openingIndex + 1, bounds.closingIndex);
  if (hasTableLevelConstraint(body)) throw new Error('DDL 含表级约束，不能安全自动删除列。');
  const lines = body.split('\n');
  const columnLines = lines
    .map((line, index) => {
      const name = stripSqlLineComment(line).trim().match(/^([^\s,()]+)/)?.[1];
      return name ? { index, name } : null;
    })
    .filter((item): item is { index: number; name: string } => item !== null);
  if (columnLines.length !== columns.length) {
    throw new Error('DDL 含多行列定义或表级约束，不能安全自动删除列。');
  }
  const targetName = canonicalSqlIdentifier(target.name);
  const targetLinePosition = columnLines.findIndex(item => canonicalSqlIdentifier(item.name) === targetName);
  if (targetLinePosition < 0) throw new Error(`无法定位 DDL 列定义「${target.name}」。`);
  const targetLine = lines[columnLines[targetLinePosition].index];
  if (/\b(?:PRIMARY\s+KEY|UNIQUE|REFERENCES|CHECK|CONSTRAINT)\b/i.test(stripSqlLineComment(targetLine))) {
    throw new Error(`列「${target.name}」带有约束，不能安全自动删除。`);
  }

  if (targetLinePosition === columnLines.length - 1 && targetLinePosition > 0) {
    const previousLineIndex = columnLines[targetLinePosition - 1].index;
    lines[previousLineIndex] = lines[previousLineIndex].replace(/,(\s*(?:--.*)?)$/, '$1');
  }
  lines.splice(columnLines[targetLinePosition].index, 1);
  const next = `${value.slice(0, bounds.openingIndex + 1)}${lines.join('\n')}${value.slice(bounds.closingIndex)}`;
  const validation = validateDDLTextAgainstHeaders_ACU(next, columns
    .filter((_, index) => index !== targetIndex)
    .map(column => column.name.toLowerCase() === 'row_id' ? 'row_id' : (column.comment || column.name)));
  if (!validation.valid) throw new Error(`删除列后的 DDL 非法：${validation.message}`);
  return next;
}

export function appendDDLColumn_ACU(ddl: string, header: string): string {
  const value = String(ddl || '');
  const displayName = String(header ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (!displayName) throw new Error('列名不能为空。');
  const bounds = findCreateTableBounds(value);
  if (!bounds) throw new Error('无法解析 CREATE TABLE 语句，不能安全追加列。');
  const columns = parseDdlColumns(value).columns;
  const body = value.slice(bounds.openingIndex + 1, bounds.closingIndex);
  if (hasTableLevelConstraint(body)) throw new Error('DDL 含表级约束，不能安全自动追加列。');
  const lines = body.split('\n');
  const columnLineIndices = lines
    .map((line, index) => (/^([^\s,()]+)/.test(stripSqlLineComment(line).trim()) ? index : -1))
    .filter(index => index >= 0);
  if (!columnLineIndices.length || columnLineIndices.length !== columns.length) {
    throw new Error('DDL 含多行列定义，不能安全自动追加列。');
  }

  const usedNames = new Set(columns.map(column => canonicalSqlIdentifier(column.name)));
  const baseName = toSqlIdentifier(displayName) || 'col';
  let sqlName = baseName;
  for (let suffix = 2; usedNames.has(sqlName.toLowerCase()); suffix += 1) sqlName = `${baseName}_${suffix}`;

  const lastLineIndex = columnLineIndices[columnLineIndices.length - 1];
  const lastLine = lines[lastLineIndex];
  const lastCode = stripSqlLineComment(lastLine).replace(/\s+$/, '');
  if (!lastLine.startsWith(lastCode)) throw new Error('DDL 最后一列含块注释，不能安全自动追加列。');
  if (!lastCode.endsWith(',')) {
    lines[lastLineIndex] = `${lastCode},${lastLine.slice(lastCode.length)}`;
  }
  const indent = lastLine.match(/^\s*/)?.[0] ?? '  ';
  lines.splice(lastLineIndex + 1, 0, `${indent}${sqlName} TEXT -- ${displayName}`);
  const next = `${value.slice(0, bounds.openingIndex + 1)}${lines.join('\n')}${value.slice(bounds.closingIndex)}`;
  const validation = validateDDLTextAgainstHeaders_ACU(next, [
    ...columns.map(column => column.name.toLowerCase() === 'row_id' ? 'row_id' : (column.comment || column.name)),
    displayName,
  ]);
  if (!validation.valid) throw new Error(`追加列后的 DDL 非法：${validation.message}`);
  return next;
}

export function updateDDLColumnComment(ddl: string, columnName: string, newComment: string): string {
  if (!ddl || !columnName || !newComment) return ddl;
  const bounds = findCreateTableBounds(ddl);
  if (!bounds) {
    logWarn('[Schema] updateDDLColumnComment: 无法解析 CREATE TABLE，DDL 未修改');
    return ddl;
  }
  const body = ddl.slice(bounds.openingIndex + 1, bounds.closingIndex);
  const lines = body.split('\n');
  const targetName = canonicalSqlIdentifier(columnName);
  let targetLineIndex = -1;
  let targetCommentStart = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const commentStart = findLineCommentStart(line);
    const code = commentStart >= 0 ? line.slice(0, commentStart) : line;
    const chunks = splitTopLevelDefinitions(code);
    let owner: string | null = null;
    for (let chunkIndex = chunks.length - 1; chunkIndex >= 0; chunkIndex -= 1) {
      const trimmed = chunks[chunkIndex].trim();
      if (!trimmed) continue;
      owner = trimmed.match(/^([^\s,()]+)/)?.[1] ?? null;
      break;
    }
    if (owner && canonicalSqlIdentifier(owner) === targetName) {
      targetLineIndex = index;
      targetCommentStart = commentStart;
      break;
    }
  }
  if (targetLineIndex < 0) {
    logWarn(`[Schema] updateDDLColumnComment: 未找到注释归属于列 "${columnName}" 的行，DDL 未修改`);
    return ddl;
  }

  const line = lines[targetLineIndex];
  let replacement: string;
  if (targetCommentStart >= 0) {
    const trailingComma = /,\s*$/.test(line.slice(targetCommentStart)) ? ',' : '';
    replacement = `${line.slice(0, targetCommentStart)}-- ${newComment}${trailingComma}`;
  } else {
    const trailingCommaMatch = line.match(/^([\s\S]*?)(,\s*)$/);
    replacement = trailingCommaMatch
      ? `${trailingCommaMatch[1]}, -- ${newComment}`
      : `${line.trimEnd()} -- ${newComment}`;
    if (targetLineIndex === lines.length - 1) replacement += '\n';
  }
  lines[targetLineIndex] = replacement;
  return `${ddl.slice(0, bounds.openingIndex + 1)}${lines.join('\n')}${ddl.slice(bounds.closingIndex)}`;
}
