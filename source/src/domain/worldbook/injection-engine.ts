/**
 * domain/worldbook/injection-engine.ts — Projects table sheets into worldbook
 * entries, allocates collision-free orders, and diff-syncs generated entries
 * without touching non-DB user entries.
 *
 * Zero global mutable state, zero legacy imports.
 */

import {
  NOOP_LOGGER,
  type IHostGateway,
  type Logger,
  type WorldbookEntryRecord,
} from '../../core/contracts';
import { parseDDLColumnComments } from '../../core/sql-ddl';
import {
  getSortedSheets,
  type PlacementConfig,
  type TableCatalog,
  type TableCellValue,
  type TableSheet,
} from '../../core/table-model';
import type { WorldbookSyncResult } from '../m4-contracts';
import { isDatabaseGeneratedEntry } from './comment-meta';

export interface WorldbookInjectionEngineDeps {
  readonly host: IHostGateway;
  readonly logger?: Logger;
}

export interface ProjectedSheetData {
  readonly sheetName: string;
  readonly headers: readonly string[];
  readonly rows: readonly (readonly TableCellValue[])[];
  readonly rowIds: readonly string[];
  readonly visibleColumnIndices: readonly number[];
}

export interface WorldbookEntryDraft {
  comment: string;
  content: string;
  keys: string[];
  secondaryKeys: string[];
  constant: boolean;
  enabled: boolean;
  selective: boolean;
  order: number;
  position: string | number;
  depth?: number;
  preventRecursion: boolean;
  excludeRecursion: boolean;
  raw: Record<string, unknown>;
}

const DEFAULT_ORDER = 10000;

function formatCell(value: TableCellValue | undefined): string {
  if (value === null || value === undefined) return '';
  return String(value);
}

function parseKeywords(raw: string): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，;；\n]/)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function buildEntryPrefix(isolationKey?: string): string {
  const normalized = (isolationKey ?? '').trim();
  return normalized ? `TavernDB-ACU-${normalized}-` : 'TavernDB-ACU-';
}

function renderMarkdownTable(headers: readonly string[], rows: readonly (readonly TableCellValue[])[]): string {
  if (headers.length === 0) return '';
  const headerLine = `| ${headers.join(' | ')} |`;
  const sepLine = `| ${headers.map(() => '---').join(' | ')} |`;
  if (rows.length === 0) {
    return `${headerLine}\n${sepLine}`;
  }
  const bodyLines = rows.map(row => `| ${headers.map((_, idx) => formatCell(row[idx])).join(' | ')} |`);
  return [headerLine, sepLine, ...bodyLines].join('\n');
}

function renderRowDetail(headers: readonly string[], row: readonly TableCellValue[]): string {
  return headers
    .map((header, idx) => `${header}: ${formatCell(row[idx])}`)
    .join('\n');
}

function applyTemplate(
  template: string,
  vars: Readonly<Record<string, string>>,
): string {
  return template.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (match, rawKey: string) => {
    const key = rawKey.trim();
    return Object.prototype.hasOwnProperty.call(vars, key) ? (vars[key] ?? '') : match;
  });
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function normalizePlacement(placement: PlacementConfig): {
  position: string;
  depth: number;
  order: number;
} {
  return {
    position: placement.position || 'at_depth_as_system',
    depth: Number.isFinite(placement.depth) ? placement.depth : 2,
    order: Number.isFinite(placement.order) ? Math.floor(placement.order) : DEFAULT_ORDER,
  };
}

function hasEntryChanged(existing: WorldbookEntryRecord, desired: WorldbookEntryDraft): boolean {
  if (existing.content !== desired.content) return true;
  if (!arraysEqual(existing.keys, desired.keys)) return true;
  if (!arraysEqual(existing.secondaryKeys, desired.secondaryKeys)) return true;
  if (existing.constant !== desired.constant) return true;
  if (existing.enabled !== desired.enabled) return true;
  if (existing.selective !== desired.selective) return true;
  if (existing.order !== desired.order) return true;
  if (existing.position !== desired.position) return true;
  if (existing.depth !== desired.depth) return true;
  if (Boolean(existing.preventRecursion) !== desired.preventRecursion) return true;
  if (Boolean(existing.excludeRecursion) !== desired.excludeRecursion) return true;
  return false;
}

