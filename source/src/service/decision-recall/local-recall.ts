import { throwIfAborted_ACU } from '../../shared/abort-signal';
import type { DecisionRecallRow_ACU } from './decision-recall-scoring';

type Row = DecisionRecallRow_ACU;
type Hit = { row: Row; score: number; reasons: string[] };
type Term = { weight: number; reason: string; context?: boolean };
type Field = [string, number];

const stopWords = new Set('一个 一下 起来 什么 怎么 为什么 现在 这里 那里 他们 她们 我们 你们 自己 这个 那个 这些 那些 好像 还是 已经 只是 知道 看着 说道 说了 继续 时候 突然 然后 如果 可以 这样 那样 有些 你的 我的 他的 她的 没有 不是 有点 但是 于是 似乎 看了 一眼 了她 了他 的人 了吗 的是 的话 the and for was are you she her his that this with from'.split(' '));
const concepts = [
  ['约定', '誓言', '承诺', '许诺', '诺言'], ['失约', '违约', '背约', '食言'],
  ['背叛', '出卖', '叛变'], ['托付', '交托', '托管', '保管'], ['归还', '还给', '交还'],
  ['身世', '来历', '出身'], ['救命', '救下', '救了', '搭救'], ['告别', '分别', '道别'],
];

function normalize(text: unknown): string {
  return String(text ?? '').normalize('NFKC').toLowerCase().trim();
}

// 中文二、三字片段兼顾未登录人名和地名。拉丁词、编号整词匹配。
function tokens(text: string, visit: (word: string) => void): void {
  for (const part of text.match(/[a-z0-9_]+|[\u3400-\u9fff]+|[\u3040-\u30ff\uac00-\ud7af]+/g) ?? []) {
    if (/^[a-z0-9_]/.test(part)) {
      if (part.length > 1 && !stopWords.has(part)) visit(part);
      continue;
    }
    for (let i = 0; i < part.length - 1; i++) {
      const pair = part.slice(i, i + 2);
      if (!stopWords.has(pair)) visit(pair);
      if (i + 2 < part.length) visit(part.slice(i, i + 3));
    }
  }
}

export function readLocalRecallRows_ACU(content: unknown): { rows: Row[]; error: string } {
  const rows: Row[] = [];
  if (!Array.isArray(content) || !Array.isArray(content[0])) return { rows, error: '纪要表没有表头。' };
  const header = content[0].map(value => normalize(value).replace(/\s/g, ''));
  const column = (...names: string[]) => header.findIndex(value => names.includes(value));
  const code = column('编码索引', '索引编码', '纪要编码', 'index_code');
  const summary = column('概要', '概览', '概述', '摘要', 'summary');
  const chronicle = column('纪要', '纪要内容', '纪要正文', '事件纪要', '详细纪要', '正文', 'chronicle');
  const dialogue = column('关键对话', '重要对话', '关键台词', '关键对白', 'key_dialogue');
  const tags = column('召回标签', '召回锚点', 'recall_tags');
  const time = column('时间跨度', '时间', '阶段', '时段', 'time_span');
  const location = column('地点', '位置', '场景', '场所', 'location');
  if (code < 0) return { rows, error: '纪要表缺少编码索引列。' };
  if (Math.max(summary, chronicle, dialogue, tags) < 0) return { rows, error: '纪要表没有可检索的内容列。' };
  for (let i = 1; i < content.length; i++) {
    const row = content[i];
    if (!Array.isArray(row)) continue;
    const text = (col: number) => String(row[col] ?? '').trim();
    const indexCode = text(code);
    if (!indexCode || /[<>\r\n]/.test(indexCode) || !(text(summary) || text(chronicle) || text(dialogue) || text(tags))) continue;
    rows.push({
      rowKey: indexCode, rowOrder: i - 1, indexCode, location: text(location), timeSpan: text(time),
      summary: text(summary), chronicleText: text(chronicle), recallTags: text(tags), keyDialogue: text(dialogue),
    });
  }
  return { rows, error: '' };
}

