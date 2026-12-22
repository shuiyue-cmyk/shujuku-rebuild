/**
 * Pure worldbook injection planning: placement policy, scope-prefixed comments,
 * order block metadata, built-in artifact entries and custom export entries.
 *
 * Produces desired entries only; all host I/O and reconciliation live in
 * `pipeline.ts`. No imports from sibling services.
 */

import {
  EXTERNAL_TABLE_EXPORT_MARKER,
  EXTERNAL_TABLE_EXPORT_MARKER_VERSION,
  IMPORT_BATCH_PREFIX,
  OUTLINE_TABLE_NAME,
  SUMMARY_TABLE_NAME,
  WORLDBOOK_CUSTOM_EXPORT_PREFIX,
  WORLDBOOK_IMPORTANT_PERSONS_INDEX_COMMENT,
  WORLDBOOK_IMPORTANT_PERSON_PREFIX,
  WORLDBOOK_MEMORY_END_COMMENT,
  WORLDBOOK_MEMORY_START_COMMENT,
  WORLDBOOK_OUTLINE_TABLE_COMMENT,
  WORLDBOOK_PERSONS_HEADER_COMMENT,
  WORLDBOOK_READABLE_TABLE_COMMENT,
  WORLDBOOK_SUMMARY_ENTRY_PREFIX,
  WORLDBOOK_WRAPPER_END_COMMENT,
  WORLDBOOK_WRAPPER_START_COMMENT,
  getIsolationCommentPrefix,
  normalizeIsolationCode,
} from '../../core/constants';
import type {
  WorldbookEntryType,
  WorldbookPosition,
} from '../../core/types/host';
import type {
  GlobalInjectionConfig,
  PlacementConfig,
  SheetExportConfig,
  TableDatabase,
} from '../../core/types/table';
import {
  DATABASE_EMPTY_SENTINEL,
  IMPORTANT_PERSONS_TABLE_NAME,
  MEMORY_END_CONTENT,
  SUMMARY_INDEX_ENTRY_NAME,
  WRAPPER_END_CONTENT,
  WRAPPER_START_CONTENT,
  buildPersonRowPlans,
  buildSummaryRowPlans,
  formatCustomExports,
  formatDatabaseReadable,
  formatMemoryStartContent,
  formatOutlineContent,
  formatPersonsHeaderContent,
  formatPersonsIndexContent,
  formatSummaryHeaderContent,
  hasAnyNonEmptyVisibleCell,
  hasNonEmptyVisibleCell,
  splitKeywordsByComma,
  type CustomExportArtifact,
  type CustomExportRole,
} from './formatter';

// ─── Placement policy ───────────────────────────────────────────────────────

export const DEFAULT_ENTRY_PLACEMENT: PlacementConfig = Object.freeze({
  position: 'at_depth_as_system',
  depth: 2,
  order: 10000,
});

export const DEFAULT_EXTRA_INDEX_PLACEMENT: PlacementConfig = Object.freeze({
  position: 'at_depth_as_system',
  depth: 2,
  order: 10010,
});

const DEFAULT_FIXED_ENTRY_PLACEMENT: PlacementConfig = Object.freeze({
  position: 'at_depth_as_system',
  depth: 2,
  order: 99990,
});

const DEFAULT_FIXED_INDEX_PLACEMENT: PlacementConfig = Object.freeze({
  position: 'at_depth_as_system',
  depth: 2,
  order: 99991,
});

export const DEFAULT_GLOBAL_INJECTION_CONFIG: GlobalInjectionConfig = Object.freeze({
  readableEntryPlacement: Object.freeze({
    position: 'before_character_definition',
    depth: 2,
    order: 99981,
  }),
  wrapperPlacement: Object.freeze({
    position: 'before_character_definition',
    depth: 2,
    order: 99980,
  }),
});

