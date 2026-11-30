import type { Sheet_ACU, TableDataObject_ACU } from '../../shared/models/table-data';
import { buildStableSheetKeyCandidate_ACU, canonicalizeDisplayName_ACU } from '../../shared/sheet-identity';
import { allocateStableRowId_ACU, createStableRowIdReservation_ACU } from '../../shared/stable-row-id-allocator';
import { getSheetColumnProjection_ACU, parseDDLColumnInfos_ACU, parseDDLTableConstraints_ACU, parseDDLTableName, parseDDLTableSuffix_ACU, parseDDLSafeDefaultLiteral_ACU, rebindCreateTableName_ACU, validateDDLTextAgainstHeaders_ACU } from '../../shared/ddl-utils';
import { generateDDL } from '../../data/sqlite/schema-mapper';
import type { TemplateSheetChange_ACU } from '../table/storage-frame-v2-persist';
import { hydrateTableDataStrict_ACU } from '../table/sqlite-template-validation';
import { normalizeTemplateRowIds_ACU } from './template-row-id-normalizer';
import type { StorageMode } from '../../shared/table-storage-provider';
import type { TableSheetLifecycleProjectionV2_ACU } from '../table/storage-frame-v2-types';

export interface ChatTemplateReconcileInput_ACU {
  baselineData: TableDataObject_ACU;
  templateData: TableDataObject_ACU;
  lifecycle?: TableSheetLifecycleProjectionV2_ACU;
  destructiveChangeConfirmed: boolean;
  hardDeleteMissingSheets?: boolean;
  storageMode?: StorageMode;
}

export interface ChatTemplateReconcileAudit_ACU {
  sheetKey: string;
  match: 'matched' | 'introduced' | 'deleted';
  baselineSheetKey?: string;
  templateSheetKey?: string;
  resolvedSheetKey: string;
  baselineName?: string;
  templateName?: string;
  canonicalName?: string;
  inheritedColumns: string[];
  addedColumns: string[];
  deletedColumns: string[];
  hiddenColumns: string[];
  physicalColumnMappings: Array<{ fromPhysicalName: string; toPhysicalName: string }>;
  fills: Array<{ physicalName: string; kind: string; literal: unknown }>;
  affectedRowCount: number;
  metadataChanged: boolean;
  metadataChangedFields: string[];
  destructiveChangeConfirmed: boolean;
  operations: Array<{ kind: string; contractVersion?: number; beforeSchemaDigest?: string; targetSchemaDigest?: string }>;
}

export interface ChatTemplateReconcilePlan_ACU {
  candidateData: TableDataObject_ACU;
  sheetChanges: TemplateSheetChange_ACU[];
  deletedSheetKeys: string[];
  hiddenSheetKeys: string[];
  audit: ChatTemplateReconcileAudit_ACU[];
  blockers: string[];
}

