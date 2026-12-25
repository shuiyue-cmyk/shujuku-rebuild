import { computed, getCurrentScope, onScopeDispose, ref } from 'vue';
import type { TableCatalog } from '../../core/table-model';
import type { ApplyTemplateCatalogOptions, ApplyTemplateCatalogResult } from '../../domain/table/table-domain';
import { getUiBridge } from '../../ui-bridge/runtime-context';
import { useDialogStore } from '../stores/dialog-store';
import { useToastStore } from '../stores/toast-store';
import { ensureTemplateRecoveryReady_ACU } from './useTemplateRecoveryGuard';
import { promptFollowGlobalAfterSetDefault_ACU, runFollowGlobalTemplateFlow_ACU } from './templateFollowGlobalFlow';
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

async function applyLiveTemplateJson(rawJson: string): Promise<void> {
  const bridge = getUiBridge();
  if (!bridge) return;
  const tableDomain = bridge.runtime.services.table;
  if (
    !tableDomain.isSqlReadReady()
    || bridge.runtime.services.host.getChatLength() === 0
    || !hasApplyTemplateCatalog(tableDomain)
  ) {
    return;
  }
  const parsedCatalog = parseTemplateCatalogJson(rawJson);
  if (parsedCatalog) {
    await tableDomain.applyTemplateCatalog(parsedCatalog, { preserveExistingRows: true });
  }
}

export type TemplateScope = 'global' | 'chat' | 'runtime';

type MessageKind = 'success' | 'error' | 'info' | 'warning';
type ChatPresetSelectionKind = 'global' | 'snapshot' | 'runtime';
type PresetItem = { value: string; label: string; meta?: string };

const CHAT_GLOBAL_PRESET_VALUE_PREFIX = 'global:';
const CHAT_SNAPSHOT_PRESET_VALUE_PREFIX = 'snapshot:';
const RUNTIME_PRESET_VALUE = 'runtime:current';
const RUNTIME_TEMPLATE_LABEL = '当前生效模板（内存）';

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

function encodeChatPresetValue(kind: ChatPresetSelectionKind, name: string): string {
  return `${kind === 'snapshot' ? CHAT_SNAPSHOT_PRESET_VALUE_PREFIX : CHAT_GLOBAL_PRESET_VALUE_PREFIX}${encodeURIComponent(name || '')}`;
}

function decodeChatPresetValue(value: string): { kind: ChatPresetSelectionKind; name: string } {
  const raw = String(value || '');
  if (raw === RUNTIME_PRESET_VALUE) return { kind: 'runtime', name: '' };
  if (raw.startsWith(CHAT_SNAPSHOT_PRESET_VALUE_PREFIX)) {
    return {
      kind: 'snapshot',
      name: normalizePresetName(decodeURIComponent(raw.slice(CHAT_SNAPSHOT_PRESET_VALUE_PREFIX.length))),
    };
  }
  if (raw.startsWith(CHAT_GLOBAL_PRESET_VALUE_PREFIX)) {
    return {
      kind: 'global',
      name: normalizePresetName(decodeURIComponent(raw.slice(CHAT_GLOBAL_PRESET_VALUE_PREFIX.length))),
    };
  }
  return { kind: 'global', name: normalizePresetName(raw) };
}

function countTemplateSheets(templateSource: unknown): number | null {
  let obj: unknown = templateSource;
  if (typeof templateSource === 'string') {
    try {
      obj = JSON.parse(templateSource);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const count = Object.keys(obj).filter(key => key.startsWith('sheet_')).length;
  return count > 0 ? count : null;
}

function formatSheetCountMeta(templateSource: unknown): string | undefined {
  const count = countTemplateSheets(templateSource);
  return count ? `${count} 张表` : undefined;
}

function ensureUniqueName(baseName: string, existingNames: readonly string[]): string {
  const used = new Set(existingNames);
  if (!used.has(baseName)) return baseName;
  let i = 2;
  while (used.has(`${baseName} (${i})`)) i += 1;
  return `${baseName} (${i})`;
}

function readFileText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = event => resolve(String(event.target?.result || ''));
    reader.onerror = () => reject(new Error('读取模板文件失败'));
    reader.readAsText(file, 'UTF-8');
  });
}