export function collectLocalRecallEntities_ACU(data: Record<string, any> | null | undefined): string[][] {
  const groups: string[][] = [];
  for (const [key, sheet] of Object.entries(data ?? {})) {
    if (!key.startsWith('sheet_') || !Array.isArray(sheet?.content?.[0])) continue;
    const header = sheet.content[0].map(normalize) as string[];
    const name = header.findIndex(value => /^(姓名|名字|名称|人名|人物名|角色名|人物姓名|角色姓名|物品名|物品名称|地点名|地点名称|组织名|组织名称|name)$/.test(value));
    if (name < 0) continue;
    const aliases = header.flatMap((value, i) => /^(别名|别称|昵称|称呼|绰号|外号|alias|aliases)$/.test(value) ? [i] : []);
    for (const row of sheet.content.slice(1)) {
      if (!Array.isArray(row)) continue;
      const names = [normalize(row[name]), ...aliases.flatMap(i => normalize(row[i]).split(/[,、;|/\n]/))]
        .map(s => s.trim()).filter(s => s.length >= 2 && s.length <= 24 && !/^(未知|暂无|不详|无名|none|null|不明)$/.test(s));
      if (names.length) groups.push([...new Set(names)]);
    }
  }
  return groups;
}

function buildQuery(input: string, context: string[], entities: string[][]) {
  const terms = new Map<string, Term>();
  const add = (term: string, weight: number, reason: string, context = false) => {
    if (/^[的了着过吗呢吧啊]|[的了着吗呢吧啊]$/.test(term) || stopWords.has(term)) return;
    if ((terms.get(term)?.weight ?? 0) < weight) terms.set(term, { weight, reason, context });
  };
  const query = normalize(input).slice(-4096);
  const floors = context.map(text => normalize(text).slice(-1200));
  tokens(query, word => add(word, 1, word));
  floors.forEach((text, i) => tokens(text, word => add(word, 0.22 / (floors.length - i), '前文·' + word, true)));
  for (const group of concepts) {
    const match = group.find(word => query.includes(word));
    if (match) for (const word of group) add(word, 0.46, match + '关联' + word);
  }
  const names = new Map<string, Term>();
  for (const group of entities) {
    const direct = group.find(name => query.includes(name));
    const match = direct || group.find(name => floors.some(text => text.includes(name)));
    if (!match) continue;
    for (const name of group) {
      const weight = direct ? 2.4 : 0.5;
      if (weight <= (names.get(name)?.weight ?? 0)) continue;
      names.set(name, { weight, context: !direct, reason: (direct ? '' : '前文·') + (name === match ? name : match + '→' + name) });
    }
  }
  return { terms, names: [...names].sort((a, b) => b[1].weight - a[1].weight).slice(0, 48), query };
}

function fields(row: Row): Field[] {
  return [
    [normalize(row.summary), 2], [normalize(row.location), 1.8], [normalize(row.timeSpan), 1.2],
    [normalize(row.recallTags), 2.3], [normalize(row.keyDialogue), 1.4], [normalize(row.chronicleText), 1],
  ];
}

function signature(row: Row): Set<string> {
  const result = new Set<string>();
  tokens(normalize([row.summary, row.chronicleText].join(' ')).slice(0, 1200), word => result.add(word));
  return result;
}

function similar(left: Set<string>, right: Set<string>): boolean {
  if (!left.size || !right.size || Math.min(left.size, right.size) < 0.8 * Math.max(left.size, right.size)) return false;
  let overlap = 0;
  for (const word of left) if (right.has(word)) overlap++;
  return overlap >= 0.8 * (left.size + right.size - overlap);
}

