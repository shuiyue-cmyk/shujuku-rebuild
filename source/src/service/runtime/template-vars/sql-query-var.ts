
import { getStorageProvider, getStorageRuntimeHealth_ACU, isStorageRuntimeReadyForSyncRead_ACU } from '../../table/table-storage-strategy';
import { currentJsonTableData_ACU } from '../state-manager';
import { getGlobalNameMapperStatus_ACU, getNameMapper } from './name-mapper';
import { isSqliteMode } from '../../table/storage-mode';
import { logDebug_ACU, logWarn_ACU, logError_ACU } from '../../../shared/utils';
import { resolveReadQuerySql_ACU } from '../../../shared/sql-read-resolver';
import { resolveCurrentRuntimeReadSql_ACU } from '../read-query-resolver';
import { validateReadOnlySql_ACU } from './read-only-sql-validation';
import { evaluateDbExpression_ACU } from './db-expression-interpreter';


function isTemplateSqlReadOnly_ACU(sql: string): boolean {
  const result = validateReadOnlySql_ACU(sql);
  if (!result.valid) {
    logWarn_ACU(`[模板变量] 拒绝执行非只读 SQL: ${String(sql).slice(0, 120)} (${result.reason})`);
  }
  return result.valid;
}

function isMultiStatementSql_ACU(sql: string): boolean {
  const result = validateReadOnlySql_ACU(sql);
  return !result.valid && result.reason === 'multiple_statements';
}

const DB_EXPR_BLACKLIST_RE_ACU =
  /constructor|__proto__|prototype|\beval\b|\bfetch\b|\bFunction\b|\brequire\b|\bimport\b|\bnew\s+\w|=>|;|globalThis|window\.|document\.|\bprocess\b|alert|confirm|prompt|\.open\(/gi;
const DB_EXPR_CHAIN_RE_ACU = /^db(\.[A-Za-z\u4e00-\u9fa5_$][\w\u4e00-\u9fa5$]*(?:\([^()]*\)|\[[^\[\]]*\])?)+$/;
const DB_EXPR_WITH_COMPARE_RE_ACU =
  /^db(\.[A-Za-z\u4e00-\u9fa5_$][\w\u4e00-\u9fa5$]*(?:\([^()]*\)|\[[^\[\]]*\])?)*\s*(?:===|==|!==|!=|>=|<=|>|<|&&|\|\||!)\s*[^()\[\]]+$/;

function isSafeDbExpression_ACU(expr: string): boolean {
  if (!expr || typeof expr !== 'string') return false;
  const trimmed = expr.trim();
  if (!trimmed.startsWith('db.')) return false;
  const sanitized = trimmed.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, '""');
  DB_EXPR_BLACKLIST_RE_ACU.lastIndex = 0;
  if (DB_EXPR_BLACKLIST_RE_ACU.test(sanitized)) return false;
  return DB_EXPR_CHAIN_RE_ACU.test(sanitized) || DB_EXPR_WITH_COMPARE_RE_ACU.test(sanitized);
}


let _dbSqlVars: Record<string, string | number> = {};
let lastBlockedQueryKey_ACU = '';

function resolveTemplateReadSql_ACU(sql: string): string {
  const mapper = getNameMapper();
  return resolveReadQuerySql_ACU(sql, currentJsonTableData_ACU as any, mapper.translateSql.bind(mapper)).sql;
}

function isTemplateQueryRuntimeReady_ACU(source: string): boolean {
  if (!isStorageRuntimeReadyForSyncRead_ACU()) {
    const health = getStorageRuntimeHealth_ACU();
    const key = `${health.loadToken}:${health.status}:${source}`;
    if (lastBlockedQueryKey_ACU !== key) {
      lastBlockedQueryKey_ACU = key;
      logWarn_ACU(`[SQL][readiness] 运行时未就绪，已跳过${source}查询: status=${health.status}, expected=${health.expectedMode}, active=${health.activeMode || 'none'}, code=${health.failureCode || 'none'}`);
    }
    return false;
  }
  const mapperStatus = getGlobalNameMapperStatus_ACU();
  if (!mapperStatus.ready) {
    const health = getStorageRuntimeHealth_ACU();
    const key = `${health.loadToken}:mapper:${mapperStatus.binding}:${source}`;
    if (lastBlockedQueryKey_ACU !== key) {
      lastBlockedQueryKey_ACU = key;
      if (mapperStatus.binding === 'empty_schema') {
        logDebug_ACU(`[SQL][readiness] 运行时尚无表结构，已跳过${source}查询。`);
      } else {
        logWarn_ACU(`[SQL][readiness] NameMapper 未就绪，已跳过${source}查询。`);
      }
    }
    return false;
  }
  return true;
}

