/**
 * useTablePresetManagement — Table template preset drawer state machine
 * backed strictly by vnext `ISettingsDomain` and `ITableDomain`.
 */
import { computed, getCurrentScope, onScopeDispose, ref } from 'vue';
import type { TableCatalog } from '../../core/table-model';
import type { SettingsSnapshot } from '../../domain/contracts';
import { DEFAULT_TABLE_TEMPLATE_OBJECT } from '../../domain/settings/default-table-template';
import { resolveActiveTemplateJson } from '../../domain/settings/template-preset-manager';
import type { ApplyTemplateCatalogOptions, ApplyTemplateCatalogResult } from '../../domain/table/table-domain';
import { getUiBridge } from '../../ui-bridge/runtime-context';
import { useDialogStore } from '../stores/dialog-store';
import { useToastStore } from '../stores/toast-store';
import { openVisualizerSurface_ACU } from '../surfaces/visualizer/open-visualizer-surface';
import { canLeaveCurrentPage } from './useUiCloseGuard';
import { ensureTemplateRecoveryReady_ACU } from './useTemplateRecoveryGuard';
import { promptFollowGlobalAfterSetDefault_ACU } from './templateFollowGlobalFlow';
import {
  applyTemplateWithDestructiveConfirm_ACU,
  computeDestructiveTemplateBlockers_ACU,
} from './template-destructive-confirm';
import { downloadJsonToHost_ACU } from '../bootstrap/host-download';

interface TemplateApplicableTableDomain {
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

export type TablePresetDrawerView = 'closed' | 'manage';

type MessageKind = 'success' | 'error' | 'info' | 'warning';

interface TablePresetMeta {
  name: string;
  kind?: 'preset' | 'runtime';
  label?: string;
  meta?: string;
  readOnly?: boolean;
}

const RUNTIME_SENTINEL_NAME = '__runtime__';
const RUNTIME_TEMPLATE_LABEL = '当前生效模板（内存）';

function isRuntimeSentinelName(name: string): boolean {
  return String(name || '') === RUNTIME_SENTINEL_NAME;
}

function normalizePresetName(name: unknown): string {
  const value = String(name ?? '').trim();
  return value === '默认预设' ? '' : value;
}

function sanitizeFilename(name: string): string {
  const cleaned = String(name || '')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .trim();
  return cleaned || 'template';
}

function ensureUniquePresetName(requested: string, existingNames: readonly string[]): string {
  const base = requested.trim();
  const used = new Set(existingNames);
  if (!used.has(base)) return base;
  let index = 2;
  while (used.has(`${base} (${index})`)) index += 1;
  return `${base} (${index})`;
}

function readChatOverridesMap(): Record<string, string> {
  const bridge = getUiBridge();
  if (!bridge) return {};
  const raw = bridge.runtime.services.settings.getActiveProfile().sections.chatTemplateOverrides;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return raw as Record<string, string>;
}

function isChatOverridden(): boolean {
  return readCurrentChatOverride().overridden;
}

function readCurrentChatOverride(): { overridden: boolean; presetName: string } {
  const bridge = getUiBridge();
  if (!bridge) return { overridden: false, presetName: '' };
  const chatId = bridge.runtime.services.host.getChatId() ?? '';
  if (!chatId) return { overridden: false, presetName: '' };
  const map = readChatOverridesMap();
  if (!Object.prototype.hasOwnProperty.call(map, chatId)) {
    return { overridden: false, presetName: '' };
  }
  return { overridden: true, presetName: normalizePresetName(map[chatId]) };
}

/**
 * Resolves the template JSON a preset selection will actually apply. For the
 * default preset (`''`) this must NOT fall back to `getActiveTemplateJson()`
 * while the previous preset is still active — that returns the stale
 * previous preset JSON and would bypass the destructive confirmation.
 * Instead resolve as if the active preset were already cleared (custom
 * template for this isolation code, otherwise the built-in default).
 */
function resolvePresetTemplateJson(
  settings: { getSnapshot(): SettingsSnapshot },
  normalizedPresetName: string,
): string {
  const snapshot = settings.getSnapshot();
  if (normalizedPresetName) {
    return snapshot.templatePresets[normalizedPresetName]?.templateJson ?? '';
  }
  return resolveActiveTemplateJson({
    ...snapshot,
    profile: { ...snapshot.profile, activeTemplatePresetName: '' },
  });
}

interface PresetApplyOutcome {
  saved: boolean;
  error?: string;
  blockers?: string[];
  destructiveConfirmation?: string;
}

function isCancelledDestructiveOutcome(result: PresetApplyOutcome | null | undefined): boolean {
  return !!result
    && result.saved === false
    && !result.error
    && Array.isArray(result.blockers)
    && result.blockers.length > 0;
}

export function useTablePresetManagement() {
  const templateOperationController = new AbortController();
  if (getCurrentScope()) onScopeDispose(() => templateOperationController.abort());
  const dialogStore = useDialogStore();
  const toast = useToastStore();
  const drawerView = ref<TablePresetDrawerView>('closed');
  const busy = ref(false);
  const message = ref<{ kind: MessageKind; text: string } | null>(null);
  const presetMeta = ref<TablePresetMeta[]>([]);
  const defaultPresetName = ref('');

  const isDrawerOpen = computed(() => drawerView.value !== 'closed');
  const title = computed(() => (drawerView.value === 'manage' ? '管理表格模板预设' : ''));

  function refresh(): void {
    const bridge = getUiBridge();
    const items: TablePresetMeta[] = [];
    const catalog = bridge?.runtime.services.table.getCatalog();
    if (catalog && Object.keys(catalog).some(key => key.startsWith('sheet_'))) {
      items.push({
        name: RUNTIME_SENTINEL_NAME,
        kind: 'runtime',
        label: RUNTIME_TEMPLATE_LABEL,
        readOnly: true,
      });
    }
    const presets = bridge ? bridge.runtime.services.settings.listTemplatePresets() : [];
    for (const preset of presets) {
      items.push({ name: preset.name, kind: 'preset' });
    }
    presetMeta.value = items;
    defaultPresetName.value = bridge
      ? normalizePresetName(bridge.runtime.services.settings.getActiveProfile().activeTemplatePresetName)
      : '';
  }

  function openManage(): void {
    refresh();
    drawerView.value = 'manage';
  }

  function closeDrawer(): void {
    drawerView.value = 'closed';
  }

  async function run<T>(action: () => Promise<T> | T): Promise<T | null> {
    if (busy.value) return null;
    busy.value = true;
    message.value = null;
    try {
      return await action();
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : '操作失败。');
      return null;
    } finally {
      busy.value = false;
      refresh();
    }
  }

