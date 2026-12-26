/**
 * domain/worldbook/injection-engine.ts — Projects table sheets into worldbook
 * entries, allocates collision-free orders, and diff-syncs generated entries
 * without touching non-DB user entries.
 *
 * Zero global mutable state, zero legacy imports.
 */

import {
  NOOP_LOGGER,
  type IHostGateway,
  type Logger,
  type WorldbookEntryRecord,
} from '../../core/contracts';
import { parseDDLColumnComments } from '../../core/sql-ddl';
import {
  getSortedSheets,
  type PlacementConfig,
  type TableCatalog,
  type TableCellValue,
  type TableSheet,
} from '../../core/table-model';
import {
  getFixedPlacementDefaultsForTable,
  type FixedPlacementDefaults,
} from '../../infra/persistence/codec';
import type { WorldbookSyncResult } from '../m4-contracts';
import { filterFlightModeHiddenRows } from '../table/flight-mode';

export { getFixedPlacementDefaultsForTable };
export type { FixedPlacementDefaults };
import {
  isDatabaseGeneratedEntry,
  isProtectedAgentEntry,
  stripIsolationPrefix,
} from './comment-meta';

export interface WorldbookInjectionEngineDeps {
  readonly host: IHostGateway;
  readonly logger?: Logger;
}

export interface ProjectedSheetData {
  readonly sheetName: string;
  readonly headers: readonly string[];
  readonly rows: readonly (readonly TableCellValue[])[];
  readonly rowIds: readonly string[];
  readonly visibleColumnIndices: readonly number[];
}

export interface WorldbookEntryDraft {
  comment: string;
  content: string;
  keys: string[];
  secondaryKeys: string[];
  constant: boolean;
  enabled: boolean;
  selective: boolean;
  order: number;
  position: string | number;
  depth?: number;
  preventRecursion: boolean;
  excludeRecursion: boolean;
  raw: Record<string, unknown>;
}

const DEFAULT_ORDER = 10000;

/** Legacy `d681465c` generic entry placement default. */
export const DEFAULT_ENTRY_PLACEMENT: PlacementConfig = {
  position: 'at_depth_as_system',
  depth: 2,
  order: 10000,
};

/** Legacy `d681465c` generic extra-index placement default (order 10010). */
export const DEFAULT_EXTRA_INDEX_PLACEMENT: PlacementConfig = {
  position: 'at_depth_as_system',
  depth: 2,
  order: 10010,
};

/** Legacy `d681465c` global readable-entry placement (mate 99981). */
export const LEGACY_GLOBAL_READABLE_ENTRY_PLACEMENT: PlacementConfig = {
  position: 'before_character_definition',
  depth: 2,
  order: 99981,
};

/** Legacy `d681465c` global wrapper placement (mate 99980). */
export const LEGACY_GLOBAL_WRAPPER_PLACEMENT: PlacementConfig = {
  position: 'before_character_definition',
  depth: 2,
  order: 99980,
};

function isGlobalDataTableName(name: string): boolean {
  const trimmed = name.trim();
  return trimmed === '全局数据表' || trimmed === '全局表';
}

function formatCell(value: TableCellValue | undefined): string {
  if (value === null || value === undefined) return '';
  return String(value);
}

function parseKeywords(raw: string): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，;；\n]/)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Legacy `splitKeywordsByComma_ACU`: split on ASCII/Chinese commas only.
 * Used for summary index codes and person names, where `;`/`\n` are data.
 */
export function splitKeywordsByComma(text: string): string[] {
  const raw = (text ?? '').trim();
  if (!raw) return [];
  return raw.split(/[,，]/).map(k => k.trim()).filter(Boolean);
}

/**
 * Legacy person-name keywords: comma-split the raw name and also emit the
 * pre-bracket alias (`张三（少年）` also triggers on `张三`, `张三(重伤)` on `张三`).
 */
export function buildPersonNameKeywords(rawName: string): string[] {
  const raw = (rawName ?? '').trim();
  if (!raw) return [];
  const baseParts = splitKeywordsByComma(raw);
  const parts = baseParts.length > 0 ? baseParts : [raw];
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    if (!part || seen.has(part)) continue;
    seen.add(part);
    keys.push(part);
    const bracketMatch = part.match(/^([^（(]+)[（(]/);
    const alias = bracketMatch?.[1]?.trim();
    if (alias && alias !== part && !seen.has(alias)) {
      seen.add(alias);
      keys.push(alias);
    }
  }
  return keys;
}

function buildIsolationPrefix(isolationKey?: string): string {
  const normalized = (isolationKey ?? '').trim();
  return normalized ? `ACU-[${normalized}]-` : '';
}

function buildEntryPrefix(isolationKey?: string): string {
  return `${buildIsolationPrefix(isolationKey)}TavernDB-ACU-`;
}

function isOutlineTableSheet(sheet: TableSheet): boolean {
  const name = sheet.name.trim();
  return name === '大纲表' || name === '总体大纲';
}

function isSummaryTableSheet(sheet: TableSheet): boolean {
  return sheet.name.trim() === '总结表';
}

function isImportantPersonsTableSheet(sheet: TableSheet): boolean {
  return sheet.name.trim() === '重要人物表';
}

function isChronicleTableSheet(sheet: TableSheet): boolean {
  return sheet.name.trim() === '纪要表';
}

/**
 * Sheets whose fixed/outline/summary exports run on a special path in legacy
 * `d681465c` (`pipeline.ts` calls the outline/summary/persons updaters
 * unconditionally; the chronicle sheet is the default row-wise export).
 * Those exports must not be dropped solely because the generic
 * `exportConfig.enabled` flag is `false` (PW-33).
 */
function isSpecialExportSheet(sheet: TableSheet): boolean {
  return (
    isOutlineTableSheet(sheet) ||
    isSummaryTableSheet(sheet) ||
    isImportantPersonsTableSheet(sheet) ||
    isChronicleTableSheet(sheet)
  );
}

function renderMarkdownTable(headers: readonly string[], rows: readonly (readonly TableCellValue[])[]): string {
  if (headers.length === 0) return '';
  const headerLine = `| ${headers.join(' | ')} |`;
  const sepLine = `| ${headers.map(() => '---').join(' | ')} |`;
  if (rows.length === 0) {
    return `${headerLine}\n${sepLine}`;
  }
  const bodyLines = rows.map(row => `| ${headers.map((_, idx) => formatCell(row[idx])).join(' | ')} |`);
  return [headerLine, sepLine, ...bodyLines].join('\n');
}

function renderRowDetail(headers: readonly string[], row: readonly TableCellValue[]): string {
  return headers
    .map((header, idx) => `${header}: ${formatCell(row[idx])}`)
    .join('\n');
}

/**
 * Applies `$1` (function callback to prevent `$&`/`$$` expansion) and `{{var}}` placeholders.
 * A template with neither `$1` nor any `{{var}}` placeholder would silently
 * drop the table content, so the legacy default `# <sheetName>\n<content>`
 * block is appended (and a warning logged) instead.
 */
function applyTemplate(
  template: string,
  vars: Readonly<Record<string, string>>,
  logger?: Logger,
): string {
  let result = template;
  const primaryValue = vars['content'] ?? vars['table'] ?? vars['row'] ?? '';
  const hasPrimaryPlaceholder = result.includes('$1');
  const hasVarPlaceholder = /\{\{[^}]+\}\}/.test(result);
  if (hasPrimaryPlaceholder) {
    result = result.replace(/\$1/g, () => primaryValue);
  }
  result = result.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (match, rawKey: string) => {
    const key = rawKey.trim();
    return Object.prototype.hasOwnProperty.call(vars, key) ? (vars[key] ?? '') : match;
  });
  if (!hasPrimaryPlaceholder && !hasVarPlaceholder && primaryValue) {
    logger?.warn(
      '[worldbook] Injection template has no $1/{{var}} placeholder; appending default content block for',
      vars['sheetName'] ?? vars['entryName'] ?? '',
    );
    const heading = (vars['sheetName'] ?? vars['entryName'] ?? '').trim();
    result = heading ? `${result}\n\n# ${heading}\n${primaryValue}` : `${result}\n\n${primaryValue}`;
  }
  return result;
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Resolves a placement against `fallback` field by field: present fields
 * (including explicit legacy aliases such as `before_char`) are honored
 * verbatim, and only missing/invalid fields fall back. The fallback is the
 * per-context legacy default (per-table fixed pair for special tables,
 * generic entry/extra-index defaults otherwise, legacy global pair for the
 * combined readable export) — never a flat `at_depth_as_system`/2/10000 for
 * every context.
 */
