import { decodeSqlIdentifier_ACU } from '../../shared/sql-mutation-table-rebind';
/**
 * data/sqlite/sql-normalizer.ts — SQL 输入规范化模块
 *
 * 职责：
 * - normalizeSqlStructure: 将 SQL 结构位置上的全角兼容字符转换为 ASCII
 *   （不修改字符串字面量和注释中的内容）
 * - normalizeConstrainedValue: 对白名单约束字段的值做规范化
 *   （当前白名单：code_index）
 *
 * 设计原则：
 * - 只做可安全判断语义的转换，不猜测业务含义
 * - 规范化后仍非法的值，不做伪装，保留失败
 * - 不对正文文本做无差别替换
 */

import {
  logDebug_ACU
} from '../../shared/utils';

// ═══════════════════════════════════════════════════════════════
// 全角 → ASCII 映射表
// ═══════════════════════════════════════════════════════════════

/**
 * 全角字符到 ASCII 的映射
 * 只包含会影响 SQLite 语法解析的字符（运算符、括号、逗号、分号等）
 * 不包含正文文本中合理的全角标点（如句号、问号、感叹号等）
 */
const FULLWIDTH_TO_ASCII: Record<string, string> = {
  // 运算符
  '＝': '=',   // U+FF1D 全角等号
  '＞': '>',   // U+FF1E 全角大于号
  '＜': '<',   // U+FF1C 全角小于号
  '＋': '+',   // U+FF0B 全角加号
  '－': '-',   // U+FF0D 全角减号
  '＊': '*',   // U+FF0A 全角星号
  '／': '/',   // U+FF0F 全角斜杠

  // 括号
  '（': '(',   // U+FF08 全角左括号
  '）': ')',   // U+FF09 全角右括号

  // 标点
  '，': ',',   // U+FF0C 全角逗号
  '；': ';',   // U+FF1B 全角分号

  // 空白
  '\u3000': ' ',  // 全角空格 → 半角空格（仅在结构位置）
};

// ═══════════════════════════════════════════════════════════════
// SQL 结构规范化
// ═══════════════════════════════════════════════════════════════

/**
 * 规范化 SQL 结构字符：将全角兼容字符转换为 ASCII
 *
 * 扫描式处理，逐字符判断当前是否在字符串字面量内或注释内：
 * - 字符串字面量（单引号包裹）：不修改内容
 * - SQL 行注释（-- 到行尾）：不修改内容（注释中可能有中文说明）
 * - 其他位置（结构位置）：全角兼容字符 → ASCII
 *
 * @param sql 原始 SQL 文本
 * @returns 规范化后的 SQL 文本
 */
export function normalizeSqlStructure(sql: string): string {
  if (!sql || typeof sql !== 'string') return sql;

  // 快速检查：是否包含任何需要替换的全角字符
  // 如果没有，直接返回原字符串，避免不必要的字符串拼接开销
  const needsNormalization = Object.keys(FULLWIDTH_TO_ASCII).some(ch => sql.includes(ch));
  if (!needsNormalization) return sql;

  const result: string[] = [];
  for (let index = 0; index < sql.length;) {
    const protectedEnd = readSqlProtectedEnd(sql, index);
    if (protectedEnd > index) {
      result.push(sql.slice(index, protectedEnd));
      index = protectedEnd;
    } else {
      result.push(FULLWIDTH_TO_ASCII[sql[index]] ?? sql[index]);
      index += 1;
    }
  }

  const normalized = result.join('');

  if (normalized !== sql) {
    logDebug_ACU('[SqlNormalizer] SQL 结构字符已规范化');
  }

  return normalized;
}

// ═══════════════════════════════════════════════════════════════
// 受约束字段值规范化
// ═══════════════════════════════════════════════════════════════

/**
 * Unicode NFKC 兼容归一化
 * 将全角字母数字转换为半角，统一兼容形式
 *
 * 优先使用 String.prototype.normalize('NFKC')，
 * 如果运行时不支持（极端情况），fallback 到手动全角数字/字母映射
 */
