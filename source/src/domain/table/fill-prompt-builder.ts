/**
 * domain/table/fill-prompt-builder.ts — Production prompt assembly for AI table fill.
 *
 * Builds `AiChatMessage[]` from user-configured `charCardPrompt` (segment array
 * or plain string, with clean SQL table-fill fallback), serialized target sheets
 * (DDL, headers, all existing rows including `row_id`, and `sourceData` notes/nodes),
 * AI-floor-sliced conversation context with extract/exclude boundary rules,
 * collected worldbook context, and optional manual extra hints.
 *
 * Pure functions only. Zero global mutable state, zero side-effect imports.
 */

import { isAiFloor } from '../../core/ai-floor';
import type { ChatMessageRecord, ISqliteEngine, Logger } from '../../core/contracts';
import { mapSqlColumnIdentifiers, resolvePhysicalTableName } from '../../core/sheet-identity';
import { generateFallbackDDL, parseDDLColumnNames } from '../../core/sql-ddl';
import {
  NameMapper,
  TemplateEvalContext,
  evaluateDbSqlVariables,
  evaluateIfBlocks,
  evaluateNumericTags,
} from '../../core/template-vars';
import { getSortedSheets, isSheetKey, type TableCatalog, type TableCellValue, type TableSheet } from '../../core/table-model';
import type { AiChatMessage, AiMessageRole, FillGroupPlan, TableLockBucket } from '../contracts';
import { createDefaultCharCardPromptSegments } from '../settings/defaults';
import { filterFlightModeHiddenRows } from './flight-mode';
import { readNumericConfigExtra } from './sheet-extras';
import { getSummaryIndexColumnIndex } from './summary-timeline';
import { resolveLockStateForSheet } from './table-lock-manager';

export interface BoundaryRulePair {
  readonly start: string;
  readonly end: string;
}

export interface CharCardPromptSegment {
  readonly role?: string;
  readonly content?: string;
  readonly deletable?: boolean;
  readonly mainSlot?: string;
  readonly isMain?: boolean;
  readonly isMain2?: boolean;
}

export interface BuildTableFillMessagesOptions {
  readonly group: FillGroupPlan;
  readonly catalog: TableCatalog;
  readonly chat: readonly ChatMessageRecord[];
  readonly physicalTableNames?: ReadonlyMap<string, string>;
  readonly contextDepth?: number;
  readonly tableContextExtractRules?: readonly BoundaryRulePair[];
  readonly tableContextExcludeRules?: readonly BoundaryRulePair[];
  readonly charCardPrompt?: string | readonly CharCardPromptSegment[];
  readonly worldbookText?: string;
  /** Worldbook text excluding DB-generated entries (`$9`). Falls back to `worldbookText` when omitted. */
  readonly nonDbWorldbookText?: string;
  /** Latest plot progression history text (`$6`). */
  readonly lastPlotHistory?: string;
  readonly extraHint?: string;
  readonly userName?: string;
  /** User persona description (`$U`, falling back to `userName` when empty). */
  readonly personaDescription?: string;
  readonly characterDescription?: string;
  /** Optional hidden chronicle row IDs from flight mode (filtered out of prompt projection). */
  readonly hiddenChronicleRowIds?: readonly string[];
  /**
   * Per-sheet identity lock buckets (`rowIds` / `colNames` / `cells`) for the
   * current scope. Locked targets are emitted as `-- [锁定]` soft-constraint
   * comments in the serialized table text (baseline SQLite-mode parity).
   */
  readonly lockBucketsBySheetKey?: Readonly<Record<string, TableLockBucket>>;
  /**
   * Per-sheet special-index (summary code column) lock flags. Sheets flagged
   * `true` get a `特殊索引锁定` soft-constraint line in the lock note.
   */
  readonly specialIndexLocksBySheetKey?: Readonly<Record<string, boolean>>;
  /**
   * Flight mode active: visible chronicle rows are sent in full (baseline
   * `resolvePromptRowWindow_ACU` exception). Defaults to deriving from a
   * non-empty `hiddenChronicleRowIds` when omitted.
   */
  readonly flightModeEnabled?: boolean;
  /** Optional inclusive upper bound on `chat` message indices (used for catch-up waves). */
  readonly maxContextMessageIndex?: number;
  /**
   * Optional inclusive lower bound on `chat` message indices. When provided,
   * the conversation context is exactly this window (used for backlog waves
   * so skipped/already-covered floors never enter the prompt).
   */
  readonly minContextMessageIndex?: number;
  /**
   * Native-tools mode: the configured prompt's main section is rewritten to
   * require `table_sql` submissions (the caller must also mount
   * `TABLE_FILL_NATIVE_TOOLS` on the gateway request).
   */
  readonly nativeToolsEnabled?: boolean;
  // ── `core/template-vars` evaluation wiring (trusted template text only) ──
  /** SQLite engine enabling `{[db...]}` / `{[sql...]}` evaluation. Omit to skip DB variables. */
  readonly sqliteEngine?: ISqliteEngine;
  /** Name mapper for DB variables; defaults to `NameMapper.fromCatalog(effectiveCatalog)` when an engine is given. */
  readonly nameMapper?: NameMapper;
  /** Shared per-fill variable store; a fresh one is created per call when omitted. */
  readonly templateCtx?: TemplateEvalContext;
  /** Seed match text for `<if seed/keyword/regex>`; defaults to the selected `$1` context raw text. */
  readonly seedContent?: string;
  /** Set `false` to skip all template evaluation (e.g. promptTemplateSettings.enabled === false). */
  readonly promptTemplateEnabled?: boolean;
  readonly maxNestingDepth?: number;
  readonly rng?: () => number;
  readonly logger?: Logger;
}