export function getDbSqlVariable(name: string): string | number | null {
  if (_dbSqlVars.hasOwnProperty(name)) return _dbSqlVars[name];
  return null;
}

export function clearDbSqlVariables(): void {
  _dbSqlVars = {};
}

export function getDbSqlVariableSnapshot(): Record<string, string | number> {
  return { ..._dbSqlVars };
}


interface WhereClause {
  column: string;
  operator: string;
  value: any;
}

export interface TableQueryBuilderOptions_ACU {
  throwOnQueryError?: boolean;
  suppressQueryErrorLog?: boolean;
}

export class TableQueryBuilder {
  private tableName: string;
  private conditions: WhereClause[] = [];
  private _orGroups: WhereClause[][] = [];
  private _orderBy: string | null = null;
  private _limit: number | null = null;
  private _groupBy: string | null = null;
  private _having: string | null = null;
  private _distinct: boolean = false;
  private _offset: number | null = null;
  private readonly options: TableQueryBuilderOptions_ACU;

  constructor(tableName: string, options: TableQueryBuilderOptions_ACU = {}) {
    const mapper = getNameMapper();
    this.tableName = mapper.resolveTableName(tableName);
    this.options = options;
  }

  where(column: string, valueOrOperator: any, value?: any): TableQueryBuilder {
    const mapper = getNameMapper();
    const resolvedColumn = mapper.resolveColumnName(this.tableName, column);

    if (value !== undefined) {
      const operator = String(valueOrOperator);
      if (!/^(=|!=|<>|<|<=|>|>=|LIKE|NOT LIKE|IN|NOT IN|IS|IS NOT)$/i.test(operator.trim())) {
        throw new Error(`[ORM] where 运算符不合法: ${operator}`);
      }
      this.conditions.push({ column: resolvedColumn, operator, value });
    } else {
      this.conditions.push({ column: resolvedColumn, operator: '=', value: valueOrOperator });
    }
    return this;
  }

  orWhere(column: string, valueOrOperator: any, value?: any): TableQueryBuilder {
    if (this.conditions.length > 0) {
      this._orGroups.push([...this.conditions]);
      this.conditions = [];
    }
    return this.where(column, valueOrOperator, value);
  }

  whereIn(column: string, values: any[]): TableQueryBuilder {
    const mapper = getNameMapper();
    const resolvedColumn = mapper.resolveColumnName(this.tableName, column);
    if (!values || values.length === 0) {
      this.conditions.push({ column: '1', operator: '=', value: 0 });
    } else {
      const escaped = values.map(v => escapeParam(v)).join(', ');
      this.conditions.push({ column: resolvedColumn, operator: '__IN__', value: escaped });
    }
    return this;
  }

  whereBetween(column: string, min: any, max: any): TableQueryBuilder {
    const mapper = getNameMapper();
    const resolvedColumn = mapper.resolveColumnName(this.tableName, column);
    const actualMin = (typeof min === 'number' && typeof max === 'number' && min > max) ? max : min;
    const actualMax = (typeof min === 'number' && typeof max === 'number' && min > max) ? min : max;
    this.conditions.push({ column: resolvedColumn, operator: '__BETWEEN__', value: { min: actualMin, max: actualMax } });
    return this;
  }

  groupBy(column: string): TableQueryBuilder {
    const mapper = getNameMapper();
    const resolvedColumn = mapper.resolveColumnName(this.tableName, column);
    this._groupBy = resolvedColumn;
    return this;
  }

  distinct(): TableQueryBuilder {
    this._distinct = true;
    return this;
  }

  whereNotIn(column: string, values: any[]): TableQueryBuilder {
    const mapper = getNameMapper();
    const resolvedColumn = mapper.resolveColumnName(this.tableName, column);
    if (!values || values.length === 0) {
      return this;
    }
    const escaped = values.map(v => escapeParam(v)).join(', ');
    this.conditions.push({ column: resolvedColumn, operator: '__NOT_IN__', value: escaped });
    return this;
  }