const POSITION_ALIASES: Record<string, WorldbookPosition> = {
  '0': 'before_character_definition',
  '1': 'after_character_definition',
  '2': 'before_author_note',
  '3': 'after_author_note',
  '5': 'before_example_messages',
  '6': 'after_example_messages',
  system: 'at_depth_as_system',
  at_depth: 'at_depth_as_system',
  at_depth_as_system: 'at_depth_as_system',
  before_char: 'before_character_definition',
  before_character: 'before_character_definition',
  before_character_definition: 'before_character_definition',
  after_char: 'after_character_definition',
  after_character: 'after_character_definition',
  after_character_definition: 'after_character_definition',
  before_author_note: 'before_author_note',
  after_author_note: 'after_author_note',
  before_example_messages: 'before_example_messages',
  after_example_messages: 'after_example_messages',
  at_depth_as_user: 'at_depth_as_user',
  at_depth_as_assistant: 'at_depth_as_assistant',
};

export function normalizeLorebookPosition(
  position: unknown,
  fallback: string = 'at_depth_as_system',
): WorldbookPosition {
  const raw = String(position ?? '').trim().toLowerCase();
  if (POSITION_ALIASES[raw]) return POSITION_ALIASES[raw];
  return POSITION_ALIASES[String(fallback ?? '').trim().toLowerCase()] ?? 'at_depth_as_system';
}