function nfkcNormalize(str: string): string {
  if (typeof str.normalize === 'function') {
    return str.normalize('NFKC');
  }
  // Fallback：手动转换全角数字和基本全角拉丁字母
  return manualFullwidthToAscii(str);
}

/**
 * 手动全角→半角转换（fallback）
 * 覆盖全角数字 ０-９ 和全角大写/小写拉丁字母 Ａ-Ｚ ａ-ｚ
 */
function manualFullwidthToAscii(str: string): string {
  let result = '';
  for (const ch of str) {
    const code = ch.codePointAt(0)!;
    // 全角数字 U+FF10-U+FF19 → 半角 0-9
    if (code >= 0xFF10 && code <= 0xFF19) {
      result += String.fromCodePoint(code - 0xFF10 + 0x30);
    }
    // 全角大写字母 U+FF21-U+FF3A → 半角 A-Z
    else if (code >= 0xFF21 && code <= 0xFF3A) {
      result += String.fromCodePoint(code - 0xFF21 + 0x41);
    }
    // 全角小写字母 U+FF41-U+FF5A → 半角 a-z
    else if (code >= 0xFF41 && code <= 0xFF5A) {
      result += String.fromCodePoint(code - 0xFF41 + 0x61);
    }
    // 全角空格 U+3000 → 半角空格
    else if (code === 0x3000) {
      result += ' ';
    } else {
      result += ch;
    }
  }
  return result;
}

/**
 * 受约束字段规范化器类型
 * 每个规范化器接收原始值，返回规范化后的值
 */
type ValueNormalizer = (value: string) => string;

/**
 * 字段级规范化器注册表
 * key = 列名（小写，匹配时不区分大小写）
 * value = 规范化函数
 *
 * 扩展方式：在此注册表中添加新的列名和对应的规范化函数
 */
const FIELD_NORMALIZERS: Record<string, ValueNormalizer> = {
  /**
   * code_index 规范化
   * 目标模式：AM[0-9][0-9][0-9][0-9]（如 AM0001, AM0002...）
   *
   * 处理内容：
   * 1. trim() — 去除首尾空白
   * 2. NFKC 归一化 — 全角字母数字 → 半角
   * 3. 转大写 — am0001 → AM0001
   *
   * 不做的事：
   * - 不补零（AM1 不会变成 AM0001，语义不确定）
   * - 不截断（AM00001 不会变成 AM0001，会保留失败）
   * - 不改前缀（AX0001 不会变成 AM0001，语义不同）
   */
  code_index: (value: string): string => {
    return nfkcNormalize(value.trim()).toUpperCase();
  },
};

/**
 * 对受约束字段的值做规范化
 *
 * 仅对白名单中的列名生效，其他列直接返回原值。
 * 规范化后仍不满足约束的值不会被强制篡改，保留由 SQLite CHECK 约束来拒绝。
 *
 * @param columnName 列名（不区分大小写）
 * @param value 原始值
 * @returns 规范化后的值（如果该列在白名单中），或原值（如果不在白名单中）
 */
export function normalizeConstrainedValue(columnName: string, value: string | null | undefined): string | null {
  if (value === null || value === undefined) return value ?? null;
  if (!columnName) return value;

  const normalizer = FIELD_NORMALIZERS[columnName.toLowerCase()];
  if (!normalizer) return value;

  const normalized = normalizer(value);
  if (normalized !== value) {
    logDebug_ACU(`[SqlNormalizer] 字段 ${columnName} 值已规范化: "${value}" → "${normalized}"`);
  }
  return normalized;
}

/**
 * 获取所有已注册的规范化列名（小写）
 * 用于外部判断哪些列需要做值规范化
 */
export function getNormalizedColumnNames(): string[] {
  return Object.keys(FIELD_NORMALIZERS);
}