function normalizePlacement(
  placement: PlacementConfig | undefined | null,
  fallback: PlacementConfig = DEFAULT_ENTRY_PLACEMENT,
): {
  position: string;
  depth: number;
  order: number;
} {
  const raw: PlacementConfig | Record<string, unknown> =
    placement !== null && typeof placement === 'object' ? placement : {};
  const positionRaw = raw['position'];
  const depthRaw = raw['depth'];
  const orderRaw = raw['order'];
  const depthValue = typeof depthRaw === 'number'
    ? depthRaw
    : (typeof depthRaw === 'string' && depthRaw.trim() !== '' ? Number(depthRaw) : Number.NaN);
  const orderValue = typeof orderRaw === 'number'
    ? orderRaw
    : (typeof orderRaw === 'string' && orderRaw.trim() !== '' ? Number(orderRaw) : Number.NaN);
  return {
    position: typeof positionRaw === 'string' && positionRaw.trim() !== ''
      ? positionRaw
      : fallback.position,
    depth: Number.isFinite(depthValue) ? depthValue : fallback.depth,
    order: Number.isFinite(orderValue) ? Math.floor(orderValue) : fallback.order,
  };
}

/**
 * Resolves a fixed (special-table) placement: fully honored when present,
 * filled field-by-field from the table's legacy fixed defaults when missing.
 */
function resolveFixedPlacement(
  placement: PlacementConfig | undefined | null,
  defaults: FixedPlacementDefaults,
  kind: 'entry' | 'index',
): { position: string; depth: number; order: number } {
  return normalizePlacement(placement, defaults[kind]);
}

const MANAGED_RAW_COMPARE_KEYS = [
  'udbManaged',
  'udbRole',
  'udbSheetUid',
  'udbSheetName',
  'udbIsolationKey',
  'udbRowId',
] as const;

function hasEntryChanged(existing: WorldbookEntryRecord, desired: WorldbookEntryDraft): boolean {
  if (existing.comment !== desired.comment) return true;
  if (existing.content !== desired.content) return true;
  const existingRaw = existing.raw ?? {};
  for (const key of MANAGED_RAW_COMPARE_KEYS) {
    if (existingRaw[key] !== desired.raw[key]) return true;
  }
  if (!arraysEqual(existing.keys, desired.keys)) return true;
  if (!arraysEqual(existing.secondaryKeys, desired.secondaryKeys)) return true;
  if (existing.constant !== desired.constant) return true;
  if (existing.enabled !== desired.enabled) return true;
  if (existing.selective !== desired.selective) return true;
  if (existing.order !== desired.order) return true;
  if (existing.position !== desired.position) return true;
  if (existing.depth !== desired.depth) return true;
  if (Boolean(existing.preventRecursion) !== desired.preventRecursion) return true;
  if (Boolean(existing.excludeRecursion) !== desired.excludeRecursion) return true;
  return false;
}

export class WorldbookInjectionEngine {
  private readonly host: IHostGateway;
  private readonly logger: Logger;

  constructor(deps: WorldbookInjectionEngineDeps) {
    this.host = deps.host;
    this.logger = deps.logger ?? NOOP_LOGGER;
  }

