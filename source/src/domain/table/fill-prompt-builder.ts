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
import type { ChatMessageRecord } from '../../core/contracts';
import { resolvePhysicalTableName } from '../../core/sheet-identity';
import { generateFallbackDDL } from '../../core/sql-ddl';
import { isSheetKey, type TableCatalog, type TableCellValue, type TableSheet } from '../../core/table-model';
import type { AiChatMessage, AiMessageRole, FillGroupPlan } from '../contracts';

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
  readonly tableEditLastPairOnly?: boolean;
  readonly tableContextExtractRules?: readonly BoundaryRulePair[];
  readonly tableContextExcludeRules?: readonly BoundaryRulePair[];
  readonly charCardPrompt?: string | readonly CharCardPromptSegment[];
  readonly worldbookText?: string;
  readonly extraHint?: string;
  readonly userName?: string;
  readonly characterDescription?: string;
  /** Optional inclusive upper bound on `chat` message indices (used for catch-up waves). */
  readonly maxContextMessageIndex?: number;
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

/**
 * Parses boundary rule pairs safely from untrusted profile settings.
 */
export function parseBoundaryRulePairs(raw: unknown): BoundaryRulePair[] {
  if (!Array.isArray(raw)) return [];
  const rules: BoundaryRulePair[] = [];
  const seen = new Set<string>();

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
    if (!start || !end) continue;
    const dedupKey = `${start}\u0000${end}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    rules.push({ start, end });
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

/**
 * Selects conversation messages respecting `tableEditLastPairOnly` or
 * AI-floor `contextDepth` (counted strictly with `isAiFloor`).
 */
export function selectContextMessages(
  chat: readonly ChatMessageRecord[],
  options: {
    readonly contextDepth?: number;
    readonly tableEditLastPairOnly?: boolean;
    readonly maxContextMessageIndex?: number;
  } = {},
): ChatMessageRecord[] {
  if (chat.length === 0) return [];
  const upperBound =
    options.maxContextMessageIndex !== undefined && Number.isInteger(options.maxContextMessageIndex)
      ? Math.max(-1, Math.min(options.maxContextMessageIndex, chat.length - 1))
      : chat.length - 1;
  if (upperBound < 0) return [];

  const sliced = chat.slice(0, upperBound + 1);

  if (options.tableEditLastPairOnly === true) {
    let lastAiIdx = -1;
    for (let i = sliced.length - 1; i >= 0; i -= 1) {
      if (isAiFloor(sliced[i])) {
        lastAiIdx = i;
        break;
      }
    }
    if (lastAiIdx === -1) {
      return sliced.filter(msg => !msg.is_system).slice(-2);
    }
    const startIdx = lastAiIdx > 0 && sliced[lastAiIdx - 1]?.is_user ? lastAiIdx - 1 : lastAiIdx;
    return sliced.slice(startIdx, lastAiIdx + 1);
  }

  const rawDepth = options.contextDepth;
  const depth =
    rawDepth !== undefined && Number.isFinite(rawDepth) && rawDepth >= 0
      ? Math.floor(rawDepth)
      : 0;

  if (depth === 0) {
    return sliced.filter(msg => !msg.is_system);
  }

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
export function serializeTargetSheetsForFill(
  group: FillGroupPlan,
  catalog: TableCatalog,
  physicalTableNames?: ReadonlyMap<string, string>,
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
    if (dataRows.length === 0) {
      lines.push('Rows (0): (empty)');
    } else {
      lines.push(`Rows (${dataRows.length}):`);
      for (const row of dataRows) {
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

interface SubstitutionResult {
  readonly text: string;
  readonly usedTables: boolean;
  readonly usedContext: boolean;
  readonly usedWorldbook: boolean;
  readonly usedExtraHint: boolean;
}

function substitutePlaceholders(
  template: string,
  values: {
    readonly tablesText: string;
    readonly contextText: string;
    readonly worldbookText: string;
    readonly extraHint: string;
    readonly userName: string;
    readonly characterDescription: string;
  },
): SubstitutionResult {
  const usedTables = template.includes('$0');
  const usedContext = template.includes('$1');
  const usedWorldbook = template.includes('$4');
  const usedExtraHint = template.includes('$8');

  const text = template
    .split('$0').join(values.tablesText)
    .split('$1').join(values.contextText)
    .split('$4').join(values.worldbookText)
    .split('$8').join(values.extraHint)
    .split('$U').join(values.userName)
    .split('$C').join(values.characterDescription);

  return { text, usedTables, usedContext, usedWorldbook, usedExtraHint };
}

function buildFallbackSupplementalBlocks(
  flags: {
    readonly usedTables: boolean;
    readonly usedContext: boolean;
    readonly usedWorldbook: boolean;
    readonly usedExtraHint: boolean;
  },
  values: {
    readonly tablesText: string;
    readonly contextText: string;
    readonly worldbookText: string;
    readonly extraHint: string;
    readonly characterDescription: string;
  },
): string[] {
  const blocks: string[] = [];

  if (!flags.usedWorldbook && (values.worldbookText || values.characterDescription)) {
    const bgParts: string[] = [];
    if (values.characterDescription) bgParts.push(values.characterDescription);
    if (values.worldbookText) bgParts.push(values.worldbookText);
    blocks.push(`<背景设定>\n${bgParts.join('\n\n')}\n</背景设定>`);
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

/**
 * Builds production-grade `AiChatMessage[]` for table-fill AI requests.
 */
export function buildTableFillMessages(options: BuildTableFillMessagesOptions): AiChatMessage[] {
  const contextMessages = selectContextMessages(options.chat, {
    contextDepth: options.contextDepth ?? options.group.contextDepth,
    tableEditLastPairOnly: options.tableEditLastPairOnly,
    maxContextMessageIndex: options.maxContextMessageIndex,
  });

  const values = {
    tablesText: serializeTargetSheetsForFill(
      options.group,
      options.catalog,
      options.physicalTableNames,
    ),
    contextText: formatConversationContext(
      contextMessages,
      options.tableContextExtractRules,
      options.tableContextExcludeRules,
    ),
    worldbookText: (options.worldbookText ?? '').trim(),
    extraHint: (options.extraHint ?? '').trim(),
    userName: (options.userName ?? '').trim(),
    characterDescription: (options.characterDescription ?? '').trim(),
  };

  // 1. User-configured segment array prompt (`charCardPrompt`)
  if (Array.isArray(options.charCardPrompt) && options.charCardPrompt.length > 0) {
    const messages: AiChatMessage[] = [];
    let usedTables = false;
    let usedContext = false;
    let usedWorldbook = false;
    let usedExtraHint = false;

    for (const seg of options.charCardPrompt) {
      const rawContent = typeof seg.content === 'string' ? seg.content : '';
      if (!rawContent) continue;
      const sub = substitutePlaceholders(rawContent, values);
      usedTables = usedTables || sub.usedTables;
      usedContext = usedContext || sub.usedContext;
      usedWorldbook = usedWorldbook || sub.usedWorldbook;
      usedExtraHint = usedExtraHint || sub.usedExtraHint;
      const trimmed = sub.text.trim();
      if (!trimmed) continue;
      messages.push({
        role: normalizeAiRole(seg.role),
        content: trimmed,
      });
    }

    const missing = buildFallbackSupplementalBlocks(
      { usedTables, usedContext, usedWorldbook, usedExtraHint },
      values,
    );
    if (missing.length > 0) {
      messages.push({ role: 'user', content: missing.join('\n\n') });
    }
    if (messages.length > 0) {
      return messages;
    }
  }

  // 2. User-configured string prompt (`charCardPrompt`)
  if (typeof options.charCardPrompt === 'string' && options.charCardPrompt.trim().length > 0) {
    const sub = substitutePlaceholders(options.charCardPrompt, values);
    const messages: AiChatMessage[] = [
      { role: 'system', content: sub.text.trim() },
    ];
    const missing = buildFallbackSupplementalBlocks(sub, values);
    if (missing.length > 0) {
      messages.push({ role: 'user', content: missing.join('\n\n') });
    }
    return messages;
  }

  // 3. Default production SQL table-fill prompt
  const userBlocks = buildFallbackSupplementalBlocks(
    {
      usedTables: false,
      usedContext: false,
      usedWorldbook: false,
      usedExtraHint: false,
    },
    values,
  );
  userBlocks.push(
    'Please output only valid SQLite INSERT/UPDATE/DELETE statements inside <tableEdit>...</tableEdit>.',
  );

  return [
    { role: 'system', content: DEFAULT_SYSTEM_PROMPT },
    { role: 'user', content: userBlocks.join('\n\n') },
  ];
}
