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
import type { PlacementConfig, TableCatalog } from '../../core/table-model';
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

/** Legacy `d681465c` global injection defaults (mate.js: 99981 readable / 99980 wrapper). */
const LEGACY_GLOBAL_READABLE_ENTRY_PLACEMENT: PlacementConfig = {
  position: 'before_character_definition',
  depth: 2,
  order: 99981,
};
const LEGACY_GLOBAL_WRAPPER_PLACEMENT: PlacementConfig = {
  position: 'before_character_definition',
  depth: 2,
  order: 99980,
};

/**
 * Fills only missing placement fields from `fallback`; present fields are
 * honored verbatim (including legacy `before_char` aliases).
 */
function resolvePlacementConfig(raw: unknown, fallback: PlacementConfig): PlacementConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...fallback };
  }
  const record = raw as Record<string, unknown>;
  const positionRaw = record['position'];
  const depthRaw = record['depth'];
  const orderRaw = record['order'];
  const depthValue = typeof depthRaw === 'number'
    ? depthRaw
    : (typeof depthRaw === 'string' && depthRaw.trim() !== '' ? Number(depthRaw) : Number.NaN);
  const orderValue = typeof orderRaw === 'number'
    ? orderRaw
    : (typeof orderRaw === 'string' && orderRaw.trim() !== '' ? Number(orderRaw) : Number.NaN);
  return {
    position: typeof positionRaw === 'string' && positionRaw.trim() !== ''
      ? positionRaw
      : fallback.position,
    depth: Number.isFinite(depthValue) ? depthValue : fallback.depth,
    order: Number.isFinite(orderValue) ? orderValue : fallback.order,
  };
}

/**
 * Parses a template JSON string into a catalog, unwrapping legacy
 * double-encoded payloads (where one `JSON.parse` yields a string that
 * itself parses to the catalog object) up to 3 levels. When `mate` is
 * missing/invalid it is rebuilt with the legacy `d681465c` global injection
 * defaults (99981/99980, `before_character_definition`); when `mate` exists
 * its fields are preserved and only missing global-injection fields are
 * filled, so explicit user placements stay verbatim.
 */
export function parseTemplateCatalogJson(rawJson: string): TableCatalog | null {
  if (!rawJson || !rawJson.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson) as unknown;
    for (let depth = 0; depth < 2 && typeof parsed === 'string'; depth += 1) {
      const inner = (parsed as string).trim();
      if (!inner) return null;
      parsed = JSON.parse(inner) as unknown;
    }
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (!Object.keys(record).some(key => key.startsWith('sheet_'))) return null;

  const rawMate = record['mate'];
  const mateRecord: Record<string, unknown> =
    rawMate && typeof rawMate === 'object' && !Array.isArray(rawMate)
      ? { ...(rawMate as Record<string, unknown>) }
      : {
          type: 'chatSheets',
          version: 1,
          updateConfigUiSentinel: -1,
        };
  if (typeof mateRecord['type'] !== 'string' || mateRecord['type'].trim() === '') {
    mateRecord['type'] = 'chatSheets';
  }
  if (typeof mateRecord['version'] !== 'number' || !Number.isFinite(mateRecord['version'])) {
    mateRecord['version'] = 1;
  }
  if (typeof mateRecord['updateConfigUiSentinel'] !== 'number' || !Number.isFinite(mateRecord['updateConfigUiSentinel'])) {
    mateRecord['updateConfigUiSentinel'] = -1;
  }
  const rawGlobal = mateRecord['globalInjectionConfig'];
  const globalRecord: Record<string, unknown> =
    rawGlobal && typeof rawGlobal === 'object' && !Array.isArray(rawGlobal)
      ? (rawGlobal as Record<string, unknown>)
      : {};
  mateRecord['globalInjectionConfig'] = {
    readableEntryPlacement: resolvePlacementConfig(
      globalRecord['readableEntryPlacement'],
      LEGACY_GLOBAL_READABLE_ENTRY_PLACEMENT,
    ),
    wrapperPlacement: resolvePlacementConfig(
      globalRecord['wrapperPlacement'],
      LEGACY_GLOBAL_WRAPPER_PLACEMENT,
    ),
  };
  return { ...record, mate: mateRecord } as unknown as TableCatalog;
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
