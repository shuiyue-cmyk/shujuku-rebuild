import { computed, ref, watch, type ComputedRef } from 'vue';
import type { TableCatalog, TableSheet } from '../../../core/table-model';
import {
  buildPseudoRoleTemplateAssistantPromptSegments,
  computeCatalogFingerprint,
  migrateLegacyV2ProtocolSegments,
} from '../../../domain/assistants/template-assistant';
import type { ProposeChangesFromAiOptions } from '../../../domain/assistants/template-assistant';
import type { TemplateProposalCompileResult } from '../../../domain/m5-contracts';
import { getUiBridge, getUiLogger } from '../../../ui-bridge/runtime-context';
import { useToastStore } from '../../stores/toast-store';
import { downloadJsonToHost_ACU } from '../../bootstrap/host-download';
import { persistedSheetNameForOverrides_ACU } from './table-api-preset-rename';
import {
  useVisualizerStore,
  type VisualizerAssistantTurnState,
} from '../../stores/visualizer-store';

interface TemplateAssistantWithOptions {
  proposeChangesFromAi(
    catalog: TableCatalog,
    userRequest: string,
    signal?: AbortSignal,
    options?: ProposeChangesFromAiOptions,
  ): Promise<TemplateProposalCompileResult>;
}

export interface TemplateAssistantPromptSegment_ACU {
  role: string;
  content: string;
  deletable?: boolean;
  pinned?: boolean;
}

export interface TemplateAssistantFailureInfo_ACU {
  kind: string;
  message: string;
  rawText?: string;
}

export interface TemplateAssistantSessionRound_ACU {
  aiRawText?: string;
  draft: {
    summary?: string;
    warnings?: string[];
    selectedSheetKey?: string;
    operations?: unknown[];
  };
  perRoundCompileResult?: any;
  lastFailure?: TemplateAssistantFailureInfo_ACU;
}

export interface TemplateAssistantSessionResult_ACU {
  aiRawText?: string;
  draft: {
    requestId?: string;
    summary?: string;
    warnings?: string[];
    selectedSheetKey?: string;
    operations?: unknown[];
  };
  compileResult?: any;
  rounds: TemplateAssistantSessionRound_ACU[];
  session: {
    stopReason: string;
    repairRetriesUsed: number;
    lastFailure?: TemplateAssistantFailureInfo_ACU;
    v3RowIdGuardFindings?: Array<{
      sheetKey?: string;
      beforeRowCount?: number;
      afterRowCount?: number;
    }>;
  };
}

export interface VisualizerAssistantDiffGroup {
  key: string;
  title: string;
  tone: 'normal' | 'warning';
  items: string[];
}

export type VisualizerAssistantTurn =
  | Extract<VisualizerAssistantTurnState, { type: 'user' }>
  | (Omit<Extract<VisualizerAssistantTurnState, { type: 'round' }>, 'roundData'> & {
      roundData: TemplateAssistantSessionRound_ACU;
    })
  | (Omit<Extract<VisualizerAssistantTurnState, { type: 'final' }>, 'result'> & {
      result: TemplateAssistantSessionResult_ACU;
    })
  | Extract<VisualizerAssistantTurnState, { type: 'error' }>;

export interface VisualizerAssistantRiskItem {
  key: string;
  type: string;
  label: string;
}

export interface VisualizerAssistantTurnApplyPayload {
  candidateData: Record<string, any>;
  orderedSheetKeys: string[];
  deletedSheetKeys: string[];
  lockChanges: any[];
  focusSheetKey: string | null;
  anchorSheetKey: string;
  baselineFingerprint: string;
  /** Wave 2 domain schema fingerprint captured at compile time ('' when absent). */
  baseCatalogFingerprint: string;
}

let activeAbortController: AbortController | null = null;
let activeAssistantRunId = 0;

function cloneData<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function asList(value: unknown): any[] {
  return Array.isArray(value) ? value : [];
}

function createTurnId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function computeDraftFingerprint(data: Record<string, any>): string {
  const keys = Object.keys(data || {}).filter(k => k.startsWith('sheet_')).sort();
  const summary = keys.map(key => {
    const sheet = data[key];
    const headers = Array.isArray(sheet?.content?.[0]) ? sheet.content[0] : [];
    const rowCount = Array.isArray(sheet?.content) ? Math.max(0, sheet.content.length - 1) : 0;
    return `${key}:${sheet?.name ?? ''}:${JSON.stringify(headers)}:${rowCount}`;
  });
  return summary.join('|');
}

/**
 * Baseline default prompt segments (AI-18/AI-20): the rich Chinese pseudo-role
 * 10-card v3 template from d681465c, replacing the former one-line stub.
 */
export function buildDefaultPromptSegments(): TemplateAssistantPromptSegment_ACU[] {
  return buildPseudoRoleTemplateAssistantPromptSegments(3).map(seg => ({
    role: seg.role,
    content: seg.content,
    deletable: seg.deletable !== false,
    pinned: seg.pinned === true,
  }));
}

function sheetMetaForOrder(sheet: unknown): { orderNo: number; name: string } {
  const record = sheet && typeof sheet === 'object' ? (sheet as { orderNo?: unknown; name?: unknown }) : null;
  const orderNo = typeof record?.orderNo === 'number' && Number.isFinite(record.orderNo)
    ? record.orderNo
    : Number.MAX_SAFE_INTEGER;
  return { orderNo, name: String(record?.name ?? '') };
}

/**
 * Baseline `buildPriorTurns` (d681465c useVisualizerAssistant.ts:219-238):
 * collects prior final turns anchored to the same sheet as multi-turn context,
 * annotating the user text with the previous validation failure when present.
 */
export function buildVisualizerAssistantPriorTurns(
  turns: readonly VisualizerAssistantTurn[],
  currentSheetKey: string | null | undefined,
): Array<{ user: string; assistant?: string }> {
  const anchorKey = String(currentSheetKey || '').trim();
  const out: Array<{ user: string; assistant?: string }> = [];
  for (const turn of turns) {
    if (turn.type !== 'final') continue;
    const result = turn.result as TemplateAssistantSessionResult_ACU;
    const resultAnchor = String(result?.draft?.selectedSheetKey || '').trim();
    if (anchorKey && resultAnchor && resultAnchor !== anchorKey) continue;
    const rawText = String(result?.aiRawText || '').trim()
      || String(result?.session?.lastFailure?.rawText || '').trim();
    const failureMessage = result?.session?.lastFailure?.message;
    const user = failureMessage
      ? `${turn.userRequest}\n\n（上一轮输出未通过本地校验：${failureMessage}）`
      : String(turn.userRequest || '');
    const entry: { user: string; assistant?: string } = { user };
    if (rawText) entry.assistant = rawText;
    out.push(entry);
  }
  return out;
}

