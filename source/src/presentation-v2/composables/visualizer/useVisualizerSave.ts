import { resolvePhysicalTableName } from '../../../core/sheet-identity';
import { generateFallbackDDL } from '../../../core/sql-ddl';
import type { TableSheet } from '../../../core/table-model';
import { getLockScopeKey, normalizeLockBucket } from '../../../domain/table/table-lock-manager';
import { getUiBridge, getUiLogger } from '../../../ui-bridge/runtime-context';
import { useToastStore } from '../../stores/toast-store';
import { useVisualizerStore, type VisualizerLockDraft } from '../../stores/visualizer-store';
import { migrateTableApiPresetOverridesForRenames_ACU } from './table-api-preset-rename';

export interface VisualizerSaveInteractions {
  requestGlobalPresetName?: (defaultName: string) => string | null | Promise<string | null>;
  confirmOverwriteGlobalPreset?: (presetName: string) => boolean | Promise<boolean>;
  confirmDestructiveSchemaChange?: (summary: VisualizerDestructiveSchemaChangeSummary) => boolean | Promise<boolean>;
  requestSchemaMigrationChoice?: (summary: VisualizerSchemaMigrationChoiceSummary) => string | null | Promise<string | null>;
}

export interface VisualizerSchemaMigrationChoiceSummary {
  sheetKey: string;
  message: string;
  choices: Array<{ id: string; label: string }>;
  rebaseChoiceId: string;
}

export interface VisualizerDestructiveSchemaChangeSummary {
  sheets: Array<{
    sheetKey: string;
    tableName: string;
    droppedColumns: Array<{ physicalName: string; displayHeader: string; index: number }>;
    affectedRowCount: number;
  }>;
}

function cloneData<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function currentVisualizerContextKey(): string {
  const bridge = getUiBridge();
  const chatId = String(bridge?.runtime.services.host.getChatId() ?? '');
  const iso = String(bridge?.runtime.services.settings.getActiveIsolationCode() ?? '');
  return `${chatId}::${iso}`;
}

function visualizerDraftBelongsToCurrentChat(visualizer: ReturnType<typeof useVisualizerStore>): boolean {
  return !visualizer.draftContextKey
    || (!visualizer.draftContextInvalid && visualizer.draftContextKey === currentVisualizerContextKey());
}

function buildOrderedData(
  tempData: Record<string, any> | null,
  sheetOrder: string[],
): Record<string, any> {
  const source = tempData || { mate: { type: 'chatSheets', version: 1 } };
  const orderedData: Record<string, any> = {};
  Object.keys(source).forEach(key => {
    if (!key.startsWith('sheet_')) orderedData[key] = cloneData(source[key]);
  });
  sheetOrder.forEach((key, index) => {
    if (source[key]) {
      const sheet = cloneData(source[key]);
      sheet.orderNo = index;
      orderedData[key] = sheet;
    }
  });
  return orderedData;
}

async function saveLockDrafts(
  drafts: Record<string, VisualizerLockDraft>,
  orderedData?: Record<string, unknown>,
): Promise<void> {
  const bridge = getUiBridge();
  if (!bridge) return;
  const settings = bridge.runtime.services.settings;
  const activeCode = settings.getActiveIsolationCode();
  const scopeKey = getLockScopeKey(bridge.runtime.services.host.getChatId(), activeCode);
  const catalog = bridge.runtime.services.table.getCatalog();
  await settings.withWrite(draft => {
    const profile = draft.profiles[activeCode];
    if (!profile) return;
    const specialLocks = { ...profile.specialIndexLocks };
    const scopeLocks = { ...(profile.tableUpdateLocks[scopeKey] ?? {}) };
    for (const [sheetKey, lockDraft] of Object.entries(drafts || {})) {
      if (!sheetKey) continue;
      specialLocks[sheetKey] = lockDraft.specialIndexLocked !== false;
      const sheetCandidate = orderedData?.[sheetKey] ?? catalog?.[sheetKey];
      const sheet =
        sheetCandidate &&
        typeof sheetCandidate === 'object' &&
        'content' in sheetCandidate &&
        Array.isArray((sheetCandidate as TableSheet).content)
          ? (sheetCandidate as TableSheet)
          : undefined;
      if (sheet) {
        scopeLocks[sheetKey] = normalizeLockBucket(
          {
            rows: lockDraft.rows,
            cols: lockDraft.cols,
            cells: lockDraft.cells,
          },
          sheet,
        );
      }
    }
    profile.specialIndexLocks = specialLocks;
    profile.tableUpdateLocks[scopeKey] = scopeLocks;
  });
}

