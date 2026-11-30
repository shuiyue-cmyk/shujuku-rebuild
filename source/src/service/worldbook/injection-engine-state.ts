import { clearRuntimeOnlyPendingSheets_ACU } from '../table/runtime-only-pending-state';
import {
  getCurrentWorldbookConfig_ACU
} from '../settings/settings-readers';
import {
  CHAT_SHEET_GUIDE_FIELD_ACU
} from '../../data/storage/chat-history';
import {
  currentChatFileIdentifier_ACU,
  currentJsonTableData_ACU,
  generationGate_ACU,
  getCurrentIsolationKey_ACU,
  settings_ACU,
  _set_currentChatFileIdentifier_ACU,
  _set_allChatMessages_ACU,
  _set_currentJsonTableData_ACU,
  _set_independentTableStates_ACU,
  _set_lastTotalAiMessages_ACU,
  _set_pendingFinalGenerationGreenlights_ACU
} from '../runtime/state-manager';
import {
  getLorebookEntries_ACU,
  deleteLorebookEntries_ACU,
  getCurrentCharacterWorldbookBinding_ACU,
  getCurrentCharPrimaryLorebook_ACU as gwGetCurrentCharPrimaryLorebook_ACU,
  listLorebooks_ACU,
  resolveLorebookNameFromList_ACU
} from '../../data/gateways/worldbook-gateway';
import {
  getChatArray_ACU,
  saveChatToHost_ACU
} from '../../data/gateways/chat-gateway';
import {
  applyPlotWorldbookSelectionForCurrentCharacter_ACU,
  loadSettings_ACU,
  saveSettings_ACU
} from '../settings/settings-service';
import {
  getSortedSheetKeys_ACU
} from '../template/chat-scope';
import {
  deleteAllGeneratedEntries_ACU,
  loadAllChatMessages_ACU
} from './pipeline';
import {
  cleanChatName_ACU,
  cloneScopedConfigData_ACU,
  getChatFirstLayerMessage_ACU,
  logDebug_ACU,
  logError_ACU,
  logWarn_ACU
} from '../../shared/utils';
import {
  getImportStablePrefix_ACU
} from '../../shared/constants';