  async function applyPresetSelection(
    presetName: string,
    options: { updateGlobal: boolean; persistChatScope: boolean },
    destructiveChangeConfirmed = false,
  ): Promise<PresetApplyOutcome> {
    const bridge = getUiBridge();
    if (!bridge) return { saved: false, error: '运行时未绑定。' };
    const settings = bridge.runtime.services.settings;
    const activeCode = settings.getActiveIsolationCode();
    const chatId = bridge.runtime.services.host.getChatId() ?? '';
    const normalized = normalizePresetName(presetName);

    // Setting the global default while this chat has its own override must
    // NOT silently rewrite the overridden chat's tables: the new global
    // only takes effect here after the user agrees to follow it (the
    // follow-global prompt runs separately, with its own confirmation).
    const override = readCurrentChatOverride();
    const shouldApplyToChat = options.persistChatScope || !override.overridden;

    const tableDomain = bridge.runtime.services.table;
    const canApplyLive = shouldApplyToChat
      && tableDomain.isSqlReadReady()
      && bridge.runtime.services.host.getChatLength() > 0
      && hasApplyTemplateCatalog(tableDomain);
    const targetCatalog = canApplyLive
      ? parseTemplateCatalogJson(resolvePresetTemplateJson(settings, normalized))
      : null;

    // Fail-closed destructive check BEFORE any settings write: when the
    // target would drop sheets/columns from the current catalog, surface
    // the blockers so `applyTemplateWithDestructiveConfirm_ACU` asks first.
    if (!destructiveChangeConfirmed && canApplyLive) {
      if (!targetCatalog) {
        return { saved: false, error: '切换模板预设失败：目标模板无法解析。' };
      }
      const blockers = computeDestructiveTemplateBlockers_ACU(
        tableDomain.getCatalog(),
        targetCatalog,
      );
      if (blockers.length > 0) {
        return {
          saved: false,
          blockers,
          destructiveConfirmation: `preset:${normalized}:${blockers.length}`,
        };
      }
    }

    const previousGlobalName = normalizePresetName(
      settings.getActiveProfile().activeTemplatePresetName,
    );
    const writeResult = await settings.withWrite(draft => {
      const profile = draft.profiles[activeCode];
      if (!profile) return;
      if (options.updateGlobal) {
        profile.activeTemplatePresetName = normalized;
      }
      if (options.persistChatScope && chatId) {
        const current = profile.sections.chatTemplateOverrides;
        const map = current && typeof current === 'object' && !Array.isArray(current)
          ? { ...(current as Record<string, unknown>) }
          : {};
        map[chatId] = normalized;
        profile.sections.chatTemplateOverrides = map;
      }
    });

    if (!writeResult.ok) {
      return { saved: false, error: writeResult.error || '切换模板预设失败。' };
    }

    if (canApplyLive && targetCatalog) {
      try {
        const applied = await tableDomain.applyTemplateCatalog(targetCatalog, { preserveExistingRows: true });
        if (applied && !applied.ok) {
          throw new Error('应用模板到当前聊天失败。');
        }
      } catch (error: unknown) {
        // Settings already point at the new preset but the catalog did not
        // switch: roll the pointers back and fail loudly instead of
        // reporting success over a mismatched chat.
        await settings.withWrite(draft => {
          const profile = draft.profiles[activeCode];
          if (!profile) return;
          if (options.updateGlobal) {
            profile.activeTemplatePresetName = previousGlobalName;
          }
          if (options.persistChatScope && chatId) {
            const current = profile.sections.chatTemplateOverrides;
            const map = current && typeof current === 'object' && !Array.isArray(current)
              ? { ...(current as Record<string, unknown>) }
              : {};
            if (override.overridden) map[chatId] = override.presetName;
            else delete map[chatId];
            profile.sections.chatTemplateOverrides = map;
          }
        }).catch((): void => undefined);
        return {
          saved: false,
          error: error instanceof Error ? error.message : '应用模板到当前聊天失败。',
        };
      }
    }

    return { saved: true };
  }