const TABLE_SQL_TOOL_SECTION = `分析完成后，有修改时必须调用 table_sql 工具提交，可以分批提交：
- sql 参数填写本批新增的完整语句，只允许 INSERT / UPDATE / DELETE，例如：
INSERT INTO table_name (col1, col2) VALUES ('值1', '值2');
UPDATE table_name SET col1 = '新值' WHERE row_id = 1;
DELETE FROM table_name WHERE row_id = 2;
- 收到回执后，逐表对照原任务、正文和表格规则核对遗漏（包括必要的纪要）。后续只提交尚未接收的修改。
- 各表按自身规则填写。无需更新的表省略，允许留空且没有填写依据的表或字段保留原样。
- 确认没有待提交的修改时，单独调用 table_fill_done（confirmed 填 true）。整批无需修改时，首轮直接调用 table_fill_done。
- 表格修改只能通过 table_sql 工具提交，正文中不要再写任何 SQL。`;

/**
 * Rewrites a trusted prompt segment's output section into the native-tools
 * variant (legacy `buildTableSqlToolPrompt_ACU` semantics): the
 * `## 输出格式（严格执行）` … `## 关键规则` span is replaced with the tool
 * submission section, keeping the segment's `<thought>` steps. Content
 * without both markers is returned unchanged (callers still mount the tools,
 * and the text fallback path remains available if the model replies in prose).
 */
