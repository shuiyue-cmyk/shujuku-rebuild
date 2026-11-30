
import {
  parseDDLChineseName,
  parseDDLColumnComments,
  parseDDLColumnInfos_ACU,
} from '../../../shared/ddl-utils';
import { logDebug_ACU, logWarn_ACU } from '../../../shared/utils';
import { resolveEffectiveDDL, type EffectiveDDLResult_ACU } from '../../../data/sqlite/schema-mapper';
import type { Sheet_ACU } from '../../../shared/models/table-data';

let _globalNameMapper: NameMapper | null = null;
let _globalNameMapperOwner_ACU: NameMapperOwnerToken_ACU | null = null;
let _nameMapperOwnerSequence_ACU = 0;

const NAME_MAPPER_OWNER_BRAND_ACU: unique symbol = Symbol('acu.name-mapper.owner');

const _issuedNameMapperOwners_ACU = new WeakSet<object>();

export interface NameMapperOwnerToken_ACU {
  readonly [NAME_MAPPER_OWNER_BRAND_ACU]: true;
  readonly id: number;
  readonly label: string;
}

export function createNameMapperOwnerToken_ACU(label: string): NameMapperOwnerToken_ACU {
  _nameMapperOwnerSequence_ACU += 1;
  const token = Object.freeze({
    [NAME_MAPPER_OWNER_BRAND_ACU]: true as const,
    id: _nameMapperOwnerSequence_ACU,
    label: String(label || 'runtime'),
  });
  _issuedNameMapperOwners_ACU.add(token);
  return token;
}
let _globalNameMapperSchemaSignature: string | null = null;
let _globalNameMapperBinding_ACU: 'unbound' | 'empty_schema' | 'bound' = 'unbound';

function buildDDLMapSignature_ACU(ddlMap: Map<string, string>): string {
  return [...ddlMap.entries()]
    .map(([tableName, ddl]) => [String(tableName || '').trim(), String(ddl || '').trim()] as const)
    .filter(([tableName, ddl]) => !!tableName && !!ddl)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([tableName, ddl]) => `${tableName}\u0000${ddl}`)
    .join('\u0001');
}

export function getNameMapper(): NameMapper {
  if (!_globalNameMapper) {
    _globalNameMapper = new NameMapper();
  }
  return _globalNameMapper;
}

function isNameMapperOwnerToken_ACU(owner: unknown): owner is NameMapperOwnerToken_ACU {
  return !!owner && typeof owner === 'object' && _issuedNameMapperOwners_ACU.has(owner);
}

function canPublishWithOwner_ACU(owner: NameMapperOwnerToken_ACU): boolean {
  if (!isNameMapperOwnerToken_ACU(owner)) return false;
  return !_globalNameMapperOwner_ACU || owner.id >= _globalNameMapperOwner_ACU.id;
}

function applyGlobalNameMapper_ACU(
  mapper: NameMapper,
  signature: string,
  owner: NameMapperOwnerToken_ACU,
): void {
  _globalNameMapper = mapper;
  _globalNameMapperSchemaSignature = signature;
  _globalNameMapperBinding_ACU = signature ? 'bound' : 'empty_schema';
  _globalNameMapperOwner_ACU = owner;
}

export function publishGlobalNameMapperForDDLs_ACU(
  ddlMap: Map<string, string>,
  owner: NameMapperOwnerToken_ACU,
): boolean {
  if (!canPublishWithOwner_ACU(owner)) {
    logDebug_ACU('[NameMapper] 已存在更新的发布者，丢弃陈旧 runtime 的映射发布。');
    return false;
  }
  const nextSignature = buildDDLMapSignature_ACU(ddlMap);
  if (_globalNameMapperOwner_ACU === owner
    && _globalNameMapperBinding_ACU !== 'unbound'
    && _globalNameMapperSchemaSignature === nextSignature) {
    return true;
  }
  applyGlobalNameMapper_ACU(NameMapper.fromDDLs(ddlMap), nextSignature, owner);
  logDebug_ACU(`[NameMapper] 全局映射器已发布: ${_globalNameMapper!.tableCount} 张表`);
  return true;
}

export function publishGlobalNameMapperEmptySchema_ACU(owner: NameMapperOwnerToken_ACU): boolean {
  if (!canPublishWithOwner_ACU(owner)) {
    logDebug_ACU('[NameMapper] 已存在更新的发布者，丢弃陈旧 runtime 的空 schema 标记。');
    return false;
  }
  applyGlobalNameMapper_ACU(new NameMapper(), '', owner);
  return true;
}

export function releaseGlobalNameMapperForOwner_ACU(owner: NameMapperOwnerToken_ACU): boolean {
  if (!isNameMapperOwnerToken_ACU(owner) || _globalNameMapperOwner_ACU !== owner) return false;
  disposeGlobalNameMapper();
  return true;
}

export function ensureGlobalNameMapperForDDLs_ACU(ddlMap: Map<string, string>): NameMapper {
  const nextSignature = buildDDLMapSignature_ACU(ddlMap);
  if (_globalNameMapperBinding_ACU !== 'unbound' && _globalNameMapperSchemaSignature === nextSignature) {
    return _globalNameMapper!;
  }
  if (_globalNameMapperOwner_ACU) {
    logWarn_ACU('[NameMapper] 当前映射由活跃 runtime 持有，已拒绝无所有权刷新；请通过 provider 的 owner-aware 刷新发布新 schema。');
    return getNameMapper();
  }
  _globalNameMapper = NameMapper.fromDDLs(ddlMap);
  _globalNameMapperSchemaSignature = nextSignature;
  _globalNameMapperBinding_ACU = nextSignature ? 'bound' : 'empty_schema';
  logDebug_ACU(`[NameMapper] 全局映射器已刷新: ${_globalNameMapper.tableCount} 张表`);
  return _globalNameMapper!;
}

