import type { ChatCompletionTurn_ACU } from '../api-call';
import {
  formatTableFillToolResponse_ACU,
  parseTableFillToolArguments_ACU,
  resolveTableFillToolTurn_ACU,
  TABLE_SQL_TOOL_NAME_ACU,
} from './table-fill-tools';

const MAX_TOOL_TURNS_ACU = 8;
const CONTINUE_GUIDE_ACU = '逐表对照原任务和表格规则核对遗漏，包括必要的纪要。无需更新的表省略，允许留空且没有依据的表或字段保持空白。只提交尚未接收的修改。确认没有待提交的修改时，单独调用 table_sql，sql 填空字符串。';

export interface TableFillToolMessage_ACU {
  role: string;
  content: string;
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
  reasoning_content?: string;
}

export type TableFillToolStageResult_ACU =
  | { accepted: string[]; note?: string }
  | { error: string };

export type StageTableFillSql_ACU = (
  sql: string, previous: readonly string[],
) => Promise<TableFillToolStageResult_ACU>;

interface TableFillToolRoundOptions_ACU {
  request: (messages: readonly TableFillToolMessage_ACU[]) => Promise<ChatCompletionTurn_ACU | null>;
  stage: StageTableFillSql_ACU;
  report: (rawResponse: string, finalSql?: string) => void;
  signal: AbortSignal;
  structuredHistory: boolean;
}

type TableFillToolRoundsResult_ACU =
  | { ok: true; text: string }
  | { ok: false; error?: string; rawResponse: string; exhausted?: boolean };

export async function runTableFillToolRounds_ACU(
  options: TableFillToolRoundOptions_ACU,
): Promise<TableFillToolRoundsResult_ACU> {
  const history: TableFillToolMessage_ACU[] = [];
  const accepted: string[] = [];
  const seenCallIds = new Set<string>();
  const submittedTurns: string[] = [];
  let firstContent = '';
  let lastError = '';

  for (let index = 0; index < MAX_TOOL_TURNS_ACU; index += 1) {
    options.signal.throwIfAborted();
    const turn = await options.request(history);
    options.signal.throwIfAborted();
    const content = turn?.content || '';
    const calls = turn?.toolCalls || [];
    const rawResponse = [content, ...calls.map(call => `${call.name}(${call.arguments})`)].filter(Boolean).join('\n');
    if (rawResponse) submittedTurns.push(rawResponse);
    options.report(rawResponse);

    if (index === 0 && !turn?.truncated) {
      const resolved = resolveTableFillToolTurn_ACU(turn);
      if (resolved.ok && !resolved.viaTool) {
        const text = resolved.text.trim();
        return text ? { ok: true, text } : { ok: false, rawResponse };
      }
    }
    if (!firstContent) firstContent = content;

    const parsed = calls.map(call => call.name === TABLE_SQL_TOOL_NAME_ACU
      ? parseTableFillToolArguments_ACU(call.arguments)
      : { error: `未知工具 ${call.name}，请使用 table_sql。` });
    if (!turn?.truncated && parsed.length === 1 && 'sql' in parsed[0] && !parsed[0].sql) {
      const finalSql = accepted.length ? `${accepted.join(';\n')};` : '';
      options.report(submittedTurns.join('\n'), finalSql);
      return { ok: true, text: formatTableFillToolResponse_ACU(firstContent, finalSql) };
    }

    const receipts: string[] = [];
    for (const item of parsed) {
      let status: 'accepted' | 'already_accepted' | 'rejected' | 'pending' = 'pending';
      let message = '请在下一次单独调用时确认完成。';
      if ('error' in item) {
        status = 'rejected';
        message = lastError = item.error;
      } else if (item.sql) {
        const result = await options.stage(item.sql, [...accepted]);
        options.signal.throwIfAborted();
        if ('error' in result) {
          status = 'rejected';
          message = lastError = result.error;
        } else {
          accepted.push(...result.accepted);
          status = result.accepted.length ? 'accepted' : 'already_accepted';
          message = result.note || (result.accepted.length ? `本批已暂存 ${result.accepted.length} 条操作。` : '本批操作已在此前接收。');
        }
      }
      receipts.push(JSON.stringify({ status, message, total_accepted: accepted.length, next: CONTINUE_GUIDE_ACU }));
    }

    const ids = calls.map(call => call.id);
    const useStructuredHistory = options.structuredHistory && calls.length > 0
      && ids.every(id => id && !seenCallIds.has(id)) && new Set(ids).size === ids.length
      && parsed.every(item => 'sql' in item);
    if (useStructuredHistory) {
      ids.forEach(id => seenCallIds.add(id));
      history.push({
        role: 'assistant',
        content,
        tool_calls: calls.map(call => ({
          id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments },
        })),
        ...(turn?.reasoningContent !== undefined ? { reasoning_content: turn.reasoningContent } : {}),
      });
      calls.forEach((call, callIndex) => history.push({
        role: 'tool', tool_call_id: call.id, content: receipts[callIndex],
      }));
    } else {
      if (rawResponse) history.push({ role: 'assistant', content: rawResponse });
      history.push({
        role: 'user',
        content: ['【填表工具回执】', ...receipts, ...(receipts.length ? [] : [
          `未收到完整的工具调用，已暂存 ${accepted.length} 条操作。`,
          CONTINUE_GUIDE_ACU,
        ])].join('\n'),
      });
    }
  }

  return {
    ok: false,
    exhausted: true,
    rawResponse: submittedTurns.join('\n'),
    error: `模型在 ${MAX_TOOL_TURNS_ACU} 轮内未确认填表完成，已暂存的 ${accepted.length} 条操作未保存。${lastError ? `最近一次拒绝：${lastError}` : ''}`,
  };
}