function ensureSheetDdl(sheet: any, sheetKey: string): TableSheet {
  const next = cloneData(sheet) as TableSheet;
  if (!next.sourceData || typeof next.sourceData !== 'object') {
    next.sourceData = { note: '', initNode: '', deleteNode: '', updateNode: '', insertNode: '' };
  }
  if (!next.sourceData.ddl || !next.sourceData.ddl.trim()) {
    const headers = next.content?.[0] ?? ['row_id'];
    const physicalName = resolvePhysicalTableName(next.name || sheetKey, sheetKey);
    try {
      next.sourceData.ddl = generateFallbackDDL(physicalName, headers, next.name || sheetKey);
    } catch {
      // Leave ddl omitted if headers cannot produce a valid DDL.
    }
  }
  return next;
}

export function useVisualizerSave(interactions: VisualizerSaveInteractions = {}) {
  const visualizer = useVisualizerStore();
  const toastStore = useToastStore();
  const logger = getUiLogger();

  async function runSaving(task: () => Promise<boolean>): Promise<boolean> {
    if (visualizer.isSaving) return false;
    visualizer.setSaving(true);
    try {
      return await task();
    } catch (error) {
      const message = error instanceof Error ? error.message : '保存失败，请查看控制台日志。';
      logger.warn('[UDB-V3 Visualizer] save failed:', error);
      toastStore.error(message, { muteable: false });
      return false;
    } finally {
      visualizer.setSaving(false);
    }
  }

  async function persistAllSheets(orderedData: Record<string, any>, deletedSheetKeys: string[]): Promise<boolean> {
    const bridge = getUiBridge();
    if (!bridge) {
      toastStore.error('运行时未绑定，无法保存。', { muteable: false });
      return false;
    }
    const table = bridge.runtime.services.table;
    for (const deletedKey of deletedSheetKeys) {
      await table.dropSheet(deletedKey);
    }
    for (const [key, sheet] of Object.entries(orderedData)) {
      if (!key.startsWith('sheet_') || !sheet || typeof sheet !== 'object') continue;
      await table.upsertSheet(key, ensureSheetDdl(sheet, key));
    }
    return true;
  }

  async function saveDataToCurrentMessage(): Promise<boolean> {
    return runSaving(async () => {
      if (!visualizerDraftBelongsToCurrentChat(visualizer)) {
        toastStore.error('聊天已切换，旧的可视化草稿已失效；请重新载入当前聊天后再保存。', { muteable: false });
        return false;
      }
      const deletedSheetKeys = [...new Set(
        (visualizer.deletedSheetKeys || []).filter(key => typeof key === 'string' && key.startsWith('sheet_')),
      )];
      if (deletedSheetKeys.length > 0) {
        toastStore.error('删除整张表需要连同模板一起提交；请使用「保存模板到当前聊天」完成删表。', { muteable: false });
        return false;
      }
      const orderedData = buildOrderedData(visualizer.tempData, visualizer.sheetOrder);
      const ok = await persistAllSheets(orderedData, []);
      if (!ok) return false;
      if (visualizer.lockDirty) {
        await saveLockDrafts(visualizer.tableLockDrafts, orderedData);
      }
      visualizer.markSaved('data');
      toastStore.success('数据增量已保存到当前消息。', { muteable: false });
      return true;
    });
  }

  async function saveTemplateToCurrentChat(): Promise<boolean> {
    return runSaving(async () => {
      if (!visualizerDraftBelongsToCurrentChat(visualizer)) {
        toastStore.error('聊天已切换，旧的可视化草稿已失效；请重新载入当前聊天后再保存。', { muteable: false });
        return false;
      }
      const deletedSheetKeys = [...new Set(
        (visualizer.deletedSheetKeys || []).filter(key => typeof key === 'string' && key.startsWith('sheet_')),
      )];
      const orderedData = buildOrderedData(visualizer.tempData, visualizer.sheetOrder);
      const ok = await persistAllSheets(orderedData, deletedSheetKeys);
      if (!ok) return false;
      if (visualizer.lockDirty || visualizer.pendingLockChanges.length > 0) {
        await saveLockDrafts(visualizer.tableLockDrafts, orderedData);
      }
      migrateTableApiPresetOverridesForRenames_ACU(visualizer.templateBaseData, visualizer.tempData);
      visualizer.markSaved('template-chat');
      toastStore.success(
        deletedSheetKeys.length > 0
          ? `模板/结构已保存到当前聊天，已删除 ${deletedSheetKeys.length} 张表。`
          : '模板/结构已保存到当前聊天。',
        { muteable: false },
      );
      return true;
    });
  }

  async function saveTemplateToGlobal(): Promise<boolean> {
    return runSaving(async () => {
      if (!visualizerDraftBelongsToCurrentChat(visualizer)) {
        toastStore.error('聊天已切换，旧的可视化草稿已失效；请重新载入当前聊天后再保存。', { muteable: false });
        return false;
      }
      const bridge = getUiBridge();
      if (!bridge) {
        toastStore.error('运行时未绑定，无法保存到全局预设。', { muteable: false });
        return false;
      }
      const settings = bridge.runtime.services.settings;
      const orderedData = buildOrderedData(visualizer.tempData, visualizer.sheetOrder);
      const templateObj: Record<string, any> = {};
      for (const [key, value] of Object.entries(orderedData)) {
        if (!key.startsWith('sheet_')) {
          templateObj[key] = cloneData(value);
          continue;
        }
        const sheet = cloneData(value);
        if (Array.isArray(sheet.content) && sheet.content.length > 1) {
          sheet.content = [sheet.content[0]];
        }
        templateObj[key] = sheet;
      }

      const activeName = settings.getActiveProfile().activeTemplatePresetName.trim();
      let targetName = activeName;
      if (!targetName) {
        const prompted = interactions.requestGlobalPresetName
          ? await interactions.requestGlobalPresetName('新模板预设')
          : null;
        if (!prompted) return false;
        targetName = prompted.trim();
      } else {
        const confirmed = interactions.confirmOverwriteGlobalPreset
          ? await interactions.confirmOverwriteGlobalPreset(targetName)
          : false;
        if (!confirmed) return false;
      }
      if (!targetName) return false;

      const templateJson = JSON.stringify(templateObj);
      const result = await settings.upsertTemplatePreset({
        name: targetName,
        templateJson,
        updatedAt: Date.now(),
      });
      if (!result.ok) {
        throw new Error(result.error || '无法写入全局预设库。');
      }
      const activeCode = settings.getActiveIsolationCode();
      await settings.withWrite(draft => {
        const profile = draft.profiles[activeCode];
        if (profile) profile.activeTemplatePresetName = targetName;
      });
      await saveLockDrafts(visualizer.tableLockDrafts, orderedData);
      visualizer.recordGlobalTemplateSaved();
      toastStore.success(`模板/结构已保存到全局预设：${targetName}。`, { muteable: false });
      return true;
    });
  }

  return {
    saveDataToCurrentMessage,
    saveTemplateToCurrentChat,
    saveTemplateToGlobal,
    saveToChat: saveDataToCurrentMessage,
    saveToGlobal: saveTemplateToGlobal,
  };
}
