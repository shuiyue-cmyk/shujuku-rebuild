
export type TemplateDataMode_ACU = 'replace' | 'merge' | 'seed';

export type TemplateMergeConflictPolicy_ACU = 'keep-current' | 'template-wins' | 'reject';

export interface TemplateRowIdentity_ACU {
  rowId: string;
  businessKey: string | null;
}

export interface TemplateSheetImportAudit_ACU {
  sheetKey: string;
  sheetName: string;
  action: 'replaced' | 'merged-insert' | 'merged-keep' | 'merged-conflict' | 'seed-only' | 'no-data' | 'blocked';
  templateRowCount: number;
  runtimeRowCount: number;
  insertedRowCount: number;
  keptRowCount: number;
  conflictRowCount: number;
  conflicts: Array<{ businessKey: string; values: string[] }>;
  rowIdentities: TemplateRowIdentity_ACU[];
  deduplicatedSeedRows?: Array<{ rowId: string; contentRowIndex: number }>;
  blocker?: string;
}

export interface TemplateImportResultMeta_ACU {
  dataMode: TemplateDataMode_ACU;
  runtimeReady: boolean;
  saved: boolean;
  seedPending: boolean;
  importAudit: TemplateSheetImportAudit_ACU[];
  warnings: string[];
}

export interface TemplateImportDataOptions_ACU {
  dataMode?: TemplateDataMode_ACU;
  conflictPolicy?: TemplateMergeConflictPolicy_ACU;
}

export function resolveDefaultTemplateDataMode_ACU(options: {
  templateHasData: boolean;
  runtimeHasData: boolean;
}): TemplateDataMode_ACU {
  const { templateHasData, runtimeHasData } = options;
  if (!templateHasData) return 'seed';
  return runtimeHasData ? 'seed' : 'replace';
}

export function normalizeTemplateConflictPolicy_ACU(policy: unknown): TemplateMergeConflictPolicy_ACU {
  return policy === 'template-wins' || policy === 'reject' ? policy : 'keep-current';
}

export function normalizeTemplateDataMode_ACU(mode: unknown): TemplateDataMode_ACU | null {
  return mode === 'replace' || mode === 'merge' || mode === 'seed' ? mode : null;
}