export function buildTableSqlToolPrompt(content: string): string {
  if (!content.trim()) return content;
  const thoughtStart = content.indexOf('<thought>');
  const thoughtEnd = content.indexOf('</thought>', thoughtStart);
  if (thoughtStart < 0 || thoughtEnd < 0) return content;
  const steps = content.slice(thoughtStart + '<thought>'.length, thoughtEnd).trim();
  const sectionStart = content.indexOf('## 输出格式（严格执行）');
  const sectionEnd = content.indexOf('## 关键规则', sectionStart);
  if (sectionStart < 0 || sectionEnd < 0) return content;
  const section = `## 输出格式（严格执行）\n\n先在正文中完成分析，可写在 <thought></thought> 内：\n${steps}\n\n${TABLE_SQL_TOOL_SECTION}\n\n`;
  const replaced = `${content.slice(0, sectionStart)}${section}${content.slice(sectionEnd)}`;
  return replaced.replace(
    '现在开始按此格式执行填表任务。',
    '现在开始分析，提交需要的修改，并在核对后调用 table_fill_done 结束本轮。',
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeAiRole(raw: unknown): AiMessageRole {
  const lowered = String(raw ?? '').trim().toLowerCase();
  if (lowered === 'system') return 'system';
  if (lowered === 'assistant') return 'assistant';
  return 'user';
}

function getSheet(catalog: TableCatalog, sheetKey: string): TableSheet | null {
  if (!isSheetKey(sheetKey)) return null;
  const entry = catalog[sheetKey];
  if (entry && typeof entry === 'object' && 'content' in entry) {
    return entry as TableSheet;
  }
  return null;
}

function safeResolvePhysicalName(
  sheet: TableSheet,
  sheetKey: string,
  physicalTableNames?: ReadonlyMap<string, string>,
): string {
  const mapped = physicalTableNames?.get(sheetKey);
  if (mapped && mapped.trim().length > 0) {
    return mapped.trim();
  }
  try {
    return resolvePhysicalTableName(sheet.name, sheetKey);
  } catch {
    return sheetKey;
  }
}

function pushRulePair(
  rules: BoundaryRulePair[],
  seen: Set<string>,
  start: string,
  end: string,
): void {
  const s = start.trim();
  const e = end.trim();
  if (!s || !e) return;
  const dedupKey = `${s}\u0000${e}`;
  if (seen.has(dedupKey)) return;
  seen.add(dedupKey);
  rules.push({ start: s, end: e });
}

function expandTagTokens(tagsRaw: unknown): BoundaryRulePair[] {
  const rawTokens: string[] = [];
  if (typeof tagsRaw === 'string') {
    for (const part of tagsRaw.split(/[,，;；\r\n]+/)) {
      const trimmed = part.trim();
      if (trimmed) rawTokens.push(trimmed);
    }
  } else if (Array.isArray(tagsRaw)) {
    for (const item of tagsRaw) {
      if (typeof item === 'string' && item.trim()) {
        rawTokens.push(item.trim());
      }
    }
  }

  const pairs: BoundaryRulePair[] = [];
  for (const token of rawTokens) {
    // Strip wrapping angle brackets if caller passed `<tag>` instead of `tag`.
    let tagName = token;
    if (tagName.startsWith('<') && tagName.endsWith('>') && tagName.length > 2) {
      tagName = tagName.slice(1, -1).trim();
    }
    if (tagName.startsWith('/')) {
      tagName = tagName.slice(1).trim();
    }
    if (!tagName) continue;
    pairs.push({ start: `<${tagName}>`, end: `</${tagName}>` });
  }
  return pairs;
}

/**
 * Parses boundary rule pairs safely from untrusted profile settings.
 * Optionally merges `tagsRaw` (e.g. `tableContextExtractTags` / `tableContextExcludeTags`),
 * expanding each tag name into `{ start: '<tag>', end: '</tag>' }`.
 */
export function parseBoundaryRulePairs(raw: unknown, tagsRaw?: unknown): BoundaryRulePair[] {
  const rules: BoundaryRulePair[] = [];
  const seen = new Set<string>();

  if (Array.isArray(raw)) {
    for (const item of raw) {
      let start = '';
      let end = '';
      if (typeof item === 'string') {
        const idx = item.indexOf('|');
        if (idx > 0) {
          start = item.slice(0, idx).trim();
          end = item.slice(idx + 1).trim();
        }
      } else if (isPlainRecord(item)) {
        start = String(item['start'] ?? item['begin'] ?? item['open'] ?? '').trim();
        end = String(item['end'] ?? item['close'] ?? item['finish'] ?? '').trim();
      }
      pushRulePair(rules, seen, start, end);
    }
  }

  if (tagsRaw !== undefined && tagsRaw !== null) {
    for (const pair of expandTagTokens(tagsRaw)) {
      pushRulePair(rules, seen, pair.start, pair.end);
    }
  }

  return rules;
}

/**
 * Parses `charCardPrompt` safely from untrusted profile settings.
 */
export function parseCharCardPrompt(
  raw: unknown,
): string | CharCardPromptSegment[] | undefined {
  if (typeof raw === 'string') {
    return raw.trim().length > 0 ? raw : undefined;
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    return undefined;
  }
  const segments: CharCardPromptSegment[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const content = typeof item['content'] === 'string' ? item['content'] : String(item['content'] ?? '');
    const role = typeof item['role'] === 'string' ? item['role'] : 'user';
    const segment: {
      role: string;
      content: string;
      deletable?: boolean;
      mainSlot?: string;
      isMain?: boolean;
      isMain2?: boolean;
    } = { role, content };
    if (typeof item['deletable'] === 'boolean') segment.deletable = item['deletable'];
    if (typeof item['mainSlot'] === 'string') segment.mainSlot = item['mainSlot'];
    if (typeof item['isMain'] === 'boolean') segment.isMain = item['isMain'];
    if (typeof item['isMain2'] === 'boolean') segment.isMain2 = item['isMain2'];
    segments.push(segment);
  }
  return segments.length > 0 ? segments : undefined;
}

function removeDelimitedSegments(text: string, rule: BoundaryRulePair): string {
  if (!rule.start || !rule.end) return text;
  let result = '';
  let cursor = 0;

  while (cursor < text.length) {
    const startIdx = text.indexOf(rule.start, cursor);
    if (startIdx < 0) {
      result += text.slice(cursor);
      break;
    }
    result += text.slice(cursor, startIdx);
    const endSearchFrom = startIdx + rule.start.length;
    const endIdx = text.indexOf(rule.end, endSearchFrom);
    if (endIdx < 0) {
      // Unclosed exclude marker: stop skipping so trailing prose isn't accidentally swallowed.
      result += text.slice(startIdx);
      break;
    }
    cursor = endIdx + rule.end.length;
  }

  return result;
}

function extractDelimitedSegments(text: string, rule: BoundaryRulePair): string[] {
  if (!rule.start || !rule.end) return [];
  const extracted: string[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    const startIdx = text.indexOf(rule.start, cursor);
    if (startIdx < 0) break;
    const contentStart = startIdx + rule.start.length;
    const endIdx = text.indexOf(rule.end, contentStart);
    if (endIdx < 0) break;
    const segment = text.slice(contentStart, endIdx).trim();
    if (segment.length > 0) {
      extracted.push(segment);
    }
    cursor = endIdx + rule.end.length;
  }

  return extracted;
}

/**
 * Applies optional extract and exclude boundary rules to a message text.
 * Uses literal `indexOf` scanning (no regex backtracking risk).
 */
export function applyContextBoundaryRules(
  text: string,
  extractRules?: readonly BoundaryRulePair[],
  excludeRules?: readonly BoundaryRulePair[],
): string {
  if (!text) return '';

  const validExtract = (extractRules ?? []).filter(r => r.start.length > 0 && r.end.length > 0);
  const validExclude = (excludeRules ?? []).filter(r => r.start.length > 0 && r.end.length > 0);

  let working = text;
  if (validExtract.length > 0) {
    const matches: string[] = [];
    for (const rule of validExtract) {
      matches.push(...extractDelimitedSegments(text, rule));
    }
    working = matches.join('\n\n');
  }

  for (const rule of validExclude) {
    if (!working) break;
    working = removeDelimitedSegments(working, rule);
  }

  return working.trim();
}

export const DEFAULT_FILL_CONTEXT_DEPTH = 3;

/**
 * Selects conversation messages respecting AI-floor `contextDepth`
 * (counted strictly with `isAiFloor`).
 *
 * - `contextDepth` of 0/undefined falls back to {@link DEFAULT_FILL_CONTEXT_DEPTH}
 *   (legacy `autoUpdateThreshold || 3`) — never to the whole chat history.
 * - `minContextMessageIndex`, when provided, selects exactly
 *   `[min, max]` (explicit backlog-wave windows) regardless of depth.
 */
export function selectContextMessages(
  chat: readonly ChatMessageRecord[],
  options: {
    readonly contextDepth?: number;
    readonly maxContextMessageIndex?: number;
    readonly minContextMessageIndex?: number;
  } = {},
): ChatMessageRecord[] {
  if (chat.length === 0) return [];
  const upperBound =
    options.maxContextMessageIndex !== undefined && Number.isInteger(options.maxContextMessageIndex)
      ? Math.max(-1, Math.min(options.maxContextMessageIndex, chat.length - 1))
      : chat.length - 1;
  if (upperBound < 0) return [];

  if (options.minContextMessageIndex !== undefined && Number.isInteger(options.minContextMessageIndex)) {
    const lowerBound = Math.max(0, Math.min(options.minContextMessageIndex, upperBound + 1));
    return chat.slice(lowerBound, upperBound + 1).filter(msg => !msg.is_system);
  }

  const sliced = chat.slice(0, upperBound + 1);

  const rawDepth = options.contextDepth;
  const depth =
    rawDepth !== undefined && Number.isFinite(rawDepth) && rawDepth > 0
      ? Math.floor(rawDepth)
      : DEFAULT_FILL_CONTEXT_DEPTH;

  let aiSeen = 0;
  let startIdx = 0;
  let foundEarliest = false;

  for (let i = sliced.length - 1; i >= 0; i -= 1) {
    if (isAiFloor(sliced[i])) {
      aiSeen += 1;
      if (aiSeen === depth) {
        startIdx = i;
        foundEarliest = true;
        break;
      }
    }
  }

  if (foundEarliest && startIdx > 0 && sliced[startIdx - 1]?.is_user) {
    startIdx -= 1;
  }

  return sliced.slice(startIdx).filter(msg => !msg.is_system);
}

/**
 * Builds the worldbook keyword-match scan text for table fill.
 *
 * Baseline parity (`prompt-prepare.ts`): the scan text is the same message
 * window fed into the fill prompt (`messagesText`), i.e. the full
 * `selectContextMessages` window for this fill — NOT a narrower slice such
 * as the last `max(2, depth * 2)` raw messages, which misses keyword hits
 * in earlier floors of the context window (and in non-AI floors between
 * them). Callers (e.g. `TableDomainService.buildFillMessages`) should use
 * this helper instead of hand-slicing the chat for worldbook matching.
 */
export function buildWorldbookMatchText(
  chat: readonly ChatMessageRecord[],
  options: {
    readonly contextDepth?: number;
    readonly maxContextMessageIndex?: number;
    readonly minContextMessageIndex?: number;
  } = {},
): string {
  return selectContextMessages(chat, options)
    .map(msg => (typeof msg.mes === 'string' ? msg.mes : String(msg.mes ?? '')))
    .join('\n');
}

function formatConversationContext(
  messages: readonly ChatMessageRecord[],
  extractRules?: readonly BoundaryRulePair[],
  excludeRules?: readonly BoundaryRulePair[],
): string {
  const formatted: string[] = [];

  for (const msg of messages) {
    const rawText = typeof msg.mes === 'string' ? msg.mes : String(msg.mes ?? '');
    const filtered = applyContextBoundaryRules(rawText, extractRules, excludeRules);
    if (!filtered) continue;

    const speaker = msg.is_user
      ? 'User'
      : msg.is_system
        ? 'System'
        : msg.role === 'tool'
          ? 'Tool'
          : 'Assistant';
    formatted.push(`${speaker}: ${filtered}`);
  }

  return formatted.join('\n\n');
}

/** Lock/flight context for SQLite-mode sheet serialization (baseline parity). */
export interface SerializeSheetsLockContext {
  readonly lockBucketsBySheetKey?: Readonly<Record<string, TableLockBucket>>;
  readonly specialIndexLocksBySheetKey?: Readonly<Record<string, boolean>>;
  readonly flightModeEnabled?: boolean;
}

/**
 * SQL-mode lock soft-constraint comment (baseline
 * `buildSqlLockPromptNote_ACU`): `-- [锁定]` lines listing locked
 * rows/columns/cells (plus special-index locks) in AI-visible identity
 * terms. Returns `''` when nothing is locked for the sheet.
 */
export function buildSqlLockPromptNote(
  sheetKey: string,
  sheet: TableSheet,
  lockContext?: SerializeSheetsLockContext,
): string {
  try {
    const parts: string[] = [];
    const bucket = lockContext?.lockBucketsBySheetKey?.[sheetKey];
    if (bucket) {
      const state = resolveLockStateForSheet(bucket, sheet);
      if (state.rowIds.size > 0) {
        parts.push(`锁定行（禁止 UPDATE/DELETE）：row_id ∈ [${[...state.rowIds].join(', ')}]`);
      }
      if (state.colNames.size > 0) {
        parts.push(`锁定列（禁止修改该列任何值）：${[...state.colNames].map(name => `「${name}」`).join('、')}`);
      }
      if (state.cells.length > 0) {
        parts.push(
          `锁定单元格（禁止修改）：${state.cells.map(([rowId, colName]) => `(row_id=${rowId}, 列「${colName}」)`).join('、')}`,
        );
      }
    }
    if (lockContext?.specialIndexLocksBySheetKey?.[sheetKey] === true) {
      const indexCol = getSummaryIndexColumnIndex(sheet);
      const header = indexCol >= 1 ? String(sheet.content[0]?.[indexCol] ?? '') : '';
      parts.push(header ? `特殊索引锁定（禁止修改编码列「${header}」）` : '特殊索引锁定（禁止修改编码列）');
    }
    if (parts.length === 0) return '';
    return `-- [锁定] 用户已锁定以下目标，请勿在 SQL 中修改它们（违规修改会被系统自动回滚）：\n${parts.map(part => `--   ${part}`).join('\n')}`;
  } catch {
    // Soft-constraint injection failure must not break prompt building.
    return '';
  }
}

function formatPromptCellValue(value: TableCellValue | undefined): string {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[\r\n]+/g, ' ');
}

/**
 * Resolves the SQL column names shown in the commented data header: DDL
 * sqlNames are authoritative when they align with the sheet headers
 * (baseline `columnMappings.map(mapping => mapping.sqlName)` semantics).
 */
function resolvePromptSqlColumnNames(
  ddl: string,
  headers: readonly TableCellValue[],
): string[] {
  try {
    const parsed = parseDDLColumnNames(ddl);
    if (parsed.length === headers.length && parsed.length > 0) return parsed;
  } catch {
    // fall through to header mapping
  }
  try {
    const mapped = mapSqlColumnIdentifiers(headers).mappings.map(mapping => mapping.sqlName);
    if (mapped.length === headers.length && mapped.length > 0) return mapped;
  } catch {
    // fall through to raw headers
  }
  return headers.map(header => String(header ?? ''));
}

interface FillRowWindow {
  readonly rows: readonly (readonly TableCellValue[])[];
  readonly limitNote?: string;
}

/**
 * Baseline `resolvePromptRowWindow_ACU` semantics: fixed summary tables
 * （纪要表/总结表） default to the latest 10 rows when `sendLatestRows` is
 * unset/0 (flight-mode chronicles excepted: all visible rows); other
 * tables honor a positive `sendLatestRows` window.
 */
function resolveFillRowWindow(
  sheet: TableSheet,
  dataRows: readonly (readonly TableCellValue[])[],
  flightModeEnabled: boolean,
): FillRowWindow {
  const tableName = String(sheet.name ?? '').trim();
  const isChronicleTable = tableName === '纪要表';
  const isFixedSummaryTable = isChronicleTable || tableName === '总结表';

  if (isFixedSummaryTable) {
    if (flightModeEnabled && isChronicleTable) return { rows: dataRows };
    const sendLatestRows = resolveSendLatestRows(sheet);
    const limit = sendLatestRows > 0 ? sendLatestRows : 10;
    if (dataRows.length > limit) {
      const rows = dataRows.slice(-limit);
      return {
        rows,
        limitNote: sendLatestRows > 0
          ? `Showing last ${rows.length} of ${dataRows.length} entries (sendLatestRows=${sendLatestRows}).`
          : `Showing last ${rows.length} of ${dataRows.length} entries (summary table fixed limit).`,
      };
    }
    return { rows: dataRows };
  }

  const sendLatestRows = resolveSendLatestRows(sheet);
  if (sendLatestRows > 0 && dataRows.length > sendLatestRows) {
    const rows = dataRows.slice(-sendLatestRows);
    return {
      rows,
      limitNote: `Showing last ${rows.length} of ${dataRows.length} entries (sendLatestRows=${sendLatestRows}).`,
    };
  }
  return { rows: dataRows };
}

function asSqlComment(prefix: string, text: string): string {
  return `-- ${prefix}: ${text.replace(/\n/g, '\n-- ')}`;
}

/**
 * Serializes one sheet in baseline SQLite-mode prompt format
 * (`formatTableForSqliteMode`): DDL, authority/table-name comments,
 * Note/INSERT/UPDATE/DELETE `--` guidance comments, commented tabular
 * current-data rows, and the `-- [锁定]` soft-constraint note when locks
 * are supplied via `lockContext`.
 */
function formatSheetForSqlitePrompt(
  sheet: TableSheet,
  sheetKey: string,
  physicalName: string,
  templateEval?: SerializeSheetsTemplateEval,
  lockContext?: SerializeSheetsLockContext,
): string {
  const headers: readonly TableCellValue[] =
    sheet.content[0] && sheet.content[0].length > 0 ? sheet.content[0] : ['row_id'];
  const ddl =
    sheet.sourceData.ddl && sheet.sourceData.ddl.trim().length > 0
      ? sheet.sourceData.ddl.trim()
      : generateFallbackDDL(physicalName, headers, sheet.name);

  const lines: string[] = [
    ddl,
    '-- SQL 写入时，以上 CREATE TABLE 中的列名是本轮唯一权威；Note/Trigger 中与其不一致的示例不得照抄，必须按上述列名改写。',
    `-- SQL 写入必须严格使用本表上方 CREATE TABLE 中的表名 ${physicalName}；不得使用其他名称。`,
  ];

  if (sheet.sourceData.note?.trim()) lines.push(asSqlComment('Note', sheet.sourceData.note.trim()));
  if (sheet.sourceData.insertNode?.trim()) lines.push(asSqlComment('INSERT', sheet.sourceData.insertNode.trim()));
  if (sheet.sourceData.updateNode?.trim()) lines.push(asSqlComment('UPDATE', sheet.sourceData.updateNode.trim()));
  if (sheet.sourceData.deleteNode?.trim()) lines.push(asSqlComment('DELETE', sheet.sourceData.deleteNode.trim()));

  const dataRows = sheet.content.slice(1);
  const renderedTemplateRows = renderSendRowsSqlTemplate(sheet, templateEval);
  if (dataRows.length === 0 && renderedTemplateRows === null) {
    if (sheet.sourceData.initNode?.trim()) lines.push(asSqlComment('INIT', sheet.sourceData.initNode.trim()));
    lines.push('-- (该表格为空，请进行初始化。)');
  } else if (renderedTemplateRows !== null) {
    lines.push('-- 当前数据');
    lines.push(renderedTemplateRows);
  } else {
    const window = resolveFillRowWindow(sheet, dataRows, lockContext?.flightModeEnabled === true);
    if (window.limitNote) lines.push(asSqlComment('Note', window.limitNote));
    const sqlHeaders = resolvePromptSqlColumnNames(ddl, headers);
    lines.push(`-- 当前数据 (${window.rows.length} rows)`);
    lines.push(`-- | ${sqlHeaders.join(' | ')} |`);
    for (const row of window.rows) {
      lines.push(`-- | ${sqlHeaders.map((_, idx) => formatPromptCellValue(row[idx])).join(' | ')} |`);
    }
  }

  const lockNote = buildSqlLockPromptNote(sheetKey, sheet, lockContext);
  if (lockNote) lines.push(lockNote);

  return lines.join('\n');
}

/**
 * Serializes all target sheets in `group` in baseline SQLite-mode format:
 * DDL + commented guidance/data rows (+ lock soft-constraint notes when
 * `lockContext` carries buckets), with summary/sendLatestRows row windows.
 */
export interface SerializeSheetsTemplateEval {
  readonly engine?: ISqliteEngine;
  readonly nameMapper?: NameMapper;
  readonly ctx?: TemplateEvalContext;
  readonly logger?: Logger;
  readonly rng?: () => number;
}

function renderSendRowsSqlTemplate(
  sheet: TableSheet,
  templateEval: SerializeSheetsTemplateEval | undefined,
): string | null {
  const template = sheet.updateConfig.sendRowsSqlTemplate;
  if (!template || !template.trim()) return null;
  // Hidden physical columns cannot be proven safe against a custom SQL
  // projection (legacy guard): fall back to the normal row listing.
  if (sheet.sourceData.hiddenPhysicalColumns && sheet.sourceData.hiddenPhysicalColumns.length > 0) {
    return null;
  }
  if (!templateEval?.engine || !templateEval.nameMapper) return null;
  try {
    const rendered = evaluateDbSqlVariables(template, {
      engine: templateEval.engine,
      nameMapper: templateEval.nameMapper,
      ctx: templateEval.ctx ?? new TemplateEvalContext(),
      logger: templateEval.logger,
      rng: templateEval.rng,
    }).trim();
    return rendered.length > 0 ? rendered : null;
  } catch {
    return null;
  }
}

function resolveSendLatestRows(sheet: TableSheet): number {
  const raw = readNumericConfigExtra(sheet.updateConfig, 'sendLatestRows');
  return raw !== undefined && raw > 0 ? Math.floor(raw) : 0;
}

export function serializeTargetSheetsForFill(
  group: FillGroupPlan,
  catalog: TableCatalog,
  physicalTableNames?: ReadonlyMap<string, string>,
  templateEval?: SerializeSheetsTemplateEval,
  lockContext?: SerializeSheetsLockContext,
): string {
  const sections: string[] = [];

  for (const sheetKey of group.sheetKeys) {
    const sheet = getSheet(catalog, sheetKey);
    if (!sheet) continue;

    const physicalName = safeResolvePhysicalName(sheet, sheetKey, physicalTableNames);
    sections.push(formatSheetForSqlitePrompt(sheet, sheetKey, physicalName, templateEval, lockContext));
  }

  return sections.join('\n\n');
}

function serializeSingleSheetForPlaceholder(
  sheetKey: string,
  sheet: TableSheet,
  physicalTableNames?: ReadonlyMap<string, string>,
  lockContext?: SerializeSheetsLockContext,
): string {
  const physicalName = safeResolvePhysicalName(sheet, sheetKey, physicalTableNames);
  return formatSheetForSqlitePrompt(sheet, sheetKey, physicalName, undefined, lockContext);
}

interface PlaceholderValues {
  readonly tablesText: string;
  readonly contextText: string;
  readonly worldbookText: string;
  readonly nonDbWorldbookText: string;
  readonly lastPlotHistory: string;
  readonly extraHint: string;
  readonly userLabel: string;
  readonly characterDescription: string;
  readonly tableTextsByName: ReadonlyMap<string, string>;
}

interface PlaceholderFlags {
  readonly usedTables: boolean;
  readonly usedContext: boolean;
  readonly usedWorldbook: boolean;
  readonly usedExtraHint: boolean;
  readonly usedCharDescription: boolean;
  readonly usedPlotHistory: boolean;
  readonly usedUser: boolean;
}

const PLACEHOLDER_PATTERN = /\$(0|1|4|6|8|9|U|C)(?![0-9A-Za-z_])/g;

function placeholderUsed(template: string, token: string): boolean {
  PLACEHOLDER_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PLACEHOLDER_PATTERN.exec(template)) !== null) {
    if (match[1] === token) return true;
  }
  return false;
}