  async function applyPresetWithConfirm(
    presetName: string,
    options: { updateGlobal: boolean; persistChatScope: boolean },
  ): Promise<PresetApplyOutcome> {
    return applyTemplateWithDestructiveConfirm_ACU(
      destructiveChangeConfirmed => applyPresetSelection(presetName, options, destructiveChangeConfirmed === true),
      {
        signal: templateOperationController.signal,
        confirm: destructiveBlockers => dialogStore.confirm({
          title: '确认破坏性模板变更',
          message: `此模板变更会删除现有表或列：\n${destructiveBlockers.join('\n')}`,
          dangerMessage: '确认后将按原子提交执行。删除的数据只能通过聊天备份或 checkpoint 恢复。',
          confirmLabel: '确认删除并继续',
          cancelLabel: '取消',
          confirmVariant: 'danger',
        }),
      },
    ) as Promise<PresetApplyOutcome>;
  }

  async function openVisualizer(): Promise<void> {
    if (!(await canLeaveCurrentPage())) return;
    await run(async () => {
      const opened = await openVisualizerSurface_ACU({ source: 'v2-shell' });
      if (!opened) throw new Error('可视化编辑器加载失败。');
      toast.success('已打开可视化表格编辑器。');
    });
  }

  async function editPreset(name: string): Promise<void> {
    const normalized = normalizePresetName(name);
    if (isRuntimeSentinelName(name) || normalized === RUNTIME_SENTINEL_NAME) {
      toast.warning('当前生效模板不是可编辑的预设，请先另存为全局预设。');
      return;
    }
    if (!normalized) {
      toast.warning('默认预设不能直接编辑，请从默认新建后修改。');
      return;
    }
    if (!(await canLeaveCurrentPage())) return;
    await run(async () => {
      const bridge = getUiBridge();
      const preset = bridge?.runtime.services.settings.getSnapshot().templatePresets[normalized];
      if (!preset?.templateJson) throw new Error('找不到目标预设。');
      const guard = await ensureTemplateRecoveryReady_ACU('switch-template');
      if (!guard.success) return;
      const result = await applyPresetWithConfirm(normalized, {
        updateGlobal: false,
        persistChatScope: true,
      });
      if (isCancelledDestructiveOutcome(result)) {
        toast.info('已取消切换到目标预设。');
        return;
      }
      if (!result || result.saved === false) {
        throw new Error(result?.error || '切换到目标预设失败。');
      }
      const opened = await openVisualizerSurface_ACU({ source: 'v2-shell' });
      if (!opened) throw new Error('可视化编辑器加载失败。');
      toast.success(`已切换到「${normalized}」并打开可视化编辑器。`);
    });
  }

