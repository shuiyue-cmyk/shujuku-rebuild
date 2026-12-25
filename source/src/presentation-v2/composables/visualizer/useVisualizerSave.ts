import { resolvePhysicalTableName } from '../../../core/sheet-identity';
import { generateFallbackDDL } from '../../../core/sql-ddl';
import type { TableSheet } from '../../../core/table-model';
import { getLockScopeKey, normalizeLockBucket } from '../../../domain/table/table-lock-manager';
import { getUiBridge, getUiLogger } from '../../../ui-bridge/runtime-context';
import { useToastStore } from '../../stores/toast-store';
import { useVisualizerStore, type VisualizerLockDraft } from '../../stores/visualizer-store';
import { ensureTemplateRecoveryReady_ACU } from '../useTemplateRecoveryGuard';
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
  deletedSheetKeys: readonly string[] = [],
): Promise<boolean> {
  const bridge = getUiBridge();
  if (!bridge) return false;
  const settings = bridge.runtime.services.settings;
  const activeCode = settings.getActiveIsolationCode();
  const scopeKey = getLockScopeKey(bridge.runtime.services.host.getChatId(), activeCode);
  const catalog = bridge.runtime.services.table.getCatalog();
  const deleted = new Set(deletedSheetKeys);
  const result = await settings.withWrite(draft => {
    const profile = draft.profiles[activeCode];
    if (!profile) return;
    // Canonical two-level special locks (`[scopeKey][sheetKey]`) plus the
    // legacy flat mirror (`[sheetKey]`) the domain resolver merges
    // flat-first with the scoped layer winning. Writing both layers keeps
    // every reader (domain resolver, public API, this editor) in agreement
    // and isolates the flag per chat+isolation scope.
    const specialLocks: Record<string, boolean | Record<string, boolean>> = {
      ...(profile.specialIndexLocks as Record<string, boolean | Record<string, boolean>>),
    };
    const existingScoped = specialLocks[scopeKey];
    const scopedSpecialLocks: Record<string, boolean> =
      existingScoped && typeof existingScoped === 'object' && !Array.isArray(existingScoped)
        ? { ...(existingScoped as Record<string, boolean>) }
        : {};
    const scopeLocks = { ...(profile.tableUpdateLocks[scopeKey] ?? {}) };
    for (const [sheetKey, lockDraft] of Object.entries(drafts || {})) {
      if (!sheetKey || deleted.has(sheetKey)) continue;
      const flag = lockDraft.specialIndexLocked !== false;
      scopedSpecialLocks[sheetKey] = flag;
      specialLocks[sheetKey] = flag;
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
    // Deleted sheets must not leave lock buckets behind: recreating a sheet
    // with the same key would otherwise resurrect the old locks.
    for (const sheetKey of deleted) {
      delete scopeLocks[sheetKey];
      delete scopedSpecialLocks[sheetKey];
      delete specialLocks[sheetKey];
    }
    profile.specialIndexLocks = specialLocks;
    profile.specialIndexLocks[scopeKey] = scopedSpecialLocks;
    profile.tableUpdateLocks[scopeKey] = scopeLocks;
  });
  return result.ok;
}

/** Reads the chat-level template override for the current chat (presence = overridden). */
function readCurrentChatTemplateOverride(): { overridden: boolean; presetName: string } {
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
  return { overridden: true, presetName: String(map[chatId] ?? '').trim() };
}

/**
 * Registers (or keeps) the chat-level template override after saving the
 * template to the current chat. The override value is the preset the chat
 * snapshot was taken from: the existing override name when already
 * overridden, otherwise the active global preset ('' for the built-in
 * default). Returns false when the settings write fails so callers never
 * toast success for a save that was not registered.
 */
async function registerChatTemplateOverrideAfterSave(): Promise<boolean> {
  const bridge = getUiBridge();
  if (!bridge) return false;
  const settings = bridge.runtime.services.settings;
  const activeCode = settings.getActiveIsolationCode();
  const chatId = bridge.runtime.services.host.getChatId() ?? '';
  if (!chatId) return false;
  const existing = readCurrentChatTemplateOverride();
  const presetName = existing.overridden
    ? existing.presetName
    : settings.getActiveProfile().activeTemplatePresetName.trim();
  const result = await settings.withWrite(draft => {
    const profile = draft.profiles[activeCode];
    if (!profile) return;
    const current = profile.sections.chatTemplateOverrides;
    const map = current && typeof current === 'object' && !Array.isArray(current)
      ? { ...(current as Record<string, unknown>) }
      : {};
    map[chatId] = presetName;
    profile.sections.chatTemplateOverrides = map;
  });
  return result.ok;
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
          { id: 'remap_by_position', label: '按位置重映射保留历史数据' },
          { id: 'drop_and_add', label: '删除旧列并添加新空列' },
        ],
        // Distinct from every choice id above: "rebuild by current sheet
        // structure" (candidate authoritative, legacy rebase semantics).
        rebaseChoiceId: `rebuild:${sheetKey}`,
      });
    }
  }
  return summaries;
}

