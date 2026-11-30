import { getChatArray_ACU, saveChatToHost_ACU } from '../../data/gateways/chat-gateway';
import {
  getChatScopedConfigContainer_ACU,
  normalizeChatScopedConfigContainer_ACU,
  setChatScopedConfigContainer_ACU,
} from '../../data/storage/chat-history';
import {
  FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY_ACU,
  FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME_ACU,
  type FlightModeState_ACU,
} from '../../shared/models/flight-mode-model';
import type { Sheet_ACU } from '../../shared/models/table-data';
import { currentChatFileIdentifier_ACU, currentJsonTableData_ACU, getCurrentIsolationKey_ACU } from '../runtime/state-manager';
import { deleteTableLocksForSheet_ACU, setSpecialIndexLockEnabled_ACU } from '../runtime/helpers-table-lock';
import { applyChatTemplateSnapshotWithReconciliation_ACU } from '../template/template-preset-service';
import {
  getCurrentChatTemplateScopeState_ACU,
  getGlobalTemplateSnapshotForCurrentProfile_ACU,
} from '../template/chat-scope/chat-scope-template';
import { buildFlightModeBigSummarySheet_ACU } from './big-summary-sheet-def';
import {
  canEnableFlightMode_ACU,
  getCurrentFlightModeState_ACU,
  normalizeFlightModeState_ACU,
} from './flight-mode-state';

export type FlightModeTransitionResult_ACU = {
  ok: boolean;
  reason?: 'already_enabled' | 'already_disabled' | 'chronicle_not_found' | 'too_many_visible_chronicle_rows' | 'template_unavailable' | 'big_summary_sheet_key_conflict' | 'restore_archive_missing' | 'template_scope_changed' | 'commit_failed' | 'big_summary_sheet_key_unresolved' | 'state_persist_failed';
  visibleChronicleRowCount?: number;
  error?: string;
  blockers?: string[];
};

export interface DisableFlightModeOptions_ACU {
  confirmTemplateScopeChange?: boolean;
}

function cloneValue_ACU<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function findSheetByName_ACU(data: Record<string, any> | null | undefined, name: string): { key: string; sheet: Sheet_ACU } | null {
  if (!data || typeof data !== 'object') return null;
  for (const [key, sheet] of Object.entries(data)) {
    if (!key.startsWith('sheet_')) continue;
    if ((sheet as any)?.name === name) return { key, sheet: sheet as Sheet_ACU };
  }
  return null;
}

function getEffectiveTemplateScope_ACU() {
  return getCurrentChatTemplateScopeState_ACU({ isolationKey: getCurrentIsolationKey_ACU() })
    || getGlobalTemplateSnapshotForCurrentProfile_ACU();
}