  whereNull(column: string): TableQueryBuilder {
    const mapper = getNameMapper();
    const resolvedColumn = mapper.resolveColumnName(this.tableName, column);
    this.conditions.push({ column: resolvedColumn, operator: '=', value: null });
    return this;
  }

  whereNotNull(column: string): TableQueryBuilder {
    const mapper = getNameMapper();
    const resolvedColumn = mapper.resolveColumnName(this.tableName, column);
    this.conditions.push({ column: resolvedColumn, operator: '!=', value: null });
    return this;
  }

  whereLike(column: string, pattern: string): TableQueryBuilder {
    const mapper = getNameMapper();
    const resolvedColumn = mapper.resolveColumnName(this.tableName, column);
    this.conditions.push({ column: resolvedColumn, operator: '__LIKE__', value: pattern });
    return this;
  }

  having(expression: string): TableQueryBuilder {
    const rawExpr = String(expression || '');
    if (rawExpr.includes(';')) {
      throw new Error('[ORM] having 表达式不允许包含分号');
    }
    this._having = rawExpr;
    return this;
  }

  offset(n: number): TableQueryBuilder {
    this._offset = (typeof n === 'number' && n >= 0) ? n : 0;
    return this;
  }

  orderBy(column: string, direction: 'ASC' | 'DESC' = 'ASC'): TableQueryBuilder {
    const mapper = getNameMapper();
    const resolvedColumn = mapper.resolveColumnName(this.tableName, column);
    this._orderBy = `${resolvedColumn} ${direction}`;
    return this;
  }

  limit(n: number): TableQueryBuilder {
    this._limit = n;
    return this;
  }

  get(column: string): string | number | null {
    const mapper = getNameMapper();
    const resolvedColumn = mapper.resolveColumnName(this.tableName, column);
    const sql = this._buildSelect(resolvedColumn);
    const result = this._executeQuery(sql + ' LIMIT 1');
    if (result.values.length === 0) return null;
    return result.values[0][0] as string | number | null;
  }

  first(): Record<string, any> | null {
    const sql = this._buildSelect('*') + ' LIMIT 1';
    const result = this._executeQuery(sql);
    if (result.values.length === 0) return null;
    const row: Record<string, any> = {};
    for (let i = 0; i < result.columns.length; i++) {
      row[result.columns[i]] = result.values[0][i];
    }
    return row;
  }

  list(column: string): (string | number)[] {
    const mapper = getNameMapper();
    const resolvedColumn = mapper.resolveColumnName(this.tableName, column);
    const sql = this._buildSelect(resolvedColumn);
    const result = this._executeQuery(sql);
    return result.values.map(row => row[0] as string | number);
  }

  all(): Record<string, any>[] {
    const sql = this._buildSelect('*');
    const result = this._executeQuery(sql);
    return result.values.map(row => {
      const obj: Record<string, any> = {};
      for (let i = 0; i < result.columns.length; i++) {
        obj[result.columns[i]] = row[i];
      }
      return obj;
    });
  }

  count(): number {
    const sql = this._buildSelect('COUNT(*)');
    const result = this._executeQuery(sql);
    if (result.values.length === 0) return 0;
    return Number(result.values[0][0]) || 0;
  }

  sum(column: string): number {
    const mapper = getNameMapper();
    const resolvedColumn = mapper.resolveColumnName(this.tableName, column);
    const sql = this._buildSelect(`SUM(${resolvedColumn})`);
    const result = this._executeQuery(sql);
    if (result.values.length === 0) return 0;
    return Number(result.values[0][0]) || 0;
  }

  avg(column: string): number {
    const mapper = getNameMapper();
    const resolvedColumn = mapper.resolveColumnName(this.tableName, column);
    const sql = this._buildSelect(`AVG(${resolvedColumn})`);
    const result = this._executeQuery(sql);
    if (result.values.length === 0) return 0;
    return Number(result.values[0][0]) || 0;
  }

  max(column: string): number {
    const mapper = getNameMapper();
    const resolvedColumn = mapper.resolveColumnName(this.tableName, column);
    const sql = this._buildSelect(`MAX(${resolvedColumn})`);
    const result = this._executeQuery(sql);
    if (result.values.length === 0) return 0;
    return Number(result.values[0][0]) || 0;
  }

  min(column: string): number {
    const mapper = getNameMapper();
    const resolvedColumn = mapper.resolveColumnName(this.tableName, column);
    const sql = this._buildSelect(`MIN(${resolvedColumn})`);
    const result = this._executeQuery(sql);
    if (result.values.length === 0) return 0;
    return Number(result.values[0][0]) || 0;
  }