export async function reconcileChatTemplate_ACU(input: ChatTemplateReconcileInput_ACU): Promise<ChatTemplateReconcilePlan_ACU> {
  const baselineData = clone_ACU(input.baselineData);
  const rawTemplateData = clone_ACU(input.templateData);
  const blockers: string[] = [];
  const deletedSheetKeys: string[] = [];
  const hiddenSheetKeys: string[] = [];
  const audit: ChatTemplateReconcileAudit_ACU[] = [];
  const normalization = normalizeTemplateRowIds_ACU(rawTemplateData, {
    syncDdl: input.storageMode !== 'native',
    rejectCrossSourceDuplicateRowIds: false,
    validateExistingDdl: false,
  });
  if (normalization.blockers.length > 0) {
    return emptyPlan_ACU(baselineData, audit, normalization.blockers.map(item => item.message));
  }

  const templateData = normalization.templateData;
  if (input.storageMode !== 'native') {
    const baselineFallback = applyMissingDdlFallback_ACU(baselineData, '当前聊天基线');
    if (baselineFallback.blockers.length > 0) {
      return emptyPlan_ACU(baselineData, audit, baselineFallback.blockers);
    }
    const templateFallback = applyMissingDdlFallback_ACU(templateData, '目标模板');
    if (templateFallback.blockers.length > 0) {
      return emptyPlan_ACU(baselineData, audit, templateFallback.blockers);
    }
  }

  const candidateData = stripRuntimeSeedRows_ACU(baselineData);
  candidateData.mate = clone_ACU(templateData.mate || baselineData.mate);
  for (const [key, sheet] of listSheets_ACU(baselineData)) {
    try { validateBaselineSheetRows_ACU(sheet); } catch (error: any) { blockers.push(`当前聊天表「${sheet.name || key}」历史数据无效：${error?.message || String(error)}`); }
  }
  const staleLegacyBaselineKeys = resolveStaleLegacyBaselineSheetKeys_ACU(baselineData, templateData);
  const baselineByName = indexSheetsByName_ACU(baselineData, '当前聊天', blockers, staleLegacyBaselineKeys);
  const templateByName = indexSheetsByName_ACU(templateData, '导入模板', blockers);
  validateTableAliasDeclarations_ACU(baselineData, '当前聊天', blockers, staleLegacyBaselineKeys);
  validateTableAliasDeclarations_ACU(templateData, '导入模板', blockers);
  if (blockers.length > 0) return emptyPlan_ACU(baselineData, audit, blockers);

  const matchedKeys = new Set<string>();
  const rebaseKeys = new Set<string>();
  const revealKeys = new Set<string>();
  const nameClaimedBaselineKeys = new Set<string>(staleLegacyBaselineKeys);
  for (const [canonicalName] of templateByName) {
    const claimed = baselineByName.get(canonicalName);
    if (claimed) nameClaimedBaselineKeys.add(claimed.key);
  }
  for (const [canonicalName, templateEntry] of templateByName) {
    const matchedByName = baselineByName.get(canonicalName);
    const occupiedByKey = baselineData[templateEntry.key] as Sheet_ACU | undefined;
    if (matchedByName && occupiedByKey && matchedByName.key !== templateEntry.key) {
      blockers.push(`表「${templateEntry.sheet.name || templateEntry.key}」的名称匹配当前聊天 key「${matchedByName.key}」，但模板 key「${templateEntry.key}」已被表「${occupiedByKey.name || templateEntry.key}」占用，无法唯一协调。`);
      continue;
    }
    let previous = matchedByName;
    if (!previous) {
      const aliasMatches = findExplicitTableAliasMatches_ACU(templateEntry.sheet, baselineData, nameClaimedBaselineKeys);
      if (aliasMatches.length > 1) {
        blockers.push(`表「${templateEntry.sheet.name || templateEntry.key}」的显式历史别名同时匹配多张当前聊天表，无法唯一协调。`);
        continue;
      }
      previous = aliasMatches[0];
    }
    if (!previous) {
      const introducedKey = buildStableSheetKeyCandidate_ACU(templateEntry.sheet.name);
      if (!introducedKey) {
        blockers.push(`新增表「${templateEntry.sheet.name || templateEntry.key}」缺少可用于派生 key 的有效显示名。`);
        continue;
      }
      const lifecycleEntry = input.lifecycle?.statusBySheetKey?.[introducedKey];
      if (lifecycleEntry) {
        if (lifecycleEntry.status === 'hidden') {
          const revealed = asIntroducedSheet_ACU(templateEntry.sheet, introducedKey);
          candidateData[introducedKey] = revealed;
          audit.push({ sheetKey: introducedKey, resolvedSheetKey: introducedKey, match: 'introduced', templateSheetKey: templateEntry.key, templateName: templateEntry.sheet.name, canonicalName, inheritedColumns: [], addedColumns: headers_ACU(revealed).slice(1), deletedColumns: [], hiddenColumns: [], physicalColumnMappings: [], fills: [], affectedRowCount: Math.max(0, revealed.content.length - 1), metadataChanged: false, metadataChangedFields: [], destructiveChangeConfirmed: false, operations: [] });
          revealKeys.add(introducedKey);
          continue;
        }
        if (lifecycleEntry.status === 'indeterminate') {
          blockers.push(`表「${templateEntry.sheet.name || templateEntry.key}」(${introducedKey}) 的历史生命周期无法判定（indeterminate），已阻止模板提交。请先在数据管理中检查并恢复 V2 历史。`);
          continue;
        }
      }
      const occupiedByIntroducedKey = candidateData[introducedKey] as Sheet_ACU | undefined;
      if (occupiedByIntroducedKey) {
        blockers.push(`新增表「${templateEntry.sheet.name || templateEntry.key}」派生 key「${introducedKey}」与当前表「${occupiedByIntroducedKey.name || introducedKey}」冲突；两张不同名称的表不能共享同一 key。`);
        continue;
      }
      try {
        const introduced = asIntroducedSheet_ACU(templateEntry.sheet, introducedKey);
        candidateData[introducedKey] = introduced;
        audit.push({ sheetKey: introducedKey, resolvedSheetKey: introducedKey, match: 'introduced', templateSheetKey: templateEntry.key, templateName: templateEntry.sheet.name, canonicalName, inheritedColumns: [], addedColumns: headers_ACU(introduced).slice(1), deletedColumns: [], hiddenColumns: [], physicalColumnMappings: [], fills: [], affectedRowCount: Math.max(0, introduced.content.length - 1), metadataChanged: false, metadataChangedFields: [], destructiveChangeConfirmed: false, operations: [] });
      } catch (error: any) {
        blockers.push(`新增表「${templateEntry.sheet.name || templateEntry.key}」(${introducedKey}) 无法引入：${error?.message || String(error)}`);
      }
      continue;
    }
    if (matchedKeys.has(previous.key)) {
      blockers.push(`导入模板中的多个表同时匹配当前聊天表「${previous.sheet.name || previous.key}」（key=${previous.key}），无法唯一协调。`);
      continue;
    }
    matchedKeys.add(previous.key);
    try {
      const reconciled = reconcileMatchedSheet_ACU(
        previous.sheet,
        templateEntry.sheet,
        previous.key,
        templateEntry.key,
        input.storageMode === 'native' ? 'native' : 'sqlite',
      );
      if (typeof reconciled.sheet?.sourceData?.ddl === 'string' && reconciled.sheet.sourceData.ddl.trim()) {
        reconciled.sheet.sourceData.ddl = rebindCreateTableName_ACU(reconciled.sheet.sourceData.ddl, previous.key);
      }
      candidateData[previous.key] = reconciled.sheet;
      if (reconciled.changed) rebaseKeys.add(previous.key);
      audit.push(reconciled.audit);
    } catch (error: any) {
      blockers.push(`表「${templateEntry.sheet.name || templateEntry.key}」无法协调（baselineKey=${previous.key} → templateKey=${templateEntry.key}）：${error?.message || String(error)}`);
    }
  }
  for (const [key, sheet] of listSheets_ACU(baselineData)) {
    if (matchedKeys.has(key)) continue;
    if (input.hardDeleteMissingSheets === true) {
      if (!input.destructiveChangeConfirmed) blockers.push(`删除表「${sheet.name || key}」需要显式确认。`);
      deletedSheetKeys.push(key);
      delete (candidateData as any)[key];
      audit.push({ sheetKey: key, resolvedSheetKey: key, match: 'deleted', baselineSheetKey: key, baselineName: sheet.name, canonicalName: canonicalizeDisplayName_ACU(sheet.name), inheritedColumns: [], addedColumns: [], deletedColumns: headers_ACU(sheet).slice(1), hiddenColumns: [], physicalColumnMappings: [], fills: [], affectedRowCount: Math.max(0, sheet.content.length - 1), metadataChanged: false, metadataChangedFields: [], destructiveChangeConfirmed: input.destructiveChangeConfirmed, operations: [] });
    } else {
      const lifecycleEntry = input.lifecycle?.statusBySheetKey?.[key];
      if (lifecycleEntry?.status === 'indeterminate') {
        blockers.push(`表「${sheet.name || key}」(${key}) 的历史生命周期无法判定（indeterminate），已阻止隐藏操作。请先在数据管理中检查并恢复 V2 历史。`);
        continue;
      }
      hiddenSheetKeys.push(key);
      delete (candidateData as any)[key];
      audit.push({ sheetKey: key, resolvedSheetKey: key, match: 'deleted', baselineSheetKey: key, baselineName: sheet.name, canonicalName: canonicalizeDisplayName_ACU(sheet.name), inheritedColumns: [], addedColumns: [], deletedColumns: [], hiddenColumns: headers_ACU(sheet).slice(1), physicalColumnMappings: [], fills: [], affectedRowCount: Math.max(0, sheet.content.length - 1), metadataChanged: false, metadataChangedFields: [], destructiveChangeConfirmed: input.destructiveChangeConfirmed, operations: [] });
    }
  }
  if (blockers.length > 0) return emptyPlan_ACU(baselineData, audit, blockers);

  const sheetChanges: TemplateSheetChange_ACU[] = [];
  for (const [key, sheet] of listSheets_ACU(candidateData)) {
    if (revealKeys.has(key)) {
      sheetChanges.push({ kind: 'reveal', sheetKey: key, sheetData: sheet });
      audit.find(item => item.sheetKey === key)?.operations.push({ kind: 'reveal' });
    } else if (!baselineData[key]) {
      sheetChanges.push({ kind: 'introduction', sheetKey: key, sheetData: sheet });
      audit.find(item => item.sheetKey === key)?.operations.push({ kind: 'introduction' });
    } else if (rebaseKeys.has(key)) {
      sheetChanges.push({ kind: 'rebase', sheetKey: key, sheetData: sheet });
      audit.find(item => item.sheetKey === key)?.operations.push({ kind: 'rebase' });
    }
  }
  for (const key of hiddenSheetKeys) {
    sheetChanges.push({ kind: 'hide', sheetKey: key, sheetData: clone_ACU(baselineData[key]) as Sheet_ACU });
    audit.find(item => item.sheetKey === key)?.operations.push({ kind: 'hide' });
  }
  candidateData.mate = clone_ACU(candidateData.mate);
  if (input.storageMode !== 'native') {
    for (const [key, sheet] of listSheets_ACU(candidateData)) {
      try {
        const validation = validateDDLTextAgainstHeaders_ACU(String(sheet.sourceData?.ddl || ''), headers_ACU(sheet));
        if (validation.valid) continue;
        return emptyPlan_ACU(baselineData, audit, [
          `完整 replay candidate DDL/表头预检失败: ${key}: ${validation.message}`,
        ]);
      } catch (error: any) {
        return emptyPlan_ACU(baselineData, audit, [
          `完整 replay candidate DDL/表头预检失败: ${key}: ${error?.message || String(error)}`,
        ]);
      }
    }
  }

  for (const [key, sheet] of listSheets_ACU(candidateData)) {
    try {
      getSheetColumnProjection_ACU(sheet);
    } catch (error: any) {
      return emptyPlan_ACU(baselineData, audit, [
        `完整 replay candidate 列投影预检失败: ${key}: ${error?.message || String(error)}`,
      ]);
    }
  }

  if (input.storageMode !== 'native') {
    try {
      await hydrateTableDataStrict_ACU(candidateData, { allowRuntimeDdlFallback: true });
    } catch (error: any) {
      return emptyPlan_ACU(baselineData, audit, [
        `完整 replay candidate SQLite hydrate 失败: ${error?.message || String(error)}`,
      ]);
    }
  }
  for (const key of deletedSheetKeys) audit.find(item => item.sheetKey === key)?.operations.push({ kind: 'delete' });
  return { candidateData, sheetChanges, deletedSheetKeys, hiddenSheetKeys, audit, blockers: [] };
}


