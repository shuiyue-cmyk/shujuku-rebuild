/**
 * domain/assistants/template-assistant.ts — Schema-safe template proposal
 * compiler, AI-assisted change planner, and atomic catalog applier.
 *
 * Zero global mutable state, zero side-effect imports, zero legacy imports.
 */

import { NOOP_LOGGER, type Logger } from '../../core/contracts';
import {
  canonicalizeDisplayName,
  decodeSqlIdentifier,
  PhysicalTableNameCollisionError,
  mapSqlColumnIdentifiers,
  resolvePhysicalTableName,
  resolvePhysicalTableNames,
} from '../../core/sheet-identity';
import {
  generateFallbackDDL,
  parseDDLColumnNames,
  parseDDLTableName,
} from '../../core/sql-ddl';
import {
  createEmptySheet,
  getSortedSheets,
  isSheetKey,
  type TableCatalog,
  type TableCellValue,
  type TableRow,
  type TableSheet,
} from '../../core/table-model';
import { cloneCatalogPreservingExtras, cloneSheetPreservingExtras } from '../table/sheet-extras';
import type { IAiGateway, ITableDomain } from '../contracts';
import type {
  ITemplateAssistantDomain,
  TemplateChangeOperation,
  TemplateProposalCompileResult,
} from '../m5-contracts';

export interface TemplateAssistantServiceOptions {
  readonly aiGateway?: IAiGateway;
  readonly tableDomain?: ITableDomain;
  readonly logger?: Logger;
}

export interface ProposeChangesFromAiOptions {
  readonly presetId?: string;
  readonly promptSegments?: readonly { readonly role: string; readonly content: string }[];
  readonly anchorSheetKey?: string;
}

