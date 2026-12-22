/**
 * Template recovery guard: detects destructive template changes against the
 * current baseline (dropped sheets, removed columns with non-empty data,
 * mismatched DDL), stores pre-change backups, and supports one-click rollback.
 */

import { SCRIPT_ID } from '../../core/constants';
import type { TableDatabase, TableRow, TableSheet } from '../../core/types/table';
import type { StorageBackend } from '../../core/types/storage';
import { getTableSheets } from '../../core/types/table';
import { deepClone, isPlainObject, safeJsonParse, stableStringify } from '../../core/utils/json';
import { sha256Hex } from '../../core/utils/sha256';
import { parseDdlColumns } from '../../core/utils/sql-utils';
import { getConfigStorage } from '../../data/storage/tavern-storage';
import {
  canonicalizeTemplateName,
  computeTemplateFingerprint,
  normalizeTemplateForSave,
  TemplatePresetValidationError,
} from './preset-service';

export const TEMPLATE_RECOVERY_BACKUPS_KEY = `${SCRIPT_ID}_templateRecoveryBackups_v1`;
export const DESTRUCTIVE_TEMPLATE_CHANGED_MESSAGE = '确认期间待应用的模板或聊天表格已变化，请重新操作并确认。';
export const DESTRUCTIVE_TEMPLATE_CONFIRMATION_REQUIRED_MESSAGE = '模板变更包含破坏性修改，需要显式确认。';

// ── Public contracts ────────────────────────────────────────────────────────

export type TemplateChangeFindingType =
  | 'dropped_sheet'
  | 'removed_column_with_data'
  | 'removed_column'
  | 'ddl_header_mismatch'
  | 'invalid_template';

export interface TemplateChangeFinding {
  type: TemplateChangeFindingType;
  destructive: boolean;
  sheetKey: string;
  sheetName: string;
  columnName?: string;
  dataRowCount?: number;
  message: string;
}

export interface TemplateChangeAnalysis {
  destructive: boolean;
  findings: TemplateChangeFinding[];
  addedSheetKeys: string[];
  droppedSheetKeys: string[];
  baselineFingerprint: string;
  candidateFingerprint: string;
}

export interface TemplateBackupRecord {
  id: string;
  createdAt: number;
  reason: string;
  chatKey?: string;
  isolationKey?: string;
  baseline: TableDatabase;
  baselineFingerprint: string;
  candidateFingerprint?: string;
  findings?: TemplateChangeFinding[];
}

export interface TemplateChangeGuardInput {
  baseline: TableDatabase | string;
  candidate: TableDatabase | string;
  reason?: string;
  chatKey?: string;
  isolationKey?: string;
  confirmed?: boolean;
  confirmationToken?: string;
  /** Create a backup even when the change is not destructive. */
  alwaysBackup?: boolean;
}

export type TemplateChangeGuardCode =
  | 'confirmation_required'
  | 'confirmation_mismatch'
  | 'invalid_template';

export interface TemplateChangeGuardResult {
  ok: boolean;
  destructive: boolean;
  requiresConfirmation: boolean;
  code?: TemplateChangeGuardCode;
  error?: string;
  confirmationToken: string;
  findings: TemplateChangeFinding[];
  backup: TemplateBackupRecord | null;
  analysis: TemplateChangeAnalysis;
}

export interface TemplateBackupScopeFilter {
  chatKey?: string;
  isolationKey?: string;
}

export interface TemplateRecoveryGuardOptions {
  storage?: StorageBackend;
  now?: () => number;
  maxBackups?: number;
}

interface TemplateBackupStore {
  version: 1;
  backups: TemplateBackupRecord[];
}

// ── Analysis helpers ────────────────────────────────────────────────────────

function coerceRawTemplate(input: unknown): unknown {
  if (typeof input === 'string') {
    const parsed = safeJsonParse<unknown>(input);
    if (parsed === null) throw new Error('模板 JSON 解析失败。');
    return parsed;
  }
  if (isPlainObject(input)) return deepClone(input);
  throw new TemplatePresetValidationError([{ code: 'invalid_template', message: '模板必须是 JSON 对象或 JSON 字符串。' }]);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '未知错误');
}

