import { computed } from 'vue';
import { canonicalizeDisplayName } from '../../../core/sheet-identity';
import { parseDDLColumnNames } from '../../../core/sql-ddl';
import type { PlacementConfig, TableSheet } from '../../../core/table-model';
import {
  appendVisualizerDDLColumn,
  removeVisualizerDDLColumnAtIndex,
  updateVisualizerDDLColumnComment,
  validateVisualizerDDLAgainstHeaders,
} from '../../../domain/assistants/visualizer-domain';
import {
  DEFAULT_ENTRY_PLACEMENT,
  DEFAULT_EXTRA_INDEX_PLACEMENT,
  LEGACY_GLOBAL_READABLE_ENTRY_PLACEMENT,
  LEGACY_GLOBAL_WRAPPER_PLACEMENT,
  getFixedPlacementDefaultsForTable,
} from '../../../domain/worldbook/injection-engine';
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

/** Baseline (`d681465c`) global injection defaults: readable 99981 / wrapper 99980. */
export function buildVisualizerDefaultGlobalInjectionConfig(): {
  readableEntryPlacement: VisualizerPlacementDraft;
  wrapperPlacement: VisualizerPlacementDraft;
} {
  return {
    readableEntryPlacement: { ...LEGACY_GLOBAL_READABLE_ENTRY_PLACEMENT },
    wrapperPlacement: { ...LEGACY_GLOBAL_WRAPPER_PLACEMENT },
  };
}

/**
 * Per-table-type placement fallbacks (AI-29, baseline
 * `getFixedPlacementDefaultsForTable_ACU`): fixed entry/index placements
 * differ for 总结表/纪要表 (99987/99988), 总体大纲 (99985/99986),
 * 重要人物表 (99983/99984) and 全局数据表 (99981/99982); generic tables
 * use the fixed pair 99990/99991. Entry/extra-index placements use the
 * generic defaults (10000 / 10010), not a blanket hardcoded placement.
 */
export function getVisualizerPlacementFallback(
  key: PlacementKey,
  tableName: string,
): VisualizerPlacementDraft {
  const fixedDefaults = getFixedPlacementDefaultsForTable(tableName);
  const fallback: PlacementConfig = key === 'extraIndexPlacement'
    ? DEFAULT_EXTRA_INDEX_PLACEMENT
    : key === 'fixedEntryPlacement'
      ? fixedDefaults.entry
      : key === 'fixedIndexPlacement'
        ? fixedDefaults.index
        : DEFAULT_ENTRY_PLACEMENT;
  return { position: fallback.position, depth: fallback.depth, order: fallback.order };
}

export { getFixedPlacementDefaultsForTable };

function intValue(value: unknown, fallback = -1): number {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function stringValue(value: unknown): string {
  return String(value ?? '');
}

function finiteNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : Number.NaN;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  }
  return Number.NaN;
}

function normalizePosition(value: unknown, fallback = 'at_depth_as_system'): string {
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw === 'at_depth_as_system' || raw === 'system' || raw === 'at_depth') return 'at_depth_as_system';
  if (raw === 'before_character_definition' || raw === 'before_char' || raw === 'before_character' || raw === '0') {
    return 'before_character_definition';
  }
  if (raw === 'after_character_definition' || raw === 'after_char' || raw === 'after_character' || raw === '1') {
    return 'after_character_definition';
  }
  return fallback;
}

