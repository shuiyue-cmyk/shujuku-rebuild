/**
 * 模板提交被要求确认删除表或列时，等待用户确认。
 * 重提前核对聊天身份，并带上删除确认标志。
 */
import type { TableCatalog } from '../../core/table-model';
import {
  CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU,
  captureChatActionScope_ACU,
  isChatActionScopeCurrent_ACU,
} from './chat-action-scope';

export const DESTRUCTIVE_TEMPLATE_CHANGED_MESSAGE_ACU = '模板变更内容在确认期间发生变化，请重新确认后提交。';

export function isDestructiveTemplateBlocker_ACU(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return /删除|drop|remove|destructive|DESTRUCTIVE/i.test(trimmed);
}

export function isStaleRevisionConflict_ACU(result: unknown): boolean {
  return !!result
    && typeof result === 'object'
    && (result as { saved?: unknown }).saved === false
    && /^V2 stale_revision_conflict(?:\b|:)/.test(String((result as { error?: unknown }).error || ''));
}

function readSheetHeaders(catalog: TableCatalog | null | undefined, sheetKey: string): string[] {
  const entry = catalog?.[sheetKey];
  if (!entry || typeof entry !== 'object') return [];
  const content = (entry as { content?: unknown }).content;
  if (!Array.isArray(content) || !Array.isArray(content[0])) return [];
  return (content[0] as unknown[]).slice(1).map(cell => String(cell ?? '').trim()).filter(Boolean);
}

/**
 * Computes the user-facing blockers for switching from `currentCatalog` to
 * `targetCatalog`: sheets that would be deleted and columns that would be
 * dropped. Shared by every template-switch flow so the destructive
 * confirmation cannot be bypassed by a path that forgets to compute them.
 */
export function computeDestructiveTemplateBlockers_ACU(
  currentCatalog: TableCatalog | null | undefined,
  targetCatalog: TableCatalog | null | undefined,
): string[] {
  if (!currentCatalog || !targetCatalog) return [];
  const blockers: string[] = [];
  for (const sheetKey of Object.keys(currentCatalog)) {
    if (!sheetKey.startsWith('sheet_')) continue;
    const entry = currentCatalog[sheetKey];
    if (!entry || typeof entry !== 'object') continue;
    const tableName = String((entry as { name?: unknown }).name || sheetKey);
    const targetEntry = targetCatalog[sheetKey];
    if (!targetEntry || typeof targetEntry !== 'object') {
      blockers.push(`将删除表「${tableName}」（${sheetKey}）`);
      continue;
    }
    const targetHeaders = new Set(readSheetHeaders(targetCatalog, sheetKey).map(h => h.toLowerCase()));
    const droppedCols = readSheetHeaders(currentCatalog, sheetKey)
      .filter(h => !targetHeaders.has(h.toLowerCase()));
    if (droppedCols.length > 0) {
      blockers.push(`表「${tableName}」将删除列：${droppedCols.join('、')}`);
    }
  }
  return blockers;
}

/**
 * True when both catalogs declare the same sheets with the same headers
 * (case-insensitive). Used to decide whether clearing a chat template
 * override is truthful without re-applying the global template.
 */
export function catalogsSchemaEqual_ACU(
  left: TableCatalog | null | undefined,
  right: TableCatalog | null | undefined,
): boolean {
  if (!left || !right) return false;
  const leftKeys = Object.keys(left).filter(key => key.startsWith('sheet_')).sort();
  const rightKeys = Object.keys(right).filter(key => key.startsWith('sheet_')).sort();
  if (leftKeys.length !== rightKeys.length || leftKeys.some((key, i) => key !== rightKeys[i])) {
    return false;
  }
  for (const key of leftKeys) {
    const a = readSheetHeaders(left, key).map(h => h.toLowerCase());
    const b = readSheetHeaders(right, key).map(h => h.toLowerCase());
    if (a.length !== b.length || a.some((h, i) => h !== b[i])) return false;
  }
  return true;
}

/** 被破坏性确认拦下时返回待删表/列的 blockers；否则 null。 */
export function extractDestructiveTemplateBlockers_ACU(result: unknown): string[] | null {
  if (!result || typeof result !== 'object') return null;
  const record = result as { saved?: unknown; blockers?: unknown };
  if (record.saved !== false || !Array.isArray(record.blockers)) return null;
  const blockers = record.blockers.filter(isDestructiveTemplateBlocker_ACU);
  return blockers.length > 0 ? blockers : null;
}

export async function applyTemplateWithDestructiveConfirm_ACU(
  apply: (destructiveChangeConfirmed: boolean, destructiveConfirmation?: string) => Promise<any>,
  options: {
    confirm: (destructiveBlockers: string[]) => Promise<boolean>;
    signal?: AbortSignal | null;
  },
): Promise<any> {
  const scope = captureChatActionScope_ACU();
  const applyWithSingleStaleRetry = async (request: () => Promise<any>): Promise<any> => {
    const firstAttempt = await request();
    if (!isStaleRevisionConflict_ACU(firstAttempt)) return firstAttempt;
    if (options.signal?.aborted) return firstAttempt;
    if (!isChatActionScopeCurrent_ACU(scope)) {
      return { saved: false, error: CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU, blockers: [] };
    }
    return request();
  };

  const firstResult = await applyWithSingleStaleRetry(() => apply(false));
  const confirmedBlockers = extractDestructiveTemplateBlockers_ACU(firstResult);
  if (!confirmedBlockers) return firstResult;
  if (!(await options.confirm(confirmedBlockers))) return firstResult;
  if (!isChatActionScopeCurrent_ACU(scope)) {
    return { saved: false, error: CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU, blockers: [] };
  }
  if (options.signal?.aborted) return { saved: false, error: '模板提交已取消。', blockers: [] };
  const destructiveConfirmation = (firstResult as { destructiveConfirmation?: unknown }).destructiveConfirmation;
  if (typeof destructiveConfirmation !== 'string' || !destructiveConfirmation) {
    return { saved: false, error: DESTRUCTIVE_TEMPLATE_CHANGED_MESSAGE_ACU, blockers: [] };
  }
  return applyWithSingleStaleRetry(() => apply(true, destructiveConfirmation));
}