export class WorldbookInjectionEngine {
  private readonly host: IHostGateway;
  private readonly logger: Logger;

  constructor(deps: WorldbookInjectionEngineDeps) {
    this.host = deps.host;
    this.logger = deps.logger ?? NOOP_LOGGER;
  }

  /**
   * Projects a sheet for worldbook output: skips `row_id` (column 0) and removes
   * any columns listed in `sheet.sourceData.hiddenPhysicalColumns` (matching
   * either header name directly or DDL-mapped physical column name).
   */
  projectSheetForWorldbook(sheet: TableSheet): ProjectedSheetData {
    const headerRow = sheet.content[0] ?? [];
    const hiddenSet = new Set<string>(
      (sheet.sourceData.hiddenPhysicalColumns ?? []).map(col => col.trim()).filter(Boolean),
    );

    // Build displayName -> physicalName lookup if DDL is present.
    const displayToPhysical = new Map<string, string>();
    const ddl = sheet.sourceData.ddl?.trim();
    if (ddl && hiddenSet.size > 0) {
      const comments = parseDDLColumnComments(ddl);
      for (const [physicalName, displayName] of comments.entries()) {
        if (displayName) {
          displayToPhysical.set(displayName.trim(), physicalName.trim());
        }
      }
    }

    const visibleColumnIndices: number[] = [];
    const headers: string[] = [];

    for (let colIdx = 1; colIdx < headerRow.length; colIdx += 1) {
      const header = formatCell(headerRow[colIdx]).trim();
      if (!header || header === 'row_id') continue;
      if (hiddenSet.has(header)) continue;
      const mappedPhysical = displayToPhysical.get(header);
      if (mappedPhysical && hiddenSet.has(mappedPhysical)) continue;

      visibleColumnIndices.push(colIdx);
      headers.push(header);
    }

    const rows: TableCellValue[][] = [];
    const rowIds: string[] = [];

    for (let r = 1; r < sheet.content.length; r += 1) {
      const sourceRow = sheet.content[r];
      if (!sourceRow) continue;
      const rowIdRaw = sourceRow[0];
      rowIds.push(rowIdRaw !== null && rowIdRaw !== undefined && String(rowIdRaw).trim() !== '' ? String(rowIdRaw) : String(r));
      rows.push(visibleColumnIndices.map(idx => sourceRow[idx] ?? null));
    }

    return {
      sheetName: sheet.name,
      headers,
      rows,
      rowIds,
      visibleColumnIndices,
    };
  }

