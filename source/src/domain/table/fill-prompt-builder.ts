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
import { resolvePhysicalTableName } from '../../core/sheet-identity';
import { generateFallbackDDL } from '../../core/sql-ddl';
import {
  NameMapper,
  TemplateEvalContext,
  evaluateDbSqlVariables,
  evaluateIfBlocks,
  evaluateNumericTags,
} from '../../core/template-vars';
import { getSortedSheets, isSheetKey, type TableCatalog, type TableCellValue, type TableSheet } from '../../core/table-model';
import type { AiChatMessage, AiMessageRole, FillGroupPlan } from '../contracts';
import { filterFlightModeHiddenRows } from './flight-mode';
import { readNumericConfigExtra } from './sheet-extras';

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

const DEFAULT_SYSTEM_PROMPT = [
  'You are the UnbirthDB SQL table-fill assistant.',
  'Read the background setting, recent conversation context, and current table data, then output ONLY valid SQLite data mutations wrapped inside <tableEdit>...</tableEdit>.',
  '',
  'Rules:',
  '1. Only mutate the listed target tables using their exact physical table names and column names from the DDL.',
  '2. Strictly obey each table\'s DDL constraints and sourceData note / initNode / insertNode / updateNode / deleteNode instructions. Note rules take highest priority.',
  '3. For INSERT: explicitly list business columns and NEVER include `row_id` (the system assigns stable `row_id` values automatically).',
  '4. For UPDATE and DELETE: ALWAYS include a `WHERE` clause (preferring unique/business-key columns specified by the Note or `WHERE row_id = N` using the exact `row_id` shown in the table data).',
  '5. Output only INSERT, UPDATE, or DELETE statements separated by semicolons inside `<tableEdit>...</tableEdit>`.',
  '6. NEVER output transaction statements (BEGIN/COMMIT/ROLLBACK) or DDL statements (CREATE/ALTER/DROP).',
  '7. If no table needs changes, output `<tableEdit></tableEdit>`.',
].join('\n');

const TABLE_SQL_TOOL_SECTION = `分析完成后，有修改时必须调用 table_sql 工具提交，可以分批提交：
- sql 参数填写本批新增的完整语句，只允许 INSERT / UPDATE / DELETE，例如：
INSERT INTO table_name (col1, col2) VALUES ('值1', '值2');
UPDATE table_name SET col1 = '新值' WHERE row_id = 1;
DELETE FROM table_name WHERE row_id = 2;
- 收到回执后，逐表对照原任务、正文和表格规则核对遗漏（包括必要的纪要）。后续只提交尚未接收的修改。
- 各表按自身规则填写。无需更新的表省略，允许留空且没有填写依据的表或字段保留原样。
- 确认没有待提交的修改时，单独调用 table_fill_done（confirmed 填 true）。整批无需修改时，首轮直接调用 table_fill_done。
- 表格修改只能通过 table_sql 工具提交，正文中不要再写任何 SQL。`;

const DEFAULT_SYSTEM_PROMPT_TOOLS = [
  'You are the UnbirthDB SQL table-fill assistant.',
  'Read the background setting, recent conversation context, and current table data, then submit changes only through native tools.',
  '',
  'Rules:',
  '1. Only mutate the listed target tables using their exact physical table names and column names from the DDL.',
  '2. Strictly obey each table\'s DDL constraints and sourceData note / initNode / insertNode / updateNode / deleteNode instructions. Note rules take highest priority.',
  '3. For INSERT: explicitly list business columns and NEVER include `row_id` (the system assigns stable `row_id` values automatically).',
  '4. For UPDATE and DELETE: ALWAYS include a `WHERE` clause (preferring unique/business-key columns specified by the Note or `WHERE row_id = N` using the exact `row_id` shown in the table data).',
  '5. NEVER output transaction statements (BEGIN/COMMIT/ROLLBACK) or DDL statements (CREATE/ALTER/DROP) in tool arguments.',
  '6. If no table needs changes, call table_fill_done without submitting SQL.',
  '',
  TABLE_SQL_TOOL_SECTION,
].join('\n');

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

function formatCellList(values: readonly TableCellValue[]): string {
  return JSON.stringify(values.map(v => (v === undefined ? null : v)));
}