function isNonEmptyCell(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  return String(value).trim() !== '';
}

function getHeaders(sheet: TableSheet): string[] {
  const headerRow = Array.isArray(sheet.content) && Array.isArray(sheet.content[0]) ? sheet.content[0] : [];
  return headerRow.map((cell) => (cell === null || cell === undefined ? '' : String(cell)));
}

function getDataRows(sheet: TableSheet): TableRow[] {
  return Array.isArray(sheet.content) ? sheet.content.slice(1).filter((row): row is TableRow => Array.isArray(row)) : [];
}

function countNonEmptyInColumn(sheet: TableSheet, columnIndex: number): number {
  let count = 0;
  for (const row of getDataRows(sheet)) {
    if (isNonEmptyCell(row[columnIndex])) count += 1;
  }
  return count;
}

function readDdlText(sheet: TableSheet): string {
  const ddl = sheet.sourceData?.ddl;
  return typeof ddl === 'string' ? ddl.trim() : '';
}

function analyzeCandidateDdl(sheetKey: string, sheet: TableSheet, findings: TemplateChangeFinding[]): void {
  const ddl = readDdlText(sheet);
  if (!ddl) return;
  const sheetName = sheet.name || sheetKey;
  const headers = getHeaders(sheet);
  const parsed = parseDdlColumns(ddl);
  if (!parsed.tableName || parsed.columns.length === 0) {
    findings.push({
      type: 'ddl_header_mismatch',
      destructive: true,
      sheetKey,
      sheetName,
      message: `表「${sheetName}」的 DDL 无法解析。`,
    });
    return;
  }
  if (parsed.columns[0]?.name?.toLowerCase() !== 'row_id') {
    findings.push({
      type: 'ddl_header_mismatch',
      destructive: true,
      sheetKey,
      sheetName,
      message: `表「${sheetName}」的 DDL 首列必须是 row_id INTEGER PRIMARY KEY。`,
    });
    return;
  }
  if (parsed.columns.length !== headers.length) {
    findings.push({
      type: 'ddl_header_mismatch',
      destructive: true,
      sheetKey,
      sheetName,
      message: `表「${sheetName}」的 DDL 列数（${parsed.columns.length}）与表头列数（${headers.length}）不一致。`,
    });
  }
}

/**
 * Pure diff between the current baseline data and a candidate template.
 * Never throws; invalid inputs become destructive findings.
 */