  value(expression: string): string | number | null {
    const translatedExpr = resolveTemplateReadSql_ACU(expression);
    const sql = this._buildSelect(translatedExpr);
    const result = this._executeQuery(sql);
    if (result.values.length === 0) return null;
    const raw = result.values[0][0];
    if (raw === null || raw === undefined) return null;
    if (typeof raw === 'number') return raw;
    return String(raw);
  }

  exists(): boolean {
    const sql = `SELECT EXISTS(${this._buildSelect('1')}) AS e`;
    const result = this._executeQuery(sql);
    if (result.values.length === 0) return false;
    return result.values[0][0] === 1;
  }

  toSQL(): string {
    return this._buildSelect('*');
  }


  private _buildSelect(selectExpr: string): string {
    const selectKeyword = this._distinct ? 'SELECT DISTINCT' : 'SELECT';
    let sql = `${selectKeyword} ${selectExpr} FROM ${this.tableName}`;

    const buildAndGroup = (clauses: WhereClause[]): string => {
      return clauses.map(c => {
        if (c.operator === '__IN__') {
          return `${c.column} IN (${c.value})`;
        }
        if (c.operator === '__NOT_IN__') {
          return `${c.column} NOT IN (${c.value})`;
        }
        if (c.operator === '__LIKE__') {
          return `${c.column} LIKE ${escapeParam(c.value)}`;
        }
        if (c.operator === '__BETWEEN__') {
          return `${c.column} BETWEEN ${escapeParam(c.value.min)} AND ${escapeParam(c.value.max)}`;
        }
        if (c.value === null) {
          return c.operator === '=' ? `${c.column} IS NULL` : `${c.column} IS NOT NULL`;
        }
        return `${c.column} ${c.operator} ${escapeParam(c.value)}`;
      }).join(' AND ');
    };

    const allGroups: WhereClause[][] = [];
    if (this._orGroups.length > 0) {
      allGroups.push(...this._orGroups);
    }
    if (this.conditions.length > 0) {
      allGroups.push(this.conditions);
    }

    if (allGroups.length > 0) {
      if (allGroups.length === 1) {
        sql += ` WHERE ${buildAndGroup(allGroups[0])}`;
      } else {
        const orParts = allGroups.map(g => `(${buildAndGroup(g)})`);
        sql += ` WHERE ${orParts.join(' OR ')}`;
      }
    }

    if (this._groupBy) {
      sql += ` GROUP BY ${this._groupBy}`;
    }

    if (this._having) {
      sql += ` HAVING ${this._having}`;
    }

    if (this._orderBy) {
      sql += ` ORDER BY ${this._orderBy}`;
    }

    if (this._limit !== null) {
      sql += ` LIMIT ${this._limit}`;
    } else if (this._offset !== null) {
      sql += ` LIMIT -1`;
    }

    if (this._offset !== null) {
      sql += ` OFFSET ${this._offset}`;
    }

    return sql;
  }

  private _rejectIfMultiStatement(sql: string, phase: string): boolean {
    if (!isMultiStatementSql_ACU(sql)) return false;
    if (this.options.throwOnQueryError === true) throw new Error('orm_query_multiple_statements');
    logWarn_ACU(`[ORM] 拒绝执行多语句查询（${phase}）: ${String(sql).slice(0, 120)}`);
    return true;
  }

  private _executeQuery(sql: string): { columns: string[]; values: any[][] } {
    if (!isTemplateQueryRuntimeReady_ACU('ORM')) {
      if (this.options.throwOnQueryError === true) throw new Error('orm_runtime_not_ready');
      return { columns: [], values: [] };
    }
    if (this._rejectIfMultiStatement(sql, '翻译前')) return { columns: [], values: [] };
    try {
      const provider = getStorageProvider();
      const executableSql = resolveCurrentRuntimeReadSql_ACU(sql).sql;
      if (this._rejectIfMultiStatement(executableSql, '翻译后')) return { columns: [], values: [] };
      const result = provider.executeQuery(executableSql, undefined, {
        suppressErrorLog: this.options.suppressQueryErrorLog === true,
      });
      return { columns: result.columns, values: result.values };
    } catch (e: any) {
      if (this.options.throwOnQueryError === true) throw new Error('orm_query_execution_failed');
      logWarn_ACU('[ORM] 查询执行失败: orm_query_execution_failed');
      return { columns: [], values: [] };
    }
  }
}