function readChatOverrideForCurrentChat(): { overridden: boolean; presetName: string } {
  const bridge = getUiBridge();
  if (!bridge) return { overridden: false, presetName: '' };
  const chatId = bridge.runtime.services.host.getChatId() ?? '';
  if (!chatId) return { overridden: false, presetName: '' };
  const raw = bridge.runtime.services.settings.getActiveProfile().sections.chatTemplateOverrides;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { overridden: false, presetName: '' };
  }
  const map = raw as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(map, chatId)) {
    return { overridden: false, presetName: '' };
  }
  return { overridden: true, presetName: normalizePresetName(map[chatId]) };
}

function computeDestructiveTemplateBlockers(
  currentCatalog: TableCatalog | null,
  targetCatalog: TableCatalog | null,
): string[] {
  if (!currentCatalog || !targetCatalog) return [];
  const blockers: string[] = [];
  for (const [sheetKey, entry] of Object.entries(currentCatalog)) {
    if (!sheetKey.startsWith('sheet_') || !entry || typeof entry !== 'object') continue;
    const currentSheet = entry as { name?: unknown; content?: unknown };
    const tableName = String(currentSheet.name || sheetKey);
    const targetEntry = targetCatalog[sheetKey];
    if (!targetEntry || typeof targetEntry !== 'object') {
      blockers.push(`将删除表「${tableName}」（${sheetKey}）`);
      continue;
    }
    const targetSheet = targetEntry as { content?: unknown };
    const currentHeaders = Array.isArray(currentSheet.content) && Array.isArray(currentSheet.content[0])
      ? currentSheet.content[0].slice(1).map(c => String(c ?? '').trim()).filter(Boolean)
      : [];
    const targetHeaders = new Set(
      Array.isArray(targetSheet.content) && Array.isArray(targetSheet.content[0])
        ? targetSheet.content[0].slice(1).map(c => String(c ?? '').trim().toLowerCase()).filter(Boolean)
        : [],
    );
    const droppedCols = currentHeaders.filter(h => !targetHeaders.has(h.toLowerCase()));
    if (droppedCols.length > 0) {
      blockers.push(`表「${tableName}」将删除列：${droppedCols.join('、')}`);
    }
  }
  return blockers;
}