interface SheetEntry_ACU { key: string; sheet: Sheet_ACU; }

function stripRuntimeSeedRows_ACU(data: TableDataObject_ACU): TableDataObject_ACU {
  const clone = clone_ACU(data);
  for (const [, sheet] of listSheets_ACU(clone)) delete sheet.seedRows;
  return clone;
}

function emptyPlan_ACU(candidateData: TableDataObject_ACU, audit: ChatTemplateReconcileAudit_ACU[], blockers: string[]): ChatTemplateReconcilePlan_ACU {
  return {
    candidateData: stripRuntimeSeedRows_ACU(candidateData),
    sheetChanges: [],
    deletedSheetKeys: [],
    hiddenSheetKeys: [],
    audit: audit.map(item => ({ ...item, operations: [] as ChatTemplateReconcileAudit_ACU['operations'] })),
    blockers,
  };
}

function clone_ACU<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function listSheets_ACU(data: TableDataObject_ACU): Array<[string, Sheet_ACU]> {
  return Object.keys(data || {}).filter(key => key.startsWith('sheet_'))
    .map(key => [key, (data as any)[key]] as [string, Sheet_ACU])
    .filter(([, sheet]) => !!sheet && typeof sheet === 'object' && !Array.isArray(sheet));
}

const SHEET_KEY_CONFUSABLE_HINT_ACU = '请核对完整 sheetKey（大写 I、小写 l、数字 1 等字符在普通字体下极易混淆）';

function describeSheetForDiagnostic_ACU(entry: SheetEntry_ACU): string {
  return `「${entry.sheet.name || entry.key}」(${entry.key}, ${sheetDataRowCount_ACU(entry.sheet)} 行)`;
}

function indexSheetsByName_ACU(
  data: TableDataObject_ACU,
  label: string,
  blockers: string[],
  excludedKeys: ReadonlySet<string> = new Set(),
): Map<string, SheetEntry_ACU> {
  const entries = new Map<string, SheetEntry_ACU>();
  for (const [key, sheet] of listSheets_ACU(data)) {
    if (excludedKeys.has(key)) continue;
    const canonicalName = canonicalizeDisplayName_ACU(sheet.name);
    if (!canonicalName) {
      blockers.push(`${label}存在空表名：${key}。`);
      continue;
    }
    const existing = entries.get(canonicalName);
    if (existing) {
      blockers.push(`${label}表名规范化重复：${describeSheetForDiagnostic_ACU(existing)}与${describeSheetForDiagnostic_ACU({ key, sheet })}规范化后同名「${canonicalName}」，同一逻辑表被两个 sheetKey 同时持有。${SHEET_KEY_CONFUSABLE_HINT_ACU}。`);
      continue;
    }
    entries.set(canonicalName, { key, sheet });
  }
  return entries;
}

function validateTableAliasDeclarations_ACU(
  data: TableDataObject_ACU,
  label: string,
  blockers: string[],
  excludedKeys: ReadonlySet<string> = new Set(),
): void {
  const ownerByIdentity = new Map<string, SheetEntry_ACU>();
  for (const entry of listSheets_ACU(data).map(([key, sheet]) => ({ key, sheet }))) {
    if (excludedKeys.has(entry.key)) continue;
    const identities = [entry.sheet.name, ...getExplicitTableAliases_ACU(entry.sheet)];
    for (const identity of identities) {
      const canonical = canonicalizeDisplayName_ACU(identity);
      if (!canonical) continue;
      const owner = ownerByIdentity.get(canonical);
      if (!owner) {
        ownerByIdentity.set(canonical, entry);
        continue;
      }
      if (owner.key !== entry.key) {
        blockers.push(`${label}表别名规范化重复：${describeSheetForDiagnostic_ACU(owner)}与${describeSheetForDiagnostic_ACU(entry)}都声明了「${String(identity).trim()}」。${SHEET_KEY_CONFUSABLE_HINT_ACU}。`);
      }
    }
  }
}

