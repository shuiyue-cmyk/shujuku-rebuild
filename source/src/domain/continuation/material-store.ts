/**
 * domain/continuation/material-store.ts — Instance-scoped continuation material
 * store isolated per `chatId`, placeholder resolver, and read-only table catalog formatter.
 *
 * Zero global mutable state, zero side-effect imports, zero `any`.
 */

import { getSortedSheets, type TableCatalog, type TableCellValue } from '../../core/table-model';
import type { ContinuationMaterial } from '../m5-contracts';

export interface MaterialModuleStatus {
  readonly moduleKey: string;
  readonly count: number;
  readonly complete: boolean;
}

export interface FormatCatalogSummaryOptions {
  readonly maxRowsPerSheet?: number;
  readonly maxCellChars?: number;
  readonly maxTotalChars?: number;
}

const DEFAULT_CHAT_SCOPE = '__default__';
const DEFAULT_MAX_ROWS_PER_SHEET = 10;
const DEFAULT_MAX_CELL_CHARS = 80;
const DEFAULT_MAX_TOTAL_CHARS = 4000;

const PLACEHOLDER_PATTERN = /\{\{\s*([^{}]+?)\s*\}\}/g;
const MATERIAL_PREFIX = 'material:';

function normalizeChatScope(chatId?: string | null): string {
  const trimmed = typeof chatId === 'string' ? chatId.trim() : '';
  return trimmed || DEFAULT_CHAT_SCOPE;
}

function cloneMaterial(material: ContinuationMaterial): ContinuationMaterial {
  return {
    id: material.id,
    moduleKey: material.moduleKey,
    title: material.title,
    content: material.content,
    updatedAt: material.updatedAt,
  };
}

function formatCellValue(value: TableCellValue | undefined, maxChars: number): string {
  if (value === null || value === undefined) {
    return '';
  }
  const text = String(value).replace(/\s+/g, ' ').trim();
  if (text.length <= maxChars) {
    return text;
  }
  if (maxChars <= 3) {
    return text.slice(0, Math.max(0, maxChars));
  }
  return `${text.slice(0, maxChars - 3)}...`;
}

function formatMaterialEntry(material: ContinuationMaterial): string {
  const title = material.title.trim();
  const content = material.content.trim();
  if (title.length > 0 && content.length > 0) {
    return `### ${title}\n${content}`;
  }
  return content || title;
}

/**
 * Formats a read-only compact summary of a `TableCatalog` for inclusion in
 * smart continuation prompts. Never mutates `catalog`.
 */
export function formatReadOnlyCatalogSummary(
  catalog: TableCatalog | null | undefined,
  options?: FormatCatalogSummaryOptions,
): string {
  if (!catalog) {
    return '';
  }

  const sheets = getSortedSheets(catalog);
  if (sheets.length === 0) {
    return '';
  }

  const maxRows = Math.max(0, Math.floor(options?.maxRowsPerSheet ?? DEFAULT_MAX_ROWS_PER_SHEET));
  const maxCellChars = Math.max(1, Math.floor(options?.maxCellChars ?? DEFAULT_MAX_CELL_CHARS));
  const maxTotalChars = Math.max(64, Math.floor(options?.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS));

  const lines: string[] = ['[Read-Only Table Catalog]'];
  let totalChars = lines[0]!.length;

  const pushLine = (line: string): boolean => {
    const nextLength = totalChars + 1 + line.length;
    if (nextLength > maxTotalChars) {
      return false;
    }
    lines.push(line);
    totalChars = nextLength;
    return true;
  };

  for (const { sheetKey, sheet } of sheets) {
    const headerRow = sheet.content[0];
    const dataRows = sheet.content.slice(1);
    const headers = headerRow
      ? headerRow.map((cell, idx) => {
          const text = formatCellValue(cell, maxCellChars);
          return text.length > 0 ? text : `col_${idx}`;
        })
      : [];

    const sheetHeader = headers.length > 0
      ? `- ${sheet.name} (${sheetKey}, rows=${dataRows.length}): [${headers.join(' | ')}]`
      : `- ${sheet.name} (${sheetKey}, rows=${dataRows.length})`;

    if (!pushLine(sheetHeader)) {
      break;
    }

    const sampleCount = Math.min(dataRows.length, maxRows);
    let truncatedByBudget = false;
    for (let i = 0; i < sampleCount; i += 1) {
      const row = dataRows[i];
      if (!row) continue;
      const renderedCells = row.map((cell) => formatCellValue(cell, maxCellChars));
      if (!pushLine(`  * ${renderedCells.join(' | ')}`)) {
        truncatedByBudget = true;
        break;
      }
    }

    if (truncatedByBudget) {
      break;
    }
    if (dataRows.length > sampleCount) {
      if (!pushLine(`  * ... (${dataRows.length - sampleCount} more rows)`)) {
        break;
      }
    }
  }

  return lines.join('\n');
}

/**
 * Instance-scoped store managing `ContinuationMaterial` entries isolated by `chatId`.
 */
export class ContinuationMaterialStore {
  private activeChatScope: string = DEFAULT_CHAT_SCOPE;
  private readonly materialsByChat = new Map<string, Map<string, ContinuationMaterial>>();

