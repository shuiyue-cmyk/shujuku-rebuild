
import { SqliteEngine } from './sqlite-engine';
import { buildRuntimeFallbackDDL_ACU, createSheetInsertPlan, generateInserts, resultToContent, parseDDLTableName, parseDDLColumnNames, buildColumnNameMap, resolveEffectiveDDL } from './schema-mapper';
import type { TableDataObject_ACU, Sheet_ACU, Mate_ACU } from '../../shared/models/table-data';
import { hashUserInput_ACU, logDebug_ACU, logError_ACU, logWarn_ACU } from '../../shared/utils';
import { formatCanonicalRowIssues_ACU, normalizeCanonicalTableRows_ACU, repairLegacyAutoMergedRowTails_ACU, repairLegacyOrphanIdentityColumn_ACU } from '../../shared/canonical-row-normalizer';
import { validateCanonicalCheckpointSheet_ACU } from '../../shared/canonical-checkpoint-validator';
import { resolvePhysicalTableNames_ACU } from '../../shared/sheet-identity';
import { downgradeRowIdPrimaryKeyForLegacyReplay_ACU } from '../../shared/ddl-utils';
import { isSqlActiveTemplateSheet_ACU } from '../../shared/sql-active-template';

const META_TABLE_NAME = '_acu_sheet_meta';

const META_TABLE_DDL = `CREATE TABLE IF NOT EXISTS ${META_TABLE_NAME} (
  sheet_key TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  name TEXT NOT NULL,
  order_no INTEGER DEFAULT 0,
  source_data_json TEXT,
  update_config_json TEXT,
  export_config_json TEXT,
  physical_table_name TEXT
);`;

const META_TABLE_MIGRATIONS_ACU: ReadonlyArray<{ column: string; ddl: string }> = [
  { column: 'physical_table_name', ddl: `ALTER TABLE ${META_TABLE_NAME} ADD COLUMN physical_table_name TEXT;` },
];

export interface RuntimeDdlFallbackDiagnostic_ACU {
  sheetKey: string;
  reason: 'fallback_missing' | 'fallback_invalid';
  failureSummary?: string;
  originalDdlDigest: string;
  effectiveTableName: string;
  phase: 'initial_load' | 'runtime_ddl_retry';
}

export interface RuntimeEffectiveSchema_ACU {
  effectiveDDL: string;
  columnMap: ReturnType<typeof resolveEffectiveDDL>['columnMap'];
  source: ReturnType<typeof resolveEffectiveDDL>['source'];
  diagnostics: readonly string[];
  originalDdlDigest: string;
}

export class SyncBridge {
  private readonly runtimeFallbackDiagnostics = new Map<string, RuntimeDdlFallbackDiagnostic_ACU>();
  private readonly runtimeEffectiveSchemas = new Map<string, RuntimeEffectiveSchema_ACU>();

  constructor(private engine: SqliteEngine) {}

  getRuntimeEffectiveSchemas_ACU(): ReadonlyMap<string, RuntimeEffectiveSchema_ACU> {
    return new Map(this.runtimeEffectiveSchemas);
  }

  getRuntimeFallbackDiagnostics_ACU(): readonly RuntimeDdlFallbackDiagnostic_ACU[] {
    return Array.from(this.runtimeFallbackDiagnostics.values());
  }

  private _ensureMetaSchema(): void {
    let existingColumns: Set<string>;
    try {
      existingColumns = new Set(this.engine.getTableInfo(META_TABLE_NAME).map(col => col.name));
    } catch (e: any) {
      logWarn_ACU(`[SyncBridge] 读取 meta 表结构失败，跳过迁移: ${e?.message || e}`);
      return;
    }
    for (const migration of META_TABLE_MIGRATIONS_ACU) {
      if (existingColumns.has(migration.column)) continue;
      try {
        this.engine.run(migration.ddl);
      } catch (e: any) {
        logWarn_ACU(`[SyncBridge] meta 迁移失败（${migration.column}），降级识别: ${e?.message || e}`);
      }
    }
  }

  loadFromTableData(data: TableDataObject_ACU, options: {
    strict?: boolean;
    allowRuntimeDdlFallback?: boolean;
    warnings?: string[];
  } = {}): void {
    this._loadFromTableData(data, options, false);
  }

  loadSpv79LegacyDuplicateRowIdHistory(data: TableDataObject_ACU): void {
    this._loadFromTableData(data, { strict: true }, true);
  }

