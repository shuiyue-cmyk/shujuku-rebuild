/**
 * Table-fill protocol: tool definitions, tool-call executor and legacy
 * `<tableEdit>` / DSL / JSON command parsing.
 *
 * The canonical JSON `TableDatabase` stays authoritative: row tools edit it
 * directly (allocating stable row ids) while `execute_sql` applies normalized
 * SQL through the SQLite sync bridge. Every failure returns structured tool
 * feedback instead of throwing.
 */
import { ROW_ID_COLUMN } from '../../core/constants';
import type { AiToolDefinition } from '../../core/types/ai';
import {
  TABLE_FILL_DONE_TOOL_NAME,
  TABLE_FILL_SQL_TOOL_NAME,
  getTableSheets,
  type FillToolCall,
  type FillToolResult,
  type TableDatabase,
  type TableRow,
  type TableSheet,
} from '../../core/types/table';
import { deepClone, extractJsonFromText, stableStringify } from '../../core/utils/json';
import { applySqlMutations, type SqliteExecutorLike } from '../../data/sqlite/sync-bridge';

// ─── Tool names & protocol markers ─────────────────────────────────────────

export const TABLE_FILL_TOOL_NAMES = {
  READ_TABLE: 'read_table',
  INSERT_ROW: 'insert_row',
  UPDATE_ROW: 'update_row',
  DELETE_ROW: 'delete_row',
  EXECUTE_SQL: 'execute_sql',
  FINISH_TABLE_UPDATE: 'finish_table_update',
} as const;

export type TableFillToolName = (typeof TABLE_FILL_TOOL_NAMES)[keyof typeof TABLE_FILL_TOOL_NAMES];

export const SQL_ERROR_FEEDBACK_MARKER = '<!-- SQL_ERROR_FEEDBACK -->';
export const UNIFIED_GROUP_ERROR_FEEDBACK_MARKER = '<!-- UNIFIED_GROUP_ERROR_FEEDBACK -->';

const SHEET_REF_DESCRIPTION = '目标表：表名、sheetKey 或 uid。';

function buildReadTableTool(): AiToolDefinition {
  return {
    type: 'function',
    function: {
      name: TABLE_FILL_TOOL_NAMES.READ_TABLE,
      description: '读取指定表的表头和行数据，可限制返回行数和偏移。',
      parameters: {
        type: 'object',
        properties: {
          sheet: { type: 'string', description: SHEET_REF_DESCRIPTION },
          limit: { type: 'number', description: '最多返回的行数（不含表头）。' },
          offset: { type: 'number', description: '跳过的数据行数（默认 0）。' },
        },
        required: ['sheet'],
        additionalProperties: false,
      },
    },
  };
}

const CELL_VALUE_SCHEMA = {
  anyOf: [
    { type: 'object', additionalProperties: { type: ['string', 'number', 'null'] } },
    { type: 'array', items: { type: ['string', 'number', 'null'] } },
  ],
  description: '单元格数据：对象（列名→值）或数组（按非 row_id 列顺序；row_id 由系统分配）。',
};

function buildInsertRowTool(): AiToolDefinition {
  return {
    type: 'function',
    function: {
      name: TABLE_FILL_TOOL_NAMES.INSERT_ROW,
      description: '向指定表追加一行；系统分配稳定的递增 row_id，无需也不能手写 row_id。',
      parameters: {
        type: 'object',
        properties: {
          sheet: { type: 'string', description: SHEET_REF_DESCRIPTION },
          cells: CELL_VALUE_SCHEMA,
        },
        required: ['sheet', 'cells'],
        additionalProperties: false,
      },
    },
  };
}

function buildUpdateRowTool(): AiToolDefinition {
  return {
    type: 'function',
    function: {
      name: TABLE_FILL_TOOL_NAMES.UPDATE_ROW,
      description: '按 row_id 更新指定表已有行的部分列；未提供的列保持原值。',
      parameters: {
        type: 'object',
        properties: {
          sheet: { type: 'string', description: SHEET_REF_DESCRIPTION },
          row_id: { type: ['string', 'number'], description: '要更新的行的 row_id。' },
          cells: CELL_VALUE_SCHEMA,
        },
        required: ['sheet', 'row_id', 'cells'],
        additionalProperties: false,
      },
    },
  };
}

function buildDeleteRowTool(): AiToolDefinition {
  return {
    type: 'function',
    function: {
      name: TABLE_FILL_TOOL_NAMES.DELETE_ROW,
      description: '按 row_id 删除指定表中的一行。',
      parameters: {
        type: 'object',
        properties: {
          sheet: { type: 'string', description: SHEET_REF_DESCRIPTION },
          row_id: { type: ['string', 'number'], description: '要删除的行的 row_id。' },
        },
        required: ['sheet', 'row_id'],
        additionalProperties: false,
      },
    },
  };
}

function buildExecuteSqlTool(): AiToolDefinition {
  return {
    type: 'function',
    function: {
      name: TABLE_FILL_TOOL_NAMES.EXECUTE_SQL,
      description: '在 SQLite 投影上执行本批 INSERT / UPDATE / DELETE 语句；系统自动分配 row_id，禁止 DDL/PRAGMA/事务语句。',
      parameters: {
        type: 'object',
        properties: {
          sql: { type: 'string', description: '一条或多条以分号结尾的 INSERT/UPDATE/DELETE 语句。' },
        },
        required: ['sql'],
        additionalProperties: false,
      },
    },
  };
}

function buildFinishTool(): AiToolDefinition {
  return {
    type: 'function',
    function: {
      name: TABLE_FILL_TOOL_NAMES.FINISH_TABLE_UPDATE,
      description: '确认本轮填表完成且没有待提交的修改时调用。',
      parameters: {
        type: 'object',
        properties: {
          confirmed: { type: 'boolean', description: '确认完成填 true。' },
          summary: { type: 'string', description: '可选的本轮修改摘要。' },
        },
        required: ['confirmed'],
        additionalProperties: false,
      },
    },
  };
}

function buildLegacySqlTool(): AiToolDefinition {
  return {
    type: 'function',
    function: {
      name: TABLE_FILL_SQL_TOOL_NAME,
      description: '分批提交本轮表格修改。收到回执后核对原任务并补交遗漏，确认没有待提交的修改时调用 table_fill_done。',
      parameters: {
        type: 'object',
        properties: {
          sql: { type: 'string', description: '本批新增的 INSERT / UPDATE / DELETE 语句，每条以分号结尾。' },
        },
        required: ['sql'],
        additionalProperties: false,
      },
    },
  };
}

