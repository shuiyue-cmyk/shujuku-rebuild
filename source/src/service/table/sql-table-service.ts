
import type {
  ITableStorageProvider,
  SqlTableApplyScope_ACU,
  RuntimeSchemaFreeze_ACU,
  FrozenSheetRuntimeSchema_ACU,
  SqlQueryResult,
  SqlMutationResult,
  SqlMutationResultWithView_ACU,
  ApplyEditsWithRowIdMaterializationResult_ACU,
  ApplyEditsResult,
  SqlQueryExecutionOptions_ACU,
} from '../../shared/table-storage-provider';
import type { TableDataObject_ACU, Mate_ACU, Sheet_ACU } from '../../shared/models/table-data';
import type { TableMutationOperationV2_ACU, TableSqlBindValueV2_ACU } from './storage-frame-v2-types';
import { SqliteEngine } from '../../data/sqlite/sqlite-engine';
import { SyncBridge } from '../../data/sqlite/sync-bridge';
import {
  currentJsonTableData_ACU,
  getChatMutationAbortSignal_ACU,
  _set_currentJsonTableData_ACU,
} from '../runtime/state-manager';
import { mergeAllIndependentTables_ACU } from '../runtime/helpers-data-merge';
import { COLD_REPLAY_YIELD_BUDGET_MS_ACU, V2ReplayAbortedError_ACU } from './storage-frame-v2-replay';
import { hashUserInput_ACU, logDebug_ACU, logError_ACU, logWarn_ACU, parseTableTemplateJson_ACU, stripSeedRowsFromTemplate_ACU } from '../../shared/utils';
import {
  createNameMapperOwnerToken_ACU,
  publishGlobalNameMapperEmptySchema_ACU,
  publishGlobalNameMapperForDDLs_ACU,
  releaseGlobalNameMapperForOwner_ACU,
  type NameMapperOwnerToken_ACU,
} from '../runtime/template-vars/name-mapper';
import { parseDDLTableName, generateDDL, generateInserts, resolveEffectiveDDL } from '../../data/sqlite/schema-mapper';
import { normalizeSqlStructure, normalizeStatementValues } from '../../data/sqlite/sql-normalizer';
import { stripHtmlCommentMarkersOutsideSqlLiterals_ACU } from './sql-protocol-markers';
import { ensureStableRowIdsForSheetContent_ACU, getEffectiveSeedRowsForSheet_ACU, getCurrentChatTemplateScopeState_ACU, sanitizeTemplateSnapshotForChat_ACU, shouldUseInitialSeedRows_ACU } from '../template/chat-scope';
import { isSqlActiveTemplateSheet_ACU, projectSqlActiveTemplateData_ACU } from '../../shared/sql-active-template';
import { getTemplatePreset_ACU } from '../template/template-preset-service';
import { safeJsonParse_ACU } from '../../shared/json-helpers';
import { assertNoPhysicalTableNameCollision_ACU, createPhysicalTableNameResolver_ACU, getPhysicalTableNameForSheet_ACU, PhysicalTableNameCollisionError_ACU, resolvePhysicalTableNames_ACU } from '../../shared/sheet-identity';
import { buildColumnNameMap, getRuntimeEffectiveSchema_ACU, getSheetColumnProjection_ACU, parseDDLColumnInfos_ACU } from '../../shared/ddl-utils';
import { rebindSqlMutationTableReferences_ACU, rebindSqlMutationColumnsByTarget_ACU, decodeSqlIdentifier_ACU } from '../../shared/sql-mutation-table-rebind';
import { buildSheetTableAliasMap_ACU, buildSheetColumnAliasMap_ACU } from '../../shared/sql-read-resolver';
import { allocateStableRowId_ACU, createStableRowIdReservation_ACU } from '../../shared/stable-row-id-allocator';
import { extractBusinessKeyColumns_ACU } from '../template/template-data-preflight';
import { getSummaryIndexColumnIndex_ACU, getTableLockIdentitiesForSheet_ACU, hasAnyTableLocksInCurrentScope_ACU } from '../runtime/helpers-table-lock';
import { buildLockRevertPlanForSheet_ACU, formatLockRevertSummary_ACU, formatLockViolationSummary_ACU, type LockRevertItem_ACU } from './table-lock-enforcement';
import { splitSqlStatements_ACU } from '../../shared/sql-statement-splitter';

export interface SnapshotSqlApplyResult_ACU extends ApplyEditsResult {
  workingData?: TableDataObject_ACU;
  changes?: number;
  operations?: TableMutationOperationV2_ACU[];
  revertedByLocks?: LockRevertItem_ACU[];
}

export interface JsonViewSyncDiagnostics_ACU {
  dataStale?: boolean;
  warning?: string;
}

const JSON_VIEW_STALE_WARNING_ACU = 'SQLite 写入已提交，但共享 JSON 视图同步失败：视图可能停留在写入前状态，请按需重新加载运行时数据。';

function jsonViewSyncDiagnostics_ACU(
  context: string,
  syncedView: TableDataObject_ACU | null,
): JsonViewSyncDiagnostics_ACU {
  if (syncedView) return {};
  logWarn_ACU(`[SqlTableService] ${context}: ${JSON_VIEW_STALE_WARNING_ACU}`);
  return { dataStale: true, warning: JSON_VIEW_STALE_WARNING_ACU };
}

export interface SqlSheetBatchBuildResult_ACU {
  operations: TableMutationOperationV2_ACU[];
  classifiedSheetKeys: string[];
  unknownStatements: string[];
  ambiguousStatements: string[];
}

export interface SqlSheetBatchBuildOptions_ACU {
  params?: TableSqlBindValueV2_ACU[][];
  fallbackTargetSheetKeys?: string[];
  allowSingleTargetFallback?: boolean;
  keepLegacyForUnclassified?: boolean;
  reason?: 'manual_crud' | 'import' | 'system';
}

export interface SnapshotSqlOperationOptions_ACU {
  targetSheetKeys?: string[];
  requireSheetScopedOperations?: boolean;
  allowSingleTargetFallback?: boolean;
  keepLegacyForUnclassified?: boolean;
}

const DEFAULT_MATE_ACU: Mate_ACU = {
  type: 'acu',
  version: 1,
  updateConfigUiSentinel: 0,
  globalInjectionConfig: {
    readableEntryPlacement: { position: '', depth: 0, order: 0 },
    wrapperPlacement: { position: '', depth: 0, order: 0 },
  },
};

function resolveSnapshotMate_ACU(tableData: TableDataObject_ACU): Mate_ACU {
  const mate = tableData?.mate;
  if (mate && typeof mate === 'object') {
    return mate as Mate_ACU;
  }
  return JSON.parse(JSON.stringify(DEFAULT_MATE_ACU));
}

export function normalizeSqlStatementsForRuntimeLog_ACU(sqlStatements: string): string[] {
  const cleaned = stripHtmlCommentMarkersOutsideSqlLiterals_ACU(String(sqlStatements || '')).trim();
  if (!cleaned) return [];
  return splitSqlStatements(cleaned)
    .map(stmt => normalizeStatementValues(normalizeSqlStructure(stmt)))
    .filter(Boolean);
}

interface SqlMutationIdentifierToken_ACU {
  start: number;
  end: number;
  value: string;
  quote: '"' | '`' | '[' | null;
  depth: number;
  commaBefore: boolean;
}

function isSqlMutationIdentifierStart_ACU(char: string): boolean {
  return /^[A-Za-z_\u0080-\uFFFF]$/.test(char);
}

function isSqlMutationIdentifierPart_ACU(char: string): boolean {
  if (char.length !== 1) return false;
  const code = char.charCodeAt(0);
  return isSqlMutationIdentifierStart_ACU(char) || char === '$' || (code >= 48 && code <= 57);
}

function tokenizeSqlMutationIdentifiers_ACU(statement: string): SqlMutationIdentifierToken_ACU[] {
  const tokens: SqlMutationIdentifierToken_ACU[] = [];
  let index = 0;
  let depth = 0;
  const commaBeforeDepths = new Set<number>();
  while (index < statement.length) {
    const char = statement[index];
    const next = statement[index + 1];
    if (char === '-' && next === '-') {
      index += 2;
      while (index < statement.length && statement[index] !== '\n' && statement[index] !== '\r') index += 1;
      continue;
    }
    if (char === '/' && next === '*') {
      index += 2;
      while (index < statement.length && !(statement[index] === '*' && statement[index + 1] === '/')) index += 1;
      if (index >= statement.length) throw new Error('SQL 块注释未闭合，无法安全重绑定表名。');
      index += 2;
      continue;
    }
    if (char === "'") {
      index += 1;
      while (index < statement.length) {
        if (statement[index] !== "'") {
          index += 1;
        } else if (statement[index + 1] === "'") {
          index += 2;
        } else {
          index += 1;
          break;
        }
      }
      if (index > statement.length || statement[index - 1] !== "'") throw new Error('SQL 字符串未闭合，无法安全重绑定表名。');
      continue;
    }
    if (char === ',') {
      commaBeforeDepths.add(depth);
      index += 1;
      continue;
    }
    if (char === '(') {
      commaBeforeDepths.delete(depth);
      depth += 1;
      index += 1;
      continue;
    }
    if (char === ')') {
      depth = Math.max(0, depth - 1);
      index += 1;
      continue;
    }
    if (char === '"' || char === '`' || char === '[') {
      const closing = char === '[' ? ']' : char;
      const start = index;
      let value = '';
      index += 1;
      let closed = false;
      while (index < statement.length) {
        if (statement[index] !== closing) {
          value += statement[index++];
        } else if (statement[index + 1] === closing) {
          value += closing;
          index += 2;
        } else {
          index += 1;
          closed = true;
          break;
        }
      }
      if (!closed) throw new Error('SQL 引号标识符未闭合，无法安全重绑定表名。');
      tokens.push({ start, end: index, value, quote: char, depth, commaBefore: commaBeforeDepths.delete(depth) });
      continue;
    }
    if (isSqlMutationIdentifierStart_ACU(char)) {
      const start = index;
      index += 1;
      while (index < statement.length && isSqlMutationIdentifierPart_ACU(statement[index])) index += 1;
      tokens.push({ start, end: index, value: statement.slice(start, index), quote: null, depth, commaBefore: commaBeforeDepths.delete(depth) });
      continue;
    }
    index += 1;
  }
  return tokens;
}

function isSqlMutationKeyword_ACU(token: SqlMutationIdentifierToken_ACU | undefined, keyword: string): boolean {
  return !!token && token.quote === null && token.value.toUpperCase() === keyword;
}

function getSqlMutationActionIndex_ACU(tokens: SqlMutationIdentifierToken_ACU[]): number {
  const first = tokens[0];
  if (!first) throw new Error('SQL 语句为空或缺少可验证的写入动作。');
  if (!isSqlMutationKeyword_ACU(first, 'WITH')) return 0;
  const actionIndex = tokens.findIndex((token, index) => index > 0 && token.depth === 0 && (
    isSqlMutationKeyword_ACU(token, 'INSERT')
    || isSqlMutationKeyword_ACU(token, 'REPLACE')
    || isSqlMutationKeyword_ACU(token, 'UPDATE')
    || isSqlMutationKeyword_ACU(token, 'DELETE')
  ));
  if (actionIndex < 0) throw new Error('WITH SQL 缺少可验证的写入语句。');
  return actionIndex;
}

function getQualifiedSqlIdentifierTail_ACU(
  statement: string,
  tokens: SqlMutationIdentifierToken_ACU[],
  startIndex: number,
): SqlMutationIdentifierToken_ACU | undefined {
  let token = tokens[startIndex];
  if (!token) return undefined;
  let index = startIndex;
  while (tokens[index + 1]
    && tokens[index + 1].depth === token.depth
    && /^\s*\.\s*$/.test(statement.slice(token.end, tokens[index + 1].start))) {
    index += 1;
    token = tokens[index];
  }
  return token;
}

function getSqlMutationTargetToken_ACU(statement: string, tokens: SqlMutationIdentifierToken_ACU[]): SqlMutationIdentifierToken_ACU {
  const actionIndex = getSqlMutationActionIndex_ACU(tokens);
  const action = tokens[actionIndex];
  if (isSqlMutationKeyword_ACU(action, 'INSERT') || isSqlMutationKeyword_ACU(action, 'REPLACE')) {
    let index = actionIndex + 1;
    if (isSqlMutationKeyword_ACU(action, 'INSERT') && isSqlMutationKeyword_ACU(tokens[index], 'OR')) {
      const action = tokens[index + 1];
      if (!action || action.quote !== null || !new Set(['ROLLBACK', 'ABORT', 'REPLACE', 'FAIL', 'IGNORE']).has(action.value.toUpperCase())) {
        throw new Error('INSERT OR 子句非法，无法安全重绑定表名。');
      }
      index += 2;
    }
    const target = getQualifiedSqlIdentifierTail_ACU(statement, tokens, index + 1);
    if (!isSqlMutationKeyword_ACU(tokens[index], 'INTO') || !target) {
      throw new Error('INSERT/REPLACE SQL 缺少可验证的目标表。');
    }
    return target;
  }
  if (isSqlMutationKeyword_ACU(action, 'UPDATE')) {
    let index = actionIndex + 1;
    if (isSqlMutationKeyword_ACU(tokens[index], 'OR')) {
      const action = tokens[index + 1];
      if (!action || action.quote !== null || !new Set(['ROLLBACK', 'ABORT', 'REPLACE', 'FAIL', 'IGNORE']).has(action.value.toUpperCase())) {
        throw new Error('UPDATE OR 子句非法，无法安全重绑定表名。');
      }
      index += 2;
    }
    const target = getQualifiedSqlIdentifierTail_ACU(statement, tokens, index);
    if (!target) throw new Error('UPDATE SQL 缺少可验证的目标表。');
    return target;
  }
  if (isSqlMutationKeyword_ACU(action, 'DELETE')) {
    const target = getQualifiedSqlIdentifierTail_ACU(statement, tokens, actionIndex + 2);
    if (!isSqlMutationKeyword_ACU(tokens[actionIndex + 1], 'FROM') || !target) throw new Error('DELETE SQL 缺少可验证的目标表。');
    return target;
  }
  throw new Error(`SQLite 填表仅允许 INSERT、REPLACE、UPDATE、DELETE 数据变更语句，收到：${action?.value || 'empty'}。禁止输出 CREATE、ALTER、DROP、事务或查询语句。`);
}