function normalizePlacement(value: unknown, fallback: PlacementConfig = DEFAULT_PLACEMENT): VisualizerPlacementDraft {
  const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const depth = finiteNumber(record.depth);
  const order = finiteNumber(record.order);
  return {
    position: normalizePosition(record.position, fallback.position),
    depth: Number.isFinite(depth) ? Math.trunc(depth) : fallback.depth,
    order: Number.isFinite(order) ? Math.trunc(order) : fallback.order,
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
  const tableName = stringValue(sheet.name || sheet.uid || '');
  target.entryPlacement = normalizePlacement(target.entryPlacement, getVisualizerPlacementFallback('entryPlacement', tableName));
  target.extraIndexPlacement = normalizePlacement(target.extraIndexPlacement, getVisualizerPlacementFallback('extraIndexPlacement', tableName));
  target.fixedEntryPlacement = normalizePlacement(target.fixedEntryPlacement, getVisualizerPlacementFallback('fixedEntryPlacement', tableName));
  target.fixedIndexPlacement = normalizePlacement(target.fixedIndexPlacement, getVisualizerPlacementFallback('fixedIndexPlacement', tableName));
  return target;
}

function validateDdlAgainstHeaders(ddl: string, headers: readonly unknown[]): { valid: boolean; message: string } {
  // Column names AND order must match the headers position-by-position
  // (AI-21) — a bare column-count comparison let swapped/renamed DDL
  // columns through and then broke template saves downstream.
  return validateVisualizerDDLAgainstHeaders(ddl, headers);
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
    const defaults = buildVisualizerDefaultGlobalInjectionConfig();
    return {
      readableEntryPlacement: normalizePlacement(cfg.readableEntryPlacement, defaults.readableEntryPlacement),
      wrapperPlacement: normalizePlacement(cfg.wrapperPlacement, defaults.wrapperPlacement),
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
      // AI-21: preserve the existing DDL — only the renamed column's
      // inline `-- comment` changes; types, constraints and every other
      // column definition stay byte-for-byte intact. (Baseline updated
      // the comment via updateDDLColumnComment; regenerating the whole
      // DDL from headers discarded custom comments/constraints.)
      const ddl = String(sheet.sourceData?.ddl || '');
      if (ddl.trim()) {
        const ddlColumn = parseDDLColumnNames(ddl)[headerIndex];
        if (ddlColumn && ddlColumn.toLowerCase() !== 'row_id') {
          if (!sheet.sourceData || typeof sheet.sourceData !== 'object') sheet.sourceData = {};
          sheet.sourceData.ddl = updateVisualizerDDLColumnComment(ddl, ddlColumn, nextHeader);
        }
      }
    });
  }

  function addColumn(name: string): void {
    const normalizedName = name.trim();
    if (!normalizedName) return;
    const sheet = currentSheet.value;
    if (!sheet) return;
    // AI-21 (baseline): when the sheet carries DDL, the column is added
    // to the DDL first (append one definition, preserving everything
    // else). A DDL that does not already match the headers, or a result
    // that would not validate against the new headers, rejects the add
    // and leaves the draft untouched.
    let nextDDL: string | null = null;
    const currentDdl = String(sheet.sourceData?.ddl || '');
    if (currentDdl.trim()) {
      const headers = ensureSheetContent(sheet)[0] as unknown[];
      const currentValidation = validateDdlAgainstHeaders(currentDdl, headers);
      if (!currentValidation.valid) {
        toastStore.error(`新增列已拒绝：当前 DDL 与表头不一致：${currentValidation.message}`, { muteable: false });
        return;
      }
      try {
        nextDDL = appendVisualizerDDLColumn(currentDdl, normalizedName);
      } catch (error) {
        toastStore.error(`新增列已拒绝：${error instanceof Error ? error.message : String(error)}`, { muteable: false });
        return;
      }
      const nextValidation = validateDdlAgainstHeaders(nextDDL, [...headers, normalizedName]);
      if (!nextValidation.valid) {
        toastStore.error(`新增列已拒绝：追加列后的 DDL 非法：${nextValidation.message}`, { muteable: false });
        return;
      }
    }
    withSheet(current => {
      const content = ensureSheetContent(current);
      if (nextDDL !== null) {
        if (!current.sourceData || typeof current.sourceData !== 'object') current.sourceData = {};
        current.sourceData.ddl = nextDDL;
      }
      content[0].push(normalizedName);
      content.slice(1).forEach((row: unknown) => {
        if (Array.isArray(row)) row.push(null);
      });
    });
  }

  function deleteColumn(index: number): void {
    const sheet = currentSheet.value;
    if (!sheet) return;
    const content = ensureSheetContent(sheet);
    const targetIndex = Math.trunc(index) + 1;
    if (targetIndex < 1 || targetIndex >= content[0].length) return;
    // AI-21 (baseline): remove the column definition from the DDL first,
    // preserving every other definition; fail closed (draft untouched)
    // when the current DDL does not match the headers or the result
    // would not validate against the remaining headers.
    let nextDDL: string | null = null;
    const currentDdl = String(sheet.sourceData?.ddl || '');
    if (currentDdl.trim()) {
      const headers = content[0] as unknown[];
      const currentValidation = validateDdlAgainstHeaders(currentDdl, headers);
      if (!currentValidation.valid) {
        toastStore.error(`删除列已拒绝：当前 DDL 与表头不一致：${currentValidation.message}`, { muteable: false });
        return;
      }
      try {
        nextDDL = removeVisualizerDDLColumnAtIndex(currentDdl, targetIndex);
      } catch (error) {
        toastStore.error(`删除列已拒绝：${error instanceof Error ? error.message : String(error)}`, { muteable: false });
        return;
      }
      const remainingHeaders = headers.filter((_: unknown, idx: number) => idx !== targetIndex);
      const nextValidation = validateDdlAgainstHeaders(nextDDL, remainingHeaders);
      if (!nextValidation.valid) {
        toastStore.error(`删除列已拒绝：删除列后的 DDL 非法：${nextValidation.message}`, { muteable: false });
        return;
      }
    }
    withSheet(current => {
      const currentContent = ensureSheetContent(current);
      if (nextDDL !== null) {
        if (!current.sourceData || typeof current.sourceData !== 'object') current.sourceData = {};
        current.sourceData.ddl = nextDDL;
      }
      currentContent.forEach((row: unknown) => {
        if (Array.isArray(row)) row.splice(targetIndex, 1);
      });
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

  function placementFallbackForCurrentSheet(key: PlacementKey): VisualizerPlacementDraft {
    return getVisualizerPlacementFallback(key, stringValue(currentSheet.value?.name || currentSheet.value?.uid || ''));
  }

  function getPlacement(key: PlacementKey): VisualizerPlacementDraft {
    const config = exportConfig.value || {};
    return normalizePlacement(config[key], placementFallbackForCurrentSheet(key));
  }

  function updatePlacement(key: PlacementKey, field: keyof VisualizerPlacementDraft, value: string | number): void {
    withExportConfig(config => {
      const current = normalizePlacement(config[key], placementFallbackForCurrentSheet(key));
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
      : buildVisualizerDefaultGlobalInjectionConfig();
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
    placementFallbackForCurrentSheet,
    updatePlacement,
    setExtraIndexColumn,
    setExtraIndexColumnMode,
    getGlobalPlacement,
    updateGlobalPlacement,
  };
}
