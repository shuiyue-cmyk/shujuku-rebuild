import {
  currentJsonTableData_ACU,
  currentChatFileIdentifier_ACU,
  getCurrentIsolationKey_ACU,
  settings_ACU,
} from '../../service/runtime/state-manager';
import { getCurrentCharSettings_ACU, getCurrentTableDisplayData_ACU, getCurrentWorldbookConfig_ACU, hasRuntimeTableData_ACU } from '../../service/settings/settings-readers';
import { saveSettings_ACU } from '../../service/settings/settings-service';
import { getSortedSheetKeys_ACU } from '../../service/template/chat-scope';
import {
  applyTemplatePresetToCurrent_ACU,
  listTemplatePresetNames_ACU,
  resolveActiveTemplatePresetName_ACU,
  resolveTemplateForExport_ACU,
  upsertTemplatePreset_ACU,
} from '../../service/template/template-preset-service';
import { isSqliteMode } from '../../service/table/storage-mode';
import { getActiveStorageProvider, getStorageRuntimeHealth_ACU } from '../../service/table/table-storage-strategy';
import {
  applyVisualizerPendingDataOps_ACU,
  createVisualizerTempRowId_ACU,
  recordVisualizerCellUpdate_ACU,
  recordVisualizerRowDelete_ACU,
  recordVisualizerRowInsert_ACU,
  resetVisualizerPendingDataOps_ACU,
  type PendingVisualizerDataOps_ACU,
} from '../../service/visualizer/visualizer-data-ops';
import { refreshMergedDataAndNotify_ACU } from '../../service/worldbook/pipeline';
import { listLorebooks_ACU } from '../../service/worldbook/worldbook-service';

export interface TableDetailModel {
  sheetKey: string;
  name: string;
  headers: string[];
  rows: Array<{ rowId: string; cells: string[] }>;
  ddl: string;
  note: string;
  updateFrequency: number;
  skipFloors: number;
  batchSize: number;
  contextDepth: number;
  sourceRuleScope: 'chat' | 'template';
  injectionTarget: string;
  worldbookSources: string[];
  editable: boolean;
}

export interface TableEditorDraftSession {
  sheetKey: string;
  expectedContextKey: string;
  pendingDataOps: PendingVisualizerDataOps_ACU | null;
  tempData: Record<string, any>;
  isSaving: boolean;
}

function currentContextKey(): string {
  return `${String(currentChatFileIdentifier_ACU || '')}::${String(getCurrentIsolationKey_ACU?.() || '')}`;
}

export function listTemplatePresets(): { names: string[]; active: string } {
  try {
    return {
      names: listTemplatePresetNames_ACU(),
      active: resolveActiveTemplatePresetName_ACU() || '',
    };
  } catch {
    return { names: [], active: '' };
  }
}

