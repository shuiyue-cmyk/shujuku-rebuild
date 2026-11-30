
import type { TableDataObject_ACU } from '../../shared/models/table-data';
import {
  normalizeTemplateConflictPolicy_ACU,
  type TemplateDataMode_ACU,
  type TemplateMergeConflictPolicy_ACU,
  type TemplateSheetImportAudit_ACU,
  type TemplateRowIdentity_ACU,
} from '../../shared/template-data-mode';
import { normalizeTemplateRowIds_ACU } from './template-row-id-normalizer';
import { parseDDLColumnInfos_ACU, parseDDLTableConstraints_ACU } from '../../shared/ddl-utils';

function canonicalRowId_ACU(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function canonicalizeColumnName_ACU(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (raw.length >= 2) {
    const first = raw[0];
    const last = raw[raw.length - 1];
    if ((first === '"' && last === '"') || (first === '`' && last === '`') || (first === '[' && last === ']')) {
      return raw.slice(1, -1).toLowerCase();
    }
  }
  return raw.toLowerCase();
}


export interface TemplatePreflightBlocker_ACU {
  code: 'missing_business_key' | 'merge_conflict_rejected' | 'invalid_row' | 'cross_pool_row_id_collision' | 'invalid_template';
  sheetKey: string;
  sheetName: string;
  message: string;
}

export interface TemplateSheetMergePlan_ACU {
  sheetKey: string;
  businessKeyColumns: string[];
  matchedRowIds: string[];
  insertRowIds: string[];
  conflictRowIds: string[];
  rejectedRowIds: string[];
  overrideMappings: Array<{ templateRowId: string; runtimeRowId: string }>;
  overrideRowIds: string[];
}

export interface TemplateDataPreflightOptions_ACU {
  templateData: TableDataObject_ACU;
  runtimeData?: TableDataObject_ACU | null;
  dataMode: TemplateDataMode_ACU;
  conflictPolicy?: TemplateMergeConflictPolicy_ACU;
}

export interface TemplateDataPreflightResult_ACU {
  ok: boolean;
  blockers: TemplatePreflightBlocker_ACU[];
  audits: TemplateSheetImportAudit_ACU[];
  mergePlan?: Record<string, TemplateSheetMergePlan_ACU>;
}


type SheetLike = Record<string, any>;

function collectTemplateDataRows_ACU(sheet: SheetLike | undefined): string[][] {
  if (!sheet || typeof sheet !== 'object') return [];
  const rows: string[][] = [];
  const content = sheet.content;
  if (Array.isArray(content) && content.length > 1) {
    for (const row of content.slice(1)) {
      if (Array.isArray(row)) rows.push(row.map(cell => (cell === null || cell === undefined ? '' : String(cell))));
    }
  }
  const seedRows = sheet.seedRows;
  if (Array.isArray(seedRows)) {
    for (const row of seedRows) {
      if (Array.isArray(row)) rows.push(row.map(cell => (cell === null || cell === undefined ? '' : String(cell))));
    }
  }
  return rows;
}

export function extractBusinessKeyColumns_ACU(ddl: string): string[][] {
  const normalizedDdl = String(ddl || '').trim();
  if (!normalizedDdl) return [];
  const groups: string[][] = [];
  for (const column of parseDDLColumnInfos_ACU(normalizedDdl)) {
    const sqlName = canonicalizeColumnName_ACU(column.sqlName);
    if (sqlName === 'row_id') continue;
    if (/\bUNIQUE\b/i.test(column.normalizedDefinition)) {
      groups.push([sqlName]);
    }
  }
  for (const constraint of parseDDLTableConstraints_ACU(normalizedDdl)) {
    const match = constraint.match(/^UNIQUE\s*\(\s*([^)]+)\s*\)$/i);
    if (!match) continue;
    const columns = match[1].split(',').map(item => canonicalizeColumnName_ACU(item)).filter(Boolean);
    if (columns.includes('row_id')) continue;
    if (columns.length > 0) groups.push(columns);
  }
  return groups;
}

function buildHeaderIndexMap_ACU(header: string[]): Map<string, number> {
  const map = new Map<string, number>();
  header.forEach((cell, index) => {
    const key = canonicalizeColumnName_ACU(cell);
    if (key && !map.has(key)) map.set(key, index);
  });
  return map;
}

function blocker_ACU(code: TemplatePreflightBlocker_ACU['code'], sheetKey: string, sheetName: string, message: string): TemplatePreflightBlocker_ACU {
  return { code, sheetKey, sheetName, message };
}