const VALID_OPERATION_KINDS: ReadonlySet<TemplateChangeOperation['kind']> = new Set([
  'add_sheet',
  'drop_sheet',
  'rename_sheet',
  'add_column',
  'drop_column',
  'rename_column',
  'update_ddl',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isTableCellValue(value: unknown): value is TableCellValue {
  return value === null || typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

function isValidOperationKind(value: unknown): value is TemplateChangeOperation['kind'] {
  return typeof value === 'string' && VALID_OPERATION_KINDS.has(value as TemplateChangeOperation['kind']);
}

function cloneOperation(op: TemplateChangeOperation): TemplateChangeOperation {
  const cloned: {
    kind: TemplateChangeOperation['kind'];
    sheetKey: string;
    sheetName?: string;
    columnName?: string;
    newColumnName?: string;
    ddl?: string;
    headers?: readonly TableCellValue[];
  } = {
    kind: op.kind,
    sheetKey: op.sheetKey,
  };
  if (op.sheetName !== undefined) cloned.sheetName = op.sheetName;
  if (op.columnName !== undefined) cloned.columnName = op.columnName;
  if (op.newColumnName !== undefined) cloned.newColumnName = op.newColumnName;
  if (op.ddl !== undefined) cloned.ddl = op.ddl;
  if (op.headers !== undefined) cloned.headers = op.headers.slice();
  return cloned;
}

function getSheetFromCatalog(catalog: TableCatalog, sheetKey: string): TableSheet | null {
  if (!isSheetKey(sheetKey)) return null;
  const entry = catalog[sheetKey];
  if (entry && typeof entry === 'object' && 'content' in entry) {
    return entry as TableSheet;
  }
  return null;
}

function getMaxOrderNo(catalog: TableCatalog): number {
  const sorted = getSortedSheets(catalog);
  let max = -1;
  for (const entry of sorted) {
    if (typeof entry.sheet.orderNo === 'number' && entry.sheet.orderNo > max) {
      max = entry.sheet.orderNo;
    }
  }
  return max;
}

function tryBuildFallbackDdl(sheetKey: string, sheet: TableSheet): string | null {
  const headers = sheet.content[0];
  if (!headers || headers.length === 0) return null;
  try {
    const physicalName = resolvePhysicalTableName(sheet.name, sheetKey);
    return generateFallbackDDL(physicalName, headers, sheet.name);
  } catch {
    return null;
  }
}

function validateDdl(
  ddl: string,
  label: string,
): { ok: true; tableName: string; columns: string[]; warnings: string[] } | { ok: false; error: string } {
  const trimmed = ddl.trim();
  if (!trimmed) {
    return { ok: false, error: `${label}: DDL statement must not be empty.` };
  }
  const tableName = parseDDLTableName(trimmed);
  if (!tableName) {
    return { ok: false, error: `${label}: Unable to parse CREATE TABLE table name from DDL.` };
  }
  const columns = parseDDLColumnNames(trimmed);
  if (columns.length === 0) {
    return { ok: false, error: `${label}: DDL must declare at least one column.` };
  }
  const firstColDecoded = decodeSqlIdentifier(columns[0]).toLowerCase();
  if (firstColDecoded !== 'row_id') {
    return {
      ok: false,
      error: `${label}: First DDL column is "${columns[0]}", expected "row_id" (column 0 must be row_id).`,
    };
  }
  return { ok: true, tableName, columns, warnings: [] };
}

/**
 * Deterministic schema fingerprint of a catalog (sheet keys, names, order,
 * header rows and DDL). Used as the optimistic-concurrency token between
 * compile and apply: data-only edits do not change it, schema edits do.
 */
export function computeCatalogFingerprint(catalog: TableCatalog): string {
  const parts: string[] = [];
  for (const { sheetKey, sheet } of getSortedSheets(catalog)) {
    const headers = (sheet.content[0] ?? []).map((cell) => (cell === null ? 'row_id' : String(cell)));
    parts.push(`${sheetKey}|${sheet.name}|${sheet.orderNo ?? ''}|${headers.join(',')}|${sheet.sourceData.ddl ?? ''}`);
  }
  const text = parts.join('\n');
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `fnv1a:${(hash >>> 0).toString(16).padStart(8, '0')}:${text.length}`;
}

export type TemplateProposalCompileResultWithFingerprint =
  TemplateProposalCompileResult & { readonly baseCatalogFingerprint: string };

function validateDdlAgainstSheet(
  label: string,
  ddlColumns: readonly string[],
  ddlTableName: string,
  expectedPhysicalName: string,
  headers: readonly TableCellValue[],
): string | null {
  const actualTable = decodeSqlIdentifier(ddlTableName).toLowerCase();
  const expectedTable = decodeSqlIdentifier(expectedPhysicalName).toLowerCase();
  if (actualTable !== expectedTable) {
    return `${label}: DDL table name "${ddlTableName}" does not match expected physical table "${expectedPhysicalName}".`;
  }
  const expectedColumns = mapSqlColumnIdentifiers(headers).mappings.map((m) => m.sqlName.toLowerCase());
  const actualColumns = ddlColumns.map((col) => decodeSqlIdentifier(col).toLowerCase());
  if (actualColumns.length !== expectedColumns.length) {
    return `${label}: DDL declares ${actualColumns.length} columns but headers declare ${expectedColumns.length}; they must match.`;
  }
  for (let i = 0; i < expectedColumns.length; i += 1) {
    if (actualColumns[i] !== expectedColumns[i]) {
      return `${label}: DDL column #${i + 1} "${ddlColumns[i]}" does not match header "${String(headers[i] ?? '')}" (expected "${expectedColumns[i]}").`;
    }
  }
  return null;
}

function findColumnIndex(headers: readonly TableCellValue[], targetColumnName: string): number {
  const targetCanonical = canonicalizeDisplayName(targetColumnName);
  if (!targetCanonical) return -1;
  for (let i = 0; i < headers.length; i += 1) {
    if (canonicalizeDisplayName(headers[i]) === targetCanonical) {
      return i;
    }
  }
  return -1;
}

function extractJsonPayload(raw: string): string {
  const trimmed = raw.trim();
  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fencedMatch && fencedMatch[1]) {
    return fencedMatch[1].trim();
  }
  return trimmed;
}

function parseOperationItem(item: unknown, index: number): { op?: TemplateChangeOperation; error?: string } {
  if (!isRecord(item)) {
    return { error: `Operation #${index + 1} must be an object.` };
  }
  const kindRaw = item.kind;
  if (!isValidOperationKind(kindRaw)) {
    return { error: `Operation #${index + 1} has invalid kind "${String(kindRaw ?? '')}".` };
  }
  const sheetKeyRaw = item.sheetKey;
  if (typeof sheetKeyRaw !== 'string' || !sheetKeyRaw.trim()) {
    return { error: `Operation #${index + 1} (${kindRaw}) must specify a non-empty sheetKey.` };
  }

  const op: {
    kind: TemplateChangeOperation['kind'];
    sheetKey: string;
    sheetName?: string;
    columnName?: string;
    newColumnName?: string;
    ddl?: string;
    headers?: TableCellValue[];
  } = {
    kind: kindRaw,
    sheetKey: sheetKeyRaw.trim(),
  };

  if (item.sheetName !== undefined) {
    if (typeof item.sheetName !== 'string') {
      return { error: `Operation #${index + 1} (${kindRaw}): sheetName must be a string.` };
    }
    op.sheetName = item.sheetName;
  }
  if (item.columnName !== undefined) {
    if (typeof item.columnName !== 'string') {
      return { error: `Operation #${index + 1} (${kindRaw}): columnName must be a string.` };
    }
    op.columnName = item.columnName;
  }
  if (item.newColumnName !== undefined) {
    if (typeof item.newColumnName !== 'string') {
      return { error: `Operation #${index + 1} (${kindRaw}): newColumnName must be a string.` };
    }
    op.newColumnName = item.newColumnName;
  }
  if (item.ddl !== undefined) {
    if (typeof item.ddl !== 'string') {
      return { error: `Operation #${index + 1} (${kindRaw}): ddl must be a string.` };
    }
    op.ddl = item.ddl;
  }
  if (item.headers !== undefined) {
    if (!Array.isArray(item.headers) || !item.headers.every(isTableCellValue)) {
      return { error: `Operation #${index + 1} (${kindRaw}): headers must be an array of string/number/null values.` };
    }
    op.headers = item.headers.slice();
  }

  return { op };
}

/**
 * Parses and runtime-validates a JSON array (or `{ operations: [...] }` object)
 * of template change operations from an AI completion string.
 */
export function parseTemplateOperationsFromAiResponse(
  rawResponse: string,
): { readonly operations: readonly TemplateChangeOperation[]; readonly error?: string } {
  const payload = extractJsonPayload(rawResponse);
  if (!payload) {
    return { operations: [], error: 'AI returned an empty response; expected JSON operations.' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { operations: [], error: `Failed to parse AI template operations JSON: ${message}` };
  }

  let rawOps: unknown[];
  if (Array.isArray(parsed)) {
    rawOps = parsed;
  } else if (isRecord(parsed) && Array.isArray(parsed.operations)) {
    rawOps = parsed.operations;
  } else {
    return {
      operations: [],
      error: 'AI JSON payload must be an array of operations or an object with an "operations" array.',
    };
  }

  const operations: TemplateChangeOperation[] = [];
  for (let i = 0; i < rawOps.length; i += 1) {
    const itemResult = parseOperationItem(rawOps[i], i);
    if (itemResult.error || !itemResult.op) {
      return { operations: [], error: itemResult.error ?? `Invalid operation #${i + 1}.` };
    }
    operations.push(itemResult.op);
  }

  return { operations };
}

function buildCatalogSchemaSummary(catalog: TableCatalog): string {
  const sheets = getSortedSheets(catalog);
  if (sheets.length === 0) {
    return '(empty catalog — no sheets)';
  }
  const lines: string[] = [];
  for (const { sheetKey, sheet } of sheets) {
    const headers = (sheet.content[0] ?? []).map(cell => (cell === null ? 'row_id' : String(cell)));
    lines.push(`- ${sheetKey} ("${sheet.name}"): columns=[${headers.join(', ')}]`);
    if (sheet.sourceData.ddl) {
      lines.push(`  ddl: ${sheet.sourceData.ddl.replace(/\s+/g, ' ').trim()}`);
    }
  }
  return lines.join('\n');
}

function normalizeSheetSnapshotForDiff(sheet: TableSheet): string {
  return JSON.stringify(sheet);
}

function normalizePromptRole(raw: string): 'system' | 'user' | 'assistant' {
  const lowered = raw.trim().toLowerCase();
  if (lowered === 'system') return 'system';
  if (lowered === 'assistant') return 'assistant';
  return 'user';
}

const TEMPLATE_ASSISTANT_SYSTEM_PROMPT = [
  'You are the UnbirthDB Template Assistant.',
  'Propose schema modifications strictly as a JSON array of operations (no prose outside JSON).',
  'Allowed operation kinds:',
  '- {"kind":"add_sheet","sheetKey":"sheet_xxx","sheetName":"Display","headers":["row_id","ColA"],"ddl":"CREATE TABLE ..."}',
  '- {"kind":"drop_sheet","sheetKey":"sheet_xxx"}',
  '- {"kind":"rename_sheet","sheetKey":"sheet_xxx","sheetName":"NewDisplay"}',
  '- {"kind":"add_column","sheetKey":"sheet_xxx","columnName":"NewCol"}',
  '- {"kind":"drop_column","sheetKey":"sheet_xxx","columnName":"OldCol"} (NEVER drop row_id)',
  '- {"kind":"rename_column","sheetKey":"sheet_xxx","columnName":"OldCol","newColumnName":"NewCol"} (NEVER rename row_id)',
  '- {"kind":"update_ddl","sheetKey":"sheet_xxx","ddl":"CREATE TABLE ..."}',
  'Preserve column 0 as row_id and avoid duplicate column names or physical table name collisions.',
].join('\n');

export class TemplateAssistantService implements ITemplateAssistantDomain {
  private readonly aiGateway?: IAiGateway;
  private readonly tableDomain?: ITableDomain;
  private readonly logger: Logger;
  private disposed = false;

  constructor(options: TemplateAssistantServiceOptions = {}) {
    this.aiGateway = options.aiGateway;
    this.tableDomain = options.tableDomain;
    this.logger = options.logger ?? NOOP_LOGGER;
  }

  compileProposal(
    catalog: TableCatalog,
    operations: readonly TemplateChangeOperation[],
  ): TemplateProposalCompileResultWithFingerprint {
    const preview = cloneCatalogPreservingExtras(catalog);
    const errors: string[] = [];
    const warnings: string[] = [];
    const clonedOps = operations.map(cloneOperation);

    if (clonedOps.length === 0) {
      warnings.push('No template change operations provided.');
    }

    for (let index = 0; index < clonedOps.length; index += 1) {
      const op = clonedOps[index]!;
      const label = `Operation #${index + 1} (${op.kind} ${op.sheetKey})`;

      if (!isSheetKey(op.sheetKey)) {
        errors.push(`${label}: sheetKey must start with "sheet_".`);
        continue;
      }

      switch (op.kind) {
        case 'add_sheet': {
          if (getSheetFromCatalog(preview, op.sheetKey)) {
            errors.push(`${label}: Sheet "${op.sheetKey}" already exists.`);
            continue;
          }
          const sheetName = (op.sheetName ?? '').trim();
          if (!sheetName) {
            errors.push(`${label}: sheetName must not be empty.`);
            continue;
          }
          const headers: TableCellValue[] = op.headers && op.headers.length > 0
            ? op.headers.slice()
            : ['row_id'];
          const headerCheck = mapSqlColumnIdentifiers(headers);
          let headersInvalid = false;
          for (const diag of headerCheck.diagnostics) {
            if (diag.code === 'missing_row_id') {
              errors.push(`${label}: Column 0 "${diag.originalName}" is not "row_id" (column 0 must be row_id).`);
              headersInvalid = true;
            } else {
              errors.push(`${label}: Invalid column #${diag.index + 1} "${diag.originalName}" (${diag.code}).`);
              headersInvalid = true;
            }
          }
          if (headersInvalid) continue;

          let validatedDdl: string | undefined;
          if (op.ddl !== undefined) {
            const ddlResult = validateDdl(op.ddl, label);
            if (ddlResult.ok === false) {
              errors.push(ddlResult.error);
              continue;
            }
            warnings.push(...ddlResult.warnings);
            let expectedPhysicalName = '';
            try {
              expectedPhysicalName = resolvePhysicalTableName(sheetName, op.sheetKey);
            } catch (err) {
              errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
              continue;
            }
            const mismatch = validateDdlAgainstSheet(
              label, ddlResult.columns, ddlResult.tableName, expectedPhysicalName, headers,
            );
            if (mismatch) {
              errors.push(mismatch);
              continue;
            }
            validatedDdl = op.ddl.trim();
          }

          const newSheet = createEmptySheet({
            uid: op.sheetKey,
            name: sheetName,
            headers,
            orderNo: getMaxOrderNo(preview) + 1,
            ddl: validatedDdl,
          });
          if (newSheet.sourceData.ddl === undefined) {
            const fallbackDdl = tryBuildFallbackDdl(op.sheetKey, newSheet);
            if (fallbackDdl) {
              newSheet.sourceData.ddl = fallbackDdl;
            }
          }
          preview[op.sheetKey] = newSheet;
          break;
        }

        case 'drop_sheet': {
          if (!getSheetFromCatalog(preview, op.sheetKey)) {
            errors.push(`${label}: Sheet "${op.sheetKey}" does not exist.`);
            continue;
          }
          delete preview[op.sheetKey];
          break;
        }

        case 'rename_sheet': {
          const sheet = getSheetFromCatalog(preview, op.sheetKey);
          if (!sheet) {
            errors.push(`${label}: Sheet "${op.sheetKey}" does not exist.`);
            continue;
          }
          const newName = (op.sheetName ?? '').trim();
          if (!newName) {
            errors.push(`${label}: sheetName must not be empty.`);
            continue;
          }
          const previousName = sheet.name;
          sheet.name = newName;
          if (sheet.exportConfig.entryName === previousName) {
            sheet.exportConfig.entryName = newName;
          }
          const fallbackDdl = tryBuildFallbackDdl(op.sheetKey, sheet);
          if (fallbackDdl && sheet.sourceData.ddl) {
            sheet.sourceData.ddl = fallbackDdl;
          }
          break;
        }

        case 'add_column': {
          const sheet = getSheetFromCatalog(preview, op.sheetKey);
          if (!sheet) {
            errors.push(`${label}: Sheet "${op.sheetKey}" does not exist.`);
            continue;
          }
          const columnName = (op.columnName ?? '').trim();
          if (!columnName) {
            errors.push(`${label}: columnName must not be empty.`);
            continue;
          }
          if (sheet.content.length === 0) {
            sheet.content.push(['row_id']);
          }
          const headerRow = sheet.content[0]!;
          if (findColumnIndex(headerRow, columnName) >= 0) {
            errors.push(`${label}: Duplicate column "${columnName}" already exists in "${sheet.name}".`);
            continue;
          }
          if (canonicalizeDisplayName(columnName) === 'row_id') {
            errors.push(`${label}: Cannot add a duplicate/misplaced "row_id" column.`);
            continue;
          }
          headerRow.push(columnName);
          for (let r = 1; r < sheet.content.length; r += 1) {
            sheet.content[r]!.push('');
          }
          const fallbackDdl = tryBuildFallbackDdl(op.sheetKey, sheet);
          if (fallbackDdl) {
            sheet.sourceData.ddl = fallbackDdl;
          }
          break;
        }

        case 'drop_column': {
          const sheet = getSheetFromCatalog(preview, op.sheetKey);
          if (!sheet) {
            errors.push(`${label}: Sheet "${op.sheetKey}" does not exist.`);
            continue;
          }
          const columnName = (op.columnName ?? '').trim();
          if (!columnName) {
            errors.push(`${label}: columnName must not be empty.`);
            continue;
          }
          const headerRow = sheet.content[0] ?? [];
          if (canonicalizeDisplayName(columnName) === 'row_id') {
            errors.push(`${label}: Dropping primary key column "row_id" (column 0) is forbidden.`);
            continue;
          }
          const colIndex = findColumnIndex(headerRow, columnName);
          if (colIndex < 0) {
            errors.push(`${label}: Column "${columnName}" does not exist in "${sheet.name}".`);
            continue;
          }
          if (colIndex === 0) {
            errors.push(`${label}: Dropping column 0 ("row_id") is forbidden.`);
            continue;
          }
          for (let r = 0; r < sheet.content.length; r += 1) {
            const row = sheet.content[r]!;
            if (colIndex < row.length) {
              row.splice(colIndex, 1);
            }
          }
          const fallbackDdl = tryBuildFallbackDdl(op.sheetKey, sheet);
          if (fallbackDdl) {
            sheet.sourceData.ddl = fallbackDdl;
          }
          break;
        }

        case 'rename_column': {
          const sheet = getSheetFromCatalog(preview, op.sheetKey);
          if (!sheet) {
            errors.push(`${label}: Sheet "${op.sheetKey}" does not exist.`);
            continue;
          }
          const columnName = (op.columnName ?? '').trim();
          const newColumnName = (op.newColumnName ?? '').trim();
          if (!columnName || !newColumnName) {
            errors.push(`${label}: Both columnName and newColumnName must be non-empty.`);
            continue;
          }
          const headerRow = sheet.content[0] ?? [];
          const colIndex = findColumnIndex(headerRow, columnName);
          if (colIndex < 0) {
            errors.push(`${label}: Column "${columnName}" does not exist in "${sheet.name}".`);
            continue;
          }
          if (colIndex === 0 || canonicalizeDisplayName(columnName) === 'row_id') {
            errors.push(`${label}: Renaming primary key column "row_id" (column 0) is forbidden.`);
            continue;
          }
          if (canonicalizeDisplayName(newColumnName) === 'row_id') {
            errors.push(`${label}: Cannot rename column "${columnName}" to reserved "row_id".`);
            continue;
          }
          const existingTargetIndex = findColumnIndex(headerRow, newColumnName);
          if (existingTargetIndex >= 0 && existingTargetIndex !== colIndex) {
            errors.push(`${label}: Column "${newColumnName}" already exists in "${sheet.name}".`);
            continue;
          }
          headerRow[colIndex] = newColumnName;
          const fallbackDdl = tryBuildFallbackDdl(op.sheetKey, sheet);
          if (fallbackDdl) {
            sheet.sourceData.ddl = fallbackDdl;
          }
          break;
        }

        case 'update_ddl': {
          const sheet = getSheetFromCatalog(preview, op.sheetKey);
          if (!sheet) {
            errors.push(`${label}: Sheet "${op.sheetKey}" does not exist.`);
            continue;
          }
          const ddl = op.ddl ?? '';
          const ddlResult = validateDdl(ddl, label);
          if (ddlResult.ok === false) {
            errors.push(ddlResult.error);
            continue;
          }
          warnings.push(...ddlResult.warnings);
          let expectedPhysicalName = '';
          try {
            expectedPhysicalName = resolvePhysicalTableName(sheet.name, op.sheetKey);
          } catch (err) {
            errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
            continue;
          }
          const mismatch = validateDdlAgainstSheet(
            label,
            ddlResult.columns,
            ddlResult.tableName,
            expectedPhysicalName,
            sheet.content[0] ?? [],
          );
          if (mismatch) {
            errors.push(mismatch);
            continue;
          }
          sheet.sourceData.ddl = ddl.trim();
          break;
        }
      }
    }

    // Validate all remaining sheets for column identifier collisions.
    for (const { sheetKey, sheet } of getSortedSheets(preview)) {
      const headers = sheet.content[0] ?? [];
      if (headers.length === 0) {
        errors.push(`Sheet "${sheetKey}" ("${sheet.name}") has an empty header row.`);
        continue;
      }
      const mapped = mapSqlColumnIdentifiers(headers);
      for (const diag of mapped.diagnostics) {
        if (diag.code === 'duplicate_canonical_column_name') {
          errors.push(
            `Sheet "${sheetKey}" ("${sheet.name}") has duplicate canonical column "${diag.originalName}" at column #${diag.index + 1}.`,
          );
        } else if (diag.code === 'misplaced_row_id') {
          errors.push(
            `Sheet "${sheetKey}" ("${sheet.name}") has misplaced "row_id" at column #${diag.index + 1}.`,
          );
        } else if (diag.code === 'empty_column_name') {
          errors.push(
            `Sheet "${sheetKey}" ("${sheet.name}") has empty column name at column #${diag.index + 1}.`,
          );
        } else if (diag.code === 'missing_row_id') {
          warnings.push(
            `Sheet "${sheetKey}" ("${sheet.name}") column 0 is "${diag.originalName}", expected "row_id".`,
          );
        }
      }
    }

    // Validate physical SQLite table names do not collide across the whole catalog.
    try {
      resolvePhysicalTableNames(preview);
    } catch (err) {
      if (err instanceof PhysicalTableNameCollisionError) {
        errors.push(err.message);
      } else {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }

    const valid = errors.length === 0;
    return {
      valid,
      operations: clonedOps,
      previewCatalog: valid ? preview : null,
      errors,
      warnings,
      baseCatalogFingerprint: computeCatalogFingerprint(catalog),
    };
  }

  async proposeChangesFromAi(
    catalog: TableCatalog,
    userRequest: string,
    signal?: AbortSignal,
    options?: ProposeChangesFromAiOptions,
  ): Promise<TemplateProposalCompileResultWithFingerprint> {
    const baseCatalogFingerprint = computeCatalogFingerprint(catalog);
    if (!this.aiGateway) {
      return {
        valid: false,
        operations: [],
        previewCatalog: null,
        errors: ['AI gateway is not configured for Template Assistant.'],
        warnings: [],
        baseCatalogFingerprint,
      };
    }
    const trimmedRequest = userRequest.trim();
    if (!trimmedRequest) {
      return {
        valid: false,
        operations: [],
        previewCatalog: null,
        errors: ['User request must not be empty.'],
        warnings: [],
        baseCatalogFingerprint,
      };
    }

    try {
      const customSegments = options?.promptSegments?.filter(
        seg => typeof seg.content === 'string' && seg.content.trim().length > 0,
      );
      const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> =
        customSegments && customSegments.length > 0
          ? customSegments.map(seg => ({
              role: normalizePromptRole(seg.role),
              content: seg.content.trim(),
            }))
          : [{ role: 'system', content: TEMPLATE_ASSISTANT_SYSTEM_PROMPT }];

      const userContentParts: string[] = [
        'Current catalog schema:',
        buildCatalogSchemaSummary(catalog),
      ];
      if (options?.anchorSheetKey && options.anchorSheetKey.trim().length > 0) {
        userContentParts.push('', `Anchor sheet: ${options.anchorSheetKey.trim()}`);
      }
      userContentParts.push('', 'Requested change:', trimmedRequest);
      messages.push({ role: 'user', content: userContentParts.join('\n') });

      const completion = await this.aiGateway.complete({
        namespace: 'template-assistant',
        role: 'templateAssistant',
        presetId: options?.presetId,
        messages,
        signal,
      });

      const parsed = parseTemplateOperationsFromAiResponse(completion.content);
      if (parsed.error) {
        return {
          valid: false,
          operations: [],
          previewCatalog: null,
          errors: [parsed.error],
          warnings: [],
          baseCatalogFingerprint,
        };
      }
      return this.compileProposal(catalog, parsed.operations);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn('[TemplateAssistant] proposeChangesFromAi failed:', message);
      return {
        valid: false,
        operations: [],
        previewCatalog: null,
        errors: [message],
        warnings: [],
        baseCatalogFingerprint,
      };
    }
  }

  async applyCompiledProposal(
    result: TemplateProposalCompileResult,
    options?: { readonly expectedCatalogFingerprint?: string },
  ): Promise<{ ok: boolean; error?: string }> {
    if (!result.valid || !result.previewCatalog) {
      return {
        ok: false,
        error: result.errors[0] ?? 'Cannot apply invalid or empty template proposal.',
      };
    }
    if (!this.tableDomain) {
      return {
        ok: false,
        error: 'Table domain is not configured for Template Assistant.',
      };
    }

    const previewCatalog = result.previewCatalog;
    const currentCatalog = this.tableDomain.getCatalog();

    // Optimistic concurrency: never apply a stale preview over a schema
    // that changed after compilation.
    const resultFingerprint = (result as TemplateProposalCompileResultWithFingerprint).baseCatalogFingerprint;
    const expectedFingerprint = options?.expectedCatalogFingerprint ?? resultFingerprint;
    if (expectedFingerprint) {
      if (!currentCatalog) {
        return {
          ok: false,
          error: 'Table catalog changed since this proposal was compiled (catalog unavailable); please regenerate the proposal.',
        };
      }
      const currentFingerprint = computeCatalogFingerprint(currentCatalog);
      if (currentFingerprint !== expectedFingerprint) {
        return {
          ok: false,
          error: 'Table structure changed since this proposal was compiled; please regenerate the proposal instead of applying a stale preview.',
        };
      }
    }

    const previousSheets = new Map<string, TableSheet>();
    if (currentCatalog) {
      for (const { sheetKey, sheet } of getSortedSheets(currentCatalog)) {
        previousSheets.set(sheetKey, cloneSheetPreservingExtras(sheet));
      }
    }

    const previewEntries = getSortedSheets(previewCatalog);
    const previewKeySet = new Set(previewEntries.map(entry => entry.sheetKey));
    const keysToDrop: string[] = [];
    for (const prevKey of previousSheets.keys()) {
      if (!previewKeySet.has(prevKey)) {
        keysToDrop.push(prevKey);
      }
    }

    const sheetsToUpsert: Array<{ sheetKey: string; sheet: TableSheet }> = [];
    for (const { sheetKey, sheet } of previewEntries) {
      const prev = previousSheets.get(sheetKey);
      if (!prev || normalizeSheetSnapshotForDiff(prev) !== normalizeSheetSnapshotForDiff(sheet)) {
        sheetsToUpsert.push({ sheetKey, sheet: cloneSheetPreservingExtras(sheet) });
      }
    }

    const appliedDrops: string[] = [];
    const appliedUpserts: Array<{ sheetKey: string; existedBefore: boolean }> = [];

    try {
      for (const dropKey of keysToDrop) {
        await this.tableDomain.dropSheet(dropKey);
        appliedDrops.push(dropKey);
      }
      for (const { sheetKey, sheet } of sheetsToUpsert) {
        const existedBefore = previousSheets.has(sheetKey);
        await this.tableDomain.upsertSheet(sheetKey, sheet);
        appliedUpserts.push({ sheetKey, existedBefore });
      }
      return { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error('[TemplateAssistant] applyCompiledProposal failed; attempting rollback:', message);

      // Best-effort rollback in reverse order so catalog remains consistent.
      for (let i = appliedUpserts.length - 1; i >= 0; i -= 1) {
        const entry = appliedUpserts[i]!;
        try {
          if (entry.existedBefore) {
            const orig = previousSheets.get(entry.sheetKey);
            if (orig) await this.tableDomain.upsertSheet(entry.sheetKey, cloneSheetPreservingExtras(orig));
          } else {
            await this.tableDomain.dropSheet(entry.sheetKey);
          }
        } catch (rollbackErr) {
          this.logger.warn('[TemplateAssistant] Rollback upsert failed:', entry.sheetKey, rollbackErr);
        }
      }
      for (let i = appliedDrops.length - 1; i >= 0; i -= 1) {
        const droppedKey = appliedDrops[i]!;
        const orig = previousSheets.get(droppedKey);
        if (orig) {
          try {
            await this.tableDomain.upsertSheet(droppedKey, cloneSheetPreservingExtras(orig));
          } catch (rollbackErr) {
            this.logger.warn('[TemplateAssistant] Rollback drop failed:', droppedKey, rollbackErr);
          }
        }
      }

      return { ok: false, error: message };
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
  }
}

export function isRowIdRow(row: TableRow): boolean {
  return String(row[0] ?? '').trim().length > 0;
}