interface ProtectedTemplate {
  readonly text: string;
  readonly flags: PlaceholderFlags;
  restore(text: string): string;
}

/**
 * Single-pass placeholder protection (legacy nonce semantics): `$0/$1/...`
 * and trusted-template `{{表名}}` tokens are replaced by nonce sentinels so
 * injected untrusted values (table data, chat text, worldbook entries) can
 * never be re-scanned as placeholders or template syntax. The template text
 * may then safely go through `core/template-vars` evaluation; nonces are
 * restored afterwards. `{{表名}}` tokens are only recognized in the original
 * trusted template, never in injected content.
 */
function protectPlaceholders(template: string, values: PlaceholderValues): ProtectedTemplate {
  const flags: PlaceholderFlags = {
    usedTables: placeholderUsed(template, '0'),
    usedContext: placeholderUsed(template, '1'),
    usedWorldbook: placeholderUsed(template, '4') || placeholderUsed(template, '9'),
    usedExtraHint: placeholderUsed(template, '8'),
    usedCharDescription: placeholderUsed(template, 'C'),
    usedPlotHistory: placeholderUsed(template, '6'),
    usedUser: placeholderUsed(template, 'U'),
  };

  const byToken: Record<string, string> = {
    '0': values.tablesText,
    '1': values.contextText,
    '4': values.worldbookText,
    '6': values.lastPlotHistory,
    '8': values.extraHint,
    '9': values.nonDbWorldbookText,
    'U': values.userLabel,
    'C': values.characterDescription,
  };

  let noncePrefix = '\u0000UDBFILL';
  const allValues = [...Object.values(byToken), ...values.tableTextsByName.values()];
  while (
    template.includes(noncePrefix)
    || allValues.some(value => value.includes(noncePrefix))
  ) {
    noncePrefix += 'X';
  }

  const stored: string[] = [];
  const nonceFor = (value: string): string => {
    const idx = stored.length;
    stored.push(value);
    return `${noncePrefix}${idx}\u0000`;
  };

  PLACEHOLDER_PATTERN.lastIndex = 0;
  let protectedText = template.replace(PLACEHOLDER_PATTERN, (_match, token: string) => {
    return nonceFor(byToken[token] ?? '');
  });

  // `{{表名}}` tokens are scanned from the trusted template only.
  const seenTokens = new Set<string>();
  for (const match of template.matchAll(/\{\{([^{}]+)\}\}/g)) {
    const rawToken = match[0];
    if (seenTokens.has(rawToken)) continue;
    seenTokens.add(rawToken);
    const name = match[1] ?? '';
    const tableText = values.tableTextsByName.get(name) ?? values.tableTextsByName.get(name.trim());
    if (tableText === undefined) continue;
    protectedText = protectedText.split(rawToken).join(nonceFor(tableText));
  }

  const restore = (text: string): string => {
    let restored = text;
    for (let idx = 0; idx < stored.length; idx += 1) {
      restored = restored.split(`${noncePrefix}${idx}\u0000`).join(stored[idx] ?? '');
    }
    return restored;
  };

  return { text: protectedText, flags, restore };
}

