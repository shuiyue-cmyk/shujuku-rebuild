import type { Sheet_ACU, TableDataObject_ACU } from '../../../shared/models/table-data';
import { logWarn_ACU, parseTableTemplateJson_ACU } from '../../../shared/utils';
import { copyRuntimeEffectiveSchemaDescriptor_ACU, getSheetColumnProjection_ACU } from '../../../shared/ddl-utils';
import { getChatSheetGuideDataForIsolationKey_ACU } from './chat-scope-guide';

export type TemplateScope_ACU = {
  sheetKeys: Set<string>;
  sheets: Record<string, Sheet_ACU>;
} | null;

function collectScopeFromDataObject_ACU(dataObj: any): TemplateScope_ACU {
  if (!dataObj || typeof dataObj !== 'object') return null;
  const sheetKeys = new Set<string>();
  const sheets: Record<string, Sheet_ACU> = {};
  Object.keys(dataObj).forEach(key => {
    if (!key.startsWith('sheet_')) return;
    const sheet = dataObj[key];
    if (!sheet || typeof sheet !== 'object') return;
    sheetKeys.add(key);
    sheets[key] = sheet as Sheet_ACU;
  });
  if (sheetKeys.size === 0) return null;
  return { sheetKeys, sheets };
}

export function resolveTemplateScope_ACU(isolationKey?: string): TemplateScope_ACU {
  try {
    const guideData = getChatSheetGuideDataForIsolationKey_ACU(isolationKey ?? '');
    const guideScope = collectScopeFromDataObject_ACU(guideData);
    if (guideScope) return guideScope;
  } catch (error) {
    logWarn_ACU('[TemplateScope] 读取 sheet guide 失败，尝试回退到全局模板。', error);
  }

  try {
    const templateObj = parseTableTemplateJson_ACU({ stripSeedRows: true });
    const templateScope = collectScopeFromDataObject_ACU(templateObj);
    if (templateScope) return templateScope;
  } catch (error) {
    logWarn_ACU('[TemplateScope] 解析全局模板失败，模板范围视为未知。', error);
  }

  return null;
}

export function filterSheetKeysByTemplateScope_ACU(
  sheetKeys: readonly string[],
  scope: TemplateScope_ACU,
): string[] {
  if (!scope) return [...sheetKeys];
  return sheetKeys.filter(sheetKey => scope.sheetKeys.has(sheetKey));
}

function collectDeclaredPhysicalNames_ACU(scopeSheet: Sheet_ACU): Set<string> {
  const declared = new Set<string>();
  try {
    getSheetColumnProjection_ACU(scopeSheet).columns.forEach(column => {
      if (column.physicalName) declared.add(column.physicalName.toLowerCase());
      if (column.header) declared.add(String(column.header).toLowerCase());
    });
  } catch (error) {
    logWarn_ACU('[TemplateScope] 无法解析模板表的列投影，该表列级范围视为未知。', error);
    return new Set<string>();
  }
  return declared;
}

export function resolveOutOfScopeColumns_ACU(sheet: Sheet_ACU, scopeSheet: Sheet_ACU | undefined | null): string[] {
  if (!sheet || !scopeSheet) return [];
  const declared = collectDeclaredPhysicalNames_ACU(scopeSheet);
  if (declared.size === 0) return [];

  let columns: ReturnType<typeof getSheetColumnProjection_ACU>['columns'];
  try {
    columns = getSheetColumnProjection_ACU(sheet).columns;
  } catch (error) {
    logWarn_ACU('[TemplateScope] 无法解析运行时表的列投影，跳过列级范围过滤。', error);
    return [];
  }

  const outOfScope: string[] = [];
  columns.forEach(column => {
    const physicalName = column.physicalName;
    if (!physicalName) return;
    if (physicalName.toLowerCase() === 'row_id') return;
    if (declared.has(physicalName.toLowerCase())) return;
    if (column.header && declared.has(String(column.header).toLowerCase())) return;
    outOfScope.push(physicalName);
  });
  return outOfScope;
}

export function projectSheetForTemplateScope_ACU(sheet: Sheet_ACU, scope: TemplateScope_ACU, sheetKey: string): Sheet_ACU {
  if (!scope) return sheet;
  const scopeSheet = scope.sheets[sheetKey];
  if (!scopeSheet) return sheet;
  const outOfScope = resolveOutOfScopeColumns_ACU(sheet, scopeSheet);
  if (outOfScope.length === 0) return sheet;

  const existingHidden = Array.isArray(sheet.sourceData?.hiddenPhysicalColumns)
    ? sheet.sourceData!.hiddenPhysicalColumns!.map(value => String(value ?? '')).filter(Boolean)
    : [];
  const merged: string[] = [];
  [...existingHidden, ...outOfScope].forEach(name => {
    if (!merged.some(value => value.toLowerCase() === name.toLowerCase())) merged.push(name);
  });

  const projected: Sheet_ACU = {
    ...sheet,
    sourceData: { ...sheet.sourceData, hiddenPhysicalColumns: merged },
  };
  copyRuntimeEffectiveSchemaDescriptor_ACU(sheet, projected as unknown as Record<string, unknown>);
  return projected;
}

export function projectTableDataForTemplateScope_ACU(
  tableData: TableDataObject_ACU,
  scope: TemplateScope_ACU,
): TableDataObject_ACU {
  if (!scope || !tableData || typeof tableData !== 'object') return tableData;
  const out: any = {};
  Object.keys(tableData).forEach(key => {
    if (!key.startsWith('sheet_')) {
      out[key] = (tableData as any)[key];
      return;
    }
    if (!scope.sheetKeys.has(key)) return;
    out[key] = projectSheetForTemplateScope_ACU((tableData as any)[key], scope, key);
  });
  return out as TableDataObject_ACU;
}


export {
    findEmptyBusinessHeaderIndexes_ACU,
    isSqlActiveTemplateSheet_ACU,
    projectSqlActiveTemplateData_ACU,
} from '../../../shared/sql-active-template';
