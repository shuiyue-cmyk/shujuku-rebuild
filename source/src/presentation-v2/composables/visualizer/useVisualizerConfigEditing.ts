import { computed } from 'vue';
import {
  canonicalizeDisplayName,
  resolvePhysicalTableName,
} from '../../../core/sheet-identity';
import {
  generateFallbackDDL,
  parseDDLColumnInfos,
  parseDDLColumnNames,
} from '../../../core/sql-ddl';
import type { PlacementConfig, TableSheet } from '../../../core/table-model';
import {
  applySummaryIndexSequence,
  getSummaryIndexColumnIndex,
  isSummaryOrChronicleSheet,
} from '../../../domain/table/summary-timeline';
import { getUiBridge, readSectionFromSettings } from '../../../ui-bridge/runtime-context';
import { getSheetColumnProjection } from '../../../ui-bridge/v3-facades';
import { useToastStore } from '../../stores/toast-store';
import { useVisualizerStore } from '../../stores/visualizer-store';
import { persistedSheetNameForOverrides_ACU } from './table-api-preset-rename';

type SourceDataKey = 'note' | 'initNode' | 'insertNode' | 'updateNode' | 'deleteNode' | 'ddl';
type UpdateConfigKey = 'contextDepth' | 'updateFrequency' | 'batchSize' | 'groupId' | 'skipFloors' | 'sendLatestRows' | 'sendRowsSqlTemplate';
type PlacementKey = 'entryPlacement' | 'extraIndexPlacement' | 'fixedEntryPlacement' | 'fixedIndexPlacement';
type GlobalPlacementKey = 'readableEntryPlacement' | 'wrapperPlacement';
type ExtraIndexMode = 'both' | 'index_only';

export interface VisualizerPlacementDraft {
  position: string;
  depth: number;
  order: number;
}

const DEFAULT_PLACEMENT: PlacementConfig = {
  position: 'at_depth_as_system',
  depth: 2,
  order: 10000,
};

const VALID_POSITIONS = new Set([
  'at_depth_as_system',
  'before_character_definition',
  'after_character_definition',
]);

