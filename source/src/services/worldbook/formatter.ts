/**
 * Pure worldbook content formatting: visible-column projection, global readable
 * Markdown, outline/summary/persons plans, and custom export artifact plans.
 *
 * Emits structured artifacts only; comment prefixes, placement and order
 * allocation belong to `injection-engine.ts`.
 */

import {
  CHRONICLE_TABLE_NAME,
  OUTLINE_TABLE_NAME,
  SUMMARY_TABLE_NAME,
} from '../../core/constants';
import type { WorldbookEntryType } from '../../core/types/host';
import {
  getTableSheets,
  type PlacementConfig,
  type SheetExportConfig,
  type TableDatabase,
  type TableRow,
  type TableSheet,
} from '../../core/types/table';

// ─── Compatibility literals ─────────────────────────────────────────────────

export const IMPORTANT_PERSONS_TABLE_NAME = '重要人物表';
export const GLOBAL_DATA_TABLE_NAMES = ['全局数据表', '全局表'] as const;
export const SUMMARY_INDEX_ENTRY_NAME = '纪要索引';
export const DATABASE_EMPTY_SENTINEL = '数据库为空。';

export const OUTLINE_CONTENT_START_TAG = '<剧情大纲编码索引>';
export const OUTLINE_CONTENT_END_TAG = '</剧情大纲编码索引>';
export const DATA_WRAPPER_START_TAG = '<最新数据与记录>';
export const DATA_WRAPPER_END_TAG = '</最新数据与记录>';
export const MEMORY_WRAPPER_START_TAG = '<过往记忆>';
export const MEMORY_WRAPPER_END_TAG = '</过往记忆>';

export const WRAPPER_START_CONTENT = `${DATA_WRAPPER_START_TAG}\n以下是在这个时间点，当前场景下剧情相关的最新数据与记录，你在进行剧情分析时必须以此最新的数据为准，以下数据与记录的优先级高于其他任何背景设定：\n\n`;
export const WRAPPER_END_CONTENT = DATA_WRAPPER_END_TAG;
export const MEMORY_START_PREFIX = `${MEMORY_WRAPPER_START_TAG}\n\n以下是你回忆起的跟当前剧情有关的过往的记忆，你要特地注意该记忆所标注的时间，以及分析与当前剧情的相关性，完美地将其融入本轮的剧情编写中：\n\n`;
export const MEMORY_END_CONTENT = MEMORY_WRAPPER_END_TAG;
export const PERSONS_INDEX_TITLE = '# 以下是之前剧情中登场过的角色';

export { CHRONICLE_TABLE_NAME };

// ─── Column projection ──────────────────────────────────────────────────────

export interface ProjectedColumn {
  sourceIndex: number;
  header: string;
  physicalName: string;
  hidden: boolean;
}

interface ParsedDdlColumn {
  sqlName: string;
}

function stripSqlComments(source: string): string {
  let result = '';
  let quote: string | null = null;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      result += char;
      if (char === quote) {
        // Doubled quotes inside SQL identifiers/strings are literal characters.
        if (quote !== ']' && source[index + 1] === quote) {
          result += source[index + 1];
          index += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === '"' || char === '`' || char === "'") {
      quote = char;
      result += char;
      continue;
    }
    if (char === '[') {
      quote = ']';
      result += char;
      continue;
    }
    if (char === '-' && source[index + 1] === '-') {
      while (index < source.length && source[index] !== '\n') index += 1;
      result += '\n';
      continue;
    }
    if (char === '/' && source[index + 1] === '*') {
      index += 2;
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) index += 1;
      index += 1;
      result += ' ';
      continue;
    }
    result += char;
  }
  return result;
}

function parseDdlColumns(ddl: string): ParsedDdlColumn[] {
  const source = stripSqlComments(String(ddl || ''));
  if (!source.trim()) return [];
  const tableMatch = source.match(
    /create\s+table\s+(?:if\s+not\s+exists\s+)?(?:(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[\w$]+)\s*\.\s*)?(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[\w$]+)\s*\(/i,
  );
  if (!tableMatch || tableMatch.index === undefined) return [];
  const start = tableMatch.index + tableMatch[0].length;
  let depth = 1;
  let quote: string | null = null;
  let end = -1;
  for (let index = start; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === '`' || char === "'") {
      quote = char;
    } else if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
      if (depth === 0) {
        end = index;
        break;
      }
    }
  }
  if (end < 0) return [];
  const body = source.slice(start, end);
  const parts: string[] = [];
  let current = '';
  let innerDepth = 0;
  let innerQuote: string | null = null;
  for (const char of body) {
    if (innerQuote) {
      current += char;
      if (char === innerQuote) innerQuote = null;
      continue;
    }
    if (char === '"' || char === '`' || char === "'") {
      innerQuote = char;
      current += char;
    } else if (char === '(') {
      innerDepth += 1;
      current += char;
    } else if (char === ')') {
      innerDepth -= 1;
      current += char;
    } else if (char === ',' && innerDepth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  if (current.trim()) parts.push(current);

  const columns: ParsedDdlColumn[] = [];
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) continue;
    if (/^(?:primary|unique|check|foreign|constraint)\b/i.test(part)) continue;
    const identifier = part.match(/^(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([^\s(]+))/);
    const name = identifier ? (identifier[1] || identifier[2] || identifier[3] || identifier[4] || '') : '';
    if (name) columns.push({ sqlName: name });
  }
  return columns;
}