export async function switchTemplatePreset(name: string): Promise<{ ok: boolean; message: string }> {
  if (!name.trim()) return { ok: false, message: '请选择模板预设名称。' };
  try {
    const res = await applyTemplatePresetToCurrent_ACU(name.trim(), {
      source: 'ui',
      updateGlobal: false,
      destructiveChangeConfirmed: false,
    });
    if ((res as any)?.ok === false) {
      return { ok: false, message: (res as any)?.error || (res as any)?.message || '模板切换未完成。' };
    }
    await refreshMergedDataAndNotify_ACU();
    return { ok: true, message: `已切换至模板「${name.trim()}」。` };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export function saveTemplatePresetFromJson(name: string, rawJson: string): { ok: boolean; message: string } {
  const cleanName = name.trim();
  if (!cleanName) return { ok: false, message: '请输入模板预设名称。' };
  try {
    JSON.parse(rawJson);
  } catch {
    return { ok: false, message: '模板 JSON 格式无效。' };
  }
  try {
    const res = upsertTemplatePreset_ACU(cleanName, rawJson);
    if ((res as any)?.ok === false) return { ok: false, message: (res as any)?.error || '保存模板失败。' };
    return { ok: true, message: `已保存模板预设「${cleanName}」。` };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export function exportActiveTemplateJson(): string {
  try {
    const tpl = resolveTemplateForExport_ACU('runtime', undefined, { allowRuntimeFallback: true });
    return JSON.stringify(tpl?.jsonData ?? getCurrentTableDisplayData_ACU() ?? {}, null, 2);
  } catch {
    return JSON.stringify(getCurrentTableDisplayData_ACU() ?? {}, null, 2);
  }
}

export async function listAvailableWorldbooks(): Promise<string[]> {
  try {
    const books = await listLorebooks_ACU();
    return Array.isArray(books) ? books.map(String) : [];
  } catch {
    return [];
  }
}

export function updateWorldbookConfig(patch: {
  injectionTarget?: string;
  enabledWorldbooks?: string[];
}): { ok: boolean; message: string } {
  try {
    const charSettings = getCurrentCharSettings_ACU();
    if (!charSettings.worldbookConfig || typeof charSettings.worldbookConfig !== 'object') {
      charSettings.worldbookConfig = {};
    }
    if (patch.injectionTarget !== undefined) {
      charSettings.worldbookConfig.injectionTarget = patch.injectionTarget.trim() || 'character';
    }
    if (patch.enabledWorldbooks !== undefined) {
      charSettings.worldbookConfig.enabledWorldbooks = [...new Set(patch.enabledWorldbooks.map(String))];
    }
    const res = saveSettings_ACU();
    if (!res.saved) return { ok: false, message: res.error || '世界书来源保存失败。' };
    return { ok: true, message: '参考世界书与注入目标已保存。' };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export function readTableDetail(sheetKey: string): TableDetailModel | null {
  const displayData = getCurrentTableDisplayData_ACU();
  const sheet = displayData?.[sheetKey];
  if (!sheet || typeof sheet !== 'object') return null;
  const content: unknown[][] = Array.isArray(sheet.content) ? sheet.content : [];
  const headers = Array.isArray(content[0]) ? content[0].map((c) => String(c ?? '')) : [];
  const rawRows = content.slice(1).filter((r) => Array.isArray(r));
  const rowIds: unknown[] = Array.isArray(sheet._rowIds) ? sheet._rowIds : [];
  const rows = rawRows.map((row, idx) => ({
    rowId: String(rowIds[idx] ?? `row-${idx}`),
    cells: headers.map((_, colIdx) => String(row[colIdx] ?? '')),
  }));
  const cfg = sheet.updateConfig && typeof sheet.updateConfig === 'object' ? sheet.updateConfig : {};
  const wbCfg = (() => {
    try { return getCurrentWorldbookConfig_ACU(); } catch { return null; }
  })();
  return {
    sheetKey,
    name: String(sheet.name || sheetKey),
    headers,
    rows,
    ddl: String(sheet.sourceData?.ddl || ''),
    note: String(sheet.sourceData?.note || ''),
    updateFrequency: Number.isFinite(Number(cfg.updateFrequency)) ? Number(cfg.updateFrequency) : Number(settings_ACU.autoUpdateFrequency ?? 1),
    skipFloors: Number.isFinite(Number(cfg.skipFloors)) ? Number(cfg.skipFloors) : Number(settings_ACU.skipUpdateFloors ?? 0),
    batchSize: Number.isFinite(Number(settings_ACU.manualUpdateBatchSize)) ? Number(settings_ACU.manualUpdateBatchSize) : 3,
    contextDepth: Number.isFinite(Number(settings_ACU.manualUpdateContextDepth)) ? Number(settings_ACU.manualUpdateContextDepth) : 3,
    sourceRuleScope: hasRuntimeTableData_ACU() ? 'chat' : 'template',
    injectionTarget: String(wbCfg?.injectionTarget || 'character'),
    worldbookSources: Array.isArray(wbCfg?.enabledWorldbooks) ? wbCfg.enabledWorldbooks.map(String) : [],
    editable: hasRuntimeTableData_ACU(),
  };
}

export function listTableKeys(): string[] {
  try {
    return getSortedSheetKeys_ACU(getCurrentTableDisplayData_ACU() || {});
  } catch {
    return [];
  }
}

export function createTableEditSession(sheetKey: string): TableEditorDraftSession | null {
  if (!hasRuntimeTableData_ACU() || !currentJsonTableData_ACU) return null;
  const clone = JSON.parse(JSON.stringify(currentJsonTableData_ACU));
  const session: TableEditorDraftSession = {
    sheetKey,
    expectedContextKey: currentContextKey(),
    pendingDataOps: null,
    tempData: clone,
    isSaving: false,
  };
  resetVisualizerPendingDataOps_ACU(session);
  return session;
}

export function editTableCell(
  session: TableEditorDraftSession,
  rowIndex: number,
  colIndex: number,
  value: string,
): void {
  const sheet = session.tempData[session.sheetKey];
  if (!sheet || !Array.isArray(sheet.content)) return;
  const headers: string[] = Array.isArray(sheet.content[0]) ? sheet.content[0].map(String) : [];
  const row = sheet.content[rowIndex + 1];
  if (!Array.isArray(row)) return;
  row[colIndex] = value;
  const rowId = Array.isArray(sheet._rowIds) ? sheet._rowIds[rowIndex] : `row-${rowIndex}`;
  recordVisualizerCellUpdate_ACU(session, session.sheetKey, rowId, headers[colIndex] ?? String(colIndex), value);
}

export function insertTableRow(session: TableEditorDraftSession): string | null {
  const sheet = session.tempData[session.sheetKey];
  if (!sheet || !Array.isArray(sheet.content)) return null;
  const headers: unknown[] = Array.isArray(sheet.content[0]) ? sheet.content[0] : [];
  const tempId = createVisualizerTempRowId_ACU();
  sheet.content.push(headers.map(() => ''));
  if (!Array.isArray(sheet._rowIds)) sheet._rowIds = [];
  sheet._rowIds.push(tempId);
  recordVisualizerRowInsert_ACU(session, session.sheetKey, tempId);
  return tempId;
}

export function deleteTableRow(session: TableEditorDraftSession, rowIndex: number): void {
  const sheet = session.tempData[session.sheetKey];
  if (!sheet || !Array.isArray(sheet.content)) return;
  const rowId = Array.isArray(sheet._rowIds) ? sheet._rowIds[rowIndex] : `row-${rowIndex}`;
  sheet.content.splice(rowIndex + 1, 1);
  if (Array.isArray(sheet._rowIds)) sheet._rowIds.splice(rowIndex, 1);
  recordVisualizerRowDelete_ACU(session, session.sheetKey, rowId);
}

export async function saveTableEditSession(session: TableEditorDraftSession): Promise<{ ok: boolean; message: string }> {
  if (session.expectedContextKey !== currentContextKey()) {
    return { ok: false, message: '聊天已切换，草稿未写入新聊天。' };
  }
  const result = await applyVisualizerPendingDataOps_ACU(session, session.expectedContextKey);
  if (!result.success) {
    return { ok: false, message: result.error || '保存表格修改失败。' };
  }
  if (result.changed) {
    await refreshMergedDataAndNotify_ACU();
  }
  return { ok: true, message: result.changed ? '表格修改已保存。' : '没有需要保存的改动。' };
}

export function updateTableRule(sheetKey: string, patch: { updateFrequency?: number; skipFloors?: number; note?: string }): { ok: boolean; message: string } {
  if (!hasRuntimeTableData_ACU() || !currentJsonTableData_ACU?.[sheetKey]) {
    return { ok: false, message: '当前没有可编辑的聊天表格。' };
  }
  const target = currentJsonTableData_ACU[sheetKey];
  if (!target.updateConfig || typeof target.updateConfig !== 'object') {
    target.updateConfig = {};
  }
  if (patch.updateFrequency !== undefined) {
    target.updateConfig.updateFrequency = Math.max(0, Math.floor(Number(patch.updateFrequency) || 0));
  }
  if (patch.skipFloors !== undefined) {
    target.updateConfig.skipFloors = Math.max(0, Math.floor(Number(patch.skipFloors) || 0));
  }
  if (patch.note !== undefined) {
    if (!target.sourceData || typeof target.sourceData !== 'object') target.sourceData = {};
    target.sourceData.note = patch.note;
  }
  return { ok: true, message: '本表规则已更新（仅影响当前聊天）。' };
}

export function updateGlobalUpdateDefaults(patch: {
  autoUpdateFrequency?: number;
  skipUpdateFloors?: number;
  manualUpdateBatchSize?: number;
  manualUpdateContextDepth?: number;
}): { ok: boolean; message: string } {
  if (patch.autoUpdateFrequency !== undefined) {
    settings_ACU.autoUpdateFrequency = Math.max(1, Math.floor(Number(patch.autoUpdateFrequency) || 1));
  }
  if (patch.skipUpdateFloors !== undefined) {
    settings_ACU.skipUpdateFloors = Math.max(0, Math.floor(Number(patch.skipUpdateFloors) || 0));
  }
  if (patch.manualUpdateBatchSize !== undefined) {
    settings_ACU.manualUpdateBatchSize = Math.max(1, Math.floor(Number(patch.manualUpdateBatchSize) || 1));
  }
  if (patch.manualUpdateContextDepth !== undefined) {
    settings_ACU.manualUpdateContextDepth = Math.max(0, Math.floor(Number(patch.manualUpdateContextDepth) || 0));
  }
  const res = saveSettings_ACU();
  if (!res.saved) {
    return { ok: false, message: res.error || '全局默认规则保存失败。' };
  }
  return { ok: true, message: '全局默认更新规则已保存。' };
}

export function readStorageDiagnostics(): { mode: string; health: string } {
  try {
    const mode = isSqliteMode() ? 'sqlite' : 'legacy';
    const health = getStorageRuntimeHealth_ACU();
    return { mode, health: JSON.stringify(health) };
  } catch (error) {
    return { mode: 'unknown', health: error instanceof Error ? error.message : String(error) };
  }
}

export async function runReadOnlySql(query: string): Promise<{ ok: boolean; output: string }> {
  const sql = query.trim();
  if (!sql) return { ok: false, output: '请输入 SQL 查询语句。' };
  if (!/^(select|pragma|with|explain)\b/i.test(sql)) {
    return { ok: false, output: '为保护数据安全，控制台仅允许只读查询（SELECT / PRAGMA / WITH / EXPLAIN）。' };
  }
  const provider = getActiveStorageProvider();
  if (!provider || typeof provider.executeQuery !== 'function') {
    return { ok: false, output: '当前存储运行时未就绪或非 SQLite 模式。' };
  }
  try {
    const result = await provider.executeQuery(sql);
    return { ok: true, output: JSON.stringify(result, null, 2) };
  } catch (error) {
    return { ok: false, output: error instanceof Error ? error.message : String(error) };
  }
}
