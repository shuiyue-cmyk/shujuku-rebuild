/**
 * domain/continuation/material-store.ts — Instance-scoped continuation material
 * store isolated per `chatId`, placeholder resolver, and read-only table catalog formatter.
 *
 * Zero global mutable state, zero side-effect imports, zero `any`.
 */

import { getSortedSheets, type TableCatalog, type TableCellValue } from '../../core/table-model';
import type { ContinuationMaterial } from '../m5-contracts';
import {
  searchContinuationCorpus,
  type CorpusMaterial,
  type ContinuationSearchResult,
  type SearchContinuationCorpusOptions,
} from './agent/sql-write-transaction';

export interface MaterialModuleStatus {
  readonly moduleKey: string;
  readonly count: number;
  readonly complete: boolean;
}

export interface ContinuationContextRule {
  readonly start: string;
  readonly end: string;
}

export type ContinuationMaterialModuleCompletionState =
  | 'complete_changed'
  | 'complete_no_change'
  | 'pending'
  | 'legacy_unknown';

export interface ContinuationMaterialCompletionSnapshot {
  readonly state: 'complete_changed' | 'complete_no_change' | 'partial' | 'legacy_unknown';
  readonly modules: Readonly<Record<string, ContinuationMaterialModuleCompletionState>>;
}

export interface ContinuationPendingFixSnapshotItem {
  readonly module: string;
  readonly attempts: number;
  readonly violations: readonly { readonly message: string }[];
  readonly lastError: string;
  readonly firstFailedAtIndex: number;
}

export interface ContinuationMaterialSnapshot {
  readonly materials: readonly ContinuationMaterial[];
  readonly materialCompletion: ContinuationMaterialCompletionSnapshot;
  readonly pendingFixes: readonly ContinuationPendingFixSnapshotItem[];
  readonly revisions: Readonly<Record<string, number>>;
}

/**
 * Parses structured material content. An empty JSON array (`"[]"`) is NOT
 * complete — it carries no records, so repair must still fill the module.
 */
export function isContinuationMaterialContentComplete(content: string): boolean {
  const trimmed = String(content ?? '').trim();
  if (!trimmed) return false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed.some((record) => hasMeaningfulValue(record));
    }
    return hasMeaningfulValue(parsed);
  } catch {
    return trimmed.length > 0;
  }
}

function hasMeaningfulValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'number' || typeof value === 'boolean') return true;
  if (Array.isArray(value)) return value.some(hasMeaningfulValue);
  if (typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some(hasMeaningfulValue);
  }
  return false;
}

function extractMarkedSegments(text: string, start: string, end: string): string[] {
  const segments: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const startIdx = start ? text.indexOf(start, cursor) : -1;
    if (startIdx < 0) break;
    const contentStart = startIdx + start.length;
    const endIdx = end ? text.indexOf(end, contentStart) : -1;
    if (endIdx < 0) {
      segments.push(text.slice(contentStart));
      break;
    }
    segments.push(text.slice(contentStart, endIdx));
    cursor = endIdx + end.length;
  }
  return segments;
}

/** Applies extract rules (keep only marked segments) then exclude rules (drop marked segments). */
export function applyContinuationContextRules(
  text: string,
  extractRules: readonly ContinuationContextRule[],
  excludeRules: readonly ContinuationContextRule[],
): string {
  let result = text;
  const extractable = extractRules.filter((rule) => rule.start.trim().length > 0);
  if (extractable.length > 0) {
    const segments: string[] = [];
    for (const rule of extractable) {
      segments.push(...extractMarkedSegments(result, rule.start, rule.end));
    }
    result = segments.join('\n');
  }
  for (const rule of excludeRules) {
    if (!rule.start.trim()) continue;
    // Rebuild by cutting marked spans out directly.
    let rebuilt = '';
    let cursor = 0;
    let guard = 0;
    while (cursor < result.length && guard < 1000) {
      guard += 1;
      const startIdx = result.indexOf(rule.start, cursor);
      if (startIdx < 0) {
        rebuilt += result.slice(cursor);
        break;
      }
      rebuilt += result.slice(cursor, startIdx);
      const contentStart = startIdx + rule.start.length;
      const endIdx = rule.end ? result.indexOf(rule.end, contentStart) : -1;
      if (endIdx < 0) {
        cursor = result.length;
        break;
      }
      cursor = endIdx + rule.end.length;
    }
    result = rebuilt;
  }
  return result;
}

function normalizeContinuationContextRuleLists(
  rulesOrExtract: readonly ContinuationContextRule[] | ContinuationContextRulesOptions,
  excludeRulesArg: readonly ContinuationContextRule[],
): { readonly extractRules: readonly ContinuationContextRule[]; readonly excludeRules: readonly ContinuationContextRule[] } {
  if (Array.isArray(rulesOrExtract)) {
    return { extractRules: rulesOrExtract, excludeRules: excludeRulesArg };
  }
  const options = rulesOrExtract as ContinuationContextRulesOptions;
  return {
    extractRules: options.extractRules ?? options.contextExtractRules ?? [],
    excludeRules: options.excludeRules ?? options.contextExcludeRules ?? [],
  };
}