function blankAudit_ACU(sheetKey: string, sheetName: string): TemplateSheetImportAudit_ACU {
  return {
    sheetKey, sheetName,
    action: 'no-data',
    templateRowCount: 0,
    runtimeRowCount: 0,
    insertedRowCount: 0,
    keptRowCount: 0,
    conflictRowCount: 0,
    conflicts: [],
    rowIdentities: [],
  };
}

export function preflightTemplateDataImport_ACU(options: TemplateDataPreflightOptions_ACU): TemplateDataPreflightResult_ACU {
  const { templateData, dataMode, conflictPolicy } = options;
  const policy = normalizeTemplateConflictPolicy_ACU(conflictPolicy);
  const blockers: TemplatePreflightBlocker_ACU[] = [];
  const audits: TemplateSheetImportAudit_ACU[] = [];
  const mergePlan: Record<string, TemplateSheetMergePlan_ACU> = {};

  if (!templateData || typeof templateData !== 'object' || Array.isArray(templateData)) {
    return { ok: false, blockers: [blocker_ACU('invalid_template', '', '', '模板必须是对象。')], audits: [] };
  }

  const normalization = normalizeTemplateRowIds_ACU(templateData, {
    syncDdl: false,
    assignStableRowIds: true,
    rejectCrossSourceDuplicateRowIds: true,
    deduplicateIdenticalCrossSourceRows: true,
    validateExistingDdl: false,
  });
  if (normalization.blockers.length > 0) {
    const normalizationBlockerCode_ACU = (issue: { code: string }): TemplatePreflightBlocker_ACU['code'] => {
      return issue.code === 'duplicate_row_id' || issue.code === 'duplicate_row_id_header'
        ? 'cross_pool_row_id_collision'
        : 'invalid_row';
    };
    return {
      ok: false,
      blockers: normalization.blockers.map(issue => blocker_ACU(normalizationBlockerCode_ACU(issue), issue.sheetKey, issue.sheetName, issue.message)),
      audits: [],
    };
  }
  const normalized = normalization.templateData as TableDataObject_ACU;
  const sheetKeys = Object.keys(normalized).filter(key => key.startsWith('sheet_'));
  if (sheetKeys.length === 0) return { ok: true, blockers: [], audits: [] };

  const runtimeSheets = (options.runtimeData && typeof options.runtimeData === 'object' ? options.runtimeData : {}) as Record<string, SheetLike>;

  for (const sheetKey of sheetKeys) {
    const sheet = normalized[sheetKey] as SheetLike | undefined;
    const sheetName = String(sheet?.name ?? '');
    const audit = blankAudit_ACU(sheetKey, sheetName);
    const normalizationAudit = normalization.audits.find(item => item.sheetKey === sheetKey);
    if (normalizationAudit && normalizationAudit.deduplicatedSeedRows.length > 0) {
      audit.deduplicatedSeedRows = normalizationAudit.deduplicatedSeedRows;
    }
    const templateRows = collectTemplateDataRows_ACU(sheet);
    audit.templateRowCount = templateRows.length;

    const runtimeSheet = runtimeSheets[sheetKey];
    const runtimeRows = collectTemplateDataRows_ACU(runtimeSheet);
    audit.runtimeRowCount = runtimeRows.length;

    if (templateRows.length === 0) {
      audit.action = 'no-data';
      audits.push(audit);
      continue;
    }

    const headerRow = Array.isArray(sheet?.content?.[0]) ? sheet.content[0].map(String) : ['row_id'];
    const headerIndexBySql = buildHeaderIndexMap_ACU(headerRow);
    const ddl = String(sheet?.sourceData?.ddl ?? '');
    const headerWidth = headerRow.length;
    const oversizedRows = templateRows.filter(row => row.length > headerWidth);
    if (oversizedRows.length > 0) {
      audit.action = 'blocked';
      audit.blocker = `表「${sheetName || sheetKey}」存在 ${oversizedRows.length} 行宽度（>${headerWidth} 列）超过表头，无法安全导入。`;
      blockers.push(blocker_ACU('invalid_row', sheetKey, sheetName, audit.blocker));
      audits.push(audit);
      continue;
    }
    const businessKeyGroups = extractBusinessKeyColumns_ACU(ddl);
    const businessKeyColumns = businessKeyGroups.length > 0 ? businessKeyGroups[0] : [];
    const businessKeyIndexes = businessKeyColumns
      .map(sqlName => headerIndexBySql.get(sqlName))
      .filter((index): index is number => index !== undefined && index > 0);

    const toRowIdentity = (row: string[]): TemplateRowIdentity_ACU => {
      const rowId = canonicalRowId_ACU(row[0] ?? '');
      const values = businessKeyIndexes.map(index => row[index] ?? '');
      const businessKey = businessKeyColumns.length > 0 && businessKeyIndexes.length === businessKeyColumns.length
        ? values.map(v => String(v).trim()).join('\u0001')
        : null;
      return { rowId, businessKey };
    };

    audit.rowIdentities = templateRows.map(toRowIdentity);

    if (dataMode === 'replace') {
      audit.action = 'replaced';
      audit.insertedRowCount = templateRows.length;
      audits.push(audit);
      continue;
    }

    if (dataMode === 'seed') {
      audit.action = 'seed-only';
      audits.push(audit);
      continue;
    }

    if (businessKeyColumns.length === 0) {
      audit.action = 'blocked';
      audit.blocker = `表「${sheetName || sheetKey}」缺少可证明的唯一业务键（DDL UNIQUE/主键），无法安全 merge。请改用 replace 或 seed，或为 DDL 添加 UNIQUE 约束。`;
      blockers.push(blocker_ACU('missing_business_key', sheetKey, sheetName, audit.blocker));
      audits.push(audit);
      continue;
    }

    const runtimeIdentityByKey = new Map<string, string>();
    const runtimeRowIds = new Set<string>();
    for (const row of runtimeRows) {
      const identity = toRowIdentity(row);
      if (identity.rowId) runtimeRowIds.add(identity.rowId);
      if (identity.businessKey) runtimeIdentityByKey.set(identity.businessKey, identity.rowId);
    }

    const plan: TemplateSheetMergePlan_ACU = {
      sheetKey,
      businessKeyColumns,
      matchedRowIds: [],
      insertRowIds: [],
      conflictRowIds: [],
      rejectedRowIds: [],
      overrideMappings: [],
      overrideRowIds: [],
    };

    for (const identity of audit.rowIdentities) {
      if (!identity.businessKey) {
        audit.action = 'blocked';
        audit.blocker = `表「${sheetName || sheetKey}」存在缺少业务键值的行（row_id=${identity.rowId}），无法安全 merge。`;
        blockers.push(blocker_ACU('invalid_row', sheetKey, sheetName, audit.blocker));
        continue;
      }
      const existing = runtimeIdentityByKey.get(identity.businessKey);
      if (existing === undefined) {
        if (runtimeRowIds.has(identity.rowId)) {
          audit.action = 'blocked';
          audit.blocker = `表「${sheetName || sheetKey}」模板行（row_id=${identity.rowId}）的业务键在当前数据中不存在，但该 row_id 已被当前另一行占用，无法安全 merge。请改用 replace，或先统一两边的业务键。`;
          blockers.push(blocker_ACU('cross_pool_row_id_collision', sheetKey, sheetName, audit.blocker));
          continue;
        }
        plan.insertRowIds.push(identity.rowId);
        audit.insertedRowCount += 1;
        continue;
      }
      plan.conflictRowIds.push(identity.rowId);
      audit.conflictRowCount += 1;
      const values = businessKeyIndexes.map(index => identity.businessKey?.split('\u0001')[businessKeyIndexes.indexOf(index)] ?? '');
      audit.conflicts.push({ businessKey: identity.businessKey, values });
      if (policy === 'reject') {
        plan.rejectedRowIds.push(identity.rowId);
        audit.action = 'blocked';
        audit.blocker = `表「${sheetName || sheetKey}」存在业务键冲突（${identity.businessKey}），conflictPolicy=reject 已阻止提交。`;
        blockers.push(blocker_ACU('merge_conflict_rejected', sheetKey, sheetName, audit.blocker));
      } else {
        if (policy === 'template-wins') {
          plan.overrideRowIds.push(identity.rowId);
          plan.overrideMappings.push({ templateRowId: identity.rowId, runtimeRowId: existing });
          audit.keptRowCount += 1;
        } else {
          plan.matchedRowIds.push(identity.rowId);
          audit.keptRowCount += 1;
        }
      }
    }

    if (audit.action === 'blocked') {
      mergePlan[sheetKey] = plan;
      audits.push(audit);
      continue;
    }

    audit.action = 'merged-insert';
    mergePlan[sheetKey] = plan;
    audits.push(audit);
  }

  return { ok: blockers.length === 0, blockers, audits, ...(Object.keys(mergePlan).length > 0 ? { mergePlan } : {}) };
}