interface FillTemplateEvalConfig {
  readonly engine?: ISqliteEngine;
  readonly nameMapper?: NameMapper;
  readonly ctx: TemplateEvalContext;
  readonly seedContent: string;
  readonly plotContent: string;
  readonly enabled: boolean;
  readonly maxNestingDepth?: number;
  readonly rng?: () => number;
  readonly logger?: Logger;
  readonly catalog?: TableCatalog;
}

/**
 * Evaluates trusted template text through `core/template-vars` in legacy
 * order: numeric tags (`<random>/<calc>/<max>/<min>`) → DB/SQL variables →
 * `<if>` blocks. Injected values are nonce-protected at this point, so only
 * the user-authored template is interpreted. Catalog-based lookups use the
 * flight-mode-projected catalog.
 */
function evaluateFillTemplateText(text: string, config: FillTemplateEvalConfig): string {
  if (!config.enabled || !text) return text;
  try {
    let output = evaluateNumericTags(text, config.ctx, config.rng, {
      catalog: config.catalog,
      logger: config.logger,
    });
    if (config.engine && config.nameMapper) {
      output = evaluateDbSqlVariables(output, {
        engine: config.engine,
        nameMapper: config.nameMapper,
        ctx: config.ctx,
        logger: config.logger,
        rng: config.rng,
      });
    }
    output = evaluateIfBlocks(output, {
      seedContent: config.seedContent,
      plotContent: config.plotContent,
      catalog: config.catalog,
      ctx: config.ctx,
      engine: config.engine,
      nameMapper: config.nameMapper,
      maxNestingDepth: config.maxNestingDepth,
      rng: config.rng,
      logger: config.logger,
    });
    return output;
  } catch (error: unknown) {
    config.logger?.warn(
      `[fill-prompt-builder] Template evaluation failed, keeping protected template: ${error instanceof Error ? error.message : String(error)}`,
    );
    return text;
  }
}