const DB_STATIC_METHODS_ACU = new Set(['expr', 'rand', 'calc', 'max', 'min']);
const TABLE_QUERY_BUILDER_METHODS_ACU = new Set([
  'where', 'orWhere', 'whereIn', 'whereBetween', 'groupBy', 'distinct', 'whereNotIn', 'whereNull', 'whereNotNull',
  'whereLike', 'having', 'offset', 'orderBy', 'limit', 'get', 'first', 'list', 'all', 'count', 'sum', 'avg', 'max',
  'min', 'value', 'exists', 'toSQL',
]);

function evaluateDbExpressionText_ACU(fullExpr: string): unknown {
  const root = createDbProxy();
  return evaluateDbExpression_ACU(fullExpr, {
    root,
    isCallable: (target, name) => (target === root && DB_STATIC_METHODS_ACU.has(name))
      || (target instanceof TableQueryBuilder && TABLE_QUERY_BUILDER_METHODS_ACU.has(name)),
  });
}

function createDbProxy(): Record<string, any> {
  return new Proxy({} as Record<string, any>, {
    get(_target, propName: string) {
      if (propName === 'expr') return execExpr;
      if (propName === 'rand') return execRand;
      if (propName === 'calc') return execCalc;
      if (propName === 'max') return execMax;
      if (propName === 'min') return execMin;
      return new TableQueryBuilder(propName);
    }
  });
}

const templateExprFailureCounts_ACU = new Map<string, number>();
function warnTemplateExprFailure_ACU(site: string, detail: string, error: unknown): void {
  const count = (templateExprFailureCounts_ACU.get(site) || 0) + 1;
  templateExprFailureCounts_ACU.set(site, count);
  logWarn_ACU(`[${site}] 执行失败（累计 ${count} 次）: ${detail}`, error);
}

function execExpr(expression: string): string | number | null {
  try {
    if (!expression || typeof expression !== 'string' || !expression.trim()) {
      logWarn_ACU('[db.expr] 空表达式');
      return null;
    }
    if (isMultiStatementSql_ACU(`SELECT ${expression.trim()}`)) {
      logWarn_ACU(`[db.expr] 拒绝执行多语句表达式: ${expression.trim().slice(0, 120)}`);
      return null;
    }
    if (!isTemplateQueryRuntimeReady_ACU('db.expr')) return null;
    const translatedExpr = resolveTemplateReadSql_ACU(expression.trim());
    if (isMultiStatementSql_ACU(`SELECT ${translatedExpr}`)) {
      logWarn_ACU(`[db.expr] 拒绝执行多语句表达式（翻译后）: ${String(translatedExpr).slice(0, 120)}`);
      return null;
    }
    const sql = `SELECT ${translatedExpr}`;
    const provider = getStorageProvider();
    const result = provider.executeQuery(sql);
    if (result.values.length === 0) return null;
    const val = result.values[0][0];
    if (val === null || val === undefined) return null;
    if (typeof val === 'number') return val;
    return String(val);
  } catch (e: any) {
    warnTemplateExprFailure_ACU('db.expr', `${expression} → ${e?.message}`, e);
    return null;
  }
}

function execRand(min: number, max: number): number {
  try {
    let lo = typeof min === 'number' ? min : parseInt(String(min), 10);
    let hi = typeof max === 'number' ? max : parseInt(String(max), 10);
    if (isNaN(lo) || isNaN(hi)) {
      logWarn_ACU(`[db.rand] 参数无效: min=${min}, max=${max}`);
      return 0;
    }
    if (lo > hi) { const tmp = lo; lo = hi; hi = tmp; }
    if (!isTemplateQueryRuntimeReady_ACU('db.rand')) return 0;
    const range = hi - lo + 1;
    const provider = getStorageProvider();
    const result = provider.executeQuery(`SELECT ABS(RANDOM()) % ${range} + ${lo}`);
    if (result.values.length === 0) return lo;
    return Number(result.values[0][0]) || lo;
  } catch (e: any) {
    warnTemplateExprFailure_ACU('db.rand', `${min}-${max} → ${e?.message}`, e);
    return 0;
  }
}

