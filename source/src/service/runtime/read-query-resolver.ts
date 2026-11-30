import { currentJsonTableData_ACU } from './state-manager';
import { getNameMapper } from './template-vars/name-mapper';
import { resolveReadQuerySql_ACU, type ReadQueryResolveResult_ACU } from '../../shared/sql-read-resolver';
import type { TableDataObject_ACU } from '../../shared/models/table-data';

export function resolveCurrentRuntimeReadSql_ACU(sql: string): ReadQueryResolveResult_ACU {
  const mapper = getNameMapper();
  return resolveReadQuerySql_ACU(sql, currentJsonTableData_ACU as TableDataObject_ACU | null, mapper.translateSql.bind(mapper));
}