  private _loadFromTableData(
    data: TableDataObject_ACU,
    options: { strict?: boolean; allowRuntimeDdlFallback?: boolean; warnings?: string[] },
    legacyDuplicateRowIds: boolean,
  ): void {
    if (!data || typeof data !== 'object') return;
    if (!this.engine.isReady) {
      throw new Error('SyncBridge: SqliteEngine 未初始化');
    }

    const workingData = options.strict ? JSON.parse(JSON.stringify(data)) as TableDataObject_ACU : data;
    repairLegacyAutoMergedRowTails_ACU(workingData);
    const orphanRepair = repairLegacyOrphanIdentityColumn_ACU(workingData);
    if (orphanRepair.changedSheetKeys.length > 0) {
      logWarn_ACU(`[SyncBridge] 已复位孤儿身份列错位：${orphanRepair.changedSheetKeys.join('、')}`);
    }
    orphanRepair.warnings.forEach(warning => logWarn_ACU(warning));
    if (!legacyDuplicateRowIds) {
      const normalization = normalizeCanonicalTableRows_ACU(workingData);
      const canonicalIssues = [...normalization.errors, ...normalization.removedRows];
      if (canonicalIssues.length > 0) {
        const message = `[SyncBridge] snapshot 行标识不合法：${formatCanonicalRowIssues_ACU(canonicalIssues)}`;
        if (options.strict) {
          throw new Error(message);
        }
        logWarn_ACU(message);
      }
    }
    if (options.strict && !legacyDuplicateRowIds) {
      const canonicalIssues = Object.entries(workingData)
        .filter(([sheetKey, sheet]) => sheetKey.startsWith('sheet_') && Array.isArray((sheet as any)?.content))
        .flatMap(([sheetKey, sheet]) => validateCanonicalCheckpointSheet_ACU(sheet, sheetKey, 'data').issues);
      if (canonicalIssues.length > 0) {
        throw new Error(`[SyncBridge] snapshot 结构不合法：${canonicalIssues.map(issue => `${issue.type}: ${issue.sheetKey || 'unknown'}${issue.rowIndex === undefined ? '' : ` 第 ${issue.rowIndex} 行`}`).join('；')}`);
      }
    }
    this.engine.run(META_TABLE_DDL);
    this._ensureMetaSchema();

    const sheetKeys = Object.keys(workingData).filter(k => k.startsWith('sheet_'));
    const physicalTableNames = resolvePhysicalTableNames_ACU(workingData);
    logDebug_ACU(`[SyncBridge] 开始加载 ${sheetKeys.length} 张表到 SQLite`);
    for (const key of sheetKeys) {
      const sheet = workingData[key] as Sheet_ACU;
      if (!sheet || !Array.isArray(sheet.content)) continue;
      if (!isSqlActiveTemplateSheet_ACU(sheet)) {
        logDebug_ACU(`[SyncBridge] 跳过休眠表 ${key} (${sheet.name})：非首列空业务表头，SQL 活动路径中视为不存在。`);
        continue;
      }

      try {
        this._loadSheet(
          key,
          sheet,
          options.allowRuntimeDdlFallback === true,
          physicalTableNames.get(key),
          legacyDuplicateRowIds,
        );
      } catch (e: any) {
        const errorMessage = e?.message || String(e);
        const message = `[SyncBridge] 加载表 ${key} (${sheet.name}) 失败: ${formatSqliteLoadFailure_ACU(errorMessage)}`;
        logError_ACU(message, e);
        if (options.strict) {
          throw new Error(message);
        }
        options.warnings?.push(message);
      }
    }
  }

  exportToTableData(
    originalMate: Mate_ACU,
    options: {
      strict?: boolean;
      warnings?: string[];
      skippedSheetKeys?: string[];
    } = {},
  ): TableDataObject_ACU {
    return this._exportToTableData(originalMate, options, false);
  }

  exportSpv79LegacyDuplicateRowIdHistory(originalMate: Mate_ACU): TableDataObject_ACU {
    return this._exportToTableData(originalMate, { strict: true }, true);
  }

