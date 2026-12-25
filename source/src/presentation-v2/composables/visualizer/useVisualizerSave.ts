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

function hasNonEmptyCell(value: unknown): boolean {
  return value !== null && value !== undefined && String(value).trim().length > 0;
}

function getHeaderList(sheet: unknown): string[] {
  if (!sheet || typeof sheet !== 'object') return [];
  const content = (sheet as { content?: unknown }).content;
  if (!Array.isArray(content) || !Array.isArray(content[0])) return [];
  return content[0].map(cell => String(cell ?? '').trim());
}

function collectDestructiveSchemaChanges(
  baseData: Record<string, any> | null,
  nextData: Record<string, any>,
): VisualizerDestructiveSchemaChangeSummary {
  const sheets: VisualizerDestructiveSchemaChangeSummary['sheets'] = [];
  if (!baseData) return { sheets };

  for (const [sheetKey, baseSheet] of Object.entries(baseData)) {
    if (!sheetKey.startsWith('sheet_') || !baseSheet || typeof baseSheet !== 'object') continue;
    const nextSheet = nextData[sheetKey];
    if (!nextSheet || typeof nextSheet !== 'object') continue;
    const baseContent = Array.isArray(baseSheet.content) ? baseSheet.content : [];
    const baseHeaders = getHeaderList(baseSheet);
    const nextHeaders = getHeaderList(nextSheet);
    const nextHeaderSet = new Set(nextHeaders.map(h => h.toLowerCase()));
    const droppedColumns: Array<{ physicalName: string; displayHeader: string; index: number }> = [];
    let maxAffectedRows = 0;

    for (let colIdx = 1; colIdx < baseHeaders.length; colIdx += 1) {
      const header = baseHeaders[colIdx] ?? '';
      if (!header || nextHeaderSet.has(header.toLowerCase())) continue;
      let affected = 0;
      for (let rowIdx = 1; rowIdx < baseContent.length; rowIdx += 1) {
        const row = baseContent[rowIdx];
        if (Array.isArray(row) && hasNonEmptyCell(row[colIdx])) {
          affected += 1;
        }
      }
      if (affected > 0) {
        droppedColumns.push({
          physicalName: header,
          displayHeader: header,
          index: colIdx,
        });
        if (affected > maxAffectedRows) maxAffectedRows = affected;
      }
    }

    if (droppedColumns.length > 0) {
      sheets.push({
        sheetKey,
        tableName: String(baseSheet.name || sheetKey),
        droppedColumns,
        affectedRowCount: maxAffectedRows,
      });
    }
  }
  return { sheets };
}

function collectSchemaMigrationAmbiguities(
  baseData: Record<string, any> | null,
  nextData: Record<string, any>,
): VisualizerSchemaMigrationChoiceSummary[] {
  const summaries: VisualizerSchemaMigrationChoiceSummary[] = [];
  if (!baseData) return summaries;

  for (const [sheetKey, baseSheet] of Object.entries(baseData)) {
    if (!sheetKey.startsWith('sheet_') || !baseSheet || typeof baseSheet !== 'object') continue;
    const nextSheet = nextData[sheetKey];
    if (!nextSheet || typeof nextSheet !== 'object') continue;
    const baseHeaders = getHeaderList(baseSheet).slice(1);
    const nextHeaders = getHeaderList(nextSheet).slice(1);
    if (baseHeaders.length === 0 || nextHeaders.length === 0) continue;
    const baseSet = new Set(baseHeaders.map(h => h.toLowerCase()));
    const nextSet = new Set(nextHeaders.map(h => h.toLowerCase()));
    const removed = baseHeaders.filter(h => h && !nextSet.has(h.toLowerCase()));
    const added = nextHeaders.filter(h => h && !baseSet.has(h.toLowerCase()));
    if (removed.length > 0 && added.length > 0) {
      summaries.push({
        sheetKey,
        message: `表「${String(baseSheet.name || sheetKey)}」同时移除了列（${removed.join('、')}）并新增了列（${added.join('、')}），请选择迁移方式。`,
        choices: [
          { id: 'rebase', label: '按位置重映射保留历史数据' },
          { id: 'drop_and_add', label: '删除旧列并添加新空列' },
        ],
        rebaseChoiceId: 'rebase',
      });
    }
  }
  return summaries;
}

async function syncWorldbookAfterVisualizerSave(): Promise<void> {
  const bridge = getUiBridge();
  if (!bridge) return;
  const host = bridge.runtime.services.host;
  if (!host.isWorldbookAvailable()) return;
  const catalog = bridge.runtime.services.table.getCatalog();
  if (!catalog) return;
  try {
    const settings = bridge.runtime.services.settings;
    const sections = settings.getActiveProfile().sections;
    const wbCfg = sections['worldbookConfig'];
    const wbRecord = wbCfg && typeof wbCfg === 'object' && !Array.isArray(wbCfg)
      ? (wbCfg as Record<string, unknown>)
      : undefined;
    const rawTarget = typeof wbRecord?.['injectionTarget'] === 'string' && wbRecord['injectionTarget'].trim()
      ? wbRecord['injectionTarget'].trim()
      : 'character';
    const resolvedBook = rawTarget === 'character'
      ? (await host.getCharacterWorldbookBinding()).primary
      : rawTarget;
    if (resolvedBook) {
      const isolationKey = settings.getActiveIsolationCode();
      await bridge.runtime.services.worldbook.syncCatalogToWorldbook(
        catalog,
        resolvedBook,
        { isolationKey },
      );
    }
  } catch (syncErr) {
    getUiLogger().warn('[UDB-V3 Visualizer] worldbook sync failed:', syncErr);
  }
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

  async function confirmSchemaChangesIfNeeded(orderedData: Record<string, any>): Promise<boolean> {
    const bridge = getUiBridge();
    const baseData = (visualizer.templateBaseData as Record<string, any> | null)
      ?? (bridge?.runtime.services.table.getCatalog() as Record<string, any> | null);

    const destructiveSummary = collectDestructiveSchemaChanges(baseData, orderedData);
    if (destructiveSummary.sheets.length > 0 && interactions.confirmDestructiveSchemaChange) {
      const confirmed = await interactions.confirmDestructiveSchemaChange(destructiveSummary);
      if (!confirmed) return false;
    }

    const ambiguities = collectSchemaMigrationAmbiguities(baseData, orderedData);
    if (ambiguities.length > 0 && interactions.requestSchemaMigrationChoice) {
      for (const ambiguity of ambiguities) {
        const choice = await interactions.requestSchemaMigrationChoice(ambiguity);
        if (choice === null) return false;
      }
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
      if (!(await confirmSchemaChangesIfNeeded(orderedData))) {
        return false;
      }
      const ok = await persistAllSheets(orderedData, []);
      if (!ok) return false;
      if (visualizer.lockDirty) {
        await saveLockDrafts(visualizer.tableLockDrafts, orderedData);
      }
      await syncWorldbookAfterVisualizerSave();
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
      if (!(await confirmSchemaChangesIfNeeded(orderedData))) {
        return false;
      }
      const ok = await persistAllSheets(orderedData, deletedSheetKeys);
      if (!ok) return false;
      if (visualizer.lockDirty || visualizer.pendingLockChanges.length > 0) {
        await saveLockDrafts(visualizer.tableLockDrafts, orderedData);
      }
      migrateTableApiPresetOverridesForRenames_ACU(visualizer.templateBaseData, visualizer.tempData);
      await syncWorldbookAfterVisualizerSave();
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
