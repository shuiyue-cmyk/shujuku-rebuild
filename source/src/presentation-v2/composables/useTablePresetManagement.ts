/**
 * useTablePresetManagement — Table template preset drawer state machine
 * backed strictly by vnext `ISettingsDomain` and `ITableDomain`.
 */
import { computed, getCurrentScope, onScopeDispose, ref } from 'vue';
import type { TableCatalog } from '../../core/table-model';
import type { ApplyTemplateCatalogOptions, ApplyTemplateCatalogResult } from '../../domain/table/table-domain';
import { getUiBridge } from '../../ui-bridge/runtime-context';
import { useDialogStore } from '../stores/dialog-store';
import { useToastStore } from '../stores/toast-store';
import { openVisualizerSurface_ACU } from '../surfaces/visualizer/open-visualizer-surface';
import { canLeaveCurrentPage } from './useUiCloseGuard';
import { ensureTemplateRecoveryReady_ACU } from './useTemplateRecoveryGuard';
import { promptFollowGlobalAfterSetDefault_ACU } from './templateFollowGlobalFlow';
import { applyTemplateWithDestructiveConfirm_ACU } from './template-destructive-confirm';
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
  const bridge = getUiBridge();
  if (!bridge) return false;
  const chatId = bridge.runtime.services.host.getChatId() ?? '';
  if (!chatId) return false;
  const map = readChatOverridesMap();
  return Object.prototype.hasOwnProperty.call(map, chatId);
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
  ): Promise<{ saved: boolean; error?: string }> {
    const bridge = getUiBridge();
    if (!bridge) return { saved: false, error: '运行时未绑定。' };
    const settings = bridge.runtime.services.settings;
    const activeCode = settings.getActiveIsolationCode();
    const chatId = bridge.runtime.services.host.getChatId() ?? '';

    const writeResult = await settings.withWrite(draft => {
      const profile = draft.profiles[activeCode];
      if (!profile) return;
      if (options.updateGlobal) {
        profile.activeTemplatePresetName = presetName;
      }
      if (options.persistChatScope && chatId) {
        const current = profile.sections.chatTemplateOverrides;
        const map = current && typeof current === 'object' && !Array.isArray(current)
          ? { ...(current as Record<string, unknown>) }
          : {};
        map[chatId] = presetName;
        profile.sections.chatTemplateOverrides = map;
      }
    });

    if (!writeResult.ok) {
      return { saved: false, error: writeResult.error || '切换模板预设失败。' };
    }

    const tableDomain = bridge.runtime.services.table;
    if (
      tableDomain.isSqlReadReady()
      && bridge.runtime.services.host.getChatLength() > 0
      && hasApplyTemplateCatalog(tableDomain)
    ) {
      const snapshot = settings.getSnapshot();
      const rawJson = presetName
        ? snapshot.templatePresets[presetName]?.templateJson ?? ''
        : settings.getActiveTemplateJson();
      const parsedCatalog = parseTemplateCatalogJson(rawJson);
      if (parsedCatalog) {
        await tableDomain.applyTemplateCatalog(parsedCatalog, { preserveExistingRows: true });
      }
    }

    return { saved: true };
  }

  async function applyPresetWithConfirm(
    presetName: string,
    options: { updateGlobal: boolean; persistChatScope: boolean },
  ) {
    return applyTemplateWithDestructiveConfirm_ACU(
      () => applyPresetSelection(presetName, options),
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
    );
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
      const normalized = normalizePresetName(name);
      const result = await bridge.runtime.services.settings.deleteTemplatePreset(normalized);
      if (!result.ok) throw new Error(result.error || '删除失败或预设不存在。');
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
      const templateJson = bridge.runtime.services.settings.getActiveTemplateJson()
        || JSON.stringify({ mate: { type: 'chatSheets', version: 1 } });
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