/**
 * Rebuilds one sheet's data rows by mapping BASE rows onto the new headers
 * BY POSITION, then overlays draft cell edits (same row_id + same index,
 * non-empty draft value differing from the base value). This is the
 * "按位置重映射保留历史数据" choice: historical values survive a
 * rename/shift that the candidate draft lost, while cells the user actually
 * retyped in the draft are kept. Draft-only rows are appended as-is;
 * rows deleted in the draft stay deleted.
 */
function remapSheetRowsByPosition(baseSheet: Record<string, any>, nextSheet: Record<string, any>): void {
  const baseContent: unknown[] = Array.isArray(baseSheet.content) ? baseSheet.content : [];
  const nextContent: unknown[] = Array.isArray(nextSheet.content) ? nextSheet.content : [];
  const nextHeaders: unknown[] = Array.isArray(nextContent[0]) ? (nextContent[0] as unknown[]) : [];
  if (nextHeaders.length === 0) return;
  const draftByRowId = new Map<string, unknown[]>();
  for (const row of nextContent.slice(1)) {
    if (Array.isArray(row)) draftByRowId.set(String(row[0] ?? ''), row);
  }
  const baseRowIds = new Set<string>();
  const rebuilt: unknown[][] = [nextHeaders.slice() as unknown[]];
  for (const row of baseContent.slice(1)) {
    if (!Array.isArray(row)) continue;
    const rowId = String(row[0] ?? '');
    baseRowIds.add(rowId);
    const draftRow = draftByRowId.get(rowId);
    const mapped: unknown[] = row.slice(0, nextHeaders.length);
    while (mapped.length < nextHeaders.length) mapped.push(null);
    if (draftRow) {
      for (let idx = 1; idx < nextHeaders.length; idx += 1) {
        const draftValue = draftRow[idx];
        if (hasNonEmptyCell(draftValue) && String(draftValue ?? '') !== String(row[idx] ?? '')) {
          mapped[idx] = draftValue;
        }
      }
    }
    rebuilt.push(mapped);
  }
  for (const row of nextContent.slice(1)) {
    if (!Array.isArray(row)) continue;
    if (baseRowIds.has(String(row[0] ?? ''))) continue;
    const copy = (row as unknown[]).slice(0, nextHeaders.length);
    while (copy.length < nextHeaders.length) copy.push(null);
    rebuilt.push(copy);
  }
  nextSheet.content = rebuilt;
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
        if (choice === 'remap_by_position') {
          const baseSheet = baseData?.[ambiguity.sheetKey] as Record<string, any> | undefined;
          const nextSheet = orderedData[ambiguity.sheetKey] as Record<string, any> | undefined;
          if (baseSheet && nextSheet) {
            remapSheetRowsByPosition(baseSheet, nextSheet);
          }
        } else if (choice === 'drop_and_add' || choice === ambiguity.rebaseChoiceId) {
          // Candidate rows already reflect the editor's splice on
          // delete/add (drop_and_add) or are authoritative as-is
          // (rebuild/rebase): keep them, the choice is still honoured
          // explicitly instead of being silently dropped.
          continue;
        } else if (!ambiguity.choices.some(entry => entry.id === choice)) {
          toastStore.error(`未知的列迁移选择：${choice}，已取消保存。`, { muteable: false });
          return false;
        }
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
        const locksOk = await saveLockDrafts(visualizer.tableLockDrafts, orderedData);
        if (!locksOk) {
          throw new Error('数据已保存，但表格锁设置保存失败；请重试保存以补存锁定设置。');
        }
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
      const recoveryGuard = await ensureTemplateRecoveryReady_ACU('save-template');
      if (!recoveryGuard.success) return false;
      const deletedSheetKeys = [...new Set(
        (visualizer.deletedSheetKeys || []).filter(key => typeof key === 'string' && key.startsWith('sheet_')),
      )];
      const orderedData = buildOrderedData(visualizer.tempData, visualizer.sheetOrder);
      if (!(await confirmSchemaChangesIfNeeded(orderedData))) {
        return false;
      }
      const ok = await persistAllSheets(orderedData, deletedSheetKeys);
      if (!ok) return false;
      // Saving the template to the current chat makes it a CHAT snapshot:
      // register the chat-level override so the UI (badge, preset lists,
      // follow-global prompts) reflects that this chat no longer simply
      // follows the global preset.
      const overrideOk = await registerChatTemplateOverrideAfterSave();
      if (!overrideOk) {
        throw new Error('模板已写入当前聊天，但聊天模板覆盖登记失败；请重试保存。');
      }
      if (visualizer.lockDirty || visualizer.pendingLockChanges.length > 0) {
        const locksOk = await saveLockDrafts(visualizer.tableLockDrafts, orderedData, deletedSheetKeys);
        if (!locksOk) {
          throw new Error('模板已保存，但表格锁设置保存失败；请重试保存以补存锁定设置。');
        }
      } else if (deletedSheetKeys.length > 0) {
        const locksOk = await saveLockDrafts(visualizer.tableLockDrafts, orderedData, deletedSheetKeys);
        if (!locksOk) {
          throw new Error('模板已保存，但已删除表格的旧锁清理失败；请重试保存。');
        }
      }
      for (const deletedKey of deletedSheetKeys) {
        delete visualizer.tableLockDrafts[deletedKey];
      }
      if (deletedSheetKeys.length > 0) {
        visualizer.pendingLockChanges = visualizer.pendingLockChanges.filter(
          change => !change || typeof change !== 'object' || !deletedSheetKeys.includes(String((change as { sheetKey?: unknown }).sheetKey || '')),
        );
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
      const recoveryGuard = await ensureTemplateRecoveryReady_ACU('save-template');
      if (!recoveryGuard.success) return false;
      const bridge = getUiBridge();
      if (!bridge) {
        toastStore.error('运行时未绑定，无法保存到全局预设。', { muteable: false });
        return false;
      }
      const settings = bridge.runtime.services.settings;
      const orderedData = buildOrderedData(visualizer.tempData, visualizer.sheetOrder);
      if (!(await confirmSchemaChangesIfNeeded(orderedData))) {
        return false;
      }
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

      // Target resolution: the draft being edited belongs to the EFFECTIVE
      // template of this chat. Under a chat override that is the override
      // preset (its name), NOT the global active preset — writing to the
      // global name would silently overwrite an unrelated library preset.
      // Only a following-global chat targets the active global preset, and
      // only then does saving also move `activeTemplatePresetName`.
      const override = readCurrentChatTemplateOverride();
      const chatOverridden = override.overridden;
      const activeName = settings.getActiveProfile().activeTemplatePresetName.trim();
      let targetName = chatOverridden ? override.presetName : activeName;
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
      if (!chatOverridden) {
        const activeCode = settings.getActiveIsolationCode();
        const writeResult = await settings.withWrite(draft => {
          const profile = draft.profiles[activeCode];
          if (profile) profile.activeTemplatePresetName = targetName;
        });
        if (!writeResult.ok) {
          throw new Error(writeResult.error || '全局默认模板指向更新失败。');
        }
      }
      if (visualizer.lockDirty || visualizer.pendingLockChanges.length > 0) {
        const locksOk = await saveLockDrafts(visualizer.tableLockDrafts, orderedData);
        if (!locksOk) {
          throw new Error('全局预设已保存，但表格锁设置保存失败；请重试保存以补存锁定设置。');
        }
      }
      await syncWorldbookAfterVisualizerSave();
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
