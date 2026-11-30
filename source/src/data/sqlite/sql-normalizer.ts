
import {
  logDebug_ACU
} from '../../shared/utils';


const FULLWIDTH_TO_ASCII: Record<string, string> = {
  '＝': '=',
  '＞': '>',
  '＜': '<',
  '＋': '+',
  '－': '-',
  '＊': '*',
  '／': '/',

  '（': '(',
  '）': ')',

  '，': ',',
  '；': ';',

  '\u3000': ' ',
};


export function normalizeSqlStructure(sql: string): string {
  if (!sql || typeof sql !== 'string') return sql;

  const needsNormalization = Object.keys(FULLWIDTH_TO_ASCII).some(ch => sql.includes(ch));
  if (!needsNormalization) return sql;

  const chars = Array.from(sql);
  const result: string[] = [];
  let inString = false;
  let inComment = false;
  let stringChar = '';

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];

    if (inComment) {
      result.push(ch);
      if (ch === '\n') {
        inComment = false;
      }
      continue;
    }

    if (inString) {
      result.push(ch);
      if (ch === stringChar) {
        if (i + 1 < chars.length && chars[i + 1] === stringChar) {
          result.push(chars[i + 1]);
          i++;
        } else {
          inString = false;
        }
      }
      continue;
    }

    if (ch === "'") {
      inString = true;
      stringChar = "'";
      result.push(ch);
      continue;
    }

    if (ch === '-' && i + 1 < chars.length && chars[i + 1] === '-') {
      inComment = true;
      result.push(ch);
      continue;
    }

    const replacement = FULLWIDTH_TO_ASCII[ch];
    if (replacement !== undefined) {
      result.push(replacement);
    } else {
      result.push(ch);
    }
  }

  const normalized = result.join('');

  if (normalized !== sql) {
    logDebug_ACU('[SqlNormalizer] SQL 结构字符已规范化');
  }

  return normalized;
}


function nfkcNormalize(str: string): string {
  if (typeof str.normalize === 'function') {
    return str.normalize('NFKC');
  }
  return manualFullwidthToAscii(str);
}

function manualFullwidthToAscii(str: string): string {
  let result = '';
  for (const ch of str) {
    const code = ch.codePointAt(0)!;
    if (code >= 0xFF10 && code <= 0xFF19) {
      result += String.fromCodePoint(code - 0xFF10 + 0x30);
    }
    else if (code >= 0xFF21 && code <= 0xFF3A) {
      result += String.fromCodePoint(code - 0xFF21 + 0x41);
    }
    else if (code >= 0xFF41 && code <= 0xFF5A) {
      result += String.fromCodePoint(code - 0xFF41 + 0x61);
    }
    else if (code === 0x3000) {
      result += ' ';
    } else {
      result += ch;
    }
  }
  return result;
}

type ValueNormalizer = (value: string) => string;

const FIELD_NORMALIZERS: Record<string, ValueNormalizer> = {
  code_index: (value: string): string => {
    return nfkcNormalize(value.trim()).toUpperCase();
  },
};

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

export function getNormalizedColumnNames(): string[] {
  return Object.keys(FIELD_NORMALIZERS);
}

export function normalizeStatementValues(sql: string): string {
  if (!sql || typeof sql !== 'string') return sql;

  const normalizedCols = getNormalizedColumnNames();
  if (normalizedCols.length === 0) return sql;

  let result = tryNormalizeInsertValues(sql, normalizedCols);

  if (result === sql) {
    result = tryNormalizeUpdateValues(sql, normalizedCols);
  }

  return result;
}

function tryNormalizeInsertValues(sql: string, normalizedCols: string[]): string {
  const insertMatch = sql.match(
    /^(INSERT\s+INTO\s+\w+\s*)\(([^)]+)\)(\s*VALUES\s*)\((.+)\)\s*;?\s*$/is
  );
  if (!insertMatch) return sql;

  const prefix = insertMatch[1];
  const columnsStr = insertMatch[2];
  const valuesKeyword = insertMatch[3];
  const valuesStr = insertMatch[4];

  const columns = splitColumnList(columnsStr);
  if (columns.length === 0) return sql;

  const values = splitValueList(valuesStr);
  if (values.length !== columns.length) return sql;

  let hasChange = false;
  const normalizedValues: string[] = [];

  for (let i = 0; i < columns.length; i++) {
    const colName = columns[i].trim();
    const rawValue = values[i].trim();

    if (normalizedCols.includes(colName.toLowerCase()) && isQuotedString(rawValue)) {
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

  const suffix = sql.trimEnd().endsWith(';') ? ';' : '';
  return `${prefix}(${columns.join(', ')})${valuesKeyword}(${normalizedValues.join(', ')})${suffix}`;
}

function tryNormalizeUpdateValues(sql: string, normalizedCols: string[]): string {
  const updateMatch = sql.match(
    /^(UPDATE\s+\w+\s+SET\s+)(.+?)(\s+WHERE\s+.+)?$/is
  );
  if (!updateMatch) return sql;

  const prefix = updateMatch[1];
  const setClauses = updateMatch[2];
  const whereClause = updateMatch[3] || '';

  const assignments = splitValueList(setClauses);
  let hasChange = false;
  const normalizedAssignments: string[] = [];

  for (const assignment of assignments) {
    const assignMatch = assignment.match(/^(\s*\w+\s*)=\s*(.+)$/s);
    if (!assignMatch) {
      normalizedAssignments.push(assignment);
      continue;
    }

    const colName = assignMatch[1].trim();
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

  return `${prefix}${normalizedAssignments.join(', ')}${whereClause}`;
}


function splitColumnList(str: string): string[] {
  return str.split(',').map(s => s.trim()).filter(s => s.length > 0);
}

function splitValueList(str: string): string[] {
  const values: string[] = [];
  let current = '';
  let inStr = false;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];

    if (inStr) {
      current += ch;
      if (ch === "'") {
        if (i + 1 < str.length && str[i + 1] === "'") {
          current += str[i + 1];
          i++;
        } else {
          inStr = false;
        }
      }
    } else if (ch === "'") {
      inStr = true;
      current += ch;
    } else if (ch === ',') {
      values.push(current);
      current = '';
    } else {
      current += ch;
    }
  }

  if (current.trim()) {
    values.push(current);
  }

  return values;
}

function isQuotedString(value: string): boolean {
  return value.startsWith("'") && value.endsWith("'") && value.length >= 2;
}