export function analyzeTemplateChange(
  baselineInput: TableDatabase | string,
  candidateInput: TableDatabase | string,
): TemplateChangeAnalysis {
  const findings: TemplateChangeFinding[] = [];
  const emptyResult = (
    invalidSide: 'baseline' | 'candidate',
    message: string,
  ): TemplateChangeAnalysis => ({
    destructive: true,
    findings: [{
      type: 'invalid_template',
      destructive: true,
      sheetKey: '',
      sheetName: '',
      message: `${invalidSide === 'baseline' ? '当前基线模板' : '候选模板'}无法解析：${message}`,
    }],
    addedSheetKeys: [],
    droppedSheetKeys: [],
    baselineFingerprint: '',
    candidateFingerprint: '',
  });

  let normalizedBaseline: TableDatabase;
  let normalizedCandidate: TableDatabase;
  try {
    normalizedBaseline = normalizeTemplateForSave(coerceRawTemplate(baselineInput));
  } catch (error) {
    return emptyResult('baseline', errorMessage(error));
  }
  try {
    normalizedCandidate = normalizeTemplateForSave(coerceRawTemplate(candidateInput));
  } catch (error) {
    return emptyResult('candidate', errorMessage(error));
  }

  const baselineSheets = getTableSheets(normalizedBaseline);
  const candidateSheets = getTableSheets(normalizedCandidate);
  const candidateByKey = new Map(candidateSheets.map((entry) => [entry.sheetKey, entry]));
  const candidateByCanonicalName = new Map(
    candidateSheets.map((entry) => [canonicalizeTemplateName(entry.sheet.name), entry]),
  );
  const matchedCandidateKeys = new Set<string>();
  const droppedSheetKeys: string[] = [];

  for (const baselineEntry of baselineSheets) {
    const { sheetKey, sheet: baselineSheet } = baselineEntry;
    const baselineName = baselineSheet.name || sheetKey;
    const matched = candidateByKey.get(sheetKey)
      ?? candidateByCanonicalName.get(canonicalizeTemplateName(baselineSheet.name));
    if (!matched) {
      droppedSheetKeys.push(sheetKey);
      findings.push({
        type: 'dropped_sheet',
        destructive: true,
        sheetKey,
        sheetName: baselineName,
        dataRowCount: getDataRows(baselineSheet).length,
        message: `删除表「${baselineName}」需要显式确认。`,
      });
      continue;
    }
    matchedCandidateKeys.add(matched.sheetKey);
    const candidateSheet = matched.sheet;
    const candidateHeaders = getHeaders(candidateSheet);
    const candidateHeaderSet = new Set(candidateHeaders.map(canonicalizeTemplateName));
    const baselineHeaders = getHeaders(baselineSheet);
    for (let columnIndex = 1; columnIndex < baselineHeaders.length; columnIndex += 1) {
      const header = baselineHeaders[columnIndex];
      const canonical = canonicalizeTemplateName(header);
      if (!canonical || candidateHeaderSet.has(canonical)) continue;
      const dataRowCount = countNonEmptyInColumn(baselineSheet, columnIndex);
      if (dataRowCount > 0) {
        findings.push({
          type: 'removed_column_with_data',
          destructive: true,
          sheetKey,
          sheetName: baselineName,
          columnName: header,
          dataRowCount,
          message: `删除列「${baselineName}.${header}」需要显式确认（含 ${dataRowCount} 行非空数据）。`,
        });
      } else {
        findings.push({
          type: 'removed_column',
          destructive: false,
          sheetKey,
          sheetName: baselineName,
          columnName: header,
          dataRowCount: 0,
          message: `移除空列「${baselineName}.${header}」。`,
        });
      }
    }
  }

  for (const candidateEntry of candidateSheets) {
    analyzeCandidateDdl(candidateEntry.sheetKey, candidateEntry.sheet, findings);
  }

  const addedSheetKeys = candidateSheets
    .filter((entry) => !matchedCandidateKeys.has(entry.sheetKey))
    .map((entry) => entry.sheetKey);

  return {
    destructive: findings.some((finding) => finding.destructive),
    findings,
    addedSheetKeys,
    droppedSheetKeys,
    baselineFingerprint: computeTemplateFingerprint(normalizedBaseline),
    candidateFingerprint: computeTemplateFingerprint(normalizedCandidate),
  };
}

export function buildDestructiveConfirmationToken(input: {
  chatKey?: string;
  isolationKey?: string;
  baselineFingerprint: string;
  candidateFingerprint: string;
}): string {
  return sha256Hex(stableStringify({
    chatKey: input.chatKey ?? '',
    isolationKey: input.isolationKey ?? '',
    baselineFingerprint: input.baselineFingerprint,
    candidateFingerprint: input.candidateFingerprint,
  }));
}

// ── Recovery guard service ──────────────────────────────────────────────────

export class TemplateRecoveryGuard {
  private readonly options: TemplateRecoveryGuardOptions;

  constructor(options: TemplateRecoveryGuardOptions = {}) {
    this.options = options;
  }