function getExplicitTableAliases_ACU(sheet: Sheet_ACU): string[] {
  const raw = (sheet.sourceData as unknown as Record<string, unknown> | undefined)?.tableAliases;
  if (!Array.isArray(raw)) return [];
  return raw.map(value => String(value ?? '').trim()).filter(Boolean);
}

function sheetDataRowCount_ACU(sheet: Sheet_ACU): number {
  return Array.isArray(sheet?.content) ? Math.max(0, sheet.content.length - 1) : 0;
}

function sheetIdentityCanonicals_ACU(sheet: Sheet_ACU): Set<string> {
  return new Set(
    [sheet.name, ...getExplicitTableAliases_ACU(sheet)]
      .map(canonicalizeDisplayName_ACU)
      .filter(Boolean),
  );
}

function identitySetsIntersect_ACU(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  for (const identity of left) if (right.has(identity)) return true;
  return false;
}

function resolveStaleLegacyBaselineSheetKeys_ACU(baselineData: TableDataObject_ACU, templateData: TableDataObject_ACU): Set<string> {
  const baselineEntries = listSheets_ACU(baselineData).map(([key, sheet]) => ({
    key,
    sheet,
    identities: sheetIdentityCanonicals_ACU(sheet),
    rowCount: sheetDataRowCount_ACU(sheet),
  }));
  type BaselineEntry = typeof baselineEntries[number];
  const templateEntries = listSheets_ACU(templateData).map(([key, sheet]) => ({ key, name: canonicalizeDisplayName_ACU(sheet.name) }));
  const templateKeys = new Set(templateEntries.map(entry => entry.key));
  const templateNames = new Set(templateEntries.map(entry => entry.name).filter(Boolean));
  const templateClaimers = (entry: BaselineEntry): Set<string> => {
    const name = canonicalizeDisplayName_ACU(entry.sheet.name);
    return new Set(templateEntries.filter(template => template.key === entry.key || (!!name && template.name === name)).map(template => template.key));
  };
  const survivorCriteria: Array<(entry: BaselineEntry) => boolean> = [
    entry => templateKeys.has(entry.key),
    entry => templateNames.has(canonicalizeDisplayName_ACU(entry.sheet.name)),
    entry => buildStableSheetKeyCandidate_ACU(entry.sheet.name) === entry.key,
  ];
  const pickSurvivor = (a: BaselineEntry, b: BaselineEntry): { survivor: BaselineEntry; candidate: BaselineEntry } | null => {
    const aClaimers = templateClaimers(a);
    const bClaimers = templateClaimers(b);
    if (aClaimers.size > 0 && bClaimers.size > 0 && ![...aClaimers].some(key => bClaimers.has(key))) return null;
    for (const criterion of survivorCriteria) {
      const aMatches = criterion(a);
      const bMatches = criterion(b);
      if (aMatches === bMatches) continue;
      return aMatches ? { survivor: a, candidate: b } : { survivor: b, candidate: a };
    }
    return null;
  };

  const stale = new Set<string>();
  const survivors = new Set<string>();
  for (let left = 0; left < baselineEntries.length; left += 1) {
    for (let right = left + 1; right < baselineEntries.length; right += 1) {
      const a = baselineEntries[left];
      const b = baselineEntries[right];
      if (!identitySetsIntersect_ACU(a.identities, b.identities)) continue;
      const decision = pickSurvivor(a, b);
      if (!decision) continue;
      if (decision.candidate.rowCount > 0) continue;
      stale.add(decision.candidate.key);
      survivors.add(decision.survivor.key);
    }
  }
  for (const key of survivors) {
    if (stale.has(key)) return new Set();
  }
  return stale;
}

function findExplicitTableAliasMatches_ACU(template: Sheet_ACU, baselineData: TableDataObject_ACU, excludedBaselineKeys: ReadonlySet<string>): SheetEntry_ACU[] {
  const identities = new Set([
    canonicalizeDisplayName_ACU(template.name),
    ...getExplicitTableAliases_ACU(template).map(canonicalizeDisplayName_ACU),
  ].filter(Boolean));
  if (identities.size === 0) return [];
  return listSheets_ACU(baselineData)
    .map(([key, sheet]) => ({ key, sheet }))
    .filter(entry => !excludedBaselineKeys.has(entry.key))
    .filter(entry => {
      const baselineIdentities = [entry.sheet.name, ...getExplicitTableAliases_ACU(entry.sheet)]
        .map(canonicalizeDisplayName_ACU);
      return baselineIdentities.some(identity => identities.has(identity));
    });
}

function accumulateTableAliases_ACU(sheet: Sheet_ACU, before: Sheet_ACU, template: Sheet_ACU): void {
  if (!sheet.sourceData || typeof sheet.sourceData !== 'object') sheet.sourceData = {} as Sheet_ACU['sourceData'];
  const currentName = canonicalizeDisplayName_ACU(sheet.name);
  const aliases = [
    ...getExplicitTableAliases_ACU(before),
    ...getExplicitTableAliases_ACU(template),
    before.name,
  ];
  const seen = new Set<string>();
  const normalized = aliases.filter(alias => {
    const canonical = canonicalizeDisplayName_ACU(alias);
    if (!canonical || canonical === currentName || seen.has(canonical)) return false;
    seen.add(canonical);
    return true;
  });
  if (normalized.length > 0) sheet.sourceData.tableAliases = normalized;
  else delete sheet.sourceData.tableAliases;
}

function applyMissingDdlFallback_ACU(data: TableDataObject_ACU, sourceLabel: string): { blockers: string[] } {
  const blockers: string[] = [];
  for (const [key, sheet] of listSheets_ACU(data)) {
    if (!sheet || typeof sheet !== 'object') continue;
    const rawDdl = (sheet as any).sourceData?.ddl;
    const hasNonEmptyDdl = typeof rawDdl === 'string' && rawDdl.trim().length > 0;
    if (hasNonEmptyDdl) continue;
    if (!(sheet as any).sourceData || typeof (sheet as any).sourceData !== 'object') {
      (sheet as any).sourceData = {};
    }
    try {
      const tableName = (sheet as any).uid || key;
      (sheet as any).sourceData.ddl = generateDDL(sheet, tableName);
      const headers = Array.isArray((sheet as any).content?.[0])
        ? (sheet as any).content[0].map((value: unknown) => String(value ?? ''))
        : [];
      const validation = validateDDLTextAgainstHeaders_ACU((sheet as any).sourceData.ddl, headers);
      if (!validation.valid) {
        blockers.push(`${sourceLabel} 表「${(sheet as any).name || key}」（${key}）生成的 fallback DDL 校验失败：${validation.message}`);
      }
    } catch (error: any) {
      blockers.push(`${sourceLabel} 表「${(sheet as any).name || key}」（${key}）缺失 DDL fallback 失败：${error?.message || String(error)}`);
    }
  }
  return { blockers };
}

