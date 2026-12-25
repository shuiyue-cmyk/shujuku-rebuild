/**
 * 模板提交被要求确认删除表或列时，等待用户确认。
 * 重提前核对聊天身份，并带上删除确认标志。
 */
import {
  CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU,
  captureChatActionScope_ACU,
  isChatActionScopeCurrent_ACU,
} from './chat-action-scope';

export const DESTRUCTIVE_TEMPLATE_CHANGED_MESSAGE_ACU = '模板变更内容在确认期间发生变化，请重新确认后提交。';

export function isDestructiveTemplateBlocker_ACU(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return /删除|drop|remove|destructive|DESTRUCTIVE/i.test(trimmed);
}

export function isStaleRevisionConflict_ACU(result: unknown): boolean {
  return !!result
    && typeof result === 'object'
    && (result as { saved?: unknown }).saved === false
    && /^V2 stale_revision_conflict(?:\b|:)/.test(String((result as { error?: unknown }).error || ''));
}

/** 被破坏性确认拦下时返回待删表/列的 blockers；否则 null。 */
export function extractDestructiveTemplateBlockers_ACU(result: unknown): string[] | null {
  if (!result || typeof result !== 'object') return null;
  const record = result as { saved?: unknown; blockers?: unknown };
  if (record.saved !== false || !Array.isArray(record.blockers)) return null;
  const blockers = record.blockers.filter(isDestructiveTemplateBlocker_ACU);
  return blockers.length > 0 ? blockers : null;
}

export async function applyTemplateWithDestructiveConfirm_ACU(
  apply: (destructiveChangeConfirmed: boolean, destructiveConfirmation?: string) => Promise<any>,
  options: {
    confirm: (destructiveBlockers: string[]) => Promise<boolean>;
    signal?: AbortSignal | null;
  },
): Promise<any> {
  const scope = captureChatActionScope_ACU();
  const applyWithSingleStaleRetry = async (request: () => Promise<any>): Promise<any> => {
    const firstAttempt = await request();
    if (!isStaleRevisionConflict_ACU(firstAttempt)) return firstAttempt;
    if (options.signal?.aborted) return firstAttempt;
    if (!isChatActionScopeCurrent_ACU(scope)) {
      return { saved: false, error: CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU, blockers: [] };
    }
    return request();
  };

  const firstResult = await applyWithSingleStaleRetry(() => apply(false));
  const confirmedBlockers = extractDestructiveTemplateBlockers_ACU(firstResult);
  if (!confirmedBlockers) return firstResult;
  if (!(await options.confirm(confirmedBlockers))) return firstResult;
  if (!isChatActionScopeCurrent_ACU(scope)) {
    return { saved: false, error: CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU, blockers: [] };
  }
  if (options.signal?.aborted) return { saved: false, error: '模板提交已取消。', blockers: [] };
  const destructiveConfirmation = (firstResult as { destructiveConfirmation?: unknown }).destructiveConfirmation;
  if (typeof destructiveConfirmation !== 'string' || !destructiveConfirmation) {
    return { saved: false, error: DESTRUCTIVE_TEMPLATE_CHANGED_MESSAGE_ACU, blockers: [] };
  }
  return applyWithSingleStaleRetry(() => apply(true, destructiveConfirmation));
}
