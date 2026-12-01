/**
 * service/ai/prompt-builder/table-fill-tools.ts — 填表原生工具调用（可选项，默认关闭）
 *
 * 开关开启（settings tableFillNativeToolsEnabled === true）且非流式请求时，填表在
 * 自定义直连通道挂载提交与结束工具，主段整体切换为工具版（要求调用工具、正文不再写
 * SQL）；开关关闭时提示词字节与历史完全一致。切换只改本次请求的内存副本，不写回设置。
 * - 每次工具调用先暂存；模型确认完成后才合成为最终填表结果。
 * - 流式请求不挂工具（delta 组装 tool_calls 复杂度高，降级为正文路径）。
 */
export const TABLE_SQL_TOOL_NAME_ACU = 'table_sql';
export const TABLE_FILL_DONE_TOOL_NAME_ACU = 'table_fill_done';

export const TABLE_SQL_TOOL_ACU = {
  type: 'function',
  function: {
    name: TABLE_SQL_TOOL_NAME_ACU,
    description: '分批提交本轮表格修改。收到回执后核对原任务并补交遗漏，确认没有待提交的修改时调用 table_fill_done。',
    parameters: {
      type: 'object',
      properties: {
        sql: { type: 'string', description: '本批新增的 INSERT / UPDATE / DELETE 语句，每条以分号结尾。' },
      },
      required: ['sql'],
      additionalProperties: false,
    },
  },
} as const;

const TABLE_FILL_DONE_TOOL_ACU = {
  type: 'function',
  function: {
    name: TABLE_FILL_DONE_TOOL_NAME_ACU,
    description: '确认本轮无需再填表。核对各表后单独调用，结束本轮并保存已接收的修改。整批无需修改时直接调用，不提交占位数据。',
    parameters: {
      type: 'object',
      properties: {
        confirmed: { type: 'boolean', description: '核对后确认没有待提交的修改时填 true。' },
      },
      required: ['confirmed'],
      additionalProperties: false,
    },
  },
} as const;

export function buildTableFillNativeTools_ACU() {
  return [TABLE_SQL_TOOL_ACU, TABLE_FILL_DONE_TOOL_ACU];
}

const TABLE_SQL_TOOL_SECTION_ACU = `分析完成后，有修改时必须调用 table_sql 工具提交，可以分批提交：
- sql 参数填写本批新增的完整语句，只允许 INSERT / UPDATE / DELETE，例如：
INSERT INTO table_name (col1, col2) VALUES ('值1', '值2');
UPDATE table_name SET col1 = '新值' WHERE row_id = 1;
DELETE FROM table_name WHERE row_id = 2;
- 收到回执后，逐表对照原任务、正文和表格规则核对遗漏（包括必要的纪要）。后续只提交尚未接收的修改。
- 各表按自身规则填写。无需更新的表省略，允许留空且没有填写依据的表或字段保留原样。
- 确认没有待提交的修改时，单独调用 table_fill_done（confirmed 填 true）。整批无需修改时，首轮直接调用 table_fill_done。
- 表格修改只能通过 table_sql 工具提交，正文中不要再写任何 SQL。`;

/** 取主段 <thought> 内的分析步骤与纪要规则，工具化后原样沿用。 */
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

/**
 * 开关开启时的工具版主段：输出格式节整体换成工具提交节，结尾句同步切换。
 * 缺输出格式节或 thought 块时原样返回（fail-closed：提示词保持正文版，
 * 工具照挂，模型未调用时走正文兜底，不破坏填表）。
 */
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
    '现在开始分析，提交需要的修改，并在核对后调用 table_fill_done 结束本轮。',
  );
}

export interface TableFillToolCall_ACU {
  id?: string;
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

export type TableFillToolArguments_ACU = { sql: string } | { error: string };

export function parseTableFillToolArguments_ACU(args: unknown): TableFillToolArguments_ACU {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(args ?? '{}'));
  } catch {
    return { error: `${TABLE_SQL_TOOL_NAME_ACU} 工具参数不是合法 JSON，请重新调用并确保参数完整。` };
  }
  const value = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).sql : undefined;
  return typeof value === 'string'
    ? { sql: value.trim() }
    : { error: `${TABLE_SQL_TOOL_NAME_ACU} 工具参数缺少字符串字段 sql。` };
}

export function formatTableFillToolResponse_ACU(content: string, sql: string): string {
  const residual = content.replace(/<tableEdit>[\s\S]*?<\/tableEdit>/gi, '').trim();
  const block = `<tableEdit>\n${sql}\n</tableEdit>`;
  return residual ? `${residual}\n${block}` : block;
}

/**
 * 把一次模型回复（正文 + 工具调用）归一为正文提取链可消费的文本。
 * - 命中 table_sql：参数合成为 <tableEdit> 块；正文残留块剔除，避免下游取块规则
 *   取到与工具不一致的内容。
 * - 未调用：原样返回正文，走既有正文提取兜底。
 * - 参数非 JSON / 缺 sql 字段：ok=false，调用方按可重试模型输出错误处理。
 */
export function resolveTableFillToolTurn_ACU(turn: TableFillTurn_ACU | null | undefined): TableFillToolTurnResolution_ACU {
  const content = typeof turn?.content === 'string' ? turn.content : '';
  const calls = (Array.isArray(turn?.toolCalls) ? turn.toolCalls : [])
    .filter(call => !!call && call.name === TABLE_SQL_TOOL_NAME_ACU);
  if (calls.length === 0) return { ok: true, text: content, viaTool: false };
  const parts: string[] = [];
  for (const call of calls) {
    const parsed = parseTableFillToolArguments_ACU(call.arguments);
    if ('error' in parsed) return { ok: false, error: parsed.error };
    if (parsed.sql) parts.push(parsed.sql);
  }
  // 工具调用全是空 sql、正文却写了块：模型把修改写在了正文里，按正文走；
  // 照常剔除正文块会把这些修改吞成一次「零操作成功」，该楼还被记成已填。
  if (parts.length === 0 && /<tableEdit>[\s\S]*?<\/tableEdit>/i.test(content)) {
    return { ok: true, text: content, viaTool: false };
  }
  return { ok: true, text: formatTableFillToolResponse_ACU(content, parts.join('\n')), viaTool: true };
}

/**
 * 按开关构造「当前生效的默认主段」：供填表设置编辑器展示与「恢复默认」对齐。
 * 逐段浅拷贝，不就地改写入参——否则默认值本身被工具化，关掉开关也回不去正文版。
 */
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
  /** 用户可选项总开关（settings tableFillNativeToolsEnabled），默认关闭。 */
  enabled: boolean;
  /** 本次请求是否为流式（流式 delta 不组装 tool_calls，直接走正文路径）。 */
  streaming: boolean;
}

/** 工具挂载纯判定：仅开启且非流式时为 true。 */
export function shouldUseTableFillNativeTools_ACU(gate: TableFillNativeToolsGate_ACU): boolean {
  return !!gate && gate.enabled === true && gate.streaming !== true;
}
