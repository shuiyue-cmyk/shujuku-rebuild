const NO_JSON_VALUE = Symbol('no-json-value');
type NoJsonValue = typeof NO_JSON_VALUE;

export function safeJsonParse<T>(text: string, fallback: T): T;
export function safeJsonParse<T = unknown>(text: string): T | null;
export function safeJsonParse<T>(text: string, fallback: T | null = null): T | null {
  if (typeof text !== 'string' || !text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

// 仅移除字符串外的尾随逗号，字符串内的逗号原样保留。
function stripTrailingCommas(text: string): string {
  let result = '';
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      result += char;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      result += char;
      continue;
    }
    if (char === ',') {
      let next = index + 1;
      while (next < text.length && /\s/.test(text[next])) next += 1;
      if (text[next] === '}' || text[next] === ']') continue;
    }
    result += char;
  }
  return result;
}

function parseJsonCandidate(candidate: string): unknown | NoJsonValue {
  const trimmed = candidate.trim();
  if (!trimmed) return NO_JSON_VALUE;
  try {
    return JSON.parse(trimmed);
  } catch {
    // 继续尝试宽松解析。
  }
  try {
    return JSON.parse(stripTrailingCommas(trimmed));
  } catch {
    return NO_JSON_VALUE;
  }
}

function findBalancedEnd(text: string, start: number): number {
  const closingStack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{') closingStack.push('}');
    else if (char === '[') closingStack.push(']');
    else if (char === '}' || char === ']') {
      if (closingStack.pop() !== char) return -1;
      if (closingStack.length === 0) return index;
    }
  }
  return -1;
}

function scanBalancedJson(text: string): unknown | NoJsonValue {
  for (let start = 0; start < text.length; start += 1) {
    const opener = text[start];
    if (opener !== '{' && opener !== '[') continue;
    const end = findBalancedEnd(text, start);
    if (end < 0) continue;
    const parsed = parseJsonCandidate(text.slice(start, end + 1));
    if (parsed !== NO_JSON_VALUE) return parsed;
  }
  return NO_JSON_VALUE;
}

/**
 * 从模型输出/混杂文本中提取首个可解析的 JSON 值：
 * 支持整段 JSON、Markdown 围栏（```json / ```）、尾随逗号和嵌套括号。
 */
export function extractJsonFromText<T>(text: string | null | undefined, fallback: T): T | null;
export function extractJsonFromText<T = unknown>(text: string | null | undefined): T | null;
export function extractJsonFromText<T>(
  text: string | null | undefined,
  fallback: T | null = null,
): T | null {
  if (typeof text !== 'string' || !text.trim()) return fallback;

  const direct = parseJsonCandidate(text);
  if (direct !== NO_JSON_VALUE) return direct as T;

  const fencePattern = /```(?:[^\S\r\n]*[A-Za-z0-9_-]+)?[^\S\r\n]*\r?\n?([\s\S]*?)```/g;
  for (const match of text.matchAll(fencePattern)) {
    const parsed = parseJsonCandidate(match[1]);
    if (parsed !== NO_JSON_VALUE) return parsed as T;
  }

  const scanned = scanBalancedJson(text);
  if (scanned !== NO_JSON_VALUE) return scanned as T;
  return fallback;
}

/** JSON 往返深拷贝（数据形状专用）；null/undefined 原样返回。 */
export function deepClone<T>(value: T): T {
  if (value === null || value === undefined) return value;
  const serialized = JSON.stringify(value);
  if (serialized === undefined) return value;
  return JSON.parse(serialized) as T;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortKeysDeep(value[key])] as const),
  );
}

/** 键顺序无关的确定性 JSON 序列化。 */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortKeysDeep(value)) ?? 'null';
}

function isSafeMergeKey(key: string): boolean {
  return key !== '__proto__' && key !== 'constructor' && key !== 'prototype';
}

function isMergeableObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 深度合并两个对象（source 覆盖 target），返回新对象。
 * 跳过 __proto__/constructor/prototype 键，防止 JSON 导入原型污染。
 */
export function deepMerge<T>(target: T, source: unknown): T {
  const output: Record<string, unknown> = { ...(target as Record<string, unknown>) };
  if (!isMergeableObject(target) || !isMergeableObject(source)) return output as T;
  for (const key of Object.keys(source)) {
    if (!isSafeMergeKey(key)) continue;
    const sourceValue = source[key];
    const targetValue = output[key];
    if (isMergeableObject(sourceValue)) {
      output[key] = isMergeableObject(targetValue) ? deepMerge(targetValue, sourceValue) : sourceValue;
    } else {
      output[key] = sourceValue;
    }
  }
  return output as T;
}