function renderProtectedSegment(
  rawTemplate: string,
  values: PlaceholderValues,
  templateConfig: FillTemplateEvalConfig,
): { text: string; flags: PlaceholderFlags } {
  const protectedTemplate = protectPlaceholders(rawTemplate, values);
  const evaluated = evaluateFillTemplateText(protectedTemplate.text, templateConfig);
  return { text: protectedTemplate.restore(evaluated), flags: protectedTemplate.flags };
}

function buildFallbackSupplementalBlocks(
  flags: PlaceholderFlags,
  values: {
    readonly tablesText: string;
    readonly contextText: string;
    readonly worldbookText: string;
    readonly extraHint: string;
    readonly characterDescription: string;
    readonly lastPlotHistory: string;
    readonly userLabel: string;
  },
): string[] {
  const blocks: string[] = [];

  // Background fallbacks are independent per placeholder: using `$4` without
  // `$C` (or vice versa) must not silently drop the other channel.
  const missingChar = !flags.usedCharDescription && values.characterDescription;
  const missingWorldbook = !flags.usedWorldbook && values.worldbookText;
  const missingUser = !flags.usedUser && values.userLabel;
  if (missingChar || missingWorldbook || missingUser) {
    const bgParts: string[] = [];
    if (missingChar) bgParts.push(values.characterDescription);
    if (missingWorldbook) bgParts.push(values.worldbookText);
    if (missingUser) bgParts.push(`用户：${values.userLabel}`);
    blocks.push(`<背景设定>\n${bgParts.join('\n\n')}\n</背景设定>`);
  }

  if (!flags.usedPlotHistory && values.lastPlotHistory) {
    blocks.push(`<上轮剧情规划>\n${values.lastPlotHistory}\n</上轮剧情规划>`);
  }

  if (!flags.usedContext && values.contextText) {
    blocks.push(`<正文数据>\n${values.contextText}\n</正文数据>`);
  }

  if (!flags.usedTables && values.tablesText) {
    blocks.push(`<当前表格数据>\n${values.tablesText}\n</当前表格数据>`);
  }

  if (!flags.usedExtraHint && values.extraHint) {
    blocks.push(`<补充指令>\n${values.extraHint}\n</补充指令>`);
  }

  return blocks;
}