function buildLegacyDoneTool(): AiToolDefinition {
  return {
    type: 'function',
    function: {
      name: TABLE_FILL_DONE_TOOL_NAME,
      description: '确认本轮无需再填表，结束本轮并保存已接收的修改。',
      parameters: {
        type: 'object',
        properties: {
          confirmed: { type: 'boolean', description: '核对后确认没有待提交的修改时填 true。' },
        },
        required: ['confirmed'],
        additionalProperties: false,
      },
    },
  };
}

export interface TableFillToolDefinitionOptions {
  /** Include SQL tools (`execute_sql`; legacy `table_sql` when requested). Default true. */
  sqlite?: boolean;
  /** Append the legacy `table_sql` / `table_fill_done` tools. */
  includeLegacyTools?: boolean;
  /** Emit only the legacy `table_sql` / `table_fill_done` pair. */
  legacyOnly?: boolean;
}

/** OpenAI-shaped tool definitions (canonical wire format consumed by the AI gateway). */
export function buildTableFillToolDefinitions(options: TableFillToolDefinitionOptions = {}): AiToolDefinition[] {
  const sqlite = options.sqlite !== false;
  if (options.legacyOnly === true) return [buildLegacySqlTool(), buildLegacyDoneTool()];
  const tools: AiToolDefinition[] = [
    buildReadTableTool(),
    buildInsertRowTool(),
    buildUpdateRowTool(),
    buildDeleteRowTool(),
  ];
  if (sqlite) tools.push(buildExecuteSqlTool());
  tools.push(buildFinishTool());
  if (options.includeLegacyTools === true) tools.push(buildLegacySqlTool(), buildLegacyDoneTool());
  return tools;
}

export interface AnthropicToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

/** Maps the canonical definitions to Anthropic Messages tool shape. */
export function toAnthropicToolDefinitions(tools: readonly AiToolDefinition[]): AnthropicToolDefinition[] {
  return tools.map(tool => ({
    name: tool.function.name,
    description: tool.function.description,
    input_schema: tool.function.parameters,
  }));
}

// ─── HTML comment markers & <tableEdit> extraction ─────────────────────────

/** Strips `<!--` / `-->` markers outside SQL literals, identifiers and comments. */
export function stripHtmlCommentMarkers(input: string): string {
  const text = String(input ?? '');
  let output = '';
  let index = 0;
  type State = 'normal' | 'single' | 'double' | 'backtick' | 'bracket' | 'line_comment' | 'block_comment';
  let state: State = 'normal';

  while (index < text.length) {
    const char = text[index];
    const next = text[index + 1];
    if (state === 'normal') {
      if (text.startsWith('<!--', index)) { index += 4; continue; }
      if (text.startsWith('-->', index)) { index += 3; continue; }
      if (char === '-' && next === '-') { output += char; index += 1; state = 'line_comment'; continue; }
      if (char === '/' && next === '*') { output += char; index += 1; state = 'block_comment'; continue; }
      if (char === "'") { output += char; index += 1; state = 'single'; continue; }
      if (char === '"') { output += char; index += 1; state = 'double'; continue; }
      if (char === '`') { output += char; index += 1; state = 'backtick'; continue; }
      if (char === '[') { output += char; index += 1; state = 'bracket'; continue; }
      output += char;
      index += 1;
      continue;
    }
    if (state === 'line_comment') {
      output += char;
      index += 1;
      if (char === '\n' || char === '\r') state = 'normal';
      continue;
    }
    if (state === 'block_comment') {
      if (char === '*' && next === '/') {
        output += char + next;
        index += 2;
        state = 'normal';
        continue;
      }
      output += char;
      index += 1;
      continue;
    }
    output += char;
    index += 1;
    if (state === 'bracket' && char === ']' && next === ']') {
      output += next;
      index += 1;
      continue;
    }
    const closer = state === 'single' ? "'" : state === 'double' ? '"' : state === 'backtick' ? '`' : ']';
    if (char === closer) {
      if (text[index] === closer) {
        output += text[index];
        index += 1;
      } else {
        state = 'normal';
      }
    }
  }
  return output;
}

function unwrapTableEditContent(content: string): string {
  let text = content.trim();
  for (;;) {
    if (text.startsWith('<!--') && text.endsWith('-->') && text.length >= 7) {
      text = text.slice(4, -3).trim();
      continue;
    }
    const fence = text.match(/^```[\w-]*[^\S\r\n]*\r?\n(?:([\s\S]*?)\r?\n)?```$/);
    if (!fence) return text;
    text = (fence[1] ?? '').trim();
  }
}

/** Extracts every complete `<tableEdit>...</tableEdit>` block, unwrapped in order. */
export function extractTableEditBlocks(response: string): string[] {
  const text = typeof response === 'string' ? response : '';
  if (!text) return [];
  const blocks: string[] = [];
  let openEnd = -1;
  for (const tag of text.matchAll(/<\/?tableedit>/gi)) {
    const index = tag.index ?? 0;
    if (tag[0][1] !== '/') {
      openEnd = index + tag[0].length;
    } else if (openEnd >= 0) {
      blocks.push(unwrapTableEditContent(text.slice(openEnd, index)));
      openEnd = -1;
    }
  }
  return blocks;
}