function parseIntOr(value: unknown, fallback: number): number {
  const parsed = parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function normalizePlacementConfig(
  rawPlacement: Partial<PlacementConfig> | null | undefined,
  fallbackPlacement: PlacementConfig | null = null,
): PlacementConfig {
  const fallback = fallbackPlacement || DEFAULT_ENTRY_PLACEMENT;
  const source = rawPlacement && typeof rawPlacement === 'object' ? rawPlacement : {};
  return {
    position: normalizeLorebookPosition(source.position, fallback.position),
    depth: parseIntOr(source.depth, fallback.depth),
    order: parseIntOr(source.order, fallback.order),
  };
}

export function getFixedPlacementDefaultsForTable(tableName: string): {
  entry: PlacementConfig;
  index: PlacementConfig;
} {
  const name = String(tableName ?? '').trim();
  if (name === SUMMARY_TABLE_NAME) {
    return {
      entry: { position: 'at_depth_as_system', depth: 9999, order: 99987 },
      index: { position: 'at_depth_as_system', depth: 9999, order: 99988 },
    };
  }
  if (name === OUTLINE_TABLE_NAME) {
    return {
      entry: { position: 'at_depth_as_system', depth: 9998, order: 99985 },
      index: { position: 'at_depth_as_system', depth: 9998, order: 99986 },
    };
  }
  if (name === IMPORTANT_PERSONS_TABLE_NAME) {
    return {
      entry: { position: 'at_depth_as_system', depth: 10000, order: 99983 },
      index: { position: 'at_depth_as_system', depth: 10000, order: 99984 },
    };
  }
  if (name === '全局数据表' || name === '全局表') {
    return {
      entry: { position: 'before_character_definition', depth: 2, order: 99981 },
      index: { position: 'before_character_definition', depth: 2, order: 99982 },
    };
  }
  return {
    entry: { ...DEFAULT_FIXED_ENTRY_PLACEMENT },
    index: { ...DEFAULT_FIXED_INDEX_PLACEMENT },
  };
}

export function ensureGlobalInjectionConfig(raw: unknown): GlobalInjectionConfig {
  const source = raw && typeof raw === 'object' ? raw as Partial<GlobalInjectionConfig> : {};
  return {
    readableEntryPlacement: normalizePlacementConfig(
      source.readableEntryPlacement,
      DEFAULT_GLOBAL_INJECTION_CONFIG.readableEntryPlacement,
    ),
    wrapperPlacement: normalizePlacementConfig(
      source.wrapperPlacement,
      DEFAULT_GLOBAL_INJECTION_CONFIG.wrapperPlacement,
    ),
  };
}

export function ensureExportConfigDefaults(
  rawConfig: Partial<SheetExportConfig> | null | undefined,
  tableName = '',
): SheetExportConfig {
  const fixed = getFixedPlacementDefaultsForTable(tableName);
  const base: SheetExportConfig = {
    enabled: false,
    splitByRow: false,
    entryName: tableName || '',
    entryType: 'constant',
    keywords: '',
    preventRecursion: true,
    injectionTemplate: '',
    extraIndexEnabled: false,
    extraIndexEntryName: `${tableName || '表格'}-索引`,
    extraIndexColumns: [],
    extraIndexColumnModes: {},
    extraIndexInjectionTemplate: '',
    sqlInjectionTemplate: '',
    entryPlacement: { ...DEFAULT_ENTRY_PLACEMENT },
    extraIndexPlacement: { ...DEFAULT_EXTRA_INDEX_PLACEMENT },
    fixedEntryPlacement: { ...fixed.entry },
    fixedIndexPlacement: { ...fixed.index },
  };
  const source = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
  const merged: SheetExportConfig = {
    ...base,
    ...source,
    extraIndexColumns: Array.isArray(source.extraIndexColumns) ? [...source.extraIndexColumns] : base.extraIndexColumns,
    extraIndexColumnModes: source.extraIndexColumnModes && typeof source.extraIndexColumnModes === 'object'
      ? { ...source.extraIndexColumnModes }
      : base.extraIndexColumnModes,
  };
  merged.entryPlacement = normalizePlacementConfig(source.entryPlacement, base.entryPlacement);
  merged.extraIndexPlacement = normalizePlacementConfig(source.extraIndexPlacement, base.extraIndexPlacement);
  merged.fixedEntryPlacement = normalizePlacementConfig(source.fixedEntryPlacement, base.fixedEntryPlacement);
  merged.fixedIndexPlacement = normalizePlacementConfig(source.fixedIndexPlacement, base.fixedIndexPlacement);
  return merged;
}

export interface PlacementFields {
  position: WorldbookPosition;
  depth: number | null;
}

export function isDepthPosition(position: WorldbookPosition | string): boolean {
  return position === 'at_depth_as_system'
    || position === 'at_depth_as_assistant'
    || position === 'at_depth_as_user';
}

/** Position/depth fields for a placement; only the at-depth positions carry a depth. */
export function placementFields(placement: PlacementConfig): PlacementFields {
  const position = normalizeLorebookPosition(placement.position);
  return {
    position,
    depth: isDepthPosition(position) ? placement.depth : null,
  };
}

/** Applies position/depth of a placement onto an entry patch. */
export function applyPlacementToEntry<T extends Record<string, unknown>>(
  entry: T,
  placement: Partial<PlacementConfig> | null | undefined,
): T {
  const normalized = normalizePlacementConfig(placement, DEFAULT_ENTRY_PLACEMENT);
  const out: Record<string, unknown> = { ...entry, position: normalized.position };
  if (isDepthPosition(normalized.position)) out.depth = normalized.depth;
  else delete out.depth;
  return out as T;
}

export function isEntryPlacementMatched(
  entry: { position?: unknown; depth?: unknown } | null | undefined,
  placement: Partial<PlacementConfig> | null | undefined,
): boolean {
  const normalized = normalizePlacementConfig(placement, DEFAULT_ENTRY_PLACEMENT);
  const entryPosition = normalizeLorebookPosition(entry?.position, normalized.position);
  if (entryPosition !== normalized.position) return false;
  if (isDepthPosition(normalized.position)) {
    const depth = typeof entry?.depth === 'number'
      ? entry.depth
      : parseInt(String(entry?.depth ?? ''), 10);
    return Number.isFinite(depth) && depth === normalized.depth;
  }
  return true;
}

// ─── Order allocation ───────────────────────────────────────────────────────

export const MIN_ENTRY_ORDER = 1;
export const MAX_ENTRY_ORDER = 99999;

export function getEntryOrderNumber(entry: { order?: unknown } | null | undefined): number | null {
  const value = entry?.order;
  const parsed = typeof value === 'number' ? value : parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) ? parsed : null;
}

export function buildUsedOrderSet(entries: readonly { order?: unknown }[] | null | undefined): Set<number> {
  const used = new Set<number>();
  if (!Array.isArray(entries)) return used;
  for (const entry of entries) {
    const order = getEntryOrderNumber(entry);
    if (order !== null) used.add(order);
  }
  return used;
}