  /**
   * Projects a sheet for worldbook output: skips `row_id` (column 0) and removes
   * any columns listed in `sheet.sourceData.hiddenPhysicalColumns` (matching
   * either header name directly or DDL-mapped physical column name).
   */
  projectSheetForWorldbook(sheet: TableSheet): ProjectedSheetData {
    const headerRow = sheet.content[0] ?? [];
    const hiddenSet = new Set<string>(
      (sheet.sourceData.hiddenPhysicalColumns ?? []).map(col => col.trim()).filter(Boolean),
    );

    // Build displayName -> physicalName lookup if DDL is present.
    const displayToPhysical = new Map<string, string>();
    const ddl = sheet.sourceData.ddl?.trim();
    if (ddl && hiddenSet.size > 0) {
      const comments = parseDDLColumnComments(ddl);
      for (const [physicalName, displayName] of comments.entries()) {
        if (displayName) {
          displayToPhysical.set(displayName.trim(), physicalName.trim());
        }
      }
    }

    const visibleColumnIndices: number[] = [];
    const headers: string[] = [];

    for (let colIdx = 1; colIdx < headerRow.length; colIdx += 1) {
      const header = formatCell(headerRow[colIdx]).trim();
      if (!header || header === 'row_id') continue;
      if (hiddenSet.has(header)) continue;
      const mappedPhysical = displayToPhysical.get(header);
      if (mappedPhysical && hiddenSet.has(mappedPhysical)) continue;

      visibleColumnIndices.push(colIdx);
      headers.push(header);
    }

    const rows: TableCellValue[][] = [];
    const rowIds: string[] = [];

    for (let r = 1; r < sheet.content.length; r += 1) {
      const sourceRow = sheet.content[r];
      if (!sourceRow) continue;
      const rowIdRaw = sourceRow[0];
      rowIds.push(rowIdRaw !== null && rowIdRaw !== undefined && String(rowIdRaw).trim() !== '' ? String(rowIdRaw) : String(r));
      rows.push(visibleColumnIndices.map(idx => sourceRow[idx] ?? null));
    }

    return {
      sheetName: sheet.name,
      headers,
      rows,
      rowIds,
      visibleColumnIndices,
    };
  }