const LEGACY_DSL_COMMAND_PATTERN = /(?:insertRow|updateRow|deleteRow)\s*\(/;

export interface ExtractTableEditOptions {
  /** Only return the last block (default true, matching legacy `tableEditLastPairOnly`). */
  lastPairOnly?: boolean;
  /** Look for DSL commands inside HTML comment blocks when tags are absent (default true). */
  allowCommentFallback?: boolean;
}

/** Returns the `<tableEdit>` content (or comment-wrapped DSL commands), or null when absent. */
export function extractTableEditText(response: string, options: ExtractTableEditOptions = {}): string | null {
  const text = typeof response === 'string' ? response : '';
  if (!text) return null;
  const lastPairOnly = options.lastPairOnly !== false;
  const blocks = extractTableEditBlocks(text);
  if (blocks.length > 0) return lastPairOnly ? blocks[blocks.length - 1] : blocks.join('\n');

  if (options.allowCommentFallback === false) return null;
  const candidates: string[] = [];
  for (const match of text.matchAll(/<!--([\s\S]*?)-->/g)) {
    const content = match[1] ?? '';
    if (LEGACY_DSL_COMMAND_PATTERN.test(content)) candidates.push(content.trim());
  }
  if (candidates.length === 0) return null;
  return lastPairOnly ? candidates[candidates.length - 1] : candidates[0];
}

const SQL_KEYWORD_PATTERN = /\b(?:INSERT|REPLACE|UPDATE|DELETE)\b[\s\S]*?\b(?:INTO|SET|FROM)\b/i;

/** Heuristic: does the text contain SQL DML statements (after stripping comment markers)? */
export function isSqlContent(text: string): boolean {
  const cleaned = stripHtmlCommentMarkers(String(text ?? '')).trim();
  return SQL_KEYWORD_PATTERN.test(cleaned);
}

// ─── Legacy DSL command parsing ────────────────────────────────────────────

export interface ParsedLegacyDslCommand {
  command: 'insertRow' | 'updateRow' | 'deleteRow';
  tableIndex: number;
  rowIndex?: number;
  data?: Record<string, unknown>;
}

/** Extracts balanced `insertRow(...)` / `updateRow(...)` / `deleteRow(...)` calls. */
export function extractLegacyDslCommands(text: string): string[] {
  const cleaned = stripHtmlCommentMarkers(String(text ?? ''));
  const commands: string[] = [];
  const pattern = /(?:insertRow|updateRow|deleteRow)\s*\(/g;
  let searchStart = 0;
  while (searchStart < cleaned.length) {
    pattern.lastIndex = searchStart;
    const match = pattern.exec(cleaned);
    if (!match) break;
    const openParen = cleaned.indexOf('(', match.index);
    if (openParen === -1) break;
    let depth = 0;
    let quote = '';
    let escaped = false;
    let commandEnd = -1;
    for (let index = openParen; index < cleaned.length; index += 1) {
      const char = cleaned[index];
      if (quote) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === quote) quote = '';
        continue;
      }
      if (char === '"' || char === "'") { quote = char; continue; }
      if (char === '(') depth += 1;
      else if (char === ')') {
        depth -= 1;
        if (depth === 0) { commandEnd = index + 1; break; }
      }
    }
    if (commandEnd === -1) break;
    const command = cleaned.slice(match.index, commandEnd).trim().replace(/;$/, '');
    if (command) commands.push(command);
    searchStart = commandEnd;
  }
  return commands;
}

function parseDslArgs(argsString: string): unknown[] | null {
  try {
    const firstBrace = argsString.indexOf('{');
    if (firstBrace === -1) return JSON.parse(`[${argsString}]`);
    const paramsPart = argsString.slice(0, firstBrace).trim().replace(/,$/, '');
    const initialArgs = JSON.parse(`[${paramsPart}]`);
    const jsonPart = JSON.parse(argsString.slice(firstBrace));
    return [...initialArgs, jsonPart];
  } catch {
    return null;
  }
}

/** Parses one legacy DSL command string; returns null when malformed. */
export function parseLegacyDslCommand(command: string): ParsedLegacyDslCommand | null {
  const match = String(command ?? '').trim().replace(/;$/, '').match(/^(insertRow|deleteRow|updateRow)\s*\(([\s\S]*)\)$/);
  if (!match) return null;
  const args = parseDslArgs(match[2]);
  if (!args) return null;
  const tableIndex = Number(args[0]);
  if (!Number.isFinite(tableIndex)) return null;
  if (match[1] === 'insertRow') {
    const data = args[1];
    return { command: 'insertRow', tableIndex, data: data && typeof data === 'object' ? data as Record<string, unknown> : {} };
  }
  const rowIndex = Number(args[1]);
  if (!Number.isInteger(rowIndex) || rowIndex < 0) return null;
  if (match[1] === 'deleteRow') return { command: 'deleteRow', tableIndex, rowIndex };
  const data = args[2];
  return { command: 'updateRow', tableIndex, rowIndex, data: data && typeof data === 'object' ? data as Record<string, unknown> : {} };
}

// ─── JSON command blocks ───────────────────────────────────────────────────

const TOOL_NAME_ALIASES: Record<string, string> = {
  read_table: 'read_table', readtable: 'read_table', read: 'read_table',
  insert_row: 'insert_row', insertrow: 'insert_row', insert: 'insert_row', add_row: 'insert_row', addrow: 'insert_row',
  update_row: 'update_row', updaterow: 'update_row', update: 'update_row', edit_row: 'update_row', editrow: 'update_row',
  delete_row: 'delete_row', deleterow: 'delete_row', delete: 'delete_row', remove_row: 'delete_row',
  execute_sql: 'execute_sql', executesql: 'execute_sql', run_sql: 'execute_sql', sql: 'execute_sql',
  table_sql: 'table_sql',
  finish_table_update: 'finish_table_update', finish: 'finish_table_update', done: 'finish_table_update',
  table_fill_done: 'table_fill_done',
};