export function resolveRuntimeEffectiveDDL_ACU(
  sheet: Sheet_ACU,
  fallbackTableName?: string,
  runtimeTableName?: string,
): EffectiveDDLResult_ACU {
  return resolveEffectiveDDL(sheet, fallbackTableName, runtimeTableName);
}

export function isGlobalNameMapperCurrentForDDLs_ACU(ddlMap: Map<string, string>): boolean {
  return _globalNameMapperBinding_ACU !== 'unbound'
    && _globalNameMapperSchemaSignature === buildDDLMapSignature_ACU(ddlMap);
}

export function getGlobalNameMapperStatus_ACU(): {
  ready: boolean;
  tableCount: number;
  binding: 'unbound' | 'empty_schema' | 'bound';
} {
  return {
    ready: _globalNameMapperBinding_ACU === 'bound',
    tableCount: _globalNameMapper?.tableCount ?? 0,
    binding: _globalNameMapperBinding_ACU,
  };
}

export function getGlobalNameMapperOwnershipSnapshot_ACU(): {
  binding: 'unbound' | 'empty_schema' | 'bound';
  ownerLabel: string | null;
  ownerId: number | null;
} {
  return {
    binding: _globalNameMapperBinding_ACU,
    ownerLabel: _globalNameMapperOwner_ACU?.label ?? null,
    ownerId: _globalNameMapperOwner_ACU?.id ?? null,
  };
}

export function disposeGlobalNameMapper(): void {
  _globalNameMapper = null;
  _globalNameMapperSchemaSignature = null;
  _globalNameMapperBinding_ACU = 'unbound';
  _globalNameMapperOwner_ACU = null;
}

export class NameMapper {
  private tableNameMap: Map<string, string> = new Map();
  private columnNameMap: Map<string, string> = new Map();
  private reverseTableMap: Map<string, string> = new Map();
  private reverseColumnMap: Map<string, string> = new Map();

  get tableCount(): number {
    return this.reverseTableMap.size;
  }

  static fromDDLs(ddlMap: Map<string, string>): NameMapper {
    const mapper = new NameMapper();

    for (const [physicalTableName, ddl] of ddlMap) {
      const englishTableName = String(physicalTableName || '').trim();
      if (!englishTableName || !ddl) continue;

      const chineseTableName = parseDDLChineseName(ddl);
      if (chineseTableName) {
        mapper.tableNameMap.set(chineseTableName, englishTableName);
        mapper.reverseTableMap.set(englishTableName, chineseTableName);
      } else {
        mapper.reverseTableMap.set(englishTableName, englishTableName);
      }

      const columnComments = parseDDLColumnComments(ddl);
      for (const [colName, comment] of columnComments) {
        if (comment && colName !== 'row_id') {
          const key = `${englishTableName}.${comment}`;
          mapper.columnNameMap.set(key, colName);
          mapper.reverseColumnMap.set(`${englishTableName}.${colName}`, comment);
        }
      }

      for (const column of parseDDLColumnInfos_ACU(ddl)) {
        const key = `${englishTableName}.${column.sqlName}`;
        if (!mapper.reverseColumnMap.has(key)) mapper.reverseColumnMap.set(key, column.sqlName);
      }
    }

    return mapper;
  }

  resolveTableName(name: string): string {
    if (!name) return name;
    const trimmed = name.trim();
    const english = this.tableNameMap.get(trimmed);
    if (english) return english;
    if (this.reverseTableMap.has(trimmed)) return trimmed;
    return trimmed;
  }

  resolveColumnName(tableName: string, columnName: string): string {
    if (!columnName) return columnName;
    const trimmed = columnName.trim();
    const key = `${tableName}.${trimmed}`;
    const english = this.columnNameMap.get(key);
    if (english) return english;
    if (this.reverseColumnMap.has(`${tableName}.${trimmed}`)) return trimmed;
    return trimmed;
  }

  hasColumnName(tableName: string, columnName: string): boolean {
    if (!tableName || !columnName) return false;
    const trimmed = columnName.trim();
    return this.columnNameMap.has(`${tableName}.${trimmed}`)
      || this.reverseColumnMap.has(`${tableName}.${trimmed}`)
      || trimmed === 'row_id';
  }

  getChineseTableName(englishName: string): string {
    return this.reverseTableMap.get(englishName) || englishName;
  }

  getChineseColumnName(tableName: string, englishName: string): string {
    return this.reverseColumnMap.get(`${tableName}.${englishName}`) || englishName;
  }

  translateSql(sql: string): string {
    if (!sql) return sql;

    const strings: string[] = [];
    let safeSql = sql.replace(/'[^']*'/g, (match) => {
      strings.push(match);
      return `__STR_${strings.length - 1}__`;
    });

    const sortedTableNames = [...this.tableNameMap.entries()]
      .sort((a, b) => b[0].length - a[0].length);
    for (const [cn, en] of sortedTableNames) {
      safeSql = safeSql.split(cn).join(en);
    }

    const sortedColumnNames = [...this.columnNameMap.entries()]
      .map(([key, en]) => {
        const dotIndex = key.indexOf('.');
        const cn = key.substring(dotIndex + 1);
        return { cn, en };
      })
      .sort((a, b) => b.cn.length - a.cn.length);
    for (const { cn, en } of sortedColumnNames) {
      safeSql = safeSql.split(cn).join(en);
    }

    safeSql = safeSql.replace(/__STR_(\d+)__/g, (_, i) => strings[Number(i)]);

    return safeSql;
  }

  getAllTableNames(): string[] {
    return [...this.reverseTableMap.keys()];
  }
}