  /**
   * Renders desired worldbook entry drafts for a single sheet according to its
   * `exportConfig` and special-table conventions (`大纲表`, `总结表`, `重要人物表`).
   * Empty tables (0 data rows) produce no entries.
   */
  renderSheetEntries(
    sheet: TableSheet,
    isolationKey?: string,
    options?: { readonly outlineEntryEnabled?: boolean },
  ): WorldbookEntryDraft[] {
    const cfg = sheet.exportConfig;
    // PW-33: special sheets (总体大纲/总结表/纪要表/重要人物表) keep their
    // fixed/outline/summary exports even when generic `enabled` is false,
    // matching legacy pipeline where those updaters run unconditionally.
    if (!cfg.enabled && !isSpecialExportSheet(sheet)) {
      return [];
    }
    // `injectIntoWorldbook === false` suppresses only the main entries;
    // extra-index entries below are still generated (legacy semantics).
    const injectMainIntoWorldbook = cfg.injectIntoWorldbook !== false;

    const projected = this.projectSheetForWorldbook(sheet);
    // Never emit empty worldbook entries for 0-row tables.
    if (projected.rows.length === 0) {
      return [];
    }

    const isoPrefix = buildIsolationPrefix(isolationKey);
    const prefix = buildEntryPrefix(isolationKey);
    const normalizedIso = (isolationKey ?? '').trim();
    const baseEntryName = cfg.entryName.trim() || sheet.name;
    const configuredKeywords = parseKeywords(cfg.keywords);
    const entryType = cfg.entryType.trim().toLowerCase();
    const constant = entryType !== 'keyword' && entryType !== 'selective';
    const selective = entryType === 'selective';
    const preventRecursion = Boolean(cfg.preventRecursion);
    const fixedDefaults = getFixedPlacementDefaultsForTable(sheet.name);
    const isGlobalTable = isGlobalDataTableName(sheet.name);
    const mainPlacement = normalizePlacement(
      cfg.entryPlacement,
      isGlobalTable ? fixedDefaults.entry : DEFAULT_ENTRY_PLACEMENT,
    );
    const template = (cfg.sqlInjectionTemplate?.trim() || cfg.injectionTemplate.trim());

    const drafts: WorldbookEntryDraft[] = [];

    // Special 1: Outline table (`TavernDB-ACU-OutlineTable`) respecting `outlineEntryEnabled`
    // Default is disabled (0-TK occupy mode), matching `d681465c` defaults.
    if (isOutlineTableSheet(sheet)) {
      if (!injectMainIntoWorldbook) return drafts;
      const outlineEnabled = options?.outlineEntryEnabled === true;
      const tableText = renderMarkdownTable(projected.headers, projected.rows);
      const content = template
        ? applyTemplate(template, {
            sheetName: sheet.name,
            entryName: baseEntryName,
            headers: projected.headers.join(' | '),
            table: tableText,
            content: tableText,
          }, this.logger)
        : tableText;
      const placement = resolveFixedPlacement(cfg.fixedEntryPlacement, fixedDefaults, 'entry');
      drafts.push({
        comment: `${isoPrefix}TavernDB-ACU-OutlineTable`,
        content,
        keys: configuredKeywords.slice(),
        secondaryKeys: [],
        constant: true,
        enabled: outlineEnabled,
        selective: false,
        order: placement.order,
        position: placement.position,
        depth: placement.depth,
        preventRecursion,
        excludeRecursion: preventRecursion,
        raw: {
          udbManaged: true,
          udbRole: 'outline',
          udbSheetUid: sheet.uid,
          udbSheetName: sheet.name,
          udbIsolationKey: normalizedIso,
        },
      });
      return drafts;
    }

    // Special 2: Summary table (`MemoryStart` / `总结条目N` / `MemoryEnd` + optional `纪要索引`)
    if (isSummaryTableSheet(sheet)) {
      const summaryPlacement = resolveFixedPlacement(cfg.fixedEntryPlacement, fixedDefaults, 'entry');
      const indexPlacement = resolveFixedPlacement(cfg.fixedIndexPlacement, fixedDefaults, 'index');
      const keywordColIdx = projected.headers.indexOf('编码索引');
      if (keywordColIdx < 0) {
        // Legacy throws here; as a safe fallback we log and emit nothing for
        // this sheet instead of stamping every row with the same keywords.
        this.logger.error('Cannot find "编码索引" column in 总结表. Cannot process summary entries.', sheet.name);
        return drafts;
      }
      const rowDrafts: WorldbookEntryDraft[] = [];

      for (let i = 0; i < projected.rows.length; i += 1) {
        const row = projected.rows[i]!;
        const keywords = splitKeywordsByComma(formatCell(row[keywordColIdx]));
        if (keywords.length === 0) continue;
        const rowLine = `| ${projected.headers.map((_, idx) => formatCell(row[idx])).join(' | ')} |\n`;
        const content = template
          ? applyTemplate(template, {
              sheetName: sheet.name,
              entryName: baseEntryName,
              rowId: projected.rowIds[i] ?? String(i + 1),
              headers: projected.headers.join(' | '),
              row: rowLine,
              content: rowLine,
              table: rowLine,
            }, this.logger)
          : rowLine;
        rowDrafts.push({
          comment: `${isoPrefix}总结条目${i + 1}`,
          content,
          keys: keywords,
          secondaryKeys: [],
          constant: false,
          enabled: true,
          selective: false,
          order: summaryPlacement.order,
          position: summaryPlacement.position,
          depth: summaryPlacement.depth,
          preventRecursion,
          excludeRecursion: preventRecursion,
          raw: {
            udbManaged: true,
            udbRole: 'row',
            udbSheetUid: sheet.uid,
            udbSheetName: sheet.name,
            udbIsolationKey: normalizedIso,
            udbRowId: projected.rowIds[i] ?? String(i + 1),
          },
        });
      }

      if (injectMainIntoWorldbook && rowDrafts.length > 0) {
        // Legacy 3-deep aligned group: MemoryStart / summary rows (shared
        // order) / MemoryEnd occupy one consecutive block of 3 orders, with
        // the wrapper entries keyword-triggered on `AM` under the fixed
        // index placement.
        const dataOrder = summaryPlacement.order;
        const startOrder = Math.max(1, dataOrder - 1);
        let memoryStartContent =
          '<过往记忆>\n\n以下是你回忆起的跟当前剧情有关的过往的记忆，你要特地注意该记忆所标注的时间，以及分析与当前剧情的相关性，完美地将其融入本轮的剧情编写中：\n\n';
        if (projected.headers.length > 0) {
          memoryStartContent += `# ${sheet.name}\n\n| ${projected.headers.join(' | ')} |\n|${projected.headers.map(() => '---').join('|')}|\n\n`;
        }
        drafts.push({
          comment: `${isoPrefix}TavernDB-ACU-MemoryStart`,
          content: memoryStartContent,
          keys: ['AM'],
          secondaryKeys: [],
          constant: false,
          enabled: true,
          selective: false,
          order: startOrder,
          position: indexPlacement.position,
          depth: indexPlacement.depth,
          preventRecursion,
          excludeRecursion: preventRecursion,
          raw: {
            udbManaged: true,
            udbRole: 'memory_start',
            udbSheetUid: sheet.uid,
            udbSheetName: sheet.name,
            udbIsolationKey: normalizedIso,
          },
        });
        drafts.push(...rowDrafts);
        drafts.push({
          comment: `${isoPrefix}TavernDB-ACU-MemoryEnd`,
          content: '</过往记忆>',
          keys: ['AM'],
          secondaryKeys: [],
          constant: false,
          enabled: true,
          selective: false,
          order: dataOrder + 1,
          position: indexPlacement.position,
          depth: indexPlacement.depth,
          preventRecursion,
          excludeRecursion: preventRecursion,
          raw: {
            udbManaged: true,
            udbRole: 'memory_end',
            udbSheetUid: sheet.uid,
            udbSheetName: sheet.name,
            udbIsolationKey: normalizedIso,
          },
        });
      }

      if (cfg.extraIndexEnabled) {
        const idxPlacement = resolveFixedPlacement(cfg.fixedIndexPlacement, fixedDefaults, 'index');
        const indexCols = cfg.extraIndexColumns.map(c => c.trim()).filter(Boolean);
        const idxHeaders = indexCols.length > 0
          ? indexCols.filter(c => projected.headers.includes(c))
          : projected.headers.slice();
        if (idxHeaders.length > 0) {
          const idxIndices = idxHeaders.map(h => projected.headers.indexOf(h));
          const idxRows = projected.rows.map(row => idxIndices.map(i => row[i] ?? null));
          const idxTable = renderMarkdownTable(idxHeaders, idxRows);
          const idxTpl = cfg.extraIndexInjectionTemplate.trim();
          const idxContent = idxTpl
            ? applyTemplate(idxTpl, {
                sheetName: sheet.name,
                entryName: '纪要索引',
                headers: idxHeaders.join(' | '),
                table: idxTable,
                content: idxTable,
              })
            : idxTable;
          drafts.push({
            comment: `${isoPrefix}TavernDB-ACU-CustomExport-纪要索引`,
            content: idxContent,
            keys: [],
            secondaryKeys: [],
            constant: true,
            enabled: options?.outlineEntryEnabled === true,
            selective: false,
            order: idxPlacement.order,
            position: idxPlacement.position,
            depth: idxPlacement.depth,
            preventRecursion,
            excludeRecursion: preventRecursion,
            raw: {
              udbManaged: true,
              udbRole: 'extra_index',
              udbSheetUid: sheet.uid,
              udbSheetName: sheet.name,
              udbIsolationKey: normalizedIso,
            },
          });
        }
      }
      return drafts;
    }

    // Special 3: Important Persons table (`PersonsHeader` / `重要人物条目N` / `ImportantPersonsIndex`)
    if (isImportantPersonsTableSheet(sheet)) {
      const entryPlacement = resolveFixedPlacement(cfg.fixedEntryPlacement, fixedDefaults, 'entry');
      const indexPlacement = resolveFixedPlacement(cfg.fixedIndexPlacement, fixedDefaults, 'index');
      const nameColIdx = projected.headers.indexOf('姓名') !== -1
        ? projected.headers.indexOf('姓名')
        : projected.headers.indexOf('角色名');
      if (nameColIdx < 0) {
        this.logger.error('Cannot find "姓名" or "角色名" column in 重要人物表. Cannot process person entries.', sheet.name);
        return drafts;
      }

      const personNames: string[] = [];
      const rowDrafts: WorldbookEntryDraft[] = [];

      for (let i = 0; i < projected.rows.length; i += 1) {
        const row = projected.rows[i]!;
        const rawName = formatCell(row[nameColIdx]).trim();
        const keys = buildPersonNameKeywords(rawName);
        if (keys.length === 0) continue;
        personNames.push(rawName);

        const defaultContent = `| ${projected.headers.map((_, idx) => formatCell(row[idx])).join(' | ')} |`;
        const content = template
          ? applyTemplate(template, {
              sheetName: sheet.name,
              entryName: baseEntryName,
              rowId: projected.rowIds[i] ?? String(i + 1),
              headers: projected.headers.join(' | '),
              row: defaultContent,
              content: defaultContent,
              table: renderMarkdownTable(projected.headers, [row]),
            }, this.logger)
          : defaultContent;
        rowDrafts.push({
          comment: `${isoPrefix}重要人物条目${i + 1}`,
          content,
          keys,
          secondaryKeys: [],
          constant: false,
          enabled: true,
          selective: false,
          // All person rows share one order (legacy 3-deep group).
          order: entryPlacement.order,
          position: entryPlacement.position,
          depth: entryPlacement.depth,
          preventRecursion,
          excludeRecursion: preventRecursion,
          raw: {
            udbManaged: true,
            udbRole: 'row',
            udbSheetUid: sheet.uid,
            udbSheetName: sheet.name,
            udbIsolationKey: normalizedIso,
            udbRowId: projected.rowIds[i] ?? String(i + 1),
          },
        });
      }

      // Legacy 3-deep aligned group: PersonsHeader / person rows (shared
      // order) / PersonsIndex occupy one consecutive block of 3 orders.
      if (injectMainIntoWorldbook && rowDrafts.length > 0) {
        const headerContent = `# ${sheet.name}\n\n| ${projected.headers.join(' | ')} |\n|${projected.headers.map(() => '---').join('|')}|`;
        drafts.push({
          comment: `${isoPrefix}TavernDB-ACU-PersonsHeader`,
          content: headerContent,
          keys: [`${isoPrefix}TavernDB-ACU-PersonsHeader-Key`],
          secondaryKeys: [],
          constant: true,
          enabled: true,
          selective: false,
          order: Math.max(1, entryPlacement.order - 1),
          position: entryPlacement.position,
          depth: entryPlacement.depth,
          preventRecursion,
          excludeRecursion: preventRecursion,
          raw: {
            udbManaged: true,
            udbRole: 'persons_header',
            udbSheetUid: sheet.uid,
            udbSheetName: sheet.name,
            udbIsolationKey: normalizedIso,
          },
        });
        drafts.push(...rowDrafts);
      }
      if (personNames.length > 0) {
        const indexContent =
          `# 以下是之前剧情中登场过的角色\n\n| ${projected.headers[nameColIdx]} |\n|---|\n` +
          personNames.map(name => `| ${name} |`).join('\n');
        drafts.push({
          comment: `${isoPrefix}TavernDB-ACU-ImportantPersonsIndex`,
          content: indexContent,
          keys: [`${isoPrefix}TavernDB-ACU-ImportantPersonsIndex-Key`],
          secondaryKeys: [],
          constant: true,
          enabled: true,
          selective: false,
          order: injectMainIntoWorldbook && rowDrafts.length > 0
            ? entryPlacement.order + 1
            : indexPlacement.order,
          position: indexPlacement.position,
          depth: indexPlacement.depth,
          preventRecursion,
          excludeRecursion: preventRecursion,
          raw: {
            udbManaged: true,
            udbRole: 'persons_index',
            udbSheetUid: sheet.uid,
            udbSheetName: sheet.name,
            udbIsolationKey: normalizedIso,
          },
        });
      }
      return drafts;
    }

    if (injectMainIntoWorldbook && cfg.splitByRow) {
      const usedRowLabels = new Set<string>();
      for (let i = 0; i < projected.rows.length; i += 1) {
        const row = projected.rows[i]!;
        const rowId = projected.rowIds[i] ?? String(i + 1);
        const firstCell = formatCell(row[0]).trim();
        let rowLabel = firstCell || rowId;
        if (usedRowLabels.has(rowLabel)) {
          rowLabel = `${rowLabel}-${rowId}`;
        }
        usedRowLabels.add(rowLabel);

        const defaultContent = renderRowDetail(projected.headers, row);
        let content = defaultContent;
        if (template) {
          const vars: Record<string, string> = {
            sheetName: sheet.name,
            entryName: baseEntryName,
            rowId,
            headers: projected.headers.join(' | '),
            row: defaultContent,
            content: defaultContent,
            table: renderMarkdownTable(projected.headers, [row]),
          };
          for (let c = 0; c < projected.headers.length; c += 1) {
            const colName = projected.headers[c]!;
            vars[colName] = formatCell(row[c]);
          }
          content = applyTemplate(template, vars, this.logger);
        }

        // P0-17 (legacy `injection-engine-custom.ts` row-wise export): a
        // configured keyword that names a column header (e.g. `"编码索引"`)
        // resolves per-row from that row's cell value (`AM0001`, splitting
        // comma/Chinese-comma separated values); any other keyword is kept
        // literally. Copying the header name onto every row made AM-code
        // triggering impossible.
        let keys: string[];
        if (configuredKeywords.length > 0) {
          const resolvedKeys: string[] = [];
          const seenKeys = new Set<string>();
          const pushKey = (key: string): void => {
            if (!key || seenKeys.has(key)) return;
            seenKeys.add(key);
            resolvedKeys.push(key);
          };
          for (const keyword of configuredKeywords) {
            const colIdx = projected.headers.indexOf(keyword);
            if (colIdx >= 0) {
              for (const cellKey of splitKeywordsByComma(formatCell(row[colIdx]))) {
                pushKey(cellKey);
              }
            } else {
              pushKey(keyword);
            }
          }
          keys = resolvedKeys;
        } else if (!constant && firstCell) {
          keys = [firstCell];
        } else {
          keys = [];
        }
        // Legacy: keyword entries with no resolvable keys are skipped.
        if ((entryType === 'keyword' || entryType === 'selective') && keys.length === 0) {
          continue;
        }

        drafts.push({
          comment: `${prefix}${baseEntryName}-${rowLabel}`,
          content,
          keys,
          secondaryKeys: [],
          constant,
          enabled: true,
          selective,
          order: mainPlacement.order + i,
          position: mainPlacement.position,
          depth: mainPlacement.depth,
          preventRecursion,
          excludeRecursion: preventRecursion,
          raw: {
            udbManaged: true,
            udbRole: 'row',
            udbSheetUid: sheet.uid,
            udbSheetName: sheet.name,
            udbIsolationKey: normalizedIso,
            udbRowId: rowId,
          },
        });
      }
    } else if (injectMainIntoWorldbook) {
      const tableText = renderMarkdownTable(projected.headers, projected.rows);
      const content = template
        ? applyTemplate(template, {
            sheetName: sheet.name,
            entryName: baseEntryName,
            headers: projected.headers.join(' | '),
            table: tableText,
            content: tableText,
          }, this.logger)
        : tableText;

      drafts.push({
        comment: `${prefix}${baseEntryName}`,
        content,
        keys: configuredKeywords.slice(),
        secondaryKeys: [],
        constant,
        enabled: true,
        selective,
        order: mainPlacement.order,
        position: mainPlacement.position,
        depth: mainPlacement.depth,
        preventRecursion,
        excludeRecursion: preventRecursion,
        raw: {
          udbManaged: true,
          udbRole: 'table',
          udbSheetUid: sheet.uid,
          udbSheetName: sheet.name,
          udbIsolationKey: normalizedIso,
        },
      });
    }

    if (cfg.extraIndexEnabled) {
      // Legacy default (`d681465c` buildDefaultExportConfig): `${tableName}-索引`
      // when the configured extra-index entry name is empty.
      const indexEntryName = cfg.extraIndexEntryName.trim()
        || `${sheet.name.trim() || baseEntryName}-索引`;
      const requestedCols = cfg.extraIndexColumns
        .map(c => c.trim())
        .filter(c => c.length > 0 && c !== 'row_id');

      const indexIndices: number[] = [];
      const indexHeaders: string[] = [];

      if (requestedCols.length > 0) {
        const headerToIdx = new Map<string, number>();
        for (let i = 0; i < projected.headers.length; i += 1) {
          headerToIdx.set(projected.headers[i]!, i);
        }
        for (const col of requestedCols) {
          const idx = headerToIdx.get(col);
          if (idx !== undefined) {
            indexIndices.push(idx);
            indexHeaders.push(col);
          }
        }
      } else {
        for (let i = 0; i < projected.headers.length; i += 1) {
          indexIndices.push(i);
          indexHeaders.push(projected.headers[i]!);
        }
      }

      if (indexHeaders.length > 0) {
        const indexRows = projected.rows.map(row => indexIndices.map(idx => row[idx] ?? null));
        const indexTable = renderMarkdownTable(indexHeaders, indexRows);
        const indexTemplate = cfg.extraIndexInjectionTemplate.trim();
        const indexContent = indexTemplate
          ? applyTemplate(indexTemplate, {
              sheetName: sheet.name,
              entryName: indexEntryName,
              headers: indexHeaders.join(' | '),
              table: indexTable,
              content: indexTable,
            }, this.logger)
          : indexTable;
        const indexPlacement = normalizePlacement(
          cfg.extraIndexPlacement,
          isGlobalTable ? fixedDefaults.index : DEFAULT_EXTRA_INDEX_PLACEMENT,
        );
        // P0-17: align the summary-index entry name with legacy recognition
        // (`isSummaryIndexEntry` / crossfire lookup require the
        // `TavernDB-ACU-CustomExport-纪要索引` form, not `TavernDB-ACU-纪要索引`).
        const indexComment = indexEntryName === '纪要索引' || indexEntryName === 'CustomExport-纪要索引'
          ? `${isoPrefix}TavernDB-ACU-CustomExport-纪要索引`
          : `${prefix}${indexEntryName}`;

        drafts.push({
          comment: indexComment,
          content: indexContent,
          keys: [],
          secondaryKeys: [],
          constant: true,
          enabled: true,
          selective: false,
          order: indexPlacement.order,
          position: indexPlacement.position,
          depth: indexPlacement.depth,
          preventRecursion,
          excludeRecursion: preventRecursion,
          raw: {
            udbManaged: true,
            udbRole: 'extra_index',
            udbSheetUid: sheet.uid,
            udbSheetName: sheet.name,
            udbIsolationKey: normalizedIso,
          },
        });
      }
    }

    return drafts;
  }