export function getSheetColumnProjection(
  sheet: Pick<TableSheet, 'content' | 'sourceData'> | null | undefined,
): { columns: ProjectedColumn[]; visibleColumns: ProjectedColumn[] } {
  const headers = Array.isArray(sheet?.content?.[0])
    ? (sheet!.content[0] as TableRow).map((value) => String(value ?? ''))
    : [];
  const ddlColumns = parseDdlColumns(String(sheet?.sourceData?.ddl || ''));
  const rawHidden = sheet?.sourceData?.hiddenPhysicalColumns;
  if (rawHidden !== undefined && !Array.isArray(rawHidden)) {
    throw new Error('hiddenPhysicalColumns 必须是 physical column 字符串数组。');
  }
  const hidden = (rawHidden || []).map((value) => String(value ?? '').trim()).filter(Boolean);
  const hiddenCanonical = hidden.map((value) => value.toLowerCase());
  if (new Set(hiddenCanonical).size !== hiddenCanonical.length) {
    throw new Error('hiddenPhysicalColumns 包含大小写不敏感的重复 physical column。');
  }
  if (hiddenCanonical.includes('row_id')) throw new Error('row_id 不允许隐藏。');

  const canMapByIndex = ddlColumns.length === headers.length;
  const physicalNames = canMapByIndex ? ddlColumns.map((column) => column.sqlName) : headers;
  const physicalCanonical = new Set([
    ...physicalNames.map((value) => value.toLowerCase()),
    ...(canMapByIndex ? [] : ddlColumns.map((column) => column.sqlName.toLowerCase())),
  ]);
  const unknown = hidden.filter((value) => !physicalCanonical.has(value.toLowerCase()));
  if (unknown.length > 0) {
    throw new Error(`hiddenPhysicalColumns 指向不存在的 physical column「${unknown.join('、')}」。`);
  }
  const hiddenSet = new Set(hiddenCanonical);
  const columns = headers.map((header, sourceIndex): ProjectedColumn => {
    const physicalName = physicalNames[sourceIndex] || header;
    const ddlName = canMapByIndex ? '' : (ddlColumns[sourceIndex]?.sqlName || '');
    const isHidden = hiddenSet.has(physicalName.toLowerCase())
      || (!!ddlName && hiddenSet.has(ddlName.toLowerCase()))
      || (!!header && hiddenSet.has(header.toLowerCase()));
    return { sourceIndex, header, physicalName, hidden: isHidden };
  });
  return { columns, visibleColumns: columns.filter((column) => !column.hidden) };
}

export interface ProjectedSheetRows {
  headers: string[];
  rows: string[][];
  /** Raw row arrays (unprojected) aligned with `rows`. */
  sourceRows: TableRow[];
}

function formatCell(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

/** Projects all data rows onto visible columns excluding `row_id` (sourceIndex 0). */
export function projectSheetRows(sheet: Pick<TableSheet, 'content' | 'sourceData'>): ProjectedSheetRows {
  const visible = getSheetColumnProjection(sheet).visibleColumns.filter((column) => column.sourceIndex > 0);
  const headers = visible.map((column) => column.header);
  const sourceRows = Array.isArray(sheet.content) ? sheet.content.slice(1) : [];
  const rows = sourceRows.map((row) => visible.map((column) => formatCell(Array.isArray(row) ? row[column.sourceIndex] : '')));
  return { headers, rows, sourceRows };
}

/** True when any visible cell (hidden columns and `row_id` excluded) is non-empty. */
export function hasNonEmptyVisibleCell(sheet: Pick<TableSheet, 'content' | 'sourceData'> | null | undefined): boolean {
  if (!sheet || !Array.isArray(sheet.content) || sheet.content.length <= 1) return false;
  let visibleColumns: ProjectedColumn[];
  try {
    visibleColumns = getSheetColumnProjection(sheet).visibleColumns.filter((column) => column.sourceIndex > 0);
  } catch {
    return false;
  }
  for (let rowIndex = 1; rowIndex < sheet.content.length; rowIndex += 1) {
    const row = sheet.content[rowIndex];
    if (!Array.isArray(row)) continue;
    for (const column of visibleColumns) {
      const cell = row[column.sourceIndex];
      if (cell === null || cell === undefined) continue;
      if (typeof cell === 'string') {
        if (cell.trim() !== '') return true;
      } else if (typeof cell === 'number') {
        if (!Number.isNaN(cell)) return true;
      } else {
        return true;
      }
    }
  }
  return false;
}

export function hasAnyNonEmptyVisibleCell(database: TableDatabase | Record<string, unknown> | null | undefined): boolean {
  return getTableSheets(database).some(({ sheet }) => hasNonEmptyVisibleCell(sheet));
}

// ─── Markdown helpers ───────────────────────────────────────────────────────

export function formatMarkdownTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  if (headers.length === 0) return '';
  const lines: string[] = [];
  lines.push(`| ${headers.join(' | ')} |`);
  lines.push(`|${headers.map(() => '---').join('|')}|`);
  for (const row of rows) {
    lines.push(`| ${row.map((cell) => formatCell(cell)).join(' | ')} |`);
  }
  return lines.join('\n');
}

export function splitKeywordsByComma(text: string): string[] {
  const raw = String(text ?? '').trim();
  if (!raw) return [];
  return raw.split(/[,，]/).map((keyword) => keyword.trim()).filter(Boolean);
}

// ─── Global readable database ───────────────────────────────────────────────