/** Rules bundle accepted by {@link applyContinuationContextRulesToTexts} (settings names included). */
export interface ContinuationContextRulesOptions {
  readonly extractRules?: readonly ContinuationContextRule[];
  readonly excludeRules?: readonly ContinuationContextRule[];
  readonly contextExtractRules?: readonly ContinuationContextRule[];
  readonly contextExcludeRules?: readonly ContinuationContextRule[];
}

/**
 * Applies continuation `contextExtractRules` / `contextExcludeRules` to every
 * string field of a text carrier (CT-30) — not just material blocks, but also
 * story prose (`storyText`/`storyProse`/`storyTail`) and worldbook scan text
 * (`worldbookText`/`worldbookScanText`). Non-string fields pass through
 * untouched and the input object is never mutated.
 */
export function applyContinuationContextRulesToTexts<T extends object>(
  texts: T,
  rulesOrExtract: readonly ContinuationContextRule[] | ContinuationContextRulesOptions = [],
  excludeRulesArg: readonly ContinuationContextRule[] = [],
): T {
  if (texts === null || typeof texts !== 'object') return texts;
  const { extractRules, excludeRules } = normalizeContinuationContextRuleLists(rulesOrExtract, excludeRulesArg);
  if (extractRules.length === 0 && excludeRules.length === 0) return texts;
  const source: Record<string, unknown> = texts as Record<string, unknown>;
  const out: Record<string, unknown> = { ...source };
  for (const key of Object.keys(out)) {
    const value: unknown = out[key];
    if (typeof value === 'string') {
      out[key] = applyContinuationContextRules(value, extractRules, excludeRules);
    }
  }
  return out as T;
}

/** Alias emphasizing the story-prose + worldbook-scan use case (CT-30). */
export const applyContinuationContextRulesToStoryProseAndWorldbook: typeof applyContinuationContextRulesToTexts =
  applyContinuationContextRulesToTexts;

/** Alias of {@link applyContinuationContextRulesToTexts}. */
export const applyContextRulesToContinuationTexts: typeof applyContinuationContextRulesToTexts =
  applyContinuationContextRulesToTexts;