function normalizeToolName(raw: unknown): string | null {
  const key = String(raw ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  return TOOL_NAME_ALIASES[key] ?? null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function buildJsonCommandCall(entry: Record<string, unknown>): FillToolCall | null {
  if (typeof entry.name === 'string' && entry.arguments !== undefined) {
    const normalized = normalizeToolName(entry.name);
    if (normalized) {
      return {
        ...(typeof entry.id === 'string' ? { id: entry.id } : {}),
        name: normalized,
        arguments: entry.arguments as string | Record<string, unknown>,
      };
    }
  }
  const normalized = normalizeToolName(entry.tool ?? entry.action ?? entry.type ?? entry.op ?? entry.name);
  if (!normalized) return null;
  if (entry.arguments && typeof entry.arguments === 'object') {
    return { name: normalized, arguments: entry.arguments as Record<string, unknown> };
  }
  const args: Record<string, unknown> = {};
  if (normalized === 'finish_table_update' || normalized === 'table_fill_done') {
    if ('confirmed' in entry) args.confirmed = entry.confirmed;
    if ('summary' in entry) args.summary = entry.summary;
  } else if (normalized === 'execute_sql' || normalized === 'table_sql') {
    const sql = entry.sql ?? entry.statements;
    if (sql !== undefined) args.sql = Array.isArray(sql) ? sql.join(';\n') : sql;
  } else if (normalized === 'read_table') {
    const sheet = entry.sheet ?? entry.sheetKey ?? entry.table ?? entry.tableName;
    if (sheet !== undefined) args.sheet = sheet;
    if (entry.limit !== undefined) args.limit = entry.limit;
    if (entry.offset !== undefined) args.offset = entry.offset;
  } else {
    const sheet = entry.sheet ?? entry.sheetKey ?? entry.table ?? entry.tableName;
    if (sheet !== undefined) args.sheet = sheet;
    const rowId = entry.row_id ?? entry.rowId ?? entry.id;
    if (rowId !== undefined) args.row_id = rowId;
    const cells = entry.cells ?? entry.data ?? entry.values ?? entry.row ?? entry.fields;
    if (cells !== undefined) args.cells = cells;
  }
  return { name: normalized, arguments: args };
}

/** Parses legacy JSON command blocks (`{commands:[...]}` or an array of commands). */
export function parseJsonCommandCalls(text: string): FillToolCall[] | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  const parsed = extractJsonFromText<unknown>(text, null);
  if (parsed === null || parsed === undefined) return null;
  let entries: unknown[];
  if (Array.isArray(parsed)) entries = parsed;
  else if (isRecord(parsed) && Array.isArray(parsed.commands)) entries = parsed.commands;
  else if (isRecord(parsed) && Array.isArray(parsed.edits)) entries = parsed.edits;
  else if (isRecord(parsed) && Array.isArray(parsed.actions)) entries = parsed.actions;
  else if (isRecord(parsed)) entries = [parsed];
  else return null;

  const calls: FillToolCall[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const call = buildJsonCommandCall(entry);
    if (call) calls.push(call);
  }
  return calls.length > 0 ? calls : null;
}

// ─── Row identity & sheet helpers ──────────────────────────────────────────

/** Allocates the next stable positive-integer row id (`max(numeric) + 1`). */
export function allocateNextRowId(rows: readonly TableRow[]): string {
  let max = 0n;
  const used = new Set<string>();
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const raw = row[0];
    if (raw === null || raw === undefined) continue;
    const id = String(raw).trim();
    if (!id) continue;
    used.add(id);
    if (/^\d+$/.test(id)) {
      const value = BigInt(id);
      if (value > max) max = value;
    }
  }
  const limit = BigInt(Number.MAX_SAFE_INTEGER);
  let next = max + 1n;
  while (used.has(next.toString())) next += 1n;
  if (next > limit) throw new Error('row_id 已超过安全整数上限，无法继续分配。');
  return next.toString();
}

function canonicalKey(value: unknown): string {
  return String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US');
}

interface ResolvedSheet {
  sheetKey: string;
  sheet: TableSheet;
}

function resolveSheet(database: TableDatabase, ref: unknown): ResolvedSheet | { error: string } {
  if (typeof ref !== 'string' || !ref.trim()) {
    return { error: '缺少 sheet 参数（表名、sheetKey 或 uid）。' };
  }
  const raw = ref.trim();
  const entries = getTableSheets(database);
  const byKey = entries.find(entry => entry.sheetKey === raw);
  if (byKey) return byKey;
  const exact = entries.filter(entry => entry.sheet.uid === raw || entry.sheet.name === raw);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return { error: `表「${raw}」匹配到多张表格，请改用 sheetKey。` };
  const canon = canonicalKey(raw);
  const canonical = entries.filter(entry => canonicalKey(entry.sheet.name) === canon || canonicalKey(entry.sheet.uid) === canon);
  if (canonical.length === 1) return canonical[0];
  if (canonical.length > 1) return { error: `表「${raw}」匹配到多张表格，请改用 sheetKey。` };
  const alias = entries.filter(entry => Array.isArray(entry.sheet.sourceData?.tableAliases)
    && entry.sheet.sourceData.tableAliases!.some(name => canonicalKey(name) === canon));
  if (alias.length === 1) return alias[0];
  if (alias.length > 1) return { error: `表「${raw}」别名匹配到多张表格，请改用 sheetKey。` };
  const available = entries.map(entry => entry.sheet.name || entry.sheetKey).join('、') || '（无）';
  return { error: `未找到表格「${raw}」。可用表格：${available}。` };
}

function resolveColumnIndex(headers: TableRow, key: string): number {
  const raw = String(key ?? '').trim();
  const canon = canonicalKey(raw);
  if (canon === 'row_id' || canon === '行号') return 0;
  for (let index = 0; index < headers.length; index += 1) {
    const header = headers[index] === null || headers[index] === undefined ? '' : String(headers[index]);
    if (header === raw) return index;
  }
  for (let index = 0; index < headers.length; index += 1) {
    const header = headers[index] === null || headers[index] === undefined ? '' : String(headers[index]);
    if (canonicalKey(header) === canon) return index;
  }
  return -1;
}

function normalizeCellValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

function requireSheetHeader(sheet: TableSheet): TableRow | { error: string } {
  const content = Array.isArray(sheet.content) ? sheet.content : null;
  const header = content && Array.isArray(content[0]) ? content[0] : null;
  if (!content || !header) return { error: `表格「${sheet.name}」缺少有效的表头。` };
  if (header[0] !== ROW_ID_COLUMN) return { error: `表格「${sheet.name}」首列表头必须是 row_id。` };
  return header;
}

function findRowIndexByRowId(content: TableRow[], rowId: string): { index: number; error?: string } {
  const matches: number[] = [];
  for (let index = 1; index < content.length; index += 1) {
    const row = content[index];
    if (!Array.isArray(row)) continue;
    if (String(row[0] ?? '').trim() === rowId) matches.push(index);
  }
  if (matches.length === 0) return { index: -1, error: `未找到 row_id = ${rowId} 的行。` };
  if (matches.length > 1) return { index: -1, error: `row_id = ${rowId} 存在重复行，无法安全定位。` };
  return { index: matches[0] };
}

function resolveRowIdArg(args: Record<string, unknown>): string | null {
  const raw = args.row_id ?? args.rowId ?? args.id;
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  return text || null;
}

interface CellPayloadOptions {
  rowIdForInsert?: string;
  allowRowId?: string;
}