export function useTableTemplatePresets() {
  const templateOperationController = new AbortController();
  if (getCurrentScope()) onScopeDispose(() => templateOperationController.abort());

  const dialogStore = useDialogStore();
  const toast = useToastStore();
  const busy = ref(false);
  const message = ref<{ kind: MessageKind; text: string } | null>(null);
  const globalPresetNames = ref<string[]>([]);
  const chatArchiveEntries = ref<Array<Record<string, unknown>>>([]);
  const selectedGlobalPreset = ref('');
  const selectedGlobalPresetValue = ref(encodeChatPresetValue('global', ''));
  const selectedChatPreset = ref(encodeChatPresetValue('global', ''));
  const selectedChatPresetLabel = ref('默认预设（全局）');
  const chatPresetItems = ref<PresetItem[]>([]);
  const chatArchiveItems = ref<PresetItem[]>([]);
  const activeTemplateScope = ref<'global' | 'chat'>('global');
  const runtimeTemplateItem = ref<PresetItem | null>(null);
  const runtimeDiffersFromLibrary = ref(false);
  const runtimeTemplateAvailable = ref(false);
  const chatSnapshotDiffersFromLibrary = ref(false);

  const isChatOverridden = computed(() => activeTemplateScope.value === 'chat');

  function refresh(): void {
    const bridge = getUiBridge();
    const presets = bridge ? bridge.runtime.services.settings.listTemplatePresets() : [];
    const names = presets.map(preset => preset.name);
    const activeGlobal = bridge
      ? normalizePresetName(bridge.runtime.services.settings.getActiveProfile().activeTemplatePresetName)
      : '';
    const override = readChatOverrideForCurrentChat();
    const catalog = bridge?.runtime.services.table.getCatalog();
    const hasRuntimeCatalog = Boolean(catalog && Object.keys(catalog).some(key => key.startsWith('sheet_')));

    const runtimeItem: PresetItem | null = hasRuntimeCatalog
      ? {
          value: RUNTIME_PRESET_VALUE,
          label: RUNTIME_TEMPLATE_LABEL,
          meta: formatSheetCountMeta(catalog),
        }
      : null;

    runtimeTemplateItem.value = runtimeItem;
    runtimeTemplateAvailable.value = runtimeItem !== null;
    runtimeDiffersFromLibrary.value = false;
    chatSnapshotDiffersFromLibrary.value = false;

    const items: PresetItem[] = [
      { value: encodeChatPresetValue('global', ''), label: '默认预设（全局）' },
    ];
    if (runtimeItem) items.push(runtimeItem);
    for (const preset of presets) {
      items.push({
        value: encodeChatPresetValue('global', preset.name),
        label: `${preset.name}（全局预设）`,
        meta: formatSheetCountMeta(preset.templateJson),
      });
    }
    if (override.overridden) {
      const value = encodeChatPresetValue('snapshot', override.presetName);
      if (!items.some(item => item.value === value)) {
        items.push({
          value,
          label: `${override.presetName || '默认预设'}（当前聊天快照）`,
        });
      }
    }

    const nextSelectedChat = override.overridden
      ? encodeChatPresetValue('snapshot', override.presetName)
      : encodeChatPresetValue('global', activeGlobal);

    globalPresetNames.value = names;
    chatArchiveEntries.value = [];
    selectedGlobalPreset.value = activeGlobal;
    selectedGlobalPresetValue.value = encodeChatPresetValue('global', activeGlobal);
    selectedChatPreset.value = nextSelectedChat;
    selectedChatPresetLabel.value = items.find(item => item.value === nextSelectedChat)?.label || '默认预设（全局）';
    activeTemplateScope.value = override.overridden ? 'chat' : 'global';
    chatPresetItems.value = items;
    chatArchiveItems.value = [];
  }

  async function run<T>(action: () => Promise<T> | T): Promise<T | null> {
    if (busy.value) {
      toast.info('模板切换正在进行中，请等待当前操作完成。');
      return null;
    }
    busy.value = true;
    message.value = null;
    try {
      return await action();
    } catch (error: unknown) {
      const text = error instanceof Error ? error.message : String(error || '操作失败。');
      message.value = { kind: 'error', text };
      toast.error(text);
      return null;
    } finally {
      busy.value = false;
      refresh();
    }
  }

  async function applyChatTemplateWithDestructiveConfirmation(
    apply: (destructiveChangeConfirmed: boolean, destructiveConfirmation?: string) => Promise<any>,
  ): Promise<any> {
    return applyTemplateWithDestructiveConfirm_ACU(apply, {
      signal: templateOperationController.signal,
      confirm: destructiveBlockers => dialogStore.confirm({
        title: '确认破坏性模板变更',
        message: `此模板变更会删除现有表或列：\n${destructiveBlockers.join('\n')}`,
        dangerMessage: '确认后将按原子提交执行。删除的数据只能通过聊天备份或 checkpoint 恢复。',
        confirmLabel: '确认删除并继续',
        cancelLabel: '取消',
        confirmVariant: 'danger',
      }),
    });
  }

  async function selectGlobalPreset(name: string): Promise<void> {
    const normalized = normalizePresetName(decodeChatPresetValue(name).name);
    await run(async () => {
      const bridge = getUiBridge();
      if (!bridge) throw new Error('运行时未绑定。');
      const settings = bridge.runtime.services.settings;
      const activeCode = settings.getActiveIsolationCode();

      const result = await applyChatTemplateWithDestructiveConfirmation(async (confirmed) => {
        if (!confirmed && !readChatOverrideForCurrentChat().overridden) {
          const snapshot = settings.getSnapshot();
          const rawJson = normalized
            ? snapshot.templatePresets[normalized]?.templateJson ?? ''
            : settings.getActiveTemplateJson();
          const blockers = computeDestructiveTemplateBlockers(
            bridge.runtime.services.table.getCatalog(),
            parseTemplateCatalogJson(rawJson),
          );
          if (blockers.length > 0) {
            return {
              saved: false,
              blockers,
              destructiveConfirmation: `confirm:${normalized}:${blockers.length}`,
            };
          }
        }
        const writeResult = await settings.withWrite(draft => {
          const profile = draft.profiles[activeCode];
          if (!profile) return;
          profile.activeTemplatePresetName = normalized;
        });
        return writeResult.ok
          ? { saved: true }
          : { saved: false, error: writeResult.error || '全局模板预设切换失败。' };
      });
      if (!result || result.saved === false) {
        throw new Error(result?.error || '全局模板预设切换失败。');
      }
      if (!readChatOverrideForCurrentChat().overridden) {
        const snapshot = settings.getSnapshot();
        const rawJson = normalized
          ? snapshot.templatePresets[normalized]?.templateJson ?? ''
          : settings.getActiveTemplateJson();
        await applyLiveTemplateJson(rawJson);
      }
      message.value = null;
      if (readChatOverrideForCurrentChat().overridden) {
        await promptFollowGlobalAfterSetDefault_ACU({
          dialogStore,
          toast,
          signal: templateOperationController.signal,
          newDefaultName: normalized,
        });
      }
    });
  }

  async function followGlobalTemplate(): Promise<void> {
    await run(async () => {
      await runFollowGlobalTemplateFlow_ACU({
        dialogStore,
        toast,
        signal: templateOperationController.signal,
      });
      message.value = null;
    });
  }

  async function selectChatPreset(name: string): Promise<void> {
    const selection = decodeChatPresetValue(name);
    if (selection.kind === 'runtime') return;
    const normalized = normalizePresetName(selection.name);
    await run(async () => {
      const guard = await ensureTemplateRecoveryReady_ACU('switch-template');
      if (!guard.success) return;
      const bridge = getUiBridge();
      if (!bridge) throw new Error('运行时未绑定。');
      const settings = bridge.runtime.services.settings;
      const activeCode = settings.getActiveIsolationCode();
      const chatId = bridge.runtime.services.host.getChatId() ?? '';

      const result = await applyChatTemplateWithDestructiveConfirmation(async (confirmed) => {
        if (!confirmed) {
          const snapshot = settings.getSnapshot();
          const rawJson = normalized
            ? snapshot.templatePresets[normalized]?.templateJson ?? ''
            : settings.getActiveTemplateJson();
          const blockers = computeDestructiveTemplateBlockers(
            bridge.runtime.services.table.getCatalog(),
            parseTemplateCatalogJson(rawJson),
          );
          if (blockers.length > 0) {
            return {
              saved: false,
              blockers,
              destructiveConfirmation: `confirm:${normalized}:${blockers.length}`,
            };
          }
        }
        const writeResult = await settings.withWrite(draft => {
          const profile = draft.profiles[activeCode];
          if (!profile || !chatId) return;
          const current = profile.sections.chatTemplateOverrides;
          const map = current && typeof current === 'object' && !Array.isArray(current)
            ? { ...(current as Record<string, unknown>) }
            : {};
          map[chatId] = normalized;
          profile.sections.chatTemplateOverrides = map;
        });
        return writeResult.ok
          ? { saved: true }
          : { saved: false, error: writeResult.error || '当前聊天模板预设切换失败。' };
      });
      if (!result || result.saved === false) {
        throw new Error(result?.error || '当前聊天模板预设切换失败。');
      }
      const snapshot = settings.getSnapshot();
      const rawJson = normalized
        ? snapshot.templatePresets[normalized]?.templateJson ?? ''
        : settings.getActiveTemplateJson();
      await applyLiveTemplateJson(rawJson);
      message.value = null;
    });
  }

  async function restoreArchivedChatTemplate(): Promise<void> {
    await run(async () => {
      message.value = { kind: 'info', text: '当前聊天没有可恢复的历史模板归档。' };
      toast.info('当前聊天没有可恢复的历史模板归档。');
    });
  }

  async function importPresetForCurrentChat(file: File): Promise<void> {
    await run(async () => {
      const bridge = getUiBridge();
      if (!bridge) throw new Error('运行时未绑定。');
      const content = await readFileText(file);
      const parsed = JSON.parse(content) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('导入的模板文件必须是 JSON 对象。');
      }
      const rawBase = file.name.replace(/\.json$/i, '').trim()
        || `导入模板_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}`;
      const existingNames = bridge.runtime.services.settings.listTemplatePresets().map(p => p.name);
      const finalName = ensureUniqueName(rawBase, existingNames);
      const templateJson = JSON.stringify(parsed);

      const guard = await ensureTemplateRecoveryReady_ACU('switch-template');
      if (!guard.success) return;

      const upsert = await bridge.runtime.services.settings.upsertTemplatePreset({
        name: finalName,
        templateJson,
        updatedAt: Date.now(),
      });
      if (!upsert.ok) throw new Error(upsert.error || '保存到预设库失败。');

      const chatId = bridge.runtime.services.host.getChatId() ?? '';
      const activeCode = bridge.runtime.services.settings.getActiveIsolationCode();
      if (chatId) {
        await bridge.runtime.services.settings.withWrite(draft => {
          const profile = draft.profiles[activeCode];
          if (!profile) return;
          const current = profile.sections.chatTemplateOverrides;
          const map = current && typeof current === 'object' && !Array.isArray(current)
            ? { ...(current as Record<string, unknown>) }
            : {};
          map[chatId] = finalName;
          profile.sections.chatTemplateOverrides = map;
        });
      }
      await applyLiveTemplateJson(templateJson);
      message.value = null;
      toast.success(`模板已保存并切换为「${finalName}」。`, { muteable: false });
    });
  }

  function exportTemplate(scope: TemplateScope): void {
    const bridge = getUiBridge();
    if (!bridge) {
      const text = '无法解析当前模板。';
      message.value = { kind: 'error', text };
      toast.error(text);
      return;
    }
    if (scope === 'runtime') {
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
    const targetName = scope === 'global'
      ? selectedGlobalPreset.value
      : decodeChatPresetValue(selectedChatPreset.value).name;
    const snapshot = bridge.runtime.services.settings.getSnapshot();
    const rawJson = targetName
      ? snapshot.templatePresets[targetName]?.templateJson
      : bridge.runtime.services.settings.getActiveTemplateJson();
    if (!rawJson) {
      const text = '无法解析当前模板。';
      message.value = { kind: 'error', text };
      toast.error(text);
      return;
    }
    let payload: unknown = rawJson;
    try {
      payload = JSON.parse(rawJson);
    } catch {
      // Export as raw string if unparseable.
    }
    const safeName = sanitizeFilename(targetName || 'default');
    const filename = scope === 'global'
      ? `TavernDB_template_${safeName}.json`
      : `TavernDB_template_chat_${safeName}.json`;
    downloadJsonToHost_ACU(filename, payload);
    message.value = null;
    toast.success(scope === 'global' ? '全局模板已导出。' : '当前聊天模板已导出。');
  }

  refresh();

  return {
    busy,
    message,
    selectedGlobalPreset,
    selectedGlobalPresetValue,
    selectedChatPreset,
    selectedChatPresetLabel,
    isChatOverridden,
    chatPresetItems,
    chatArchiveItems,
    runtimeTemplateItem,
    runtimeDiffersFromLibrary,
    runtimeTemplateAvailable,
    chatSnapshotDiffersFromLibrary,
    refresh,
    selectGlobalPreset,
    selectChatPreset,
    followGlobalTemplate,
    restoreArchivedChatTemplate,
    importPresetForCurrentChat,
    exportTemplate,
  };
}
