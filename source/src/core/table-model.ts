/**
 * core/table-model.ts — Canonical vnext table data model and pure helpers.
 *
 * Full semantic parity with legacy table-data.ts without any `*_ACU` suffixes.
 * Zero mutable globals, zero dependencies outside core.
 */

export type TableCellValue = string | number | null;
export type TableRow = TableCellValue[];

/** Worldbook export placement configuration. */
export interface PlacementConfig {
  position: string;
  depth: number;
  order: number;
}

/** Per-sheet update configuration. */
export interface SheetUpdateConfig {
  uiSentinel: number;
  contextDepth: number;
  updateFrequency: number;
  batchSize: number;
  skipFloors: number;
  sendRowsSqlTemplate?: string;
}

/** Per-sheet export configuration. */
export interface SheetExportConfig {
  enabled: boolean;
  splitByRow: boolean;
  entryName: string;
  entryType: string;
  keywords: string;
  preventRecursion: boolean;
  injectionTemplate: string;
  extraIndexEnabled: boolean;
  extraIndexEntryName: string;
  extraIndexColumns: string[];
  extraIndexColumnModes: Record<string, string>;
  extraIndexInjectionTemplate: string;
  sqlInjectionTemplate?: string;
  entryPlacement: PlacementConfig;
  extraIndexPlacement: PlacementConfig;
  fixedEntryPlacement: PlacementConfig;
  fixedIndexPlacement: PlacementConfig;
  injectIntoWorldbook?: boolean;
}

/** Per-sheet source metadata and schema declarations. */
export interface SheetSourceData {
  note: string;
  initNode: string;
  deleteNode: string;
  updateNode: string;
  insertNode: string;
  /** Optional SQLite CREATE TABLE DDL. */
  ddl?: string;
  /** Physical columns hidden from active template/UI/AI projections while preserved in storage. */
  hiddenPhysicalColumns?: string[];
  /** Explicit historical/conventional table aliases for identity continuity. */
  tableAliases?: string[];
  /** Explicit historical display names per physical column name. */
  columnAliases?: Record<string, string[]>;
}

/** Complete canonical representation of a single sheet. */
export interface TableSheet {
  uid: string;
  name: string;
  sourceData: SheetSourceData;
  /** Row 0 is the header row (`content[0][0]` may be `null` or `'row_id'`). */
  content: TableRow[];
  updateConfig: SheetUpdateConfig;
  exportConfig: SheetExportConfig;
  orderNo: number;
  /** Optional runtime base seed rows (e.g. from Sheet Guide). */
  seedRows?: TableRow[];
}

/** Global worldbook injection configuration. */
export interface GlobalInjectionConfig {
  readableEntryPlacement: PlacementConfig;
  wrapperPlacement: PlacementConfig;
}

/** Catalog metadata block. */
export interface TableMate {
  type: string;
  version: number;
  updateConfigUiSentinel: number;
  globalInjectionConfig: GlobalInjectionConfig;
}

/** Full canonical table catalog keyed by `sheet_*` plus `mate`. */
export interface TableCatalog {
  mate: TableMate;
  [sheetKey: string]: TableSheet | TableMate;
}

// ─── Pure Helpers ───────────────────────────────────────────────────────────

export function isSheetKey(key: string): boolean {
  return key.startsWith('sheet_');
}

function clonePlacement(placement: PlacementConfig): PlacementConfig {
  return {
    position: placement.position,
    depth: placement.depth,
    order: placement.order,
  };
}

function cloneRows(rows: readonly (readonly TableCellValue[])[]): TableRow[] {
  return rows.map(row => row.slice());
}

export function deepCloneSheet(sheet: TableSheet): TableSheet {
  const clonedSource: SheetSourceData = {
    note: sheet.sourceData.note,
    initNode: sheet.sourceData.initNode,
    deleteNode: sheet.sourceData.deleteNode,
    updateNode: sheet.sourceData.updateNode,
    insertNode: sheet.sourceData.insertNode,
  };
  if (sheet.sourceData.ddl !== undefined) {
    clonedSource.ddl = sheet.sourceData.ddl;
  }
  if (sheet.sourceData.hiddenPhysicalColumns !== undefined) {
    clonedSource.hiddenPhysicalColumns = sheet.sourceData.hiddenPhysicalColumns.slice();
  }
  if (sheet.sourceData.tableAliases !== undefined) {
    clonedSource.tableAliases = sheet.sourceData.tableAliases.slice();
  }
  if (sheet.sourceData.columnAliases !== undefined) {
    const aliases: Record<string, string[]> = {};
    for (const [col, names] of Object.entries(sheet.sourceData.columnAliases)) {
      aliases[col] = names.slice();
    }
    clonedSource.columnAliases = aliases;
  }

  const clonedUpdate: SheetUpdateConfig = {
    uiSentinel: sheet.updateConfig.uiSentinel,
    contextDepth: sheet.updateConfig.contextDepth,
    updateFrequency: sheet.updateConfig.updateFrequency,
    batchSize: sheet.updateConfig.batchSize,
    skipFloors: sheet.updateConfig.skipFloors,
  };
  if (sheet.updateConfig.sendRowsSqlTemplate !== undefined) {
    clonedUpdate.sendRowsSqlTemplate = sheet.updateConfig.sendRowsSqlTemplate;
  }

  const clonedExport: SheetExportConfig = {
    enabled: sheet.exportConfig.enabled,
    splitByRow: sheet.exportConfig.splitByRow,
    entryName: sheet.exportConfig.entryName,
    entryType: sheet.exportConfig.entryType,
    keywords: sheet.exportConfig.keywords,
    preventRecursion: sheet.exportConfig.preventRecursion,
    injectionTemplate: sheet.exportConfig.injectionTemplate,
    extraIndexEnabled: sheet.exportConfig.extraIndexEnabled,
    extraIndexEntryName: sheet.exportConfig.extraIndexEntryName,
    extraIndexColumns: sheet.exportConfig.extraIndexColumns.slice(),
    extraIndexColumnModes: { ...sheet.exportConfig.extraIndexColumnModes },
    extraIndexInjectionTemplate: sheet.exportConfig.extraIndexInjectionTemplate,
    entryPlacement: clonePlacement(sheet.exportConfig.entryPlacement),
    extraIndexPlacement: clonePlacement(sheet.exportConfig.extraIndexPlacement),
    fixedEntryPlacement: clonePlacement(sheet.exportConfig.fixedEntryPlacement),
    fixedIndexPlacement: clonePlacement(sheet.exportConfig.fixedIndexPlacement),
  };
  if (sheet.exportConfig.sqlInjectionTemplate !== undefined) {
    clonedExport.sqlInjectionTemplate = sheet.exportConfig.sqlInjectionTemplate;
  }
  if (sheet.exportConfig.injectIntoWorldbook !== undefined) {
    clonedExport.injectIntoWorldbook = sheet.exportConfig.injectIntoWorldbook;
  }

  const cloned: TableSheet = {
    uid: sheet.uid,
    name: sheet.name,
    sourceData: clonedSource,
    content: cloneRows(sheet.content),
    updateConfig: clonedUpdate,
    exportConfig: clonedExport,
    orderNo: sheet.orderNo,
  };
  if (sheet.seedRows !== undefined) {
    cloned.seedRows = cloneRows(sheet.seedRows);
  }
  return cloned;
}

