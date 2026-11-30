
export interface AgentPromptMessage_ACU {
  role: string;
  content: string;
}

export interface AgentPromptDriftReport_ACU {
  baseline: boolean;
  messageCount: number;
  systemRoleCount: number;
  identical?: boolean;
  sharedMessages?: number;
  sharedChars?: number;
  divergedMessageIndex?: number;
  divergedCharOffset?: number;
  previousRole?: string;
  currentRole?: string;
  previousExcerpt?: string;
  currentExcerpt?: string;
  appendedMessages?: number;
}

const DRIFT_EXCERPT_RADIUS_ACU = 60;

function excerptAround_ACU(content: string, offset: number): string {
  const start = Math.max(0, offset - DRIFT_EXCERPT_RADIUS_ACU);
  const end = Math.min(content.length, offset + DRIFT_EXCERPT_RADIUS_ACU);
  const head = start > 0 ? '…' : '';
  const tail = end < content.length ? '…' : '';
  return `${head}${content.slice(start, end)}${tail}`;
}

export function compareAgentPromptMessages_ACU(
  previous: ReadonlyArray<AgentPromptMessage_ACU> | null,
  current: ReadonlyArray<AgentPromptMessage_ACU>,
): AgentPromptDriftReport_ACU {
  const systemRoleCount = current.filter(message => message.role === 'system').length;
  if (!previous) {
    return { baseline: true, messageCount: current.length, systemRoleCount };
  }

  let sharedMessages = 0;
  let sharedChars = 0;
  const sharedLimit = Math.min(previous.length, current.length);
  while (
    sharedMessages < sharedLimit
    && previous[sharedMessages].role === current[sharedMessages].role
    && previous[sharedMessages].content === current[sharedMessages].content
  ) {
    sharedChars += current[sharedMessages].content.length;
    sharedMessages += 1;
  }

  const base: AgentPromptDriftReport_ACU = {
    baseline: false,
    messageCount: current.length,
    systemRoleCount,
    sharedMessages,
    sharedChars,
  };

  if (sharedMessages === previous.length && sharedMessages === current.length) {
    return { ...base, identical: true };
  }
  if (sharedMessages === previous.length) {
    return { ...base, appendedMessages: current.length - sharedMessages };
  }
  if (sharedMessages === current.length) {
    return { ...base, divergedMessageIndex: sharedMessages, previousRole: previous[sharedMessages].role };
  }

  const previousMessage = previous[sharedMessages];
  const currentMessage = current[sharedMessages];
  const report: AgentPromptDriftReport_ACU = {
    ...base,
    divergedMessageIndex: sharedMessages,
    previousRole: previousMessage.role,
    currentRole: currentMessage.role,
  };
  if (previousMessage.role !== currentMessage.role) {
    report.previousExcerpt = excerptAround_ACU(previousMessage.content, 0);
    report.currentExcerpt = excerptAround_ACU(currentMessage.content, 0);
    return report;
  }

  let offset = 0;
  const charLimit = Math.min(previousMessage.content.length, currentMessage.content.length);
  while (offset < charLimit && previousMessage.content[offset] === currentMessage.content[offset]) {
    offset += 1;
  }
  report.divergedCharOffset = offset;
  report.sharedChars = (report.sharedChars ?? 0) + offset;
  report.previousExcerpt = excerptAround_ACU(previousMessage.content, offset);
  report.currentExcerpt = excerptAround_ACU(currentMessage.content, offset);
  return report;
}

export function formatAgentPromptDriftReport_ACU(report: AgentPromptDriftReport_ACU): string {
  const head = `消息 ${report.messageCount} 条，system ${report.systemRoleCount} 条`;
  if (report.baseline) return `基线建立：${head}`;
  if (report.identical) return `与上次完全一致（重试）：${head}`;
  if (report.appendedMessages !== undefined) {
    return `前缀完整保留：${head}；共享 ${report.sharedMessages} 条 / ${report.sharedChars} 字符，尾部新增 ${report.appendedMessages} 条`;
  }
  const location = `首个分歧在第 ${report.divergedMessageIndex} 条`
    + (report.divergedCharOffset !== undefined ? `第 ${report.divergedCharOffset} 字符` : `（role: ${report.previousRole ?? '无'} → ${report.currentRole ?? '无'}）`);
  const excerpts = report.previousExcerpt !== undefined || report.currentExcerpt !== undefined
    ? `；上次「${report.previousExcerpt ?? ''}」本次「${report.currentExcerpt ?? ''}」`
    : '';
  return `前缀分歧：${head}；共享 ${report.sharedMessages} 条 / ${report.sharedChars} 字符；${location}${excerpts}`;
}

const lastPromptByScope_ACU = new Map<string, AgentPromptMessage_ACU[]>();

export function trackAgentPromptDrift_ACU(scope: string, messages: ReadonlyArray<AgentPromptMessage_ACU>): string {
  const previous = lastPromptByScope_ACU.get(scope) ?? null;
  const report = compareAgentPromptMessages_ACU(previous, messages);
  lastPromptByScope_ACU.set(scope, messages.map(message => ({ role: message.role, content: message.content })));
  return formatAgentPromptDriftReport_ACU(report);
}

export function resetAgentPromptDrift_ACU(scope?: string): void {
  if (scope === undefined) {
    lastPromptByScope_ACU.clear();
    return;
  }
  lastPromptByScope_ACU.delete(scope);
}