/**
 * Serializes all target sheets in `group` including display name, `sheetKey`,
 * physical SQLite table name, DDL, headers, ALL existing rows with `row_id`s,
 * and `sourceData` guidance nodes (`note`, `initNode`, `insertNode`, `updateNode`, `deleteNode`).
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
): string {
  const sections: string[] = [];

  for (const sheetKey of group.sheetKeys) {
    const sheet = getSheet(catalog, sheetKey);
    if (!sheet) continue;

    const physicalName = safeResolvePhysicalName(sheet, sheetKey, physicalTableNames);
    const headers: readonly TableCellValue[] =
      sheet.content[0] && sheet.content[0].length > 0 ? sheet.content[0] : ['row_id'];
    const ddl =
      sheet.sourceData.ddl && sheet.sourceData.ddl.trim().length > 0
        ? sheet.sourceData.ddl.trim()
        : generateFallbackDDL(physicalName, headers, sheet.name);

    const lines: string[] = [
      `### Table: ${sheet.name} (${sheetKey})`,
      `Physical table name: ${physicalName}`,
      `DDL:\n\`\`\`sql\n${ddl}\n\`\`\``,
      `Columns: ${formatCellList(headers)}`,
    ];

    const dataRows = sheet.content.slice(1);
    const renderedTemplateRows = renderSendRowsSqlTemplate(sheet, templateEval);
    if (renderedTemplateRows !== null) {
      lines.push(`Rows (${dataRows.length}) [sendRowsSqlTemplate]:`);
      lines.push(renderedTemplateRows);
    } else if (dataRows.length === 0) {
      lines.push('Rows (0): (empty)');
    } else {
      // `sendLatestRows` (legacy per-sheet extra): fixed summary tables
      // always show all visible rows; other tables may be windowed.
      const isFixedSummaryTable = sheet.name === '纪要表' || sheet.name === '总结表';
      const sendLatestRows = isFixedSummaryTable ? 0 : resolveSendLatestRows(sheet);
      const visibleRows = sendLatestRows > 0 && dataRows.length > sendLatestRows
        ? dataRows.slice(-sendLatestRows)
        : dataRows;
      lines.push(`Rows (${dataRows.length}):`);
      if (visibleRows.length < dataRows.length) {
        lines.push(`  (showing latest ${visibleRows.length} of ${dataRows.length} entries; sendLatestRows=${sendLatestRows})`);
      }
      for (const row of visibleRows) {
        lines.push(`  ${formatCellList(row)}`);
      }
    }

    const metaEntries: Array<[string, string]> = [
      ['note', sheet.sourceData.note],
      ['initNode', sheet.sourceData.initNode],
      ['insertNode', sheet.sourceData.insertNode],
      ['updateNode', sheet.sourceData.updateNode],
      ['deleteNode', sheet.sourceData.deleteNode],
    ];
    const nonEmptyMeta = metaEntries
      .map(([label, val]): [string, string] => [label, typeof val === 'string' ? val.trim() : ''])
      .filter(([, val]) => val.length > 0);

    if (nonEmptyMeta.length > 0) {
      lines.push('Guidance:');
      for (const [label, val] of nonEmptyMeta) {
        lines.push(`- ${label}: ${val}`);
      }
    }

    sections.push(lines.join('\n'));
  }

  return sections.join('\n\n');
}

function serializeSingleSheetForPlaceholder(
  sheetKey: string,
  sheet: TableSheet,
  physicalTableNames?: ReadonlyMap<string, string>,
): string {
  const physicalName = safeResolvePhysicalName(sheet, sheetKey, physicalTableNames);
  const headers: readonly TableCellValue[] =
    sheet.content[0] && sheet.content[0].length > 0 ? sheet.content[0] : ['row_id'];
  const lines: string[] = [
    `### Table: ${sheet.name} (${sheetKey})`,
    `Physical table name: ${physicalName}`,
    `Columns: ${formatCellList(headers)}`,
  ];
  const dataRows = sheet.content.slice(1);
  if (dataRows.length === 0) {
    lines.push('Rows (0): (empty)');
  } else {
    const isFixedSummaryTable = sheet.name === '纪要表' || sheet.name === '总结表';
    const sendLatestRows = isFixedSummaryTable ? 0 : resolveSendLatestRows(sheet);
    const visibleRows = sendLatestRows > 0 && dataRows.length > sendLatestRows
      ? dataRows.slice(-sendLatestRows)
      : dataRows;
    lines.push(`Rows (${dataRows.length}):`);
    if (visibleRows.length < dataRows.length) {
      lines.push(`  (showing latest ${visibleRows.length} of ${dataRows.length} entries; sendLatestRows=${sendLatestRows})`);
    }
    for (const row of visibleRows) {
      lines.push(`  ${formatCellList(row)}`);
    }
  }
  return lines.join('\n');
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

  const tableTextsByName = new Map<string, string>();
  for (const { sheetKey, sheet } of getSortedSheets(effectiveCatalog)) {
    if (sheet.name && !tableTextsByName.has(sheet.name)) {
      tableTextsByName.set(
        sheet.name,
        applyExcludeOnly(
          serializeSingleSheetForPlaceholder(sheetKey, sheet, options.physicalTableNames),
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

  // 1. User-configured segment array prompt (`charCardPrompt`)
  if (Array.isArray(options.charCardPrompt) && options.charCardPrompt.length > 0) {
    const messages: AiChatMessage[] = [];
    let flags = NO_PLACEHOLDER_FLAGS;

    for (const seg of options.charCardPrompt) {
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

  // 3. Default production SQL table-fill prompt
  const userBlocks = buildFallbackSupplementalBlocks(NO_PLACEHOLDER_FLAGS, values);
  userBlocks.push(
    nativeToolsEnabled
      ? 'Please submit changes only via the table_sql native tool, then finish by calling table_fill_done.'
      : 'Please output only valid SQLite INSERT/UPDATE/DELETE statements inside <tableEdit>...</tableEdit>.',
  );

  return [
    { role: 'system', content: nativeToolsEnabled ? DEFAULT_SYSTEM_PROMPT_TOOLS : DEFAULT_SYSTEM_PROMPT },
    { role: 'user', content: userBlocks.join('\n\n') },
  ];
}
