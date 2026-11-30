
const REASONING_TAGS_ACU = ['think', 'thinking', 'reasoning', 'thought', 'analysis'] as const;

export function stripReasoningBlocks_ACU(text: string): string {
  if (typeof text !== 'string' || !text) return '';
  let result = text;
  for (const tag of REASONING_TAGS_ACU) {
    result = result.replace(new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?</${tag}\\s*>`, 'gi'), '');
    result = result.replace(new RegExp(`</?${tag}(?:\\s[^>]*)?>`, 'gi'), '');
  }
  return result;
}

export function sanitizeLooseJson_ACU(text: string): string {
  const out: string[] = [];
  let index = 0;
  const length = text.length;
  const isIdentStart = (ch: string) => /[A-Za-z_$]/.test(ch);
  const isIdent = (ch: string) => /[\w$]/.test(ch);
  while (index < length) {
    const ch = text[index];
    if (ch === '/' && text[index + 1] === '/') {
      while (index < length && text[index] !== '\n') index += 1;
      continue;
    }
    if (ch === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2);
      index = end < 0 ? length : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let buffer = '"';
      index += 1;
      while (index < length) {
        const current = text[index];
        if (current === '\\') {
          const next = text[index + 1] ?? '';
          if (quote === "'" && next === "'") { buffer += "'"; index += 2; continue; }
          buffer += current + next;
          index += 2;
          continue;
        }
        if (current === quote) { index += 1; break; }
        if (quote === "'" && current === '"') { buffer += '\\"'; index += 1; continue; }
        if (current === '\n' || current === '\r') { buffer += current === '\n' ? '\\n' : ''; index += 1; continue; }
        buffer += current;
        index += 1;
      }
      out.push(`${buffer}"`);
      continue;
    }
    if (isIdentStart(ch)) {
      let end = index;
      while (end < length && isIdent(text[end])) end += 1;
      let probe = end;
      while (probe < length && /\s/.test(text[probe])) probe += 1;
      const word = text.slice(index, end);
      if (text[probe] === ':' && !['true', 'false', 'null'].includes(word)) {
        out.push(`"${word}"`);
        index = end;
        continue;
      }
      out.push(word);
      index = end;
      continue;
    }
    if (ch === ',') {
      let probe = index + 1;
      while (probe < length && /\s/.test(text[probe])) probe += 1;
      if (text[probe] === '}' || text[probe] === ']') { index += 1; continue; }
    }
    out.push(ch);
    index += 1;
  }
  return out.join('');
}

export function salvageTruncatedJson_ACU(text: string): { json: string; dropped: number } | null {
  if (typeof text !== 'string') return null;
  const start = text.indexOf('{');
  if (start < 0) return null;
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  let lastSafeCut = -1;
  let lastSafeStack: string[] = [];
  for (let index = start; index < text.length; index += 1) {
    const ch = text[index];
    if (escaped) { escaped = false; continue; }
    if (ch === '\\') { escaped = inString; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (ch === '{' || ch === '[') { stack.push(ch === '{' ? '}' : ']'); continue; }
    if (ch === '}' || ch === ']') {
      if (!stack.length) return null;
      stack.pop();
      if (!stack.length) return null;
      lastSafeCut = index + 1;
      lastSafeStack = [...stack];
    }
  }
  if (!stack.length || lastSafeCut < 0) return null;
  let head = text.slice(start, lastSafeCut).replace(/,\s*$/, '');
  head += lastSafeStack.slice().reverse().join('');
  return { json: head, dropped: text.length - lastSafeCut };
}

export function parseJsonLenient_ACU(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {  }
  try {
    return JSON.parse(sanitizeLooseJson_ACU(text));
  } catch {
    return undefined;
  }
}

const SUSPICIOUS_CONTROL_CHAR_ACU = /[\u0000-\u0009\u000B\u000C\u000E-\u001F]/;

function containsSuspiciousControlChar_ACU(value: unknown): boolean {
  if (typeof value === 'string') return SUSPICIOUS_CONTROL_CHAR_ACU.test(value);
  if (Array.isArray(value)) return value.some(containsSuspiciousControlChar_ACU);
  if (value && typeof value === 'object') {
    return Object.entries(value).some(([key, item]) => SUSPICIOUS_CONTROL_CHAR_ACU.test(key) || containsSuspiciousControlChar_ACU(item));
  }
  return false;
}

export function parseSqlJsonValue_ACU(value: string | number | null): unknown {
  if (typeof value !== 'string') return value;
  let text = value.trim();
  for (let depth = 0; depth < 3; depth += 1) {
    const structured = (text.startsWith('{') && text.endsWith('}')) || (text.startsWith('[') && text.endsWith(']'));
    if (!structured && !(text.startsWith('"') && text.endsWith('"'))) break;
    const parsed = parseJsonLenient_ACU(text);
    if (parsed !== null && typeof parsed === 'object') return parsed;
    if (parsed === undefined && structured) {
      let escaped = text;
      for (let layer = 0; layer < 3; layer += 1) {
        try {
          escaped = JSON.parse(`"${escaped}"`);
          const decoded: unknown = JSON.parse(escaped);
          if (decoded !== null && typeof decoded === 'object') {
            return containsSuspiciousControlChar_ACU(decoded) ? value : decoded;
          }
        } catch {  }
      }
      break;
    }
    if (typeof parsed !== 'string' || parsed === text) break;
    text = parsed.trim();
  }
  if (text === 'true') return true;
  if (text === 'false') return false;
  return value;
}
