import { getUiBridge } from '../../ui-bridge/runtime-context';
import { useDialogStore } from '../stores/dialog-store';

export type TemplateRecoveryGuardAction_ACU = 'save-template' | 'switch-template';

export interface TemplateRecoveryGuardResult_ACU {
  success: boolean;
  dataWasReset: boolean;
}

/**
 * Warnings that genuinely block template writes in the v3 runtime: replay
 * cannot determine the catalog, so committing a template snapshot on top of
 * an indeterminate history could silently discard data (UI-10, restoring
 * the `d681465c` fail-closed guard). Every corrupt-frame / replay-failure /
 * history-indeterminate / convergence warning blocks — not only the two
 * historical codes. Successful-recovery notes ("Recovered udb_v3 replay …
 * from checkpoint backup", "Promoted recovered … checkpoint") carry no
 * failure markers and stay non-blocking.
 */
const BLOCKING_WARNING_PATTERN = /corrupt|failed to (?:decode|apply|promote)|replay_requires_checkpoint_convergence|history_indeterminate|indeterminate|convergence|replay[^\n]{0,40}(?:failed|failure|error)|orphan[^\n]{0,80}without|no surviving/i;

export function findBlockingTemplateRecoveryWarning_ACU(warnings: readonly string[]): string | undefined {
  return warnings.find(warning => BLOCKING_WARNING_PATTERN.test(warning));
}

function buildTemplateRecoveryConfirmMessage_ACU(action: TemplateRecoveryGuardAction_ACU, error?: string): string {
  const actionText = action === 'save-template' ? '保存这次聊天模板修改' : '切换并保存当前聊天模板';
  const detail = error ? `\n\n底层恢复错误：${error}` : '';
  return `无法确认当前聊天历史可以安全恢复；已保留当前标识本地数据，${actionText}已取消。请先在「数据管理」中导出 Checkpoint 备份，然后恢复该 Checkpoint（或清空当前聊天本地数据后重新填表），再重试。${detail}`;
}

/**
 * 保存或切换模板前检查当前聊天历史能否安全恢复。
 * 在 udb_v3 运行时下通过 `services.table.getSessionState()` 核验会话状态。
 */
export async function ensureTemplateRecoveryReady_ACU(
  action: TemplateRecoveryGuardAction_ACU,
): Promise<TemplateRecoveryGuardResult_ACU> {
  const bridge = getUiBridge();
  if (!bridge) {
    return { success: true, dataWasReset: false };
  }

  const session = bridge.runtime.services.table.getSessionState();
  const blockingWarning = findBlockingTemplateRecoveryWarning_ACU(session.warnings ?? []);
  if (!blockingWarning) {
    return { success: true, dataWasReset: false };
  }

  const dialogStore = useDialogStore();
  const requiresConvergence = /replay_requires_checkpoint_convergence/i.test(blockingWarning);
  await dialogStore.confirm({
    title: requiresConvergence ? '当前历史需要恢复收敛' : '当前聊天历史恢复失败',
    message: buildTemplateRecoveryConfirmMessage_ACU(action, blockingWarning),
    dangerMessage: requiresConvergence
      ? '当前标识本地数据未被删除；完成收敛前不会保存或切换模板。'
      : '当前标识本地数据未被删除；请先备份或导出后再处理。',
    confirmLabel: '知道了',
    cancelLabel: '关闭',
    confirmVariant: 'primary',
  });
  return { success: false, dataWasReset: false };
}
