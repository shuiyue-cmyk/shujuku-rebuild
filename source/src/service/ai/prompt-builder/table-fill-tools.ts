export const TABLE_SQL_TOOL_NAME_ACU = 'table_sql';

export interface TableSqlToolDefinition_ACU {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: {
      type: 'object';
      properties: { sql: { type: 'string'; description: string } };
      required: ['sql'];
      additionalProperties: false;
    };
  };
}

const TABLE_SQL_TOOL_ACU: TableSqlToolDefinition_ACU = {
  type: 'function',
  function: {
    name: TABLE_SQL_TOOL_NAME_ACU,
    description: '一次性提交本轮全部表格修改。sql 填写完整 SQL 脚本（INSERT / UPDATE / DELETE，每条以分号结尾），格式与 <tableEdit> 块内完全相同；本轮没有修改时填空字符串。',
    parameters: {
      type: 'object',
      properties: {
        sql: { type: 'string', description: '完整 SQL 脚本，多条语句换行分隔。' },
      },
      required: ['sql'],
      additionalProperties: false,
    },
  },
};

export { TABLE_SQL_TOOL_ACU };

export function buildTableFillNativeTools_ACU(_sqlite: boolean): TableSqlToolDefinition_ACU[] {
  return [TABLE_SQL_TOOL_ACU];
}

const TABLE_SQL_TOOL_SECTION_ACU = `分析完成后，必须调用 table_sql 工具一次性提交本轮全部表格修改：
- sql 参数填写完整 SQL 脚本，只允许 INSERT / UPDATE / DELETE，例如：
INSERT INTO table_name (col1, col2) VALUES ('值1', '值2');
UPDATE table_name SET col1 = '新值' WHERE row_id = 1;
DELETE FROM table_name WHERE row_id = 2;
- 本轮没有任何修改时，sql 填空字符串。
- 表格修改只能通过 table_sql 工具提交，正文中不要再写任何 SQL。`;

function extractThoughtSteps_ACU(content: string): string | null {
  const start = content.indexOf('<thought>');
  const end = content.indexOf('</thought>', start);
  if (start < 0 || end < 0) return null;
  return content.slice(start + '<thought>'.length, end).trim();
}

function replacePromptSection_ACU(content: string, startMarker: string, endMarker: string, replacement: string): string | null {
  const start = content.indexOf(startMarker);
  const end = content.indexOf(endMarker, start + startMarker.length);
  if (start < 0 || end < 0) return null;
  return `${content.slice(0, start)}${replacement}${content.slice(end)}`;
}

export function buildTableSqlToolPrompt_ACU(content: unknown): string {
  const text = typeof content === 'string' ? content : String(content ?? '');
  if (!text) return text;
  const steps = extractThoughtSteps_ACU(text);
  if (steps === null) return text;
  const section = `## 输出格式（严格执行）

先在正文中完成分析，可写在 <thought></thought> 内：
${steps}

${TABLE_SQL_TOOL_SECTION_ACU}

`;
  const replaced = replacePromptSection_ACU(text, '## 输出格式（严格执行）', '## 关键规则', section);
  if (replaced === null) return text;
  return replaced.replace(
    '现在开始按此格式执行填表任务。',
    '现在开始分析，并调用 table_sql 工具提交本轮填表结果。',
  );
}

export interface TableFillToolCall_ACU {
  name?: unknown;
  arguments?: unknown;
}

export interface TableFillTurn_ACU {
  content?: unknown;
  toolCalls?: TableFillToolCall_ACU[] | null;
}

export type TableFillToolTurnResolution_ACU =
  | { ok: true; text: string; viaTool: boolean }
  | { ok: false; error: string };

export function resolveTableFillToolTurn_ACU(turn: TableFillTurn_ACU | null | undefined): TableFillToolTurnResolution_ACU {
  const content = typeof turn?.content === 'string' ? turn.content : '';
  const calls = (Array.isArray(turn?.toolCalls) ? turn.toolCalls : [])
    .filter(call => !!call && call.name === TABLE_SQL_TOOL_NAME_ACU);
  if (calls.length === 0) return { ok: true, text: content, viaTool: false };
  const parts: string[] = [];
  for (const call of calls) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(String(call.arguments ?? '{}'));
    } catch {
      return { ok: false, error: `${TABLE_SQL_TOOL_NAME_ACU} 工具参数不是合法 JSON，请重新调用并确保参数完整。` };
    }
    const value = parsed && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>).sql
      : undefined;
    if (typeof value !== 'string') {
      return { ok: false, error: `${TABLE_SQL_TOOL_NAME_ACU} 工具参数缺少字符串字段 sql。` };
    }
    if (value.trim()) parts.push(value.trim());
  }
  if (parts.length === 0 && /<tableEdit>[\s\S]*?<\/tableEdit>/i.test(content)) {
    return { ok: true, text: content, viaTool: false };
  }
  const residual = content.replace(/<tableEdit>[\s\S]*?<\/tableEdit>/gi, '').trim();
  const block = `<tableEdit>\n${parts.join('\n')}\n</tableEdit>`;
  return { ok: true, text: residual ? `${residual}\n${block}` : block, viaTool: true };
}

export function buildTableFillDefaultPromptSegments_ACU(segments: any[], toolEnabled: boolean): any[] {
    if (!Array.isArray(segments)) return segments;
    if (toolEnabled !== true) return segments.map(segment => ({ ...segment }));
    return segments.map(segment => (
        (segment?.mainSlot === 'A' || segment?.isMain) && typeof segment?.content === 'string'
            ? { ...segment, content: buildTableSqlToolPrompt_ACU(segment.content) }
            : { ...segment }
    ));
}

export interface TableFillNativeToolsGate_ACU {
  enabled: boolean;
  streaming: boolean;
}

export function shouldUseTableFillNativeTools_ACU(gate: TableFillNativeToolsGate_ACU): boolean {
  return !!gate && gate.enabled === true && gate.streaming !== true;
}