function collectSqlMutationTableReferenceTokens_ACU(
  statement: string,
  tokens: SqlMutationIdentifierToken_ACU[],
  mutationTarget: SqlMutationIdentifierToken_ACU,
): SqlMutationIdentifierToken_ACU[] {
  const fromClauseTerminators = new Set([
    'WHERE', 'GROUP', 'HAVING', 'ORDER', 'LIMIT', 'UNION', 'EXCEPT', 'INTERSECT', 'WINDOW', 'RETURNING', 'VALUES', 'SET',
  ]);
  const references = new Map<number, SqlMutationIdentifierToken_ACU>([[mutationTarget.start, mutationTarget]]);
  const cteNames = new Set<string>();
  for (let index = 0; index + 2 < tokens.length; index += 1) {
    if (isSqlMutationKeyword_ACU(tokens[index], 'WITH') && isSqlMutationKeyword_ACU(tokens[index + 2], 'AS')) {
      cteNames.add(tokens[index + 1].value.toLowerCase());
    }
  }
  const activeFromDepths = new Set<number>();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const keyword = token.quote === null ? token.value.toUpperCase() : '';
    if (fromClauseTerminators.has(keyword)) activeFromDepths.delete(token.depth);
    if (keyword === 'FROM') activeFromDepths.add(token.depth);

    if (keyword === 'FROM' || keyword === 'JOIN') {
      const reference = getQualifiedSqlIdentifierTail_ACU(statement, tokens, index + 1);
      if (reference && reference.depth === token.depth && !cteNames.has(reference.value.toLowerCase())) {
        references.set(reference.start, reference);
      }
      continue;
    }
    if (token.commaBefore && activeFromDepths.has(token.depth) && !cteNames.has(token.value.toLowerCase())) {
      references.set(token.start, token);
    }
  }
  return [...references.values()];
}

function applySqlMutationIdentifierReplacements_ACU(
  statement: string,
  replacements: Array<{ token: SqlMutationIdentifierToken_ACU; physicalName: string }>,
): string {
  let result = statement;
  for (const { token, physicalName } of [...replacements].sort((a, b) => b.token.start - a.token.start)) {
    result = `${result.slice(0, token.start)}${formatSqlMutationIdentifier_ACU(physicalName, token.quote)}${result.slice(token.end)}`;
  }
  return result;
}

function formatSqlMutationIdentifier_ACU(value: string, quote: SqlMutationIdentifierToken_ACU['quote']): string {
  if (quote === '"') return `"${value.replace(/"/g, '""')}"`;
  if (quote === '`') return `\`${value.replace(/`/g, '``')}\``;
  if (quote === '[') return `[${value.replace(/]/g, ']]')}]`;
  return value;
}

export function rebindSqlMutationTableIdentifiers_ACU(
  statements: string[],
  tableData: TableDataObject_ACU,
  supplementalData?: TableDataObject_ACU | Record<string, unknown> | null,
  options: { requireKnownTables?: boolean } = {},
): string[] {
  const templateSource = supplementalData === undefined
    ? resolveCurrentChatTemplateForAliases_ACU()
    : supplementalData;
  const { aliases, conflicts } = buildSheetTableAliasMap_ACU(
    [templateSource, tableData],
    { includeExtendedAliases: true, skipInvalidSources: true },
  );
  return rebindSqlMutationTableReferences_ACU(statements, aliases, {
    ...options,
    ambiguousAliases: conflicts,
  });
}


export function rebindSqlMutationIdentifiers_ACU(
  statements: string[],
  targetData: TableDataObject_ACU,
  supplementalData?: TableDataObject_ACU | Record<string, unknown> | null,
  options: {
    requireKnownTables?: boolean;
    targetSheetKeys?: ReadonlySet<string>;
    requireKnownInsertColumns?: boolean;
  } = {},
): string[] {
  const hasTargetSheets = Object.keys(targetData || {}).some(key => key.startsWith('sheet_'));
  const tableSupplemental = supplementalData === undefined && hasTargetSheets ? null : supplementalData;
  const tableRebound = rebindSqlMutationTableIdentifiers_ACU(statements, targetData, tableSupplemental, options);
  const templateSource = supplementalData === undefined
    ? resolveCurrentChatTemplateForAliases_ACU()
    : supplementalData;
  const { aliases: columnAliases, conflicts: columnConflicts, conflictCandidates } = buildSheetColumnAliasMap_ACU(
    targetData,
    {
      supplementalSources: [templateSource],
      skipInvalidSupplementalSources: true,
      targetSheetKeys: options.targetSheetKeys,
    },
  );
  const ambiguousByTarget = new Map<string, Set<string>>();
  for (const [tableName, tableConflicts] of columnConflicts) {
    ambiguousByTarget.set(tableName.toLowerCase(), new Set(tableConflicts));
  }
  return rebindSqlMutationColumnsByTarget_ACU(tableRebound, columnAliases, {
    ambiguousColumns: ambiguousByTarget,
    requireKnownInsertColumns: options.requireKnownInsertColumns,
    resolveAmbiguity: (targetTable, alias) => {
      const candidates = conflictCandidates.get(targetTable.toLowerCase())?.get(alias.toLowerCase());
      return candidates || [];
    },
  });
}

function resolveCurrentChatTemplateForAliases_ACU(): TableDataObject_ACU | null {
  try {
    const scopeState = getCurrentChatTemplateScopeState_ACU();
    let templateStr: string | null = null;
    if (scopeState?.mode === 'chat_override' && scopeState.templateStr) {
      templateStr = scopeState.templateStr;
    } else if (scopeState?.mode === 'preset_link' && scopeState.presetName) {
      templateStr = getTemplatePreset_ACU(scopeState.presetName)?.templateStr || null;
    }
    if (templateStr) {
      const parsed = safeJsonParse_ACU(templateStr, null);
      if (parsed && typeof parsed === 'object') {
        return stripSeedRowsFromTemplate_ACU(JSON.parse(JSON.stringify(parsed))) as TableDataObject_ACU;
      }
    }
    return parseTableTemplateJson_ACU({ stripSeedRows: true }) as TableDataObject_ACU | null;
  } catch (e: any) {
    logWarn_ACU(`[SqlTableService] rebind 别名模板解析失败，仅用运行时快照: ${e?.message || e}`);
    return null;
  }
}

function resolveChatTemplateData_ACU(
  options: { chat?: any[]; isolationKey?: string; stripSeedRows?: boolean } = {},
): TableDataObject_ACU | null {
  const stripSeedRows = options.stripSeedRows !== false;
  const scopeState = getCurrentChatTemplateScopeState_ACU({
    ...(options.chat ? { chat: options.chat } : {}),
    ...(options.isolationKey !== undefined ? { isolationKey: options.isolationKey } : {}),
  });
  let templateStr: string | null = null;
  if (scopeState?.mode === 'chat_override' && scopeState.templateStr) {
    templateStr = scopeState.templateStr;
  } else if (scopeState?.mode === 'preset_link' && scopeState.presetName) {
    templateStr = getTemplatePreset_ACU(scopeState.presetName)?.templateStr || null;
  }
  if (templateStr) {
    const parsed = safeJsonParse_ACU(templateStr, null);
    if (parsed && typeof parsed === 'object') {
      const cloned = JSON.parse(JSON.stringify(parsed));
      return (stripSeedRows ? stripSeedRowsFromTemplate_ACU(cloned) : cloned) as TableDataObject_ACU;
    }
  }
  const globalTemplate = parseTableTemplateJson_ACU({ stripSeedRows });
  return globalTemplate && typeof globalTemplate === 'object'
    ? JSON.parse(JSON.stringify(globalTemplate)) as TableDataObject_ACU
    : null;
}

export function captureSqlTableApplyScope_ACU(options: {
  chat: any[];
  isolationKey: string;
  runtimeData?: TableDataObject_ACU | null;
}): SqlTableApplyScope_ACU {
  const rawTemplateData = resolveChatTemplateData_ACU({ ...options, stripSeedRows: true });
  const rawTemplateDataWithRows = resolveChatTemplateData_ACU({ ...options, stripSeedRows: false });
  if (!rawTemplateData || !rawTemplateDataWithRows) {
    throw new Error(`[SqlTableService] 无法捕获提交模板上下文 (isolationKey=${options.isolationKey || 'default'})。`);
  }

  const projected = projectSqlActiveTemplateData_ACU(rawTemplateData);
  const projectedWithRows = projectSqlActiveTemplateData_ACU(rawTemplateDataWithRows);
  const templateData = projected.data;
  const templateDataWithRows = projectedWithRows.data;

  const activeSheetKeys = Object.keys(templateData).filter(key => key.startsWith('sheet_')).sort();
  const skippedSheets = projected.skippedSheets.length >= projectedWithRows.skippedSheets.length
    ? projected.skippedSheets
    : projectedWithRows.skippedSheets;
  if (skippedSheets.length > 0) {
    logWarn_ACU(`[SqlTableService] 模板存在非首列空业务表头的表，SQL 填表中将结构跳过（不产生休眠记录）: ${
      skippedSheets
        .map(skip => `${skip.sheetKey}(${skip.name}) 空列[${skip.emptyHeaderIndexes.join(',')}]`)
        .join('；')
    }。修正表头后可在下次请求自动恢复参与。`);
  }

  assertNoPhysicalTableNameCollision_ACU(templateData);

  const runtimeSchema = freezeRuntimeSchemaFromData_ACU(
    options.runtimeData || null,
    new Set(activeSheetKeys),
  );
  return {
    isolationKey: options.isolationKey,
    templateData,
    templateDataWithRows,
    activeSheetKeys,
    skippedSheets,
    runtimeSchema: runtimeSchema ?? undefined,
    runtimeData: options.runtimeData || undefined,
  };
}

function splitTopLevelSqlList_ACU(value: string, context: string): string[] {
  const items: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (quote) {
      if (char === quote) {
        if (value[index + 1] === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
    } else if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
      if (depth < 0) throw new Error(`${context} 的括号不匹配。`);
    } else if (char === ',' && depth === 0) {
      const item = value.slice(start, index).trim();
      if (!item) throw new Error(`${context} 包含空项。`);
      items.push(item);
      start = index + 1;
    }
  }
  if (quote || depth !== 0) throw new Error(`${context} 的字符串或括号未闭合。`);
  const item = value.slice(start).trim();
  if (!item) throw new Error(`${context} 包含空项。`);
  items.push(item);
  return items;
}

function findSqlClosingParen_ACU(value: string, openingIndex: number, context: string): number {
  let depth = 0;
  let quote: "'" | '"' | null = null;
  for (let index = openingIndex; index < value.length; index += 1) {
    const char = value[index];
    if (quote) {
      if (char === quote) {
        if (value[index + 1] === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"') quote = char;
    else if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) return index;
      if (depth < 0) break;
    }
  }
  throw new Error(`${context} 的括号未闭合。`);
}

function buildRowIdReservationsByRuntimeTable_ACU(
  tableData: TableDataObject_ACU,
  additionalReservations?: Map<string, Set<string>>,
): Map<string, Set<string>> {
  const reservations = new Map<string, Set<string>>();
  const physicalNames = createPhysicalTableNameResolver_ACU(tableData);
  for (const [sheetKey, value] of Object.entries(tableData || {})) {
    if (!sheetKey.startsWith('sheet_')) continue;
    const content = (value as any)?.content;
    reservations.set(physicalNames.get(sheetKey).toLowerCase(), createStableRowIdReservation_ACU(
      Array.isArray(content) ? content.slice(1) : [],
    ));
  }
  for (const [tableName, rowIds] of additionalReservations || []) {
    const reservation = reservations.get(tableName.toLowerCase()) || new Set<string>();
    for (const rowId of rowIds) reservation.add(rowId);
    reservations.set(tableName.toLowerCase(), reservation);
  }
  return reservations;
}

export class SqlRowIdMaterializationError_ACU extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SqlRowIdMaterializationError_ACU';
  }
}

export class SqlRuntimeSnapshotError_ACU extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SqlRuntimeSnapshotError_ACU';
  }
}

export class SqlRuntimeSchemaInvalidError_ACU extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SqlRuntimeSchemaInvalidError_ACU';
    Object.defineProperty(this, 'code', { value: 'SQL_RUNTIME_SCHEMA_INVALID_ACU', enumerable: false });
  }
}

export class SqlRuntimeSchemaStaleError_ACU extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SqlRuntimeSchemaStaleError_ACU';
    Object.defineProperty(this, 'code', { value: 'SQL_RUNTIME_SCHEMA_STALE_ACU', enumerable: false });
  }
}

export function computeRuntimeSchemaDigest_ACU(
  bySheetKey: ReadonlyMap<string, { effectiveDDL: string; columnMap: unknown }>,
): string {
  const sheetKeys = Array.from(bySheetKey.keys()).sort();
  if (sheetKeys.length === 0) return '';
  const lines = sheetKeys.map(sheetKey => {
    const schema = bySheetKey.get(sheetKey)!;
    const normalizedDDL = String(schema.effectiveDDL || '').replace(/\s+/g, ' ').trim();
    const columnMap = schema.columnMap as {
      mappings?: Array<{ sourceIndex?: number; displayName?: string; sqlName?: string; required?: boolean }>;
      sqlToDisplay?: unknown;
    } | null | undefined;
    const mappings = Array.isArray(columnMap?.mappings) ? [...columnMap!.mappings].sort((a, b) => (a.sourceIndex ?? 0) - (b.sourceIndex ?? 0)) : [];
    const mapLines = mappings.map(mapping => `${mapping.sourceIndex ?? ''}|${String(mapping.displayName ?? '').toLowerCase()}|${String(mapping.sqlName ?? '').toLowerCase()}`).join(',');
    return `${sheetKey}\u0000${normalizedDDL}\u0000${mapLines}`;
  });
  return hashUserInput_ACU(lines.join('\n'));
}

function isFrozenSchemaSheetKey_ACU(sheetKey: string, activeSheetKeys: ReadonlySet<string> | null | undefined): boolean {
  return !(activeSheetKeys && activeSheetKeys.size > 0) || activeSheetKeys.has(sheetKey);
}

export function freezeRuntimeSchemaFromData_ACU(
  runtimeData: TableDataObject_ACU | null | undefined,
  activeSheetKeys: ReadonlySet<string> | null | undefined,
): RuntimeSchemaFreeze_ACU | null {
  if (!runtimeData || typeof runtimeData !== 'object') return null;
  const bySheetKey = new Map<string, FrozenSheetRuntimeSchema_ACU>();
  const activeKeys = activeSheetKeys ? activeSheetKeys : new Set(Object.keys(runtimeData).filter(key => key.startsWith('sheet_')));
  const physicalNames = createPhysicalTableNameResolver_ACU(runtimeData);
  for (const sheetKey of Object.keys(runtimeData).filter(key => key.startsWith('sheet_'))) {
    if (!isFrozenSchemaSheetKey_ACU(sheetKey, activeKeys)) continue;
    const sheet = (runtimeData as any)[sheetKey];
    if (!sheet || typeof sheet !== 'object') continue;
    const descriptor = getRuntimeEffectiveSchema_ACU(sheet) as {
      effectiveDDL?: string; columnMap?: unknown; source?: string; diagnostics?: readonly string[];
    } | null | undefined;
    if (!descriptor || typeof descriptor !== 'object') {
      return null;
    }
    const physicalTableName = physicalNames.get(sheetKey);
    bySheetKey.set(sheetKey, {
      sheetKey,
      physicalTableName,
      effectiveDDL: String(descriptor.effectiveDDL || ''),
      columnMap: descriptor.columnMap,
      source: String(descriptor.source || ''),
      diagnostics: Array.isArray(descriptor.diagnostics) ? descriptor.diagnostics : [],
    });
  }
  if (bySheetKey.size === 0) return null;
  return { bySheetKey, sheetKeys: Array.from(bySheetKey.keys()).sort(), digest: computeRuntimeSchemaDigest_ACU(bySheetKey) };
}