/** Allocates the first free single order from `preferred`, wrapping to range start. */
export function allocOrder(
  usedSet: Set<number>,
  preferred = 1,
  min = MIN_ENTRY_ORDER,
  max = MAX_ENTRY_ORDER,
): number {
  let start = parseInt(String(preferred), 10);
  if (!Number.isFinite(start)) start = min;
  if (start < min) start = min;
  if (start > max) start = max;
  for (let order = start; order <= max; order += 1) {
    if (!usedSet.has(order)) {
      usedSet.add(order);
      return order;
    }
  }
  for (let order = min; order < start; order += 1) {
    if (!usedSet.has(order)) {
      usedSet.add(order);
      return order;
    }
  }
  throw new Error('无法分配可用的世界书条目 order（插入深度）');
}

/** Allocates the first contiguous free block of `blockSize` orders. */
export function allocConsecutiveOrderBlock(
  usedSet: Set<number>,
  blockSize: number,
  preferred = 1,
  min = MIN_ENTRY_ORDER,
  max = MAX_ENTRY_ORDER,
): number {
  const size = Math.max(1, parseInt(String(blockSize), 10) || 1);
  const maxStart = max - size + 1;
  const tryFrom = (start: number): number | null => {
    for (let candidate = start; candidate <= maxStart; candidate += 1) {
      let available = true;
      for (let offset = 0; offset < size; offset += 1) {
        if (usedSet.has(candidate + offset)) {
          available = false;
          break;
        }
      }
      if (available) return candidate;
    }
    return null;
  };
  let start = parseInt(String(preferred), 10);
  if (!Number.isFinite(start)) start = min;
  if (start < min) start = min;
  if (start > maxStart) start = maxStart;
  let allocated = tryFrom(start);
  if (allocated === null) allocated = tryFrom(min);
  if (allocated === null) throw new Error('无法分配连续的世界书条目 order 区间');
  for (let offset = 0; offset < size; offset += 1) usedSet.add(allocated + offset);
  return allocated;
}

// ─── Scope & comment identity ───────────────────────────────────────────────

export interface WorldbookScope {
  isolationPrefix: string;
  isImport: boolean;
}

export interface IsolationOptions {
  isolationPrefix?: string;
  isolationCode?: string;
  isolationEnabled?: boolean;
}

export function resolveIsolationPrefix(options: IsolationOptions = {}): string {
  if (typeof options.isolationPrefix === 'string') return options.isolationPrefix;
  const code = normalizeIsolationCode(options.isolationCode);
  if (!code) return '';
  if (options.isolationEnabled === false) return '';
  return getIsolationCommentPrefix(code);
}

export function buildScopedComment(baseComment: string, scope: WorldbookScope): string {
  return `${scope.isolationPrefix}${scope.isImport ? IMPORT_BATCH_PREFIX : ''}${baseComment}`;
}

export type ExternalTableExportRole = CustomExportRole;

export interface ExternalTableExportMarker {
  version: 1;
  kind: 'custom_table_export';
  sheetKey: string;
  tableName: string;
  entryName: string;
  role: ExternalTableExportRole;
  rowIndex?: number;
}

const EXTERNAL_MARKER_PATTERN = /<!--\s*ACU_CUSTOM_TABLE_EXPORT_V1\s+({[\s\S]*?})\s*-->/;

export function buildExternalTableExportComment(comment: string, marker: ExternalTableExportMarker): string {
  return `${String(comment || '').trim()}\n<!-- ${EXTERNAL_TABLE_EXPORT_MARKER} ${JSON.stringify(marker)} -->`;
}