import {
  purgeSheetKeysFromMessage_ACU
} from '../../data/repositories/chat-message-data-repo';
import {
  runTableWriteTransaction_ACU
} from '../table/table-write-transaction';
import {
  releaseFinalGenerationGreenlightsForChatSwitch_ACU,
  resetPlotAgentWorldbookSessionSnapshot_ACU
} from '../agent/agent-worldbook-takeover';

  export function releaseAgentGreenlightsOfPreviousChat_ACU(includeCurrentScope: boolean): void {
    _set_pendingFinalGenerationGreenlights_ACU([]);
    releaseFinalGenerationGreenlightsForChatSwitch_ACU({ includeCurrentScope }).catch(error => {
      logWarn_ACU('[Agent世界书] 切换聊天时收回正文绿灯失败：', error);
    });
  }

  async function enforceCleanupOfCharacterWorldbook_ACU() {
      await new Promise(resolve => setTimeout(resolve, 1500));

      const worldbookConfig = getCurrentWorldbookConfig_ACU();
      if (worldbookConfig && worldbookConfig.injectionTarget && worldbookConfig.injectionTarget !== 'character') {
          logDebug_ACU('Enforcing cleanup of character bound worldbook...');
          try {
              const charLorebook = await gwGetCurrentCharPrimaryLorebook_ACU();
              if (charLorebook) {
                  if (charLorebook !== worldbookConfig.injectionTarget) {
                      logDebug_ACU(`Cleaning up bound worldbook "${charLorebook}" as target is "${worldbookConfig.injectionTarget}"`);
                      await deleteAllGeneratedEntries_ACU(charLorebook);
                  }
              }
          } catch (e) {
              logWarn_ACU('Failed to enforce cleanup of character worldbook:', e);
          }
      }
  }

  export type ScriptStateResetReason_ACU = 'chat_changed' | 'startup_restore';

  export async function resetScriptStateForNewChat_ACU(
    chatFileName: string,
    { reason = 'startup_restore' }: { reason?: ScriptStateResetReason_ACU } = {},
  ) {
    if (!chatFileName || typeof chatFileName !== 'string' || chatFileName.trim() === '' || chatFileName.trim() === 'null') {
        if (!Array.isArray(getChatArray_ACU()) || getChatArray_ACU().length === 0) {
            logDebug_ACU(`ACU: Received invalid chat file name "${chatFileName}" with no active chat. Clearing runtime state.`);
            releaseAgentGreenlightsOfPreviousChat_ACU(false);
            resetPlotAgentWorldbookSessionSnapshot_ACU();
            _set_currentChatFileIdentifier_ACU('');
            _set_currentJsonTableData_ACU(null);
            _set_independentTableStates_ACU({});
            _set_allChatMessages_ACU([]);
            _set_lastTotalAiMessages_ACU(0);
            generationGate_ACU.lastUserMessageId = null;
            generationGate_ACU.lastUserMessageText = '';
            generationGate_ACU.lastUserMessageAt = 0;
            generationGate_ACU.lastUserSendIntentAt = 0;
            generationGate_ACU.lastGeneration = null;
            generationGate_ACU.generationSeq = 0;
            generationGate_ACU.activeGenerations = [];
            return;
        }
        logWarn_ACU(`ACU: Received invalid chat file name: "${chatFileName}". This can happen after an update error. Ignoring event to preserve current state.`);
        return;
    }

    logDebug_ACU(`ACU: Resetting script state for new chat: "${chatFileName}"`);
    
    const previousChatFileIdentifier_ACU = String(currentChatFileIdentifier_ACU || '');
    _set_currentChatFileIdentifier_ACU(cleanChatName_ACU(chatFileName));
    const switchedToAnotherChat_ACU = reason === 'chat_changed'
      && previousChatFileIdentifier_ACU !== ''
      && previousChatFileIdentifier_ACU !== cleanChatName_ACU(chatFileName);

    loadSettings_ACU();

    const plotSelection = applyPlotWorldbookSelectionForCurrentCharacter_ACU();
    logDebug_ACU(`ACU: Plot worldbook selection for "${plotSelection.scopeKey || '(deferred)'}" -> ${plotSelection.outcome} (reason: ${reason})`);

    if (switchedToAnotherChat_ACU) releaseAgentGreenlightsOfPreviousChat_ACU(true);
    resetPlotAgentWorldbookSessionSnapshot_ACU();

    _set_currentJsonTableData_ACU(null);
    clearRuntimeOnlyPendingSheets_ACU();
    _set_independentTableStates_ACU({});
    _set_allChatMessages_ACU([]);
    _set_lastTotalAiMessages_ACU(0);

    generationGate_ACU.lastUserMessageId = null;
    generationGate_ACU.lastUserMessageText = '';
    generationGate_ACU.lastUserMessageAt = 0;
    generationGate_ACU.lastUserSendIntentAt = 0;
    generationGate_ACU.lastGeneration = null;
    generationGate_ACU.generationSeq = 0;
    generationGate_ACU.activeGenerations = [];
    generationGate_ACU.generationEndMatchQuarantineUntil_ACU = 0;

    logDebug_ACU(
      `ACU: currentChatFileIdentifier FINAL set to: "${currentChatFileIdentifier_ACU}" (Source: CHAT_CHANGED event)`,
    );

    

    setTimeout(() => {
        logDebug_ACU('Triggered visualizer refresh on chat change (with delay).');
    }, 100);

    enforceCleanupOfCharacterWorldbook_ACU();
  }

  export async function getInjectionTargetLorebook_ACU() {
      const worldbookConfig = getCurrentWorldbookConfig_ACU();
      const target = worldbookConfig.injectionTarget;
      let lorebookName: string | null = null;
      if (target === 'character') {
          let binding;
          try {
              binding = await getCurrentCharacterWorldbookBinding_ACU();
          } catch (e) {
              logWarn_ACU('[Worldbook] 角色世界书绑定 API 不可用，注入目标按无绑定降级。', { phase: 'character_worldbook_binding' });
              return null;
          }
          lorebookName = binding.primary;
      } else {
          lorebookName = target || null;
      }

      if (lorebookName) {
          try {
              const resolvedLorebookName = resolveLorebookNameFromList_ACU(lorebookName, await listLorebooks_ACU());
              if (!resolvedLorebookName) {
                  logDebug_ACU(`[Worldbook] 注入目标世界书 "${lorebookName}" 不存在于可用列表中，静默跳过。`);
                  return null;
              }
              lorebookName = resolvedLorebookName;
          } catch (e) {
              return null;
          }
      }

      return lorebookName;
  }


  export function getIsolationPrefix_ACU() {
      if (settings_ACU.dataIsolationEnabled && settings_ACU.dataIsolationCode) {
          return `ACU-[${settings_ACU.dataIsolationCode}]-`;
      }
      return '';
  }


  async function purgeSheetKeysFromChatHistoryHardCore_ACU(keys: string[]) {
      const chat = getChatArray_ACU();
      if (!Array.isArray(chat) || chat.length === 0) return { changed: false, changedCount: 0 };

      const parseMaybeJson = (v: any) => {
          if (!v) return null;
          if (typeof v === 'string') {
              try { return JSON.parse(v); } catch (e) { return null; }
          }
          if (typeof v === 'object') return v;
          return null;
      };

      let changedAny = false;
      let changedCount = 0;

      try {
          const first = getChatFirstLayerMessage_ACU(chat);
          if (first && first[CHAT_SHEET_GUIDE_FIELD_ACU]) {
              const container = parseMaybeJson(first[CHAT_SHEET_GUIDE_FIELD_ACU]);
              if (container && typeof container === 'object' && container.tags && typeof container.tags === 'object') {
                  const nextContainer = cloneScopedConfigData_ACU(container, {}) || {};
                  Object.keys(nextContainer.tags).forEach(tagKey => {
                      const slot = nextContainer.tags[tagKey];
                      if (!slot || typeof slot !== 'object') return;
                      const slotData = parseMaybeJson(slot.data);
                      if (!slotData || typeof slotData !== 'object') return;
                      const nextData = cloneScopedConfigData_ACU(slotData, {}) || {};
                      keys.forEach(k => { if (nextData[k]) delete nextData[k]; });
                      slot.data = nextData;
                  });
                  first[CHAT_SHEET_GUIDE_FIELD_ACU] = nextContainer;
                  changedAny = true;
              }
          }
      } catch (e) {
      }

      for (const msg of chat) {
          if (!msg || msg.is_user) continue;

          const msgChanged = purgeSheetKeysFromMessage_ACU(msg, keys);

          if (msgChanged) {
              changedAny = true;
              changedCount++;
          }
      }

      if (changedAny) {
          await saveChatToHost_ACU();
          try { await loadAllChatMessages_ACU(); } catch (e) {}
      }
      return { changed: changedAny, changedCount };
  }

  export async function purgeSheetKeysFromChatHistoryHard_ACU(sheetKeysToPurge: string[]) {
      const keys = Array.isArray(sheetKeysToPurge)
          ? [...new Set(sheetKeysToPurge.filter(k => typeof k === 'string' && k.startsWith('sheet_')))]
          : [];
      if (keys.length === 0) return { changed: false, changedCount: 0 };

      return runTableWriteTransaction_ACU({
          source: 'system_cleanup',
          reason: 'purgeSheetKeysFromChatHistoryHard',
          isolationKey: getCurrentIsolationKey_ACU(),
          writeSet: keys.map(sheetKey => ({ kind: 'sheet' as const, sheetKey })),
          maintenanceMode: 'exclusive',
      }, () => purgeSheetKeysFromChatHistoryHardCore_ACU(keys));
  }