  private getScopeMap(chatId?: string | null, createIfMissing = false): Map<string, ContinuationMaterial> | undefined {
    const scope = chatId === undefined ? this.activeChatScope : normalizeChatScope(chatId);
    let map = this.materialsByChat.get(scope);
    if (!map && createIfMissing) {
      map = new Map<string, ContinuationMaterial>();
      this.materialsByChat.set(scope, map);
    }
    return map;
  }

  setActiveChat(chatId?: string | null): void {
    this.activeChatScope = normalizeChatScope(chatId);
  }

  getActiveChat(): string {
    return this.activeChatScope;
  }

  upsert(material: ContinuationMaterial, chatId?: string | null): void {
    const id = material.id.trim();
    if (id.length === 0) {
      throw new Error('Continuation material id must be a non-empty string');
    }
    const moduleKey = material.moduleKey.trim();
    if (moduleKey.length === 0) {
      throw new Error('Continuation material moduleKey must be a non-empty string');
    }

    const map = this.getScopeMap(chatId, true)!;
    map.set(
      id,
      cloneMaterial({
        id,
        moduleKey,
        title: material.title,
        content: material.content,
        updatedAt: material.updatedAt,
      }),
    );
  }

  remove(id: string, chatId?: string | null): boolean {
    const map = this.getScopeMap(chatId, false);
    return map ? map.delete(id) : false;
  }

  get(id: string, chatId?: string | null): ContinuationMaterial | null {
    const map = this.getScopeMap(chatId, false);
    const entry = map?.get(id);
    return entry ? cloneMaterial(entry) : null;
  }

  list(moduleKey?: string, chatId?: string | null): readonly ContinuationMaterial[] {
    const map = this.getScopeMap(chatId, false);
    if (!map) return [];
    const filterKey = moduleKey !== undefined ? moduleKey.trim() : undefined;
    const result: ContinuationMaterial[] = [];

    for (const entry of map.values()) {
      if (filterKey === undefined || entry.moduleKey === filterKey) {
        result.push(cloneMaterial(entry));
      }
    }

    result.sort((a, b) => {
      const timeDiff = a.updatedAt - b.updatedAt;
      if (timeDiff !== 0) {
        return timeDiff;
      }
      return a.id.localeCompare(b.id);
    });

    return result;
  }

  exportSnapshot(chatId?: string | null): ContinuationMaterial[] {
    return this.list(undefined, chatId).map(cloneMaterial);
  }

  importSnapshot(chatId: string | null | undefined, materials: readonly ContinuationMaterial[]): void {
    const scope = normalizeChatScope(chatId);
    const nextMap = new Map<string, ContinuationMaterial>();
    for (const item of materials) {
      if (!item || typeof item.id !== 'string' || !item.id.trim()) continue;
      if (typeof item.moduleKey !== 'string' || !item.moduleKey.trim()) continue;
      nextMap.set(item.id.trim(), cloneMaterial({
        ...item,
        id: item.id.trim(),
        moduleKey: item.moduleKey.trim(),
      }));
    }
    this.materialsByChat.set(scope, nextMap);
  }

  clear(chatId?: string | null): void {
    if (chatId !== undefined) {
      this.materialsByChat.delete(normalizeChatScope(chatId));
      return;
    }
    this.materialsByChat.clear();
  }

  getModuleCompletionStatus(
    requiredModules: readonly string[],
    chatId?: string | null,
  ): readonly MaterialModuleStatus[] {
    const seen = new Set<string>();
    const statuses: MaterialModuleStatus[] = [];

    for (const rawKey of requiredModules) {
      const moduleKey = rawKey.trim();
      if (moduleKey.length === 0 || seen.has(moduleKey)) {
        continue;
      }
      seen.add(moduleKey);

      const entries = this.list(moduleKey, chatId);
      const complete = entries.some((entry) => entry.content.trim().length > 0);
      statuses.push({
        moduleKey,
        count: entries.length,
        complete,
      });
    }

    return statuses;
  }

  resolvePlaceholders(
    template: string,
    extras?: Readonly<Record<string, string>>,
    chatId?: string | null,
  ): string {
    return template.replace(PLACEHOLDER_PATTERN, (fullMatch, rawToken: string) => {
      const token = rawToken.trim();
      if (token.startsWith(MATERIAL_PREFIX)) {
        const moduleKey = token.slice(MATERIAL_PREFIX.length).trim();
        if (moduleKey.length === 0) {
          return fullMatch;
        }
        const entries = this.list(moduleKey, chatId);
        if (entries.length === 0) {
          return '';
        }
        return entries
          .map(formatMaterialEntry)
          .filter((part) => part.length > 0)
          .join('\n\n');
      }

      if (extras && Object.prototype.hasOwnProperty.call(extras, token)) {
        return extras[token] ?? '';
      }

      return fullMatch;
    });
  }

  formatReadOnlyCatalogSummary(
    catalog: TableCatalog | null | undefined,
    options?: FormatCatalogSummaryOptions,
  ): string {
    return formatReadOnlyCatalogSummary(catalog, options);
  }
}