  private _exportToTableData(
    originalMate: Mate_ACU,
    options: { strict?: boolean; warnings?: string[]; skippedSheetKeys?: string[] },
    legacyDuplicateRowIds: boolean,
  ): TableDataObject_ACU {
    if (!this.engine.isReady) {
      throw new Error('SyncBridge: SqliteEngine 未初始化');
    }

    const result: TableDataObject_ACU = { mate: originalMate };

    const metaMap = this._loadAllMeta(options.strict === true);

    const tableNames = this.engine.getTableNames();
    logDebug_ACU(`[SyncBridge] 开始导出 ${tableNames.length} 张表从 SQLite`);
    for (let tableIndex = 0; tableIndex < tableNames.length; tableIndex++) {
      const tableName = tableNames[tableIndex];
      const meta = this._findMetaByTableName(metaMap, tableName);
      if (!meta) {
        if (options.strict) throw new Error(`[SyncBridge] 用户表 ${tableName} 缺少可识别的元数据。`);
        const skipMessage = `[SyncBridge] 导出跳过用户表 ${tableName}：缺少可识别的元数据。`;
        options.warnings?.push(skipMessage);
        logError_ACU(`[SyncBridge] 导出跳过用户表 ${tableName}（第 ${tableIndex + 1}/${tableNames.length} 张）：缺少可识别的元数据，无法反查 sheetKey 纳入 skippedSheetKeys 回填，该表将从合并视图消失。`);
        continue;
      }

      try {
        const sheet = this._exportSheet(tableName, meta);
        result[meta.sheetKey] = sheet;
      } catch (e: any) {
        if (options.strict) {
          throw new Error(`[SyncBridge] 导出表 ${tableName} 失败: ${e?.message || String(e)}`);
        }
        const failureMessage = `[SyncBridge] 导出表 ${tableName} 失败: ${e?.message || String(e)}`;
        options.warnings?.push(failureMessage);
        options.skippedSheetKeys?.push(meta.sheetKey);
        logError_ACU(`[SyncBridge] 导出表 ${tableName} 失败:`, e);
      }
    }

    if (!legacyDuplicateRowIds) {
      const normalization = normalizeCanonicalTableRows_ACU(result);
      const canonicalIssues = [...normalization.errors, ...normalization.removedRows];
      if (canonicalIssues.length > 0) {
        const message = `[SyncBridge] 导出结果存在行标识问题：${formatCanonicalRowIssues_ACU(canonicalIssues)}`;
        if (options.strict) throw new Error(message);
        logWarn_ACU(message);
      }
    }
    return result;
  }

  syncToJson(originalData: TableDataObject_ACU): TableDataObject_ACU {
    return this.exportToTableData(originalData.mate as Mate_ACU);
  }


  private _loadSheet(
    sheetKey: string,
    sheet: Sheet_ACU,
    allowRuntimeDdlFallback: boolean,
    runtimeTableName?: string,
    legacyDuplicateRowIds = false,
  ): void {
    const resolvedDDL = resolveEffectiveDDL(sheet, sheet.uid || sheetKey, runtimeTableName);
    if (resolvedDDL.source === 'fallback_invalid' && !allowRuntimeDdlFallback) {
      throw new Error(resolvedDDL.diagnostics[0]);
    }

    const metaSql = `INSERT OR REPLACE INTO ${META_TABLE_NAME} (sheet_key, uid, name, order_no, source_data_json, update_config_json, export_config_json, physical_table_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?);`;
    const executeResolvedDDL = (candidate: typeof resolvedDDL) => {
      const effectiveDDL = legacyDuplicateRowIds
        ? downgradeRowIdPrimaryKeyForLegacyReplay_ACU(candidate.effectiveDDL)
        : candidate.effectiveDDL;
      const tableName = parseDDLTableName(effectiveDDL);
      if (!tableName) throw new Error(`无法从 DDL 中解析表名: ${effectiveDDL.substring(0, 100)}`);

      const plan = createSheetInsertPlan(sheet, candidate.columnMap);
      const inserts = generateInserts(sheet, tableName, plan);
      this.engine.runBatch(
        [effectiveDDL, ...inserts, metaSql],
        [
          undefined,
          ...new Array<undefined>(inserts.length).fill(undefined),
          [
            sheetKey,
            sheet.uid || sheetKey,
            sheet.name || sheetKey,
            sheet.orderNo ?? 0,
            JSON.stringify(sheet.sourceData || {}),
            JSON.stringify(sheet.updateConfig || {}),
            JSON.stringify(sheet.exportConfig || {}),
            tableName,
          ],
        ],
      );
    };

    if (resolvedDDL.source !== 'explicit') {
      this._recordRuntimeFallbackDiagnostic(sheetKey, resolvedDDL, 'initial_load');
    }

    try {
      executeResolvedDDL(resolvedDDL);
      this._recordRuntimeEffectiveSchema(sheetKey, resolvedDDL);
    } catch (error: any) {
      if (resolvedDDL.source !== 'explicit' || !allowRuntimeDdlFallback || !/^第 1 条语句失败:/.test(error?.message || '')) throw error;
      const fallback = buildRuntimeFallbackDDL_ACU(sheet, runtimeTableName || sheet.uid || sheetKey, 'fallback_invalid', '显式 DDL 无法在 runtime SQLite 执行，已使用 fallback schema。');
      this._recordRuntimeFallbackDiagnostic(sheetKey, fallback, 'runtime_ddl_retry', error?.message || String(error));
      executeResolvedDDL(fallback);
      this._recordRuntimeEffectiveSchema(sheetKey, fallback);
    }
  }