export interface FormattedDatabase {
  readableText: string;
  importantPersonsTable: TableSheet | null;
  summaryTable: TableSheet | null;
  outlineTable: TableSheet | null;
}

export interface ReadableFormatOptions {
  /** When true, non-empty `sqlInjectionTemplate` replaces a table body in global readable text. */
  sqliteMode?: boolean;
}

export function formatDatabaseReadable(
  database: TableDatabase | Record<string, unknown> | null | undefined,
  options: ReadableFormatOptions = {},
): FormattedDatabase {
  if (!database || typeof database !== 'object' || Array.isArray(database)) {
    return {
      readableText: DATABASE_EMPTY_SENTINEL,
      importantPersonsTable: null,
      summaryTable: null,
      outlineTable: null,
    };
  }

  let readableText = '';
  let importantPersonsTable: TableSheet | null = null;
  let summaryTable: TableSheet | null = null;
  let outlineTable: TableSheet | null = null;

  for (const { sheet } of getTableSheets(database)) {
    const name = String(sheet.name || '').trim();
    if (!name) continue;
    if (name === IMPORTANT_PERSONS_TABLE_NAME) {
      importantPersonsTable = sheet;
      continue;
    }
    if (name === SUMMARY_TABLE_NAME) {
      summaryTable = sheet;
      continue;
    }
    if (name === OUTLINE_TABLE_NAME) {
      outlineTable = sheet;
      continue;
    }

    const exportConfig = (sheet as { exportConfig?: Partial<SheetExportConfig> }).exportConfig;
    if (exportConfig) {
      if (exportConfig.enabled) continue;
      if (exportConfig.injectIntoWorldbook === false) continue;
    }

    const sqlTemplate = options.sqliteMode && typeof exportConfig?.sqlInjectionTemplate === 'string'
      ? exportConfig.sqlInjectionTemplate.trim()
      : '';
    if (sqlTemplate) {
      readableText += `${sqlTemplate}\n\n`;
      continue;
    }

    readableText += `# ${sheet.name}\n\n`;
    const { headers, rows } = projectSheetRows(sheet);
    if (headers.length > 0) {
      readableText += `| ${headers.join(' | ')} |\n`;
      readableText += `|${headers.map(() => '---').join('|')}|\n`;
    }
    for (const row of rows) {
      readableText += `| ${row.join(' | ')} |\n`;
    }
    readableText += '\n';
  }

  return { readableText, importantPersonsTable, summaryTable, outlineTable };
}

// ─── Specialized tables (outline / summary / persons) ───────────────────────

export function formatOutlineContent(table: TableSheet | null | undefined): string | null {
  if (!table || !Array.isArray(table.content) || table.content.length < 2) return null;
  const { headers, rows } = projectSheetRows(table);
  let content = `# ${table.name}\n\n`;
  if (headers.length > 0) {
    content += `| ${headers.join(' | ')} |\n`;
    content += `|${headers.map(() => '---').join('|')}|\n`;
  }
  for (const row of rows) {
    content += `| ${row.join(' | ')} |\n`;
  }
  return `${OUTLINE_CONTENT_START_TAG}\n\n${content.trim()}\n\n${OUTLINE_CONTENT_END_TAG}`;
}

export function formatSummaryHeaderContent(table: TableSheet | null | undefined): string {
  if (!table || !Array.isArray(table.content) || table.content.length === 0) return '';
  const { headers } = projectSheetRows(table);
  if (headers.length === 0) return '';
  return `# ${table.name}\n\n| ${headers.join(' | ')} |\n|${headers.map(() => '---').join('|')}|`;
}

export function formatMemoryStartContent(summaryHeaderContent: string): string {
  return MEMORY_START_PREFIX + (summaryHeaderContent ? `${summaryHeaderContent}\n\n` : '');
}

export interface SummaryRowPlan {
  /** 1-based entry index counting skipped rows. */
  commentIndex: number;
  content: string;
  keys: string[];
}

export function buildSummaryRowPlans(
  table: TableSheet | null | undefined,
): { headers: string[]; rows: SummaryRowPlan[] } {
  if (!table || !Array.isArray(table.content) || table.content.length <= 1) {
    return { headers: [], rows: [] };
  }
  const { headers, rows } = projectSheetRows(table);
  const keywordIndex = headers.indexOf('编码索引');
  if (keywordIndex === -1) {
    throw new Error('Cannot find "编码索引" column in 总结表. Cannot process summary entries.');
  }
  const plans: SummaryRowPlan[] = [];
  rows.forEach((row, index) => {
    const keys = splitKeywordsByComma(row[keywordIndex]);
    if (keys.length === 0) return;
    plans.push({
      commentIndex: index + 1,
      content: `| ${row.join(' | ')} |\n`,
      keys,
    });
  });
  return { headers, rows: plans };
}