  private getStorage(): StorageBackend | null {
    return this.options.storage ?? getConfigStorage();
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private maxBackups(): number {
    const max = this.options.maxBackups;
    return Number.isFinite(max) && Number(max) > 0 ? Math.floor(Number(max)) : 8;
  }

  private loadBackups(): TemplateBackupRecord[] {
    try {
      const backend = this.getStorage();
      const raw = backend?.getItem?.(TEMPLATE_RECOVERY_BACKUPS_KEY);
      const parsed = raw ? safeJsonParse<unknown>(raw, null) : null;
      if (!isPlainObject(parsed) || !Array.isArray(parsed.backups)) return [];
      return parsed.backups
        .filter((entry): entry is TemplateBackupRecord => (
          isPlainObject(entry)
          && typeof entry.id === 'string'
          && isPlainObject(entry.baseline)
        ))
        .map((entry) => ({
          ...entry,
          createdAt: Number.isFinite(entry.createdAt) ? Number(entry.createdAt) : 0,
          reason: typeof entry.reason === 'string' ? entry.reason : '',
        }))
        .sort((left, right) => right.createdAt - left.createdAt);
    } catch {
      return [];
    }
  }

  private saveBackups(backups: TemplateBackupRecord[]): boolean {
    try {
      const backend = this.getStorage();
      if (!backend?.setItem) return false;
      const store: TemplateBackupStore = { version: 1, backups: backups.slice(0, this.maxBackups()) };
      return backend.setItem(TEMPLATE_RECOVERY_BACKUPS_KEY, JSON.stringify(store)) !== false;
    } catch {
      return false;
    }
  }

  analyzeChange(
    baseline: TableDatabase | string,
    candidate: TableDatabase | string,
  ): TemplateChangeAnalysis {
    return analyzeTemplateChange(baseline, candidate);
  }

  createBackup(input: {
    baseline: TableDatabase | string;
    reason?: string;
    chatKey?: string;
    isolationKey?: string;
    baselineFingerprint?: string;
    candidateFingerprint?: string;
    findings?: TemplateChangeFinding[];
  }): TemplateBackupRecord | null {
    let rawBaseline: unknown;
    try {
      rawBaseline = coerceRawTemplate(input.baseline);
    } catch {
      return null;
    }
    if (!isPlainObject(rawBaseline)) return null;
    let baselineFingerprint = input.baselineFingerprint;
    if (!baselineFingerprint) {
      try {
        baselineFingerprint = computeTemplateFingerprint(normalizeTemplateForSave(rawBaseline));
      } catch {
        baselineFingerprint = `raw:${sha256Hex(stableStringify(rawBaseline))}`;
      }
    }
    const backups = this.loadBackups();
    const createdAt = this.now();
    let sequence = 1;
    let id = `tpl-backup-${createdAt}-${sequence}`;
    while (backups.some((entry) => entry.id === id)) {
      sequence += 1;
      id = `tpl-backup-${createdAt}-${sequence}`;
    }
    const record: TemplateBackupRecord = {
      id,
      createdAt,
      reason: String(input.reason ?? '').trim() || 'template_change',
      ...(input.chatKey ? { chatKey: input.chatKey } : {}),
      ...(input.isolationKey ? { isolationKey: input.isolationKey } : {}),
      baseline: deepClone(rawBaseline) as TableDatabase,
      baselineFingerprint,
      ...(input.candidateFingerprint ? { candidateFingerprint: input.candidateFingerprint } : {}),
      ...(input.findings && input.findings.length > 0 ? { findings: deepClone(input.findings) } : {}),
    };
    this.saveBackups([record, ...backups]);
    return record;
  }

  listBackups(filter: TemplateBackupScopeFilter = {}): TemplateBackupRecord[] {
    return this.loadBackups().filter((record) => {
      if (filter.chatKey !== undefined && record.chatKey !== filter.chatKey) return false;
      if (filter.isolationKey !== undefined && record.isolationKey !== filter.isolationKey) return false;
      return true;
    });
  }

  getBackup(id: string): TemplateBackupRecord | null {
    return this.loadBackups().find((record) => record.id === String(id ?? '')) ?? null;
  }

  /**
   * Evaluates a candidate template change. Destructive changes require explicit
   * confirmation (with matching token when supplied) and always snapshot the
   * baseline first so `rollback()` can restore it in one click.
   */
  guardChange(input: TemplateChangeGuardInput): TemplateChangeGuardResult {
    const analysis = this.analyzeChange(input.baseline, input.candidate);
    const confirmationToken = buildDestructiveConfirmationToken({
      chatKey: input.chatKey,
      isolationKey: input.isolationKey,
      baselineFingerprint: analysis.baselineFingerprint,
      candidateFingerprint: analysis.candidateFingerprint,
    });
    const backupInput = {
      baseline: input.baseline,
      reason: input.reason,
      chatKey: input.chatKey,
      isolationKey: input.isolationKey,
      baselineFingerprint: analysis.baselineFingerprint || undefined,
      candidateFingerprint: analysis.candidateFingerprint || undefined,
      findings: analysis.findings,
    };

    if (analysis.findings.some((finding) => finding.type === 'invalid_template')) {
      return {
        ok: false,
        destructive: true,
        requiresConfirmation: false,
        code: 'invalid_template',
        error: analysis.findings.find((finding) => finding.type === 'invalid_template')?.message ?? '模板结构无效。',
        confirmationToken,
        findings: analysis.findings,
        backup: null,
        analysis,
      };
    }

    if (!analysis.destructive) {
      const backup = input.alwaysBackup ? this.createBackup(backupInput) : null;
      return {
        ok: true,
        destructive: false,
        requiresConfirmation: false,
        confirmationToken,
        findings: analysis.findings,
        backup,
        analysis,
      };
    }

    if (input.confirmed === true) {
      if (input.confirmationToken !== confirmationToken) {
        return {
          ok: false,
          destructive: true,
          requiresConfirmation: true,
          code: 'confirmation_mismatch',
          error: DESTRUCTIVE_TEMPLATE_CHANGED_MESSAGE,
          confirmationToken,
          findings: analysis.findings,
          backup: null,
          analysis,
        };
      }
      const backup = this.createBackup(backupInput);
      return {
        ok: true,
        destructive: true,
        requiresConfirmation: false,
        confirmationToken,
        findings: analysis.findings,
        backup,
        analysis,
      };
    }

    const backup = this.createBackup(backupInput);
    return {
      ok: false,
      destructive: true,
      requiresConfirmation: true,
      code: 'confirmation_required',
      error: DESTRUCTIVE_TEMPLATE_CONFIRMATION_REQUIRED_MESSAGE,
      confirmationToken,
      findings: analysis.findings,
      backup,
      analysis,
    };
  }

  /** One-click rollback: removes the backup record and returns a cloned baseline. */
  rollback(backupId: string): TableDatabase | null {
    const backups = this.loadBackups();
    const index = backups.findIndex((record) => record.id === String(backupId ?? ''));
    if (index < 0) return null;
    const target = backups[index];
    const remaining = backups.filter((_, position) => position !== index);
    this.saveBackups(remaining);
    return deepClone(target.baseline);
  }

  rollbackLatest(filter: TemplateBackupScopeFilter = {}): TableDatabase | null {
    const latest = this.listBackups(filter)[0];
    return latest ? this.rollback(latest.id) : null;
  }

  discardBackup(id: string): boolean {
    const backups = this.loadBackups();
    const remaining = backups.filter((record) => record.id !== String(id ?? ''));
    if (remaining.length === backups.length) return false;
    this.saveBackups(remaining);
    return true;
  }

  clearBackups(filter: TemplateBackupScopeFilter = {}): number {
    const backups = this.loadBackups();
    const remaining = backups.filter((record) => {
      if (filter.chatKey !== undefined && record.chatKey !== filter.chatKey) return true;
      if (filter.isolationKey !== undefined && record.isolationKey !== filter.isolationKey) return true;
      return false;
    });
    const removed = backups.length - remaining.length;
    if (removed > 0) this.saveBackups(remaining);
    return removed;
  }
}
