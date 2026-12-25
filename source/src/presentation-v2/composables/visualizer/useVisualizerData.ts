import { ref } from 'vue';
import {
  allocateStableSheetKeys,
  canonicalizeDisplayName,
  resolvePhysicalTableName,
} from '../../../core/sheet-identity';
import { generateFallbackDDL } from '../../../core/sql-ddl';
import { createEmptySheet, getSortedSheets, type TableCatalog } from '../../../core/table-model';
import { getLockScopeKey, resolveLockStateForSheet } from '../../../domain/table/table-lock-manager';
import { getUiBridge, getUiLogger } from '../../../ui-bridge/runtime-context';
import { readVisualizerSourceRevision } from '../../../ui-bridge/v3-facades';
import { useToastStore } from '../../stores/toast-store';
import { useVisualizerStore, type VisualizerLockDraft } from '../../stores/visualizer-store';

function hasSheetData(data: unknown): boolean {
  return !!data && typeof data === 'object' && Object.keys(data).some(key => key.startsWith('sheet_'));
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

function buildLockDrafts(orderedKeys: string[], catalog: TableCatalog): Record<string, VisualizerLockDraft> {
  const bridge = getUiBridge();
  const profile = bridge?.runtime.services.settings.getActiveProfile();
  const scopeKey = getLockScopeKey(
    bridge?.runtime.services.host.getChatId(),
    bridge?.runtime.services.settings.getActiveIsolationCode() ?? '',
  );
  const bucketMap = profile?.tableUpdateLocks[scopeKey] ?? {};
  const specialLocks = profile?.specialIndexLocks ?? {};
  // Canonical two-level read (`specialIndexLocks[scopeKey][sheetKey]`) with
  // the legacy flat layer (`specialIndexLocks[sheetKey]`) as fallback. The
  // scoped entry wins per sheet — mirroring
  // `resolveSpecialIndexLocksForScope` in the table domain — so the badge
  // in the editor always matches the lock actually enforced.
  const scopedSpecialLocks =
    specialLocks[scopeKey] && typeof specialLocks[scopeKey] === 'object' && !Array.isArray(specialLocks[scopeKey])
      ? (specialLocks[scopeKey] as Record<string, unknown>)
      : null;
  const readSpecialIndexLocked = (sheetKey: string): boolean => {
    const scoped = scopedSpecialLocks?.[sheetKey];
    if (typeof scoped === 'boolean') return scoped;
    return specialLocks[sheetKey] !== false;
  };

  const drafts: Record<string, VisualizerLockDraft> = {};
  for (const key of orderedKeys) {
    const entry = catalog[key];
    if (!entry || typeof entry !== 'object' || !('content' in entry)) continue;
    const bucket = bucketMap[key];
    if (bucket) {
      const resolved = resolveLockStateForSheet(bucket, entry);
      drafts[key] = {
        rows: [...resolved.rows],
        cols: [...resolved.cols],
        cells: [...resolved.cellIndices],
        specialIndexLocked: readSpecialIndexLocked(key),
      };
    } else {
      drafts[key] = {
        rows: [],
        cols: [],
        cells: [],
        specialIndexLocked: readSpecialIndexLocked(key),
      };
    }
  }
  return drafts;
}

function createDefaultSheet(key: string, name: string): Record<string, unknown> {
  const headers = ['row_id', '列1', '列2'];
  const physicalName = resolvePhysicalTableName(name, key);
  const ddl = generateFallbackDDL(physicalName, headers, name);
  const sheet = createEmptySheet({
    uid: key,
    name,
    headers,
    orderNo: 999999,
    ddl,
  });
  return {
    ...sheet,
    domain: 'chat',
    type: 'dynamic',
    enable: true,
    required: false,
    sourceData: {
      ...sheet.sourceData,
      note: '新表格说明',
    },
  };
}

export function useVisualizerData() {
  const visualizer = useVisualizerStore();
  const toastStore = useToastStore();
  const logger = getUiLogger();
  const templatePresetLabel = ref('');

  function refreshTemplatePresetLabel(): void {
    const bridge = getUiBridge();
    if (!bridge) {
      templatePresetLabel.value = '当前生效模板预设';
      return;
    }
    const settings = bridge.runtime.services.settings;
    const profile = settings.getActiveProfile();
    const chatId = bridge.runtime.services.host.getChatId() ?? '';
    const rawOverrides = profile.sections.chatTemplateOverrides;
    const overrides =
      rawOverrides && typeof rawOverrides === 'object' && !Array.isArray(rawOverrides)
        ? (rawOverrides as Record<string, unknown>)
        : null;
    if (chatId && overrides && Object.prototype.hasOwnProperty.call(overrides, chatId)) {
      const overrideName = String(overrides[chatId] ?? '').trim();
      templatePresetLabel.value = `${overrideName || '默认预设'}（当前聊天）`;
      return;
    }
    const name = profile.activeTemplatePresetName.trim();
    templatePresetLabel.value = `${name || '默认预设'}（全局）`;
  }

  async function loadFromCurrentContext(): Promise<boolean> {
    const contextKey = currentVisualizerContextKey();
    visualizer.setLoading(true);
    refreshTemplatePresetLabel();

    try {
      const bridge = getUiBridge();
      if (!bridge) {
        visualizer.loadSnapshot({ mate: { type: 'chatSheets', version: 1 } }, [], contextKey, readVisualizerSourceRevision());
        visualizer.loadLockDrafts({});
        return true;
      }

      let catalog = bridge.runtime.services.table.getCatalog();
      if (!catalog || !hasSheetData(catalog)) {
        const session = await bridge.runtime.services.table.loadChatSession();
        if (currentVisualizerContextKey() !== contextKey) return false;
        catalog = session.catalog;
      }

      if (!catalog || !hasSheetData(catalog)) {
        visualizer.loadSnapshot({ mate: { type: 'chatSheets', version: 1 } }, [], contextKey, readVisualizerSourceRevision());
        visualizer.loadLockDrafts({});
        return true;
      }

      const orderedKeys = getSortedSheets(catalog).map(entry => entry.sheetKey);
      if (currentVisualizerContextKey() !== contextKey) return false;
      visualizer.loadSnapshot(cloneData(catalog) as Record<string, unknown>, orderedKeys, contextKey, readVisualizerSourceRevision());
      visualizer.loadLockDrafts(buildLockDrafts(orderedKeys, catalog));
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : '数据库编辑器载入失败。';
      visualizer.setLoadError(message);
      logger.warn('[UDB-V3 Visualizer] load failed:', error);
      toastStore.warning(message, { muteable: false });
      return false;
    }
  }

  async function forceReloadFromCurrentContext(): Promise<boolean> {
    const loaded = await loadFromCurrentContext();
    if (loaded) toastStore.info('已重新载入当前聊天的数据。');
    return loaded;
  }

  function addSheet(name: string): void {
    const normalizedName = String(name || '').trim();
    if (!normalizedName) return;
    const existingSheets = Object.entries(visualizer.tempData || {})
      .filter(([key, sheet]) => key.startsWith('sheet_') && !!sheet)
      .map(([sheetKey, sheet]: [string, any]) => ({ sheetKey, canonicalName: String(sheet.name ?? '') }));
    if (existingSheets.some(sheet => canonicalizeDisplayName(sheet.canonicalName) === canonicalizeDisplayName(normalizedName))) {
      toastStore.warning(`表名「${normalizedName}」与现有表重复，已拒绝新增。`, { muteable: false });
      return;
    }
    const allocation = allocateStableSheetKeys([normalizedName], { existing: existingSheets });
    if (allocation.diagnostics.length > 0 || !allocation.keys[0]) {
      toastStore.warning(`无法为表「${normalizedName}」生成稳定 key。`, { muteable: false });
      return;
    }
    const key = allocation.keys[0];
    visualizer.addSheet(key, createDefaultSheet(key, normalizedName));
  }

  function deleteSheet(key: string): void {
    visualizer.deleteSheet(key);
  }

  return {
    templatePresetLabel,
    loadFromCurrentContext,
    forceReloadFromCurrentContext,
    addSheet,
    deleteSheet,
  };
}