export function buildPersonNameKeywords(rawName: string): string[] {
  const raw = String(rawName ?? '').trim();
  if (!raw) return [];
  const parts = splitKeywordsByComma(raw);
  const baseParts = parts.length > 0 ? parts : [raw];
  const keys: string[] = [];
  for (const part of baseParts) {
    if (!part) continue;
    keys.push(part);
    const bracketMatch = part.match(/^([^（(]+)[（(]/);
    if (bracketMatch) {
      const beforeBracket = bracketMatch[1].trim();
      if (beforeBracket && beforeBracket !== part) keys.push(beforeBracket);
    }
  }
  return [...new Set(keys)];
}

export interface PersonRowPlan {
  /** 1-based entry index counting skipped rows. */
  commentIndex: number;
  content: string;
  keys: string[];
  name: string;
}

export interface PersonsPlan {
  headers: string[];
  nameHeader: string;
  /** Number of projected data rows (including rows with an empty name). */
  rowCount: number;
  rows: PersonRowPlan[];
}

export function buildPersonRowPlans(table: TableSheet | null | undefined): PersonsPlan {
  if (!table || !Array.isArray(table.content) || table.content.length <= 1) {
    return { headers: [], nameHeader: '', rowCount: 0, rows: [] };
  }
  const { headers, rows } = projectSheetRows(table);
  const nameIndex = headers.indexOf('姓名') !== -1 ? headers.indexOf('姓名') : headers.indexOf('角色名');
  if (nameIndex === -1) {
    throw new Error('Cannot find "姓名" or "角色名" column in 重要人物表. Cannot process person entries.');
  }
  const plans: PersonRowPlan[] = [];
  rows.forEach((row, index) => {
    const name = row[nameIndex];
    if (!name) return;
    plans.push({
      commentIndex: index + 1,
      content: `| ${row.join(' | ')} |`,
      keys: buildPersonNameKeywords(name),
      name,
    });
  });
  return { headers, nameHeader: headers[nameIndex], rowCount: rows.length, rows: plans };
}

export function formatPersonsHeaderContent(table: TableSheet, headers: readonly string[]): string {
  return `# ${table.name}\n\n| ${headers.join(' | ')} |\n|${headers.map(() => '---').join('|')}|`;
}

export function formatPersonsIndexContent(nameHeader: string, names: readonly string[]): string {
  const headerLine = `| ${nameHeader} |\n|---|`;
  const rows = names.map((name) => `| ${name} |`).join('\n');
  return `${PERSONS_INDEX_TITLE}\n\n${headerLine}${rows ? `\n${rows}` : ''}`;
}

// ─── Custom export artifacts ────────────────────────────────────────────────

export type CustomExportRole = 'main' | 'row' | 'header' | 'wrapper_before' | 'wrapper_after' | 'index';

export interface CustomExportArtifact {
  role: CustomExportRole;
  /** Logical entry name (`entryName`, `entryName-1`, `entryName-表头`, extra index name...). */
  name: string;
  /** Base entry name persisted in external import markers. */
  markerEntryName: string;
  sheetKey: string;
  tableName: string;
  content: string;
  keys: string[];
  type: WorldbookEntryType;
  enabled: boolean;
  preventRecursion: boolean;
  placementKey: 'entryPlacement' | 'extraIndexPlacement';
  placementConfig: Partial<PlacementConfig> | undefined;
  blockKey: string;
  blockSlot: number;
  blockSize: number;
  /** Subtract from placement order to obtain the block start; leading wrapper/header slots. */
  preferredOrderOffset: number;
  rowIndex?: number;
  isSummaryIndex?: boolean;
  summaryIndexSourceRows?: string[];
}

export interface CustomExportFormatOptions {
  sqliteMode?: boolean;
  isImport?: boolean;
  /** 纪要索引 entry enabled state (zero-TK mode keeps it disabled). */
  summaryIndexEnabled?: boolean;
  isRowHidden?: (sheetKey: string, rowId: string) => boolean;
}

interface ResolvedExportConfig {
  enabled: boolean;
  splitByRow: boolean;
  entryName: string;
  entryTypeRaw: string;
  entryType: WorldbookEntryType;
  keywords: string;
  preventRecursion: boolean;
  injectionTemplate: string;
  injectIntoWorldbook: boolean;
  extraIndexEnabled: boolean;
  extraIndexEntryName: string;
  extraIndexColumns: string[];
  extraIndexColumnModes: Record<string, string>;
  extraIndexInjectionTemplate: string;
  sqlInjectionTemplate: string;
  entryPlacement: Partial<PlacementConfig> | undefined;
  extraIndexPlacement: Partial<PlacementConfig> | undefined;
}

function toWorldbookEntryType(raw: unknown): WorldbookEntryType {
  if (raw === 'keyword' || raw === 'selective') return 'selective';
  if (raw === 'vectorized') return 'vectorized';
  return 'constant';
}

function resolveExportConfig(sheet: TableSheet, sheetKey: string): ResolvedExportConfig {
  const tableName = String(sheet.name || sheetKey);
  const raw = ((sheet as { exportConfig?: Partial<SheetExportConfig> }).exportConfig || {}) as Partial<SheetExportConfig>;
  const entryName = typeof raw.entryName === 'string' ? raw.entryName : tableName;
  const entryTypeRaw = typeof raw.entryType === 'string' && raw.entryType ? raw.entryType : 'constant';
  const extraIndexColumns = Array.isArray(raw.extraIndexColumns)
    ? raw.extraIndexColumns.filter((column): column is string => typeof column === 'string')
    : [];
  const extraIndexColumnModes = raw.extraIndexColumnModes && typeof raw.extraIndexColumnModes === 'object'
    ? raw.extraIndexColumnModes
    : {};
  return {
    enabled: raw.enabled === true,
    splitByRow: raw.splitByRow === true,
    entryName,
    entryTypeRaw,
    entryType: toWorldbookEntryType(entryTypeRaw),
    keywords: typeof raw.keywords === 'string' ? raw.keywords : '',
    preventRecursion: raw.preventRecursion !== false,
    injectionTemplate: typeof raw.injectionTemplate === 'string' ? raw.injectionTemplate : '',
    injectIntoWorldbook: raw.injectIntoWorldbook !== false,
    extraIndexEnabled: raw.extraIndexEnabled === true,
    extraIndexEntryName: typeof raw.extraIndexEntryName === 'string' ? raw.extraIndexEntryName : `${tableName || '表格'}-索引`,
    extraIndexColumns,
    extraIndexColumnModes,
    extraIndexInjectionTemplate: typeof raw.extraIndexInjectionTemplate === 'string' ? raw.extraIndexInjectionTemplate : '',
    sqlInjectionTemplate: typeof raw.sqlInjectionTemplate === 'string' ? raw.sqlInjectionTemplate : '',
    entryPlacement: raw.entryPlacement,
    extraIndexPlacement: raw.extraIndexPlacement,
  };
}

function parseWrapperTemplate(template: string | null | undefined): { before: string; after: string } | null {
  if (!template || typeof template !== 'string') return null;
  const markerIndex = template.indexOf('$1');
  if (markerIndex === -1) return null;
  const before = template.slice(0, markerIndex).trim();
  const after = template.slice(markerIndex + 2).trim();
  if (!before && !after) return null;
  return { before, after };
}

function buildTemplateContent(
  entryName: string,
  tableData: string,
  template: string | null | undefined,
  ignoreTemplate: boolean,
  fallbackTemplate: string | null,
): string {
  let finalTemplate = ignoreTemplate ? null : template;
  if (!finalTemplate) {
    if (fallbackTemplate) finalTemplate = fallbackTemplate;
    else finalTemplate = `# ${entryName}\n\n$1`;
  }
  // Function replacer keeps `$$`/`$&` sequences inside cell data literal.
  return finalTemplate.replace('$1', () => tableData);
}

function joinNonEmpty(parts: Array<string | null | undefined>): string {
  return parts.filter((part): part is string => typeof part === 'string' && part.length > 0).join('\n\n').trim();
}

interface ExtraIndexSpec {
  entryName: string;
  indexCols: string[];
  indexRows: string[][];
  mainCols: string[];
  mainRows: string[][];
}

function resolveExtraIndexSpec(
  config: ResolvedExportConfig,
  headers: readonly string[],
  rawRows: readonly string[][],
  defaultName: string,
): ExtraIndexSpec | null {
  if (config.extraIndexEnabled !== true) return null;
  if (headers.length === 0) return null;
  const selectedCols = [...new Set(config.extraIndexColumns.filter((column) => headers.includes(column)))];
  if (selectedCols.length === 0) return null;
  const selectedMeta = selectedCols.map((column) => ({
    name: column,
    idx: headers.indexOf(column),
    mode: config.extraIndexColumnModes[column] === 'index_only' ? 'index_only' : 'both',
  })).filter((meta) => meta.idx >= 0);
  if (selectedMeta.length === 0) return null;

  const indexCols = selectedMeta.map((meta) => meta.name);
  const indexColIndexes = selectedMeta.map((meta) => meta.idx);
  const indexOnlyIndexes = new Set(selectedMeta.filter((meta) => meta.mode === 'index_only').map((meta) => meta.idx));
  const mainColIndexes = headers.map((_, index) => index).filter((index) => !indexOnlyIndexes.has(index));
  const mainCols = mainColIndexes.map((index) => headers[index]);
  const mapRows = (rows: readonly string[][], indexes: readonly number[]): string[][] => rows.map(
    (row) => indexes.map((index) => formatCell(row[index])),
  );
  const entryName = String(config.extraIndexEntryName || `${defaultName}-索引`).trim() || `${defaultName}-索引`;
  return {
    entryName,
    indexCols,
    indexRows: mapRows(rawRows, indexColIndexes),
    mainCols,
    mainRows: mapRows(rawRows, mainColIndexes),
  };
}

function hasAnyNonEmptyCell(row: readonly string[]): boolean {
  return row.some((cell) => String(cell ?? '').trim() !== '');
}

interface ArtifactContext {
  sheetKey: string;
  tableName: string;
  markerEntryName: string;
  config: ResolvedExportConfig;
  entryType: WorldbookEntryType;
  blockKey: string;
  blockSize: number;
  preferredOrderOffset: number;
  placementKey: 'entryPlacement' | 'extraIndexPlacement';
  placementConfig: Partial<PlacementConfig> | undefined;
}

function makeArtifact(
  context: ArtifactContext,
  role: CustomExportRole,
  name: string,
  content: string,
  keys: string[],
  blockSlot: number,
  overrides: Partial<CustomExportArtifact> = {},
): CustomExportArtifact {
  return {
    role,
    name,
    markerEntryName: context.markerEntryName,
    sheetKey: context.sheetKey,
    tableName: context.tableName,
    content,
    keys,
    type: context.entryType,
    enabled: true,
    preventRecursion: context.config.preventRecursion,
    placementKey: context.placementKey,
    placementConfig: context.placementConfig,
    blockKey: context.blockKey,
    blockSlot,
    blockSize: context.blockSize,
    preferredOrderOffset: context.preferredOrderOffset,
    ...overrides,
  };
}

function buildIndexArtifact(
  config: ResolvedExportConfig,
  extraIndexSpec: ExtraIndexSpec,
  markerBase: { sheetKey: string; tableName: string; markerEntryName: string },
  options: CustomExportFormatOptions,
  sourceRowKeys: string[] | undefined,
): CustomExportArtifact {
  const name = extraIndexSpec.entryName;
  const fallback = `# ${name}\n\n$1`;
  const content = buildTemplateContent(
    name,
    formatMarkdownTable(extraIndexSpec.indexCols, extraIndexSpec.indexRows),
    config.extraIndexInjectionTemplate,
    false,
    fallback,
  );
  const isSummaryIndex = name === SUMMARY_INDEX_ENTRY_NAME;
  return {
    role: 'index',
    name,
    markerEntryName: markerBase.markerEntryName,
    sheetKey: markerBase.sheetKey,
    tableName: markerBase.tableName,
    content,
    keys: [],
    type: 'constant',
    enabled: isSummaryIndex ? options.summaryIndexEnabled !== false : true,
    preventRecursion: true,
    placementKey: 'extraIndexPlacement',
    placementConfig: config.extraIndexPlacement,
    blockKey: `custom-index:${markerBase.sheetKey}:${name}`,
    blockSlot: 0,
    blockSize: 1,
    preferredOrderOffset: 0,
    ...(isSummaryIndex
      ? { isSummaryIndex: true, summaryIndexSourceRows: sourceRowKeys }
      : {}),
  };
}

/** Formats enabled custom table exports into ordered, placement-labeled artifacts. */
export function formatCustomExports(
  database: TableDatabase | Record<string, unknown> | null | undefined,
  options: CustomExportFormatOptions = {},
): CustomExportArtifact[] {
  if (!database || typeof database !== 'object' || Array.isArray(database)) return [];
  const artifacts: CustomExportArtifact[] = [];

  interface MergedGroup {
    entryName: string;
    entryType: WorldbookEntryType;
    keywords: string[];
    preventRecursion: boolean;
    sheetKeys: string[];
    tableName: string;
    entryPlacement: Partial<PlacementConfig> | undefined;
    tableHeaders: Array<{ name: string; headers: string[] }>;
    tableContents: string[];
    injectionTemplate: string;
    wrapperParts: { before: string; after: string } | null;
    useWrapperEntries: boolean;
  }
  const mergedGroups = new Map<string, MergedGroup>();

  for (const { sheetKey, sheet } of getTableSheets(database)) {
    const rawExport = (sheet as { exportConfig?: Partial<SheetExportConfig> }).exportConfig;
    if (!rawExport || rawExport.enabled !== true) continue;
    const config = resolveExportConfig(sheet, sheetKey);
    if (!config.enabled) continue;

    const mainEntryDisabled = !config.injectIntoWorldbook;
    const hasExtraIndexEnabled = config.extraIndexEnabled === true;
    if (mainEntryDisabled && !hasExtraIndexEnabled) continue;

    const tableName = String(sheet.name || sheetKey);
    const entryName = config.entryName || tableName;
    const markerBase = { sheetKey, tableName, markerEntryName: entryName };

    const sqlInjectionTemplate = options.sqliteMode && config.sqlInjectionTemplate.trim()
      ? config.sqlInjectionTemplate.trim()
      : '';
    const { headers, rows: projectedRows, sourceRows } = projectSheetRows(sheet);
    const rawRows: string[][] = [];
    const sourceRowKeys: string[] = [];
    projectedRows.forEach((row, index) => {
      const sourceRow = sourceRows[index] ?? [];
      const rowId = formatCell(sourceRow[0]).trim();
      if (options.isRowHidden?.(sheetKey, rowId)) return;
      if (rowId) {
        const visibleColumns = getSheetColumnProjection(sheet).visibleColumns.filter((column) => column.sourceIndex > 0);
        const hasData = visibleColumns.some((column) => formatCell(sourceRow[column.sourceIndex]).trim() !== '');
        if (hasData) sourceRowKeys.push(JSON.stringify([sheetKey, rowId]));
      }
      if (hasAnyNonEmptyCell(row)) rawRows.push(row);
    });
    const effectiveRows = rawRows;

    const extraIndexSpec = resolveExtraIndexSpec(config, headers, effectiveRows, entryName || tableName || '表格');
    const mainHeaders = extraIndexSpec ? extraIndexSpec.mainCols : headers;
    const mainRows = extraIndexSpec ? extraIndexSpec.mainRows : effectiveRows;
    const hasExtraIndex = hasExtraIndexEnabled && !!extraIndexSpec
      && extraIndexSpec.indexCols.length > 0 && extraIndexSpec.indexRows.length > 0;

    const wrapperParts = parseWrapperTemplate(config.injectionTemplate);
    const useWrapperEntries = !!wrapperParts;

    if (effectiveRows.length === 0 && !hasExtraIndex && !sqlInjectionTemplate) continue;

    // Main disabled but extra index enabled: only emit the index artifact.
    if (mainEntryDisabled && hasExtraIndex) {
      artifacts.push(buildIndexArtifact(config, extraIndexSpec!, markerBase, options, sourceRowKeys));
      continue;
    }

    if (sqlInjectionTemplate) {
      const keys = config.keywords ? splitKeywordsByComma(config.keywords) : [];
      if (config.entryType === 'selective' && keys.length === 0) continue;
      artifacts.push({
        role: 'main',
        name: entryName,
        markerEntryName: entryName,
        sheetKey,
        tableName,
        content: sqlInjectionTemplate,
        keys,
        type: config.entryType,
        enabled: true,
        preventRecursion: config.preventRecursion,
        placementKey: 'entryPlacement',
        placementConfig: config.entryPlacement,
        blockKey: `custom-sql:${sheetKey}:${entryName}`,
        blockSlot: 0,
        blockSize: 1,
        preferredOrderOffset: 0,
      });
      if (hasExtraIndex) {
        artifacts.push(buildIndexArtifact(config, extraIndexSpec!, markerBase, options, sourceRowKeys));
      }
      continue;
    }

    if (config.splitByRow) {
      const hasBefore = !!(wrapperParts && wrapperParts.before);
      const hasAfter = !!(wrapperParts && wrapperParts.after);
      const useWrapperGroup = !!(useWrapperEntries && (hasBefore || hasAfter));
      const needsHeader = !useWrapperGroup && mainHeaders.length > 0;
      const blockSize = useWrapperGroup ? 3 : (needsHeader ? 2 : 1);
      const leadingSlots = (useWrapperGroup && hasBefore) ? 1 : ((!useWrapperEntries && mainHeaders.length > 0) ? 1 : 0);
      const blockKey = `custom-split:${sheetKey}:${entryName}`;
      const headerMarkdown = mainHeaders.length
        ? `# ${tableName}\n\n${formatMarkdownTable(mainHeaders, [])}`
        : `# ${tableName}`;
      const context: ArtifactContext = {
        sheetKey,
        tableName,
        markerEntryName: entryName,
        config,
        entryType: config.entryType,
        blockKey,
        blockSize,
        preferredOrderOffset: leadingSlots,
        placementKey: 'entryPlacement',
        placementConfig: config.entryPlacement,
      };
      let cursor = 0;
      if (useWrapperGroup && hasBefore) {
        artifacts.push(makeArtifact(
          context,
          'wrapper_before',
          `${entryName}-包裹-上`,
          joinNonEmpty([wrapperParts!.before, headerMarkdown]),
          [],
          cursor++,
          { type: 'constant', preventRecursion: true },
        ));
      } else if (!useWrapperEntries && mainHeaders.length > 0) {
        artifacts.push(makeArtifact(
          context,
          'header',
          `${entryName}-表头`,
          headerMarkdown,
          [],
          cursor++,
          { type: 'constant', preventRecursion: true },
        ));
      }

      const rowsSlot = cursor++;
      mainRows.forEach((rowData, index) => {
        const rowEntryName = config.entryName ? `${config.entryName}-${index + 1}` : `${tableName}-${index + 1}`;
        const keys: string[] = [];
        if (config.keywords) {
          for (const keyword of splitKeywordsByComma(config.keywords)) {
            const columnIndex = headers.indexOf(keyword);
            if (columnIndex !== -1) {
              const cell = (effectiveRows[index] || [])[columnIndex];
              if (cell) keys.push(...splitKeywordsByComma(cell));
            } else {
              keys.push(keyword);
            }
          }
        }
        if (config.entryType === 'selective' && keys.length === 0) return;
        const rowMarkdown = mainHeaders.length > 0 ? `| ${rowData.join(' | ')} |\n` : '';
        // Split mode emits raw row content; wrapper templates only wrap the group header/footer.
        const finalContent = rowMarkdown;
        artifacts.push(makeArtifact(
          context,
          'row',
          rowEntryName,
          finalContent,
          keys,
          rowsSlot,
          { rowIndex: index + 1 },
        ));
      });

      if (useWrapperGroup && hasAfter) {
        artifacts.push(makeArtifact(
          context,
          'wrapper_after',
          `${entryName}-包裹-下`,
          wrapperParts!.after,
          [],
          cursor++,
          { type: 'constant', preventRecursion: true },
        ));
      }

      if (hasExtraIndex) {
        artifacts.push(buildIndexArtifact(config, extraIndexSpec!, markerBase, options, sourceRowKeys));
      }
      continue;
    }

    if (extraIndexSpec) {
      const keys = config.keywords ? splitKeywordsByComma(config.keywords) : [];
      if (config.entryType === 'selective' && keys.length === 0) continue;
      const hasBefore = !!(wrapperParts && wrapperParts.before);
      const hasAfter = !!(wrapperParts && wrapperParts.after);
      const useWrapperBlock = !!(useWrapperEntries && (hasBefore || hasAfter));
      const needsHeader = !useWrapperBlock && mainHeaders.length > 0;
      const blockSize = (useWrapperBlock ? 2 : 0) + (needsHeader ? 1 : 0) + 1;
      const leadingSlots = (useWrapperBlock && hasBefore) ? 1 : ((!useWrapperEntries && mainHeaders.length > 0) ? 1 : 0);
      const blockKey = `custom-whole-index:${sheetKey}:${entryName}`;
      const tableHeader = mainHeaders.length > 0
        ? `# ${tableName}\n\n${formatMarkdownTable(mainHeaders, [])}`
        : `# ${tableName}`;
      const context: ArtifactContext = {
        sheetKey,
        tableName,
        markerEntryName: entryName,
        config,
        entryType: config.entryType,
        blockKey,
        blockSize,
        preferredOrderOffset: leadingSlots,
        placementKey: 'entryPlacement',
        placementConfig: config.entryPlacement,
      };
      let cursor = 0;
      if (useWrapperBlock && hasBefore) {
        artifacts.push(makeArtifact(
          context,
          'wrapper_before',
          `${entryName}-包裹-上`,
          joinNonEmpty([wrapperParts!.before, tableHeader]),
          [],
          cursor++,
          { type: 'constant', preventRecursion: true },
        ));
      } else if (!useWrapperEntries && mainHeaders.length > 0) {
        artifacts.push(makeArtifact(
          context,
          'header',
          `${entryName}-表头`,
          tableHeader,
          [],
          cursor++,
          { type: 'constant', preventRecursion: true },
        ));
      }
      const mainSlot = cursor++;
      const mainBody = formatMarkdownTable(mainHeaders, mainRows);
      const mainContent = buildTemplateContent(entryName, mainBody, config.injectionTemplate, useWrapperBlock, '$1');
      artifacts.push(makeArtifact(context, 'main', entryName, mainContent, keys, mainSlot));
      if (useWrapperBlock && hasAfter) {
        artifacts.push(makeArtifact(
          context,
          'wrapper_after',
          `${entryName}-包裹-下`,
          wrapperParts!.after,
          [],
          cursor++,
          { type: 'constant', preventRecursion: true },
        ));
      }
      artifacts.push(buildIndexArtifact(config, extraIndexSpec, markerBase, options, sourceRowKeys));
      continue;
    }

    // Whole table exports without an extra index merge by entry identity.
    {
      const keys = config.keywords ? splitKeywordsByComma(config.keywords) : [];
      if (config.entryType === 'selective' && keys.length === 0) continue;
      const mergeKey = `${entryName}|${config.entryType}|${[...keys].sort().join(',')}${options.isImport ? `|${sheetKey}` : ''}`;
      let group = mergedGroups.get(mergeKey);
      if (!group) {
        group = {
          entryName,
          entryType: config.entryType,
          keywords: keys,
          preventRecursion: config.preventRecursion,
          sheetKeys: [],
          tableName: tableName || sheetKey,
          entryPlacement: config.entryPlacement,
          tableHeaders: [],
          tableContents: [],
          injectionTemplate: config.injectionTemplate,
          wrapperParts,
          useWrapperEntries,
        };
        mergedGroups.set(mergeKey, group);
      } else {
        if (!group.wrapperParts && wrapperParts) {
          group.wrapperParts = wrapperParts;
          group.useWrapperEntries = useWrapperEntries;
        }
        if (!group.injectionTemplate && config.injectionTemplate) {
          group.injectionTemplate = config.injectionTemplate;
        }
      }
      if (config.preventRecursion === false) group.preventRecursion = false;
      group.sheetKeys.push(sheetKey);
      group.tableHeaders.push({ name: tableName, headers });
      group.tableContents.push(effectiveRows.map((row) => `| ${row.join(' | ')} |`).join('\n'));
    }
  }

  for (const [mergeKey, group] of mergedGroups) {
    const combinedTableData = group.tableContents.join('\n\n');
    const wrapperParts = group.useWrapperEntries ? group.wrapperParts : null;
    const useWrapperEntries = !!(group.useWrapperEntries && (wrapperParts?.before || wrapperParts?.after));
    const allHeadersContent = group.tableHeaders
      .map((tableHeader) => `# ${tableHeader.name}\n\n| ${tableHeader.headers.join(' | ')} |\n|${tableHeader.headers.map(() => '---').join('|')}|`)
      .join('\n\n');
    const needsHeader = !useWrapperEntries && !!allHeadersContent;
    const blockSize = (useWrapperEntries ? 2 : 0) + (needsHeader ? 1 : 0) + 1;
    const leadingSlots = (useWrapperEntries && wrapperParts?.before) ? 1 : ((!useWrapperEntries && !!allHeadersContent) ? 1 : 0);
    const blockKey = `custom-merged:${mergeKey}`;
    const markerBase = {
      sheetKey: String(group.sheetKeys[0] || ''),
      tableName: group.tableName,
      markerEntryName: group.entryName,
    };
    const syntheticConfig = {
      preventRecursion: group.preventRecursion,
    } as ResolvedExportConfig;
    const context: ArtifactContext = {
      sheetKey: markerBase.sheetKey,
      tableName: markerBase.tableName,
      markerEntryName: markerBase.markerEntryName,
      config: syntheticConfig,
      entryType: group.entryType,
      blockKey,
      blockSize,
      preferredOrderOffset: leadingSlots,
      placementKey: 'entryPlacement',
      placementConfig: group.entryPlacement,
    };
    let cursor = 0;
    if (useWrapperEntries && wrapperParts?.before) {
      artifacts.push(makeArtifact(
        context,
        'wrapper_before',
        `${group.entryName}-包裹-上`,
        joinNonEmpty([wrapperParts.before, allHeadersContent]),
        [],
        cursor++,
        { type: 'constant', preventRecursion: true },
      ));
    } else if (!useWrapperEntries && allHeadersContent) {
      artifacts.push(makeArtifact(
        context,
        'header',
        `${group.entryName}-表头`,
        allHeadersContent,
        [],
        cursor++,
        { type: 'constant', preventRecursion: true },
      ));
    }
    const mainSlot = cursor++;
    const finalContent = buildTemplateContent(
      group.entryName,
      combinedTableData,
      group.injectionTemplate,
      useWrapperEntries,
      '$1',
    );
    artifacts.push(makeArtifact(
      context,
      'main',
      group.entryName,
      finalContent,
      group.keywords,
      mainSlot,
      { preventRecursion: group.preventRecursion },
    ));
    if (useWrapperEntries && wrapperParts?.after) {
      artifacts.push(makeArtifact(
        context,
        'wrapper_after',
        `${group.entryName}-包裹-下`,
        wrapperParts.after,
        [],
        cursor++,
        { type: 'constant', preventRecursion: true },
      ));
    }
  }

  return artifacts;
}