function parseCellPayload(
  sheet: TableSheet,
  header: TableRow,
  cells: unknown,
  options: CellPayloadOptions = {},
): { values: TableRow; provided: Set<number> } | { error: string } {
  const width = header.length;
  const values: TableRow = new Array(width).fill(null);
  const provided = new Set<number>();
  if (options.rowIdForInsert !== undefined) values[0] = options.rowIdForInsert;

  if (Array.isArray(cells)) {
    let business: unknown[];
    if (cells.length === width) business = cells.slice(1);
    else if (cells.length <= width - 1) business = cells;
    else return { error: `表格「${sheet.name}」只有 ${width - 1} 个业务列，但提供了 ${cells.length} 个单元格。` };
    for (let index = 0; index < business.length; index += 1) {
      values[index + 1] = normalizeCellValue(business[index]);
      provided.add(index + 1);
    }
    return { values, provided };
  }
  if (isRecord(cells)) {
    for (const [key, value] of Object.entries(cells)) {
      const columnIndex = resolveColumnIndex(header, key);
      if (columnIndex < 0) {
        const columns = header.slice(1).map(cell => String(cell ?? '')).join('、');
        return { error: `表格「${sheet.name}」不存在列「${key}」。可用列：${columns || '（无）'}。` };
      }
      if (columnIndex === 0) {
        if (options.rowIdForInsert !== undefined) continue;
        const normalized = normalizeCellValue(value);
        if (normalized === null || (options.allowRowId !== undefined && normalized === options.allowRowId)) continue;
        return { error: '不允许通过 cells 修改 row_id。' };
      }
      values[columnIndex] = normalizeCellValue(value);
      provided.add(columnIndex);
    }
    return { values, provided };
  }
  return { error: 'cells 必须是对象（列名→值）或数组。' };
}

// ─── Executor ──────────────────────────────────────────────────────────────

export type TableFillExecutorMode = 'json' | 'sqlite';
export type TableFillMutationKind = 'read' | 'insert' | 'update' | 'delete' | 'sql' | 'legacy_dsl' | 'legacy_json' | 'finish' | 'noop';

export interface TableFillMutationRecord {
  tool: string;
  kind: TableFillMutationKind;
  sheetKey?: string;
  rowId?: string;
  statements?: string[];
  affectedSheetKeys?: string[];
}

export interface TableFillToolExecutorOptions {
  /** `sqlite` enables `execute_sql` (default); `json` rejects SQL. */
  mode?: TableFillExecutorMode;
  /** Engine consumed by `applySqlMutations`; required for SQL execution. */
  engine?: SqliteExecutorLike;
  /** Restricts writes and reads to these sheet keys when provided. */
  allowedSheetKeys?: readonly string[];
  now?: () => number;
}

export interface TableFillToolExecutor {
  readonly mode: TableFillExecutorMode;
  execute(call: FillToolCall): FillToolResult;
  executeAll(calls: readonly FillToolCall[]): FillToolResult[];
  /** Parses and applies a legacy `<tableEdit>` payload (SQL, DSL or JSON commands). */
  applyText(text: string): FillToolResult;
  getDatabase(): TableDatabase;
  getMutations(): readonly TableFillMutationRecord[];
  getFilledSheetKeys(): string[];
  getChangedSheetKeys(): string[];
  isFinished(): boolean;
  getFinishSummary(): string | undefined;
}

interface ExecutorState {
  database: TableDatabase;
  mutations: TableFillMutationRecord[];
  filledSheetKeys: Set<string>;
  finished: boolean;
  finishSummary?: string;
}

function parseToolArguments(raw: unknown): { args: Record<string, unknown> } | { error: string } {
  if (raw === undefined || raw === null || raw === '') return { args: {} };
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return { args: {} };
    try {
      const parsed = JSON.parse(trimmed);
      if (!isRecord(parsed)) return { error: '工具参数必须是 JSON 对象。' };
      return { args: parsed };
    } catch {
      return { error: '工具参数不是合法 JSON。' };
    }
  }
  if (isRecord(raw)) return { args: raw };
  return { error: '工具参数必须是 JSON 对象。' };
}

function assertAllowedSheet(options: TableFillToolExecutorOptions, sheetKey: string, sheetName: string): string | null {
  if (!options.allowedSheetKeys || options.allowedSheetKeys.length === 0) return null;
  if (options.allowedSheetKeys.includes(sheetKey)) return null;
  return `表格「${sheetName}」不在本次允许更新的范围内。`;
}

/** Compares sheet entries by stable JSON and returns changed sheet keys. */
export function diffChangedSheetKeys(previous: TableDatabase | null | undefined, next: TableDatabase | null | undefined): string[] {
  const prev = previous && typeof previous === 'object' ? previous as Record<string, unknown> : {};
  const curr = next && typeof next === 'object' ? next as Record<string, unknown> : {};
  const keys = new Set<string>();
  for (const key of Object.keys(prev)) if (key.startsWith('sheet_')) keys.add(key);
  for (const key of Object.keys(curr)) if (key.startsWith('sheet_')) keys.add(key);
  const changed: string[] = [];
  for (const key of keys) {
    if (stableStringify(prev[key]) !== stableStringify(curr[key])) changed.push(key);
  }
  return changed.sort();
}

function applySqlToState(
  state: ExecutorState,
  options: TableFillToolExecutorOptions,
  sqlText: string,
  toolName: string,
): FillToolResult {
  if (options.mode === 'json') return { ok: false, error: '当前为 JSON 模式，无法执行 SQL 指令。' };
  if (!options.engine) return { ok: false, error: 'SQLite 引擎不可用，无法执行 SQL 指令。' };
  const cleaned = stripHtmlCommentMarkers(sqlText).trim();
  if (!cleaned) return { ok: true, text: '未检测到可执行的 SQL 语句。', viaTool: true };
  let result;
  try {
    result = applySqlMutations(options.engine, state.database, cleaned);
  } catch (error) {
    return { ok: false, error: `SQL 执行失败：${error instanceof Error ? error.message : String(error)}` };
  }
  if (result.statements.length === 0) {
    return { ok: true, text: '未检测到可执行的 SQL 语句。', viaTool: true };
  }
  const disallowed = result.affectedSheetKeys.filter(key => options.allowedSheetKeys && options.allowedSheetKeys.length > 0 && !options.allowedSheetKeys.includes(key));
  if (disallowed.length > 0) {
    const names = disallowed.map(key => {
      const sheet = state.database[key];
      return sheet && typeof sheet === 'object' && 'name' in sheet ? String((sheet as TableSheet).name) : key;
    });
    return { ok: false, error: `SQL 修改了不允许更新的表格：${names.join('、')}。` };
  }
  state.database = result.database;
  for (const key of result.affectedSheetKeys) state.filledSheetKeys.add(key);
  state.mutations.push({
    tool: toolName,
    kind: 'sql',
    statements: [...result.statements],
    affectedSheetKeys: [...result.affectedSheetKeys],
  });
  const names = result.affectedSheetKeys.map(key => {
    const sheet = state.database[key];
    return sheet && typeof sheet === 'object' && 'name' in sheet ? String((sheet as TableSheet).name) : key;
  });
  const affectedText = names.length > 0 ? names.join('、') : '无';
  return {
    ok: true,
    text: `已执行 ${result.statements.length} 条 SQL 语句；受影响表格：${affectedText}。`,
    viaTool: true,
  };
}