function headers_ACU(sheet: Sheet_ACU): string[] {
  const headers = sheet?.content?.[0];
  if (!Array.isArray(headers) || headers[0] !== 'row_id') throw new Error('缺少 row_id 首列表头。');
  return headers.map(value => String(value ?? ''));
}

function asIntroducedSheet_ACU(sheet: Sheet_ACU, sheetKey: string): Sheet_ACU {
  const clone = clone_ACU(sheet);
  clone.uid = sheetKey;
  const headers = headers_ACU(clone);
  const templateRows = Array.isArray(clone.content) ? clone.content.slice(1) : [];
  const seedRows = Array.isArray(clone.seedRows) ? clone.seedRows : [];
  const dataRows = templateRows.length > 0 ? templateRows : seedRows;
  clone.content = dataRows.length > 0
    ? [headers, ...assignMissingRowIds_ACU(dataRows.map(row => normalizeIntroducedRow_ACU(row, headers.length, sheetKey)))]
    : [headers];
  delete clone.seedRows;
  if (dataRows.length > 0) validateBaselineSheetRows_ACU(clone);
  return clone;
}

function assignMissingRowIds_ACU(rows: string[][]): string[][] {
  const reserved = createStableRowIdReservation_ACU(rows);
  for (const row of rows) {
    const rowId = row[0] === null || row[0] === undefined ? '' : String(row[0]).trim();
    row[0] = rowId || allocateStableRowId_ACU(reserved);
  }
  return rows;
}

function normalizeIntroducedRow_ACU(row: unknown, headerWidth: number, sheetKey: string): string[] {
  const cells: string[] = (Array.isArray(row) ? row : [row]).map(cell => (cell === null || cell === undefined ? '' : String(cell)));
  if (cells.length > headerWidth) {
    throw new Error(`模板数据行宽度为 ${cells.length}，超过表头 ${headerWidth} 列（${sheetKey}）。`);
  }
  while (cells.length < headerWidth) cells.push('');
  return cells;
}


function validateBaselineSheetRows_ACU(sheet: Sheet_ACU): void {
  const headers = headers_ACU(sheet);
  const rowIds = new Set<string>();
  for (let index = 1; index < sheet.content.length; index += 1) {
    const row = sheet.content[index];
    if (!Array.isArray(row)) throw new Error(`第 ${index + 1} 行不是数组。`);
    if (row.length !== headers.length) throw new Error(`第 ${index + 1} 行宽度为 ${row.length}，应为 ${headers.length}。`);
    const rowId = String(row[0] ?? '').trim();
    if (!rowId) throw new Error(`第 ${index + 1} 行 row_id 为空。`);
    if (rowIds.has(rowId)) throw new Error(`row_id 重复：${rowId}。`);
    rowIds.add(rowId);
  }
}

export function reconcileRevealedSheetWithTemplate_ACU(
  restoredSheet: Sheet_ACU,
  templateSheet: Sheet_ACU,
  sheetKey: string,
  contract: 'native' | 'sqlite',
): { sheet: Sheet_ACU; audit: ChatTemplateReconcileAudit_ACU; changed: boolean } {
  const restored = clone_ACU(restoredSheet);
  const template = clone_ACU(templateSheet);
  try {
    validateBaselineSheetRows_ACU(restored);
  } catch (error: any) {
    throw new Error(`reveal 恢复数据不合法（${sheetKey}）：${error?.message || String(error)}`);
  }
  if (contract === 'sqlite') {
    for (const [label, sheet] of [['reveal 恢复数据', restored], ['reveal 目标模板结构', template]] as const) {
      const fallback = applyMissingDdlFallback_ACU({ [sheetKey]: sheet } as unknown as TableDataObject_ACU, label);
      if (fallback.blockers.length > 0) throw new Error(fallback.blockers.join('；'));
    }
  }
  const reconciled = reconcileMatchedSheet_ACU(restored, template, sheetKey, sheetKey, contract);
  getSheetColumnProjection_ACU(reconciled.sheet);
  if (contract === 'sqlite') {
    const validation = validateDDLTextAgainstHeaders_ACU(String(reconciled.sheet.sourceData?.ddl || ''), headers_ACU(reconciled.sheet));
    if (!validation.valid) {
      throw new Error(`reveal 再协调结果 DDL 校验失败（${sheetKey}）：${validation.message}`);
    }
  }
  return { sheet: reconciled.sheet, audit: reconciled.audit, changed: reconciled.changed };
}