  /**
   * Renders desired worldbook entry drafts for a single sheet according to its
   * `exportConfig`.
   */
  renderSheetEntries(sheet: TableSheet, isolationKey?: string): WorldbookEntryDraft[] {
    const cfg = sheet.exportConfig;
    if (!cfg.enabled || cfg.injectIntoWorldbook === false) {
      return [];
    }

    const projected = this.projectSheetForWorldbook(sheet);
    const prefix = buildEntryPrefix(isolationKey);
    const normalizedIso = (isolationKey ?? '').trim();
    const baseEntryName = cfg.entryName.trim() || sheet.name;
    const configuredKeywords = parseKeywords(cfg.keywords);
    const entryType = cfg.entryType.trim().toLowerCase();
    const constant = entryType !== 'keyword' && entryType !== 'selective';
    const selective = entryType === 'selective';
    const preventRecursion = Boolean(cfg.preventRecursion);
    const mainPlacement = normalizePlacement(cfg.entryPlacement);
    const template = cfg.injectionTemplate.trim();

    const drafts: WorldbookEntryDraft[] = [];

    if (cfg.splitByRow) {
      const usedRowLabels = new Set<string>();
      for (let i = 0; i < projected.rows.length; i += 1) {
        const row = projected.rows[i]!;
        const rowId = projected.rowIds[i] ?? String(i + 1);
        const firstCell = formatCell(row[0]).trim();
        let rowLabel = firstCell || rowId;
        if (usedRowLabels.has(rowLabel)) {
          rowLabel = `${rowLabel}-${rowId}`;
        }
        usedRowLabels.add(rowLabel);

        const defaultContent = renderRowDetail(projected.headers, row);
        let content = defaultContent;
        if (template) {
          const vars: Record<string, string> = {
            sheetName: sheet.name,
            entryName: baseEntryName,
            rowId,
            headers: projected.headers.join(' | '),
            row: defaultContent,
            content: defaultContent,
            table: renderMarkdownTable(projected.headers, [row]),
          };
          for (let c = 0; c < projected.headers.length; c += 1) {
            const colName = projected.headers[c]!;
            vars[colName] = formatCell(row[c]);
          }
          content = applyTemplate(template, vars);
        }

        const keys = !constant && configuredKeywords.length === 0 && firstCell
          ? [firstCell]
          : configuredKeywords.slice();

        drafts.push({
          comment: `${prefix}${baseEntryName}-${rowLabel}`,
          content,
          keys,
          secondaryKeys: [],
          constant,
          enabled: true,
          selective,
          order: mainPlacement.order + i,
          position: mainPlacement.position,
          depth: mainPlacement.depth,
          preventRecursion,
          excludeRecursion: preventRecursion,
          raw: {
            udbManaged: true,
            udbRole: 'row',
            udbSheetUid: sheet.uid,
            udbSheetName: sheet.name,
            udbIsolationKey: normalizedIso,
            udbRowId: rowId,
          },
        });
      }
    } else {
      const tableText = renderMarkdownTable(projected.headers, projected.rows);
      const content = template
        ? applyTemplate(template, {
            sheetName: sheet.name,
            entryName: baseEntryName,
            headers: projected.headers.join(' | '),
            table: tableText,
            content: tableText,
          })
        : tableText;

      drafts.push({
        comment: `${prefix}${baseEntryName}`,
        content,
        keys: configuredKeywords.slice(),
        secondaryKeys: [],
        constant,
        enabled: true,
        selective,
        order: mainPlacement.order,
        position: mainPlacement.position,
        depth: mainPlacement.depth,
        preventRecursion,
        excludeRecursion: preventRecursion,
        raw: {
          udbManaged: true,
          udbRole: 'table',
          udbSheetUid: sheet.uid,
          udbSheetName: sheet.name,
          udbIsolationKey: normalizedIso,
        },
      });
    }

    if (cfg.extraIndexEnabled) {
      const indexEntryName = cfg.extraIndexEntryName.trim() || `${baseEntryName}-索引`;
      const requestedCols = cfg.extraIndexColumns
        .map(c => c.trim())
        .filter(c => c.length > 0 && c !== 'row_id');

      const indexIndices: number[] = [];
      const indexHeaders: string[] = [];

      if (requestedCols.length > 0) {
        const headerToIdx = new Map<string, number>();
        for (let i = 0; i < projected.headers.length; i += 1) {
          headerToIdx.set(projected.headers[i]!, i);
        }
        for (const col of requestedCols) {
          const idx = headerToIdx.get(col);
          if (idx !== undefined) {
            indexIndices.push(idx);
            indexHeaders.push(col);
          }
        }
      } else {
        for (let i = 0; i < projected.headers.length; i += 1) {
          indexIndices.push(i);
          indexHeaders.push(projected.headers[i]!);
        }
      }

      if (indexHeaders.length > 0) {
        const indexRows = projected.rows.map(row => indexIndices.map(idx => row[idx] ?? null));
        const indexTable = renderMarkdownTable(indexHeaders, indexRows);
        const indexTemplate = cfg.extraIndexInjectionTemplate.trim();
        const indexContent = indexTemplate
          ? applyTemplate(indexTemplate, {
              sheetName: sheet.name,
              entryName: indexEntryName,
              headers: indexHeaders.join(' | '),
              table: indexTable,
              content: indexTable,
            })
          : indexTable;
        const indexPlacement = normalizePlacement(cfg.extraIndexPlacement);

        drafts.push({
          comment: `${prefix}${indexEntryName}`,
          content: indexContent,
          keys: [],
          secondaryKeys: [],
          constant: true,
          enabled: true,
          selective: false,
          order: indexPlacement.order,
          position: indexPlacement.position,
          depth: indexPlacement.depth,
          preventRecursion,
          excludeRecursion: preventRecursion,
          raw: {
            udbManaged: true,
            udbRole: 'extra_index',
            udbSheetUid: sheet.uid,
            udbSheetName: sheet.name,
            udbIsolationKey: normalizedIso,
          },
        });
      }
    }

    return drafts;
  }