function applyLegacyDslToState(
  state: ExecutorState,
  options: TableFillToolExecutorOptions,
  text: string,
): FillToolResult {
  const commands = extractLegacyDslCommands(text);
  if (commands.length === 0) return { ok: true, text: '未检测到表格修改指令。', viaTool: false };
  const entries = getTableSheets(state.database);
  const sheetKeys = entries.map(entry => entry.sheetKey);
  const parsed: ParsedLegacyDslCommand[] = [];
  for (const command of commands) {
    const item = parseLegacyDslCommand(command);
    if (!item) return { ok: false, error: `无法解析旧版填表指令：${command.slice(0, 120)}` };
    const sheetKey = sheetKeys[item.tableIndex];
    if (!sheetKey) return { ok: false, error: `旧版填表指令引用了不存在的表序号：${item.tableIndex}` };
    const sheet = state.database[sheetKey] as TableSheet;
    const blocked = assertAllowedSheet(options, sheetKey, sheet?.name ?? sheetKey);
    if (blocked) return { ok: false, error: blocked };
    parsed.push(item);
  }

  const nextDb = deepClone(state.database);
  const touched = new Set<string>();
  const counts = new Map<string, number>();
  for (const item of parsed) {
    const sheetKey = sheetKeys[item.tableIndex];
    const sheet = nextDb[sheetKey] as TableSheet;
    const header = requireSheetHeader(sheet);
    if ('error' in header) return { ok: false, error: header.error };
    const content = sheet.content as TableRow[];
    if (item.command === 'insertRow') {
      const rowId = allocateNextRowId(content.slice(1));
      const row: TableRow = [rowId];
      const data = item.data ?? {};
      for (let index = 0; index < header.length - 1; index += 1) {
        const raw = data[index] ?? data[String(index)];
        row.push(raw === undefined || raw === null ? '' : normalizeCellValue(raw) ?? '');
      }
      content.push(row);
    } else if (item.command === 'deleteRow') {
      const rowIndex = item.rowIndex as number;
      if (Number.isFinite(rowIndex) && content.length > rowIndex + 1) content.splice(rowIndex + 1, 1);
    } else {
      const rowIndex = item.rowIndex as number;
      const row = Number.isFinite(rowIndex) ? content[rowIndex + 1] : null;
      if (Array.isArray(row)) {
        for (const [key, raw] of Object.entries(item.data ?? {})) {
          const columnIndex = Number.parseInt(key, 10);
          if (!Number.isFinite(columnIndex) || columnIndex < 0) continue;
          const target = columnIndex + 1;
          if (target >= row.length) continue;
          row[target] = raw === null || raw === undefined ? null : normalizeCellValue(raw);
        }
      }
    }
    touched.add(sheetKey);
    counts.set(sheetKey, (counts.get(sheetKey) ?? 0) + 1);
  }
  state.database = nextDb;
  for (const sheetKey of touched) {
    state.filledSheetKeys.add(sheetKey);
    state.mutations.push({ tool: 'legacy_dsl', kind: 'legacy_dsl', sheetKey });
  }
  const names = [...touched].map(key => {
    const sheet = state.database[key];
    return sheet && typeof sheet === 'object' && 'name' in sheet ? String((sheet as TableSheet).name) : key;
  });
  const total = [...counts.values()].reduce((sum, value) => sum + value, 0);
  return {
    ok: true,
    text: `已执行 ${total} 条旧版填表指令，涉及表格：${names.join('、') || '无'}。`,
    viaTool: false,
  };
}

function applyJsonCallsToState(
  state: ExecutorState,
  options: TableFillToolExecutorOptions,
  calls: readonly FillToolCall[],
  executeOne: (call: FillToolCall) => FillToolResult,
): FillToolResult {
  const snapshotDb = deepClone(state.database);
  const snapshotFilled = new Set(state.filledSheetKeys);
  const snapshotMutationCount = state.mutations.length;
  const snapshotFinished = state.finished;
  const snapshotFinishSummary = state.finishSummary;
  const results: FillToolResult[] = [];
  for (const call of calls) results.push(executeOne(call));
  const failure = results.find((result): result is { ok: false; error: string } => !result.ok);
  if (failure) {
    state.database = snapshotDb;
    state.filledSheetKeys = snapshotFilled;
    state.mutations.length = snapshotMutationCount;
    state.finished = snapshotFinished;
    state.finishSummary = snapshotFinishSummary;
    return { ok: false, error: `JSON 指令执行失败：${failure.error}` };
  }
  state.mutations.push({ tool: 'legacy_json', kind: 'legacy_json' });
  return { ok: true, text: `已执行 ${calls.length} 条 JSON 填表指令。`, viaTool: false };
}