export function freezeRuntimeSchemaFromSchemas_ACU(
  runtimeSchemas: ReadonlyMap<string, { effectiveDDL?: string; columnMap?: unknown; source?: string; diagnostics?: readonly string[] }>,
  activeSheetKeys: ReadonlySet<string> | null | undefined,
  physicalTableNames: ReadonlyMap<string, string>,
): RuntimeSchemaFreeze_ACU | null {
  if (!runtimeSchemas || typeof runtimeSchemas !== 'object') return null;
  const bySheetKey = new Map<string, FrozenSheetRuntimeSchema_ACU>();
  for (const [sheetKey, descriptor] of runtimeSchemas) {
    if (!isFrozenSchemaSheetKey_ACU(sheetKey, activeSheetKeys)) continue;
    if (!descriptor || typeof descriptor !== 'object') {
      return null;
    }
    const physicalTableName = physicalTableNames.get(sheetKey) || '';
    if (!physicalTableName) {
      logDebug_ACU(`[SqlTableService] schema 门禁：canonical 视图缺少 ${sheetKey} 的物理表名证据（digest 不受影响）。`);
    }
    bySheetKey.set(sheetKey, {
      sheetKey,
      physicalTableName,
      effectiveDDL: String(descriptor.effectiveDDL || ''),
      columnMap: descriptor.columnMap,
      source: String(descriptor.source || ''),
      diagnostics: Array.isArray(descriptor.diagnostics) ? descriptor.diagnostics : [],
    });
  }
  if (bySheetKey.size === 0) return null;
  return { bySheetKey, sheetKeys: Array.from(bySheetKey.keys()).sort(), digest: computeRuntimeSchemaDigest_ACU(bySheetKey) };
}

interface SqlInsertColumnToken_ACU {
  token: SqlMutationIdentifierToken_ACU;
  raw: string;
  normalized: string;
}

interface SqlInsertColumnList_ACU {
  columns: SqlInsertColumnToken_ACU[];
  closingParenEnd: number;
}
const INSERT_COLUMN_KEYWORDS_ACU = new Set([
  'SELECT', 'FROM', 'WHERE', 'GROUP', 'ORDER', 'HAVING', 'LIMIT', 'OFFSET',
  'UNION', 'EXCEPT', 'INTERSECT', 'VALUES', 'SET', 'JOIN', 'ON', 'AS',
  'WITH', 'RECURSIVE', 'DISTINCT', 'BY', 'AND', 'OR', 'NOT', 'IN', 'IS',
  'NULL', 'LIKE', 'BETWEEN', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'ASC',
  'DESC', 'COLLATE', 'USING', 'PRIMARY', 'KEY', 'UNIQUE', 'CHECK', 'DEFAULT',
  'REFERENCES', 'FOREIGN', 'CONSTRAINT', 'INDEX', 'CREATE', 'TABLE', 'ALTER',
  'DROP', 'INSERT', 'REPLACE', 'UPDATE', 'DELETE', 'INTO', 'RETURNING',
  'WINDOW', 'OVER', 'PARTITION', 'ROW', 'ROWS', 'RANGE', 'CROSS', 'NATURAL',
  'INNER', 'LEFT', 'RIGHT', 'FULL', 'OUTER',
]);

function collectSignificantCharsBetween_ACU(
  statement: string,
  from: number,
  to: number,
  context: string,
): Array<{ char: string; index: number }> {
  const found: Array<{ char: string; index: number }> = [];
  let index = from;
  while (index < to) {
    const char = statement[index];
    const next = statement[index + 1];
    if (char === '-' && next === '-') {
      index += 2;
      while (index < to && statement[index] !== '\n' && statement[index] !== '\r') index += 1;
      continue;
    }
    if (char === '/' && next === '*') {
      const end = statement.indexOf('*/', index + 2);
      if (end < 0 || end + 2 > to) throw new Error(`${context} 的 SQL 块注释未闭合或跨越边界，无法安全解析。`);
      index = end + 2;
      continue;
    }
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    found.push({ char, index });
    index += 1;
  }
  return found;
}


function extractSqlInsertColumns_ACU(
  statement: string,
  tokens: SqlMutationIdentifierToken_ACU[],
  target: SqlMutationIdentifierToken_ACU,
  context: string,
): SqlInsertColumnList_ACU {
  const targetIndex = tokens.indexOf(target);
  if (targetIndex < 0) {
    throw new Error(`${context} 无法定位目标表 token。`);
  }
  let openIndex = -1;
  for (let index = targetIndex + 1; index < tokens.length; index += 1) {
    if (tokens[index].depth === target.depth + 1) {
      openIndex = index;
      break;
    }
    if (tokens[index].depth === target.depth) {
      const upper = tokens[index].value.toUpperCase();
      if (upper === 'VALUES' || upper === 'SELECT' || upper === 'DEFAULT') break;
    }
  }
  if (openIndex < 0) {
    throw new Error(`${context} 必须显式列出业务列，系统才能分配 row_id。`);
  }

  const columns: SqlInsertColumnToken_ACU[] = [];
  let closingParenEnd = -1;
  const seen = new Set<string>();
  let cursor = openIndex;
  let previousColumn: SqlInsertColumnToken_ACU | null = null;
  while (cursor < tokens.length) {
    const token = tokens[cursor];
    if (token.depth < target.depth + 1) {
      break;
    }
    if (token.depth > target.depth + 1) {
      throw new Error(`${context} 的列清单包含表达式或限定名，无法安全解析。`);
    }
    if (token.depth === target.depth + 1) {
      const isKeyword = token.quote === null && INSERT_COLUMN_KEYWORDS_ACU.has(token.value.toUpperCase());
      if (isKeyword) {
        throw new Error(`${context} 的列清单包含非法标识符「${token.value}」。`);
      }
      const normalized = decodeSqlIdentifier_ACU(token.value).toLowerCase();
      if (!normalized || !/^[a-z_][a-z0-9_$]*$/i.test(normalized)) {
        throw new Error(`${context} 的列名无法安全解析：「${token.value}」。`);
      }
      if (seen.has(normalized)) {
        throw new Error(`${context} 的列名重复：「${token.value}」。`);
      }
      seen.add(normalized);
      if (previousColumn === null) {
        const between = collectSignificantCharsBetween_ACU(statement, target.end, token.start, context);
        if (between.length !== 1 || between[0].char !== '(') {
          throw new Error(`${context} 的列清单必须以括号开头，无法安全解析。`);
        }
      } else if (token.commaBefore) {
        const between = collectSignificantCharsBetween_ACU(statement, previousColumn.token.end, token.start, context);
        if (between.length !== 1 || between[0].char !== ',') {
          throw new Error(`${context} 的列清单包含空项或多余逗号，无法安全解析。`);
        }
      } else {
        throw new Error(`${context} 的列清单缺少逗号分隔，无法安全解析。`);
      }
      columns.push({
        token,
        raw: statement.slice(token.start, token.end),
        normalized,
      });
      previousColumn = columns[columns.length - 1];
    }
    cursor += 1;
  }

  if (columns.length === 0) {
    throw new Error(`${context} 的列清单为空，无法安全解析。`);
  }
  const lastColumn = columns[columns.length - 1].token;
  const afterLast = collectSignificantCharsBetween_ACU(statement, lastColumn.end, statement.length, context);
  if (afterLast.length === 0 || afterLast[0].char !== ')') {
    throw new Error(`${context} 的列清单括号未闭合，无法安全解析。`);
  }
  closingParenEnd = afterLast[0].index + 1;

  return { columns, closingParenEnd };
}

const SQL_INSERT_SELECT_MATERIALIZE_ROW_CAP_ACU = 500;

export interface SqlMaterializeSelectQueryRunner_ACU {
  (sql: string): { columns: string[]; values: unknown[][] };
}