function execCalc(expression: string): number | null {
  try {
    if (!expression || typeof expression !== 'string' || !expression.trim()) {
      logWarn_ACU('[db.calc] 空表达式');
      return null;
    }
    let processed = expression.trim().replace(/\$v:([a-zA-Z_][a-zA-Z0-9_]*)/gi, (_m: string, refName: string) => {
      if (_dbSqlVars.hasOwnProperty(refName)) {
        return String(_dbSqlVars[refName]);
      }
      logWarn_ACU(`[db.calc] 引用的变量不存在: ${refName}`);
      return 'NULL';
    });
    if (processed.includes('NULL')) {
      logWarn_ACU(`[db.calc] 表达式包含未定义变量: ${expression}`);
      return null;
    }
    if (isMultiStatementSql_ACU(`SELECT ${processed}`)) {
      logWarn_ACU(`[db.calc] 拒绝执行多语句表达式: ${String(processed).slice(0, 120)}`);
      return null;
    }
    if (!isTemplateQueryRuntimeReady_ACU('db.calc')) return null;
    const provider = getStorageProvider();
    const result = provider.executeQuery(`SELECT ${processed}`);
    if (result.values.length === 0) return null;
    const val = Number(result.values[0][0]);
    if (isNaN(val) || !isFinite(val)) {
      logWarn_ACU(`[db.calc] 计算结果无效: ${expression} → ${result.values[0][0]}`);
      return null;
    }
    return val;
  } catch (e: any) {
    warnTemplateExprFailure_ACU('db.calc', `${expression} → ${e?.message}`, e);
    return null;
  }
}

function execMax(...values: any[]): number | null {
  try {
    const flat = values.flat(Infinity);
    if (flat.length === 0) {
      logWarn_ACU('[db.max] 参数为空');
      return null;
    }
    const nums = flat.map(v => {
      if (typeof v === 'number') return v;
      const n = Number(v);
      return isNaN(n) ? null : n;
    }).filter((v): v is number => v !== null);
    if (nums.length === 0) {
      logWarn_ACU(`[db.max] 无有效数值参数: ${JSON.stringify(values)}`);
      return null;
    }
    return Math.max(...nums);
  } catch (e: any) {
    warnTemplateExprFailure_ACU('db.max', `${e?.message}`, e);
    return null;
  }
}

function execMin(...values: any[]): number | null {
  try {
    const flat = values.flat(Infinity);
    if (flat.length === 0) {
      logWarn_ACU('[db.min] 参数为空');
      return null;
    }
    const nums = flat.map(v => {
      if (typeof v === 'number') return v;
      const n = Number(v);
      return isNaN(n) ? null : n;
    }).filter((v): v is number => v !== null);
    if (nums.length === 0) {
      logWarn_ACU(`[db.min] 无有效数值参数: ${JSON.stringify(values)}`);
      return null;
    }
    return Math.min(...nums);
  } catch (e: any) {
    warnTemplateExprFailure_ACU('db.min', `${e?.message}`, e);
    return null;
  }
}

export function evaluateOrmExpression(expr: string): string {
  try {
    const trimmed = expr.trim();
    if (!trimmed) return '';
    if (!isTemplateQueryRuntimeReady_ACU('ORM')) return '';

    const fullExpr = trimmed.startsWith('db.') ? trimmed : 'db.' + trimmed;

    if (!isSafeDbExpression_ACU(fullExpr)) {
      logWarn_ACU(`[ORM] 拒绝执行非白名单表达式: ${fullExpr.slice(0, 120)}`);
      return '';
    }

    const result = evaluateDbExpressionText_ACU(fullExpr);
    return formatResult(result);
  } catch (e: any) {
    warnTemplateExprFailure_ACU('ORM', `${expr} → ${e?.message}`, e);
    return '';
  }
}

export interface RawSqlEvaluationOptions_ACU {
  throwOnError?: boolean;
  suppressQueryErrorLog?: boolean;
}