  /**
   * Allocates the first unused integer order >= `preferred`, reserving it in `usedOrders`.
   */
  allocOrder(usedOrders: Set<number>, preferred: number): number {
    let candidate = Number.isFinite(preferred) ? Math.floor(preferred) : DEFAULT_ORDER;
    while (usedOrders.has(candidate)) {
      candidate += 1;
    }
    usedOrders.add(candidate);
    return candidate;
  }

  /**
   * Allocates a contiguous unused block of `count` integer orders starting at or
   * after `preferredStart`, reserving the full block in `usedOrders`.
   */
  allocConsecutiveOrderBlock(usedOrders: Set<number>, preferredStart: number, count: number): number {
    const startBase = Number.isFinite(preferredStart) ? Math.floor(preferredStart) : DEFAULT_ORDER;
    const blockSize = Math.max(0, Math.floor(count));
    if (blockSize === 0) return startBase;

    let start = startBase;
    while (true) {
      let conflict = false;
      for (let offset = 0; offset < blockSize; offset += 1) {
        if (usedOrders.has(start + offset)) {
          conflict = true;
          start += offset + 1;
          break;
        }
      }
      if (!conflict) {
        for (let offset = 0; offset < blockSize; offset += 1) {
          usedOrders.add(start + offset);
        }
        return start;
      }
    }
  }