export function parseExternalTableExportMarker(comment: unknown): ExternalTableExportMarker | null {
  const match = String(comment || '').match(EXTERNAL_MARKER_PATTERN);
  if (!match) return null;
  try {
    const value = JSON.parse(match[1]) as Record<string, unknown>;
    const validRoles = new Set<ExternalTableExportRole>([
      'main', 'row', 'header', 'wrapper_before', 'wrapper_after', 'index',
    ]);
    const role = String(value.role || '');
    if (value.version !== EXTERNAL_TABLE_EXPORT_MARKER_VERSION
      || value.kind !== 'custom_table_export'
      || !validRoles.has(role as ExternalTableExportRole)
      || !['sheetKey', 'tableName', 'entryName'].every((key) => typeof value[key] === 'string' && String(value[key]).trim())) {
      return null;
    }
    const rowIndex = Number(value.rowIndex);
    return {
      version: 1,
      kind: 'custom_table_export',
      sheetKey: String(value.sheetKey).trim(),
      tableName: String(value.tableName).trim(),
      entryName: String(value.entryName).trim(),
      role: role as ExternalTableExportRole,
      ...(Number.isInteger(rowIndex) && rowIndex > 0 ? { rowIndex } : {}),
    };
  } catch {
    return null;
  }
}

export function buildCustomArtifactComment(artifact: CustomExportArtifact, scope: WorldbookScope): string {
  if (!scope.isImport) {
    return `${scope.isolationPrefix}${WORLDBOOK_CUSTOM_EXPORT_PREFIX}-${artifact.name}`;
  }
  const base = `${scope.isolationPrefix}${IMPORT_BATCH_PREFIX}${artifact.name}`;
  const marker: ExternalTableExportMarker = {
    version: 1,
    kind: 'custom_table_export',
    sheetKey: artifact.sheetKey,
    tableName: artifact.tableName,
    entryName: artifact.markerEntryName,
    role: artifact.role,
    ...(artifact.rowIndex && artifact.rowIndex > 0 ? { rowIndex: artifact.rowIndex } : {}),
  };
  return buildExternalTableExportComment(base, marker);
}

// ─── Desired entry model & planning ─────────────────────────────────────────

export type EntryUpdatePolicy = 'replace' | 'patch';

export interface DesiredWorldbookEntry {
  comment: string;
  content: string;
  keys: string[];
  type: WorldbookEntryType;
  enabled: boolean;
  position: WorldbookPosition;
  depth: number | null;
  prevent_recursion: boolean;
  /** Entries sharing `blockId` allocate one contiguous order block. */
  blockId: string;
  /** Slot within the block; entries sharing a slot share the allocated order. */
  blockSlot: number;
  blockSize: number;
  preferredStartOrder: number;
  /** Keep the existing entry's order when its comment matches (outline). */
  preserveExistingOrder?: boolean;
  policy: EntryUpdatePolicy;
  knownCustomName?: string;
  isSummaryIndex?: boolean;
  summaryIndexSourceRows?: string[];
}

export interface InjectionPlanOptions extends IsolationOptions {
  isImport?: boolean;
  zeroTkOccupyMode?: boolean;
  outlineEntryEnabled?: boolean;
  summaryIndexEnabled?: boolean;
  sqliteMode?: boolean;
  isRowHidden?: (sheetKey: string, rowId: string) => boolean;
}

export interface InjectionPlan {
  scope: WorldbookScope;
  entries: DesiredWorldbookEntry[];
  knownCustomNames: string[];
  summaryIndexComment: string;
  summaryIndexSourceRows: Set<string>;
  readableText: string;
  hasAnyData: boolean;
  isEmptyDatabase: boolean;
  globalInjectionConfig: GlobalInjectionConfig;
}

function makeDesiredEntry(
  fields: Omit<DesiredWorldbookEntry, 'position' | 'depth'>,
  placement: PlacementConfig,
): DesiredWorldbookEntry {
  const placed = placementFields(placement);
  return { ...fields, position: placed.position, depth: placed.depth };
}

function customArtifactToEntry(
  artifact: CustomExportArtifact,
  scope: WorldbookScope,
  summaryIndexEnabled: boolean,
): DesiredWorldbookEntry {
  const placement = normalizePlacementConfig(
    artifact.placementConfig,
    artifact.placementKey === 'entryPlacement' ? DEFAULT_ENTRY_PLACEMENT : DEFAULT_EXTRA_INDEX_PLACEMENT,
  );
  const comment = buildCustomArtifactComment(artifact, scope);
  const enabled = artifact.isSummaryIndex ? summaryIndexEnabled : artifact.enabled;
  return makeDesiredEntry({
    comment,
    content: artifact.content,
    keys: [...artifact.keys],
    type: artifact.type,
    enabled,
    prevent_recursion: artifact.preventRecursion,
    blockId: artifact.blockKey,
    blockSlot: artifact.blockSlot,
    blockSize: artifact.blockSize,
    preferredStartOrder: Math.max(1, placement.order - artifact.preferredOrderOffset),
    policy: 'patch',
    ...(scope.isImport ? {} : { knownCustomName: comment }),
    ...(artifact.isSummaryIndex
      ? { isSummaryIndex: true, summaryIndexSourceRows: artifact.summaryIndexSourceRows ?? [] }
      : {}),
  }, placement);
}

