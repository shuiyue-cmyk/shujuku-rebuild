/**
 * Snapshot of the active chat/isolation scope captured before opening a
 * destructive confirmation dialog, verified again before executing the action.
 */
import { getUiBridge } from '../../ui-bridge/runtime-context';

export interface ChatActionScope_ACU {
  chatIdentity: string;
  isolationKey: string;
}

export const CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU = '确认期间当前聊天或隔离标识已切换，本次操作未执行；请在当前聊天重新操作。';

function readScope(): ChatActionScope_ACU {
  const bridge = getUiBridge();
  if (!bridge) {
    return { chatIdentity: '', isolationKey: '' };
  }
  return {
    chatIdentity: String(bridge.runtime.services.host.getChatId() ?? ''),
    isolationKey: String(bridge.runtime.services.settings.getActiveIsolationCode() ?? ''),
  };
}

export function captureChatActionScope_ACU(): ChatActionScope_ACU {
  return readScope();
}

export function isChatActionScopeCurrent_ACU(scope: ChatActionScope_ACU | null | undefined): boolean {
  if (!scope) return true;
  const current = readScope();
  return current.chatIdentity === scope.chatIdentity
    && current.isolationKey === scope.isolationKey;
}

/**
 * Scope key for per-chat presentation state persisted inside the active
 * profile's sections (manual-fill progress / refill sessions). Keying by
 * `chatId::isolationKey` keeps one chat's progress from being applied to
 * another chat after a switch.
 */
export function manualFillProgressScopeKey_ACU(chatId: string, isolationKey: string): string {
  return `${String(chatId ?? '')}::${String(isolationKey ?? '').trim()}`;
}

export const MANUAL_FILL_PROGRESS_SECTION_ACU = 'manualFillProgressByScope';

/**
 * Reads the per-sheet last-filled AI-floor counts recorded for this chat
 * scope. Returns `null` when this chat has no recorded progress at all
 * (callers may then fall back to the global frame watermark); an empty
 * record means progress tracking exists but this sheet was never filled.
 */
export function readManualFillProgress_ACU(
  sections: Readonly<Record<string, unknown>> | undefined,
  chatId: string,
  isolationKey: string,
): Record<string, number> | null {
  if (!sections) return null;
  const raw = sections[MANUAL_FILL_PROGRESS_SECTION_ACU];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = (raw as Record<string, unknown>)[manualFillProgressScopeKey_ACU(chatId, isolationKey)];
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const out: Record<string, number> = {};
  for (const [sheetKey, value] of Object.entries(record as Record<string, unknown>)) {
    const num = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
    if (Number.isFinite(num) && num >= 0) out[sheetKey] = Math.floor(num);
  }
  return out;
}