export function evaluateRawSqlExpression(expr: string, options: RawSqlEvaluationOptions_ACU = {}): string {
  try {
    let trimmed = expr.trim();

    if (trimmed.startsWith('sql ')) {
      trimmed = trimmed.substring(4).trim();
    }

    if ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
        (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
      trimmed = trimmed.substring(1, trimmed.length - 1);
    }

    if (!trimmed) {
      logWarn_ACU('[SQL] 空的 SQL 表达式');
      return '';
    }
    if (!isTemplateQueryRuntimeReady_ACU('SQL')) {
      if (options.throwOnError === true) throw new Error('sql_runtime_not_ready');
      return '';
    }

    if (!isTemplateSqlReadOnly_ACU(trimmed)) {
      if (options.throwOnError === true) throw new Error('sql_not_read_only');
      return '';
    }

    const translatedSql = resolveTemplateReadSql_ACU(trimmed);

    if (!isTemplateSqlReadOnly_ACU(translatedSql)) {
      if (options.throwOnError === true) throw new Error('sql_not_read_only');
      return '';
    }

    const provider = getStorageProvider();
    const result = provider.executeQuery(translatedSql, undefined, {
      suppressErrorLog: options.suppressQueryErrorLog === true,
    });

    if (result.values.length === 0) return '';
    if (result.values.length === 1 && result.columns.length === 1) {
      return String(result.values[0][0] ?? '');
    }
    return formatQueryResultAsText(result.columns, result.values);
  } catch (e: any) {
    if (options.throwOnError === true) throw new Error('sql_query_execution_failed');
    const message = e?.message || String(e);
    if (/no such table/i.test(message)) {
      logDebug_ACU(`[SQL] 查询命中未建表（预期时序）: ${expr} → ${message}`);
    } else {
      warnTemplateExprFailure_ACU('SQL', `${expr} → ${message}`, e);
    }
    return '';
  }
}


export function replaceDbSqlVariables(content: string): string {
  if (!content || typeof content !== 'string') return content || '';
  if (!isSqliteMode()) return content;

  if (!isTemplateQueryRuntimeReady_ACU('模板变量')) return content;

  clearDbSqlVariables();

  let result = content;

  result = replaceDbExpressions(result);

  result = replaceSqlExpressions(result);

  result = replaceVarReferences(result);

  return result;
}


export function evaluateDbCondition(expression: string): boolean {
  if (!isSqliteMode()) return false;
  if (!isTemplateQueryRuntimeReady_ACU('<if db>')) return false;

  try {
    const trimmed = expression.trim();
    if (!trimmed) return false;

    const fullExpr = trimmed.startsWith('db.') ? trimmed : 'db.' + trimmed;

    if (!isSafeDbExpression_ACU(fullExpr)) {
      logWarn_ACU(`[<if db>] 拒绝执行非白名单表达式: ${fullExpr.slice(0, 120)}`);
      return false;
    }

    const result = evaluateDbExpressionText_ACU(fullExpr);

    if (typeof result === 'boolean') return result;
    return isTruthy(result);
  } catch (e: any) {
    logWarn_ACU(`[<if db>] 条件求值失败: ${expression} → ${e?.message}`);
    return false;
  }
}

export function evaluateSqlCondition(expression: string): boolean {
  if (!isSqliteMode()) return false;
  if (!isTemplateQueryRuntimeReady_ACU('<if sql>')) return false;

  try {
    const rawSql = expression.trim();
    if (!isTemplateSqlReadOnly_ACU(rawSql)) return false;
    const translatedSql = resolveTemplateReadSql_ACU(rawSql);
    if (!isTemplateSqlReadOnly_ACU(translatedSql)) return false;
    const provider = getStorageProvider();
    const result = provider.executeQuery(translatedSql);
    if (result.values.length === 0) return false;
    return isTruthy(result.values[0][0]);
  } catch (e: any) {
    logWarn_ACU(`[<if sql>] 条件求值失败: ${expression} → ${e?.message}`);
    return false;
  }
}


function escapeParam(value: any): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') return String(value);
  return `'${String(value).replace(/'/g, "''")}'`;
}

function formatQueryResultAsText(columns: string[], values: any[][]): string {
  if (values.length === 0) return '';
  if (values.length === 1 && columns.length === 1) {
    return String(values[0][0] ?? '');
  }

  if (columns.length === 1) {
    return values.map(row => String(row[0] ?? '')).join('\n');
  }

  const lines: string[] = [];
  for (const row of values) {
    const parts = columns.map((col, i) => `${col}: ${row[i] ?? ''}`);
    lines.push(parts.join(', '));
  }
  return lines.join('\n');
}

function formatResult(result: any): string {
  if (result === null || result === undefined) return '';
  if (typeof result === 'boolean') return result ? 'true' : 'false';
  if (typeof result === 'number') return String(result);
  if (typeof result === 'string') return result;
  if (Array.isArray(result)) {
    if (result.length === 0) return '';
    if (typeof result[0] === 'object') {
      return result.map(obj => {
        return Object.entries(obj).map(([k, v]) => `${k}: ${v ?? ''}`).join(', ');
      }).join('\n');
    }
    return result.map(String).join(', ');
  }
  if (typeof result === 'object') {
    return Object.entries(result).map(([k, v]) => `${k}: ${v ?? ''}`).join(', ');
  }
  return String(result);
}