  private _recordRuntimeEffectiveSchema(sheetKey: string, resolvedDDL: ReturnType<typeof resolveEffectiveDDL>): void {
    this.runtimeEffectiveSchemas.set(sheetKey, {
      effectiveDDL: resolvedDDL.effectiveDDL,
      columnMap: resolvedDDL.columnMap,
      source: resolvedDDL.source,
      diagnostics: resolvedDDL.diagnostics,
      originalDdlDigest: hashUserInput_ACU(resolvedDDL.originalDDL),
    });
  }

  private _recordRuntimeFallbackDiagnostic(
    sheetKey: string,
    resolvedDDL: ReturnType<typeof resolveEffectiveDDL>,
    phase: RuntimeDdlFallbackDiagnostic_ACU['phase'],
    failureSummary?: string,
  ): void {
    if (this.runtimeFallbackDiagnostics.has(sheetKey)) return;
    const effectiveTableName = parseDDLTableName(resolvedDDL.effectiveDDL) || 'unknown_table';
    const diagnostic: RuntimeDdlFallbackDiagnostic_ACU = {
      sheetKey,
      reason: resolvedDDL.source === 'fallback_missing' ? 'fallback_missing' : 'fallback_invalid',
      originalDdlDigest: hashUserInput_ACU(resolvedDDL.originalDDL),
      effectiveTableName,
      phase,
      failureSummary: failureSummary?.slice(0, 240),
    };
    this.runtimeFallbackDiagnostics.set(sheetKey, diagnostic);
    logWarn_ACU(`[SyncBridge][runtime-ddl-fallback] ${JSON.stringify(diagnostic)} ${resolvedDDL.diagnostics[0]}`);
  }

  private _exportSheet(tableName: string, meta: SheetMeta): Sheet_ACU {
    const queryResult = this.engine.query(`SELECT * FROM ${tableName};`);

    const ddl = this.engine.getTableDDL(tableName) || '';
    const { sqlToChinese } = buildColumnNameMap(ddl);

    const columns = queryResult.columns.length > 0 ? queryResult.columns : parseDDLColumnNames(ddl);
    const content = resultToContent(columns, queryResult.values, sqlToChinese);

    const sheet: Sheet_ACU & { _acu_runtimeEffectiveSchema?: RuntimeEffectiveSchema_ACU } = {
      uid: meta.uid,
      name: meta.name,
      sourceData: meta.sourceData,
      content,
      updateConfig: meta.updateConfig,
      exportConfig: meta.exportConfig,
      orderNo: meta.orderNo,
    };
    const runtimeSchema = this.runtimeEffectiveSchemas.get(meta.sheetKey);
    if (runtimeSchema) {
      Object.defineProperty(sheet, '_acu_runtimeEffectiveSchema', {
        value: runtimeSchema,
        enumerable: false,
      });
    }
    return sheet;
  }

  private _loadAllMeta(strict = false): Map<string, SheetMeta> {
    const map = new Map<string, SheetMeta>();
    try {
      const result = this.engine.query(`SELECT * FROM ${META_TABLE_NAME};`);
      const col = new Map(result.columns.map((name, index) => [name, index]));
      const at = (row: SqlJsValueType[], name: string): SqlJsValueType =>
        col.has(name) ? row[col.get(name)!] : null;
      for (const row of result.values) {
        const sheetKey = String(at(row, 'sheet_key'));
        const storedPhysical = at(row, 'physical_table_name');
        map.set(sheetKey, {
          sheetKey,
          uid: String(at(row, 'uid')),
          name: String(at(row, 'name')),
          orderNo: Number(at(row, 'order_no')) || 0,
          sourceData: safeJsonParse(at(row, 'source_data_json')),
          updateConfig: safeJsonParse(at(row, 'update_config_json')),
          exportConfig: safeJsonParse(at(row, 'export_config_json')),
          physicalTableName: storedPhysical != null && String(storedPhysical).trim()
            ? String(storedPhysical)
            : undefined,
        });
      }
    } catch (error) {
      if (strict) throw error;
    }
    return map;
  }

