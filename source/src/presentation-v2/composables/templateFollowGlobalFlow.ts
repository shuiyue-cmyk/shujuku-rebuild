/**
 * templateFollowGlobalFlow — Shared UI flow for clearing chat-level template
 * override so the active chat follows the global template preset.
 */
import { getUiBridge } from '../../ui-bridge/runtime-context';
import { ensureTemplateRecoveryReady_ACU } from './useTemplateRecoveryGuard';
import type { useDialogStore } from '../stores/dialog-store';
import type { useToastStore } from '../stores/toast-store';
import { applyTemplateWithDestructiveConfirm_ACU } from './template-destructive-confirm';

type DialogStore = ReturnType<typeof useDialogStore>;
type ToastStore = ReturnType<typeof useToastStore>;

interface FollowGlobalResult {
  saved: boolean;
  alreadyFollowing?: boolean;
  error?: string;
  postCommitWarning?: string;
  blockers?: string[];
  destructiveConfirmation?: string;
}

async function clearChatTemplateOverride(): Promise<FollowGlobalResult> {
  const bridge = getUiBridge();
  if (!bridge) {
    return { saved: true, alreadyFollowing: true };
  }
  const settings = bridge.runtime.services.settings;
  const activeCode = settings.getActiveIsolationCode();
  const sections = settings.getActiveProfile().sections;
  const chatId = bridge.runtime.services.host.getChatId() ?? '';
  const overrideKey = 'chatTemplateOverrides';
  const overrides = sections[overrideKey];

  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides) || !chatId) {
    return { saved: true, alreadyFollowing: true };
  }
  const map = overrides as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(map, chatId)) {
    return { saved: true, alreadyFollowing: true };
  }

  const writeResult = await settings.withWrite(draft => {
    const profile = draft.profiles[activeCode];
    if (!profile) return;
    const raw = profile.sections[overrideKey];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const next = { ...(raw as Record<string, unknown>) };
    delete next[chatId];
    profile.sections[overrideKey] = next;
  });

  if (!writeResult.ok) {
    return { saved: false, error: writeResult.error || '跟随全局模板失败。' };
  }
  return { saved: true, alreadyFollowing: false };
}

export async function runFollowGlobalTemplateFlow_ACU({
  dialogStore,
  toast,
  signal,
}: {
  dialogStore: DialogStore;
  toast: ToastStore;
  signal?: AbortSignal;
}): Promise<boolean> {
  const recoveryGuard = await ensureTemplateRecoveryReady_ACU('switch-template');
  if (!recoveryGuard.success) return false;

  let userCancelled = false;
  const result = await applyTemplateWithDestructiveConfirm_ACU(
    () => clearChatTemplateOverride(),
    {
      signal,
      confirm: async destructiveBlockers => {
        const confirmed = await dialogStore.confirm({
          title: '确认破坏性模板变更',
          message: `跟随全局模板会删除现有表或列：\n${destructiveBlockers.join('\n')}`,
          dangerMessage: '确认后将按原子提交执行。删除的数据只能通过聊天备份或 checkpoint 恢复。',
          confirmLabel: '确认删除并继续',
          cancelLabel: '取消',
          confirmVariant: 'danger',
        });
        userCancelled = !confirmed;
        return confirmed;
      },
    },
  );
  if (userCancelled) return false;

  if (!result || result.saved !== true) {
    toast.error((result && typeof result.error === 'string' && result.error) || '跟随全局模板失败。');
    return false;
  }
  if (result.alreadyFollowing) {
    toast.info('当前聊天已跟随全局模板，无需清除覆盖。');
    return true;
  }
  const warning = typeof result.postCommitWarning === 'string' ? result.postCommitWarning : '';
  if (warning) {
    toast.warning(warning, { muteable: false, durationMs: 6000 });
  } else {
    toast.success('已清除聊天模板覆盖，当前聊天跟随全局模板。', { muteable: false });
  }
  return true;
}

export async function promptFollowGlobalAfterSetDefault_ACU({
  dialogStore,
  toast,
  signal,
  newDefaultName,
}: {
  dialogStore: DialogStore;
  toast: ToastStore;
  signal?: AbortSignal;
  newDefaultName: string;
}): Promise<boolean> {
  const confirmed = await dialogStore.confirm({
    title: '清除当前聊天的模板覆盖？',
    message: `「${newDefaultName || '默认预设'}」已设为全局默认，但当前聊天正在使用聊天级模板覆盖，新的全局默认不会在本聊天生效。\n是否清除覆盖，让当前聊天跟随全局模板？`,
    confirmLabel: '清除覆盖并跟随全局',
    cancelLabel: '保留聊天覆盖',
  });
  if (!confirmed) return false;
  return runFollowGlobalTemplateFlow_ACU({ dialogStore, toast, signal });
}
