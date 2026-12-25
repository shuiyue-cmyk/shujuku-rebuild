/**
 * templateFollowGlobalFlow — Shared UI flow for clearing chat-level template
 * override so the active chat follows the global template preset.
 *
 * Order matters (legacy parity): the global template is first APPLIED to the
 * current chat catalog (behind the destructive confirmation when it would
 * drop tables/columns), and only after that succeeds is the chat override
 * removed. Clearing the setting alone would leave the badge claiming
 * "following global" while the table structure still uses the old override.
 */
import type { TableCatalog } from '../../core/table-model';
import type { ApplyTemplateCatalogOptions, ApplyTemplateCatalogResult } from '../../domain/table/table-domain';
import { getUiBridge } from '../../ui-bridge/runtime-context';
import { ensureTemplateRecoveryReady_ACU } from './useTemplateRecoveryGuard';
import type { useDialogStore } from '../stores/dialog-store';
import type { useToastStore } from '../stores/toast-store';
import {
  applyTemplateWithDestructiveConfirm_ACU,
  catalogsSchemaEqual_ACU,
  computeDestructiveTemplateBlockers_ACU,
} from './template-destructive-confirm';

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

interface TemplateApplicableTableDomain {
  isSqlReadReady(): boolean;
  getCatalog(): TableCatalog | null;
  applyTemplateCatalog(
    templateCatalog: TableCatalog,
    options?: ApplyTemplateCatalogOptions,
  ): Promise<ApplyTemplateCatalogResult>;
}

function hasApplyTemplateCatalog(table: unknown): table is TemplateApplicableTableDomain {
  return (
    table !== null
    && typeof table === 'object'
    && 'applyTemplateCatalog' in table
    && typeof (table as Record<string, unknown>)['applyTemplateCatalog'] === 'function'
    && 'isSqlReadReady' in table
    && typeof (table as Record<string, unknown>)['isSqlReadReady'] === 'function'
  );
}

function parseTemplateCatalogJson(rawJson: string): TableCatalog | null {
  if (!rawJson || !rawJson.trim()) return null;
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (!Object.keys(record).some(key => key.startsWith('sheet_'))) return null;
    if (!record['mate'] || typeof record['mate'] !== 'object') {
      return {
        mate: {
          type: 'chatSheets',
          version: 1,
          updateConfigUiSentinel: -1,
          globalInjectionConfig: {
            readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
            wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
          },
        },
        ...record,
      } as TableCatalog;
    }
    return record as TableCatalog;
  } catch {
    return null;
  }
}

function readCurrentChatOverride(): { overridden: boolean } {
  const bridge = getUiBridge();
  if (!bridge) return { overridden: false };
  const chatId = bridge.runtime.services.host.getChatId() ?? '';
  if (!chatId) return { overridden: false };
  const raw = bridge.runtime.services.settings.getActiveProfile().sections.chatTemplateOverrides;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { overridden: false };
  return { overridden: Object.prototype.hasOwnProperty.call(raw as Record<string, unknown>, chatId) };
}

async function applyGlobalTemplateAndClearOverride(): Promise<FollowGlobalResult> {
  const bridge = getUiBridge();
  if (!bridge) {
    return { saved: true, alreadyFollowing: true };
  }
  const settings = bridge.runtime.services.settings;
  const activeCode = settings.getActiveIsolationCode();
  const chatId = bridge.runtime.services.host.getChatId() ?? '';
  const overrideKey = 'chatTemplateOverrides';

  if (!chatId || !readCurrentChatOverride().overridden) {
    return { saved: true, alreadyFollowing: true };
  }

  const globalCatalog = parseTemplateCatalogJson(settings.getActiveTemplateJson());
  if (!globalCatalog) {
    return { saved: false, error: '无法解析全局模板，跟随全局已取消。' };
  }

  const tableDomain = bridge.runtime.services.table;
  const currentCatalog = tableDomain.getCatalog();
  const schemaAlreadyGlobal = catalogsSchemaEqual_ACU(currentCatalog, globalCatalog);

  let postCommitWarning: string | undefined;
  if (!schemaAlreadyGlobal) {
    if (
      !hasApplyTemplateCatalog(tableDomain)
      || !tableDomain.isSqlReadReady()
      || bridge.runtime.services.host.getChatLength() === 0
    ) {
      return {
        saved: false,
        error: '当前聊天模板与全局模板结构不同，且表格服务暂不可用，无法应用全局模板；聊天模板覆盖已保留。',
      };
    }
    try {
      const applied = await tableDomain.applyTemplateCatalog(globalCatalog, { preserveExistingRows: true });
      if (!applied.ok) {
        return { saved: false, error: '应用全局模板到当前聊天失败，聊天模板覆盖已保留。' };
      }
    } catch (error) {
      return {
        saved: false,
        error: error instanceof Error ? error.message : '应用全局模板到当前聊天失败，聊天模板覆盖已保留。',
      };
    }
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
    return {
      saved: false,
      error: writeResult.error || '跟随全局模板失败。',
      ...(postCommitWarning ? { postCommitWarning } : {}),
    };
  }
  return {
    saved: true,
    alreadyFollowing: false,
    ...(postCommitWarning ? { postCommitWarning } : {}),
  };
}

async function followGlobalWithDestructiveConfirm(
  destructiveChangeConfirmed: boolean,
): Promise<FollowGlobalResult> {
  if (!readCurrentChatOverride().overridden) {
    return { saved: true, alreadyFollowing: true };
  }
  if (!destructiveChangeConfirmed) {
    const bridge = getUiBridge();
    if (bridge) {
      const globalCatalog = parseTemplateCatalogJson(
        bridge.runtime.services.settings.getActiveTemplateJson(),
      );
      const blockers = computeDestructiveTemplateBlockers_ACU(
        bridge.runtime.services.table.getCatalog(),
        globalCatalog,
      );
      if (blockers.length > 0) {
        return {
          saved: false,
          blockers,
          destructiveConfirmation: `follow-global:${blockers.length}`,
        };
      }
    }
  }
  return applyGlobalTemplateAndClearOverride();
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
    destructiveChangeConfirmed => followGlobalWithDestructiveConfirm(destructiveChangeConfirmed),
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
    // A cancelled destructive confirmation surfaces as {saved:false, blockers}
    // without an error — that is a user cancellation, not a failure.
    if (result && Array.isArray(result.blockers) && result.blockers.length > 0 && !result.error) {
      return false;
    }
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