  /**
   * Allocates the first unused integer order >= `preferred`, reserving it in `usedOrders`.
   */
  allocOrder(usedOrders: Set<number>, preferred: number): number {
    let candidate = Number.isFinite(preferred) ? Math.floor(preferred) : DEFAULT_ORDER;
    while (usedOrders.has(candidate)) {
      candidate += 1;
    }
    usedOrders.add(candidate);
    return candidate;
  }

  /**
   * Allocates a contiguous unused block of `count` integer orders starting at or
   * after `preferredStart`, reserving the full block in `usedOrders`.
   */
  allocConsecutiveOrderBlock(usedOrders: Set<number>, preferredStart: number, count: number): number {
    const startBase = Number.isFinite(preferredStart) ? Math.floor(preferredStart) : DEFAULT_ORDER;
    const blockSize = Math.max(0, Math.floor(count));
    if (blockSize === 0) return startBase;

    let start = startBase;
    while (true) {
      let conflict = false;
      for (let offset = 0; offset < blockSize; offset += 1) {
        if (usedOrders.has(start + offset)) {
          conflict = true;
          start += offset + 1;
          break;
        }
      }
      if (!conflict) {
        for (let offset = 0; offset < blockSize; offset += 1) {
          usedOrders.add(start + offset);
        }
        return start;
      }
    }
  }