  async function setAsDefault(name: string): Promise<void> {
    if (isRuntimeSentinelName(name)) {
      toast.warning('当前生效模板不是全局预设，不能设为默认。');
      return;
    }
    const normalized = normalizePresetName(name);
    await run(async () => {
      const result = await applyPresetWithConfirm(normalized, {
        updateGlobal: true,
        persistChatScope: false,
      });
      if (isCancelledDestructiveOutcome(result)) {
        toast.info('已取消设为全局默认。');
        return;
      }
      if (!result || result.saved === false) {
        throw new Error(result?.error || '设为全局默认失败。');
      }
      toast.success(`「${normalized || '默认预设'}」已设为全局默认。`);
      if (isChatOverridden()) {
        await promptFollowGlobalAfterSetDefault_ACU({
          dialogStore,
          toast,
          signal: templateOperationController.signal,
          newDefaultName: normalized,
        });
      }
    });
  }

  async function deletePreset(name: string): Promise<void> {
    if (isRuntimeSentinelName(name)) {
      toast.warning('当前生效模板是只读运行时条目，不能删除。');
      return;
    }
    if (!name) {
      toast.warning('默认预设不能删除。');
      return;
    }
    const normalized = normalizePresetName(name);
    if (!normalized) {
      toast.warning('默认预设不能删除。');
      return;
    }
    const confirmed = await dialogStore.confirm({
      title: '删除全局模板预设',
      message: `确定要删除全局模板预设「${name}」吗？此操作不可撤销。`,
      confirmLabel: '删除预设',
      confirmVariant: 'danger',
    });
    if (!confirmed) return;
    await run(async () => {
      const bridge = getUiBridge();
      if (!bridge) throw new Error('运行时未绑定。');
      const settings = bridge.runtime.services.settings;
      const wasGlobalDefault = normalizePresetName(
        settings.getActiveProfile().activeTemplatePresetName,
      ) === normalized;
      const override = readCurrentChatOverride();
      const wasChatOverride = override.overridden && override.presetName === normalized;

      // Fail-closed fallback (d681465c parity): when the preset to delete
      // is the global default or this chat's override, first fall back to
      // the built-in default template behind the destructive confirmation.
      // Cancelling/failing the fallback aborts the deletion entirely.
      if (wasGlobalDefault) {
        const globalResult = await applyPresetWithConfirm('', {
          updateGlobal: true,
          persistChatScope: false,
        });
        if (isCancelledDestructiveOutcome(globalResult)) {
          toast.info('已取消删除预设：全局默认回退未确认。');
          return;
        }
        if (!globalResult || globalResult.saved === false) {
          throw new Error(globalResult?.error || '全局默认回退失败，未删除预设。');
        }
      }
      if (wasChatOverride) {
        const chatResult = await applyPresetWithConfirm('', {
          updateGlobal: false,
          persistChatScope: true,
        });
        if (isCancelledDestructiveOutcome(chatResult)) {
          toast.info('已取消删除预设：当前聊天回退未确认。');
          return;
        }
        if (!chatResult || chatResult.saved === false) {
          throw new Error(chatResult?.error || '当前聊天回退失败，未删除预设。');
        }
      }

      const result = await settings.deleteTemplatePreset(normalized);
      if (!result.ok) throw new Error(result.error || '删除失败或预设不存在。');

      // Clean up any remaining stale `chatTemplateOverrides` entries (in
      // every profile) that still point at the deleted preset, so no chat
      // is left overridden to a preset that no longer exists.
      await settings.withWrite(draft => {
        for (const profile of Object.values(draft.profiles)) {
          const raw = profile.sections.chatTemplateOverrides;
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
          const map = raw as Record<string, unknown>;
          let changed = false;
          for (const [chatKey, value] of Object.entries(map)) {
            if (value === normalized) {
              delete map[chatKey];
              changed = true;
            }
          }
          if (changed) {
            profile.sections.chatTemplateOverrides = { ...map };
          }
        }
      });
      toast.success(`已删除全局模板预设「${name}」。`);
    });
  }