export async function rankLocalMemories_ACU(
  rows: readonly Row[], input: string, context: string[], entities: string[][],
  options: { fixedCount: number; limit: number; signal?: AbortSignal },
) {
  throwIfAborted_ACU(options.signal);
  const { terms, names, query } = buildQuery(input, context, entities);
  const mentionedCodes = new Set(query.match(/[a-z0-9_-]+/g));
  const unique = new Map<string, Row>();
  for (const row of rows) {
    const code = normalize(row.indexCode);
    if (code && (unique.get(code)?.rowOrder ?? -1) < row.rowOrder) unique.set(code, row);
  }
  const ordered = [...unique.values()].sort((a, b) => a.rowOrder - b.rowOrder);
  const split = Math.max(0, ordered.length - options.fixedCount);
  const fixed = ordered.slice(split);
  const pool = ordered.slice(0, split);
  const frequency = new Map<string, number>();
  const docs: { row: Row; hits: Map<string, number>; size: number; exact: boolean }[] = [];
  let totalSize = 0;
  let lastYield = performance.now();
  const yieldToHost = async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
    throwIfAborted_ACU(options.signal);
    lastYield = performance.now();
  };
  for (const [name, term] of names) terms.set('@' + name, term);
  for (const row of pool) {
    if (performance.now() - lastYield >= 10) await yieldToHost();
    const hits = new Map<string, number>();
    let size = 0;
    const values = fields(row);
    for (const [value, weight] of values) {
      size += value.length;
      tokens(value, word => {
        if (terms.has(word)) hits.set(word, (hits.get(word) ?? 0) + weight);
      });
    }
    for (const [name] of names) {
      if (values.some(([value]) => value.includes(name))) hits.set('@' + name, 2);
    }
    for (const word of hits.keys()) frequency.set(word, (frequency.get(word) ?? 0) + 1);
    totalSize += size;
    const exact = mentionedCodes.has(normalize(row.indexCode));
    if (hits.size || exact) docs.push({ row, hits, size, exact });
  }

  const average = Math.max(1, totalSize / Math.max(1, pool.length));
  const scored: Hit[] = [];
  const rarity = new Map([...frequency].map(([word, count]) => [word, Math.log(1 + (pool.length + 1) / (count + 0.5))]));
  for (const { row, hits, size, exact } of docs) {
    if (performance.now() - lastYield >= 10) await yieldToHost();
    const evidence: [string, number][] = [];
    let score = 0;
    let contextScore = 0;
    for (const [word, count] of hits) {
      const term = terms.get(word)!;
      const contribution = term.weight * rarity.get(word)! * (2.5 * count) / (count + 1.5 * (0.4 + 0.6 * size / average));
      evidence.push([term.reason, contribution]);
      if (term.context) contextScore += contribution;
      else score += contribution;
    }
    // 限制前文中零散重合的影响，避免淹没本轮输入的明确线索。
    if (!exact && !score && hits.size < 2 && contextScore < 0.8) continue;
    score += 2 * contextScore / (2 + contextScore);
    const reasons: string[] = [];
    for (const [reason] of evidence.sort((a, b) => b[1] - a[1])) {
      if (reasons.some(item => item.includes(reason) || reason.includes(item))) continue;
      reasons.push(reason);
      if (reasons.length === 3) break;
    }
    if (exact) reasons.unshift('编码命中');
    const age = Math.max(0, pool[pool.length - 1].rowOrder - row.rowOrder);
    score = score * (1 + 0.08 / (1 + age / 25));
    scored.push({ row, score: exact ? 100 + Math.min(99, score) : Math.min(99, score), reasons });
  }
  scored.sort((a, b) => b.score - a.score || b.row.rowOrder - a.row.rowOrder);
  const selected = [...fixed];
  const signatures = fixed.map(signature);
  for (const hit of scored) {
    if (selected.length >= fixed.length + options.limit) break;
    if (performance.now() - lastYield >= 10) await yieldToHost();
    const words = signature(hit.row);
    if (hit.score < 100 && signatures.some(other => similar(words, other))) continue;
    signatures.push(words);
    selected.push(hit.row);
  }
  return { fixed, selected: selected.sort((a, b) => a.rowOrder - b.rowOrder), scored, candidateCount: pool.length };
}