  /**
   * Diff-syncs all exportable sheets in `catalog` into `targetBook`.
   * Creates missing entries, updates changed entries, deletes stale DB-generated
   * entries in the same isolation scope, and never touches non-DB user entries.
   */
  async syncCatalogToWorldbook(
    catalog: TableCatalog,
    targetBook: string,
    options?: {
      isolationKey?: string;
      suppressInGreeting?: boolean;
      outlineEntryEnabled?: boolean;
      hiddenChronicleRowIds?: readonly string[];
      includeCombinedReadableExport?: boolean;
    },
  ): Promise<WorldbookSyncResult> {
    if (!this.host.isWorldbookAvailable()) {
      return {
        ok: false,
        targetBook,
        created: 0,
        updated: 0,
        deleted: 0,
        skippedReason: 'worldbook_unavailable',
      };
    }

    const rawBookName = await this.host.resolveRawWorldbookName(targetBook);
    if (!rawBookName) {
      return {
        ok: false,
        targetBook,
        created: 0,
        updated: 0,
        deleted: 0,
        skippedReason: 'worldbook_not_found',
      };
    }

    // Isolation matching: an omitted key means the current/default slot
    // (`''`), never "all slots"; only an explicit `'*'` matches every slot.
    const matchAllIsolation = options?.isolationKey?.trim() === '*';
    const isolationKey = matchAllIsolation ? '' : options?.isolationKey;
    const matchIsolationKey: string | undefined = matchAllIsolation
      ? undefined
      : (isolationKey ?? '').trim();
    const suppressInGreeting = Boolean(options?.suppressInGreeting);
    const effectiveCatalog =
      options?.hiddenChronicleRowIds && options.hiddenChronicleRowIds.length > 0
        ? filterFlightModeHiddenRows(catalog, options.hiddenChronicleRowIds)
        : catalog;

    const existingEntries = await this.host.getWorldbookEntries(rawBookName);
    const managedByComment = new Map<string, WorldbookEntryRecord>();
    const staleManagedEntries: WorldbookEntryRecord[] = [];
    const usedOrders = new Set<number>();

    for (const entry of existingEntries) {
      // Protected Agent-internal entries are DB-owned for recognition, but
      // table sync must never treat them as stale table entries or delete
      // them; reserving their orders (else-branch) also avoids collisions.
      if (!isProtectedAgentEntry(entry) && isDatabaseGeneratedEntry(entry, matchIsolationKey)) {
        if (!managedByComment.has(entry.comment)) {
          managedByComment.set(entry.comment, entry);
        } else {
          // Duplicate managed entry with identical comment -> treat as stale.
          staleManagedEntries.push(entry);
        }
      } else if (Number.isFinite(entry.order)) {
        usedOrders.add(Math.floor(entry.order));
      }
    }

    const desiredEntries: WorldbookEntryDraft[] = [];
    const combinedSections: string[] = [];
    // PW-33: legacy pipeline always maintained the global readable table +
    // wrapper trio on sync; only an explicit `false` opts out.
    const includeCombinedReadableExport = options?.includeCombinedReadableExport !== false;

    for (const { sheet } of getSortedSheets(effectiveCatalog)) {
      const sheetDrafts = this.renderSheetEntries(sheet, isolationKey, {
        outlineEntryEnabled: options?.outlineEntryEnabled,
      });

      if (
        includeCombinedReadableExport &&
        !isOutlineTableSheet(sheet) &&
        !isSummaryTableSheet(sheet) &&
        !isImportantPersonsTableSheet(sheet) &&
        sheet.exportConfig.injectIntoWorldbook !== false
      ) {
        const projected = this.projectSheetForWorldbook(sheet);
        if (projected.rows.length > 0) {
          combinedSections.push(`## ${sheet.name}\n${renderMarkdownTable(projected.headers, projected.rows)}`);
        }
      }

      if (sheetDrafts.length === 0) continue;

      const rowDrafts = sheetDrafts.filter(d => d.raw.udbRole === 'row');
      const otherDrafts = sheetDrafts.filter(d => d.raw.udbRole !== 'row');
      const memoryDrafts = otherDrafts.filter(
        d => d.raw.udbRole === 'memory_start' || d.raw.udbRole === 'memory_end',
      );
      const personsGroupDrafts = otherDrafts.filter(
        d => d.raw.udbRole === 'persons_header' || d.raw.udbRole === 'persons_index',
      );

      if (isSummaryTableSheet(sheet) && rowDrafts.length > 0 && memoryDrafts.length > 0) {
        // 3-deep group: MemoryStart / all summary rows (shared) / MemoryEnd.
        const dataOrder = rowDrafts[0]!.order;
        const blockStart = this.allocConsecutiveOrderBlock(
          usedOrders,
          Math.max(1, dataOrder - 1),
          3,
        );
        for (const draft of memoryDrafts) {
          draft.order = draft.raw.udbRole === 'memory_start' ? blockStart : blockStart + 2;
          if (suppressInGreeting) draft.enabled = false;
        }
        const memoryStartDraft = memoryDrafts.find(d => d.raw.udbRole === 'memory_start');
        const memoryEndDraft = memoryDrafts.find(d => d.raw.udbRole === 'memory_end');
        if (memoryStartDraft) desiredEntries.push(memoryStartDraft);
        for (const draft of rowDrafts) {
          draft.order = blockStart + 1;
          if (suppressInGreeting) draft.enabled = false;
          desiredEntries.push(draft);
        }
        if (memoryEndDraft) desiredEntries.push(memoryEndDraft);
        for (const draft of otherDrafts) {
          if (memoryDrafts.includes(draft)) continue;
          draft.order = this.allocOrder(usedOrders, draft.order);
          if (suppressInGreeting) draft.enabled = false;
          desiredEntries.push(draft);
        }
        continue;
      }

      if (isImportantPersonsTableSheet(sheet) && rowDrafts.length > 0 && personsGroupDrafts.length > 0) {
        // 3-deep group: PersonsHeader / all person rows (shared) / PersonsIndex.
        const headerDraft = personsGroupDrafts.find(d => d.raw.udbRole === 'persons_header');
        const preferredStart = headerDraft?.order ?? Math.max(1, rowDrafts[0]!.order - 1);
        const blockStart = this.allocConsecutiveOrderBlock(usedOrders, preferredStart, 3);
        for (const draft of personsGroupDrafts) {
          draft.order = draft.raw.udbRole === 'persons_header' ? blockStart : blockStart + 2;
          if (suppressInGreeting) draft.enabled = false;
        }
        const personsHeaderDraft = personsGroupDrafts.find(d => d.raw.udbRole === 'persons_header');
        const personsIndexDraft = personsGroupDrafts.find(d => d.raw.udbRole === 'persons_index');
        if (personsHeaderDraft) desiredEntries.push(personsHeaderDraft);
        for (const draft of rowDrafts) {
          draft.order = blockStart + 1;
          if (suppressInGreeting) draft.enabled = false;
          desiredEntries.push(draft);
        }
        if (personsIndexDraft) desiredEntries.push(personsIndexDraft);
        continue;
      }

      if (rowDrafts.length > 0) {
        const preferredStart = rowDrafts[0]!.order;
        const blockStart = this.allocConsecutiveOrderBlock(usedOrders, preferredStart, rowDrafts.length);
        for (let i = 0; i < rowDrafts.length; i += 1) {
          const draft = rowDrafts[i]!;
          draft.order = blockStart + i;
          if (suppressInGreeting) draft.enabled = false;
          desiredEntries.push(draft);
        }
      }

      for (const draft of otherDrafts) {
        draft.order = this.allocOrder(usedOrders, draft.order);
        if (suppressInGreeting) draft.enabled = false;
        desiredEntries.push(draft);
      }
    }

    if (includeCombinedReadableExport && combinedSections.length > 0) {
      const isoPrefix = buildIsolationPrefix(isolationKey);
      const normalizedIso = (isolationKey ?? '').trim();
      const readablePlacement = normalizePlacement(
        effectiveCatalog.mate.globalInjectionConfig?.readableEntryPlacement,
        LEGACY_GLOBAL_READABLE_ENTRY_PLACEMENT,
      );
      const wrapperPlacement = normalizePlacement(
        effectiveCatalog.mate.globalInjectionConfig?.wrapperPlacement,
        LEGACY_GLOBAL_WRAPPER_PLACEMENT,
      );
      const wrapperStartOrder = this.allocConsecutiveOrderBlock(usedOrders, wrapperPlacement.order, 3);

      desiredEntries.push({
        comment: `${isoPrefix}TavernDB-ACU-WrapperStart`,
        content: '<tableData>',
        keys: [],
        secondaryKeys: [],
        constant: true,
        enabled: !suppressInGreeting,
        selective: false,
        order: wrapperStartOrder,
        position: wrapperPlacement.position,
        depth: wrapperPlacement.depth,
        preventRecursion: true,
        excludeRecursion: true,
        raw: { udbManaged: true, udbRole: 'wrapper_start', udbIsolationKey: normalizedIso },
      });
      desiredEntries.push({
        comment: `${isoPrefix}TavernDB-ACU-ReadableDataTable`,
        content: combinedSections.join('\n\n'),
        keys: [],
        secondaryKeys: [],
        constant: true,
        enabled: !suppressInGreeting,
        selective: false,
        order: wrapperStartOrder + 1,
        position: readablePlacement.position,
        depth: readablePlacement.depth,
        preventRecursion: true,
        excludeRecursion: true,
        raw: { udbManaged: true, udbRole: 'readable_table', udbIsolationKey: normalizedIso },
      });
      desiredEntries.push({
        comment: `${isoPrefix}TavernDB-ACU-WrapperEnd`,
        content: '</tableData>',
        keys: [],
        secondaryKeys: [],
        constant: true,
        enabled: !suppressInGreeting,
        selective: false,
        order: wrapperStartOrder + 2,
        position: wrapperPlacement.position,
        depth: wrapperPlacement.depth,
        preventRecursion: true,
        excludeRecursion: true,
        raw: { udbManaged: true, udbRole: 'wrapper_end', udbIsolationKey: normalizedIso },
      });
    }

    const seenDesiredComments = new Set<string>();
    const toUpdate: WorldbookEntryRecord[] = [];
    const toCreate: WorldbookEntryDraft[] = [];
    const toDelete: (number | string)[] = staleManagedEntries.map(e => e.uid);

    for (const draft of desiredEntries) {
      if (seenDesiredComments.has(draft.comment)) continue;
      seenDesiredComments.add(draft.comment);

      const existing = managedByComment.get(draft.comment);
      if (existing) {
        if (hasEntryChanged(existing, draft)) {
          toUpdate.push({
            ...existing,
            content: draft.content,
            keys: draft.keys.slice(),
            secondaryKeys: draft.secondaryKeys.slice(),
            constant: draft.constant,
            enabled: draft.enabled,
            selective: draft.selective,
            order: draft.order,
            position: draft.position,
            depth: draft.depth,
            preventRecursion: draft.preventRecursion,
            excludeRecursion: draft.excludeRecursion,
            raw: { ...(existing.raw ?? {}), ...draft.raw },
          });
        }
      } else {
        toCreate.push(draft);
      }
    }

    for (const [comment, existing] of managedByComment.entries()) {
      if (!seenDesiredComments.has(comment)) {
        toDelete.push(existing.uid);
      }
    }

    let ok = true;
    if (toUpdate.length > 0) {
      const updatedOk = await this.host.setWorldbookEntries(rawBookName, toUpdate);
      if (!updatedOk) {
        ok = false;
        this.logger.warn('[worldbook] Failed updating generated entries in', rawBookName);
      }
    }
    if (toCreate.length > 0) {
      const createdOk = await this.host.createWorldbookEntries(rawBookName, toCreate);
      if (!createdOk) {
        ok = false;
        this.logger.warn('[worldbook] Failed creating generated entries in', rawBookName);
      }
    }
    if (toDelete.length > 0) {
      const deletedOk = await this.host.deleteWorldbookEntries(rawBookName, toDelete);
      if (!deletedOk) {
        ok = false;
        this.logger.warn('[worldbook] Failed deleting stale generated entries in', rawBookName);
      }
    }

    return {
      ok,
      targetBook: rawBookName,
      created: toCreate.length,
      updated: toUpdate.length,
      deleted: toDelete.length,
    };
  }