function parseTemplateScope_ACU(scope: { templateStr?: string } | null | undefined): Record<string, any> | null {
  if (!scope?.templateStr) return null;
  try {
    const parsed = JSON.parse(scope.templateStr);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (_) {
    return null;
  }
}

function recoverRestoreTemplateFromEnabledScope_ACU(
  currentState: FlightModeState_ACU,
): { template: Record<string, any>; presetName: string } | null {
  const archive = currentState.archive;
  if (!archive?.templateScopeWasAbsent || !archive.chronicleExportConfig) return null;
  const effectiveScope = getEffectiveTemplateScope_ACU();
  const template = parseTemplateScope_ACU(effectiveScope);
  if (!template) return null;

  const summaryKeys = Object.entries(template)
    .filter(([key, sheet]) => key === currentState.bigSummarySheetKey || (key.startsWith('sheet_') && (sheet as any)?.name === FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME_ACU))
    .map(([key]) => key);
  if (summaryKeys.length === 0) return null;
  summaryKeys.forEach(key => delete template[key]);

  const chronicle = findSheetByName_ACU(template, '纪要表');
  if (!chronicle) return null;
  chronicle.sheet.exportConfig = cloneValue_ACU(archive.chronicleExportConfig);
  return { template, presetName: String((effectiveScope as any)?.presetName || '') };
}

function parseEffectiveTemplate_ACU(): Record<string, any> | null {
  return parseTemplateScope_ACU(getEffectiveTemplateScope_ACU());
}

function getCurrentEffectiveTemplateText_ACU(): string | null {
  return getEffectiveTemplateScope_ACU()?.templateStr || null;
}

async function persistFlightModeState_ACU(next: FlightModeState_ACU): Promise<void> {
  const chat = getChatArray_ACU();
  const chatIdentity = String(currentChatFileIdentifier_ACU || '');
  const originalContainer = getChatScopedConfigContainer_ACU(chat);
  const container = normalizeChatScopedConfigContainer_ACU(originalContainer);
  const isolationKey = String(getCurrentIsolationKey_ACU() ?? '');
  const states = container.flightModeByIsolationKey;
  container.flightModeByIsolationKey = {
    ...(states && typeof states === 'object' && !Array.isArray(states) ? states : {}),
    [isolationKey]: normalizeFlightModeState_ACU(next),
  };
  try {
    if (getChatArray_ACU() !== chat || String(currentChatFileIdentifier_ACU || '') !== chatIdentity) {
      throw new Error('聊天已切换，飞行模式状态未写入当前聊天。');
    }
    setChatScopedConfigContainer_ACU(chat, container);
    await saveChatToHost_ACU();
    if (getChatArray_ACU() !== chat || String(currentChatFileIdentifier_ACU || '') !== chatIdentity) {
      throw new Error('聊天已在飞行模式状态保存期间切换。');
    }
  } catch (error) {
    if (getChatArray_ACU() === chat && String(currentChatFileIdentifier_ACU || '') === chatIdentity) {
      try {
        setChatScopedConfigContainer_ACU(chat, originalContainer);
        await saveChatToHost_ACU();
      } catch (_) {
      }
    }
    throw error;
  }
}

type FlightModeChatAnchor_ACU = { chat: any[]; firstMessage: unknown; chatKey: string; isolationKey: string };

function captureFlightModeChatAnchor_ACU(): FlightModeChatAnchor_ACU {
  const chat = getChatArray_ACU();
  return {
    chat,
    firstMessage: Array.isArray(chat) ? chat[0] : undefined,
    chatKey: String(currentChatFileIdentifier_ACU || ''),
    isolationKey: String(getCurrentIsolationKey_ACU() || ''),
  };
}

function isSameFlightModeChat_ACU(anchor: FlightModeChatAnchor_ACU): boolean {
  const chat = getChatArray_ACU();
  return chat === anchor.chat
    && (Array.isArray(chat) ? chat[0] : undefined) === anchor.firstMessage
    && String(currentChatFileIdentifier_ACU || '') === anchor.chatKey
    && String(getCurrentIsolationKey_ACU() || '') === anchor.isolationKey;
}

const FLIGHT_MODE_CHAT_SWITCHED_ERROR_ACU = '操作期间已切换聊天，未在当前聊天上做任何模板回滚。原聊天的模板可能已改动但飞行模式状态未保存，请回到原聊天检查后重试。';

async function compensateTemplateCommit_ACU(
  originalTemplate: Record<string, any> | null,
  options: { source: string; presetName?: string; hardDeleteMissingSheets?: boolean; anchor: FlightModeChatAnchor_ACU },
): Promise<{ ok: boolean; error?: string; blockers?: string[] }> {
  if (!isSameFlightModeChat_ACU(options.anchor)) return { ok: false, error: FLIGHT_MODE_CHAT_SWITCHED_ERROR_ACU };
  if (!originalTemplate) return { ok: false, error: '没有可验证的原始模板，无法补偿模板提交。' };
  try {
    const result: any = await applyChatTemplateSnapshotWithReconciliation_ACU(originalTemplate, {
      source: options.source,
      presetName: options.presetName || '',
      hardDeleteMissingSheets: options.hardDeleteMissingSheets,
      destructiveChangeConfirmed: options.hardDeleteMissingSheets === true,
      expectedChatContext: { firstMessage: options.anchor.firstMessage },
    });
    if (!result?.saved) {
      return {
        ok: false,
        error: result?.error || '补偿模板提交失败。',
        blockers: result?.blockers || [],
      };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function enableFlightMode_ACU(): Promise<FlightModeTransitionResult_ACU> {
  const currentState = getCurrentFlightModeState_ACU();
  if (currentState.enabled) return { ok: true, reason: 'already_enabled' };

  const check = canEnableFlightMode_ACU(currentJsonTableData_ACU);
  if (!check.canEnable) return { ok: false, reason: check.reason, visibleChronicleRowCount: check.visibleChronicleRowCount };

  const template = parseEffectiveTemplate_ACU();
  if (!template) return { ok: false, reason: 'template_unavailable' };
  const chatAnchor = captureFlightModeChatAnchor_ACU();

  const chronicleEntry = findSheetByName_ACU(template, '纪要表');
  if (!chronicleEntry) return { ok: false, reason: 'chronicle_not_found', visibleChronicleRowCount: check.visibleChronicleRowCount };
  if (findSheetByName_ACU(template, FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME_ACU)) {
    return { ok: false, reason: 'big_summary_sheet_key_conflict', visibleChronicleRowCount: check.visibleChronicleRowCount };
  }

  const nextTemplate = cloneValue_ACU(template);
  const nextChronicle = findSheetByName_ACU(nextTemplate, '纪要表')!.sheet;
  const originalExportConfig = cloneValue_ACU(nextChronicle.exportConfig);
  nextChronicle.exportConfig = {
    ...nextChronicle.exportConfig,
    entryType: 'constant',
    extraIndexEnabled: false,
  };
  nextTemplate[FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY_ACU] = buildFlightModeBigSummarySheet_ACU(nextChronicle, nextTemplate);

  const scopeBeforeEnable = getCurrentChatTemplateScopeState_ACU({ isolationKey: getCurrentIsolationKey_ACU() });
  const effectiveScopeBeforeEnable = getEffectiveTemplateScope_ACU();
  const committed: any = await applyChatTemplateSnapshotWithReconciliation_ACU(nextTemplate, {
    source: 'flight_mode_enable',
    presetName: getEffectiveTemplateScope_ACU()?.presetName || '',
  });
  if (!committed?.saved) {
    return {
      ok: false,
      reason: 'commit_failed',
      visibleChronicleRowCount: check.visibleChronicleRowCount,
      ...(committed?.error ? { error: committed.error } : {}),
      ...(committed?.blockers?.length ? { blockers: committed.blockers } : {}),
    };
  }

  const resolved = isSameFlightModeChat_ACU(chatAnchor)
    ? findSheetByName_ACU(currentJsonTableData_ACU, FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME_ACU)
    : null;
  if (!resolved) {
    const compensation = await compensateTemplateCommit_ACU(template, {
      source: 'flight_mode_enable_key_resolution_rollback',
      presetName: effectiveScopeBeforeEnable?.presetName || '',
      hardDeleteMissingSheets: true,
      anchor: chatAnchor,
    });
    return {
      ok: false,
      reason: 'big_summary_sheet_key_unresolved',
      visibleChronicleRowCount: check.visibleChronicleRowCount,
      ...(compensation.ok ? {} : { error: compensation.error || '模板补偿失败。', blockers: compensation.blockers || [] }),
    };
  }

  try {
    await persistFlightModeState_ACU({
      enabled: true,
      enabledAt: Date.now(),
      hiddenRowIds: [],
      bigSummarySheetKey: resolved.key,
      archive: {
        chronicleExportConfig: originalExportConfig,
        templateScope: effectiveScopeBeforeEnable === null ? undefined : cloneValue_ACU(effectiveScopeBeforeEnable),
        templateScopeWasAbsent: scopeBeforeEnable === null,
        enabledTemplateStr: getCurrentEffectiveTemplateText_ACU() || undefined,
      },
    });
  } catch (error) {
    const compensation = await compensateTemplateCommit_ACU(template, {
      source: 'flight_mode_enable_state_rollback',
      presetName: effectiveScopeBeforeEnable?.presetName || '',
      hardDeleteMissingSheets: true,
      anchor: chatAnchor,
    });
    return {
      ok: false,
      reason: 'state_persist_failed',
      visibleChronicleRowCount: check.visibleChronicleRowCount,
      error: compensation.ok
        ? (error instanceof Error ? error.message : String(error))
        : `${error instanceof Error ? error.message : String(error)}；模板补偿失败：${compensation.error || '未知错误'}`,
      blockers: compensation.blockers || [],
    };
  }
  setSpecialIndexLockEnabled_ACU(resolved.key, false);
  return { ok: true, visibleChronicleRowCount: check.visibleChronicleRowCount };
}

export async function disableFlightMode_ACU(options: DisableFlightModeOptions_ACU = {}): Promise<FlightModeTransitionResult_ACU> {
  const currentState = getCurrentFlightModeState_ACU();
  if (!currentState.enabled) return { ok: true, reason: 'already_disabled' };

  const archive = currentState.archive;
  const archivedScope = archive?.templateScope as { templateStr?: string; presetName?: string } | undefined;
  let restoreTemplate = parseTemplateScope_ACU(archivedScope);
  let restorePresetName = String(archivedScope?.presetName || '');
  if (!restoreTemplate) {
    const recovered = recoverRestoreTemplateFromEnabledScope_ACU(currentState);
    restoreTemplate = recovered?.template || null;
    restorePresetName = recovered?.presetName || '';
  }
  if (!restoreTemplate) {
    return {
      ok: false,
      reason: 'restore_archive_missing',
      error: '飞行模式缺少可验证的启用前模板归档，无法安全恢复纪要配置并删除大总结表。',
    };
  }

  const enabledTemplateStr = String(archive?.enabledTemplateStr || '');
  const currentTemplateStr = getCurrentEffectiveTemplateText_ACU();
  const enabledTemplateForRollback = parseTemplateScope_ACU({ templateStr: currentTemplateStr || enabledTemplateStr });
  if (enabledTemplateStr && currentTemplateStr && enabledTemplateStr !== currentTemplateStr && !options.confirmTemplateScopeChange) {
    return { ok: false, reason: 'template_scope_changed' };
  }

  const bigSummaryKey = currentState.bigSummarySheetKey;
  const chatAnchor = captureFlightModeChatAnchor_ACU();
  const committed: any = await applyChatTemplateSnapshotWithReconciliation_ACU(restoreTemplate, {
    source: 'flight_mode_disable',
    presetName: restorePresetName,
    hardDeleteMissingSheets: true,
    destructiveChangeConfirmed: true,
  });
  if (!committed?.saved) {
    return {
      ok: false,
      reason: 'commit_failed',
      ...(committed?.error ? { error: committed.error } : {}),
      ...(committed?.blockers?.length ? { blockers: committed.blockers } : {}),
    };
  }

  try {
    await persistFlightModeState_ACU({
      enabled: false,
      enabledAt: 0,
      hiddenRowIds: [],
      bigSummarySheetKey: bigSummaryKey,
    });
  } catch (error) {
    const compensation = await compensateTemplateCommit_ACU(enabledTemplateForRollback, {
      source: 'flight_mode_disable_state_rollback',
      presetName: restorePresetName,
      hardDeleteMissingSheets: false,
      anchor: chatAnchor,
    });
    return {
      ok: false,
      reason: 'state_persist_failed',
      error: compensation.ok
        ? (error instanceof Error ? error.message : String(error))
        : `${error instanceof Error ? error.message : String(error)}；模板补偿失败：${compensation.error || '未知错误'}`,
      blockers: compensation.blockers || [],
    };
  }
  deleteTableLocksForSheet_ACU(bigSummaryKey);
  return { ok: true };
}
