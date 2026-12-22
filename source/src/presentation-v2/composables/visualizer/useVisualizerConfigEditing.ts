import { computed } from 'vue';
import {
  appendDDLColumn_ACU,
  getSheetColumnProjection_ACU,
  validateDDLTextAgainstHeaders_ACU,
  parseDDLColumnNames,
  removeDDLColumnAtIndex_ACU,
  updateDDLColumnComment,
} from '../../../services/ui-bridge/core-bridge';
import { isSummaryOrOutlineTable_ACU } from '../../../services/ui-bridge/core-bridge';
import { canonicalizeDisplayName_ACU } from '../../../services/ui-bridge/core-bridge';
import { settings_ACU } from '../../../services/ui-bridge/runtime-settings-bridge';
import {
  applySummaryIndexSequenceToTable_ACU,
  getSummaryIndexColumnIndex_ACU,
} from '../../../services/ui-bridge/runtime-settings-bridge';
import { saveSettings_ACU } from '../../../services/ui-bridge/runtime-settings-bridge';
import { isSqliteMode } from '../../../services/ui-bridge/table-viz-bridge';
import {
  DEFAULT_ENTRY_PLACEMENT_ACU,
  DEFAULT_EXTRA_INDEX_PLACEMENT_ACU,
  buildDefaultGlobalInjectionConfig_ACU,
  ensureExportConfigDefaults_ACU,
  getFixedPlacementDefaultsForTable_ACU,
  getGlobalInjectionConfigFromData_ACU,
  isImportantPersonsTableName_ACU,
  isOutlineTableName_ACU,
  isSummaryTableName_ACU,
  normalizeLorebookPosition_ACU,
  normalizePlacementConfig_ACU,
} from '../../../services/ui-bridge/worldbook-bridge';
import { assertVisualizerDataOpsEditable_ACU, recordVisualizerCellUpdate_ACU } from '../../../services/ui-bridge/table-viz-bridge';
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

