
export type AgentSessionEventKind_ACU =
  | 'run_started'
  | 'run_resumed'
  | 'user_message'
  | 'thought'
  | 'main_action'
  | 'protocol_retry'
  | 'tool_read'
  | 'delegation'
  | 'outline_op'
  | 'handoff'
  | 'finalize'
  | 'block'
  | 'run_failed'
  | 'run_completed';

export type AgentSessionEntryStatus_ACU = 'running' | 'done' | 'failed';

export interface AgentSessionEntry_ACU {
  id: number;
  at: number;
  kind: AgentSessionEventKind_ACU;
  title: string;
  detail: string;
  agentName: string;
  ok: boolean;
  status: AgentSessionEntryStatus_ACU;
}

export interface AgentSessionEventInput_ACU {
  kind: AgentSessionEventKind_ACU;
  title: string;
  detail?: string;
  agentName?: string;
  ok?: boolean;
  status?: AgentSessionEntryStatus_ACU;
}

export interface AgentSessionEntryPatch_ACU {
  title?: string;
  detail?: string;
  ok?: boolean;
  status?: AgentSessionEntryStatus_ACU;
}

export const SESSION_ENTRY_LIMIT_ACU = 300;

const SESSION_DETAIL_LIMIT_ACU = 2000;

let entries_ACU: AgentSessionEntry_ACU[] = [];
let nextId_ACU = 1;
let running_ACU = false;
const listeners_ACU = new Set<() => void>();

function notify_ACU(): void {
  for (const listener of listeners_ACU) {
    try { listener(); } catch {  }
  }
}

function truncateDetail_ACU(text: string): string {
  if (text.length <= SESSION_DETAIL_LIMIT_ACU) return text;
  return `${text.slice(0, SESSION_DETAIL_LIMIT_ACU)}\n（内容过长，已截断）`;
}

export function beginAgentSessionRun_ACU(label: string, detail = '', resume = false): void {
  running_ACU = true;
  logAgentSession_ACU({ kind: resume ? 'run_resumed' : 'run_started', title: label, detail });
}

export function logAgentSession_ACU(input: AgentSessionEventInput_ACU): number {
  const id = nextId_ACU++;
  const ok = input.ok !== false;
  entries_ACU.push({
    id,
    at: Date.now(),
    kind: input.kind,
    title: input.title,
    detail: truncateDetail_ACU(String(input.detail ?? '')),
    agentName: String(input.agentName ?? ''),
    ok,
    status: input.status ?? (ok ? 'done' : 'failed'),
  });
  if (entries_ACU.length > SESSION_ENTRY_LIMIT_ACU) entries_ACU = entries_ACU.slice(-SESSION_ENTRY_LIMIT_ACU);
  if (input.kind === 'run_completed' || input.kind === 'run_failed' || input.kind === 'block') running_ACU = false;
  notify_ACU();
  return id;
}

export function updateAgentSession_ACU(id: number, patch: AgentSessionEntryPatch_ACU): void {
  const entry = entries_ACU.find(item => item.id === id);
  if (!entry) return;
  if (patch.title !== undefined) entry.title = patch.title;
  if (patch.detail !== undefined) entry.detail = truncateDetail_ACU(String(patch.detail));
  if (patch.ok !== undefined) entry.ok = patch.ok;
  if (patch.status !== undefined) entry.status = patch.status;
  else if (patch.ok !== undefined) entry.status = patch.ok ? 'done' : 'failed';
  notify_ACU();
}

export function readAgentSessionLog_ACU(): AgentSessionEntry_ACU[] {
  return [...entries_ACU];
}

export function hasAgentSessionEntries_ACU(): boolean {
  return entries_ACU.length > 0;
}

export function hydrateAgentSessionLog_ACU(items: readonly AgentSessionEventInput_ACU[]): number {
  if (entries_ACU.length || !items.length) return 0;
  for (const item of items) {
    const ok = item.ok !== false;
    entries_ACU.push({
      id: nextId_ACU++,
      at: Date.now(),
      kind: item.kind,
      title: item.title,
      detail: truncateDetail_ACU(String(item.detail ?? '')),
      agentName: String(item.agentName ?? ''),
      ok,
      status: item.status ?? (ok ? 'done' : 'failed'),
    });
  }
  if (entries_ACU.length > SESSION_ENTRY_LIMIT_ACU) entries_ACU = entries_ACU.slice(-SESSION_ENTRY_LIMIT_ACU);
  notify_ACU();
  return items.length;
}

export function clearAgentSessionLog_ACU(options: { keepRunning?: boolean } = {}): void {
  entries_ACU = [];
  if (!options.keepRunning) running_ACU = false;
  notify_ACU();
}

export function isAgentSessionRunning_ACU(): boolean {
  return running_ACU;
}

export function subscribeAgentSessionLog_ACU(listener: () => void): () => void {
  listeners_ACU.add(listener);
  return () => { listeners_ACU.delete(listener); };
}

export function resetAgentSessionLogForTests_ACU(): void {
  entries_ACU = [];
  nextId_ACU = 1;
  running_ACU = false;
  listeners_ACU.clear();
}
