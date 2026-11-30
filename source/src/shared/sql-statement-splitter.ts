export interface SplitSqlStatementsOptions_ACU {
  strictQuotes?: boolean;
}

export function splitSqlStatements_ACU(sql: string, options: SplitSqlStatementsOptions_ACU = {}): string[] {
  const source = String(sql ?? '');
  const statements: string[] = [];
  let current = '';
  let quote: string | null = null;
  const pushCurrent = () => {
    const trimmed = current.trim();
    if (trimmed) statements.push(trimmed);
    current = '';
  };

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];

    if (quote) {
      current += char;
      if (char === quote) {
        if (quote !== ']' && next === quote) {
          current += next;
          index += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }

    if (char === '-' && next === '-') {
      const lineEnd = source.indexOf('\n', index + 2);
      if (lineEnd === -1) break;
      current += '\n';
      index = lineEnd;
      continue;
    }
    if (char === '/' && next === '*') {
      const commentEnd = source.indexOf('*/', index + 2);
      current += ' ';
      if (commentEnd === -1) break;
      index = commentEnd + 1;
      continue;
    }
    if (char === '\'' || char === '"' || char === '`') {
      quote = char;
      current += char;
      continue;
    }
    if (char === '[') {
      quote = ']';
      current += char;
      continue;
    }
    if (char === ';') {
      pushCurrent();
      continue;
    }
    current += char;
  }

  if (quote && options.strictQuotes) throw new Error('SQL 字符串字面量未闭合');
  pushCurrent();
  return statements;
}