  /**
   * Deletes all DB-generated entries (optionally scoped to `isolationKey`) from
   * `targetBook`, leaving non-DB user entries untouched. An omitted key means
   * the current/default slot (`''`); only an explicit `'*'` deletes across
   * every isolation slot. Protected Agent-internal entries are deleted too
   * (this is the explicit cleanup path — unlike table sync, which preserves
   * them), subject to the same isolation scoping.
   */
  async deleteAllGeneratedEntries(targetBook: string, isolationKey?: string): Promise<number> {
    if (!this.host.isWorldbookAvailable()) return 0;

    const rawBookName = await this.host.resolveRawWorldbookName(targetBook);
    if (!rawBookName) return 0;

    const matchAllIsolation = isolationKey?.trim() === '*';
    const matchIsolationKey: string | undefined = matchAllIsolation
      ? undefined
      : (isolationKey ?? '').trim();
    const isProtectedInScope = (entry: WorldbookEntryRecord): boolean => {
      if (!isProtectedAgentEntry(entry)) return false;
      if (matchIsolationKey === undefined) return true;
      const { isolationKey: parsedIso } = stripIsolationPrefix(entry.comment.trim());
      if (parsedIso !== null) return parsedIso === matchIsolationKey;
      if (entry.comment.trim().startsWith(`TavernDB-ACU-${matchIsolationKey}-`)) return true;
      return matchIsolationKey.length === 0;
    };

    const entries = await this.host.getWorldbookEntries(rawBookName);
    const uids = entries
      .filter(entry => isDatabaseGeneratedEntry(entry, matchIsolationKey) || isProtectedInScope(entry))
      .map(entry => entry.uid);

    if (uids.length === 0) return 0;

    const ok = await this.host.deleteWorldbookEntries(rawBookName, uids);
    if (!ok) {
      this.logger.warn('[worldbook] Failed deleting generated entries in', rawBookName);
      return 0;
    }
    return uids.length;
  }
}
