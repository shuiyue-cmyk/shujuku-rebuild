import { CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU, captureChatActionScope_ACU, isChatActionScopeCurrent_ACU } from './chat-action-scope';
import { DESTRUCTIVE_TEMPLATE_CHANGED_MESSAGE_ACU, isDestructiveTemplateBlocker_ACU } from '../../shared/template-destructive-change';

export function isStaleRevisionConflict_ACU(result: unknown): boolean {
  return !!result
    && typeof result === 'object'
    && (result as { saved?: unknown }).saved === false
    && /^V2 stale_revision_conflict(?:\b|:)/.test(String((result as { error?: unknown }).error || ''));
}

export function extractDestructiveTemplateBlockers_ACU(result: any): string[] | null {
  if (!result || result.saved !== false || !Array.isArray(result.blockers)) return null;
  const blockers = result.blockers.filter(isDestructiveTemplateBlocker_ACU);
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
    if (!isChatActionScopeCurrent_ACU(scope)) return { saved: false, error: CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU, blockers: [] };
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
  const destructiveConfirmation = firstResult.destructiveConfirmation;
  if (typeof destructiveConfirmation !== 'string' || !destructiveConfirmation) {
    return { saved: false, error: DESTRUCTIVE_TEMPLATE_CHANGED_MESSAGE_ACU, blockers: [] };
  }
  return applyWithSingleStaleRetry(() => apply(true, destructiveConfirmation));
}