function intValue(value: unknown, fallback = -1): number {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function stringValue(value: unknown): string {
  return String(value ?? '');
}

function ensureSheetContent(sheet: any): any[][] {
  if (!Array.isArray(sheet.content)) sheet.content = [[null, '列1']];
  if (!Array.isArray(sheet.content[0])) sheet.content[0] = [null, '列1'];
  return sheet.content;
}

function clonePlacement(value: any, fallback: any): VisualizerPlacementDraft {
  const normalized = normalizePlacementConfig_ACU(value, fallback);
  return {
    position: normalized.position,
    depth: normalized.depth,
    order: normalized.order,
  };
}

function getPlacementFallback(key: PlacementKey, tableName: string): VisualizerPlacementDraft {
  const fixedDefaults = getFixedPlacementDefaultsForTable_ACU(tableName);
  const fallback = key === 'extraIndexPlacement'
    ? DEFAULT_EXTRA_INDEX_PLACEMENT_ACU
    : key === 'fixedEntryPlacement'
      ? fixedDefaults.entry
      : key === 'fixedIndexPlacement'
        ? fixedDefaults.index
        : DEFAULT_ENTRY_PLACEMENT_ACU;
  return clonePlacement(fallback, fallback);
}

function ensureEditableExportConfig(sheet: any): any {
  if (!sheet || typeof sheet !== 'object') return {};
  if (!sheet.exportConfig || typeof sheet.exportConfig !== 'object') sheet.exportConfig = {};
  const target = sheet.exportConfig;
  const normalized = ensureExportConfigDefaults_ACU(target, sheet.name || sheet.uid || '');
  Object.keys(normalized).forEach(key => {
    target[key] = normalized[key];
  });
  return target;
}

/**
 * 额外索引列按表头名匹配（extraIndexColumns / extraIndexColumnModes），
 * 改列名时同步过去，否则该列从额外索引里静默消失。
 */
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

export function useVisualizerConfigEditing() {
  const visualizer = useVisualizerStore();
  const toastStore = useToastStore();

  const isSQLite = computed(() => isSqliteMode());
  const currentSheet = computed(() => visualizer.currentSheet);
  const headers = computed<string[]>(() => {
    const headerRow = Array.isArray(currentSheet.value?.content?.[0])
      ? currentSheet.value.content[0]
      : [];
    return headerRow.slice(1).map((item: any, index: number) => stringValue(item || `字段 ${index + 1}`));
  });
  const visibleColumnEntries = computed(() => {
    const sheet = currentSheet.value;
    if (!sheet) return [];
    return getSheetColumnProjection_ACU(sheet).visibleColumns
      .filter(column => column.sourceIndex > 0)
      .map(column => ({ header: column.header, columnIndex: column.sourceIndex - 1 }));
  });

  const exportConfig = computed(() =>
    currentSheet.value
      ? ensureExportConfigDefaults_ACU(
        currentSheet.value.exportConfig,
        currentSheet.value.name || currentSheet.value.uid || '',
      )
      : null,
  );

  const fixedConfigEnabled = computed(() => {
    const name = stringValue(currentSheet.value?.name).trim();
    return isSummaryTableName_ACU(name) || isOutlineTableName_ACU(name) || isImportantPersonsTableName_ACU(name);
  });

  const importantPersonsFixedIndexEnabled = computed(() =>
    isImportantPersonsTableName_ACU(stringValue(currentSheet.value?.name)),
  );

  const specialIndex = computed(() => {
    const sheet = currentSheet.value;
    const key = visualizer.currentSheetKey;
    const enabled = !!sheet?.name && isSummaryOrOutlineTable_ACU(stringValue(sheet.name));
    const index = enabled ? getSummaryIndexColumnIndex_ACU(sheet) : -1;
    return {
      enabled,
      index,
      header: index >= 0 ? stringValue(headers.value[index]) : '',
      locked: enabled && key ? visualizer.isSpecialIndexLocked(key) : false,
    };
  });

  const apiPresetOptions = computed(() => [
    { value: '', label: '使用填表整体 API 配置' },
    ...(Array.isArray(settings_ACU.apiPresets) ? settings_ACU.apiPresets : [])
      .map((preset: any) => stringValue(preset?.name).trim())
      .filter(Boolean)
      .map((name: string) => ({ value: name, label: name })),
  ]);

  const currentTableApiPreset = computed(() => {
    // 覆盖按已保存的表名读写，草稿改名在模板保存成功后才迁移
    const sheetName = persistedSheetNameForOverrides_ACU(visualizer.templateBaseData, visualizer.currentSheetKey, currentSheet.value?.name);
    if (!sheetName || !settings_ACU.tableApiPresetOverridesByName) return '';
    return stringValue(settings_ACU.tableApiPresetOverridesByName[sheetName]).trim();
  });

  const globalConfig = computed(() =>
    visualizer.tempData
      ? getGlobalInjectionConfigFromData_ACU(visualizer.tempData, { ensureWriteBack: true })
      : getGlobalInjectionConfigFromData_ACU({}, { ensureWriteBack: false }),
  );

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
    assertVisualizerDataOpsEditable_ACU(visualizer);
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
    // 与新增表同款查重：改成另一张表的现有名会被放行提交，之后协调器按「表名规范化重复」拦死一切模板操作。
    const nextCanonicalForCheck = canonicalizeDisplayName_ACU(nextName);
    const currentKey = visualizer.currentSheetKey;
    const collides = Object.entries(visualizer.tempData || {}).some(([key, other]: [string, any]) => (
      key !== currentKey
      && key.startsWith('sheet_')
      && !!other
      && canonicalizeDisplayName_ACU(stringValue(other.name)) === nextCanonicalForCheck
    ));
    if (collides) {
      toastStore.warning(`表名「${nextName}」与现有表重复，已拒绝改名。`, { muteable: false });
      return;
    }
    withSheet(sheet => {
      const previousName = stringValue(sheet.name).trim();
      sheet.name = nextName;
      // 表身份靠规范化显示名 + tableAliases 匹配：改名时自动把旧名累积进
      // 别名链，后续切模板（含切回仍用原名的模板）能按别名认回同一张表，数据继承。
      // 规则与协调器 accumulateTableAliases_ACU 一致：canonical 去重、剔除新当前名
      // （当前名本身参与精确匹配，自指别名无意义）、结果为空则删字段。
      const previousCanonical = canonicalizeDisplayName_ACU(previousName);
      const nextCanonical = canonicalizeDisplayName_ACU(nextName);
      if (previousCanonical && previousCanonical !== nextCanonical) {
        if (!sheet.sourceData || typeof sheet.sourceData !== 'object' || Array.isArray(sheet.sourceData)) {
          sheet.sourceData = {};
        }
        const existingAliases = Array.isArray(sheet.sourceData.tableAliases) ? sheet.sourceData.tableAliases : [];
        const seen = new Set<string>();
        const merged = [...existingAliases.map((alias: unknown) => String(alias ?? '').trim()), previousName]
          .filter(alias => {
            const canonical = canonicalizeDisplayName_ACU(alias);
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
      content[0][headerIndex] = stringValue(value);
      renameExtraIndexColumn(sheet, previousHeader, stringValue(value));
      if (String(sheet.sourceData?.ddl || '').trim()) {
        const ddlColumns = parseDDLColumnNames(sheet.sourceData.ddl);
        const ddlColumn = ddlColumns[headerIndex];
        if (ddlColumn && ddlColumn.toLowerCase() !== 'row_id') {
          sheet.sourceData.ddl = updateDDLColumnComment(sheet.sourceData.ddl, ddlColumn, stringValue(value));
        }
      }
    });
  }

  function addColumn(name: string): void {
    const normalizedName = name.trim();
    if (!normalizedName) return;
    const sheet = currentSheet.value;
    if (!sheet) return;
    // 与删除列同规格：有 DDL 时原子追加列定义，DDL 与表头不一致就不能保存模板
    let nextDDL: string | null = null;
    if (String(sheet.sourceData?.ddl || '').trim()) {
      const headers = ensureSheetContent(sheet)[0];
      const currentValidation = validateDDLTextAgainstHeaders_ACU(sheet.sourceData.ddl, headers);
      if (!currentValidation.valid) {
        toastStore.error(`新增列已拒绝：当前 DDL 与表头不一致：${currentValidation.message}`, { muteable: false });
        return;
      }
      try {
        nextDDL = appendDDLColumn_ACU(sheet.sourceData.ddl, normalizedName);
      } catch (error: any) {
        toastStore.error(`新增列已拒绝：${error?.message || String(error)}`, { muteable: false });
        return;
      }
    }
    withSheet(current => {
      const content = ensureSheetContent(current);
      if (nextDDL !== null) current.sourceData.ddl = nextDDL;
      content[0].push(normalizedName);
      content.slice(1).forEach((row: any) => {
        if (Array.isArray(row)) row.push(null);
      });
    });
  }

  function deleteColumn(index: number): void {
    const sheet = currentSheet.value;
    if (!sheet) return;
    assertVisualizerDataOpsEditable_ACU(visualizer);
    const content = ensureSheetContent(sheet);
    const targetIndex = Math.trunc(index) + 1;
    if (targetIndex < 1 || targetIndex >= content[0].length) return;

    let nextDDL: string | null = null;
    if (String(sheet.sourceData?.ddl || '').trim()) {
      const currentValidation = validateDDLTextAgainstHeaders_ACU(sheet.sourceData.ddl, content[0]);
      if (!currentValidation.valid) {
        toastStore.error(`删除列已拒绝：当前 DDL 与表头不一致：${currentValidation.message}`, { muteable: false });
        return;
      }
      try {
        nextDDL = removeDDLColumnAtIndex_ACU(sheet.sourceData.ddl, targetIndex);
      } catch (error: any) {
        toastStore.error(`删除列已拒绝：${error?.message || String(error)}`, { muteable: false });
        return;
      }
    }

    withSheet(current => {
      const currentContent = ensureSheetContent(current);
      if (nextDDL !== null) {
        if (!current.sourceData || typeof current.sourceData !== 'object') current.sourceData = {};
        current.sourceData.ddl = nextDDL;
      }
      currentContent.forEach((row: any) => {
        if (Array.isArray(row)) row.splice(targetIndex, 1);
      });
    });
    visualizer.shiftLockDraftAfterDelete(visualizer.currentSheetKey, 'col', targetIndex - 1);
  }

  function updateUpdateConfig(key: UpdateConfigKey, value: string | number): void {
    withSheet(sheet => {
      if (!sheet.updateConfig || typeof sheet.updateConfig !== 'object') sheet.updateConfig = {};
      sheet.updateConfig.uiSentinel = -1;
      sheet.updateConfig[key] = key === 'sendRowsSqlTemplate' ? stringValue(value) : intValue(value, -1);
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
    // 统一契约：validator 只接受完整表头（首列为 row_id/行号/null 占位）；
    // headers.value 是 slice(1) 业务表头，不能直接传入。
    const headerRow = Array.isArray(sheet?.content?.[0]) ? sheet.content[0] : [];
    return validateDDLTextAgainstHeaders_ACU(stringValue(sheet?.sourceData?.ddl), headerRow);
  }

  function setSpecialIndexLock(enabled: boolean): void {
    const key = visualizer.currentSheetKey;
    const info = specialIndex.value;
    if (!key || !info.enabled) return;
    visualizer.applyLockChangesToDraft([{ sheetKey: key, specialIndexLocked: enabled === true }]);
    if (enabled === true && currentSheet.value && info.index >= 0) {
      const sheet = currentSheet.value;
      const content: Array<Array<string | null>> = sheet.content;
      const columnIndex = info.index + 1;
      const columnName = content[0]?.[columnIndex];
      const previousCodes = content.slice(1).map(row => row?.[columnIndex]);
      applySummaryIndexSequenceToTable_ACU(sheet, info.index);
      content.slice(1).forEach((row, index) => {
        if (row && row[columnIndex] !== previousCodes[index]) {
          recordVisualizerCellUpdate_ACU(visualizer, key, row[0], columnName, row[columnIndex]);
        }
      });
    }
  }

  function setTableApiPreset(value: string): void {
    assertVisualizerDataOpsEditable_ACU(visualizer);
    const sheetName = persistedSheetNameForOverrides_ACU(visualizer.templateBaseData, visualizer.currentSheetKey, currentSheet.value?.name);
    if (!sheetName) return;
    if (!settings_ACU.tableApiPresetOverridesByName || typeof settings_ACU.tableApiPresetOverridesByName !== 'object') {
      settings_ACU.tableApiPresetOverridesByName = {};
    }
    const preset = stringValue(value).trim();
    if (preset) settings_ACU.tableApiPresetOverridesByName[sheetName] = preset;
    else delete settings_ACU.tableApiPresetOverridesByName[sheetName];
    const result = saveSettings_ACU();
    if (!result.saved && result.warning) {
      toastStore.warning(result.warning, { muteable: false });
    }
  }

  function updateExportConfig(key: string, value: unknown): void {
    withExportConfig(config => {
      config[key] = value;
    });
  }

  function getPlacement(key: PlacementKey): VisualizerPlacementDraft {
    const config = exportConfig.value || {};
    const sheetName = stringValue(currentSheet.value?.name);
    const fallback = getPlacementFallback(key, sheetName);
    return clonePlacement(config[key], fallback);
  }

  function updatePlacement(key: PlacementKey, field: keyof VisualizerPlacementDraft, value: string | number): void {
    withExportConfig((config, sheet) => {
      const current = clonePlacement(config[key], getPlacementFallback(key, stringValue(sheet.name)));
      const next = {
        ...current,
        [field]: field === 'position'
          ? normalizeLorebookPosition_ACU(value, current.position)
          : intValue(value, current[field]),
      };
      config[key] = normalizePlacementConfig_ACU(next, current);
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
    const fallback = buildDefaultGlobalInjectionConfig_ACU()[key];
    return clonePlacement((globalConfig.value as any)?.[key], fallback);
  }

  function updateGlobalPlacement(key: GlobalPlacementKey, field: keyof VisualizerPlacementDraft, value: string | number): void {
    if (!visualizer.tempData) return;
    assertVisualizerDataOpsEditable_ACU(visualizer);
    const cfg = getGlobalInjectionConfigFromData_ACU(visualizer.tempData, { ensureWriteBack: true });
    const current = getGlobalPlacement(key);
    const next = {
      ...current,
      [field]: field === 'position'
        ? normalizeLorebookPosition_ACU(value, current.position)
        : intValue(value, current[field]),
    };
    cfg[key] = normalizePlacementConfig_ACU(next, current);
    if (!visualizer.tempData.mate || typeof visualizer.tempData.mate !== 'object') {
      visualizer.tempData.mate = { type: 'chatSheets', version: 1 };
    }
    visualizer.tempData.mate.globalInjectionConfig = cfg;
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