function resolveEffectiveTableApiPreset(visualizer = useVisualizerStore()): string {
  const bridge = getUiBridge();
  if (!bridge) return '';
  const currentSheet = visualizer.currentSheet;
  const currentTableName = persistedSheetNameForOverrides_ACU(
    visualizer.templateBaseData,
    visualizer.currentSheetKey,
    currentSheet?.name,
  );
  const rawOverrides = bridge.runtime.services.settings.getActiveProfile().sections.tableApiPresetOverridesByName;
  if (rawOverrides && typeof rawOverrides === 'object' && !Array.isArray(rawOverrides)) {
    const map = rawOverrides as Record<string, unknown>;
    const val = map[currentTableName];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return bridge.runtime.services.settings.resolveApiPreset('table')?.name ?? '';
}

interface ProposalExtended_ACU {
  readonly draft?: { readonly summary?: string };
  readonly diff?: Record<string, unknown>;
  readonly highRiskItems?: readonly { readonly type?: string; readonly label?: string }[];
  readonly lockChanges?: readonly Record<string, unknown>[];
  readonly orderedSheetKeys?: readonly string[];
  readonly deletedSheetKeys?: readonly string[];
  readonly focusSheetKey?: string | null;
  readonly v3RowIdGuardFindings?: readonly {
    readonly sheetKey?: string;
    readonly missingRowIds?: readonly string[];
  }[];
  readonly aiRawText?: string;
  readonly repairRetriesUsed?: number;
}

export function mapProposalToSessionResult(
  proposal: TemplateProposalCompileResult,
  anchorSheetKey: string,
): TemplateAssistantSessionResult_ACU {
  const extended = proposal as TemplateProposalCompileResult & ProposalExtended_ACU;
  const preview = proposal.previewCatalog;
  const previewRecord = (preview ?? {}) as Record<string, unknown>;
  const sheetNameOf = (sheetKey: string): string => {
    const meta = sheetMetaForOrder(previewRecord[sheetKey]);
    return meta.name || sheetKey;
  };
  // AI-28: order by sheet.orderNo (baseline compiler orderedSheetKeys), never
  // by arbitrary Object.keys order. Draft-path proposals carry an explicit
  // orderedSheetKeys which wins when present.
  const orderedSheetKeys = (extended.orderedSheetKeys && extended.orderedSheetKeys.length > 0)
    ? extended.orderedSheetKeys.filter(key => !preview || key in previewRecord)
    : preview
      ? Object.keys(preview)
          .filter(key => key.startsWith('sheet_'))
          .sort((a, b) => {
            const byOrder = sheetMetaForOrder(previewRecord[a]).orderNo - sheetMetaForOrder(previewRecord[b]).orderNo;
            return byOrder !== 0 ? byOrder : a.localeCompare(b);
          })
      : [];
  const droppedKeys = [...(extended.deletedSheetKeys && extended.deletedSheetKeys.length > 0
    ? extended.deletedSheetKeys
    : proposal.operations
        .filter(op => op.kind === 'drop_sheet')
        .map(op => op.sheetKey))];
  const lockChanges = extended.lockChanges ? cloneData(extended.lockChanges) : [];

  // AI-24: complete high-risk items — drop_sheet / drop_column / update_ddl /
  // lock changes, plus service-provided items from the draft compiler.
  const highRiskItems: Array<{ type: string; label: string }> = [];
  const seenRiskLabels = new Set<string>();
  const addRisk = (type: string, label: string): void => {
    const normalized = String(label || '').trim();
    if (!normalized || seenRiskLabels.has(normalized)) return;
    seenRiskLabels.add(normalized);
    highRiskItems.push({ type, label: normalized });
  };
  for (const item of extended.highRiskItems ?? []) {
    addRisk(String(item?.type || 'service_high_risk'), String(item?.label || ''));
  }
  for (const key of droppedKeys) {
    addRisk('drop_sheet', `删除表: ${sheetNameOf(key)}`);
  }
  for (const op of proposal.operations) {
    if (op.kind === 'drop_column') {
      addRisk('drop_column', `删除列: ${sheetNameOf(op.sheetKey)}.${op.columnName || ''}`);
    } else if (op.kind === 'update_ddl') {
      addRisk('update_ddl', `更新 DDL: ${sheetNameOf(op.sheetKey)}`);
    }
  }
  for (const lockChange of lockChanges) {
    const sheetKey = String(lockChange?.sheetKey || '').trim();
    if (sheetKey) addRisk('patch_sheet_locks', `修改锁设置: ${sheetNameOf(sheetKey)}`);
  }

  // Diff: prefer the draft compiler diff; otherwise derive the full summary
  // (schema changes with human labels, locks) from the operations list.
  let diff: Record<string, unknown>;
  if (extended.diff && typeof extended.diff === 'object') {
    diff = cloneData(extended.diff);
  } else {
    const patchedSchemaBySheet = new Map<string, { sheetKey: string; name: string; changes: string[] }>();
    const schemaChangeLabel = (op: TemplateProposalCompileResult['operations'][number]): string | null => {
      if (op.kind === 'add_column') return `新增列: ${op.columnName || ''}`;
      if (op.kind === 'drop_column') return `删除列: ${op.columnName || ''}`;
      if (op.kind === 'rename_column') return `列改名: ${op.columnName || ''} -> ${op.newColumnName || ''}`;
      if (op.kind === 'update_ddl') return 'DDL 已更新';
      return null;
    };
    for (const op of proposal.operations) {
      const label = schemaChangeLabel(op);
      if (!label) continue;
      const existingGroup = patchedSchemaBySheet.get(op.sheetKey);
      if (existingGroup) existingGroup.changes.push(label);
      else patchedSchemaBySheet.set(op.sheetKey, { sheetKey: op.sheetKey, name: sheetNameOf(op.sheetKey), changes: [label] });
    }
    const patchedLockSheets = lockChanges.map(lockChange => {
      const sheetKey = String(lockChange?.sheetKey || '');
      const sheet = previewRecord[sheetKey] as { content?: unknown } | undefined;
      const contentRows: readonly unknown[] = Array.isArray(sheet?.content) ? sheet.content : [];
      const headers: readonly unknown[] = Array.isArray(contentRows[0]) ? (contentRows[0] as unknown[]) : [];
      const headerAt = (businessIndex: number): string =>
        String(headers[businessIndex + 1] ?? headers[businessIndex] ?? businessIndex + 1);
      const changes: string[] = [];
      const rows = Array.isArray(lockChange?.rows) ? lockChange.rows as Array<{ rowIndex?: number; locked?: unknown }> : [];
      for (const row of rows) changes.push(`${row?.locked ? '锁定' : '解锁'}第${Number(row?.rowIndex ?? 0) + 1}行`);
      const columns = Array.isArray(lockChange?.columns) ? lockChange.columns as Array<{ colIndex?: number; locked?: unknown }> : [];
      for (const col of columns) changes.push(`${col?.locked ? '锁定' : '解锁'}列: ${headerAt(Number(col?.colIndex ?? 0))}`);
      const cells = Array.isArray(lockChange?.cells) ? lockChange.cells as Array<{ rowIndex?: number; colIndex?: number; locked?: unknown }> : [];
      for (const cell of cells) {
        changes.push(`${cell?.locked ? '锁定' : '解锁'}单元格: 第${Number(cell?.rowIndex ?? 0) + 1}行.${headerAt(Number(cell?.colIndex ?? 0))}`);
      }
      if (typeof lockChange?.specialIndexLocked === 'boolean') {
        changes.push(`${lockChange.specialIndexLocked ? '启用' : '关闭'}编码索引列特殊锁定`);
      }
      return { sheetKey, name: sheetNameOf(sheetKey), changes };
    }).filter(group => group.sheetKey);
    diff = {
      addedSheets: proposal.operations
        .filter(op => op.kind === 'add_sheet')
        .map(op => ({ sheetKey: op.sheetKey, name: op.sheetName || op.sheetKey })),
      deletedSheets: droppedKeys.map(key => ({ sheetKey: key, name: sheetNameOf(key) })),
      renamedSheets: proposal.operations
        .filter(op => op.kind === 'rename_sheet')
        .map(op => ({ sheetKey: op.sheetKey, beforeName: op.sheetKey, afterName: op.sheetName || op.sheetKey })),
      movedSheets: [],
      patchedContentSheets: [],
      patchedSourceDataSheets: [],
      patchedUpdateConfigSheets: [],
      patchedExportConfigSheets: [],
      patchedSchemaSheets: [...patchedSchemaBySheet.values()],
      patchedLockSheets,
      globalInjectionChanged: false,
    };
  }

  const v3RowIdGuardFindings = (extended.v3RowIdGuardFindings ?? []).map(finding => {
    const sheetKey = String(finding?.sheetKey || '');
    const sheet = previewRecord[sheetKey] as { content?: unknown } | undefined;
    const afterRowCount = Array.isArray(sheet?.content) ? Math.max(0, sheet.content.length - 1) : 0;
    const missingCount = Array.isArray(finding?.missingRowIds) ? finding.missingRowIds.length : 0;
    return {
      sheetKey: sheetKey || undefined,
      beforeRowCount: afterRowCount + missingCount,
      afterRowCount,
    };
  });

  return {
    aiRawText: typeof extended.aiRawText === 'string' && extended.aiRawText
      ? extended.aiRawText
      : JSON.stringify(proposal.operations, null, 2),
    draft: {
      requestId: createTurnId('req'),
      summary: extended.draft?.summary || (proposal.operations.length > 0
        ? `共提议 ${proposal.operations.length} 项结构变更`
        : 'AI 未生成任何修改'),
      warnings: [...proposal.warnings],
      selectedSheetKey: anchorSheetKey,
      operations: [...proposal.operations],
    },
    compileResult: {
      candidateData: preview ? cloneData(preview) : null,
      orderedSheetKeys,
      deletedSheetKeys: droppedKeys,
      lockChanges,
      // Wave 2 optimistic-concurrency token stamped at compile time; the
      // apply path re-checks it against the current draft schema so a
      // stale preview can never clobber newer edits.
      baseCatalogFingerprint: String(
        (proposal as TemplateProposalCompileResult & { baseCatalogFingerprint?: unknown }).baseCatalogFingerprint ?? '',
      ),
      focusSheetKey: extended.focusSheetKey ?? (anchorSheetKey || orderedSheetKeys[0] || null),
      highRiskItems,
      diff,
    },
    rounds: [],
    session: {
      stopReason: proposal.valid
        ? (proposal.operations.length === 0 ? 'empty_operations' : 'completed')
        : 'repair_retry_capped',
      repairRetriesUsed: extended.repairRetriesUsed ?? 0,
      ...(v3RowIdGuardFindings.length > 0 ? { v3RowIdGuardFindings } : {}),
      ...(proposal.errors.length > 0
        ? {
            lastFailure: {
              kind: 'compile_error',
              message: proposal.errors.join('；'),
            },
          }
        : {}),
    },
  };
}

function joinAssistantChanges(item: unknown): string {
  const changes = asList((item as { changes?: unknown })?.changes);
  return changes.length > 0 ? changes.map(String).join('；') : '已修改';
}

function joinAssistantKeys(item: unknown): string {
  const keys = asList((item as { keys?: unknown })?.keys);
  return keys.length > 0 ? keys.map(String).join('、') : '已修改';
}

export function buildVisualizerAssistantDiffGroups(
  result: TemplateAssistantSessionResult_ACU | null | undefined,
  currentSheetKey: string | null | undefined,
): VisualizerAssistantDiffGroup[] {
  const diff = result?.compileResult?.diff;
  if (!diff) return [];
  const currentKey = String(currentSheetKey || '').trim();
  const currentItems: string[] = [];
  const otherItems: string[] = [];
  const addedItems: string[] = [];
  const deletedItems: string[] = [];
  const orderItems: string[] = [];
  const globalItems: string[] = [];
  const lockItems: string[] = [];

  // AI-24 (baseline d681465c): every patch category lands in the summary —
  // content / sourceData / update & export config / schema / rename — split
  // by anchor sheet vs other sheets, plus order / global / lock groups.
  const pushSheetPatch = (items: unknown[], render: (item: Record<string, unknown>) => string): void => {
    for (const raw of items) {
      const item = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
      const target = item['sheetKey'] === currentKey ? currentItems : otherItems;
      target.push(render(item));
    }
  };
  const itemName = (item: Record<string, unknown>): string => String(item['name'] ?? item['sheetKey'] ?? '');
  pushSheetPatch(asList(diff.patchedContentSheets), item => `${itemName(item)}: ${joinAssistantChanges(item)}`);
  pushSheetPatch(asList(diff.patchedSourceDataSheets), item => `${itemName(item)}: 提示词字段 ${joinAssistantKeys(item)}`);
  pushSheetPatch(asList(diff.patchedUpdateConfigSheets), item => `${itemName(item)}: 更新参数 ${joinAssistantKeys(item)}`);
  pushSheetPatch(asList(diff.patchedExportConfigSheets), item => `${itemName(item)}: 世界书配置 ${joinAssistantKeys(item)}`);
  pushSheetPatch(asList(diff.patchedSchemaSheets), item => `${itemName(item)}: ${joinAssistantChanges(item)}`);
  pushSheetPatch(asList(diff.renamedSheets), item => `${String(item['beforeName'] ?? item['sheetKey'] ?? '')} -> ${String(item['afterName'] ?? item['sheetKey'] ?? '')}`);

  for (const item of asList(diff.addedSheets)) {
    addedItems.push(`${item.name || item.sheetKey} [${item.sheetKey}]`);
  }
  for (const item of asList(diff.deletedSheets)) {
    deletedItems.push(`${item.name || item.sheetKey} [${item.sheetKey}]`);
  }
  for (const item of asList(diff.movedSheets)) {
    orderItems.push(`${item.name || item.sheetKey}: ${item.fromIndex} -> ${item.toIndex}`);
  }
  for (const item of asList(diff.patchedLockSheets)) {
    lockItems.push(`${item.name || item.sheetKey}: ${joinAssistantChanges(item)}`);
  }
  if (diff.globalInjectionChanged) {
    globalItems.push('全局注入配置已修改。');
  }

  const groups: VisualizerAssistantDiffGroup[] = [
    { key: 'current', title: '当前锚点表内容 / 结构 / 参数', tone: 'normal', items: currentItems },
    { key: 'other', title: '其他表修改', tone: otherItems.length ? 'warning' : 'normal', items: otherItems },
    { key: 'added', title: '新增表', tone: addedItems.length ? 'warning' : 'normal', items: addedItems },
    { key: 'deleted', title: '删除表', tone: deletedItems.length ? 'warning' : 'normal', items: deletedItems },
    { key: 'order', title: '表排序', tone: orderItems.length ? 'warning' : 'normal', items: orderItems },
    { key: 'global', title: '全局注入配置', tone: globalItems.length ? 'warning' : 'normal', items: globalItems },
    { key: 'locks', title: '锁变化', tone: lockItems.length ? 'warning' : 'normal', items: lockItems },
  ];
  return groups.filter(group => group.items.length > 0);
}

export function buildVisualizerAssistantHighRiskItems(
  result: TemplateAssistantSessionResult_ACU | null | undefined,
  currentSheetKey: string | null | undefined,
): VisualizerAssistantRiskItem[] {
  const compileResult = result?.compileResult;
  if (!compileResult) return [];
  const diff = compileResult.diff;
  const currentKey = String(currentSheetKey || '').trim();
  const items: VisualizerAssistantRiskItem[] = [];
  const seenKeys = new Set<string>();
  const seenLabels = new Set<string>();
  const add = (type: string, label: string, key = `${type}:${label}`) => {
    const normalized = String(label || '').trim();
    if (!normalized || seenKeys.has(key) || seenLabels.has(normalized)) return;
    seenKeys.add(key);
    seenLabels.add(normalized);
    items.push({ key, type, label: normalized });
  };
  asList(compileResult.highRiskItems).forEach((item, index) => {
    add(String(item?.type || 'service_high_risk'), String(item?.label || ''), `service:${index}:${item?.type}:${item?.label}`);
  });

  // AI-24 (baseline): v3 row_id shrink guard findings are high-risk items
  // requiring explicit confirmation before applying.
  asList(result?.session?.v3RowIdGuardFindings).forEach((finding, index) => {
    const sheetKey = String(finding?.sheetKey || '').trim();
    const missing = asList(finding?.missingRowIds);
    const beforeCount = Number(finding?.beforeRowCount ?? -1);
    const afterCount = Number(finding?.afterRowCount ?? -1);
    const label = missing.length > 0
      ? `row_id 集合缩减：${sheetKey}（AI 未显式请求删行，缺少 ${missing.length} 行，请确认是否允许）`
      : sheetKey
        ? `row_id 集合缩减：${sheetKey} 的行由 ${beforeCount} 缩减到 ${afterCount}（AI 未显式请求删行，请确认是否允许）`
        : `row_id 集合缩减：${beforeCount} → ${afterCount}（AI 未显式请求删行，请确认是否允许）`;
    add('v3_row_id_set_reduction', label, `v3-rowid:${index}:${sheetKey}`);
  });

  // Diff-derived high-risk items (operations-path drafts have no service
  // highRiskItems): deleted sheets, dropped columns, DDL updates, lock
  // changes and global-injection changes all require confirmation.
  asList(diff?.deletedSheets).forEach(item => {
    const name = String(item?.name || item?.sheetKey || '').trim();
    if (name) add('delete_sheet', `删除表: ${name}`, `diff-delete:${item?.sheetKey || name}`);
  });
  asList(diff?.patchedSchemaSheets).forEach(item => {
    const sheetKey = String(item?.sheetKey || '').trim();
    const sheetName = String(item?.name || sheetKey || '').trim();
    for (const rawChange of asList(item?.changes)) {
      const change = String(rawChange || '').trim();
      if (change.startsWith('删除列')) {
        const columnName = change.replace(/^删除列[:：]\s*/, '').trim();
        add('patch_sheet_schema', `删除列: ${sheetName}.${columnName}`, `diff-dropcol:${sheetKey}:${columnName}`);
      } else if (change === 'DDL 已更新' || change === 'DDL 注释已同步' || change.startsWith('更新 DDL')) {
        add('patch_sheet_schema', `更新 DDL: ${sheetName}`, `diff-ddl:${sheetKey}`);
      }
    }
  });
  asList(diff?.patchedLockSheets).forEach(item => {
    const sheetKey = String(item?.sheetKey || '').trim();
    const sheetName = String(item?.name || sheetKey || '').trim();
    if (sheetName) add('patch_sheet_locks', `修改锁设置: ${sheetName}`, `diff-locks:${sheetKey}`);
  });
  if (diff?.globalInjectionChanged) {
    add('patch_global_injection_config', '修改全局注入配置', 'diff-global');
  }

  const addCrossSheetPatch = (patches: unknown, kind: string, render: (item: Record<string, unknown>) => string): void => {
    asList(patches).forEach(raw => {
      const item = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
      const sheetKey = String(item['sheetKey'] || '').trim();
      if (!sheetKey || sheetKey === currentKey) return;
      add('cross_sheet_change', `跨表变更：${render(item)}`, `cross:${kind}:${sheetKey}:${render(item)}`);
    });
  };
  const patchName = (item: Record<string, unknown>): string => String(item['name'] ?? item['sheetKey'] ?? '');
  addCrossSheetPatch(diff?.patchedContentSheets, 'content', item => `${patchName(item)} 的数据内容`);
  addCrossSheetPatch(diff?.patchedSourceDataSheets, 'source', item => `${patchName(item)} 的提示词字段`);
  addCrossSheetPatch(diff?.patchedUpdateConfigSheets, 'update', item => `${patchName(item)} 的更新参数`);
  addCrossSheetPatch(diff?.patchedExportConfigSheets, 'export', item => `${patchName(item)} 的世界书配置`);
  addCrossSheetPatch(diff?.patchedSchemaSheets, 'schema', item => `${patchName(item)} 的结构`);
  addCrossSheetPatch(diff?.patchedLockSheets, 'locks', item => `${patchName(item)} 的锁设置`);
  addCrossSheetPatch(diff?.renamedSheets, 'rename', item => `${String(item['beforeName'] ?? patchName(item))} 重命名为 ${String(item['afterName'] ?? patchName(item))}`);

  asList(diff?.movedSheets).forEach(item => {
    add(
      'cross_sheet_change',
      `跨表变更：调整表排序 ${item?.name || item?.sheetKey || ''}`,
      `cross:move:${item?.sheetKey}:${item?.fromIndex}:${item?.toIndex}`,
    );
  });
  return items;
}

export function getTurnApplyPayload(turn: VisualizerAssistantTurn): VisualizerAssistantTurnApplyPayload | null {
  if (turn.type === 'final') {
    const compileResult = turn.result.compileResult;
    const ops = turn.result.draft?.operations;
    if (!compileResult || !Array.isArray(ops) || ops.length === 0) return null;
    const candidateData = compileResult.candidateData && typeof compileResult.candidateData === 'object'
      ? compileResult.candidateData
      : null;
    if (!candidateData || !Object.keys(candidateData).length) return null;
    return {
      candidateData,
      orderedSheetKeys: Array.isArray(compileResult.orderedSheetKeys) ? [...compileResult.orderedSheetKeys] : [],
      deletedSheetKeys: asList(compileResult.deletedSheetKeys).map(String),
      lockChanges: asList(compileResult.lockChanges),
      focusSheetKey: compileResult.focusSheetKey || null,
      anchorSheetKey: turn.anchorSheetKey,
      baselineFingerprint: String(turn.baselineFingerprint || '').trim(),
      baseCatalogFingerprint: String(compileResult.baseCatalogFingerprint || '').trim(),
    };
  }
  return null;
}

export function createDraftFingerprintMemo_ACU(
  readTempData: () => Record<string, any> | null | undefined,
  builder: (tempData: Record<string, any>) => string,
): ComputedRef<string> {
  return computed(() => builder(readTempData() || {}));
}

export function useVisualizerAssistant() {
  const visualizer = useVisualizerStore();
  const toastStore = useToastStore();
  const logger = getUiLogger();

  if (
    !visualizer.assistantTableApiPreset
    && !visualizer.assistantUserRequest
    && !visualizer.assistantLatestResult
    && !visualizer.assistantTurns.length
  ) {
    visualizer.assistantTableApiPreset = resolveEffectiveTableApiPreset(visualizer);
  }

  const userRequest = computed({
    get: () => visualizer.assistantUserRequest,
    set: value => { visualizer.assistantUserRequest = String(value || ''); },
  });
  const tableApiPreset = computed({
    get: () => visualizer.assistantTableApiPreset,
    set: value => { visualizer.assistantTableApiPreset = String(value || ''); },
  });
  const isRunning = computed(() => visualizer.assistantIsRunning);
  const errorMessage = computed(() => visualizer.assistantErrorMessage);
  const rounds = computed(() => visualizer.assistantRounds as TemplateAssistantSessionRound_ACU[]);
  const latestResult = computed(() => visualizer.assistantLatestResult as TemplateAssistantSessionResult_ACU | null);
  const turns = computed(() => visualizer.assistantTurns as VisualizerAssistantTurn[]);
  const riskConfirmations = computed(() => visualizer.assistantRiskConfirmations);
  const currentDraftFingerprint = createDraftFingerprintMemo_ACU(
    () => visualizer.tempData,
    computeDraftFingerprint,
  );

  const apiPresetOptions = computed(() => {
    const bridge = getUiBridge();
    const presets = bridge ? bridge.runtime.services.settings.listApiPresets() : [];
    return [
      { value: '', label: '当前配置' },
      ...presets.map(preset => ({ value: preset.name, label: preset.name })),
    ];
  });

  const anchorSheetLabel = computed(() => {
    const key = latestResult.value?.draft?.selectedSheetKey || visualizer.currentSheetKey;
    const sheet = key && visualizer.tempData ? visualizer.tempData[key] : null;
    const name = String(sheet?.name || '').trim();
    if (!key) return '当前未选中表';
    return `${name || key} (${key})`;
  });

  const diffGroups = computed(() =>
    buildVisualizerAssistantDiffGroups(
      latestResult.value,
      latestResult.value?.draft?.selectedSheetKey || visualizer.currentSheetKey,
    ),
  );

  const highRiskItems = computed(() =>
    buildVisualizerAssistantHighRiskItems(
      latestResult.value,
      latestResult.value?.draft?.selectedSheetKey || visualizer.currentSheetKey,
    ),
  );

  function getTurnHighRiskItems(turn: VisualizerAssistantTurn): VisualizerAssistantRiskItem[] {
    if (turn.type === 'final') {
      return buildVisualizerAssistantHighRiskItems(
        turn.result,
        turn.result.draft?.selectedSheetKey || turn.anchorSheetKey,
      );
    }
    return [];
  }

  function isTurnAllHighRiskConfirmed(turn: VisualizerAssistantTurn): boolean {
    return getTurnHighRiskItems(turn).every((_, index) =>
      visualizer.assistantRiskConfirmations[`${turn.id}:${index}`] === true,
    );
  }

  const allHighRiskConfirmed = computed(() => {
    const result = latestResult.value;
    if (!result) return false;
    const target = turns.value
      .filter((turn): turn is Extract<VisualizerAssistantTurn, { type: 'final' }> => turn.type === 'final')
      .find(turn => turn.result === result);
    return target ? isTurnAllHighRiskConfirmed(target) : false;
  });

  const canApply = computed(() =>
    Boolean(latestResult.value)
    && !isRunning.value
    && allHighRiskConfirmed.value
    && latestResult.value?.session?.stopReason !== 'repair_retry_capped',
  );

  const sessionSummary = computed(() => {
    const session = latestResult.value?.session;
    if (!session) return '';
    return session.stopReason === 'completed'
      ? '已完成提案'
      : session.stopReason === 'empty_operations'
        ? 'AI 未生成任何修改（可继续重试）'
        : session.stopReason;
  });

  const lastFailure = computed<TemplateAssistantFailureInfo_ACU | null>(() =>
    latestResult.value?.session?.lastFailure ?? null,
  );

  const promptSegments = ref<TemplateAssistantPromptSegment_ACU[]>([]);
  const promptDirty = ref(false);

  function loadPromptSegments(): void {
    const bridge = getUiBridge();
    const saved = bridge?.runtime.services.settings.getActiveProfile().sections.templateAssistantPromptSegments;
    if (Array.isArray(saved) && saved.length > 0) {
      // AI-23: migrate legacy v2 protocol cards saved by older versions to
      // their v3 counterparts on load (user custom cards untouched).
      promptSegments.value = migrateLegacyV2ProtocolSegments(saved.map((seg: { role?: unknown; content?: unknown; deletable?: unknown; pinned?: unknown }) => ({
        role: String(seg?.role || 'SYSTEM'),
        content: String(seg?.content ?? ''),
        deletable: seg?.deletable !== false,
        pinned: seg?.pinned === true,
      })));
    } else {
      promptSegments.value = buildDefaultPromptSegments();
    }
    promptDirty.value = false;
  }

  async function savePrompt(): Promise<boolean> {
    const bridge = getUiBridge();
    if (!bridge) {
      toastStore.error('运行时未绑定，无法保存提示词。', { muteable: false });
      return false;
    }
    const settings = bridge.runtime.services.settings;
    const activeCode = settings.getActiveIsolationCode();
    const nextSegments = cloneData(promptSegments.value);
    const writeResult = await settings.withWrite(draft => {
      const profile = draft.profiles[activeCode];
      if (profile) profile.sections.templateAssistantPromptSegments = nextSegments;
    });
    if (!writeResult.ok) {
      toastStore.error(
        `提示词保存失败：${writeResult.error || '设置写入失败。'}`,
        { muteable: false },
      );
      return false;
    }
    promptDirty.value = false;
    toastStore.success('提示词已保存，下一次会话生效。', { muteable: false });
    return true;
  }

  function resetPrompt(): void {
    promptSegments.value = buildDefaultPromptSegments();
    promptDirty.value = true;
  }

  function addPromptSegment(position: 'top' | 'bottom'): void {
    const seg: TemplateAssistantPromptSegment_ACU = { role: 'SYSTEM', content: '', deletable: true };
    const next = promptSegments.value.slice();
    if (position === 'top') next.unshift(seg);
    else next.push(seg);
    promptSegments.value = next;
    promptDirty.value = true;
  }

  function deletePromptSegment(index: number): void {
    const target = promptSegments.value[index];
    if (!target || target.deletable === false) return;
    const next = promptSegments.value.slice();
    next.splice(index, 1);
    promptSegments.value = next;
    promptDirty.value = true;
  }

  function updatePromptSegment(index: number, patch: Partial<TemplateAssistantPromptSegment_ACU>): void {
    if (!promptSegments.value[index]) return;
    promptSegments.value = promptSegments.value.map((seg, i) => (i === index ? { ...seg, ...patch } : { ...seg }));
    promptDirty.value = true;
  }

  function importPromptFile(file: File): Promise<void> {
    return file
      .text()
      .then(text => JSON.parse(text))
      .then(parsed => {
        if (!Array.isArray(parsed)) throw new Error('提示词 JSON 必须是数组。');
        promptSegments.value = parsed.map((seg: any) => ({
          role: String(seg?.role || 'SYSTEM'),
          content: String(seg?.content ?? ''),
          deletable: seg?.deletable !== false,
        }));
        promptDirty.value = true;
        toastStore.success('提示词 JSON 已载入，保存后生效。', { muteable: false });
      })
      .catch(error => {
        toastStore.error(error instanceof Error ? error.message : '提示词 JSON 读取失败。', { muteable: false });
      });
  }

  function exportPrompt(): void {
    downloadJsonToHost_ACU('acu-visualizer-assistant-prompt.json', promptSegments.value);
  }

  loadPromptSegments();

  function appendErrorTurn(message: string, anchorSheetKey: string): void {
    visualizer.assistantTurns = [
      ...visualizer.assistantTurns,
      {
        id: createTurnId('error'),
        type: 'error',
        errorMessage: message,
        anchorSheetKey,
        createdAt: Date.now(),
      },
    ];
  }

  async function run(): Promise<boolean> {
    if (visualizer.assistantIsRunning) return false;
    const request = String(userRequest.value || '').trim();
    if (!request) {
      visualizer.assistantErrorMessage = '请输入改表需求。';
      return false;
    }
    if (!visualizer.tempData || !visualizer.currentSheetKey) {
      visualizer.assistantErrorMessage = '请先选中一张表后再使用 AI 改表助手。';
      return false;
    }
    const bridge = getUiBridge();
    if (!bridge) {
      visualizer.assistantErrorMessage = '运行时未绑定，无法调用 AI 改表助手。';
      return false;
    }

    const requestSheetKey = visualizer.currentSheetKey;
    const runId = ++activeAssistantRunId;
    const isCurrentRun = () => runId === activeAssistantRunId;
    const baselineFingerprint = computeDraftFingerprint(visualizer.tempData);
    activeAbortController = new AbortController();

    visualizer.assistantIsRunning = true;
    visualizer.assistantErrorMessage = '';
    visualizer.assistantRounds = [];
    visualizer.assistantLatestResult = null;
    visualizer.assistantRiskConfirmations = {};
    visualizer.assistantTurns = [
      ...visualizer.assistantTurns,
      {
        id: createTurnId('user'),
        type: 'user',
        userRequest: request,
        anchorSheetKey: requestSheetKey,
        createdAt: Date.now(),
      },
    ];

    try {
      const selectedPresetRaw = String(tableApiPreset.value || '').trim();
      const matchedPreset = selectedPresetRaw
        ? bridge.runtime.services.settings
            .listApiPresets()
            .find(preset => preset.id === selectedPresetRaw || preset.name === selectedPresetRaw)
        : undefined;
      const assistantService = bridge.runtime.services.templateAssistant as TemplateAssistantWithOptions;
      // AI-18/AI-20 (baseline): default v3 full-sheet protocol with multi-turn
      // priorTurns, sheetOrder and the table API preset — the assistant can
      // edit contents, locks, update/export configs, global injection and
      // sheet order, not just the 7 schema operations.
      const proposal = await assistantService.proposeChangesFromAi(
        cloneData(visualizer.tempData) as TableCatalog,
        request,
        activeAbortController.signal,
        {
          protocolVersion: 3,
          priorTurns: buildVisualizerAssistantPriorTurns(turns.value, requestSheetKey),
          sheetOrder: [...visualizer.sheetOrder],
          presetId: matchedPreset?.id ?? (selectedPresetRaw || undefined),
          promptSegments: promptSegments.value.map(seg => ({
            role: seg.role,
            content: seg.content,
            pinned: seg.pinned === true,
          })),
          anchorSheetKey: requestSheetKey,
        },
      );
      if (!isCurrentRun()) return false;
      const result = mapProposalToSessionResult(proposal, requestSheetKey);
      visualizer.assistantLatestResult = result;
      visualizer.assistantTurns = [
        ...visualizer.assistantTurns,
        {
          id: createTurnId('final'),
          type: 'final',
          userRequest: request,
          result,
          anchorSheetKey: requestSheetKey,
          createdAt: Date.now(),
          baselineFingerprint,
        },
      ];
      userRequest.value = '';
      if (!proposal.valid) {
        visualizer.assistantErrorMessage = proposal.errors.join('；');
        toastStore.warning(visualizer.assistantErrorMessage, { muteable: false });
        return false;
      }
      return true;
    } catch (error) {
      if (!isCurrentRun()) return false;
      const aborted =
        (error instanceof Error && (error.name === 'AbortError' || /aborted/i.test(error.message)))
        || (activeAbortController?.signal.aborted === true);
      if (aborted) {
        // User-initiated cancel is a normal stop, not an execution failure:
        // no error turn, no error toast.
        visualizer.assistantErrorMessage = '';
        return false;
      }
      const message = error instanceof Error ? error.message : 'AI 改表助手执行失败。';
      visualizer.assistantErrorMessage = message;
      appendErrorTurn(message, requestSheetKey);
      logger.warn('[UDB-V3 Visualizer Assistant] run failed:', error);
      toastStore.error(message, { muteable: false });
      return false;
    } finally {
      if (isCurrentRun()) {
        activeAbortController = null;
        visualizer.assistantIsRunning = false;
      }
    }
  }

  async function runWithRepairFeedback(feedbackText: string): Promise<boolean> {
    const combined = [String(userRequest.value || '').trim(), String(feedbackText || '').trim()]
      .filter(Boolean)
      .join('\n\n补充要求：');
    if (!combined) {
      visualizer.assistantErrorMessage = '请输入改表需求。';
      return false;
    }
    userRequest.value = combined;
    return run();
  }

  function cancel(): void {
    activeAbortController?.abort();
  }

  function setRiskConfirmation(turnId: string, index: number, value: boolean): void {
    visualizer.assistantRiskConfirmations[`${turnId}:${index}`] = value;
  }

  type SheetLikeForDiff = TableSheet | Record<string, unknown> | null | undefined;

  function sheetRecordForDiff(sheet: SheetLikeForDiff): Record<string, unknown> | null {
    if (!sheet || typeof sheet !== 'object') return null;
    return sheet as Record<string, unknown>;
  }

  function sheetHeadersForDiff(sheet: SheetLikeForDiff): unknown[] {
    const record = sheetRecordForDiff(sheet);
    const content = record?.['content'];
    if (!Array.isArray(content)) return [];
    const headerRow: unknown = content[0];
    return Array.isArray(headerRow) ? headerRow : [];
  }

  function sheetRowsForDiff(sheet: SheetLikeForDiff): unknown[] {
    const record = sheetRecordForDiff(sheet);
    const content = record?.['content'];
    return Array.isArray(content) ? content.slice(1) : [];
  }

  function sheetSchemaChanged(candidateSheet: SheetLikeForDiff, currentSheet: SheetLikeForDiff): boolean {
    const candidateRecord = sheetRecordForDiff(candidateSheet);
    const currentRecord = sheetRecordForDiff(currentSheet);
    const candidateHeaders = sheetHeadersForDiff(candidateSheet);
    const currentHeaders = sheetHeadersForDiff(currentSheet);
    if (String(candidateRecord?.['name'] ?? '') !== String(currentRecord?.['name'] ?? '')) return true;
    if (candidateHeaders.length !== currentHeaders.length) return true;
    return candidateHeaders.some((header: unknown, index: number): boolean => String(header ?? '') !== String(currentHeaders[index] ?? ''));
  }

  function sheetDataChanged(candidateSheet: SheetLikeForDiff, currentSheet: SheetLikeForDiff): boolean {
    const candidateRows: unknown[] = sheetRowsForDiff(candidateSheet);
    const currentRows: unknown[] = sheetRowsForDiff(currentSheet);
    if (candidateRows.length !== currentRows.length) return true;
    const candidateIds = candidateRows.map(row => String(Array.isArray(row) ? (row[0] ?? '') : ''));
    const currentIds = currentRows.map(row => String(Array.isArray(row) ? (row[0] ?? '') : ''));
    return candidateIds.some((id, index) => id !== currentIds[index]);
  }

  /** Same sheet changing both columns AND rows must be applied in two steps. */
  function findMixedSchemaAndDataSheet(payload: VisualizerAssistantTurnApplyPayload): string | null {
    const current = visualizer.tempData;
    if (!current) return null;
    for (const [sheetKey, candidateSheet] of Object.entries(payload.candidateData || {})) {
      if (!sheetKey.startsWith('sheet_')) continue;
      const currentSheet = current[sheetKey];
      if (!currentSheet || typeof currentSheet !== 'object') continue;
      if (sheetSchemaChanged(candidateSheet, currentSheet) && sheetDataChanged(candidateSheet, currentSheet)) {
        return String((currentSheet as { name?: unknown }).name || sheetKey);
      }
    }
    return null;
  }

  function getTurnApplyBlockReason(turn: VisualizerAssistantTurn): string {
    if (isRunning.value) return '会话运行中，暂不能应用。';
    if (visualizer.isSaving) return '保存进行中，暂不能应用。';
    const payload = getTurnApplyPayload(turn);
    if (!payload) return '这张卡片没有可应用的变更。';
    if (!isTurnAllHighRiskConfirmed(turn)) return '请先确认该卡片列出的所有高风险项。';
    if (payload.anchorSheetKey && payload.anchorSheetKey !== visualizer.currentSheetKey) {
      return '这份草稿属于其他锚点表，请切回原表或重新生成。';
    }
    // Wave 2 optimistic concurrency: the domain fingerprint stamped at
    // compile time must still match the current draft schema. A mismatch
    // means the structure changed after compilation and applying the
    // stale preview would clobber those newer edits.
    if (payload.baseCatalogFingerprint) {
      let currentFingerprint = '';
      try {
        currentFingerprint = computeCatalogFingerprint((visualizer.tempData || {}) as TableCatalog);
      } catch {
        currentFingerprint = '';
      }
      if (!currentFingerprint || currentFingerprint !== payload.baseCatalogFingerprint) {
        return '当前结构已变化，该草稿已失效，请重新生成。';
      }
    }
    if (!payload.baselineFingerprint || payload.baselineFingerprint !== currentDraftFingerprint.value) {
      return '当前结构已变化，该草稿已失效，请重新生成。';
    }
    const mixedSheet = findMixedSchemaAndDataSheet(payload);
    if (mixedSheet) {
      return `表「${mixedSheet}」同时改了列结构和行数据，请分两步应用：先生成只改结构的草稿并保存，再生成只改数据的草稿。`;
    }
    return '';
  }

  function canApplyTurn(turn: VisualizerAssistantTurn): boolean {
    return !isRunning.value && Boolean(getTurnApplyPayload(turn)) && getTurnApplyBlockReason(turn) === '';
  }

  function applyTurnDraft(turn: VisualizerAssistantTurn): boolean {
    const blockReason = getTurnApplyBlockReason(turn);
    if (blockReason) {
      toastStore.warning(blockReason, { muteable: false });
      return false;
    }
    const payload = getTurnApplyPayload(turn);
    if (!payload) return false;
    visualizer.tempData = cloneData(payload.candidateData);
    visualizer.sheetOrder = [...payload.orderedSheetKeys];
    const deleted = new Set<string>(visualizer.deletedSheetKeys || []);
    payload.deletedSheetKeys.forEach(key => deleted.add(key));
    visualizer.deletedSheetKeys = [...deleted];
    if (Array.isArray(payload.lockChanges) && payload.lockChanges.length > 0) {
      try {
        visualizer.queueLockChanges(cloneData(payload.lockChanges));
      } catch {
        toastStore.warning('AI 草稿已应用，但附带的锁变更未能排入编辑器；请手动核对锁定设置。', { muteable: false });
      }
    }
    // Restore focus: prefer the proposal's focus sheet, fall back when the
    // current sheet was deleted by the draft so the editor never strands
    // the user on a sheet that no longer exists.
    const focusCandidates = [
      payload.focusSheetKey,
      visualizer.currentSheetKey,
      payload.orderedSheetKeys[0] || null,
    ];
    const nextFocus = focusCandidates.find(
      key => typeof key === 'string' && key.length > 0 && !!visualizer.tempData?.[key],
    ) || null;
    if (nextFocus) {
      visualizer.currentSheetKey = nextFocus;
    }
    visualizer.setDirty(true);
    toastStore.success('AI 草稿已应用到编辑器，保存前不会写回聊天。', { muteable: false });
    return true;
  }

  function applyLatestDraft(): boolean {
    const result = latestResult.value;
    if (!result) return false;
    const target = [...turns.value]
      .reverse()
      .find((turn): turn is Extract<VisualizerAssistantTurn, { type: 'final' }> => turn.type === 'final' && turn.result === result);
    return target ? applyTurnDraft(target) : false;
  }

  function deleteTurn(turnId: string): boolean {
    if (isRunning.value) {
      toastStore.warning('会话运行中，暂不能删除记录。', { muteable: false });
      return false;
    }
    visualizer.removeAssistantTurn(turnId);
    return true;
  }

  async function regenerateFromUserTurn(turn: VisualizerAssistantTurn): Promise<boolean> {
    if (isRunning.value || turn.type !== 'user') return false;
    const request = String(turn.userRequest || '').trim();
    if (!request) return false;
    visualizer.truncateAssistantTurnsFrom(turn.id);
    userRequest.value = request;
    return run();
  }

  function syncApiPresetFromCurrentSheet(): void {
    visualizer.assistantTableApiPreset = resolveEffectiveTableApiPreset(visualizer);
  }

  function getTurnRawText(turn: VisualizerAssistantTurn): string {
    if (turn.type === 'round') return String(turn.roundData.aiRawText || '');
    if (turn.type === 'final') return String(turn.result.aiRawText || '');
    if (turn.type === 'error') return String(turn.rawText || '');
    return '';
  }

  function getTurnValidationError(turn: VisualizerAssistantTurn): string {
    if (turn.type === 'final' && turn.result.session.lastFailure?.message) {
      return turn.result.session.lastFailure.message;
    }
    return '';
  }

  function getTurnSummary(turn: VisualizerAssistantTurn): string {
    if (turn.type === 'user') return turn.userRequest;
    if (turn.type === 'error') return turn.errorMessage;
    if (turn.type === 'round') return turn.roundData.draft.summary || '无摘要';
    return turn.result.draft.summary || '无摘要';
  }

  function getTurnSessionSummary(turn: VisualizerAssistantTurn): string {
    if (turn.type !== 'final') return '';
    return turn.result.session.stopReason === 'completed' ? '已完成提案' : turn.result.session.stopReason;
  }

  function getTurnWarnings(turn: VisualizerAssistantTurn): string[] {
    if (turn.type === 'round') return asList(turn.roundData.draft.warnings).map(String);
    if (turn.type === 'final') return asList(turn.result.draft.warnings).map(String);
    return [];
  }

  function getTurnDiffGroups(turn: VisualizerAssistantTurn): VisualizerAssistantDiffGroup[] {
    if (turn.type === 'final') {
      return buildVisualizerAssistantDiffGroups(turn.result, turn.result.draft.selectedSheetKey || turn.anchorSheetKey);
    }
    return [];
  }

  watch(
    () => [visualizer.currentSheetKey, visualizer.openTick, visualizer.lastLoadedAt],
    () => {
      activeAbortController?.abort();
      if (isRunning.value) {
        activeAssistantRunId += 1;
        visualizer.assistantIsRunning = false;
        visualizer.assistantErrorMessage = '会话已失效（结构变化或切表）。';
      }
      syncApiPresetFromCurrentSheet();
    },
  );

  return {
    userRequest,
    tableApiPreset,
    apiPresetOptions,
    anchorSheetLabel,
    isRunning,
    errorMessage,
    rounds,
    latestResult,
    turns,
    riskConfirmations,
    diffGroups,
    highRiskItems,
    allHighRiskConfirmed,
    canApply,
    sessionSummary,
    lastFailure,
    promptSegments,
    promptDirty,
    loadPromptSegments,
    savePrompt,
    resetPrompt,
    addPromptSegment,
    deletePromptSegment,
    updatePromptSegment,
    importPromptFile,
    exportPrompt,
    run,
    cancel,
    setRiskConfirmation,
    applyLatestDraft,
    getTurnHighRiskItems,
    isTurnAllHighRiskConfirmed,
    getTurnApplyPayload,
    getTurnApplyBlockReason,
    canApplyTurn,
    applyTurnDraft,
    syncApiPresetFromCurrentSheet,
    runWithRepairFeedback,
    deleteTurn,
    regenerateFromUserTurn,
    getTurnRawText,
    getTurnValidationError,
    getTurnSummary,
    getTurnSessionSummary,
    getTurnWarnings,
    getTurnDiffGroups,
  };
}
