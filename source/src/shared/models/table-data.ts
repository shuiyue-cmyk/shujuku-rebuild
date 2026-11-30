

export interface SheetUpdateConfig_ACU {
  uiSentinel: number;
  contextDepth: number;
  updateFrequency: number;
  batchSize: number;
  skipFloors: number;
  sendRowsSqlTemplate?: string;
}

export interface PlacementConfig_ACU {
  position: string;
  depth: number;
  order: number;
}

export interface SheetExportConfig_ACU {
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
  entryPlacement: PlacementConfig_ACU;
  extraIndexPlacement: PlacementConfig_ACU;
  fixedEntryPlacement: PlacementConfig_ACU;
  fixedIndexPlacement: PlacementConfig_ACU;
  injectIntoWorldbook?: boolean;
}

export interface SheetSourceData_ACU {
  note: string;
  initNode: string;
  deleteNode: string;
  updateNode: string;
  insertNode: string;
  ddl?: string;
  hiddenPhysicalColumns?: string[];
  tableAliases?: string[];
  columnAliases?: Record<string, string[]>;
}

export interface Sheet_ACU {
  uid: string;
  name: string;
  sourceData: SheetSourceData_ACU;
  content: (string | null)[][];
  updateConfig: SheetUpdateConfig_ACU;
  exportConfig: SheetExportConfig_ACU;
  orderNo: number;
  seedRows?: (string | null)[][];
}

export interface GlobalInjectionConfig_ACU {
  readableEntryPlacement: PlacementConfig_ACU;
  wrapperPlacement: PlacementConfig_ACU;
}

export interface Mate_ACU {
  type: string;
  version: number;
  updateConfigUiSentinel: number;
  globalInjectionConfig: GlobalInjectionConfig_ACU;
}

export interface TableDataObject_ACU {
  mate: Mate_ACU;
  [sheetKey: string]: Sheet_ACU | Mate_ACU;
}