  function exportPreset(name: string): void {
    const bridge = getUiBridge();
    if (!bridge) {
      toast.error('无法解析目标模板。');
      return;
    }
    const isRuntimeItem = isRuntimeSentinelName(name);
    if (isRuntimeItem) {
      const catalog = bridge.runtime.services.table.getCatalog();
      if (!catalog) {
        toast.error('无法解析当前生效模板。');
        return;
      }
      downloadJsonToHost_ACU(`TavernDB_template_runtime_${sanitizeFilename('current')}.json`, catalog);
      message.value = null;
      toast.success('当前生效模板已导出。');
      return;
    }
    const normalized = normalizePresetName(name);
    const snapshot = bridge.runtime.services.settings.getSnapshot();
    const rawJson = normalized
      ? snapshot.templatePresets[normalized]?.templateJson
      : bridge.runtime.services.settings.getActiveTemplateJson();
    if (!rawJson) {
      toast.error('无法解析目标模板。');
      return;
    }
    let parsed: unknown = rawJson;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      // Export raw string wrapper if non-JSON.
    }
    downloadJsonToHost_ACU(`TavernDB_template_${sanitizeFilename(normalized || 'default')}.json`, parsed);
    message.value = null;
    toast.success(`「${normalized || '默认预设'}」已导出。`);
  }

  async function createBlankPreset(): Promise<void> {
    const raw = await dialogStore.prompt({
      title: '新建全局模板预设',
      message: '请输入新建全局模板预设名称。',
      label: '预设名称',
      defaultValue: '新模板预设',
      confirmLabel: '新建预设',
    });
    if (!raw) return;
    const requested = raw.trim();
    if (!requested) return;
    await run(async () => {
      const bridge = getUiBridge();
      if (!bridge) throw new Error('运行时未绑定。');
      const existingNames = bridge.runtime.services.settings.listTemplatePresets().map(p => p.name);
      const finalName = ensureUniquePresetName(requested, existingNames);
      if (finalName !== requested) {
        const confirmed = await dialogStore.confirm({
          title: '预设名已存在',
          message: `预设名已存在，将自动另存为「${finalName}」。是否继续？`,
          confirmLabel: '继续保存',
        });
        if (!confirmed) return;
      }
      // UI-02 (d681465c parity): "从默认新建" copies the built-in default
      // template — never the currently active (possibly chat-overridden or
      // custom global) template.
      const templateJson = JSON.stringify(DEFAULT_TABLE_TEMPLATE_OBJECT);
      const result = await bridge.runtime.services.settings.upsertTemplatePreset({
        name: finalName,
        templateJson,
        updatedAt: Date.now(),
      });
      if (!result.ok) throw new Error(result.error || '无法写入全局模板预设。');
      toast.success(`已新建全局模板预设「${finalName}」。`);
    });
  }

  async function renamePreset(name: string): Promise<void> {
    if (isRuntimeSentinelName(name)) {
      toast.warning('当前生效模板是只读运行时条目，不能重命名。');
      return;
    }
    if (!name) {
      toast.warning('默认预设不能重命名。');
      return;
    }
    const bridge = getUiBridge();
    const existing = bridge?.runtime.services.settings.getSnapshot().templatePresets[name];
    if (!bridge || !existing?.templateJson) {
      toast.warning('找不到目标预设。');
      return;
    }
    const raw = await dialogStore.prompt({
      title: '重命名全局模板预设',
      message: `将全局模板预设「${name}」重命名为：`,
      label: '预设名称',
      defaultValue: name,
      confirmLabel: '重命名',
    });
    if (!raw) return;
    const newName = raw.trim();
    if (!newName || newName === name) return;
    await run(async () => {
      const settings = bridge.runtime.services.settings;
      if (settings.getSnapshot().templatePresets[newName]) {
        throw new Error(`预设名「${newName}」已存在。`);
      }
      const activeCode = settings.getActiveIsolationCode();
      const result = await settings.withWrite(draft => {
        const record = draft.templatePresets[name];
        if (!record) return;
        delete draft.templatePresets[name];
        draft.templatePresets[newName] = { ...record, name: newName, updatedAt: Date.now() };
        const profile = draft.profiles[activeCode];
        if (profile) {
          if (profile.activeTemplatePresetName === name) {
            profile.activeTemplatePresetName = newName;
          }
          const rawOverrides = profile.sections.chatTemplateOverrides;
          if (rawOverrides && typeof rawOverrides === 'object' && !Array.isArray(rawOverrides)) {
            const nextOverrides: Record<string, unknown> = { ...(rawOverrides as Record<string, unknown>) };
            let changed = false;
            for (const [chatKey, value] of Object.entries(nextOverrides)) {
              if (value === name) {
                nextOverrides[chatKey] = newName;
                changed = true;
              }
            }
            if (changed) {
              profile.sections.chatTemplateOverrides = nextOverrides;
            }
          }
        }
      });
      if (!result.ok) throw new Error(result.error || '重命名失败。');
      toast.success(`预设已重命名为「${newName}」。`);
    });
  }

  refresh();

  return {
    drawerView,
    isDrawerOpen,
    title,
    busy,
    message,
    presetMeta,
    defaultPresetName,
    refresh,
    openManage,
    closeDrawer,
    openVisualizer,
    editPreset,
    setAsDefault,
    deletePreset,
    exportPreset,
    createBlankPreset,
    renamePreset,
  };
}