  private _findMetaByTableName(metaMap: Map<string, SheetMeta>, tableName: string): SheetMeta | null {
    for (const meta of metaMap.values()) {
      if (meta.physicalTableName && meta.physicalTableName === tableName) return meta;
    }

    try {
      const resolved = this._resolvePhysicalNamesByMetaMap_ACU(metaMap);
      if (resolved.error) throw resolved.error;
      const matched = resolved.byPhysicalName.get(tableName);
      if (matched) {
        matched.physicalTableName = tableName;
        return matched;
      }
    } catch (e: any) {
      logWarn_ACU(`[SyncBridge] 物理名重算命中冲突，降级 DDL 别名识别: ${e?.message || e}`);
    }

    const ddlAliasMatches: SheetMeta[] = [];
    for (const meta of metaMap.values()) {
      const ddlName = parseDDLTableName(String(meta.sourceData?.ddl || ''));
      if (ddlName && ddlName === tableName) ddlAliasMatches.push(meta);
    }
    if (ddlAliasMatches.length === 1) {
      ddlAliasMatches[0].physicalTableName = tableName;
      return ddlAliasMatches[0];
    }
    return null;
  }

  private _resolvePhysicalNamesByMetaMap_ACU(
    metaMap: Map<string, SheetMeta>,
  ): { byPhysicalName: Map<string, SheetMeta>; error: unknown } {
    const cached = metaPhysicalNameIndexCache_ACU.get(metaMap);
    if (cached) return cached;
    const entry: { byPhysicalName: Map<string, SheetMeta>; error: unknown } = {
      byPhysicalName: new Map(),
      error: null,
    };
    try {
      const metadataData: TableDataObject_ACU = { mate: {} as Mate_ACU };
      for (const [sheetKey, meta] of metaMap) {
        metadataData[sheetKey] = {
          uid: meta.uid,
          name: meta.name,
          sourceData: meta.sourceData || {},
          content: [],
          updateConfig: meta.updateConfig || {},
          exportConfig: meta.exportConfig || {},
          orderNo: meta.orderNo,
        } as Sheet_ACU;
      }
      const physicalTableNames = resolvePhysicalTableNames_ACU(metadataData);
      for (const [sheetKey, meta] of metaMap) {
        const physicalName = physicalTableNames.get(sheetKey);
        if (physicalName) entry.byPhysicalName.set(physicalName, meta);
      }
    } catch (error) {
      entry.error = error;
    }
    metaPhysicalNameIndexCache_ACU.set(metaMap, entry);
    return entry;
  }
}

const metaPhysicalNameIndexCache_ACU = new WeakMap<Map<string, SheetMeta>, { byPhysicalName: Map<string, SheetMeta>; error: unknown }>();

interface SheetMeta {
  sheetKey: string;
  uid: string;
  name: string;
  orderNo: number;
  sourceData: any;
  updateConfig: any;
  exportConfig: any;
  physicalTableName?: string;
}

function formatSqliteLoadFailure_ACU(errorMessage: string): string {
  const batchFailure = /^第 (\d+) 条语句失败:\s*([\s\S]*)\s*→\s*([\s\S]+)$/.exec(errorMessage);
  if (!batchFailure) return errorMessage;

  const [, statementIndex, statement, sqliteError] = batchFailure;
  const operation = /^(INSERT\s+INTO|CREATE\s+TABLE|UPDATE|DELETE\s+FROM)\s+([a-zA-Z_][a-zA-Z0-9_]*)\b/i.exec(statement.trim());
  const statementSummary = operation
    ? `${operation[1].replace(/\s+/g, ' ').toUpperCase()} ${operation[2]}`
    : 'SQLite 语句';
  return `SQLite 写入失败：第 ${statementIndex} 条语句失败（${statementSummary}）：${sqliteError.trim()}`;
}

function safeJsonParse(val: SqlJsValueType): any {
  if (val === null || val === undefined) return {};
  try {
    return JSON.parse(String(val));
  } catch (_) {
    return {};
  }
}