function reconcileMatchedSheet_ACU(before: Sheet_ACU, template: Sheet_ACU, sheetKey: string, templateSheetKey: string, contract: 'native' | 'sqlite'): {
  sheet: Sheet_ACU;
  changed: boolean;
  audit: ChatTemplateReconcileAudit_ACU;
  meta?: Record<string, any>;
} {
  const sqlite = contract === 'sqlite';
  const beforeHeaders = headers_ACU(before);
  const targetHeaders = headers_ACU(template);
  const beforeColumns = sqlite ? parseDDLColumnInfos_ACU(String(before.sourceData?.ddl || '')) : [];
  const targetColumns = sqlite ? parseDDLColumnInfos_ACU(String(template.sourceData?.ddl || '')) : [];
  if (sqlite && (beforeColumns.length !== beforeHeaders.length || targetColumns.length !== targetHeaders.length)) throw new Error('DDL 与表头列数不一致。');
  const beforeEntries = beforeHeaders.slice(1).map((name, index) => ({
    canonical: canonicalizeDisplayName_ACU(name), index: index + 1, physical: sqlite ? beforeColumns[index + 1].sqlName : name, header: name,
  }));
  const targetEntries = targetHeaders.slice(1).map((name, index) => ({
    canonical: canonicalizeDisplayName_ACU(name), index: index + 1, physical: sqlite ? targetColumns[index + 1].sqlName : name, header: name, column: sqlite ? targetColumns[index + 1] : null,
  }));
  const beforeByCanonical = new Map(beforeEntries.map(column => [column.canonical, column]));
  const targetByCanonical = new Map(targetEntries.map(column => [column.canonical, column]));
  if (beforeByCanonical.size !== beforeHeaders.length - 1 || targetByCanonical.size !== targetHeaders.length - 1
    || (!sqlite && (beforeEntries.some(entry => !entry.canonical) || targetEntries.some(entry => !entry.canonical)))) {
    throw new Error(`表「${before.name || sheetKey}」(${sheetKey}) → 模板表「${template.name || templateSheetKey}」(${templateSheetKey}) 存在空列或规范化重复列。`);
  }
  const beforeByPhysical = new Map(beforeEntries.map(column => [column.physical.toLowerCase(), column]));
  const targetByPhysical = new Map(targetEntries.map(column => [column.physical.toLowerCase(), column]));
  if (beforeByPhysical.size !== beforeEntries.length || targetByPhysical.size !== targetEntries.length) throw new Error(`表「${before.name || sheetKey}」(${sheetKey}) → 模板表「${template.name || templateSheetKey}」(${templateSheetKey}) ${sqlite ? 'DDL 存在重复 physical column' : '存在大小写不敏感的重复表头'}。`);

  const hasBaselineRows = before.content.length > 1;

  const matchedBeforeCanonical = new Set<string>();
  const matchedTargetCanonical = new Set<string>();
  const targetSourceByCanonical = new Map<string, typeof beforeEntries[number]>();
  const mappings: Array<{ fromPhysicalName: string; toPhysicalName: string }> = [];
  const inheritedColumns: string[] = [];
  for (const [canonicalName, target] of targetByCanonical) {
    const source = beforeByCanonical.get(canonicalName);
    if (!source) continue;
    matchedBeforeCanonical.add(source.canonical);
    matchedTargetCanonical.add(target.canonical);
    targetSourceByCanonical.set(target.canonical, source);
    inheritedColumns.push(target.header);
    if (source.physical !== target.physical) mappings.push({ fromPhysicalName: source.physical, toPhysicalName: target.physical });
  }

  if (sqlite) {
    for (const target of targetEntries) {
      if (matchedTargetCanonical.has(target.canonical)) continue;
      const source = beforeByPhysical.get(target.physical.toLowerCase());
      if (!source || matchedBeforeCanonical.has(source.canonical)) continue;
      matchedBeforeCanonical.add(source.canonical);
      matchedTargetCanonical.add(target.canonical);
      targetSourceByCanonical.set(target.canonical, source);
      inheritedColumns.push(target.header);
      if (source.physical !== target.physical) {
        mappings.push({ fromPhysicalName: source.physical, toPhysicalName: target.physical });
      }
    }
  }

  const aliasCanonicalToPhysical = buildColumnAliasIndex_ACU(before, template);
  for (const target of targetEntries) {
    if (matchedTargetCanonical.has(target.canonical)) continue;
    const aliasCanonicals = aliasCanonicalToPhysical.get(target.physical.toLowerCase());
    if (!aliasCanonicals) continue;
    const candidates = [...new Set(aliasCanonicals)]
      .map(alias => beforeByCanonical.get(alias))
      .filter((entry): entry is typeof beforeEntries[number] => !!entry && !matchedBeforeCanonical.has(entry.canonical));
    const unique = [...new Map(candidates.map(entry => [entry.canonical, entry])).values()];
    if (unique.length !== 1) continue;
    const source = unique[0];
    matchedBeforeCanonical.add(source.canonical);
    matchedTargetCanonical.add(target.canonical);
    targetSourceByCanonical.set(target.canonical, source);
    inheritedColumns.push(target.header);
    if (source.physical !== target.physical) {
      mappings.push({ fromPhysicalName: source.physical, toPhysicalName: target.physical });
    }
  }

  if (!sqlite) {
    const beforeAliasMap = (before.sourceData as Record<string, any> | undefined)?.columnAliases;
    for (const target of targetEntries) {
      if (matchedTargetCanonical.has(target.canonical)) continue;
      if (!beforeAliasMap || typeof beforeAliasMap !== 'object' || Array.isArray(beforeAliasMap)) break;
      const candidates = beforeEntries.filter(entry => {
        if (matchedBeforeCanonical.has(entry.canonical)) return false;
        const aliases = beforeAliasMap[entry.physical];
        if (!Array.isArray(aliases)) return false;
        return aliases.some(alias => canonicalizeDisplayName_ACU(alias) === target.canonical);
      });
      if (candidates.length !== 1) continue;
      const source = candidates[0];
      matchedBeforeCanonical.add(source.canonical);
      matchedTargetCanonical.add(target.canonical);
      targetSourceByCanonical.set(target.canonical, source);
      inheritedColumns.push(target.header);
      if (source.physical !== target.physical) {
        mappings.push({ fromPhysicalName: source.physical, toPhysicalName: target.physical });
      }
    }
  }

  let hiddenEntries = beforeEntries.filter(column => !matchedBeforeCanonical.has(column.canonical));
  const addedColumns = targetEntries.filter(column => !matchedTargetCanonical.has(column.canonical)).map(column => column.header);
  const hiddenPhysicalNames = new Set(hiddenEntries.map(column => column.physical.toLowerCase()));
  const reusedPhysicalNames = targetEntries
    .filter(column => !matchedTargetCanonical.has(column.canonical) && hiddenPhysicalNames.has(column.physical.toLowerCase()))
    .map(column => column.physical);
  const droppedColumns: string[] = [];
  if (reusedPhysicalNames.length > 0) {
    if (hasBaselineRows) {
      const conflictDetails = reusedPhysicalNames.map(physical => {
        const hidden = hiddenEntries.find(entry => entry.physical.toLowerCase() === physical.toLowerCase());
        const target = targetEntries.find(entry => entry.physical.toLowerCase() === physical.toLowerCase());
        return `physical=${physical}（休眠列「${hidden?.header}」→ 目标列「${target?.header}」）`;
      }).join('；');
      throw new Error(`表「${before.name || sheetKey}」(${sheetKey}) → 模板表「${template.name || templateSheetKey}」(${templateSheetKey})：休眠列与目标可见列存在同名 physical column${sqlite ? '，产出重复列名 DDL，SQLite 建表会失败' : ''}。冲突：${conflictDetails}。baseline 行数=${before.content.length - 1}。`);
    }
    const collidingPhysical = new Set(reusedPhysicalNames.map(name => name.toLowerCase()));
    droppedColumns.push(...hiddenEntries.filter(entry => collidingPhysical.has(entry.physical.toLowerCase())).map(entry => entry.header));
    hiddenEntries = hiddenEntries.filter(entry => !collidingPhysical.has(entry.physical.toLowerCase()));
  }
  const hiddenColumns = hiddenEntries.map(column => column.header);
  const fillAudit: Array<{ physicalName: string; kind: string; literal: unknown }> = [];
  const fillByTargetCanonical = new Map<string, string | null>();
  for (const target of targetEntries) {
    if (matchedTargetCanonical.has(target.canonical)) continue;
    let value: string | null = null;
    let kind = 'null';
    if (sqlite) {
      const literal = parseDDLSafeDefaultLiteral_ACU(target.column!.defaultExpression);
      if (literal) { value = literalToCellValue_ACU(literal); kind = 'literal_default'; }
      else if (target.column!.isNotNull) { value = ''; kind = 'empty_not_null'; }
    }
    fillByTargetCanonical.set(target.canonical, value);
    fillAudit.push({ physicalName: target.physical, kind, literal: value });
  }
  const sheet = clone_ACU(template);
  sheet.uid = before.uid;
  const retainedHiddenHeaders = hiddenEntries.map(entry => entry.header);
  const migratedRows: Array<Array<string | null>> = [];
  for (let rowIndex = 1; rowIndex < before.content.length; rowIndex += 1) {
    const beforeRow = before.content[rowIndex];
    const targetRow: Array<string | null> = [beforeRow[0] ?? null];
    for (const target of targetEntries) {
      const source = targetSourceByCanonical.get(target.canonical);
      if (source) targetRow.push(beforeRow[source.index] ?? null);
      else targetRow.push(fillByTargetCanonical.get(target.canonical) ?? null);
    }
    for (const hidden of hiddenEntries) targetRow.push(beforeRow[hidden.index] ?? null);
    migratedRows.push(targetRow);
  }
  const nextHeaders = [...targetHeaders, ...retainedHiddenHeaders];
  const templateRows = Array.isArray(template.content) ? template.content.slice(1) : [];
  const useTemplateRows = migratedRows.length === 0 && templateRows.length > 0;
  const adoptedRows: Array<Array<string | null>> = useTemplateRows
    ? adoptTemplateRowsForMatchedSheet_ACU(templateRows, targetEntries.length, retainedHiddenHeaders.length)
    : migratedRows;
  sheet.content = [nextHeaders, ...adoptedRows];
  sheet.sourceData = clone_ACU(template.sourceData || ({} as Sheet_ACU['sourceData']));
  let activePhysicalNames: string[];
  let retainedHiddenPhysicalNames: string[];
  if (sqlite) {
    const retainedHiddenColumns = hiddenEntries.map(entry => beforeColumns[entry.index]);
    const effectiveTargetColumns = targetColumns.map((column, index) => {
      if (index === 0) return column;
      const target = targetEntries[index - 1];
      const source = target ? targetSourceByCanonical.get(target.canonical) : undefined;
      if (!source || source.physical === column.sqlName) return column;
      return renamePhysicalColumn_ACU(column, source.physical);
    });
    sheet.sourceData.ddl = buildRetainedColumnDDL_ACU(before, template, effectiveTargetColumns, targetHeaders, retainedHiddenColumns, retainedHiddenHeaders);
    if (typeof sheet.sourceData?.ddl === 'string' && sheet.sourceData.ddl.trim()) {
      sheet.sourceData.ddl = rebindCreateTableName_ACU(sheet.sourceData.ddl, sheetKey);
    }
    activePhysicalNames = effectiveTargetColumns.map(column => column.sqlName);
    retainedHiddenPhysicalNames = retainedHiddenColumns.map(column => column.sqlName);
  } else {
    activePhysicalNames = [...targetHeaders];
    retainedHiddenPhysicalNames = retainedHiddenHeaders;
  }
  const activePhysical = new Set(activePhysicalNames.map(name => name.toLowerCase()));
  const previousHidden = hasBaselineRows
    ? getSheetColumnProjection_ACU(before).hiddenPhysicalColumns
    : (Array.isArray(before.sourceData?.hiddenPhysicalColumns) ? before.sourceData.hiddenPhysicalColumns : [])
      .map(value => String(value ?? '').trim())
      .filter(Boolean);
  const candidatePhysical = new Map([...activePhysicalNames, ...retainedHiddenPhysicalNames].map(name => [name.toLowerCase(), name]));
  const hiddenPhysicalColumns = [...previousHidden, ...retainedHiddenPhysicalNames]
    .filter(name => !activePhysical.has(name.toLowerCase()) && candidatePhysical.has(name.toLowerCase()))
    .filter((name, index, values) => values.findIndex(value => value.toLowerCase() === name.toLowerCase()) === index)
    .map(name => candidatePhysical.get(name.toLowerCase())!);
  if (previousHidden.length > 0 || hiddenPhysicalColumns.length > 0) sheet.sourceData.hiddenPhysicalColumns = hiddenPhysicalColumns;
  else delete sheet.sourceData.hiddenPhysicalColumns;
  const renamedColumns = targetEntries
    .map(target => {
      const source = targetSourceByCanonical.get(target.canonical);
      if (!source || source.canonical === target.canonical) return null;
      const physicalName = sqlite ? source.physical : target.physical;
      return { physicalName, previousHeader: source.header, nextHeader: target.header };
    })
    .filter((entry): entry is { physicalName: string; previousHeader: string; nextHeader: string } => !!entry);
  accumulateColumnAliases_ACU(
    sheet,
    before,
    template,
    renamedColumns,
    new Set(candidatePhysical.keys()),
  );
  accumulateTableAliases_ACU(sheet, before, template);
  delete sheet.seedRows;
  const meta = buildPersistentMetadataUpdate_ACU(before, sheet);
  const beforeProjection = clone_ACU(before); delete beforeProjection.seedRows;
  const changed = JSON.stringify(beforeProjection) !== JSON.stringify(sheet);
  return { sheet, changed, meta, audit: { sheetKey, resolvedSheetKey: sheetKey, match: 'matched', baselineSheetKey: sheetKey, templateSheetKey, baselineName: before.name,
    templateName: template.name, canonicalName: canonicalizeDisplayName_ACU(before.name), inheritedColumns, addedColumns, deletedColumns: droppedColumns, hiddenColumns,
    physicalColumnMappings: mappings, fills: fillAudit,
    affectedRowCount: before.content.length - 1, metadataChanged: !!meta, metadataChangedFields: meta ? Object.keys(meta) : [], destructiveChangeConfirmed: false, operations: [] } };
}