export function createTableFillToolExecutor(
  database: TableDatabase,
  options: TableFillToolExecutorOptions = {},
): TableFillToolExecutor {
  const mode: TableFillExecutorMode = options.mode === 'json' ? 'json' : 'sqlite';
  const resolvedOptions: TableFillToolExecutorOptions = { ...options, mode };
  const initialDb = deepClone(database);
  const state: ExecutorState = {
    database: deepClone(database),
    mutations: [],
    filledSheetKeys: new Set<string>(),
    finished: false,
  };

  const executeOne = (call: FillToolCall): FillToolResult => {
    if (!call || typeof call !== 'object') return { ok: false, error: '工具调用格式无效。' };
    const rawName = String(call.name ?? '').trim();
    const name = normalizeToolName(rawName);
    if (!name) return { ok: false, error: `未知工具：${rawName || '(空)'}` };
    const parsedArgs = parseToolArguments(call.arguments);
    if ('error' in parsedArgs) return { ok: false, error: parsedArgs.error };
    const args = parsedArgs.args;

    try {
      if (name === TABLE_FILL_TOOL_NAMES.FINISH_TABLE_UPDATE || name === TABLE_FILL_DONE_TOOL_NAME) {
        const confirmed = args.confirmed !== false;
        if (confirmed) {
          state.finished = true;
          const summary = typeof args.summary === 'string' && args.summary.trim() ? args.summary.trim() : undefined;
          state.finishSummary = summary ?? state.finishSummary;
        }
        state.mutations.push({ tool: name, kind: 'finish' });
        return {
          ok: true,
          text: confirmed ? '已确认本轮填表完成。' : '尚未确认完成，请继续提交修改。',
          viaTool: true,
        };
      }

      if (name === TABLE_FILL_TOOL_NAMES.READ_TABLE) {
        const resolved = resolveSheet(state.database, args.sheet);
        if ('error' in resolved) return { ok: false, error: resolved.error };
        const blocked = assertAllowedSheet(resolvedOptions, resolved.sheetKey, resolved.sheet.name);
        if (blocked) return { ok: false, error: blocked };
        const header = requireSheetHeader(resolved.sheet);
        if ('error' in header) return { ok: false, error: header.error };
        const content = resolved.sheet.content as TableRow[];
        const dataRows = content.slice(1);
        const offset = Math.max(0, Math.trunc(Number(args.offset) || 0));
        const limitValue = Number(args.limit);
        const limit = Number.isFinite(limitValue) && limitValue > 0 ? Math.trunc(limitValue) : dataRows.length;
        const rows = dataRows.slice(offset, offset + limit);
        state.mutations.push({ tool: name, kind: 'read', sheetKey: resolved.sheetKey });
        return {
          ok: true,
          text: JSON.stringify({
            sheetKey: resolved.sheetKey,
            name: resolved.sheet.name,
            headers: header,
            offset,
            totalRows: dataRows.length,
            rows,
          }),
          viaTool: true,
        };
      }

      if (name === TABLE_FILL_TOOL_NAMES.INSERT_ROW) {
        const resolved = resolveSheet(state.database, args.sheet);
        if ('error' in resolved) return { ok: false, error: resolved.error };
        const blocked = assertAllowedSheet(resolvedOptions, resolved.sheetKey, resolved.sheet.name);
        if (blocked) return { ok: false, error: blocked };
        const header = requireSheetHeader(resolved.sheet);
        if ('error' in header) return { ok: false, error: header.error };
        if (args.cells === undefined) return { ok: false, error: 'insert_row 缺少 cells 参数。' };
        const content = resolved.sheet.content as TableRow[];
        const rowId = allocateNextRowId(content.slice(1));
        const built = parseCellPayload(resolved.sheet, header, args.cells, { rowIdForInsert: rowId });
        if ('error' in built) return { ok: false, error: built.error };
        content.push(built.values);
        state.filledSheetKeys.add(resolved.sheetKey);
        state.mutations.push({ tool: name, kind: 'insert', sheetKey: resolved.sheetKey, rowId });
        return {
          ok: true,
          text: `已向表格「${resolved.sheet.name}」插入新行，row_id = ${rowId}。`,
          viaTool: true,
        };
      }

      if (name === TABLE_FILL_TOOL_NAMES.UPDATE_ROW) {
        const resolved = resolveSheet(state.database, args.sheet);
        if ('error' in resolved) return { ok: false, error: resolved.error };
        const blocked = assertAllowedSheet(resolvedOptions, resolved.sheetKey, resolved.sheet.name);
        if (blocked) return { ok: false, error: blocked };
        const header = requireSheetHeader(resolved.sheet);
        if ('error' in header) return { ok: false, error: header.error };
        const rowId = resolveRowIdArg(args);
        if (!rowId) return { ok: false, error: 'update_row 缺少 row_id 参数。' };
        if (args.cells === undefined) return { ok: false, error: 'update_row 缺少 cells 参数。' };
        const content = resolved.sheet.content as TableRow[];
        const located = findRowIndexByRowId(content, rowId);
        if (located.error) return { ok: false, error: located.error };
        const row = content[located.index];
        const built = parseCellPayload(resolved.sheet, header, args.cells, { allowRowId: rowId });
        if ('error' in built) return { ok: false, error: built.error };
        const nextRow: TableRow = row.slice();
        while (nextRow.length < header.length) nextRow.push(null);
        for (const columnIndex of built.provided) {
          if (columnIndex <= 0) continue;
          nextRow[columnIndex] = built.values[columnIndex];
        }
        nextRow[0] = rowId;
        content[located.index] = nextRow;
        state.filledSheetKeys.add(resolved.sheetKey);
        state.mutations.push({ tool: name, kind: 'update', sheetKey: resolved.sheetKey, rowId });
        return { ok: true, text: `已更新表格「${resolved.sheet.name}」中 row_id = ${rowId} 的行。`, viaTool: true };
      }

      if (name === TABLE_FILL_TOOL_NAMES.DELETE_ROW) {
        const resolved = resolveSheet(state.database, args.sheet);
        if ('error' in resolved) return { ok: false, error: resolved.error };
        const blocked = assertAllowedSheet(resolvedOptions, resolved.sheetKey, resolved.sheet.name);
        if (blocked) return { ok: false, error: blocked };
        const rowId = resolveRowIdArg(args);
        if (!rowId) return { ok: false, error: 'delete_row 缺少 row_id 参数。' };
        const content = resolved.sheet.content as TableRow[];
        const located = findRowIndexByRowId(content, rowId);
        if (located.error) return { ok: false, error: located.error };
        content.splice(located.index, 1);
        state.filledSheetKeys.add(resolved.sheetKey);
        state.mutations.push({ tool: name, kind: 'delete', sheetKey: resolved.sheetKey, rowId });
        return { ok: true, text: `已从表格「${resolved.sheet.name}」删除 row_id = ${rowId} 的行。`, viaTool: true };
      }

      if (name === TABLE_FILL_TOOL_NAMES.EXECUTE_SQL || name === TABLE_FILL_SQL_TOOL_NAME) {
        const sql = typeof args.sql === 'string' ? args.sql : '';
        if (!sql.trim()) return { ok: false, error: `${name} 缺少字符串参数 sql。` };
        return applySqlToState(state, resolvedOptions, sql, name);
      }

      return { ok: false, error: `未知工具：${rawName}` };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  };

  const execute = (call: FillToolCall): FillToolResult => executeOne(call);

  const applyText = (text: string): FillToolResult => {
    const raw = String(text ?? '').trim();
    if (!raw) {
      state.mutations.push({ tool: 'noop', kind: 'noop' });
      return { ok: true, text: '空指令，无修改。', viaTool: false };
    }
    const cleaned = stripHtmlCommentMarkers(raw).trim();
    if (!cleaned) {
      state.mutations.push({ tool: 'noop', kind: 'noop' });
      return { ok: true, text: '空指令，无修改。', viaTool: false };
    }

    const startsWithJson = /^[\[{]/.test(cleaned) || /^```json\b/i.test(cleaned);
    if (startsWithJson) {
      const calls = parseJsonCommandCalls(cleaned);
      if (calls) return applyJsonCallsToState(state, resolvedOptions, calls, executeOne);
    }
    const startsWithSql = /^(?:INSERT|REPLACE|UPDATE|DELETE|WITH)\b/i.test(cleaned);
    if (startsWithSql) {
      return applySqlToState(state, resolvedOptions, cleaned, 'legacy_table_edit');
    }
    const embeddedCalls = parseJsonCommandCalls(cleaned);
    if (embeddedCalls) return applyJsonCallsToState(state, resolvedOptions, embeddedCalls, executeOne);
    if (LEGACY_DSL_COMMAND_PATTERN.test(cleaned)) {
      return applyLegacyDslToState(state, resolvedOptions, cleaned);
    }
    if (isSqlContent(cleaned)) {
      return applySqlToState(state, resolvedOptions, cleaned, 'legacy_table_edit');
    }
    state.mutations.push({ tool: 'noop', kind: 'noop' });
    return { ok: true, text: '未检测到可执行的表格指令。', viaTool: false };
  };

  return {
    mode,
    execute,
    executeAll(calls: readonly FillToolCall[]): FillToolResult[] {
      return (Array.isArray(calls) ? calls : []).map(call => execute(call));
    },
    applyText,
    getDatabase(): TableDatabase {
      return state.database;
    },
    getMutations(): readonly TableFillMutationRecord[] {
      return state.mutations;
    },
    getFilledSheetKeys(): string[] {
      return [...state.filledSheetKeys];
    },
    getChangedSheetKeys(): string[] {
      return diffChangedSheetKeys(initialDb, state.database);
    },
    isFinished(): boolean {
      return state.finished;
    },
    getFinishSummary(): string | undefined {
      return state.finishSummary;
    },
  };
}

// ─── Unified model turn application ────────────────────────────────────────

export interface TableFillTurn {
  content?: unknown;
  toolCalls?: readonly FillToolCall[] | null;
}

export interface TableFillTurnResult {
  ok: boolean;
  viaTool: boolean;
  results: FillToolResult[];
  error?: string;
  text: string;
  changedSheetKeys: string[];
  filledSheetKeys: string[];
  finished: boolean;
}

/**
 * Applies one model turn: tool calls are executed first; non-tool models fall
 * back to `<tableEdit>` / DSL / JSON blocks in `content`.
 */
export function applyTableFillTurn(
  executor: TableFillToolExecutor,
  turn: TableFillTurn | null | undefined,
): TableFillTurnResult {
  const content = typeof turn?.content === 'string' ? turn.content : '';
  const calls = Array.isArray(turn?.toolCalls) ? turn!.toolCalls! : [];
  const results: FillToolResult[] = [];
  let viaTool = false;

  const failureResult = (): TableFillTurnResult => ({
    ok: false,
    viaTool,
    results,
    error: results.filter((item): item is { ok: false; error: string } => !item.ok).map(item => item.error).join('；'),
    text: content,
    changedSheetKeys: executor.getChangedSheetKeys(),
    filledSheetKeys: executor.getFilledSheetKeys(),
    finished: executor.isFinished(),
  });

  if (calls.length > 0) {
    viaTool = true;
    for (const call of calls) results.push(executor.execute(call));
    const failed = results.find(result => !result.ok);
    if (failed) return failureResult();
    const mutated = calls.some(call => {
      const name = normalizeToolName(call?.name);
      return name === TABLE_FILL_TOOL_NAMES.INSERT_ROW || name === TABLE_FILL_TOOL_NAMES.UPDATE_ROW
        || name === TABLE_FILL_TOOL_NAMES.DELETE_ROW || name === TABLE_FILL_TOOL_NAMES.EXECUTE_SQL
        || name === TABLE_FILL_SQL_TOOL_NAME;
    });
    if (!mutated && content.trim()) {
      const block = extractTableEditText(content, { lastPairOnly: true, allowCommentFallback: true });
      const fallback = block ?? (LEGACY_DSL_COMMAND_PATTERN.test(content) || parseJsonCommandCalls(content) ? content : null);
      if (fallback) {
        const applied = executor.applyText(fallback);
        results.push(applied);
        if (!applied.ok) return failureResult();
      }
    }
    return {
      ok: true,
      viaTool,
      results,
      text: content,
      changedSheetKeys: executor.getChangedSheetKeys(),
      filledSheetKeys: executor.getFilledSheetKeys(),
      finished: executor.isFinished(),
    };
  }

  const block = extractTableEditText(content, { lastPairOnly: true, allowCommentFallback: true });
  const fallbackText = block !== null
    ? block
    : (LEGACY_DSL_COMMAND_PATTERN.test(content) || parseJsonCommandCalls(content) ? content : null);
  if (fallbackText === null) {
    return {
      ok: true,
      viaTool: false,
      results,
      text: content,
      changedSheetKeys: executor.getChangedSheetKeys(),
      filledSheetKeys: executor.getFilledSheetKeys(),
      finished: executor.isFinished(),
    };
  }
  const result = executor.applyText(fallbackText);
  results.push(result);
  if (!result.ok) return failureResult();
  return {
    ok: true,
    viaTool: false,
    results,
    text: content,
    changedSheetKeys: executor.getChangedSheetKeys(),
    filledSheetKeys: executor.getFilledSheetKeys(),
    finished: executor.isFinished(),
  };
}