function intValue(value: unknown, fallback = -1): number {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function stringValue(value: unknown): string {
  return String(value ?? '');
}

function normalizePosition(value: unknown, fallback = 'at_depth_as_system'): string {
  const raw = String(value ?? '').trim();
  return VALID_POSITIONS.has(raw) ? raw : fallback;
}

function normalizePlacement(value: unknown, fallback: PlacementConfig = DEFAULT_PLACEMENT): VisualizerPlacementDraft {
  const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  return {
    position: normalizePosition(record.position, fallback.position),
    depth: Number.isFinite(Number(record.depth)) ? Math.trunc(Number(record.depth)) : fallback.depth,
    order: Number.isFinite(Number(record.order)) ? Math.trunc(Number(record.order)) : fallback.order,
  };
}

function ensureSheetContent(sheet: any): any[][] {
  if (!Array.isArray(sheet.content)) sheet.content = [['row_id', '列1']];
  if (!Array.isArray(sheet.content[0])) sheet.content[0] = ['row_id', '列1'];
  return sheet.content;
}

function ensureEditableExportConfig(sheet: any): any {
  if (!sheet || typeof sheet !== 'object') return {};
  if (!sheet.exportConfig || typeof sheet.exportConfig !== 'object') sheet.exportConfig = {};
  const target = sheet.exportConfig;
  if (typeof target.enabled !== 'boolean') target.enabled = false;
  if (typeof target.splitByRow !== 'boolean') target.splitByRow = false;
  if (typeof target.entryName !== 'string') target.entryName = stringValue(sheet.name || sheet.uid);
  if (typeof target.entryType !== 'string') target.entryType = 'constant';
  if (typeof target.keywords !== 'string') target.keywords = '';
  if (typeof target.preventRecursion !== 'boolean') target.preventRecursion = true;
  if (typeof target.injectionTemplate !== 'string') target.injectionTemplate = '';
  if (typeof target.extraIndexEnabled !== 'boolean') target.extraIndexEnabled = false;
  if (typeof target.extraIndexEntryName !== 'string') target.extraIndexEntryName = `${target.entryName}-索引`;
  if (!Array.isArray(target.extraIndexColumns)) target.extraIndexColumns = [];
  if (!target.extraIndexColumnModes || typeof target.extraIndexColumnModes !== 'object') target.extraIndexColumnModes = {};
  if (typeof target.extraIndexInjectionTemplate !== 'string') target.extraIndexInjectionTemplate = '';
  target.entryPlacement = normalizePlacement(target.entryPlacement);
  target.extraIndexPlacement = normalizePlacement(target.extraIndexPlacement);
  target.fixedEntryPlacement = normalizePlacement(target.fixedEntryPlacement);
  target.fixedIndexPlacement = normalizePlacement(target.fixedIndexPlacement);
  return target;
}

function validateDdlAgainstHeaders(ddl: string, headers: readonly unknown[]): { valid: boolean; message: string } {
  const trimmed = ddl.trim();
  if (!trimmed) return { valid: false, message: 'DDL 为空。' };
  const cols = parseDDLColumnInfos(trimmed);
  if (cols.length === 0) return { valid: false, message: 'DDL 中未解析到列定义。' };
  if (cols.length !== headers.length) {
    return {
      valid: false,
      message: `DDL 列数（${cols.length}）与表头列数（${headers.length}）不一致。`,
    };
  }
  return { valid: true, message: 'DDL 与表头匹配。' };
}

function rebuildDdlFromHeaders(sheet: any, sheetKey: string | null): string | null {
  try {
    const headers = ensureSheetContent(sheet)[0] as Array<string | number | null | undefined>;
    const name = stringValue(sheet.name || sheetKey || 'table');
    const physicalName = resolvePhysicalTableName(name, sheetKey || 'sheet_table');
    return generateFallbackDDL(physicalName, headers, name);
  } catch {
    return null;
  }
}

function renameExtraIndexColumn(sheet: any, previousName: string, nextName: string): void {
  const config = sheet?.exportConfig;
  if (!config || typeof config !== 'object' || !previousName || previousName === nextName) return;
  if (Array.isArray(config.extraIndexColumns) && config.extraIndexColumns.includes(previousName)) {
    const renamed = config.extraIndexColumns.map((col: unknown) => (col === previousName ? nextName : col));
    config.extraIndexColumns = [...new Set(renamed)];
  }
  const modes = config.extraIndexColumnModes;
  if (modes && typeof modes === 'object' && Object.prototype.hasOwnProperty.call(modes, previousName)) {
    const nextModes = { ...modes };
    if (!Object.prototype.hasOwnProperty.call(nextModes, nextName)) nextModes[nextName] = nextModes[previousName];
    delete nextModes[previousName];
    config.extraIndexColumnModes = nextModes;
  }
}

function isSummaryName(name: string): boolean {
  return /纪要|总结|summary|chronicle/i.test(name);
}

function isOutlineName(name: string): boolean {
  return /大纲|outline/i.test(name);
}

function isImportantPersonsName(name: string): boolean {
  return /重要人物|人物|characters?/i.test(name);
}

function readTableApiOverrides(): Record<string, string> {
  const raw = readSectionFromSettings<unknown>('tableApiPresetOverridesByName', undefined);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return raw as Record<string, string>;
}

export function useVisualizerConfigEditing() {
  const visualizer = useVisualizerStore();
  const toastStore = useToastStore();

  const isSQLite = computed(() => Boolean(getUiBridge()?.runtime.services.table.isSqlReadReady()));
  const currentSheet = computed(() => visualizer.currentSheet);
  const headers = computed<string[]>(() => {
    const headerRow = Array.isArray(currentSheet.value?.content?.[0])
      ? currentSheet.value.content[0]
      : [];
    return headerRow.slice(1).map((item: unknown, index: number) => stringValue(item || `字段 ${index + 1}`));
  });
  const visibleColumnEntries = computed(() => {
    const sheet = currentSheet.value;
    if (!sheet) return [];
    try {
      return getSheetColumnProjection(sheet as TableSheet).visibleColumns
        .filter(column => column.sourceIndex > 0)
        .map(column => ({ header: column.header, columnIndex: column.sourceIndex - 1 }));
    } catch {
      return headers.value.map((header, columnIndex) => ({ header, columnIndex }));
    }
  });

  const exportConfig = computed(() =>
    currentSheet.value ? ensureEditableExportConfig(currentSheet.value) : null,
  );

  const fixedConfigEnabled = computed(() => {
    const name = stringValue(currentSheet.value?.name).trim();
    return isSummaryName(name) || isOutlineName(name) || isImportantPersonsName(name);
  });

  const importantPersonsFixedIndexEnabled = computed(() =>
    isImportantPersonsName(stringValue(currentSheet.value?.name)),
  );

  const specialIndex = computed(() => {
    const sheet = currentSheet.value as TableSheet | null;
    const key = visualizer.currentSheetKey;
    const enabled = Boolean(sheet && isSummaryOrChronicleSheet(sheet));
    const index = enabled && sheet ? Math.max(-1, getSummaryIndexColumnIndex(sheet) - 1) : -1;
    return {
      enabled,
      index,
      header: index >= 0 ? stringValue(headers.value[index]) : '',
      locked: enabled && key ? visualizer.isSpecialIndexLocked(key) : false,
    };
  });

  const apiPresetOptions = computed(() => {
    const bridge = getUiBridge();
    const presets = bridge ? bridge.runtime.services.settings.listApiPresets() : [];
    return [
      { value: '', label: '使用填表整体 API 配置' },
      ...presets.map(preset => ({ value: preset.name, label: preset.name })),
    ];
  });

  const currentTableApiPreset = computed(() => {
    const sheetName = persistedSheetNameForOverrides_ACU(
      visualizer.templateBaseData,
      visualizer.currentSheetKey,
      currentSheet.value?.name,
    );
    if (!sheetName) return '';
    return stringValue(readTableApiOverrides()[sheetName]).trim();
  });

  const globalConfig = computed(() => {
    const mate = visualizer.tempData?.mate;
    const raw = mate && typeof mate === 'object' ? (mate as Record<string, unknown>).globalInjectionConfig : null;
    const cfg = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    return {
      readableEntryPlacement: normalizePlacement(cfg.readableEntryPlacement),
      wrapperPlacement: normalizePlacement(cfg.wrapperPlacement),
    };
  });

  const placementOptions = [
    { value: 'at_depth_as_system', label: '系统深度' },
    { value: 'before_character_definition', label: '角色定义前' },
    { value: 'after_character_definition', label: '角色定义后' },
  ];

  const entryTypeOptions = [
    { value: 'constant', label: '常量条目' },
    { value: 'keyword', label: '关键词触发条目' },
  ];

  const extraIndexModeOptions = [
    { value: 'both', label: '原条目和索引条目都保留' },
    { value: 'index_only', label: '仅放到索引条目' },
  ];

  function markDirty(): void {
    visualizer.setDirty(true);
  }

  function withSheet(mutator: (sheet: any) => void): void {
    const sheet = currentSheet.value;
    if (!sheet) return;
    if (visualizer.isSaving) throw new Error('正在保存，请稍后再编辑。');
    mutator(sheet);
    markDirty();
  }

  function withExportConfig(mutator: (config: any, sheet: any) => void): void {
    withSheet(sheet => {
      const config = ensureEditableExportConfig(sheet);
      mutator(config, sheet);
    });
  }

  function renameSheet(value: string | number): void {
    const nextName = stringValue(value).trim();
    if (!nextName) return;
    const nextCanonicalForCheck = canonicalizeDisplayName(nextName);
    const currentKey = visualizer.currentSheetKey;
    const collides = Object.entries(visualizer.tempData || {}).some(([key, other]: [string, any]) => (
      key !== currentKey
      && key.startsWith('sheet_')
      && !!other
      && canonicalizeDisplayName(stringValue(other.name)) === nextCanonicalForCheck
    ));
    if (collides) {
      toastStore.warning(`表名「${nextName}」与现有表重复，已拒绝改名。`, { muteable: false });
      return;
    }
    withSheet(sheet => {
      const previousName = stringValue(sheet.name).trim();
      sheet.name = nextName;
      const previousCanonical = canonicalizeDisplayName(previousName);
      const nextCanonical = canonicalizeDisplayName(nextName);
      if (previousCanonical && previousCanonical !== nextCanonical) {
        if (!sheet.sourceData || typeof sheet.sourceData !== 'object' || Array.isArray(sheet.sourceData)) {
          sheet.sourceData = {};
        }
        const existingAliases = Array.isArray(sheet.sourceData.tableAliases) ? sheet.sourceData.tableAliases : [];
        const seen = new Set<string>();
        const merged = [...existingAliases.map((alias: unknown) => String(alias ?? '').trim()), previousName]
          .filter(alias => {
            const canonical = canonicalizeDisplayName(alias);
            if (!canonical || canonical === nextCanonical || seen.has(canonical)) return false;
            seen.add(canonical);
            return true;
          });
        if (merged.length > 0) sheet.sourceData.tableAliases = merged;
        else delete sheet.sourceData.tableAliases;
      }
      const config = ensureEditableExportConfig(sheet);
      if (!config.entryName || config.entryName === previousName) config.entryName = nextName;
      if (!config.extraIndexEntryName || config.extraIndexEntryName === `${previousName}-索引`) {
        config.extraIndexEntryName = `${nextName}-索引`;
      }
    });
  }

  function updateHeader(index: number, value: string | number): void {
    withSheet(sheet => {
      const content = ensureSheetContent(sheet);
      const headerIndex = Math.trunc(index) + 1;
      if (headerIndex < 1) return;
      const previousHeader = stringValue(content[0][headerIndex]);
      const nextHeader = stringValue(value);
      content[0][headerIndex] = nextHeader;
      renameExtraIndexColumn(sheet, previousHeader, nextHeader);
      if (String(sheet.sourceData?.ddl || '').trim()) {
        const ddlColumns = parseDDLColumnNames(sheet.sourceData.ddl);
        if (ddlColumns[headerIndex]) {
          const rebuilt = rebuildDdlFromHeaders(sheet, visualizer.currentSheetKey);
          if (rebuilt) sheet.sourceData.ddl = rebuilt;
        }
      }
    });
  }

  function addColumn(name: string): void {
    const normalizedName = name.trim();
    if (!normalizedName) return;
    const sheet = currentSheet.value;
    if (!sheet) return;
    withSheet(current => {
      const content = ensureSheetContent(current);
      content[0].push(normalizedName);
      content.slice(1).forEach((row: unknown) => {
        if (Array.isArray(row)) row.push(null);
      });
      if (String(current.sourceData?.ddl || '').trim()) {
        const rebuilt = rebuildDdlFromHeaders(current, visualizer.currentSheetKey);
        if (rebuilt) current.sourceData.ddl = rebuilt;
      }
    });
  }

  function deleteColumn(index: number): void {
    const sheet = currentSheet.value;
    if (!sheet) return;
    const content = ensureSheetContent(sheet);
    const targetIndex = Math.trunc(index) + 1;
    if (targetIndex < 1 || targetIndex >= content[0].length) return;
    withSheet(current => {
      const currentContent = ensureSheetContent(current);
      currentContent.forEach((row: unknown) => {
        if (Array.isArray(row)) row.splice(targetIndex, 1);
      });
      if (String(current.sourceData?.ddl || '').trim()) {
        const rebuilt = rebuildDdlFromHeaders(current, visualizer.currentSheetKey);
        if (rebuilt) current.sourceData.ddl = rebuilt;
      }
    });
    visualizer.shiftLockDraftAfterDelete(visualizer.currentSheetKey, 'col', targetIndex - 1);
  }

  function updateUpdateConfig(key: UpdateConfigKey, value: string | number): void {
    withSheet(sheet => {
      if (!sheet.updateConfig || typeof sheet.updateConfig !== 'object') sheet.updateConfig = {};
      sheet.updateConfig.uiSentinel = -1;
      if (key === 'sendRowsSqlTemplate') {
        sheet.updateConfig[key] = stringValue(value);
      } else if (key === 'groupId') {
        // groupId is an untyped legacy extra: numeric input stays numeric,
        // but a non-numeric string group must not be coerced to -1 (which
        // would silently ungroup the sheet). sendLatestRows/sendRowsSqlTemplate
        // and every other updateConfig field are left untouched.
        const raw = stringValue(value).trim();
        const asNumber = raw === '' ? NaN : Number(raw);
        sheet.updateConfig[key] = Number.isFinite(asNumber) ? Math.trunc(asNumber) : (raw || -1);
      } else {
        sheet.updateConfig[key] = intValue(value, -1);
      }
    });
  }

  function updateSourceData(key: SourceDataKey, value: string): void {
    withSheet(sheet => {
      if (!sheet.sourceData || typeof sheet.sourceData !== 'object') sheet.sourceData = {};
      sheet.sourceData[key] = value;
    });
  }

  function validateDDL(): { valid: boolean; message: string } {
    const sheet = currentSheet.value;
    const headerRow = Array.isArray(sheet?.content?.[0]) ? sheet.content[0] : [];
    return validateDdlAgainstHeaders(stringValue(sheet?.sourceData?.ddl), headerRow);
  }

  function setSpecialIndexLock(enabled: boolean): void {
    const key = visualizer.currentSheetKey;
    const info = specialIndex.value;
    if (!key || !info.enabled) return;
    visualizer.applyLockChangesToDraft([{ sheetKey: key, specialIndexLocked: enabled === true }]);
    if (enabled === true && currentSheet.value) {
      const result = applySummaryIndexSequence(currentSheet.value as TableSheet, { locked: true });
      if (result.reassignedCount > 0) {
        currentSheet.value.content = result.sheet.content;
        markDirty();
      }
    }
  }

  function setTableApiPreset(value: string): void {
    const bridge = getUiBridge();
    if (!bridge) return;
    if (visualizer.isSaving) throw new Error('正在保存，请稍后再编辑。');
    const sheetName = persistedSheetNameForOverrides_ACU(
      visualizer.templateBaseData,
      visualizer.currentSheetKey,
      currentSheet.value?.name,
    );
    if (!sheetName) return;
    const settings = bridge.runtime.services.settings;
    const activeCode = settings.getActiveIsolationCode();
    const preset = stringValue(value).trim();
    void settings.withWrite(draft => {
      const profile = draft.profiles[activeCode];
      if (!profile) return;
      const raw = profile.sections.tableApiPresetOverridesByName;
      const next = raw && typeof raw === 'object' && !Array.isArray(raw)
        ? { ...(raw as Record<string, string>) }
        : {};
      if (preset) next[sheetName] = preset;
      else delete next[sheetName];
      profile.sections.tableApiPresetOverridesByName = next;
    }).then(result => {
      if (!result.ok) {
        toastStore.error(
          `表级 API 预设保存失败：${result.error || '设置写入失败。'}`,
          { muteable: false },
        );
      }
    }).catch(() => {
      toastStore.error('表级 API 预设保存失败：设置写入异常。', { muteable: false });
    });
  }

  function updateExportConfig(key: string, value: unknown): void {
    withExportConfig(config => {
      config[key] = value;
    });
  }

  function getPlacement(key: PlacementKey): VisualizerPlacementDraft {
    const config = exportConfig.value || {};
    return normalizePlacement(config[key]);
  }

  function updatePlacement(key: PlacementKey, field: keyof VisualizerPlacementDraft, value: string | number): void {
    withExportConfig(config => {
      const current = normalizePlacement(config[key]);
      config[key] = normalizePlacement({
        ...current,
        [field]: field === 'position'
          ? normalizePosition(value, current.position)
          : intValue(value, current[field]),
      }, current);
    });
  }

  function setExtraIndexColumn(column: string, enabled: boolean): void {
    withExportConfig(config => {
      const header = stringValue(column);
      const columns = Array.isArray(config.extraIndexColumns) ? [...config.extraIndexColumns] : [];
      const modes = config.extraIndexColumnModes && typeof config.extraIndexColumnModes === 'object'
        ? { ...config.extraIndexColumnModes }
        : {};
      if (enabled && !columns.includes(header)) columns.push(header);
      if (!enabled) {
        const index = columns.indexOf(header);
        if (index !== -1) columns.splice(index, 1);
        delete modes[header];
      } else if (!modes[header]) {
        modes[header] = 'both';
      }
      config.extraIndexColumns = columns;
      config.extraIndexColumnModes = modes;
    });
  }

  function setExtraIndexColumnMode(column: string, mode: ExtraIndexMode): void {
    withExportConfig(config => {
      const header = stringValue(column);
      const columns = Array.isArray(config.extraIndexColumns) ? [...config.extraIndexColumns] : [];
      if (!columns.includes(header)) columns.push(header);
      config.extraIndexColumns = columns;
      config.extraIndexColumnModes = {
        ...(config.extraIndexColumnModes && typeof config.extraIndexColumnModes === 'object'
          ? config.extraIndexColumnModes
          : {}),
        [header]: mode === 'index_only' ? 'index_only' : 'both',
      };
    });
  }

  function getGlobalPlacement(key: GlobalPlacementKey): VisualizerPlacementDraft {
    return normalizePlacement(globalConfig.value[key]);
  }

  function updateGlobalPlacement(
    key: GlobalPlacementKey,
    field: keyof VisualizerPlacementDraft,
    value: string | number,
  ): void {
    if (!visualizer.tempData) return;
    if (visualizer.isSaving) throw new Error('正在保存，请稍后再编辑。');
    const current = getGlobalPlacement(key);
    const next = normalizePlacement({
      ...current,
      [field]: field === 'position'
        ? normalizePosition(value, current.position)
        : intValue(value, current[field]),
    }, current);
    if (!visualizer.tempData.mate || typeof visualizer.tempData.mate !== 'object') {
      visualizer.tempData.mate = { type: 'chatSheets', version: 1 };
    }
    const mate = visualizer.tempData.mate as Record<string, unknown>;
    const existing = mate.globalInjectionConfig && typeof mate.globalInjectionConfig === 'object'
      ? { ...(mate.globalInjectionConfig as Record<string, unknown>) }
      : { readableEntryPlacement: { ...DEFAULT_PLACEMENT }, wrapperPlacement: { ...DEFAULT_PLACEMENT } };
    existing[key] = next;
    mate.globalInjectionConfig = existing;
    markDirty();
  }

  return {
    isSQLite,
    currentSheet,
    headers,
    visibleColumnEntries,
    exportConfig,
    fixedConfigEnabled,
    importantPersonsFixedIndexEnabled,
    specialIndex,
    apiPresetOptions,
    currentTableApiPreset,
    globalConfig,
    placementOptions,
    entryTypeOptions,
    extraIndexModeOptions,
    renameSheet,
    updateHeader,
    addColumn,
    deleteColumn,
    updateUpdateConfig,
    updateSourceData,
    validateDDL,
    setSpecialIndexLock,
    setTableApiPreset,
    updateExportConfig,
    getPlacement,
    updatePlacement,
    setExtraIndexColumn,
    setExtraIndexColumnMode,
    getGlobalPlacement,
    updateGlobalPlacement,
  };
}
