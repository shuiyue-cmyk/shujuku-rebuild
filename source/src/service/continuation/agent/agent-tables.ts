
import { currentJsonTableData_ACU } from '../../runtime/state-manager';

export const AGENT_TABLE_ALIASES_ACU = {
  global: ['全局数据表', '全局表', '总体大纲'],
  characters: ['角色表', '重要人物表', '人物表'],
  chronicles: ['纪要表', '总结表'],
} as const;

export type AgentGuaranteedTable_ACU = keyof typeof AGENT_TABLE_ALIASES_ACU;

const TABLE_LABELS_ACU: Record<AgentGuaranteedTable_ACU, string> = {
  global: '全局数据表',
  characters: '角色表',
  chronicles: '纪要表',
};

interface AgentSheetView_ACU {
  name: string;
  header: string[];
  rows: string[][];
}

function readTableData_ACU(tableData?: unknown): Record<string, any> {
  const source = tableData ?? currentJsonTableData_ACU;
  return source && typeof source === 'object' && !Array.isArray(source) ? source as Record<string, any> : {};
}

function toSheetView_ACU(sheet: any): AgentSheetView_ACU | null {
  if (!sheet || typeof sheet !== 'object') return null;
  const name = String(sheet.name ?? '').trim();
  const content = Array.isArray(sheet.content) ? sheet.content : [];
  if (!name || !Array.isArray(content[0])) return null;
  const header = content[0].map((cell: unknown) => String(cell ?? '').trim());
  const rows = content.slice(1)
    .filter((row: unknown) => Array.isArray(row))
    .map((row: any[]) => row.map(cell => String(cell ?? '').trim()));
  return { name, header, rows };
}

function listSheetViews_ACU(tableData?: unknown): AgentSheetView_ACU[] {
  return Object.entries(readTableData_ACU(tableData))
    .filter(([key]) => key !== 'mate')
    .flatMap(([, sheet]) => { const view = toSheetView_ACU(sheet); return view ? [view] : []; });
}

export function findAgentSheetsByAliases_ACU(aliases: readonly string[], tableData?: unknown): AgentSheetView_ACU[] {
  return listSheetViews_ACU(tableData).filter(view => aliases.includes(view.name));
}

export interface AgentTableRowRange_ACU {
  start: number;
  end: number;
}

export function renderAgentSheet_ACU(view: AgentSheetView_ACU, range?: AgentTableRowRange_ACU): string {
  const lines = [`表名：${view.name}（共 ${view.rows.length} 行）`, `列：${view.header.join(' | ')}`];
  if (!view.rows.length) {
    lines.push('（该表暂无数据行）');
    return lines.join('\n');
  }
  if (!range) {
    view.rows.forEach((row, index) => lines.push(`${index + 1}. ${row.join(' | ')}`));
    return lines.join('\n');
  }
  const start = Math.max(1, range.start);
  const end = Math.min(view.rows.length, range.end);
  if (start > end) {
    lines.push(`请求的行区间 ${range.start}-${range.end} 超出范围：该表只有 1-${view.rows.length} 行。请修正区间后重读。`);
    return lines.join('\n');
  }
  lines.push(`（只列第 ${start}-${end} 行）`);
  for (let index = start; index <= end; index += 1) lines.push(`${index}. ${view.rows[index - 1].join(' | ')}`);
  return lines.join('\n');
}

export function renderAgentTableByAliases_ACU(table: AgentGuaranteedTable_ACU, tableData?: unknown): string {
  const matched = findAgentSheetsByAliases_ACU(AGENT_TABLE_ALIASES_ACU[table], tableData);
  if (!matched.length) {
    return `当前聊天不存在${TABLE_LABELS_ACU[table]}（已按候选表名 ${AGENT_TABLE_ALIASES_ACU[table].join('、')} 查找）。请勿据此推断内容，需要该类信息时改用表格目录里实际存在的表。`;
  }
  if (matched.length === 1) return renderAgentSheet_ACU(matched[0]);
  const header = `命中 ${matched.length} 张同名或同类表，全部列出，请自行判断使用哪一张：`;
  return [header, ...matched.map(view => renderAgentSheet_ACU(view))].join('\n\n');
}

export function renderAgentTableByName_ACU(name: string, tableData?: unknown, range?: AgentTableRowRange_ACU): string {
  const target = String(name ?? '').trim();
  if (!target) return '读集里的表名为空，无法读取。';
  const matched = listSheetViews_ACU(tableData).filter(view => view.name === target);
  if (!matched.length) return `当前聊天不存在名为「${target}」的表。可用表名见表格目录。`;
  if (matched.length === 1) return renderAgentSheet_ACU(matched[0], range);
  return [`命中 ${matched.length} 张名为「${target}」的表，全部列出：`, ...matched.map(view => renderAgentSheet_ACU(view, range))].join('\n\n');
}

export function renderAgentTableCatalog_ACU(tableData?: unknown): string {
  const views = listSheetViews_ACU(tableData);
  if (!views.length) return '当前聊天没有任何可读表格。';
  const lines = views.map(view => `- ${view.name}（${view.rows.length} 行）列：${view.header.join(' | ')}｜整表读取：$TABLE:${view.name}｜行区间读取：$TABLE:${view.name}:起始行-结束行`);
  return ['以下是当前聊天实际存在的全部表格；只有这里列出的表才能读取：', ...lines].join('\n');
}