const NO_PLACEHOLDER_FLAGS: PlaceholderFlags = {
  usedTables: false,
  usedContext: false,
  usedWorldbook: false,
  usedExtraHint: false,
  usedCharDescription: false,
  usedPlotHistory: false,
  usedUser: false,
};

function mergePlaceholderFlags(target: PlaceholderFlags, source: PlaceholderFlags): PlaceholderFlags {
  return {
    usedTables: target.usedTables || source.usedTables,
    usedContext: target.usedContext || source.usedContext,
    usedWorldbook: target.usedWorldbook || source.usedWorldbook,
    usedExtraHint: target.usedExtraHint || source.usedExtraHint,
    usedCharDescription: target.usedCharDescription || source.usedCharDescription,
    usedPlotHistory: target.usedPlotHistory || source.usedPlotHistory,
    usedUser: target.usedUser || source.usedUser,
  };
}

/**
 * Builds production-grade `AiChatMessage[]` for table-fill AI requests.
 */
export function buildTableFillMessages(options: BuildTableFillMessagesOptions): AiChatMessage[] {
  const effectiveCatalog =
    options.hiddenChronicleRowIds && options.hiddenChronicleRowIds.length > 0
      ? filterFlightModeHiddenRows(options.catalog, options.hiddenChronicleRowIds)
      : options.catalog;

  const contextMessages = selectContextMessages(options.chat, {
    contextDepth: options.contextDepth ?? options.group.contextDepth,
    maxContextMessageIndex: options.maxContextMessageIndex,
    minContextMessageIndex: options.minContextMessageIndex,
  });

  const rawWorldbookText = (options.worldbookText ?? '').trim();
  const rawNonDbWorldbookText =
    options.nonDbWorldbookText !== undefined
      ? options.nonDbWorldbookText.trim()
      : rawWorldbookText;
  const rawPersonaText = (options.personaDescription ?? '').trim();
  const rawUserNameText = (options.userName ?? '').trim();
  const rawUserLabel = rawPersonaText || rawUserNameText;
  const rawLastPlotHistory = (options.lastPlotHistory ?? '').trim();
  const rawExtraHint = (options.extraHint ?? '').trim();
  const rawCharacterDescription = (options.characterDescription ?? '').trim();

  // Shared template context across segments of this fill (legacy semantics):
  // numeric/DB variables defined in one segment are visible to later ones.
  const templateCtx = options.templateCtx ?? new TemplateEvalContext();
  const nameMapper = options.nameMapper
    ?? (options.sqliteEngine ? NameMapper.fromCatalog(effectiveCatalog) : undefined);
  const seedContent = options.seedContent
    ?? contextMessages
      .map(msg => (typeof msg.mes === 'string' ? msg.mes : String(msg.mes ?? '')))
      .join('\n');
  const templateConfig: FillTemplateEvalConfig = {
    engine: options.sqliteEngine,
    nameMapper,
    ctx: templateCtx,
    seedContent,
    plotContent: rawLastPlotHistory,
    enabled: options.promptTemplateEnabled !== false,
    maxNestingDepth: options.maxNestingDepth,
    rng: options.rng,
    logger: options.logger,
    catalog: effectiveCatalog,
  };

  // Exclude rules apply to every injected channel (legacy
  // `filterTableInjectedContent` parity); extract rules remain chat-only
  // because `$1` is the only channel with extract semantics in the legacy
  // pipeline — applying extract to table/worldbook text would gut it.
  const applyExcludeOnly = (text: string): string =>
    options.tableContextExcludeRules && options.tableContextExcludeRules.length > 0
      ? applyContextBoundaryRules(text, undefined, options.tableContextExcludeRules)
      : text;

  const lockContext: SerializeSheetsLockContext = {
    lockBucketsBySheetKey: options.lockBucketsBySheetKey,
    specialIndexLocksBySheetKey: options.specialIndexLocksBySheetKey,
    flightModeEnabled: options.flightModeEnabled
      ?? (options.hiddenChronicleRowIds !== undefined && options.hiddenChronicleRowIds.length > 0),
  };

  const tableTextsByName = new Map<string, string>();
  for (const { sheetKey, sheet } of getSortedSheets(effectiveCatalog)) {
    if (sheet.name && !tableTextsByName.has(sheet.name)) {
      tableTextsByName.set(
        sheet.name,
        applyExcludeOnly(
          serializeSingleSheetForPlaceholder(sheetKey, sheet, options.physicalTableNames, lockContext),
        ),
      );
    }
  }

  const values: PlaceholderValues = {
    tablesText: applyExcludeOnly(serializeTargetSheetsForFill(
      options.group,
      effectiveCatalog,
      options.physicalTableNames,
      { engine: options.sqliteEngine, nameMapper, ctx: templateCtx, logger: options.logger, rng: options.rng },
      lockContext,
    )),
    contextText: formatConversationContext(
      contextMessages,
      options.tableContextExtractRules,
      options.tableContextExcludeRules,
    ),
    worldbookText: applyExcludeOnly(rawWorldbookText),
    nonDbWorldbookText: applyExcludeOnly(rawNonDbWorldbookText),
    lastPlotHistory: applyExcludeOnly(rawLastPlotHistory),
    extraHint: applyExcludeOnly(rawExtraHint),
    userLabel: applyExcludeOnly(rawUserLabel),
    characterDescription: applyExcludeOnly(rawCharacterDescription),
    tableTextsByName,
  };

  const nativeToolsEnabled = options.nativeToolsEnabled === true;
  const maybeToolTransform = (content: string): string =>
    nativeToolsEnabled ? buildTableSqlToolPrompt(content) : content;

  const renderSegmentArray = (segments: readonly CharCardPromptSegment[]): AiChatMessage[] => {
    const messages: AiChatMessage[] = [];
    let flags = NO_PLACEHOLDER_FLAGS;

    for (const seg of segments) {
      const rawContent = typeof seg.content === 'string' ? seg.content : '';
      if (!rawContent) continue;
      const rendered = renderProtectedSegment(maybeToolTransform(rawContent), values, templateConfig);
      flags = mergePlaceholderFlags(flags, rendered.flags);
      const trimmed = rendered.text.trim();
      if (!trimmed) continue;
      messages.push({
        role: normalizeAiRole(seg.role),
        content: trimmed,
      });
    }

    const missing = buildFallbackSupplementalBlocks(flags, values);
    if (missing.length > 0) {
      messages.push({ role: 'user', content: missing.join('\n\n') });
    }
    return messages;
  };

  // 1. User-configured segment array prompt (`charCardPrompt`)
  if (Array.isArray(options.charCardPrompt) && options.charCardPrompt.length > 0) {
    const messages = renderSegmentArray(options.charCardPrompt);
    if (messages.length > 0) {
      return messages;
    }
  }

  // 2. User-configured string prompt (`charCardPrompt`)
  if (typeof options.charCardPrompt === 'string' && options.charCardPrompt.trim().length > 0) {
    const rendered = renderProtectedSegment(
      maybeToolTransform(options.charCardPrompt),
      values,
      templateConfig,
    );
    const messages: AiChatMessage[] = [
      { role: 'system', content: rendered.text.trim() },
    ];
    const missing = buildFallbackSupplementalBlocks(rendered.flags, values);
    if (missing.length > 0) {
      messages.push({ role: 'user', content: missing.join('\n\n') });
    }
    return messages;
  }

  // 3. Default production SQL table-fill prompt (baseline Chinese segments):
  // an empty/missing `charCardPrompt` falls back to the full
  // `DEFAULT_CHAR_CARD_PROMPT_SQL_ACU` segments fresh profiles are seeded
  // with — never a stripped English stub.
  return renderSegmentArray(createDefaultCharCardPromptSegments());
}