  /**
   * Diff-syncs all exportable sheets in `catalog` into `targetBook`.
   * Creates missing entries, updates changed entries, deletes stale DB-generated
   * entries in the same isolation scope, and never touches non-DB user entries.
   */
  async syncCatalogToWorldbook(
    catalog: TableCatalog,
    targetBook: string,
    options?: { isolationKey?: string; suppressInGreeting?: boolean },
  ): Promise<WorldbookSyncResult> {
    if (!this.host.isWorldbookAvailable()) {
      return {
        ok: false,
        targetBook,
        created: 0,
        updated: 0,
        deleted: 0,
        skippedReason: 'worldbook_unavailable',
      };
    }

    const rawBookName = await this.host.resolveRawWorldbookName(targetBook);
    if (!rawBookName) {
      return {
        ok: false,
        targetBook,
        created: 0,
        updated: 0,
        deleted: 0,
        skippedReason: 'worldbook_not_found',
      };
    }

    const isolationKey = options?.isolationKey;
    const suppressInGreeting = Boolean(options?.suppressInGreeting);

    const existingEntries = await this.host.getWorldbookEntries(rawBookName);
    const managedByComment = new Map<string, WorldbookEntryRecord>();
    const staleManagedEntries: WorldbookEntryRecord[] = [];
    const usedOrders = new Set<number>();

    for (const entry of existingEntries) {
      if (isDatabaseGeneratedEntry(entry, isolationKey)) {
        if (!managedByComment.has(entry.comment)) {
          managedByComment.set(entry.comment, entry);
        } else {
          // Duplicate managed entry with identical comment -> treat as stale.
          staleManagedEntries.push(entry);
        }
      } else if (Number.isFinite(entry.order)) {
        usedOrders.add(Math.floor(entry.order));
      }
    }

    const desiredEntries: WorldbookEntryDraft[] = [];
    for (const { sheet } of getSortedSheets(catalog)) {
      const sheetDrafts = this.renderSheetEntries(sheet, isolationKey);
      if (sheetDrafts.length === 0) continue;

      const rowDrafts = sheetDrafts.filter(d => d.raw.udbRole === 'row');
      const otherDrafts = sheetDrafts.filter(d => d.raw.udbRole !== 'row');

      if (rowDrafts.length > 0) {
        const preferredStart = rowDrafts[0]!.order;
        const blockStart = this.allocConsecutiveOrderBlock(usedOrders, preferredStart, rowDrafts.length);
        for (let i = 0; i < rowDrafts.length; i += 1) {
          const draft = rowDrafts[i]!;
          draft.order = blockStart + i;
          if (suppressInGreeting) draft.enabled = false;
          desiredEntries.push(draft);
        }
      }

      for (const draft of otherDrafts) {
        draft.order = this.allocOrder(usedOrders, draft.order);
        if (suppressInGreeting) draft.enabled = false;
        desiredEntries.push(draft);
      }
    }

    const seenDesiredComments = new Set<string>();
    const toUpdate: WorldbookEntryRecord[] = [];
    const toCreate: WorldbookEntryDraft[] = [];
    const toDelete: (number | string)[] = staleManagedEntries.map(e => e.uid);

    for (const draft of desiredEntries) {
      if (seenDesiredComments.has(draft.comment)) continue;
      seenDesiredComments.add(draft.comment);

      const existing = managedByComment.get(draft.comment);
      if (existing) {
        if (hasEntryChanged(existing, draft)) {
          toUpdate.push({
            ...existing,
            content: draft.content,
            keys: draft.keys.slice(),
            secondaryKeys: draft.secondaryKeys.slice(),
            constant: draft.constant,
            enabled: draft.enabled,
            selective: draft.selective,
            order: draft.order,
            position: draft.position,
            depth: draft.depth,
            preventRecursion: draft.preventRecursion,
            excludeRecursion: draft.excludeRecursion,
            raw: { ...(existing.raw ?? {}), ...draft.raw },
          });
        }
      } else {
        toCreate.push(draft);
      }
    }

    for (const [comment, existing] of managedByComment.entries()) {
      if (!seenDesiredComments.has(comment)) {
        toDelete.push(existing.uid);
      }
    }

    let ok = true;
    if (toUpdate.length > 0) {
      const updatedOk = await this.host.setWorldbookEntries(rawBookName, toUpdate);
      if (!updatedOk) {
        ok = false;
        this.logger.warn('[worldbook] Failed updating generated entries in', rawBookName);
      }
    }
    if (toCreate.length > 0) {
      const createdOk = await this.host.createWorldbookEntries(rawBookName, toCreate);
      if (!createdOk) {
        ok = false;
        this.logger.warn('[worldbook] Failed creating generated entries in', rawBookName);
      }
    }
    if (toDelete.length > 0) {
      const deletedOk = await this.host.deleteWorldbookEntries(rawBookName, toDelete);
      if (!deletedOk) {
        ok = false;
        this.logger.warn('[worldbook] Failed deleting stale generated entries in', rawBookName);
      }
    }

    return {
      ok,
      targetBook: rawBookName,
      created: toCreate.length,
      updated: toUpdate.length,
      deleted: toDelete.length,
    };
  }

  /**
   * Deletes all DB-generated entries (optionally scoped to `isolationKey`) from
   * `targetBook`, leaving non-DB user entries untouched.
   */
  async deleteAllGeneratedEntries(targetBook: string, isolationKey?: string): Promise<number> {
    if (!this.host.isWorldbookAvailable()) return 0;

    const rawBookName = await this.host.resolveRawWorldbookName(targetBook);
    if (!rawBookName) return 0;

    const entries = await this.host.getWorldbookEntries(rawBookName);
    const uids = entries
      .filter(entry => isDatabaseGeneratedEntry(entry, isolationKey))
      .map(entry => entry.uid);

    if (uids.length === 0) return 0;

    const ok = await this.host.deleteWorldbookEntries(rawBookName, uids);
    if (!ok) {
      this.logger.warn('[worldbook] Failed deleting generated entries in', rawBookName);
      return 0;
    }
    return uids.length;
  }
}