function renamePhysicalColumn_ACU(
  column: ReturnType<typeof parseDDLColumnInfos_ACU>[number],
  nextSqlName: string,
): ReturnType<typeof parseDDLColumnInfos_ACU>[number] {
  const definition = column.normalizedDefinition;
  const remainder = definition.slice(column.sqlName.length);
  if (!definition.startsWith(column.sqlName)) {
    throw new Error(`无法重绑定物理列名：列定义未以列名起头（${column.sqlName}）。`);
  }
  return { ...column, sqlName: nextSqlName, normalizedDefinition: `${nextSqlName}${remainder}` };
}

function adoptTemplateRowsForMatchedSheet_ACU(
  templateRows: unknown[],
  visibleColumnCount: number,
  hiddenColumnCount: number,
): Array<Array<string | null>> {
  const rows = templateRows.map(row => {
    const cells: Array<string | null> = (Array.isArray(row) ? row : [row])
      .map(cell => (cell === null || cell === undefined ? null : String(cell)));
    const expected = visibleColumnCount + 1;
    if (cells.length > expected) {
      throw new Error(`模板数据行宽度为 ${cells.length}，超过目标可见列 ${expected} 列。`);
    }
    while (cells.length < expected) cells.push(null);
    for (let index = 0; index < hiddenColumnCount; index += 1) cells.push(null);
    return cells;
  });
  const reserved = createStableRowIdReservation_ACU(rows);
  for (const row of rows) {
    const rowId = row[0] === null ? '' : String(row[0]).trim();
    row[0] = rowId || allocateStableRowId_ACU(reserved);
  }
  return rows;
}


