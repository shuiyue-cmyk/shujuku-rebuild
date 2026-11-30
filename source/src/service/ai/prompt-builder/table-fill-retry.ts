
export interface TableFillRetryTurn_ACU {
  response: string;
  error: string;
}

export const MAX_TABLE_FILL_RETRY_TURNS_ACU = 2;

const TABLE_FILL_RETRY_EDIT_GUIDE_ACU =
  'SQL 只用 INSERT、REPLACE、UPDATE、DELETE；表名、列名照抄本次提供的表结构，不写 CREATE、ALTER、DROP，不改隐藏列。';

function buildTableFillRetryCorrection_ACU(error: string, tools: boolean): string {
  const outputGuide = tools
    ? '重新调用 table_sql 提交，参数须为完整合法的 JSON，sql 字段须为字符串。'
    : '重新输出完整闭合的 <tableEdit>...</tableEdit> 块，不要只输出解释、续写残片或裸 SQL。';
  return [
    '【填表纠错】',
    `具体报错：${error}`,
    '修正要求：上一条回复仅供参考，只针对上述报错修正；其余内容请对照原任务、表格与聊天记录重新判断，不要照抄上一条回复，也不编造数据。按原任务重新提交本轮完整修改。',
    outputGuide,
    TABLE_FILL_RETRY_EDIT_GUIDE_ACU,
  ].join('\n');
}

export function withTableFillRetryHistory_ACU(
  messages: Array<{ role: string; content: string }>,
  history: readonly TableFillRetryTurn_ACU[] | null | undefined,
  mode: { tools: boolean },
): Array<{ role: string; content: string }> {
  if (!history?.length) return messages;
  const extra: Array<{ role: string; content: string }> = [];
  for (const turn of history.slice(-MAX_TABLE_FILL_RETRY_TURNS_ACU)) {
    if (turn.response) extra.push({ role: 'assistant', content: turn.response });
    extra.push({ role: 'system', content: buildTableFillRetryCorrection_ACU(turn.error, mode.tools) });
  }
  const last = messages[messages.length - 1];
  return last?.role === 'assistant'
    ? [...messages.slice(0, -1), ...extra, last]
    : [...messages, ...extra];
}