function isTruthy(value: any): boolean {
  if (value === null || value === undefined || value === '') return false;
  if (value === 'false' || value === '0') return false;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'boolean') return value;
  return true;
}

function inlineVarReplace(expr: string): string {
  return expr.replace(/\$v:([a-zA-Z_][a-zA-Z0-9_]*)/gi, (_match, varName) => {
    if (_dbSqlVars.hasOwnProperty(varName)) {
      return String(_dbSqlVars[varName]);
    }
    logWarn_ACU(`[变量系统] 内联替换未找到变量: ${varName}`);
    return _match;
  });
}

function replaceDbExpressions(content: string): string {
  const marker = '{[db.';
  let result = '';
  let i = 0;

  while (i < content.length) {
    const markerIndex = content.indexOf(marker, i);
    if (markerIndex === -1) {
      result += content.slice(i);
      break;
    }

    result += content.slice(i, markerIndex);

    const exprStart = markerIndex + 2;
    let bracketDepth = 1;
    let parenDepth = 0;
    let inSingleQuote = false;
    let inDoubleQuote = false;
    let j = exprStart;
    let found = false;

    while (j < content.length) {
      const ch = content[j];

      if (ch === "'" && !inDoubleQuote) {
        inSingleQuote = !inSingleQuote;
        j++;
        continue;
      }
      if (ch === '"' && !inSingleQuote) {
        inDoubleQuote = !inDoubleQuote;
        j++;
        continue;
      }

      if (!inSingleQuote && !inDoubleQuote) {
        if (ch === '[') {
          bracketDepth++;
        } else if (ch === ']') {
          bracketDepth--;
          if (bracketDepth === 0) {
            if (j + 1 < content.length && content[j + 1] === '}') {
              const fullExpr = content.slice(exprStart, j);
              const endPos = j + 2;

              const asMatch = fullExpr.match(/^(.+?)\s+as\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*$/);

              try {
                if (asMatch) {
                  const ormExpr = inlineVarReplace(asMatch[1].trim());
                  const varName = asMatch[2];
                  const value = evaluateOrmExpression(ormExpr);
                  _dbSqlVars[varName] = isNaN(Number(value)) ? value : Number(value);
                  logDebug_ACU(`[变量系统] db as: ${varName} = ${value}`);
                } else {
                  const replacement = evaluateOrmExpression(inlineVarReplace(fullExpr));
                  result += replacement;
                }
              } catch (e: any) {
                logWarn_ACU(`[模板变量] ORM 表达式执行失败: ${fullExpr} → ${e?.message}`);
              }

              i = endPos;
              found = true;
              break;
            } else {
              bracketDepth++;
            }
          }
        } else if (ch === '(') {
          parenDepth++;
        } else if (ch === ')') {
          parenDepth--;
        }
      }

      j++;
    }

    if (!found) {
      result += marker;
      i = markerIndex + marker.length;
    }
  }

  return result;
}

function replaceSqlExpressions(content: string): string {
  return content.replace(/\{\[sql\s+(["'])(.*?)\1(?:\s+as\s+([a-zA-Z_][a-zA-Z0-9_]*))?\s*\]\}/gs, (_match, _quote, sqlContent, varName) => {
    try {
      const value = evaluateRawSqlExpression('sql "' + sqlContent + '"');
      if (varName) {
        _dbSqlVars[varName] = isNaN(Number(value)) || value === '' ? value : Number(value);
        logDebug_ACU(`[变量系统] sql as: ${varName} = ${value}`);
        return '';
      }
      return value;
    } catch (e: any) {
      logWarn_ACU(`[模板变量] SQL 表达式执行失败: ${sqlContent} → ${e?.message}`);
      return '';
    }
  });
}

export function replaceVarReferences(content: string): string {
  return content.replace(/\$v:([a-zA-Z_][a-zA-Z0-9_]*)/gi, (match, varName) => {
    if (_dbSqlVars.hasOwnProperty(varName)) {
      return String(_dbSqlVars[varName]);
    }
    logWarn_ACU(`[变量系统] 未找到变量: ${varName}`);
    return match;
  });
}