function buildColumnAliasIndex_ACU(before: Sheet_ACU, template: Sheet_ACU): Map<string, string[]> {
  const index = new Map<string, string[]>();
  const absorb = (sheet: Sheet_ACU): void => {
    const raw = (sheet.sourceData as Record<string, any> | undefined)?.columnAliases;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    for (const [physicalName, aliases] of Object.entries(raw)) {
      const key = String(physicalName || '').trim().toLowerCase();
      if (!key || !Array.isArray(aliases)) continue;
      const canonicals = (aliases as unknown[])
        .map(alias => canonicalizeDisplayName_ACU(alias))
        .filter(Boolean);
      if (canonicals.length === 0) continue;
      index.set(key, [...(index.get(key) || []), ...canonicals]);
    }
  };
  absorb(before);
  absorb(template);
  return index;
}

function accumulateColumnAliases_ACU(
  sheet: Sheet_ACU,
  before: Sheet_ACU,
  template: Sheet_ACU,
  renamed: Array<{ physicalName: string; previousHeader: string; nextHeader: string }>,
  livePhysicalNames: Set<string>,
): void {
  const merged = new Map<string, string[]>();
  const absorb = (source: Sheet_ACU): void => {
    const raw = (source.sourceData as Record<string, any> | undefined)?.columnAliases;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    for (const [physicalName, aliases] of Object.entries(raw)) {
      const key = String(physicalName || '').trim();
      if (!key || !Array.isArray(aliases)) continue;
      merged.set(key, [
        ...(merged.get(key) || []),
        ...(aliases as unknown[]).map(alias => String(alias || '')).filter(Boolean),
      ]);
    }
  };
  absorb(before);
  absorb(template);
  for (const entry of renamed) {
    merged.set(entry.physicalName, [
      ...(merged.get(entry.physicalName) || []),
      entry.previousHeader,
      entry.nextHeader,
    ]);
  }

  const normalized: Record<string, string[]> = {};
  for (const [physicalName, aliases] of merged) {
    if (!livePhysicalNames.has(physicalName.toLowerCase())) continue;
    const unique = [...new Set(aliases.map(alias => alias.trim()).filter(Boolean))];
    if (unique.length > 0) normalized[physicalName] = unique;
  }

  if (Object.keys(normalized).length > 0) (sheet.sourceData as Record<string, any>).columnAliases = normalized;
  else delete (sheet.sourceData as Record<string, any>).columnAliases;
}





function buildRetainedColumnDDL_ACU(before: Sheet_ACU, template: Sheet_ACU, targetColumns: ReturnType<typeof parseDDLColumnInfos_ACU>, targetHeaders: string[], retainedColumns: ReturnType<typeof parseDDLColumnInfos_ACU>, retainedHeaders: string[]): string {
  const templateDDL = String(template.sourceData?.ddl || '');
  const tableName = parseDDLTableName(templateDDL);
  if (!tableName) throw new Error('模板 DDL 缺少可解析的物理表名。');
  const allColumns = [...targetColumns, ...retainedColumns];
  const definitions = allColumns.map((column, index) => {
    const header = index < targetColumns.length ? targetHeaders[index] : retainedHeaders[index - targetColumns.length];
    const comment = header && header !== column.sqlName ? ` -- ${header}` : '';
    return { definition: column.normalizedDefinition, comment };
  });
  const constraints = Array.from(new Set([
    ...parseDDLTableConstraints_ACU(String(before.sourceData?.ddl || '')),
    ...parseDDLTableConstraints_ACU(templateDDL),
  ]));
  const suffix = parseDDLTableSuffix_ACU(templateDDL);
  const entries = [...definitions, ...constraints.map(definition => ({ definition, comment: '' }))];
  return `CREATE TABLE ${tableName} (\n${entries.map((entry, index) => `  ${entry.definition}${index < entries.length - 1 ? ',' : ''}${entry.comment}`).join('\n')}\n)${suffix ? ` ${suffix}` : ''};`;
}

function buildPersistentMetadataUpdate_ACU(before: Sheet_ACU, template: Sheet_ACU): Record<string, any> | undefined {
  const beforeSourceData: Record<string, any> = clone_ACU(before.sourceData || {});
  const targetSourceData: Record<string, any> = clone_ACU(template.sourceData || {});
  delete beforeSourceData.ddl;
  delete targetSourceData.ddl;
  const removedSourceDataKeys = Object.keys(beforeSourceData).filter(key => !Object.prototype.hasOwnProperty.call(targetSourceData, key));
  const sourceDataDelta = Object.fromEntries(Object.entries(targetSourceData).filter(([key, value]) => !sameValue_ACU(beforeSourceData[key], value)));
  const meta: Record<string, any> = {};
  if (before.name !== template.name) meta.name = template.name;
  if (before.orderNo !== template.orderNo) meta.orderNo = template.orderNo;
  if (Object.keys(sourceDataDelta).length > 0 || removedSourceDataKeys.length > 0) meta.sourceData = clone_ACU(targetSourceData);
  if (!sameValue_ACU(before.updateConfig, template.updateConfig)) meta.updateConfig = clone_ACU(template.updateConfig);
  if (!sameValue_ACU(before.exportConfig, template.exportConfig)) meta.exportConfig = clone_ACU(template.exportConfig);
  return Object.keys(meta).length > 0 ? meta : undefined;
}

function sameValue_ACU(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function literalToCellValue_ACU(literal: NonNullable<ReturnType<typeof parseDDLSafeDefaultLiteral_ACU>>): string | null {
  if (literal.kind === 'null') return null;
  if (literal.kind === 'boolean') return literal.value ? '1' : '0';
  return String(literal.value);
}