/**
 * Converts a merged table database snapshot into the complete desired entry
 * set for the current scope. Pure: no host I/O, no global state.
 */
export function buildInjectionPlan(
  database: TableDatabase | Record<string, unknown> | null | undefined,
  options: InjectionPlanOptions = {},
): InjectionPlan {
  const scope: WorldbookScope = {
    isolationPrefix: resolveIsolationPrefix(options),
    isImport: options.isImport === true,
  };
  const isImport = scope.isImport;
  const zeroTkOccupyMode = options.zeroTkOccupyMode === true;
  const summaryIndexEnabled = options.summaryIndexEnabled ?? !zeroTkOccupyMode;
  const outlineEntryEnabled = options.outlineEntryEnabled ?? !zeroTkOccupyMode;
  const sqliteMode = options.sqliteMode === true;

  const formatted = formatDatabaseReadable(database, { sqliteMode });
  const hasAnyData = hasAnyNonEmptyVisibleCell(database);
  const summaryTable = formatted.summaryTable;
  const personsTable = formatted.importantPersonsTable;
  const outlineTable = formatted.outlineTable;

  const globalConfig = ensureGlobalInjectionConfig(
    (database as { mate?: { globalInjectionConfig?: unknown } } | null | undefined)?.mate?.globalInjectionConfig,
  );

  // Per-stage emptiness mirrors legacy: global readable uses readableText, imports use cell data only.
  const isReadableEmpty = isImport
    ? !hasAnyData
    : (!formatted.readableText || formatted.readableText.trim() === ''
      || formatted.readableText.includes(DATABASE_EMPTY_SENTINEL)
      || !hasAnyData);

  const entries: DesiredWorldbookEntry[] = [];

  // ── Important persons ────────────────────────────────────────────────────
  const personsPlan = buildPersonRowPlans(personsTable);
  if (personsTable && personsPlan.rowCount > 0) {
    const personsCfg = ensureExportConfigDefaults(personsTable.exportConfig, personsTable.name || IMPORTANT_PERSONS_TABLE_NAME);
    const fixedDefaults = getFixedPlacementDefaultsForTable(IMPORTANT_PERSONS_TABLE_NAME);
    const personsEntryPlacement = normalizePlacementConfig(personsCfg.fixedEntryPlacement, fixedDefaults.entry);
    const personsIndexPlacement = normalizePlacementConfig(personsCfg.fixedIndexPlacement, fixedDefaults.index);
    const blockId = 'builtin:persons';
    const preferredStartOrder = Math.max(1, personsEntryPlacement.order - 1);
    const headerComment = buildScopedComment(WORLDBOOK_PERSONS_HEADER_COMMENT, scope);
    entries.push(makeDesiredEntry({
      comment: headerComment,
      content: formatPersonsHeaderContent(personsTable, personsPlan.headers),
      keys: [`${headerComment}-Key`],
      type: 'constant',
      enabled: true,
      prevent_recursion: true,
      blockId,
      blockSlot: 0,
      blockSize: 3,
      preferredStartOrder,
      policy: 'replace',
    }, personsEntryPlacement));

    const personPrefix = buildScopedComment(WORLDBOOK_IMPORTANT_PERSON_PREFIX, scope);
    for (const row of personsPlan.rows) {
      entries.push(makeDesiredEntry({
        comment: `${personPrefix}${row.commentIndex}`,
        content: row.content,
        keys: row.keys,
        type: 'selective',
        enabled: true,
        prevent_recursion: true,
        blockId,
        blockSlot: 1,
        blockSize: 3,
        preferredStartOrder,
        policy: 'replace',
      }, personsEntryPlacement));
    }

    const indexComment = buildScopedComment(WORLDBOOK_IMPORTANT_PERSONS_INDEX_COMMENT, scope);
    entries.push(makeDesiredEntry({
      comment: indexComment,
      content: formatPersonsIndexContent(personsPlan.nameHeader, personsPlan.rows.map((row) => row.name)),
      keys: [`${indexComment}-Key`],
      type: 'constant',
      enabled: true,
      prevent_recursion: true,
      blockId,
      blockSlot: 2,
      blockSize: 3,
      preferredStartOrder,
      policy: 'replace',
    }, personsIndexPlacement));
  }

  // ── Summary rows + memory wrapper ────────────────────────────────────────
  const summaryRows = summaryTable ? buildSummaryRowPlans(summaryTable) : { headers: [], rows: [] };
  const hasSummaryData = hasNonEmptyVisibleCell(summaryTable);
  const summaryCfg = ensureExportConfigDefaults(
    summaryTable?.exportConfig,
    summaryTable?.name || SUMMARY_TABLE_NAME,
  );
  const summaryFixedDefaults = getFixedPlacementDefaultsForTable(SUMMARY_TABLE_NAME);
  const summaryEntryPlacement = normalizePlacementConfig(summaryCfg.fixedEntryPlacement, summaryFixedDefaults.entry);
  const summaryIndexPlacement = normalizePlacementConfig(summaryCfg.fixedIndexPlacement, summaryFixedDefaults.index);
  const summaryBlockId = 'builtin:summary';
  const summaryPreferredStart = Math.max(1, summaryEntryPlacement.order - 1);
  const summaryPrefix = buildScopedComment(WORLDBOOK_SUMMARY_ENTRY_PREFIX, scope);
  for (const row of summaryRows.rows) {
    entries.push(makeDesiredEntry({
      comment: `${summaryPrefix}${row.commentIndex}`,
      content: row.content,
      keys: row.keys,
      type: 'selective',
      enabled: true,
      prevent_recursion: true,
      blockId: summaryBlockId,
      blockSlot: 1,
      blockSize: 3,
      preferredStartOrder: summaryPreferredStart,
      policy: 'replace',
    }, summaryEntryPlacement));
  }

  // ── Outline ──────────────────────────────────────────────────────────────
  const outlineContent = formatOutlineContent(outlineTable);
  if (outlineTable && outlineContent !== null) {
    const outlineCfg = ensureExportConfigDefaults(outlineTable.exportConfig, outlineTable.name || OUTLINE_TABLE_NAME);
    const outlineFixedDefaults = getFixedPlacementDefaultsForTable(OUTLINE_TABLE_NAME);
    const outlinePlacement = normalizePlacementConfig(outlineCfg.fixedEntryPlacement, outlineFixedDefaults.entry);
    const outlineComment = buildScopedComment(WORLDBOOK_OUTLINE_TABLE_COMMENT, scope);
    entries.push(makeDesiredEntry({
      comment: outlineComment,
      content: outlineContent,
      keys: [`${outlineComment}-Key`],
      type: 'constant',
      enabled: outlineEntryEnabled,
      prevent_recursion: true,
      blockId: 'builtin:outline',
      blockSlot: 0,
      blockSize: 1,
      preferredStartOrder: Math.max(1, outlinePlacement.order),
      preserveExistingOrder: true,
      policy: 'replace',
    }, outlinePlacement));
  }

  // ── Custom exports ───────────────────────────────────────────────────────
  const customArtifacts = hasAnyData
    ? formatCustomExports(database, {
      sqliteMode,
      isImport,
      summaryIndexEnabled,
      isRowHidden: options.isRowHidden,
    })
    : [];
  const knownCustomNames: string[] = [];
  const summaryIndexSourceRows = new Set<string>();
  const summaryIndexComment = isImport
    ? ''
    : `${scope.isolationPrefix}${WORLDBOOK_CUSTOM_EXPORT_PREFIX}-${SUMMARY_INDEX_ENTRY_NAME}`;
  for (const artifact of customArtifacts) {
    const entry = customArtifactToEntry(artifact, scope, summaryIndexEnabled);
    entries.push(entry);
    if (entry.knownCustomName) knownCustomNames.push(entry.knownCustomName);
    if (entry.summaryIndexSourceRows) {
      for (const rowKey of entry.summaryIndexSourceRows) summaryIndexSourceRows.add(rowKey);
    }
  }

  // ── Global readable + wrappers + memory wrapper ──────────────────────────
  if (!isReadableEmpty) {
    const wrapperPlacement = globalConfig.wrapperPlacement;
    const readablePlacement = globalConfig.readableEntryPlacement;
    const globalBlockId = 'builtin:global';
    const globalPreferredStart = Math.max(1, wrapperPlacement.order);

    const wrapperStartComment = buildScopedComment(WORLDBOOK_WRAPPER_START_COMMENT, scope);
    entries.push(makeDesiredEntry({
      comment: wrapperStartComment,
      content: WRAPPER_START_CONTENT,
      keys: [`${wrapperStartComment}-Key`],
      type: 'constant',
      enabled: true,
      prevent_recursion: true,
      blockId: globalBlockId,
      blockSlot: 0,
      blockSize: 3,
      preferredStartOrder: globalPreferredStart,
      policy: 'replace',
    }, wrapperPlacement));

    const readableComment = buildScopedComment(WORLDBOOK_READABLE_TABLE_COMMENT, scope);
    entries.push(makeDesiredEntry({
      comment: readableComment,
      content: formatted.readableText,
      keys: [`${readableComment}-Key`],
      type: 'constant',
      enabled: true,
      prevent_recursion: true,
      blockId: globalBlockId,
      blockSlot: 1,
      blockSize: 3,
      preferredStartOrder: globalPreferredStart,
      policy: 'replace',
    }, readablePlacement));

    const wrapperEndComment = buildScopedComment(WORLDBOOK_WRAPPER_END_COMMENT, scope);
    entries.push(makeDesiredEntry({
      comment: wrapperEndComment,
      content: WRAPPER_END_CONTENT,
      keys: [`${wrapperEndComment}-Key`],
      type: 'constant',
      enabled: true,
      prevent_recursion: true,
      blockId: globalBlockId,
      blockSlot: 2,
      blockSize: 3,
      preferredStartOrder: globalPreferredStart,
      policy: 'replace',
    }, wrapperPlacement));

    if (hasSummaryData) {
      // Memory wrapper shares the summary block: MemoryStart = base, rows = base+1, MemoryEnd = base+2.
      const memoryStartComment = buildScopedComment(WORLDBOOK_MEMORY_START_COMMENT, scope);
      entries.push(makeDesiredEntry({
        comment: memoryStartComment,
        content: formatMemoryStartContent(formatSummaryHeaderContent(summaryTable)),
        keys: ['AM'],
        type: 'selective',
        enabled: true,
        prevent_recursion: true,
        blockId: summaryBlockId,
        blockSlot: 0,
        blockSize: 3,
        preferredStartOrder: summaryPreferredStart,
        policy: 'replace',
      }, summaryIndexPlacement));

      const memoryEndComment = buildScopedComment(WORLDBOOK_MEMORY_END_COMMENT, scope);
      entries.push(makeDesiredEntry({
        comment: memoryEndComment,
        content: MEMORY_END_CONTENT,
        keys: ['AM'],
        type: 'selective',
        enabled: true,
        prevent_recursion: true,
        blockId: summaryBlockId,
        blockSlot: 2,
        blockSize: 3,
        preferredStartOrder: summaryPreferredStart,
        policy: 'replace',
      }, summaryIndexPlacement));
    }
  }

  return {
    scope,
    entries,
    knownCustomNames: [...new Set(knownCustomNames)],
    summaryIndexComment,
    summaryIndexSourceRows,
    readableText: formatted.readableText,
    hasAnyData,
    isEmptyDatabase: !hasAnyData,
    globalInjectionConfig: globalConfig,
  };
}

export { splitKeywordsByComma };