/** Applies context rules to a list of texts (e.g. per-floor story prose), preserving order. */
export function applyContinuationContextRulesToTextList(
  texts: readonly string[],
  rulesOrExtract: readonly ContinuationContextRule[] | ContinuationContextRulesOptions = [],
  excludeRulesArg: readonly ContinuationContextRule[] = [],
): string[] {
  const { extractRules, excludeRules } = normalizeContinuationContextRuleLists(rulesOrExtract, excludeRulesArg);
  return texts.map((text: string): string => applyContinuationContextRules(text, extractRules, excludeRules));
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
  private readonly revisionsByChat = new Map<string, Map<string, number>>();

  private bumpRevision(scope: string, moduleKey: string): void {
    let map = this.revisionsByChat.get(scope);
    if (!map) {
      map = new Map<string, number>();
      this.revisionsByChat.set(scope, map);
    }
    map.set(moduleKey, (map.get(moduleKey) ?? 0) + 1);
  }

  getModuleRevision(moduleKey: string, chatId?: string | null): number {
    const scope = chatId === undefined ? this.activeChatScope : normalizeChatScope(chatId);
    return this.revisionsByChat.get(scope)?.get(moduleKey.trim()) ?? 0;
  }

  getRevisions(chatId?: string | null): Readonly<Record<string, number>> {
    const scope = chatId === undefined ? this.activeChatScope : normalizeChatScope(chatId);
    const out: Record<string, number> = {};
    const map = this.revisionsByChat.get(scope);
    if (map) {
      for (const [key, value] of map.entries()) out[key] = value;
    }
    return out;
  }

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
    // Canonical `module:<key>` writes supersede legacy `repair_*` text records
    // for the same module so structured and free-text records never mix.
    if (id === `module:${moduleKey}`) {
      for (const existingId of Array.from(map.keys())) {
        if (existingId !== id && existingId.startsWith('repair_')) {
          const existing = map.get(existingId);
          if (existing && existing.moduleKey === moduleKey) map.delete(existingId);
        }
      }
    }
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
    this.bumpRevision(chatId === undefined ? this.activeChatScope : normalizeChatScope(chatId), moduleKey);
  }

  /** Replaces every record of a module with a single canonical record and bumps its revision. */
  replaceModuleMaterials(material: ContinuationMaterial, chatId?: string | null): void {
    const id = material.id.trim();
    const moduleKey = material.moduleKey.trim();
    if (!id || !moduleKey) {
      throw new Error('Continuation material id/moduleKey must be non-empty');
    }
    const map = this.getScopeMap(chatId, true)!;
    for (const [existingId, existing] of Array.from(map.entries())) {
      if (existing.moduleKey === moduleKey && existingId !== id) map.delete(existingId);
    }
    this.upsert(material, chatId);
  }

  removeByModule(moduleKey: string, chatId?: string | null): number {
    const map = this.getScopeMap(chatId, false);
    if (!map) return 0;
    const key = moduleKey.trim();
    let removed = 0;
    for (const [id, entry] of Array.from(map.entries())) {
      if (entry.moduleKey === key) {
        map.delete(id);
        removed += 1;
      }
    }
    if (removed > 0) {
      this.bumpRevision(chatId === undefined ? this.activeChatScope : normalizeChatScope(chatId), key);
    }
    return removed;
  }

  remove(id: string, chatId?: string | null): boolean {
    const map = this.getScopeMap(chatId, false);
    if (!map) return false;
    const existing = map.get(id);
    if (!existing) return false;
    map.delete(id);
    this.bumpRevision(chatId === undefined ? this.activeChatScope : normalizeChatScope(chatId), existing.moduleKey);
    return true;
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

  /** Materials shaped for the agent corpus search (`searchContinuationCorpus`). */
  toCorpusMaterials(chatId?: string | null): CorpusMaterial[] {
    return this.list(undefined, chatId).map((material) => ({
      id: material.id,
      moduleKey: material.moduleKey,
      title: material.title,
      content: material.content,
    }));
  }

  /** Scoped corpus search over this chat's materials only (structured hits). */
  searchMaterials(
    query: string,
    chatId?: string | null,
    options?: SearchContinuationCorpusOptions,
  ): ContinuationSearchResult {
    return searchContinuationCorpus(
      { materials: this.toCorpusMaterials(chatId) },
      query,
      options ?? {},
    );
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
    const touched = new Set<string>();
    for (const item of nextMap.values()) touched.add(item.moduleKey);
    for (const moduleKey of touched) this.bumpRevision(scope, moduleKey);
  }

  clear(chatId?: string | null): void {
    if (chatId !== undefined) {
      const scope = normalizeChatScope(chatId);
      this.materialsByChat.delete(scope);
      this.revisionsByChat.delete(scope);
      return;
    }
    this.materialsByChat.clear();
    this.revisionsByChat.clear();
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
      const complete = entries.some((entry) => isContinuationMaterialContentComplete(entry.content));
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

  /** Instance convenience wrapper over {@link applyContinuationContextRulesToTexts} (CT-30). */
  applyContextRulesToTexts<T extends object>(
    texts: T,
    rulesOrExtract: readonly ContinuationContextRule[] | ContinuationContextRulesOptions = [],
    excludeRules: readonly ContinuationContextRule[] = [],
  ): T {
    return applyContinuationContextRulesToTexts(texts, rulesOrExtract, excludeRules);
  }

  /**
   * Always-populated materials snapshot: `materialCompletion` and
   * `pendingFixes` are present even when empty, so UI tabs never crash.
   */
  buildSnapshot(
    requiredModules: readonly string[] = [],
    chatId?: string | null,
  ): ContinuationMaterialSnapshot {
    const modules: Record<string, ContinuationMaterialModuleCompletionState> = {};
    const pendingFixes: ContinuationPendingFixSnapshotItem[] = [];
    const seen = new Set<string>();
    for (const raw of requiredModules) {
      const moduleKey = raw.trim();
      if (!moduleKey || seen.has(moduleKey)) continue;
      seen.add(moduleKey);
      const entries = this.list(moduleKey, chatId);
      const complete = entries.some((entry) => isContinuationMaterialContentComplete(entry.content));
      if (complete) {
        modules[moduleKey] = 'complete_changed';
      } else {
        modules[moduleKey] = 'pending';
        pendingFixes.push({
          module: moduleKey,
          attempts: 0,
          violations: [{ message: `资料模块「${moduleKey}」尚无完整内容，待补足。` }],
          lastError: '',
          firstFailedAtIndex: 0,
        });
      }
    }
    const states = Object.values(modules);
    const state: ContinuationMaterialCompletionSnapshot['state'] =
      states.length === 0
        ? 'legacy_unknown'
        : states.every((s) => s === 'complete_changed')
          ? 'complete_changed'
          : states.every((s) => s === 'complete_changed' || s === 'complete_no_change')
            ? 'complete_no_change'
            : 'partial';
    return {
      materials: this.list(undefined, chatId),
      materialCompletion: { state, modules },
      pendingFixes,
      revisions: this.getRevisions(chatId),
    };
  }
}