export function deepCloneTableCatalog(catalog: TableCatalog): TableCatalog {
  const cloned: TableCatalog = {
    mate: {
      type: catalog.mate.type,
      version: catalog.mate.version,
      updateConfigUiSentinel: catalog.mate.updateConfigUiSentinel,
      globalInjectionConfig: {
        readableEntryPlacement: clonePlacement(catalog.mate.globalInjectionConfig.readableEntryPlacement),
        wrapperPlacement: clonePlacement(catalog.mate.globalInjectionConfig.wrapperPlacement),
      },
    },
  };

  for (const key of Object.keys(catalog)) {
    if (key === 'mate') continue;
    const entry = catalog[key];
    if (isSheetKey(key) && entry && typeof entry === 'object' && 'content' in entry) {
      cloned[key] = deepCloneSheet(entry as TableSheet);
    } else if (entry && typeof entry === 'object') {
      // Preserve any unexpected auxiliary keys defensively via structured clone
      cloned[key] = structuredClone(entry) as TableSheet | TableMate;
    }
  }

  return cloned;
}

export interface CreateEmptySheetOptions {
  readonly uid: string;
  readonly name: string;
  readonly headers?: readonly TableCellValue[];
  readonly orderNo?: number;
  readonly ddl?: string;
}

const DEFAULT_PLACEMENT: PlacementConfig = {
  position: 'at_depth_as_system',
  depth: 2,
  order: 10000,
};

export function createEmptySheet(options: CreateEmptySheetOptions): TableSheet {
  const headers: TableRow = options.headers && options.headers.length > 0
    ? options.headers.slice()
    : ['row_id'];
  const sourceData: SheetSourceData = {
    note: '',
    initNode: '',
    deleteNode: '',
    updateNode: '',
    insertNode: '',
  };
  if (options.ddl !== undefined) {
    sourceData.ddl = options.ddl;
  }

  return {
    uid: options.uid,
    name: options.name,
    sourceData,
    content: [headers],
    updateConfig: {
      uiSentinel: -1,
      contextDepth: -1,
      updateFrequency: -1,
      batchSize: -1,
      skipFloors: -1,
    },
    exportConfig: {
      enabled: false,
      splitByRow: false,
      entryName: options.name,
      entryType: 'constant',
      keywords: '',
      preventRecursion: true,
      injectionTemplate: '',
      extraIndexEnabled: false,
      extraIndexEntryName: '',
      extraIndexColumns: [],
      extraIndexColumnModes: {},
      extraIndexInjectionTemplate: '',
      entryPlacement: clonePlacement(DEFAULT_PLACEMENT),
      extraIndexPlacement: clonePlacement(DEFAULT_PLACEMENT),
      fixedEntryPlacement: clonePlacement(DEFAULT_PLACEMENT),
      fixedIndexPlacement: clonePlacement(DEFAULT_PLACEMENT),
    },
    orderNo: options.orderNo ?? 0,
  };
}

export interface SortedSheetEntry {
  readonly sheetKey: string;
  readonly sheet: TableSheet;
}

/** Returns all `sheet_*` entries sorted by ascending `orderNo`, tie-breaking by `sheetKey`. */
export function getSortedSheets(catalog: TableCatalog): SortedSheetEntry[] {
  const entries: SortedSheetEntry[] = [];
  for (const key of Object.keys(catalog)) {
    if (!isSheetKey(key)) continue;
    const value = catalog[key];
    if (value && typeof value === 'object' && 'content' in value) {
      entries.push({ sheetKey: key, sheet: value as TableSheet });
    }
  }
  entries.sort((a, b) => {
    const orderDiff = (a.sheet.orderNo ?? 0) - (b.sheet.orderNo ?? 0);
    if (orderDiff !== 0) return orderDiff;
    return a.sheetKey.localeCompare(b.sheetKey);
  });
  return entries;
}