/**
 * 规范化 SQL 语句中 INSERT/UPDATE 语句里受约束字段的值
 *
 * 这是一个更高层的函数，用于运行时 SQL 写入链路。
 * 它会解析 SQL 语句中的列名列表和对应的值，对白名单字段做值规范化。
 *
 * 注意：此函数在 normalizeSqlStructure 之后调用，
 * 此时 SQL 已经是 ASCII 兼容的，可以安全地用正则提取列名和值。
 *
 * @param sql 单条 SQL 语句
 * @returns 值已规范化的 SQL 语句（如果发生了修改），或原语句
 */
export function normalizeStatementValues(sql: string): string {
  if (!sql || typeof sql !== 'string') return sql;

  const normalizedCols = getNormalizedColumnNames();
  if (normalizedCols.length === 0) return sql;

  // 尝试匹配 INSERT INTO table (col1, col2, ...) VALUES (val1, val2, ...);
  let result = tryNormalizeInsertValues(sql, normalizedCols);

  // 尝试匹配 UPDATE table SET col1 = val1, col2 = val2 WHERE ...
  if (result === sql) {
    result = tryNormalizeUpdateValues(sql, normalizedCols);
  }

  return result;
}

/**
 * 规范化 INSERT 语句中受约束字段的值
 *
 * 匹配格式：INSERT INTO table (col1, col2, ...) VALUES (val1, val2, ...)
 * 对白名单列对应的值做规范化
 */
function tryNormalizeInsertValues(sql: string, normalizedCols: string[]): string {
  const insertMatch = INSERT_VALUES_PATTERN.exec(sql);
  if (!insertMatch) return sql;
  const [, prefix, columnsStr, valuesKeyword, valuesStr, suffix] = insertMatch;

  // 解析列名
  const columns = splitValueList(columnsStr)?.map(column => column.trim()) ?? [];
  if (columns.length === 0) return sql;

  // 解析值列表（需要处理字符串内的逗号）
  const values = splitValueList(valuesStr);
  if (!values || values.length !== columns.length) return sql;

  // 检查是否有任何列需要规范化
  let hasChange = false;
  const normalizedValues: string[] = [];

  for (let i = 0; i < columns.length; i++) {
    const colName = decodeSqlIdentifier_ACU(columns[i]);
    const rawValue = values[i].trim();

    if (normalizedCols.includes(colName.toLowerCase()) && isQuotedString(rawValue)) {
      // 提取引号内的值
      const innerValue = rawValue.slice(1, -1).replace(/''/g, "'");
      const normalizedInner = normalizeConstrainedValue(colName, innerValue);
      if (normalizedInner !== innerValue) {
        hasChange = true;
        normalizedValues.push(`'${normalizedInner.replace(/'/g, "''")}'`);
      } else {
        normalizedValues.push(rawValue);
      }
    } else {
      normalizedValues.push(rawValue);
    }
  }

  if (!hasChange) return sql;

  return `${prefix}(${columns.join(', ')})${valuesKeyword}(${normalizedValues.join(', ')})${suffix}`;
}

/**
 * 规范化 UPDATE 语句中受约束字段的值
 *
 * 匹配格式：UPDATE table SET col1 = val1, col2 = val2 WHERE ...
 * 对白名单列对应的值做规范化
 */
function tryNormalizeUpdateValues(sql: string, normalizedCols: string[]): string {
  const updateMatch = UPDATE_SET_PATTERN.exec(sql);
  if (!updateMatch) return sql;
  const prefix = updateMatch[0];
  const body = sql.slice(prefix.length);
  const splitAt = findSqlTailStart(body);
  const suffix = body.slice(splitAt);
  const assignments = splitValueList(body.slice(0, splitAt));
  if (!assignments) return sql;
  let hasChange = false;
  const normalizedAssignments: string[] = [];

  for (const assignment of assignments) {
    // 匹配 col = value
    const assignMatch = SQL_ASSIGNMENT_PATTERN.exec(assignment);
    if (!assignMatch) {
      normalizedAssignments.push(assignment);
      continue;
    }

    const colName = decodeSqlIdentifier_ACU(assignMatch[1].trim());
    const rawValue = assignMatch[2].trim();

    if (normalizedCols.includes(colName.toLowerCase()) && isQuotedString(rawValue)) {
      const innerValue = rawValue.slice(1, -1).replace(/''/g, "'");
      const normalizedInner = normalizeConstrainedValue(colName, innerValue);
      if (normalizedInner !== innerValue) {
        hasChange = true;
        normalizedAssignments.push(`${assignMatch[1]}= '${normalizedInner.replace(/'/g, "''")}'`);
      } else {
        normalizedAssignments.push(assignment);
      }
    } else {
      normalizedAssignments.push(assignment);
    }
  }

  if (!hasChange) return sql;

  return `${prefix}${normalizedAssignments.join(', ')}${suffix}`;
}

