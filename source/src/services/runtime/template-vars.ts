/**
 * Prompt template variable processor for chat/text completion hooks.
 *
 * Supported tags: `<random [id] min max />`, `<calc id expr />`,
 * `<max id values />`, `<min id values />`, `<if seed|cell|cond="...">...<else>...</if>`
 * and `$random:` / `$calc:` / `$max:` / `$min:` references. Variable stores are
 * scoped to one processor instance (one prompt assembly) so concurrent
 * completions never leak values into each other.
 */

import type { TableDatabase } from '../../core/types/table';
import { isAiFloor } from '../../core/utils/text';

export interface PromptTemplateContext {
  allTablesJson?: TableDatabase | Record<string, unknown> | null;
  seedContent?: string;
  plotContent?: string;
  maxNestingDepth?: number;
  evaluateDb?: (expression: string) => boolean;
  evaluateSql?: (expression: string) => boolean;
}

export interface PromptTemplateProcessor {
  (content: string): string;
}

type VariableStore = Record<string, number>;

interface CellResult {
  success: boolean;
  value: string | number | null;
  error?: string;
}

interface CellRow {
  name: string;
  content: unknown[][];
}

function listSheets(tables: PromptTemplateContext['allTablesJson']): CellRow[] {
  if (!tables || typeof tables !== 'object') return [];
  const rows: CellRow[] = [];
  for (const value of Object.values(tables as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue;
    const sheet = value as { name?: unknown; content?: unknown };
    if (typeof sheet.name === 'string' && Array.isArray(sheet.content)) {
      rows.push({ name: sheet.name, content: sheet.content as unknown[][] });
    }
  }
  return rows;
}

function readAttributes(attrs: string, allowed: readonly string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key of allowed) {
    const match = attrs.match(new RegExp(`(?:^|\\s)${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'));
    if (match) result[key] = match[1] ?? match[2] ?? '';
  }
  return result;
}

function getCellValue(tables: PromptTemplateContext['allTablesJson'], tableName: string, rowName: string, colName: string): CellResult {
  const target = listSheets(tables).find((sheet) => sheet.name.trim() === tableName.trim());
  if (!target) return { success: false, value: null, error: `未找到表格: ${tableName}` };
  const header = target.content[0];
  if (!Array.isArray(header)) return { success: false, value: null, error: `表格 ${tableName} 表头格式错误` };
  const colIndex = header.findIndex((cell) => String(cell ?? '').trim() === colName.trim());
  if (colIndex === -1) return { success: false, value: null, error: `未找到列: ${colName}` };
  const rowNeedle = rowName.trim();
  const row = target.content.slice(1).find((candidate) => Array.isArray(candidate)
    && candidate.some((cell) => String(cell ?? '').trim() === rowNeedle));
  if (!row) return { success: false, value: null, error: `未找到行标识: ${rowName}` };
  const raw = row[colIndex];
  const numeric = Number.parseFloat(String(raw ?? ''));
  if (Number.isFinite(numeric)) return { success: true, value: numeric };
  return { success: true, value: String(raw ?? '') };
}

function normalizeOperators(expression: string): string {
  return expression
    .replace(/＞/g, '>')
    .replace(/＜/g, '<')
    .replace(/＝/g, '==')
    .replace(/≥/g, '>=')
    .replace(/≦/g, '<=')
    .replace(/≤/g, '<=')
    .replace(/≠/g, '!=');
}

const COMPARISON_OPERATORS = ['>=', '<=', '!=', '==', '>', '<'] as const;

function splitComparison(expression: string): { operator: string; left: string; right: string } | null {
  for (const operator of COMPARISON_OPERATORS) {
    const index = expression.indexOf(operator);
    if (index !== -1) {
      return {
        operator,
        left: expression.slice(0, index).trim(),
        right: expression.slice(index + operator.length).trim(),
      };
    }
  }
  return null;
}

function compareValues(left: string | number | null, operator: string, right: string): boolean {
  const numericRight = Number.parseFloat(right);
  if (typeof left === 'number' && Number.isFinite(numericRight)) {
    switch (operator) {
      case '>': return left > numericRight;
      case '<': return left < numericRight;
      case '>=': return left >= numericRight;
      case '<=': return left <= numericRight;
      case '==': return left === numericRight;
      case '!=': return left !== numericRight;
      default: return false;
    }
  }
  const leftText = String(left ?? '');
  switch (operator) {
    case '==': return leftText === right;
    case '!=': return leftText !== right;
    case '>': return leftText > right;
    case '<': return leftText < right;
    case '>=': return leftText >= right;
    case '<=': return leftText <= right;
    default: return false;
  }
}

function evaluateCellExpression(expression: string, tables: PromptTemplateContext['allTablesJson']): boolean {
  const comparison = splitComparison(normalizeOperators(expression));
  if (!comparison) return false;
  const parts = comparison.left.split('/').map((part) => part.trim()).filter(Boolean);
  if (parts.length < 2 || parts.length > 3) return false;
  const [tableName, first, second] = parts;
  if (parts.length === 3) {
    const direct = getCellValue(tables, tableName, first, second);
    if (direct.success) return compareValues(direct.value, comparison.operator, comparison.right);
    const swapped = getCellValue(tables, tableName, second, first);
    if (swapped.success) return compareValues(swapped.value, comparison.operator, comparison.right);
    return comparison.operator === '!=';
  }
  const row = listSheets(tables).find((sheet) => sheet.name.trim() === tableName.trim());
  if (!row) return comparison.operator === '!=';
  const header = row.content[0] ?? [];
  const firstHeader = header[0];
  const startIndex = firstHeader === null || firstHeader === undefined || String(firstHeader).trim().toLowerCase() === 'row_id' ? 1 : 0;
  const matchedRow = row.content.slice(1).find((candidate) => Array.isArray(candidate)
    && String(candidate[startIndex] ?? '').trim() === first.trim());
  if (matchedRow) {
    for (let index = startIndex + 1; index < matchedRow.length; index += 1) {
      const value = matchedRow[index];
      const numeric = Number.isFinite(Number.parseFloat(String(value ?? ''))) ? Number.parseFloat(String(value ?? '')) : String(value ?? '');
      if (compareValues(numeric, comparison.operator, comparison.right)) return true;
    }
    return false;
  }
  const colIndex = header.findIndex((cell) => String(cell ?? '').trim() === first.trim());
  if (colIndex !== -1) {
    return row.content.slice(1).some((candidate) => {
      if (!Array.isArray(candidate)) return false;
      const value = candidate[colIndex];
      const numeric = Number.isFinite(Number.parseFloat(String(value ?? ''))) ? Number.parseFloat(String(value ?? '')) : String(value ?? '');
      return compareValues(numeric, comparison.operator, comparison.right);
    });
  }
  return comparison.operator === '!=';
}

function evaluateSeedExpression(expression: string, content: string): boolean {
  const haystack = content.toLowerCase();
  const checkKeyword = (keyword: string): boolean => {
    const trimmed = keyword.trim();
    if (!trimmed) return false;
    if (trimmed.startsWith('!')) {
      const actual = trimmed.slice(1).trim();
      return actual ? !haystack.includes(actual.toLowerCase()) : true;
    }
    return haystack.includes(trimmed.toLowerCase());
  };
  const evaluate = (expr: string): boolean => {
    let processed = expr;
    const slotResults = new Map<string, boolean>();
    const parenPattern = /\(([^()]+)\)/g;
    let match: RegExpExecArray | null;
    let slotIndex = 0;
    while ((match = parenPattern.exec(expr)) !== null) {
      const slot = `__PAREN_${slotIndex}__`;
      slotResults.set(slot, evaluate(match[1]));
      processed = processed.replace(match[0], slot);
      slotIndex += 1;
    }
    const parts = processed.split(',').map((part) => part.trim()).filter(Boolean);
    const evaluatePart = (part: string): boolean => {
      if (slotResults.has(part)) return slotResults.get(part) === true;
      if (!part.includes('&')) return checkKeyword(part);
      const andParts = part.split('&').map((item) => item.trim()).filter(Boolean);
      return andParts.length > 0 && andParts.every((item) => slotResults.has(item) ? slotResults.get(item) === true : checkKeyword(item));
    };
    if (parts.length > 1) return parts.some(evaluatePart);
    return evaluatePart(parts[0] ?? '');
  };
  return expression.trim() ? evaluate(expression) : false;
}

function evaluateCalcExpression(
  expression: string,
  tables: PromptTemplateContext['allTablesJson'],
  stores: { random: VariableStore },
): number | null {
  let processed = normalizeOperators(expression).trim();
  processed = processed.replace(/cell:([^/]+\/[^/]+\/[^+\-*%()\s]+)/gi, (_match, cellPath: string) => {
    const [tableName, rowName, colName] = cellPath.split('/').map((part) => part.trim());
    const cell = getCellValue(tables, tableName, rowName, colName);
    const numeric = Number.parseFloat(String(cell.success ? cell.value : ''));
    return Number.isFinite(numeric) ? String(numeric) : 'NaN';
  });
  for (const kind of ['random'] as const) {
    processed = processed.replace(new RegExp(`\\$${kind}:([a-zA-Z_][a-zA-Z0-9_]*)`, 'gi'), (_match, id: string) => (
      Object.prototype.hasOwnProperty.call(stores[kind], id) ? String(stores[kind][id]) : 'NaN'
    ));
  }
  if (processed.includes('NaN') || !/^[\d+\-*/%().\s]+$/.test(processed)) return null;
  try {
    const value: unknown = Function(`"use strict"; return (${processed});`)();
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    return Math.floor(value);
  } catch {
    return null;
  }
}

function evaluateConditionExpression(
  expression: string,
  context: PromptTemplateContext,
  stores: { random: VariableStore; calc: VariableStore; max: VariableStore; min: VariableStore },
): boolean {
  const expr = expression.trim();
  if (!expr) return false;
  let position = 0;
  const skipWhitespace = (): void => {
    while (position < expr.length && /\s/.test(expr[position])) position += 1;
  };
  const parseOr = (): boolean => {
    skipWhitespace();
    let result = parseAnd();
    for (;;) {
      skipWhitespace();
      if (expr[position] !== ',') break;
      position += 1;
      const right = parseAnd();
      result = result || right;
    }
    return result;
  };
  const parseAnd = (): boolean => {
    skipWhitespace();
    let result = parsePrimary();
    for (;;) {
      skipWhitespace();
      if (expr[position] !== '&') break;
      position += 1;
      const right = parsePrimary();
      result = result && right;
    }
    return result;
  };
  const parsePrimary = (): boolean => {
    skipWhitespace();
    if (position >= expr.length) return false;
    let negated = false;
    if (expr[position] === '!') {
      negated = true;
      position += 1;
      skipWhitespace();
    }
    if (expr[position] === '(') {
      position += 1;
      const result = parseOr();
      skipWhitespace();
      if (expr[position] === ')') position += 1;
      return negated ? !result : result;
    }
    let raw = '';
    let depth = 0;
    while (position < expr.length) {
      const char = expr[position];
      if (char === '(') {
        depth += 1;
        raw += char;
        position += 1;
      } else if (char === ')') {
        if (depth === 0) break;
        depth -= 1;
        raw += char;
        position += 1;
      } else if ((char === '&' || char === ',') && depth === 0) {
        break;
      } else {
        raw += char;
        position += 1;
      }
    }
    const result = evaluateSubCondition(raw.trim(), context, stores);
    return negated ? !result : result;
  };
  try {
    return parseOr();
  } catch {
    return false;
  }
}

function evaluateSubCondition(
  condition: string,
  context: PromptTemplateContext,
  stores: { random: VariableStore; calc: VariableStore; max: VariableStore; min: VariableStore },
): boolean {
  if (!condition) return false;
  let trimmed = condition;
  let negated = false;
  if (trimmed.startsWith('!')) {
    negated = true;
    trimmed = trimmed.slice(1).trim();
  }
  let result: boolean;
  if (trimmed.startsWith('seed:')) {
    result = evaluateSeedExpression(trimmed.slice(5).trim(), `${context.seedContent ?? ''}\n${context.plotContent ?? ''}`);
  } else if (trimmed.startsWith('cell:')) {
    result = evaluateCellExpression(trimmed.slice(5).trim(), context.allTablesJson);
  } else if (trimmed.startsWith('cond:') || trimmed.startsWith('random:') || trimmed.startsWith('calc:')
    || trimmed.startsWith('max:') || trimmed.startsWith('min:')) {
    const colon = trimmed.indexOf(':');
    const kind = trimmed.slice(0, colon);
    const body = trimmed.slice(colon + 1).trim();
    if (kind === 'cond') {
      result = evaluateConditionExpression(body, context, stores);
    } else {
      result = evaluateNumericCondition(kind as 'random' | 'calc' | 'max' | 'min', body, stores);
    }
  } else if (trimmed.startsWith('db:')) {
    result = context.evaluateDb?.(trimmed.slice(3).trim()) === true;
  } else if (trimmed.startsWith('sql:')) {
    result = context.evaluateSql?.(trimmed.slice(4).trim()) === true;
  } else {
    result = evaluateSeedExpression(trimmed, `${context.seedContent ?? ''}\n${context.plotContent ?? ''}`);
  }
  return negated ? !result : result;
}

function evaluateNumericCondition(
  kind: 'random' | 'calc' | 'max' | 'min',
  expression: string,
  stores: { random: VariableStore; calc: VariableStore; max: VariableStore; min: VariableStore },
): boolean {
  const comparison = splitComparison(normalizeOperators(expression));
  if (!comparison) return false;
  const store = stores[kind];
  let value: number | null;
  if (kind === 'random') {
    const inline = comparison.left.match(/^(\d+)-(\d+)$/);
    if (inline) {
      const min = Number.parseInt(inline[1], 10);
      const max = Number.parseInt(inline[2], 10);
      value = Math.floor(Math.random() * (Math.abs(max - min) + 1)) + Math.min(min, max);
    } else {
      value = Object.prototype.hasOwnProperty.call(store, comparison.left) ? store[comparison.left] : null;
    }
  } else {
    value = Object.prototype.hasOwnProperty.call(store, comparison.left) ? store[comparison.left] : null;
  }
  if (value === null) return false;
  return compareValues(value, comparison.operator, comparison.right);
}

function parseIfBlocks(
  content: string,
  context: PromptTemplateContext,
  stores: { random: VariableStore; calc: VariableStore; max: VariableStore; min: VariableStore },
  depth: number,
): string {
  const maxDepth = context.maxNestingDepth ?? 10;
  if (depth > maxDepth) return content;
  const tagPattern = /<if\s+(seed|cell|cond|db|sql)\s*=\s*"([^"]*)"\s*>/i;
  const anyIfPattern = /<if\s+(?:seed|cell|cond|db|sql)\s*=\s*"[^"]*"\s*>/i;
  let result = '';
  let cursor = 0;
  while (cursor < content.length) {
    const match = tagPattern.exec(content.slice(cursor));
    if (!match) {
      result += content.slice(cursor);
      break;
    }
    const start = cursor + match.index;
    result += content.slice(cursor, start);
    const bodyStart = start + match[0].length;
    let nesting = 1;
    let scan = bodyStart;
    let elseRange: { start: number; end: number } | null = null;
    let closeStart = -1;
    while (scan < content.length && nesting > 0) {
      const rest = content.slice(scan);
      const nested = anyIfPattern.exec(rest);
      const closing = /<\/if>/i.exec(rest);
      const elseTag = /<else>/i.exec(rest);
      const positions: Array<{ type: 'if' | 'close' | 'else'; index: number; length: number }> = [];
      if (nested) positions.push({ type: 'if', index: scan + nested.index, length: nested[0].length });
      if (closing) positions.push({ type: 'close', index: scan + closing.index, length: closing[0].length });
      if (elseTag && nesting === 1) positions.push({ type: 'else', index: scan + elseTag.index, length: elseTag[0].length });
      if (positions.length === 0) break;
      positions.sort((left, right) => left.index - right.index);
      const nearest = positions[0];
      if (nearest.type === 'if') {
        nesting += 1;
        scan = nearest.index + nearest.length;
      } else if (nearest.type === 'else') {
        if (!elseRange) elseRange = { start: nearest.index, end: nearest.index + nearest.length };
        scan = nearest.index + nearest.length;
      } else {
        nesting -= 1;
        if (nesting === 0) closeStart = nearest.index;
        scan = nearest.index + nearest.length;
      }
    }
    if (closeStart === -1) {
      result += match[0];
      cursor = bodyStart;
      continue;
    }
    const ifBody = content.slice(bodyStart, elseRange ? elseRange.start : closeStart);
    const elseBody = elseRange ? content.slice(elseRange.end, closeStart) : '';
    const type = match[1].toLowerCase();
    const expression = match[2];
    let condition = false;
    if (type === 'seed') {
      condition = evaluateSeedExpression(expression, `${context.seedContent ?? ''}\n${context.plotContent ?? ''}`);
    } else if (type === 'cell') {
      condition = evaluateCellExpression(expression, context.allTablesJson);
    } else if (type === 'cond') {
      condition = evaluateConditionExpression(expression, context, stores);
    } else if (type === 'db') {
      condition = context.evaluateDb?.(expression) === true;
    } else if (type === 'sql') {
      condition = context.evaluateSql?.(expression) === true;
    }
    const chosen = condition ? ifBody : elseBody;
    result += parseIfBlocks(chosen, context, stores, depth + 1);
    cursor = closeStart + '</if>'.length;
  }
  return result;
}

export function createPromptTemplateProcessor(context: PromptTemplateContext = {}): PromptTemplateProcessor {
  const stores = {
    random: {} as VariableStore,
    calc: {} as VariableStore,
    max: {} as VariableStore,
    min: {} as VariableStore,
  };
  const replaceRefs = (content: string, kind: keyof typeof stores, pattern: string): string => content.replace(
    new RegExp(`\\$${pattern}:([a-zA-Z_][a-zA-Z0-9_]*)`, 'gi'),
    (match, id: string) => (Object.prototype.hasOwnProperty.call(stores[kind], id) ? String(stores[kind][id]) : match),
  );

  return (content: string): string => {
    if (!content || typeof content !== 'string') return content ?? '';
    let processed = content.replace(/<random\s+([^>]*?)\s*\/?>/gi, (match, attrs: string) => {
      const parsed = readAttributes(attrs, ['id', 'min', 'max']);
      const min = Number.parseInt(parsed.min ?? '', 10);
      const max = Number.parseInt(parsed.max ?? '', 10);
      if (!Number.isFinite(min) || !Number.isFinite(max)) return match;
      const low = Math.min(min, max);
      const high = Math.max(min, max);
      const value = Math.floor(Math.random() * (high - low + 1)) + low;
      if (parsed.id) {
        stores.random[parsed.id.trim()] = value;
        return '';
      }
      return String(value);
    });
    processed = replaceRefs(processed, 'random', 'random');

    processed = processed.replace(/<calc\s+([^>]*?)\s*\/?>/gi, (match, attrs: string) => {
      const parsed = readAttributes(attrs, ['id', 'expr']);
      if (!parsed.id || !parsed.expr) return match;
      const value = evaluateCalcExpression(parsed.expr, context.allTablesJson, stores);
      if (value === null) return match;
      stores.calc[parsed.id.trim()] = value;
      return '';
    });

    for (const kind of ['max', 'min'] as const) {
      const pattern = new RegExp(`<${kind}\\s+([^>]*?)\\s*\\/?>`, 'gi');
      processed = processed.replace(pattern, (match, attrs: string) => {
        const parsed = readAttributes(attrs, ['id', 'values']);
        if (!parsed.id || !parsed.values) return match;
        const values: number[] = [];
        for (const raw of parsed.values.split(',').map((item) => item.trim()).filter(Boolean)) {
          const value = evaluateCalcExpression(raw, context.allTablesJson, stores);
          if (value === null) return match;
          values.push(value);
        }
        if (values.length === 0) return match;
        stores[kind][parsed.id.trim()] = kind === 'max' ? Math.max(...values) : Math.min(...values);
        return '';
      });
    }

    processed = replaceRefs(processed, 'calc', 'calc');
    processed = replaceRefs(processed, 'max', 'max');
    processed = replaceRefs(processed, 'min', 'min');
    return parseIfBlocks(processed, context, stores, 0);
  };
}

export function createPromptTemplateContextFromChat(
  chat: readonly { is_user?: boolean; mes?: string }[],
  tables: TableDatabase | null,
  maxNestingDepth = 10,
): PromptTemplateContext {
  let latestUser = '';
  let latestAi = '';
  for (let index = chat.length - 1; index >= 0; index -= 1) {
    const message = chat[index];
    if (!latestUser && message?.is_user) latestUser = typeof message.mes === 'string' ? message.mes : '';
    if (!latestAi && isAiFloor(message)) latestAi = typeof message.mes === 'string' ? message.mes : '';
    if (latestUser && latestAi) break;
  }
  return {
    allTablesJson: tables,
    seedContent: [latestUser, latestAi].filter(Boolean).join('\n'),
    maxNestingDepth,
  };
}
