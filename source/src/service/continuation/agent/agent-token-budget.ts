
import { countTextTokens_ACU } from '../../ai/token-counter';
import {
  AGENT_HISTORY_EMERGENCY_FACTOR_ACU,
  type AgentConversationCompactionMark_ACU,
  type AgentConversationMessage_ACU,
  type AgentConversationSnapshot_ACU,
} from './agent-model';

const HANDOFF_QUOTE_LIMIT_ACU = 160;

export interface AgentConversationCompaction_ACU {
  snapshot: AgentConversationSnapshot_ACU;
  mark: AgentConversationCompactionMark_ACU | null;
  changed: boolean;
  droppedMessages: number;
  droppedTurns: number;
  totalTokens: number;
  withinBudget: boolean;
}

export async function countAgentTokens_ACU(text: string): Promise<number> {
  return countTextTokens_ACU(text);
}

export type TokenCounter_ACU = (text: string) => Promise<number>;

export function createAgentTokenCounter_ACU(count: TokenCounter_ACU = countAgentTokens_ACU): TokenCounter_ACU {
  const cache = new Map<string, number>();
  return async (text: string) => {
    const key = String(text ?? '');
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const counted = await count(key);
    cache.set(key, counted);
    return counted;
  };
}

async function measureMessages_ACU(messages: readonly AgentConversationMessage_ACU[], count: TokenCounter_ACU): Promise<number[]> {
  return Promise.all(messages.map(message => count(message.text)));
}

export async function measureAgentConversationTokens_ACU(
  snapshot: AgentConversationSnapshot_ACU,
  count: TokenCounter_ACU = countAgentTokens_ACU,
): Promise<number> {
  const sizes = await measureMessages_ACU(snapshot.messages, count);
  return sizes.reduce((sum, size) => sum + size, 0);
}

export async function measureAgentPromptTokens_ACU(
  messages: ReadonlyArray<{ role: string; content: string }>,
  count: TokenCounter_ACU = countAgentTokens_ACU,
): Promise<number> {
  const sizes = await Promise.all(messages.map(message => count(message.content)));
  return sizes.reduce((sum, size) => sum + size, 0);
}

export interface AgentCompactionTiming_ACU {
  action: 'compact' | 'defer' | 'skip';
  totalTokens: number;
  emergency: boolean;
}

export async function resolveAgentCompactionTiming_ACU(
  snapshot: AgentConversationSnapshot_ACU,
  budgetTokens: number,
  continuingSameTurn: boolean,
  count: TokenCounter_ACU = countAgentTokens_ACU,
  overheadTokens = 0,
): Promise<AgentCompactionTiming_ACU> {
  if (!Number.isFinite(budgetTokens) || budgetTokens <= 0) return { action: 'skip', totalTokens: 0, emergency: false };
  if (!snapshot.messages.length) return { action: 'skip', totalTokens: overheadTokens, emergency: false };
  const totalTokens = overheadTokens + await measureAgentConversationTokens_ACU(snapshot, count);
  if (totalTokens <= budgetTokens) return { action: 'skip', totalTokens, emergency: false };
  if (!continuingSameTurn) return { action: 'compact', totalTokens, emergency: false };
  const emergency = totalTokens > budgetTokens * AGENT_HISTORY_EMERGENCY_FACTOR_ACU;
  return { action: emergency ? 'compact' : 'defer', totalTokens, emergency };
}

function groupByTurn_ACU(messages: readonly AgentConversationMessage_ACU[]): AgentConversationMessage_ACU[][] {
  const groups: AgentConversationMessage_ACU[][] = [];
  for (const message of messages) {
    const tail = groups[groups.length - 1];
    if (tail && tail[0].turnKey === message.turnKey) tail.push(message);
    else groups.push([message]);
  }
  return groups;
}

function quote_ACU(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= HANDOFF_QUOTE_LIMIT_ACU ? flat : `${flat.slice(0, HANDOFF_QUOTE_LIMIT_ACU)}…`;
}

export function buildAgentHandoffReport_ACU(messages: readonly AgentConversationMessage_ACU[]): string {
  if (!messages.length) return '';
  const inherited = messages.filter(message => message.kind === 'handoff').map(message => message.text.trim()).filter(Boolean);
  const sections: string[] = [];
  for (const group of groupByTurn_ACU(messages.filter(message => message.kind !== 'handoff'))) {
    const lines: string[] = [];
    const instructions = group.filter(message => message.kind === 'user').map(message => quote_ACU(message.text));
    const announcements = group.filter(message => message.kind === 'turn').map(message => quote_ACU(message.digest || message.text));
    const actions = group.filter(message => message.kind === 'agent').map(message => message.digest || '（未标注动作）');
    const results = group.filter(message => message.kind === 'tool').map(message => message.digest).filter(Boolean);
    const snapshots = group.filter(message => message.kind === 'runtime').map(message => message.digest).filter(Boolean);
    if (announcements.length) lines.push(`  轮次：${announcements.join('；')}`);
    if (instructions.length) lines.push(`  用户要求：${instructions.join('；')}`);
    if (actions.length) lines.push(`  我的动作：${actions.join(' → ')}`);
    if (results.length) lines.push(`  运行时结果：${results.join('；')}`);
    if (snapshots.length) lines.push(`  运行时快照：${snapshots.join('；')}`);
    if (!lines.length) continue;
    sections.push(`- ${group[0].turnKey || '未编号轮次'}\n${lines.join('\n')}`);
  }
  if (!sections.length && !inherited.length) return '';
  const head = '以下是更早会话的浓缩记录（原始消息已因 token 预算被移出上下文）。这些是已经发生的过程，不要重复执行：';
  const readKeys = [...new Set(messages.filter(message => message.kind === 'tool' && message.readKey).map(message => message.readKey!))];
  const readsLine = readKeys.length ? `\n曾调阅过的资料地址（内容已移出上下文，需要时用 read 重新调阅）：${readKeys.join('、')}` : '';
  return [...inherited, `${head}\n${sections.join('\n')}${readsLine}`].join('\n\n');
}