// ═══════════════════════════════════════════════════════════════
// 内部工具函数
// ═══════════════════════════════════════════════════════════════

const SQL_IDENTIFIER = '(?:[\\w]+|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\\[[^\\]]+\\])';
const INSERT_VALUES_PATTERN = new RegExp(
  '^(INSERT\\s+INTO\\s+' + SQL_IDENTIFIER + '\\s*)\\((.+?)\\)(\\s*VALUES\\s*)\\((.+)\\)(\\s*;?\\s*)$', 'is',
);
const UPDATE_SET_PATTERN = new RegExp('^UPDATE\\s+' + SQL_IDENTIFIER + '\\s+SET\\s+', 'i');
const SQL_ASSIGNMENT_PATTERN = new RegExp('^(\\s*' + SQL_IDENTIFIER + '\\s*)=\\s*(.+)$', 's');

function readSqlProtectedEnd(sql: string, index: number): number {
  const char = sql[index];
  if (sql.startsWith('--', index)) {
    const end = sql.indexOf('\n', index + 2);
    return end < 0 ? sql.length : end;
  }
  if (sql.startsWith('/*', index)) {
    const end = sql.indexOf('*/', index + 2);
    return end < 0 ? sql.length : end + 2;
  }
  if (char !== "'" && char !== '"' && char !== '`' && char !== '[') return index;
  const close = char === '[' ? ']' : char;
  for (let end = index + 1; end < sql.length; end += 1) {
    if (sql[end] !== close) continue;
    if (close !== ']' && sql[end + 1] === close) end += 1;
    else return end + 1;
  }
  return sql.length;
}

function* scanTopLevelSql(sql: string): Generator<number, boolean> {
  let depth = 0;
  for (let index = 0; index < sql.length; index += 1) {
    const protectedEnd = readSqlProtectedEnd(sql, index);
    if (protectedEnd > index) {
      index = protectedEnd - 1;
    } else if (sql[index] === '(') {
      depth += 1;
    } else if (sql[index] === ')') {
      depth -= 1;
      if (depth < 0) return false;
    } else if (depth === 0) {
      yield index;
    }
  }
  return depth === 0;
}

function findSqlTailStart(sql: string): number {
  const tail = /\s+(?:WHERE|RETURNING|ORDER\s+BY|LIMIT)\b/iy;
  for (const index of scanTopLevelSql(sql)) {
    if (sql[index] === ';') return index;
    if (!/\s/.test(sql[index])) continue;
    tail.lastIndex = index;
    if (tail.test(sql)) return index;
  }
  return sql.length;
}

function splitValueList(sql: string): string[] | null {
  const values: string[] = [];
  let start = 0;
  const positions = scanTopLevelSql(sql);
  let position = positions.next();
  for (; position.done === false; position = positions.next()) {
    const index = position.value;
    if (sql[index] === ';') return null;
    if (sql[index] !== ',') continue;
    values.push(sql.slice(start, index).trim());
    start = index + 1;
  }
  values.push(sql.slice(start).trim());
  return position.value && values.every(Boolean) ? values : null;
}

function isQuotedString(value: string): boolean {
  return /^'(?:[^']|'')*'$/.test(value);
}
