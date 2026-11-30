
import { getChatArray_ACU } from '../../../data/gateways/chat-gateway';
import type { AgentConversationMessage_ACU, AgentModuleSnapshot_ACU } from './agent-model';
import { readAgentModuleSnapshot_ACU, writeAgentModuleSnapshot_ACU } from './agent-module-store';

export const AGENT_RESUME_KEYWORD_ACU = /^(继续|开始|恢复(?:任务)?|resume|continue)$/i;

export function isMechanicalResumeUserText_ACU(text: string): boolean {
  const trimmed = text.trim();
  return !trimmed || AGENT_RESUME_KEYWORD_ACU.test(trimmed);
}

export function collectSubstantialUserTexts_ACU(
  messages: readonly AgentConversationMessage_ACU[],
  fromIdExclusive: number,
  toIdInclusive: number,
): string[] {
  const texts: string[] = [];
  for (const message of messages) {
    if (message.kind !== 'user') continue;
    if (message.id <= fromIdExclusive || message.id > toIdInclusive) continue;
    const trimmed = message.text.trim();
    if (!trimmed || AGENT_RESUME_KEYWORD_ACU.test(trimmed)) continue;
    texts.push(trimmed);
  }
  return texts;
}

export function normalizeUserRequirementLines_ACU(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') return null;
    const text = item.trim();
    if (!text) return null;
    if (seen.has(text)) continue;
    seen.add(text);
    lines.push(text);
  }
  return lines;
}

export function renderAgentUserRequirements_ACU(snapshot: AgentModuleSnapshot_ACU, originInstruction: string): string {
  const fallback = originInstruction.trim();
  const lines = snapshot.userRequirements.length ? snapshot.userRequirements : (fallback ? [fallback] : []);
  if (!lines.length) return '（用户尚未提出任务要求）';
  return lines.map(line => `- ${line}`).join('\n');
}

export function applyAgentUserRequirementsReplace_ACU(
  snapshot: AgentModuleSnapshot_ACU,
  requirements: readonly string[],
): AgentModuleSnapshot_ACU {
  return {
    ...snapshot,
    userRequirements: [...requirements],
    revisions: { ...snapshot.revisions, userRequirements: snapshot.revisions.userRequirements + 1 },
  };
}

export async function seedAgentUserRequirementsIfEmpty_ACU(originInstruction: string, chat?: any[]): Promise<void> {
  const text = originInstruction.trim();
  if (!text) return;
  const messages = Array.isArray(chat) ? chat : getChatArray_ACU();
  if (!Array.isArray(messages) || messages.length === 0) return;
  const snapshot = readAgentModuleSnapshot_ACU(messages);
  if (snapshot.userRequirements.length) return;
  await writeAgentModuleSnapshot_ACU(messages, messages.length - 1, applyAgentUserRequirementsReplace_ACU(snapshot, [text]));
}
