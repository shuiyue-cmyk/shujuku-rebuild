import type { SheetExportConfig_ACU } from './table-data';

export const FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY_ACU = 'sheet_acu_flight_big_summary';
export const FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME_ACU = '大总结';
export const FLIGHT_MODE_MAX_VISIBLE_CHRONICLE_ROWS_ACU = 15;

export interface FlightModeArchive_ACU {
  chronicleExportConfig?: SheetExportConfig_ACU;
  templateScope?: unknown;
  templateScopeWasAbsent?: boolean;
  enabledTemplateStr?: string;
}

export interface FlightModeState_ACU {
  enabled: boolean;
  enabledAt: number;
  hiddenRowIds: string[];
  bigSummarySheetKey: string;
  archive?: FlightModeArchive_ACU;
}

export interface FlightModeEnableCheck_ACU {
  canEnable: boolean;
  visibleChronicleRowCount: number;
  reason?: 'chronicle_not_found' | 'too_many_visible_chronicle_rows';
}