function literalizeSqlValueForMaterialization_ACU(value: unknown, context: string): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`${context} 的查询结果包含非有限数值，无法物化。`);
    return String(value);
  }
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') return `'${value.replace(/'/g, "''")}'`;
  throw new Error(`${context} 的查询结果包含无法物化的值类型，无法安全转为 SQL 字面量。`);
}

function repairSqlInsertValueCountMismatch_ACU(
  values: string[],
  columnCount: number,
  suppliedRowIdIndex: number,
  context: string,
): string[] {
  if (values.length === columnCount) return values;
  if (values.length === columnCount + 1 && suppliedRowIdIndex < 0) {
    logWarn_ACU(`[SqlTableService] ${context} 的值比列多 1 且列清单未含 row_id：已按"首值为 AI 自带 row_id"剔除首值（row_id 由系统重新分配）。`);
    return values.slice(1);
  }
  if (values.length < columnCount) {
    logWarn_ACU(`[SqlTableService] ${context} 的值比列少 ${columnCount - values.length} 个：已按 AI 漏写尾部可选列处理，尾部补 NULL。`);
    return [...values, ...new Array(columnCount - values.length).fill('NULL')];
  }
  throw new Error(`${context} 的值数量与列数量不一致。`);
}

function isInsertSelectStatement_ACU(statement: string): boolean {
  try {
    const tokens = tokenizeSqlMutationIdentifiers_ACU(statement);
    const actionIndex = getSqlMutationActionIndex_ACU(tokens);
    const action = tokens[actionIndex];
    if (!isSqlMutationKeyword_ACU(action, 'INSERT')) return false;
    if (isSqlMutationKeyword_ACU(tokens[actionIndex + 1], 'OR')
      && isSqlMutationKeyword_ACU(tokens[actionIndex + 2], 'REPLACE')) return false;
    const target = getSqlMutationTargetToken_ACU(statement, tokens);
    const suffix = statement.slice(target.end).trim();
    if (!suffix.startsWith('(')) return false;
    const columns = extractSqlInsertColumns_ACU(statement, tokens, target, 'AI INSERT');
    return /^SELECT\b/i.test(statement.slice(columns.closingParenEnd).trim());
  } catch {
    return false;
  }
}

export function materializeSystemRowIdsForSqlInserts_ACU(
  statements: string[],
  tableData: TableDataObject_ACU,
  additionalReservations?: Map<string, Set<string>>,
  options?: { selectQueryRunner?: SqlMaterializeSelectQueryRunner_ACU },
): string[] {
  const reservations = buildRowIdReservationsByRuntimeTable_ACU(tableData, additionalReservations);
  const effectiveStatements = statements.filter(statement => statement.trim());
  if (effectiveStatements.length > 1 && effectiveStatements.some(isInsertSelectStatement_ACU)) {
    throw new Error('混合批次包含 INSERT SELECT 与其他 mutation：为避免按批前快照物化，已拒绝执行。');
  }
  return statements.map((statement, statementIndex) => {
    const context = `AI INSERT 第 ${statementIndex + 1} 条`;
    const tokens = tokenizeSqlMutationIdentifiers_ACU(statement);
    const actionIndex = getSqlMutationActionIndex_ACU(tokens);
    const action = tokens[actionIndex];
    if (isSqlMutationKeyword_ACU(action, 'REPLACE')) return statement;
    if (!isSqlMutationKeyword_ACU(action, 'INSERT')) return statement;
    if (isSqlMutationKeyword_ACU(tokens[actionIndex + 1], 'OR') && isSqlMutationKeyword_ACU(tokens[actionIndex + 2], 'REPLACE')) return statement;
    const withPrefix = actionIndex !== 0 ? statement.slice(0, action.start) : '';
    const target = getSqlMutationTargetToken_ACU(statement, tokens);
    const reservation = reservations.get(target.value.toLowerCase());
    if (!reservation) {
      throw new Error(`${context} 无法识别目标表：${target.value}。`);
    }
    const suffix = statement.slice(target.end).trim();
    if (!suffix.startsWith('(')) {
      throw new Error(`${context} 必须显式列出业务列，系统才能分配 row_id。`);
    }
    const columnList = extractSqlInsertColumns_ACU(statement, tokens, target, context);
    const normalizedColumns = columnList.columns.map(column => column.normalized);
    const suppliedRowIdIndex = normalizedColumns.indexOf('row_id');
    const businessColumns = columnList.columns
      .filter((_, index) => index !== suppliedRowIdIndex)
      .map(column => column.raw);
    if (businessColumns.length === 0) {
      throw new Error(`${context} 剔除 row_id 后没有业务列，无法执行插入。`);
    }
    const payloadText = statement.slice(columnList.closingParenEnd).trim();
    const insertHead = statement.slice(actionIndex === 0 ? 0 : action.start, target.end);

    let tuples: string[][];
    if (/^VALUES\b/i.test(payloadText)) {
      if (withPrefix) {
        throw new Error(`${context} 不支持 WITH 前缀的 VALUES 插入；请使用标准 INSERT INTO ... (列名) VALUES (...).`);
      }
      const tupleText = payloadText.slice('VALUES'.length).trim();
      const rawTuples = splitTopLevelSqlList_ACU(tupleText, `${context} VALUES`);
      tuples = rawTuples.map((tuple, tupleIndex) => {
        if (!tuple.startsWith('(') || findSqlClosingParen_ACU(tuple, 0, `${context} 第 ${tupleIndex + 1} 个 VALUES`) !== tuple.length - 1) {
          throw new Error(`${context} 只支持括号包裹的 VALUES 行。`);
        }
        const values = splitTopLevelSqlList_ACU(tuple.slice(1, -1), `${context} 第 ${tupleIndex + 1} 个 VALUES`);
        return repairSqlInsertValueCountMismatch_ACU(values, columnList.columns.length, suppliedRowIdIndex, `${context} 第 ${tupleIndex + 1} 行`);
      });
    } else if (/^SELECT\b/i.test(payloadText)) {
      const runner = options?.selectQueryRunner;
      if (!runner) {
        throw new Error(`${context} 在当前执行路径不支持 INSERT SELECT；请改为显式业务列的 VALUES 插入。`);
      }
      let queryResult: { columns: string[]; values: unknown[][] };
      try {
        queryResult = runner(`${withPrefix}${payloadText}`);
      } catch (error: any) {
        throw new Error(`${context} 的 SELECT 预执行失败：${error?.message || String(error)}`);
      }
      if (queryResult.values.length > SQL_INSERT_SELECT_MATERIALIZE_ROW_CAP_ACU) {
        throw new Error(`${context} 的 SELECT 结果 ${queryResult.values.length} 行，超过物化上限 ${SQL_INSERT_SELECT_MATERIALIZE_ROW_CAP_ACU} 行，已拒绝。`);
      }
      if (queryResult.values.length === 0) {
        logWarn_ACU(`[SqlTableService] ${context} 的 INSERT SELECT 结果为空，已物化为无操作。`);
        return '';
      }
      if (queryResult.columns.length !== columnList.columns.length) {
        throw new Error(`${context} 的 SELECT 结果列数（${queryResult.columns.length}）与插入列清单（${columnList.columns.length}）不一致。`);
      }
      tuples = queryResult.values.map(row =>
        row.map(value => literalizeSqlValueForMaterialization_ACU(value, context)));
    } else {
      throw new Error(`${context} 只支持 VALUES 插入或显式列清单的 INSERT SELECT。`);
    }

    const materializedTuples = tuples.map(values => {
      const businessValues = values.filter((_, index) => index !== suppliedRowIdIndex);
      return `(${allocateStableRowId_ACU(reservation)}, ${businessValues.join(', ')})`;
    });
    return `${insertHead} (row_id, ${businessColumns.join(', ')}) VALUES ${materializedTuples.join(', ')}`;
  });
}

function assertExternalWriteSkipsHiddenColumns_ACU(statements: string[], tableData: Record<string, any>): void {
  const dmlStatements = statements.filter(statement => {
    const tokens = tokenizeSqlMutationIdentifiers_ACU(statement);
    const action = tokens[getSqlMutationActionIndex_ACU(tokens)];
    const keyword = action?.quote === null ? action.value.toUpperCase() : '';
    return keyword === 'INSERT' || keyword === 'REPLACE' || keyword === 'UPDATE' || keyword === 'DELETE';
  });
  if (dmlStatements.length > 0) assertNoHiddenPhysicalColumnMutations_ACU(dmlStatements, tableData);
}

export function assertNoHiddenPhysicalColumnMutations_ACU(
  statements: string[],
  tableData: Record<string, any>,
): void {
  const { aliases, conflicts } = buildSheetTableAliasMap_ACU(
    [tableData as TableDataObject_ACU],
    { includeExtendedAliases: false },
  );
  const sheetKeyByPhysicalName = new Map<string, string>();
  for (const [sheetKey, physicalName] of resolvePhysicalTableNames_ACU(tableData as TableDataObject_ACU)) {
    sheetKeyByPhysicalName.set(canonicalizeTableAliasForHiddenProtection_ACU(physicalName), sheetKey);
  }
  const sheetsByAlias = new Map<string, { sheetKey: string; sheet: any } | null>();
  for (const [alias, physicalName] of aliases) {
    const normalized = canonicalizeTableAliasForHiddenProtection_ACU(alias);
    if (conflicts.has(normalized) || !normalized) continue;
    const sheetKey = sheetKeyByPhysicalName.get(canonicalizeTableAliasForHiddenProtection_ACU(physicalName));
    if (!sheetKey) continue;
    sheetsByAlias.set(normalized, { sheetKey, sheet: tableData[sheetKey] });
  }
  for (const conflictKey of conflicts) {
    sheetsByAlias.set(canonicalizeTableAliasForHiddenProtection_ACU(conflictKey), null);
  }

  for (const statement of statements) {
    const tokens = tokenizeSqlMutationIdentifiers_ACU(statement);
    const actionIndex = getSqlMutationActionIndex_ACU(tokens);
    const action = tokens[actionIndex];
    const actionKeyword = action?.quote === null ? action.value.toUpperCase() : '';
    if (!new Set(['INSERT', 'REPLACE', 'UPDATE', 'DELETE']).has(actionKeyword)) {
      throw new Error(`SQLite 填表仅允许 INSERT、REPLACE、UPDATE、DELETE 数据变更语句，收到：${action?.value || 'empty'}。禁止输出 CREATE、ALTER、DROP、事务或查询语句。`);
    }
    if (actionKeyword === 'UPDATE') assertUpdateDoesNotAssignRowId_ACU(tokens, actionIndex);
    const target = getSqlMutationTargetToken_ACU(statement, tokens);
    const resolved = sheetsByAlias.get(canonicalizeTableAliasForHiddenProtection_ACU(target.value));
    if (resolved === undefined) continue;
    if (resolved === null) {
      const error = new Error(`无法唯一解析隐藏列保护的 SQL 目标表：${target.value}。该名称同时指向多张物理表。`);
      Object.defineProperty(error, 'code', { value: 'SQL_ALIAS_AMBIGUOUS_ACU', enumerable: false });
      throw error;
    }
    const hidden = new Set(getSheetColumnProjection_ACU(resolved.sheet).hiddenPhysicalColumns.map(name => name.toLowerCase()));
    if (hidden.size === 0) continue;

    const hiddenReferences = tokens.filter(token => token !== target && hidden.has(token.value.toLowerCase()));
    if (hiddenReferences.length > 0) {
      throw new Error(`SQL mutation 不允许引用隐藏物理列：${[...new Set(hiddenReferences.map(token => token.value))].join('、')}。`);
    }

    const isInsert = actionKeyword === 'INSERT' || actionKeyword === 'REPLACE';
    if (isInsert) {
      const targetIndex = tokens.indexOf(target);
      const clauseIndex = tokens.findIndex((token, index) => index > targetIndex
        && token.depth === target.depth
        && token.quote === null
        && new Set(['VALUES', 'SELECT', 'DEFAULT']).has(token.value.toUpperCase()));
      const beforeClause = clauseIndex === -1 ? tokens.slice(targetIndex + 1) : tokens.slice(targetIndex + 1, clauseIndex);
      const columnTokens = beforeClause.filter(token => token.depth === target.depth + 1);
      if (columnTokens.length === 0) {
        throw new Error(`存在隐藏物理列时，INSERT/REPLACE 必须显式列出可见目标列：${target.value}。`);
      }
    }
  }
}

function assertUpdateDoesNotAssignRowId_ACU(tokens: SqlMutationIdentifierToken_ACU[], actionIndex: number): void {
  const setIndex = tokens.findIndex((token, index) => index > actionIndex
    && token.depth === 0
    && token.quote === null
    && token.value.toUpperCase() === 'SET');
  if (setIndex === -1) return;
  for (let index = setIndex + 1; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.depth !== 0) continue;
    if (token.quote === null && ['WHERE', 'FROM', 'RETURNING'].includes(token.value.toUpperCase())) return;
    const isAssignmentTarget = index === setIndex + 1 || token.commaBefore;
    if (isAssignmentTarget && token.value.toLowerCase() === 'row_id') {
      throw new Error('SQL 填表不允许用 UPDATE 改写 row_id（行号由系统分配）：要改内容请改业务列，要删行请用 DELETE。');
    }
  }
}

function canonicalizeTableAliasForHiddenProtection_ACU(value: unknown): string {
  return String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US');
}

function countSqlPlaceholdersOutsideStrings_ACU(sql: string): number {
  let count = 0;
  let inString = false;
  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index];
    if (char === "'") {
      if (inString && sql[index + 1] === "'") {
        index += 1;
        continue;
      }
      inString = !inString;
      continue;
    }
    if (!inString && char === '?') count += 1;
  }
  return count;
}

function decodeSqlScalarToRowId_ACU(
  raw: string,
  params: TableSqlBindValueV2_ACU[] | undefined,
  paramCursor: { index: number },
): string | null {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  if (value === '?') {
    const bound = params?.[paramCursor.index++];
    if (bound === null || bound === undefined) return null;
    const text = String(bound).trim();
    return text || null;
  }
  if (/^null$/i.test(value)) return null;
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/g, "'").trim() || null;
  }
  if (/^-?\d+$/.test(value)) return value;
  return null;
}

function extractRowIdsFromSqlWhereRowId_ACU(
  statement: string,
  tokens: SqlMutationIdentifierToken_ACU[],
  params: TableSqlBindValueV2_ACU[] | undefined,
): { ok: true; rowIds: string[] } | { ok: false; error: string } {
  const whereIndex = tokens.findIndex((token) => token.quote === null && token.value.toUpperCase() === 'WHERE');
  if (whereIndex < 0) {
    return { ok: false, error: 'SQL 缺少 WHERE row_id 谓词，无法精确归属历史行。' };
  }
  const trailing = tokens.slice(whereIndex + 1);
  if (trailing.some((token) => token.quote === null && (token.value.toUpperCase() === 'AND' || token.value.toUpperCase() === 'OR'))) {
    return { ok: false, error: 'SQL WHERE 含复合谓词，无法精确归属历史行。' };
  }
  const rowIdToken = trailing[0];
  if (!rowIdToken || decodeSqlIdentifier_ACU(rowIdToken.value).toLowerCase() !== 'row_id') {
    return { ok: false, error: 'SQL WHERE 不是 row_id 谓词，无法精确归属历史行。' };
  }
  const predicate = statement.slice(rowIdToken.end).trim().replace(/;+\s*$/, '');
  const placeholdersBeforeWhere = countSqlPlaceholdersOutsideStrings_ACU(statement.slice(0, tokens[whereIndex].start));
  const paramCursor = { index: placeholdersBeforeWhere };
  const eqMatch = predicate.match(/^=\s*(\?|-?\d+|'([^']|'')*')\s*$/);
  if (eqMatch) {
    const rowId = decodeSqlScalarToRowId_ACU(eqMatch[1], params, paramCursor);
    return rowId
      ? { ok: true, rowIds: [rowId] }
      : { ok: false, error: 'SQL WHERE row_id 标量无法解析。' };
  }
  const inMatch = predicate.match(/^IN\s*\((.*)\)\s*$/is);
  if (inMatch) {
    const items = splitTopLevelSqlList_ACU(inMatch[1], 'WHERE row_id IN');
    const rowIds: string[] = [];
    for (const item of items) {
      const rowId = decodeSqlScalarToRowId_ACU(item, params, paramCursor);
      if (!rowId) return { ok: false, error: 'SQL WHERE row_id IN 含无法解析的项。' };
      rowIds.push(rowId);
    }
    return rowIds.length > 0
      ? { ok: true, rowIds }
      : { ok: false, error: 'SQL WHERE row_id IN 为空。' };
  }
  return { ok: false, error: 'SQL WHERE 不是 row_id = / IN 谓词，无法精确归属历史行。' };
}

function extractRowIdsFromSqlMutationStatement_ACU(
  statement: string,
  params: TableSqlBindValueV2_ACU[] | undefined,
): { ok: true; rowIds: string[] } | { ok: false; error: string } {
  try {
    const tokens = tokenizeSqlMutationIdentifiers_ACU(statement);
    const actionIndex = getSqlMutationActionIndex_ACU(tokens);
    const action = tokens[actionIndex];
    const keyword = action?.quote === null ? action.value.toUpperCase() : '';
    if (keyword === 'INSERT' || keyword === 'REPLACE') {
      const target = getSqlMutationTargetToken_ACU(statement, tokens);
      const columnList = extractSqlInsertColumns_ACU(statement, tokens, target, 'sql_sheet_batch');
      const rowIdIndex = columnList.columns.findIndex((column) => column.normalized === 'row_id');
      if (rowIdIndex < 0) {
        return { ok: false, error: 'INSERT/REPLACE 未列出 row_id，无法精确归属历史行。' };
      }
      const payloadText = statement.slice(columnList.closingParenEnd).trim();
      if (!/^VALUES\b/i.test(payloadText)) {
        return { ok: false, error: 'INSERT/REPLACE 不是 VALUES 形态，无法精确归属历史行。' };
      }
      const tupleText = payloadText.slice('VALUES'.length).trim().replace(/;+\s*$/, '');
      const rawTuples = splitTopLevelSqlList_ACU(tupleText, 'sql_sheet_batch VALUES');
      const paramCursor = { index: 0 };
      const rowIds: string[] = [];
      for (const tuple of rawTuples) {
        if (!tuple.startsWith('(') || findSqlClosingParen_ACU(tuple, 0, 'sql_sheet_batch VALUES') !== tuple.length - 1) {
          return { ok: false, error: 'INSERT VALUES 不是括号行，无法精确归属历史行。' };
        }
        const values = splitTopLevelSqlList_ACU(tuple.slice(1, -1), 'sql_sheet_batch VALUES 行');
        const decoded = values.map((value) => decodeSqlScalarToRowId_ACU(value, params, paramCursor));
        const rowId = decoded[rowIdIndex] || null;
        if (!rowId) return { ok: false, error: 'INSERT VALUES 的 row_id 无法解析。' };
        rowIds.push(rowId);
      }
      return rowIds.length > 0
        ? { ok: true, rowIds }
        : { ok: false, error: 'INSERT VALUES 未解析到 row_id。' };
    }
    if (keyword === 'UPDATE' || keyword === 'DELETE') {
      return extractRowIdsFromSqlWhereRowId_ACU(statement, tokens, params);
    }
    return { ok: false, error: `不支持从 ${keyword || 'unknown'} 语句精确归属 row_id。` };
  } catch (error: any) {
    return { ok: false, error: error?.message || String(error || 'SQL 解析失败') };
  }
}

export function extractRowIdsFromSqlSheetBatch_ACU(operation: {
  kind?: string;
  statements?: unknown;
  params?: unknown;
}): { ok: true; rowIds: string[] } | { ok: false; error: string } {
  if (operation?.kind !== 'sql_sheet_batch') {
    return { ok: false, error: '不是 sql_sheet_batch。' };
  }
  const statements = Array.isArray(operation.statements) ? operation.statements : [];
  const params = Array.isArray(operation.params) ? operation.params : [];
  const rowIds = new Set<string>();
  let sawStatement = false;
  for (let index = 0; index < statements.length; index += 1) {
    const statement = String(statements[index] ?? '').trim();
    if (!statement) continue;
    sawStatement = true;
    const statementParams = Array.isArray(params[index]) ? params[index] as TableSqlBindValueV2_ACU[] : undefined;
    const extracted = extractRowIdsFromSqlMutationStatement_ACU(statement, statementParams);
    if (!extracted.ok) return extracted;
    extracted.rowIds.forEach((rowId) => rowIds.add(rowId));
  }
  if (!sawStatement || rowIds.size === 0) {
    return { ok: false, error: 'sql_sheet_batch 没有可归属的 row_id。' };
  }
  return { ok: true, rowIds: [...rowIds] };
}

export function mapSqlTableNamesToSheetKeys_ACU(tableData: TableDataObject_ACU | null | undefined, tableNames: string[]): string[] {
  if (!tableData || !Array.isArray(tableNames) || tableNames.length === 0) return [];
  const { aliases, conflicts } = buildSheetTableAliasMap_ACU([tableData], { includeExtendedAliases: true });
  const sheetKeyByPhysicalName = new Map(
    [...resolvePhysicalTableNames_ACU(tableData)].map(([sheetKey, physicalName]) => [physicalName.toLowerCase(), sheetKey]),
  );
  const matchedKeys = new Set<string>();
  for (const rawName of tableNames) {
    const normalized = String(rawName || '').normalize('NFKC').trim().toLocaleLowerCase('en-US');
    if (!normalized || conflicts.has(normalized)) continue;
    const physicalName = aliases.get(normalized);
    const sheetKey = physicalName ? sheetKeyByPhysicalName.get(physicalName.toLowerCase()) : undefined;
    if (sheetKey) matchedKeys.add(sheetKey);
  }
  return [...matchedKeys];
}

function appendSqlSheetBatchOperation_ACU(
  operations: TableMutationOperationV2_ACU[],
  sheetKey: string,
  statement: string,
  param: TableSqlBindValueV2_ACU[] | undefined,
  reason: 'manual_crud' | 'import' | 'system',
  tableName: string,
): void {
  const last = operations[operations.length - 1] as any;
  if (last?.kind === 'sql_sheet_batch' && last.sheetKey === sheetKey) {
    if (last.tableName !== tableName) throw new Error(`sql_sheet_batch 合并时发现 runtime 表名不一致：${sheetKey}。`);
    last.statements.push(statement);
    if (param !== undefined || Array.isArray(last.params)) {
      if (!Array.isArray(last.params)) last.params = [];
      last.params.push(param || []);
    }
    return;
  }
  operations.push({
    kind: 'sql_sheet_batch',
    sheetKey,
    statements: [statement],
    ...(param !== undefined ? { params: [param] } : {}),
    tableName,
    reason,
  });
}

function appendLegacySqlBatchOperation_ACU(
  operations: TableMutationOperationV2_ACU[],
  statement: string,
  param: TableSqlBindValueV2_ACU[] | undefined,
): void {
  const last = operations[operations.length - 1] as any;
  if (last?.kind === 'sql_batch') {
    last.statements.push(statement);
    if (param !== undefined || Array.isArray(last.params)) {
      if (!Array.isArray(last.params)) last.params = [];
      last.params.push(param || []);
    }
    return;
  }
  operations.push({
    kind: 'sql_batch',
    statements: [statement],
    ...(param !== undefined ? { params: [param] } : {}),
  });
}

export function buildSqlSheetBatchOperations_ACU(
  statements: string[],
  tableData: TableDataObject_ACU,
  options: SqlSheetBatchBuildOptions_ACU = {},
): SqlSheetBatchBuildResult_ACU {
  const operations: TableMutationOperationV2_ACU[] = [];
  const classifiedSheetKeys = new Set<string>();
  const unknownStatements: string[] = [];
  const ambiguousStatements: string[] = [];
  const fallbackTargetSheetKeys = Array.isArray(options.fallbackTargetSheetKeys)
    ? options.fallbackTargetSheetKeys.filter(key => typeof key === 'string' && key.startsWith('sheet_'))
    : [];
  const allowFallback = options.allowSingleTargetFallback === true && fallbackTargetSheetKeys.length === 1;
  const keepLegacy = options.keepLegacyForUnclassified === true;
  const reason = options.reason || 'system';

  (Array.isArray(statements) ? statements : []).forEach((statement, index) => {
    if (typeof statement !== 'string' || !statement.trim()) return;
    const param = Array.isArray(options.params) ? options.params[index] : undefined;
    const tableNames = extractTableNamesFromStatements([statement]);
    const sheetKeys = mapSqlTableNamesToSheetKeys_ACU(tableData, tableNames);
    if (sheetKeys.length === 1) {
      const sheetKey = sheetKeys[0];
      classifiedSheetKeys.add(sheetKey);
      appendSqlSheetBatchOperation_ACU(operations, sheetKey, statement, param, reason, getPhysicalTableNameForSheet_ACU(tableData, sheetKey));
      return;
    }
    if (sheetKeys.length === 0 && tableNames.length === 0 && allowFallback) {
      const sheetKey = fallbackTargetSheetKeys[0];
      classifiedSheetKeys.add(sheetKey);
      unknownStatements.push(statement);
      appendSqlSheetBatchOperation_ACU(operations, sheetKey, statement, param, reason, getPhysicalTableNameForSheet_ACU(tableData, sheetKey));
      return;
    }
    if (sheetKeys.length > 1) {
      ambiguousStatements.push(statement);
    } else {
      unknownStatements.push(statement);
    }
    if (keepLegacy) appendLegacySqlBatchOperation_ACU(operations, statement, param);
  });

  return {
    operations,
    classifiedSheetKeys: [...classifiedSheetKeys],
    unknownStatements,
    ambiguousStatements,
  };
}

function planAutoNumberedColumnUpdates_ACU(
  before: readonly (readonly unknown[])[],
  after: readonly (readonly unknown[])[],
  column: number,
): [string, string][] {
  const pending = new Map<string, { rowId: string; currentCode: string }>();
  const occupied = new Map<string, number>();
  for (let index = 0; index < after.length; index += 1) {
    const row = after[index];
    const rowId = String(row[0]);
    const currentCode = String(before[index][column] ?? '');
    const nextCode = String(row[column]);
    occupied.set(currentCode, (occupied.get(currentCode) ?? 0) + 1);
    if (currentCode !== nextCode) pending.set(nextCode, { rowId, currentCode });
  }
  const updates: [string, string][] = [];
  const finalCodes = new Set(after.map(row => String(row[column])));
  const ready = [...pending.keys()].filter(code => !occupied.has(code));
  const move = (row: { rowId: string; currentCode: string }, code: string) => {
    updates.push([code, row.rowId]);
    const remaining = occupied.get(row.currentCode)! - 1;
    if (remaining > 0) occupied.set(row.currentCode, remaining);
    else {
      occupied.delete(row.currentCode);
      if (pending.has(row.currentCode)) ready.push(row.currentCode);
    }
    occupied.set(code, (occupied.get(code) ?? 0) + 1);
    row.currentCode = code;
  };
  while (pending.size > 0) {
    const next = ready.pop();
    if (next !== undefined) {
      const row = pending.get(next);
      if (!row) continue;
      pending.delete(next);
      move(row, next);
      continue;
    }
    const row = [...pending.values()].find(candidate => pending.has(candidate.currentCode));
    if (!row) throw new Error('自动编号无法释放目标编号。');
    let spare = '';
    for (let index = 9999; index >= 0; index -= 1) {
      const candidate = 'AM' + String(index).padStart(4, '0');
      if (!occupied.has(candidate) && !finalCodes.has(candidate)) { spare = candidate; break; }
    }
    if (!spare) throw new Error('自动编号没有可用于交换的空闲编号。');
    move(row, spare);
  }
  return updates;
}

export class SqlTableService implements ITableStorageProvider {
  readonly mode = 'sqlite' as const;
  private engine: SqliteEngine;
  private syncBridge: SyncBridge;
  private _initialized = false;
  private _existingTableSet?: Set<string>;
  private readonly nameMapperOwner_ACU: NameMapperOwnerToken_ACU;
  private readonly isolatedRuntime_ACU: boolean;
  private isolatedJsonView_ACU: TableDataObject_ACU | null = null;

  constructor(options?: { isolatedRuntime?: boolean }) {
    this.isolatedRuntime_ACU = options?.isolatedRuntime === true;
    this.engine = new SqliteEngine();
    this.syncBridge = new SyncBridge(this.engine);
    this.nameMapperOwner_ACU = createNameMapperOwnerToken_ACU(
      this.isolatedRuntime_ACU ? 'sql-table-service-isolated' : 'sql-table-service',
    );
  }

  private _readCanonicalView_ACU(): TableDataObject_ACU | null {
    return this.isolatedRuntime_ACU ? this.isolatedJsonView_ACU : currentJsonTableData_ACU;
  }

  private _publishCanonicalView_ACU(data: TableDataObject_ACU | null): void {
    if (this.isolatedRuntime_ACU) {
      this.isolatedJsonView_ACU = data;
      return;
    }
    _set_currentJsonTableData_ACU(data);
  }

  private _tryPublishNameMapper_ACU(data: TableDataObject_ACU | null): boolean {
    if (this.isolatedRuntime_ACU) return true;
    if (!data) return this._buildNameMapper({ mate: DEFAULT_MATE_ACU } as TableDataObject_ACU);
    return this._buildNameMapper(data);
  }

  private _releaseNameMapperIfShared_ACU(): void {
    if (this.isolatedRuntime_ACU) return;
    releaseGlobalNameMapperForOwner_ACU(this.nameMapperOwner_ACU);
  }

  isReady(): boolean {
    return this._initialized && this.engine.isReady;
  }

  refreshNameMapperForData_ACU(data: TableDataObject_ACU): boolean {
    return this._tryPublishNameMapper_ACU(data);
  }

  createRuntimeSnapshot(): Uint8Array | null {
    if (!this._initialized || !this.engine.isReady) return null;
    return this.engine.exportBinary();
  }

  async restoreRuntimeSnapshot(snapshot: unknown): Promise<void> {
    if (!(snapshot instanceof Uint8Array)) throw new Error('SQLite 运行时快照无效，无法恢复。');
    const previousJsonView = this._readCanonicalView_ACU();
    this._releaseNameMapperIfShared_ACU();
    await this.engine.loadFromBinary(snapshot);
    this._existingTableSet = undefined;
    const restoredView = this._syncToJson();
    if (!restoredView) {
      this._initialized = false;
      throw new Error('sqlite_snapshot_restore_failed: 快照恢复后无法导出 canonical 视图。');
    }
    if (!this._tryPublishNameMapper_ACU(restoredView)) {
      this._initialized = false;
      this._revertOwnJsonView_ACU(restoredView, previousJsonView);
      throw new Error('name_mapper_publish_rejected: 快照恢复后未能发布中英文名映射。');
    }
    this._initialized = true;
  }

  async loadFromChat(): Promise<{
    loaded: boolean;
    source: 'merged' | 'initialized' | 'empty';
    error?: string;
  }> {
    try {
      const mergedData = await mergeAllIndependentTables_ACU({
        yieldBudgetMs: COLD_REPLAY_YIELD_BUDGET_MS_ACU,
        signal: getChatMutationAbortSignal_ACU(),
      });
      return await this.loadFromData(mergedData as TableDataObject_ACU | null);
    } catch (e: any) {
      const errMsg = e?.message || String(e);
      if (e instanceof V2ReplayAbortedError_ACU) {
        logDebug_ACU('[SqlTableService] 回放因聊天变更中止，丢弃本次冷加载结果。');
        return { loaded: false, source: 'empty', error: `replay_aborted: ${errMsg}` };
      }
      logError_ACU(`[SqlTableService] 回放聊天数据失败: ${errMsg}`);
      return { loaded: false, source: 'empty', error: `replay_failed: ${errMsg}` };
    }
  }

  async loadFromData(data: TableDataObject_ACU | null): Promise<{
    loaded: boolean;
    source: 'merged' | 'initialized' | 'empty';
    error?: string;
  }> {
    const mergedData = data ? JSON.parse(JSON.stringify(data)) as TableDataObject_ACU : null;
    this._resetRuntimeForLoad_ACU();

    if (mergedData) {
      try {
        assertNoPhysicalTableNameCollision_ACU(mergedData);
      } catch (e: any) {
        if (e instanceof PhysicalTableNameCollisionError_ACU) {
          this._resetRuntimeForLoad_ACU();
          logError_ACU(`[SqlTableService] ${e.message}`);
          return { loaded: false, source: 'empty', error: `physical_table_name_collision: ${e.message}` };
        }
        throw e;
      }
    }

    try {
      await this.engine.init();
    } catch (e: any) {
      const errMsg = e?.message || String(e);
      this._resetRuntimeForLoad_ACU();
      logError_ACU(`[SqlTableService] SQLite 引擎初始化失败: ${errMsg}`);
      return { loaded: false, source: 'empty', error: `sqlite_engine_init_failed: ${errMsg}` };
    }

    try {
      const hasRealDataRows = mergedData && Object.keys(mergedData)
        .filter(k => k.startsWith('sheet_'))
        .some(k => {
          const sheet = (mergedData as any)[k];
          if (!sheet?.content || !Array.isArray(sheet.content) || sheet.content.length <= 1) return false;
          if (sheet._acu_from_base_state) return false;
          return true;
        });

      if (!mergedData || !hasRealDataRows) {
        const runtimeSeedSource = mergedData;
        const runtimeSeedData = this._buildInitialRuntimeTableData_ACU(runtimeSeedSource);
        if (runtimeSeedData) {
          this.syncBridge.loadFromTableData(runtimeSeedData, { strict: true, allowRuntimeDdlFallback: true });
          this._validateRuntimeSchema_ACU(runtimeSeedData);
          this._publishCanonicalView_ACU(runtimeSeedData);
          if (!this._tryPublishNameMapper_ACU(runtimeSeedData)) {
            throw new Error('name_mapper_publish_rejected: 未能发布当前 runtime 的中英文名映射。');
          }
          this._initialized = true;
          this._existingTableSet = undefined;
          const hasSeedRows = Object.keys(runtimeSeedData)
            .filter(k => k.startsWith('sheet_'))
            .some(k => Array.isArray((runtimeSeedData as any)[k]?.content) && (runtimeSeedData as any)[k].content.length > 1);
          logDebug_ACU(`[SqlTableService] 初始 seedRows 已写入运行时 SQLite: hasSeedRows=${hasSeedRows}`);
          return { loaded: hasSeedRows, source: hasSeedRows ? 'initialized' : 'empty' };
        }

        logDebug_ACU('[SqlTableService] 没有找到表格数据，引擎已就绪，等待第一次填表时从模板建表');
        if (!publishGlobalNameMapperEmptySchema_ACU(this.nameMapperOwner_ACU)) {
          throw new Error('name_mapper_publish_rejected: 未能发布空 schema 标记。');
        }
        this._initialized = true;
        this._existingTableSet = undefined;
        return { loaded: false, source: 'empty' };
      }

      this.syncBridge.loadFromTableData(mergedData as TableDataObject_ACU, { strict: true, allowRuntimeDdlFallback: true });
      this._validateRuntimeSchema_ACU(mergedData as TableDataObject_ACU);
      this._publishCanonicalView_ACU(mergedData as TableDataObject_ACU);
      if (!this._tryPublishNameMapper_ACU(mergedData as TableDataObject_ACU)) {
        throw new Error('name_mapper_publish_rejected: 未能发布当前 runtime 的中英文名映射。');
      }
      this._initialized = true;
      this._existingTableSet = undefined;
      logDebug_ACU('[SqlTableService] SQLite 数据库加载完成');
      return { loaded: true, source: 'merged' };
    } catch (e: any) {
      const errMsg = e?.message || String(e);
      this._resetRuntimeForLoad_ACU();
      logError_ACU(`[SqlTableService] SQLite 快照加载失败: ${errMsg}`);
      return { loaded: false, source: 'empty', error: `sqlite_hydrate_failed: ${errMsg}` };
    }
  }

  async saveToChat(
    _targetSheetKeys?: string[] | null,
    _updateGroupKeys?: string[] | null,
    _trackingSheetKeys?: string[] | null,
    _options?: { source?: string; requestId?: string; batchId?: string; operations?: unknown[]; transactionContext?: unknown },
  ): Promise<{ saved: boolean; messageIndex?: number; error?: string }> {
    const message = 'SqlTableService.saveToChat is disabled; use table update commit model.';
    logError_ACU(`[SqlTableService] ${message}`);
    return { saved: false, error: message };
  }

  async replaceAllData(data: TableDataObject_ACU): Promise<ApplyEditsResult> {
    const previousJsonView = this._readCanonicalView_ACU();
    let ownJsonView: TableDataObject_ACU | null = null;
    try {
      const cloned = JSON.parse(JSON.stringify(data || {})) as TableDataObject_ACU;
      this._releaseNameMapperIfShared_ACU();
      this.engine.dispose();
      this.engine = new SqliteEngine();
      this.syncBridge = new SyncBridge(this.engine);
      await this.engine.init();
      this.syncBridge.loadFromTableData(cloned, { strict: true, allowRuntimeDdlFallback: true });
      this._publishCanonicalView_ACU(cloned);
      ownJsonView = cloned;
      if (!this._tryPublishNameMapper_ACU(cloned)) {
        throw new Error('name_mapper_publish_rejected: 未能发布替换后 runtime 的中英文名映射。');
      }
      this._initialized = true;
      this._existingTableSet = undefined;
      const modifiedKeys = Object.keys(cloned).filter(key => key.startsWith('sheet_'));
      logDebug_ACU(`[SqlTableService] 运行时全量替换完成: tables=${modifiedKeys.length}`);
      return { success: true, modifiedKeys, appliedEdits: modifiedKeys.length };
    } catch (e: any) {
      const message = e?.message || String(e);
      this._initialized = false;
      this._existingTableSet = undefined;
      this._revertOwnJsonView_ACU(ownJsonView, previousJsonView);
      this._releaseNameMapperIfShared_ACU();
      logError_ACU(`[SqlTableService] 运行时全量替换失败: ${message}`);
      return { success: false, modifiedKeys: [], appliedEdits: 0, error: message };
    }
  }

  syncAutoNumberedColumns_ACU(before: TableDataObject_ACU, after: TableDataObject_ACU, sheetKeys: readonly string[]): void {
    this._ensureInitialized();
    const runtimeSchemas = this.syncBridge.getRuntimeEffectiveSchemas_ACU();
    const statements: string[] = [];
    const params: [string, string][] = [];
    for (const sheetKey of sheetKeys) {
      const original = before[sheetKey] as Sheet_ACU | undefined;
      const numbered = after[sheetKey] as Sheet_ACU | undefined;
      const schema = runtimeSchemas.get(sheetKey);
      const tableName = schema && parseDDLTableName(schema.effectiveDDL);
      const columnIndex = getSummaryIndexColumnIndex_ACU(numbered) + 1;
      const sqlColumn = schema?.columnMap.mappings.find(column => column.sourceIndex === columnIndex)?.sqlName;
      if (!original || !numbered || !tableName || !sqlColumn || columnIndex <= 0) {
        throw new Error(`自动编号无法匹配 ${sheetKey} 的运行时表或编码列。`);
      }
      const sql = `UPDATE ${formatSqlMutationIdentifier_ACU(tableName, '"')} SET ${formatSqlMutationIdentifier_ACU(sqlColumn, '"')} = ? WHERE row_id = ?`;
      for (const update of planAutoNumberedColumnUpdates_ACU(original.content.slice(1), numbered.content.slice(1), columnIndex)) {
        statements.push(sql);
        params.push(update);
      }
    }
    if (statements.length === 0) return;
    const result = this.engine.runBatchWithFinalize(statements, params, () => {
      const data = this._exportCurrentDataStrict();
      for (const key of Object.keys(before).filter(key => key.startsWith('sheet_'))) {
        const expected = (sheetKeys.includes(key) ? after[key] : before[key]) as Sheet_ACU | undefined;
        const actual = data[key] as Sheet_ACU | undefined;
        if (JSON.stringify(actual?.content) !== JSON.stringify(expected?.content)) {
          throw new Error(`自动编号后 ${key} 的运行时行数据与计划不一致。`);
        }
      }
      return data;
    });
    this._publishCanonicalView_ACU(result.finalizeResult!);
  }

  clearRuntimeData(): void {
    this.engine.dispose();
    this.engine = new SqliteEngine();
    this.syncBridge = new SyncBridge(this.engine);
    this._initialized = false;
    this._existingTableSet = undefined;
    this._publishCanonicalView_ACU(null);
    this._releaseNameMapperIfShared_ACU();
  }

  getCurrentData(): TableDataObject_ACU | null {
    if (!this._initialized || !this.engine.isReady) {
      return this._readCanonicalView_ACU();
    }

    try {
      const mate = (this._readCanonicalView_ACU()?.mate as Mate_ACU) || { type: 'acu', version: 1, updateConfigUiSentinel: 0, globalInjectionConfig: { readableEntryPlacement: { position: '', depth: 0, order: 0 }, wrapperPlacement: { position: '', depth: 0, order: 0 } } };
      const exportWarnings: string[] = [];
      const exportedData = this.syncBridge.exportToTableData(mate, { warnings: exportWarnings });
      if (exportWarnings.length > 0) {
        logWarn_ACU(`[SqlTableService] getCurrentData 部分表被跳过（${exportWarnings.length}）：${exportWarnings.join('；')}`);
      }
      this._publishCanonicalView_ACU(exportedData);
      return exportedData;
    } catch (e: any) {
      logError_ACU('[SqlTableService] getCurrentData 失败:', e);
      return this._readCanonicalView_ACU();
    }
  }

  exportLiveRuntimeDataStrict_ACU(): TableDataObject_ACU | null {
    if (!this._initialized || !this.engine.isReady) {
      logWarn_ACU(`[SqlTableService] exportLiveRuntimeDataStrict: ${JSON_VIEW_STALE_WARNING_ACU}`);
      return null;
    }
    try {
      const exportWarnings: string[] = [];
      const exported = this.syncBridge.exportToTableData(
        (this._readCanonicalView_ACU()?.mate as Mate_ACU) || DEFAULT_MATE_ACU,
        { warnings: exportWarnings },
      );
      if (exportWarnings.length > 0) {
        logWarn_ACU(`[SqlTableService] exportLiveRuntimeDataStrict 部分表被跳过（${exportWarnings.length}）：${exportWarnings.join('；')}`);
      }
      return exported;
    } catch (e: any) {
      logWarn_ACU(`[SqlTableService] exportLiveRuntimeDataStrict 失败: ${e?.message || String(e)}`);
      return null;
    }
  }

  applyEdits(sqlStatements: string, _updateMode?: string): ApplyEditsResult {
    return this.applyEditsBatch([sqlStatements], _updateMode);
  }

  applyEditsBatch(sqlTexts: string[], _updateMode?: string, paramsList?: (string | number | null)[][]): ApplyEditsResult & JsonViewSyncDiagnostics_ACU {
    this._ensureInitialized();
    this._ensureTablesFromTemplate();

    const userStatements: string[] = [];
    const userParams: ((string | number | null)[] | undefined)[] = [];
    (Array.isArray(sqlTexts) ? sqlTexts : []).forEach((sqlText, index) => {
      const normalizedStatements = normalizeSqlStatementsForRuntimeLog_ACU(sqlText);
      const runtimeStatements = rebindSqlMutationIdentifiers_ACU(
        normalizedStatements,
        (this._readCanonicalView_ACU() || { mate: DEFAULT_MATE_ACU }) as TableDataObject_ACU,
      );
      runtimeStatements.forEach(statement => {
        userStatements.push(statement);
        userParams.push(runtimeStatements.length === 1 ? paramsList?.[index] : undefined);
      });
    });
    if (userStatements.length === 0) {
      return { success: true, modifiedKeys: [], appliedEdits: 0 };
    }

    const statements = userStatements;
    const statementParams = userParams;

    try {
      const result = this._runExternalMutationGuarded_ACU(statements, statementParams);
      const syncedView = this._syncToJson();

      const modifiedTables = extractTableNamesFromStatements(statements);
      const modifiedKeys = this._tableNamesToSheetKeys(modifiedTables);

      logDebug_ACU(`[SqlTableService] SQL 批量执行成功: ${statements.length} 条语句, ${result.totalChanges} 行受影响`);

      return {
        success: true,
        modifiedKeys,
        appliedEdits: userStatements.length,
        ...jsonViewSyncDiagnostics_ACU('applyEditsBatch', syncedView),
      };
    } catch (e: any) {
      throw e;
    }
  }

  applyEditsWithSystemRowIds(
    sqlTexts: string[],
    _updateMode?: string,
    scope?: SqlTableApplyScope_ACU,
  ): ApplyEditsWithRowIdMaterializationResult_ACU {
    this._assertRuntimeSchemaCurrent(scope);
    this._ensureInitialized();
    this._ensureTablesFromTemplate(scope);

    const lookupData = (scope?.runtimeData || this._readCanonicalView_ACU() || { mate: DEFAULT_MATE_ACU }) as TableDataObject_ACU;
    const normalizedGroups = (Array.isArray(sqlTexts) ? sqlTexts : []).map(sqlText => {
      const normalizedStatements = normalizeSqlStatementsForRuntimeLog_ACU(sqlText);
      return rebindSqlMutationIdentifiers_ACU(
        normalizedStatements,
        lookupData,
        scope?.templateData,
        { requireKnownTables: Boolean(scope?.templateData), requireKnownInsertColumns: true },
      );
    });
    const userStatements = normalizedGroups.flat();
    assertNoHiddenPhysicalColumnMutations_ACU(userStatements, lookupData);
    if (userStatements.length === 0) {
      return {
        success: true,
        modifiedKeys: [],
        appliedEdits: 0,
        materializedSqlTexts: normalizedGroups.map(() => ''),
        tableData: this._exportCurrentDataStrict(),
      };
    }

    const reseedPlan: { inserts: string[]; rowIdsByTable: Map<string, Set<string>> } = { inserts: [], rowIdsByTable: new Map<string, Set<string>>() };
    const runtimeData = this._exportCurrentDataStrict();
    const lockBeforeData = JSON.parse(JSON.stringify(runtimeData)) as TableDataObject_ACU;
    let materializedStatements: string[];
    try {
      materializedStatements = materializeSystemRowIdsForSqlInserts_ACU(
        userStatements,
        runtimeData,
        reseedPlan.rowIdsByTable,
        { selectQueryRunner: (sql: string) => this.engine.query(sql) },
      );
    } catch (error: any) {
      throw new SqlRowIdMaterializationError_ACU(error?.message || String(error));
    }

    const materializedSqlTexts: string[] = [];
    const statementGroupIndexes: number[] = reseedPlan.inserts.map(() => -1);
    let cursor = 0;
    normalizedGroups.forEach((group, groupIndex) => {
      const groupStatements = materializedStatements.slice(cursor, cursor + group.length);
      materializedSqlTexts.push(groupStatements.filter(Boolean).join(';\n'));
      groupStatements.forEach(statement => { if (statement) statementGroupIndexes.push(groupIndex); });
      cursor += group.length;
    });

    const statements = [...reseedPlan.inserts, ...materializedStatements.filter(Boolean)];
    let lockEnforcementStatements: string[] = [];
    try {
      const result = this.engine.runBatchWithFinalize(
        statements,
        statements.map((): undefined => undefined),
        () => {
          const interimData = this._exportCurrentDataStrict();
          const modifiedKeysForLocks = this._tableNamesToSheetKeys(extractTableNamesFromStatements(statements));
          const lockEnforcement = enforceTableLocksAfterSqlApply_ACU(
            this.engine,
            this.syncBridge,
            lockBeforeData,
            interimData,
            modifiedKeysForLocks,
            { runStatementsIndividually: true },
          );
          lockEnforcementStatements = lockEnforcement.statements;
          return lockEnforcement.workingData;
        },
      );
      const tableData = result.finalizeResult!;
      this._publishCanonicalView_ACU(tableData);
      const modifiedTables = extractTableNamesFromStatements(statements);
      const modifiedKeys = this._tableNamesToSheetKeys(modifiedTables);
      if (lockEnforcementStatements.length > 0 && materializedSqlTexts.length > 0) {
        const lastIndex = materializedSqlTexts.length - 1;
        materializedSqlTexts[lastIndex] = [materializedSqlTexts[lastIndex], ...lockEnforcementStatements]
          .filter(Boolean)
          .join(';\n');
      }
      logDebug_ACU(`[SqlTableService] 系统 row_id 批量执行成功: ${statements.length} 条语句, ${result.totalChanges} 行受影响`);
      return {
        success: true,
        modifiedKeys,
        appliedEdits: materializedStatements.length,
        materializedSqlTexts,
        tableData,
      };
    } catch (e: any) {
      const failedStatement = /^第 (\d+) 条语句失败/.exec(String(e?.message || ''));
      const failedGroupIndex = failedStatement ? statementGroupIndexes[Number(failedStatement[1]) - 1] : undefined;
      if (e && typeof e === 'object' && typeof failedGroupIndex === 'number' && failedGroupIndex >= 0) {
        e.failedGroupIndex = failedGroupIndex;
      }
      throw e;
    }
  }

  executeQuery(
    sql: string,
    params?: (string | number | null)[],
    options?: SqlQueryExecutionOptions_ACU,
  ): SqlQueryResult {
    this._ensureInitialized();
    const result = this.engine.query(sql, params, { ...options, readOnly: true });
    return {
      columns: result.columns,
      values: result.values,
      rowCount: result.values.length,
    };
  }

  executeMutation(sql: string, params?: (string | number | null)[]): SqlMutationResultWithView_ACU & JsonViewSyncDiagnostics_ACU {
    this._ensureInitialized();
    this._ensureTablesFromTemplate();
    try {
      const normalizedSql = normalizeStatementValues(normalizeSqlStructure(sql));
      const runtimeSql = rebindSqlMutationIdentifiers_ACU(
        [normalizedSql],
        (this._readCanonicalView_ACU() || { mate: DEFAULT_MATE_ACU }) as TableDataObject_ACU,
      )[0];
      const result = this._runExternalMutationGuarded_ACU([runtimeSql], [params]);
      const syncedView = this._syncToJson();
      return { changes: result.totalChanges, errors: [], syncedView, ...jsonViewSyncDiagnostics_ACU('executeMutation', syncedView) };
    } catch (e: any) {
      const syncedView = this._syncToJson();
      return {
        changes: 0,
        errors: [e?.message || String(e)],
        syncedView,
        ...jsonViewSyncDiagnostics_ACU('executeMutation（语句失败后的视图同步同样未成功）', syncedView),
      };
    }
  }

  private _runExternalMutationGuarded_ACU(
    statements: string[],
    paramsList?: ((string | number | null)[] | undefined)[],
  ): { totalChanges: number } {
    const lookupData = (this._readCanonicalView_ACU() || { mate: DEFAULT_MATE_ACU }) as TableDataObject_ACU;
    assertExternalWriteSkipsHiddenColumns_ACU(statements, lookupData);
    if (!hasAnyTableLocksInCurrentScope_ACU()) return this.engine.runBatch(statements, paramsList);
    const lockBeforeData = JSON.parse(JSON.stringify(this._exportCurrentDataStrict())) as TableDataObject_ACU;
    return this.engine.runBatchWithFinalize(statements, paramsList, (): null => {
      const interimData = this._exportCurrentDataStrict();
      const modifiedKeys = this._tableNamesToSheetKeys(extractTableNamesFromStatements(statements));
      const violations = enforceTableLocksAfterSqlApply_ACU(
        this.engine,
        this.syncBridge,
        lockBeforeData,
        interimData,
        modifiedKeys,
        { detectOnly: true },
      );
      if (violations.reverted.length > 0) throw new Error(formatLockViolationSummary_ACU(violations.reverted));
      return null;
    });
  }

  dispose(): void {
    this.engine.dispose();
    this._releaseNameMapperIfShared_ACU();
    this._initialized = false;
    this._existingTableSet = undefined;
    logDebug_ACU('[SqlTableService] SQLite 引擎已销毁');
  }


  private _revertOwnJsonView_ACU(
    ownView: TableDataObject_ACU | null,
    previousView: TableDataObject_ACU | null,
  ): void {
    if (!ownView || this._readCanonicalView_ACU() !== ownView) return;
    this._publishCanonicalView_ACU(previousView);
  }


  private _resetRuntimeForLoad_ACU(): void {
    this._releaseNameMapperIfShared_ACU();
    this.engine.dispose();
    this.engine = new SqliteEngine();
    this.syncBridge = new SyncBridge(this.engine);
    this._initialized = false;
    this._existingTableSet = undefined;
  }

  private _buildInitialRuntimeTableData_ACU(sourceData: TableDataObject_ACU | null): TableDataObject_ACU | null {
    const shouldIncludeSeedRows = shouldUseInitialSeedRows_ACU();
    const templateData = this._resolveCurrentChatTemplate(!shouldIncludeSeedRows);
    const baseData = sourceData
      ? JSON.parse(JSON.stringify(sourceData)) as TableDataObject_ACU
      : templateData;
    if (!baseData || typeof baseData !== 'object') return null;

    if (templateData && typeof templateData === 'object') {
      for (const key of Object.keys(templateData).filter(k => k.startsWith('sheet_'))) {
        const templateSheet = (templateData as any)[key];
        if (!templateSheet || typeof templateSheet !== 'object') continue;
        if (!isSqlActiveTemplateSheet_ACU(templateSheet)) continue;
        const targetSheet = (baseData as any)[key];
        if (!targetSheet || typeof targetSheet !== 'object') continue;
        if (templateSheet.uid) targetSheet.uid = templateSheet.uid;
        if (templateSheet.name) targetSheet.name = templateSheet.name;
        if (templateSheet.sourceData && typeof templateSheet.sourceData === 'object') targetSheet.sourceData = JSON.parse(JSON.stringify(templateSheet.sourceData));
        if (templateSheet.updateConfig && typeof templateSheet.updateConfig === 'object') targetSheet.updateConfig = JSON.parse(JSON.stringify(templateSheet.updateConfig));
        if (templateSheet.exportConfig && typeof templateSheet.exportConfig === 'object') targetSheet.exportConfig = JSON.parse(JSON.stringify(templateSheet.exportConfig));
        if (templateSheet.orderNo !== undefined) targetSheet.orderNo = templateSheet.orderNo;
        if (Array.isArray(templateSheet.content?.[0])) {
          if (!Array.isArray(targetSheet.content)) targetSheet.content = [];
          targetSheet.content[0] = JSON.parse(JSON.stringify(templateSheet.content[0]));
        }
      }
    }

    let hasSheet = false;
    for (const key of Object.keys(baseData).filter(k => k.startsWith('sheet_'))) {
      const sheet = (baseData as any)[key];
      if (!sheet || typeof sheet !== 'object') continue;
      if (!isSqlActiveTemplateSheet_ACU(sheet)) continue;
      hasSheet = true;
      delete sheet._acu_from_base_state;

      const headerRow = Array.isArray(sheet.content?.[0]) ? sheet.content[0] : ['row_id'];
      if (!Array.isArray(sheet.content) || sheet.content.length <= 1) {
        const seedRows = getEffectiveSeedRowsForSheet_ACU(key, { allowTemplateFallback: true });
        let materializedSeedRows = Array.isArray(seedRows) ? seedRows : [];
        const existingContent = Array.isArray(sheet.content) ? sheet.content : [];
        const existingDataRows = existingContent.length > 1 ? existingContent.slice(1) : [];
        const ddl = String(sheet?.sourceData?.ddl || '');
        const businessKeyGroups = ddl ? extractBusinessKeyColumns_ACU(ddl) : [];
        if (businessKeyGroups.length > 0 && existingDataRows.length > 0) {
          const headerIndex = new Map<string, number>();
          headerRow.forEach((cell: unknown, index: number) => {
            const name = String(cell ?? '').trim().toLowerCase();
            if (name && !headerIndex.has(name)) headerIndex.set(name, index);
          });
          const rowKey = (row: unknown[], group: string[]): string | null => {
            if (!Array.isArray(row)) return null;
            const parts: string[] = [];
            for (const col of group) {
              const idx = headerIndex.get(col.toLowerCase());
              if (idx === undefined || idx >= row.length) return null;
              parts.push(String(row[idx] ?? ''));
            }
            return parts.join('\u0001');
          };
          const existingKeySet = new Set<string>();
          for (const row of existingDataRows) {
            for (const group of businessKeyGroups) {
              const key = rowKey(row, group);
              if (key !== null) existingKeySet.add(key);
            }
          }
          if (existingKeySet.size > 0) {
            const unique = materializedSeedRows.filter((row: unknown[]) => {
              for (const group of businessKeyGroups) {
                const key = rowKey(row, group);
                if (key !== null && existingKeySet.has(key)) return false;
              }
              return true;
            });
            if (unique.length !== materializedSeedRows.length) {
              logWarn_ACU(`[SqlTableService] 表 ${key} (${sheet.name}) seed 物化预检剔除 ${materializedSeedRows.length - unique.length} 行与既有数据重复的 UNIQUE 业务键行`);
            }
            materializedSeedRows = unique;
          }
        }
        sheet.content = [headerRow, ...materializedSeedRows];
      }
      sheet.content = ensureStableRowIdsForSheetContent_ACU(sheet.content);
    }

    return hasSheet ? baseData : null;
  }


  private _exportCurrentDataStrict(): TableDataObject_ACU {
    try {
      const mate = (this._readCanonicalView_ACU()?.mate as Mate_ACU) || DEFAULT_MATE_ACU;
      return this.syncBridge.exportToTableData(mate, { strict: true });
    } catch (error: any) {
      throw new SqlRuntimeSnapshotError_ACU(error?.message || String(error));
    }
  }


  private _validateRuntimeSchema_ACU(data: TableDataObject_ACU): void {
    const actualTables = new Set(this.engine.getTableNames());
    const runtimeSchemas = this.syncBridge.getRuntimeEffectiveSchemas_ACU();
    const physicalNames = createPhysicalTableNameResolver_ACU(data);
    for (const key of Object.keys(data).filter(key => key.startsWith('sheet_'))) {
      const sheet = (data as any)[key];
      if (!sheet || typeof sheet !== 'object') continue;
      if (!isSqlActiveTemplateSheet_ACU(sheet)) continue;
      const runtimeTableName = physicalNames.get(key);
      if (!actualTables.has(runtimeTableName)) {
        throw new Error(`schema_missing_table: ${key} (${runtimeTableName}) 未在 SQLite runtime 中创建。`);
      }
      const runtimeSchema = runtimeSchemas.get(key);
      if (!runtimeSchema) {
        throw new Error(`schema_missing_runtime_descriptor: ${key} 缺少 SyncBridge 实际执行 schema。`);
      }
      const actualColumns = new Set(this.engine.getTableInfo(runtimeTableName).map(column => column.name));
      for (const mapping of runtimeSchema.columnMap.mappings) {
        if (!actualColumns.has(mapping.sqlName)) {
          throw new Error(`schema_missing_column: ${key} (${runtimeTableName}).${mapping.sqlName} 未在 SQLite runtime 中创建。`);
        }
      }
    }
  }

  private _buildNameMapper(data: TableDataObject_ACU): boolean {
    try {
      const ddlMap = new Map<string, string>();
      const runtimeSchemas = this.syncBridge.getRuntimeEffectiveSchemas_ACU();
      const physicalNames = createPhysicalTableNameResolver_ACU(data);
      for (const [key, value] of Object.entries(data)) {
        if (!key.startsWith('sheet_')) continue;
        const sheet = value as any;
        if (!sheet || typeof sheet !== 'object') continue;
        if (!isSqlActiveTemplateSheet_ACU(sheet)) continue;
        const runtimeTableName = physicalNames.get(key);
        const runtimeSchema = runtimeSchemas.get(key);
        if (!runtimeSchema) {
          logWarn_ACU(`[SqlTableService] 构建 NameMapper 失败: ${key} 缺少 SyncBridge 实际执行 schema。`);
          return false;
        }
        const effectiveDDL = runtimeSchema.effectiveDDL;
        ddlMap.set(runtimeTableName, effectiveDDL);
      }
      return publishGlobalNameMapperForDDLs_ACU(ddlMap, this.nameMapperOwner_ACU);
    } catch (e: any) {
      logWarn_ACU(`[SqlTableService] 构建 NameMapper 失败: ${e?.message}`);
      return false;
    }
  }

  private _syncToJson(): TableDataObject_ACU | null {
    try {
      const mate = (this._readCanonicalView_ACU()?.mate as Mate_ACU) || { type: 'acu', version: 1, updateConfigUiSentinel: 0, globalInjectionConfig: { readableEntryPlacement: { position: '', depth: 0, order: 0 }, wrapperPlacement: { position: '', depth: 0, order: 0 } } };
      const exportWarnings: string[] = [];
      const skippedSheetKeys: string[] = [];
      const exportedData = this.syncBridge.exportToTableData(mate, { warnings: exportWarnings, skippedSheetKeys });
      if (exportWarnings.length > 0) {
        logWarn_ACU(`[SqlTableService] syncToJson 部分表被跳过（${exportWarnings.length}）：${exportWarnings.join('；')}`);
      }
      if (skippedSheetKeys.length > 0) {
        const previousView = this._readCanonicalView_ACU();
        for (const sheetKey of skippedSheetKeys) {
          if (!sheetKey || (exportedData as Record<string, unknown>)[sheetKey]) continue;
          const previousSheet = previousView ? (previousView as Record<string, unknown>)[sheetKey] : undefined;
          if (!previousSheet) {
            logWarn_ACU(`[SqlTableService] syncToJson 跳过表 ${sheetKey} 且上份视图无该表，保持缺失。`);
            continue;
          }
          (exportedData as Record<string, unknown>)[sheetKey] = JSON.parse(JSON.stringify(previousSheet));
          logWarn_ACU(`[SqlTableService] syncToJson 跳过表 ${sheetKey}，已回填上份视图内容。`);
        }
      }
      this._publishCanonicalView_ACU(exportedData);
      return exportedData;
    } catch (e: any) {
      logError_ACU('[SqlTableService] syncToJson 失败:', e);
      return null;
    }
  }

  private _tableNamesToSheetKeys(tableNames: string[]): string[] {
    const view = this._readCanonicalView_ACU();
    if (!view) return [];
    const keys: string[] = [];
    const physicalNames = createPhysicalTableNameResolver_ACU(view);
    for (const key of Object.keys(view)) {
      if (!key.startsWith('sheet_')) continue;
      const runtimeTableName = physicalNames.get(key);
      if (tableNames.includes(runtimeTableName)) keys.push(key);
    }
    return keys;
  }

  private _ensureInitialized(): void {
    if (!this._initialized || !this.engine.isReady) {
      throw new Error('[SqlTableService] SQLite 引擎未初始化，请先调用 loadFromChat()');
    }
  }

  private _assertRuntimeSchemaCurrent(scope?: SqlTableApplyScope_ACU): void {
    const frozenDigest = scope?.runtimeSchema?.digest;
    if (!frozenDigest) return;
    if (!this._initialized || !this.engine.isReady) {
      throw new SqlRuntimeSchemaInvalidError_ACU('SQLite 运行时未就绪，无法验证冻结 schema 一致性，已阻止本轮写入。');
    }
    const activeSheetKeys = scope?.activeSheetKeys ? new Set(scope.activeSheetKeys) : undefined;
    let current: RuntimeSchemaFreeze_ACU | null;
    try {
      const physicalTableNames = resolvePhysicalTableNames_ACU(this._readCanonicalView_ACU() || {});
      current = freezeRuntimeSchemaFromSchemas_ACU(
        this.syncBridge.getRuntimeEffectiveSchemas_ACU(),
        activeSheetKeys,
        physicalTableNames,
      );
    } catch (error: any) {
      throw new SqlRuntimeSchemaInvalidError_ACU(`无法读取当前 SQLite runtime schema 用于一致性验证：${String(error?.message || error)}`);
    }
    if (!current || current.digest !== frozenDigest) {
      throw new SqlRuntimeSchemaStaleError_ACU(
        'SQLite runtime schema 在 AI 请求等待期间发生变化，与请求前冻结的 schema 不一致，已阻止本轮写入（零 mutation）。请重新发起本轮填表。',
      );
    }
  }

  private _ensureTablesFromTemplate(scope?: SqlTableApplyScope_ACU): void {
    const existingTables = new Set(this.engine.getTableNames());

    const templateData = scope?.templateData || this._resolveCurrentChatTemplate();
    if (!templateData) {
      if (existingTables.size > 0) return;
      throw new Error('[SqlTableService] 模板解析失败，无法建表。请检查模板格式。');
    }

    assertNoPhysicalTableNameCollision_ACU(templateData);

    const sheetKeys = Object.keys(templateData).filter(k => {
        if (!k.startsWith('sheet_')) return false;
        const sheet = (templateData as any)[k];
        return isSqlActiveTemplateSheet_ACU(sheet);
    });
    const missingSheets: Record<string, any> = {};
    const physicalNames = createPhysicalTableNameResolver_ACU(templateData);

    for (const key of sheetKeys) {
      const liveSheet = (this._readCanonicalView_ACU() as any)?.[key];
      const sheet = (templateData[key] as any) || liveSheet;
      if (!sheet) continue;
      const runtimeTableName = physicalNames.get(key);
      if (!existingTables.has(runtimeTableName)) {
        missingSheets[key] = sheet;
      }
    }

    if (Object.keys(missingSheets).length === 0) {
      if (!this._tryPublishNameMapper_ACU(this._readCanonicalView_ACU() || templateData)) {
        throw new Error('name_mapper_publish_rejected: 未能发布当前 schema 的中英文名映射，已阻止后续写入。');
      }
      return;
    }

    logDebug_ACU(`[SqlTableService] 发现 ${Object.keys(missingSheets).length} 张缺失表，按需建表: ${Object.keys(missingSheets).join(', ')}`);

    const partialData: TableDataObject_ACU = { mate: templateData.mate };
    const templateWithRows = scope?.templateDataWithRows || this._resolveCurrentChatTemplate(false);
    for (const [key, sheet] of Object.entries(missingSheets)) {
      const sheetCopy = JSON.parse(JSON.stringify(sheet));

      const templateRows = (templateWithRows as any)?.[key]?.content;
      const authoredRows = Array.isArray(templateRows) && templateRows.length > 1
        ? templateRows.slice(1)
        : [];
      const needsRows = !Array.isArray(sheetCopy.content) || sheetCopy.content.length <= 1;
      if (needsRows) {
        const seedRows = authoredRows.length > 0
          ? authoredRows
          : getEffectiveSeedRowsForSheet_ACU(key, { allowTemplateFallback: true });
        if (Array.isArray(seedRows) && seedRows.length > 0) {
          sheetCopy.content = [sheetCopy.content[0] || [], ...seedRows];
          sheetCopy.content = ensureStableRowIdsForSheetContent_ACU(sheetCopy.content);
          logDebug_ACU(`[SqlTableService] 表 ${key} (${sheetCopy.name}) 注入 ${seedRows.length} 行 seedRows 作为初版快照`);
        }
      } else {
        sheetCopy.content = ensureStableRowIdsForSheetContent_ACU(sheetCopy.content);
      }

      (partialData as any)[key] = sheetCopy;
    }
    this.syncBridge.loadFromTableData(partialData, { strict: true, allowRuntimeDdlFallback: true });

    const currentView = this._readCanonicalView_ACU();
    if (currentView) {
      for (const [key, sheet] of Object.entries(missingSheets)) {
        (currentView as any)[key] = sheet;
      }
      if (this.isolatedRuntime_ACU) this.isolatedJsonView_ACU = currentView;
    } else {
      this._publishCanonicalView_ACU(templateData);
    }
    if (!this._tryPublishNameMapper_ACU(this._readCanonicalView_ACU() || templateData)) {
      throw new Error('name_mapper_publish_rejected: 建表后未能发布中英文名映射，已阻止后续写入。');
    }

    logDebug_ACU(`[SqlTableService] 按需建表完成，当前共 ${this.engine.getTableNames().length} 张表`);
  }

  private _resolveCurrentChatTemplate(stripSeedRows = true): TableDataObject_ACU | null {
    try {
      const scopeState = getCurrentChatTemplateScopeState_ACU();

      if (scopeState) {
        let templateStr: string | null = null;

        if (scopeState.mode === 'chat_override' && scopeState.templateStr) {
          templateStr = scopeState.templateStr;
        } else if (scopeState.mode === 'preset_link' && scopeState.presetName) {
          const preset = getTemplatePreset_ACU(scopeState.presetName);
          if (preset?.templateStr) {
            templateStr = preset.templateStr;
          }
        }

        if (templateStr) {
          const parsed = safeJsonParse_ACU(templateStr, null);
          if (parsed && typeof parsed === 'object') {
                  const cloned = JSON.parse(JSON.stringify(parsed));
                  const resolved = stripSeedRows ? stripSeedRowsFromTemplate_ACU(cloned) : cloned;
                  logDebug_ACU(`[SqlTableService] 使用当前聊天模板预设 (mode=${scopeState.mode})`);
                  return resolved as TableDataObject_ACU;
          }
        }
      }
    } catch (e: any) {
      logWarn_ACU(`[SqlTableService] 获取当前聊天模板快照失败，fallback 到全局模板: ${e?.message}`);
    }

    logDebug_ACU('[SqlTableService] 使用全局模板 (inherit_global)');
    return parseTableTemplateJson_ACU({ stripSeedRows }) as TableDataObject_ACU | null;
  }
}


function enforceTableLocksAfterSqlApply_ACU(
  engine: SqliteEngine,
  syncBridge: SyncBridge,
  beforeData: TableDataObject_ACU,
  interimData: TableDataObject_ACU,
  modifiedKeys: readonly string[],
  options: { runStatementsIndividually?: boolean; detectOnly?: boolean } = {},
): { workingData: TableDataObject_ACU; statements: string[]; reverted: LockRevertItem_ACU[] } {
  const allStatements: string[] = [];
  const allReverted: LockRevertItem_ACU[] = [];
  let physicalNames: ReadonlyMap<string, string> | null = null;
  const candidateSheetKeys = [...new Set([
    ...modifiedKeys,
    ...Object.keys(beforeData || {}).filter(key => key.startsWith('sheet_')),
  ])];

  for (const sheetKey of candidateSheetKeys) {
    const beforeSheet = (beforeData as any)?.[sheetKey];
    const beforeContent = beforeSheet?.content;
    if (!Array.isArray(beforeContent) || !Array.isArray(beforeContent[0])) continue;
    const identities = getTableLockIdentitiesForSheet_ACU(sheetKey, beforeContent);
    if (!identities.hasAny) continue;

    if (!physicalNames) physicalNames = resolvePhysicalTableNames_ACU(beforeData);
    const physicalTableName = physicalNames.get(sheetKey);
    if (!physicalTableName) {
      logWarn_ACU(`[SqlTableService] 锁定回滚跳过表 ${sheetKey}：无法解析物理表名。`);
      continue;
    }
    const resolvedDdl = resolveEffectiveDDL(beforeSheet, beforeSheet.uid || sheetKey, physicalTableName);
    const { chineseToSql } = buildColumnNameMap(resolvedDdl.effectiveDDL);
    const physicalColTypes = new Map<string, string | null>(
      parseDDLColumnInfos_ACU(resolvedDdl.effectiveDDL).map(info => [info.sqlName, info.declaredType]),
    );
    const afterContent = (interimData as any)?.[sheetKey]?.content;
    const plan = buildLockRevertPlanForSheet_ACU({
      sheetKey,
      displayTableName: String(beforeSheet.name || sheetKey),
      physicalTableName,
      beforeContent,
      afterContent: Array.isArray(afterContent) ? afterContent : null,
      identities,
      displayToPhysicalCol: chineseToSql,
      physicalColTypes,
    });
    allStatements.push(...plan.statements);
    allReverted.push(...plan.reverted);
  }

  if (allStatements.length === 0) {
    return { workingData: interimData, statements: [], reverted: [] };
  }
  if (options.detectOnly) {
    return { workingData: interimData, statements: allStatements, reverted: allReverted };
  }
  if (options.runStatementsIndividually) {
    allStatements.forEach(statement => { engine.run(statement); });
  } else {
    engine.runBatch(allStatements);
  }
  const workingData = syncBridge.exportToTableData(resolveSnapshotMate_ACU(beforeData), { strict: true });
  logWarn_ACU(`[SqlTableService] ${formatLockRevertSummary_ACU(allReverted)}`);
  return { workingData, statements: allStatements, reverted: allReverted };
}

export async function applyParameterizedSqlMutationToTableDataSnapshot_ACU(
  sql: string,
  params: (string | number | null)[] | undefined,
  tableData: TableDataObject_ACU,
  operationOptions: SnapshotSqlOperationOptions_ACU = {},
): Promise<SnapshotSqlApplyResult_ACU> {
  const engine = new SqliteEngine();
  const syncBridge = new SyncBridge(engine);
  try {
    const normalizedSql = normalizeStatementValues(normalizeSqlStructure(sql));
    const snapshotCopy = JSON.parse(JSON.stringify(tableData || {})) as TableDataObject_ACU;
    const runtimeSql = rebindSqlMutationIdentifiers_ACU([normalizedSql], snapshotCopy)[0];
    await engine.init();
    syncBridge.loadFromTableData(snapshotCopy, { strict: true, allowRuntimeDdlFallback: true });
    const result = engine.run(runtimeSql, params);
    const workingData = syncBridge.exportToTableData(resolveSnapshotMate_ACU(snapshotCopy), { strict: true });
    const modifiedTableNames = extractTableNamesFromStatements([runtimeSql]);
    const modifiedKeys = mapSqlTableNamesToSheetKeys_ACU(workingData, modifiedTableNames);
    const normalizedParams = Array.isArray(params) && params.length > 0 ? params.map(value => value ?? null) : undefined;
    const operationBuild = buildSqlSheetBatchOperations_ACU([runtimeSql], workingData, {
      params: normalizedParams ? [normalizedParams] : undefined,
      fallbackTargetSheetKeys: operationOptions.targetSheetKeys,
      allowSingleTargetFallback: operationOptions.allowSingleTargetFallback === true,
      keepLegacyForUnclassified: true,
      reason: 'system',
    });

    logDebug_ACU(`[SqlTableService] 参数化快照 SQL 执行成功: changes=${result.changes}, modifiedKeys=${modifiedKeys.join(',')}`);
    return {
      success: true,
      modifiedKeys,
      appliedEdits: 1,
      changes: result.changes,
      workingData,
      operations: operationBuild.operations,
    };
  } catch (e: any) {
    const errMsg = e?.message || String(e);
    logError_ACU(`[SqlTableService] 参数化快照 SQL 执行失败: ${errMsg}`);
    return { success: false, modifiedKeys: [], appliedEdits: 0, changes: 0, error: errMsg };
  } finally {
    engine.dispose();
  }
}

export async function applySqlEditsToTableDataSnapshot_ACU(
  sqlStatements: string,
  tableData: TableDataObject_ACU,
  _updateMode?: string,
  operationOptions: SnapshotSqlOperationOptions_ACU = {},
): Promise<SnapshotSqlApplyResult_ACU> {
  const engine = new SqliteEngine();
  const syncBridge = new SyncBridge(engine);
  try {
    const cleaned = stripHtmlCommentMarkersOutsideSqlLiterals_ACU(sqlStatements).trim();
    if (!cleaned) {
      return { success: true, modifiedKeys: [], appliedEdits: 0, workingData: JSON.parse(JSON.stringify(tableData || {})) };
    }

    const rawStatements = splitSqlStatements(cleaned);
    if (rawStatements.length === 0) {
      return { success: true, modifiedKeys: [], appliedEdits: 0, workingData: JSON.parse(JSON.stringify(tableData || {})) };
    }

    const snapshotCopy = JSON.parse(JSON.stringify(tableData || {})) as TableDataObject_ACU;
    const requireKnownTables = operationOptions.requireSheetScopedOperations === true;
    const reboundStatements = rebindSqlMutationIdentifiers_ACU(
      rawStatements.map(stmt => normalizeStatementValues(normalizeSqlStructure(stmt))),
      snapshotCopy,
      undefined,
      { requireKnownTables, requireKnownInsertColumns: true },
    );
    await engine.init();
    syncBridge.loadFromTableData(snapshotCopy, { strict: true, allowRuntimeDdlFallback: true });
    const statements = materializeSystemRowIdsForSqlInserts_ACU(reboundStatements, snapshotCopy, undefined, {
      selectQueryRunner: (sql: string) => engine.query(sql),
    }).filter(Boolean);
    engine.runBatch(statements);

    const interimData = syncBridge.exportToTableData(resolveSnapshotMate_ACU(snapshotCopy), { strict: true });
    const modifiedTableNames = extractTableNamesFromStatements(statements);
    const modifiedKeys = mapSqlTableNamesToSheetKeys_ACU(interimData, modifiedTableNames);
    const lockEnforcement = enforceTableLocksAfterSqlApply_ACU(
      engine,
      syncBridge,
      JSON.parse(JSON.stringify(tableData || {})) as TableDataObject_ACU,
      interimData,
      modifiedKeys,
    );
    const workingData = lockEnforcement.workingData;
    const persistedStatements = lockEnforcement.statements.length > 0
      ? [...statements, ...lockEnforcement.statements]
      : statements;
    const operationBuild = buildSqlSheetBatchOperations_ACU(persistedStatements, workingData, {
      fallbackTargetSheetKeys: operationOptions.targetSheetKeys,
      allowSingleTargetFallback: operationOptions.allowSingleTargetFallback === true,
      keepLegacyForUnclassified: true,
      reason: 'system',
    });


    logDebug_ACU(`[SqlTableService] 快照 SQL 执行成功: ${statements.length} 条语句, modifiedKeys=${modifiedKeys.join(',')}${lockEnforcement.reverted.length > 0 ? `, 锁定回滚 ${lockEnforcement.reverted.length} 处` : ''}`);
    return {
      success: true,
      modifiedKeys,
      appliedEdits: statements.length,
      workingData,
      operations: operationBuild.operations,
      ...(lockEnforcement.reverted.length > 0 ? { revertedByLocks: lockEnforcement.reverted } : {}),
    };
  } catch (e: any) {
    const errMsg = e?.message || String(e);
    logError_ACU(`[SqlTableService] 快照 SQL 执行失败: ${errMsg}`);
    return { success: false, modifiedKeys: [], appliedEdits: 0, error: errMsg };
  } finally {
    engine.dispose();
  }
}


export function splitSqlStatements(sql: string): string[] {
  return splitSqlStatements_ACU(sql);
}


export function extractTableNamesFromStatements(statements: string[]): string[] {
  const tableNames = new Set<string>();

  for (const stmt of statements) {
    if (typeof stmt !== 'string' || !stmt.trim()) continue;
    try {
      const tokens = tokenizeSqlMutationIdentifiers_ACU(stmt);
      const first = tokens[0];
      if (isSqlMutationKeyword_ACU(first, 'ALTER') && isSqlMutationKeyword_ACU(tokens[1], 'TABLE')) {
        const target = getQualifiedSqlIdentifierTail_ACU(stmt, tokens, 2);
        if (target) tableNames.add(target.value);
        continue;
      }

      const target = getSqlMutationTargetToken_ACU(stmt, tokens);
      tableNames.add(target.value);
    } catch {
    }
  }

  return Array.from(tableNames);
}
