import {
  _set_currentPlotTaskEditorId_ACU
} from '../../plot/plot-state';
import {
  currentChatFileIdentifier_ACU,
  planningGuard_ACU,
  settings_ACU,
  tempPlotToSave_ACU,
  _set_tempPlotToSave_ACU
} from '../state-manager';
import {
  getChatArray_ACU,
  saveChatToHost_ACU,
  saveChatToHostStrict_ACU
} from '../../../data/gateways/chat-gateway';
import {
  saveSettings_ACU
} from '../../settings/settings-service';
import {
  clearCurrentChatPlotScopeState_ACU,
  getCurrentChatPlotScopeState_ACU
} from '../../template/chat-scope';
import {
  hashUserInput_ACU,
  logDebug_ACU,
  logWarn_ACU
} from '../../../shared/utils';
import {
  capturePlotRuntimeScope_ACU,
  isSamePlotRuntimeScope_ACU
} from './plot-runtime-scope';
import {
  applyPlotPresetToSettings_ACU,
  clearPlotPresetBindingForChat_ACU,
  ensurePlotPresetBindingsStore_ACU,
  ensurePlotTasksCompat_ACU,
  findPlotPresetByName_ACU,
  getCurrentRuntimePlotPresetName_ACU,
  getPlotPresetBindingForChat_ACU,
  isDefaultPlotPresetSelection_ACU,
  normalizePlotPresetSelectionValue_ACU,
  replaceCurrentPlotSettingsWithSnapshot_ACU,
  resetPlotSettingsToDefault_ACU,
  setPlotPresetBindingForChat_ACU,
  syncCurrentEditablePlotPresetState_ACU
} from '../../plot/plot-logic';
import { clearPlotPendingHash_ACU, getPlotPendingHash_ACU } from '../../plot/plot-message-markers';

  export async function loadPresetAndCleanCharacterData_ACU() {
    const plotSettings = settings_ACU.plotSettings;
    if (!plotSettings) return;

    ensurePlotTasksCompat_ACU(plotSettings, { syncLegacy: true });
    ensurePlotPresetBindingsStore_ACU();

    const chatScopeState = getCurrentChatPlotScopeState_ACU();
    if (chatScopeState?.snapshot) {
      const snapshotPresetName = normalizePlotPresetSelectionValue_ACU(chatScopeState.presetName || '');
      const linkedPreset = snapshotPresetName ? findPlotPresetByName_ACU(snapshotPresetName) : null;
      if (linkedPreset) {
        logDebug_ACU(`[剧情推进] Migrating chat override snapshot to preset link for chat "${currentChatFileIdentifier_ACU || 'unknown'}": "${snapshotPresetName}".`);
        applyPlotPresetToSettings_ACU(plotSettings, linkedPreset);
        setPlotPresetBindingForChat_ACU(currentChatFileIdentifier_ACU, linkedPreset.name, {
          source: 'migrate_chat_snapshot_link',
          isExplicit: true,
        });
        clearCurrentChatPlotScopeState_ACU();
        _set_currentPlotTaskEditorId_ACU('');
        syncCurrentEditablePlotPresetState_ACU({ source: 'migrate_chat_snapshot_link' });
        saveSettings_ACU();

        try {
          await saveChatToHost_ACU();
        } catch (error) {
          logWarn_ACU('[剧情推进] 保存旧聊天快照迁移结果失败:', error);
        }

        logDebug_ACU('[剧情推进] Chat override snapshot migrated to global preset link.');
        return;
      }

      logDebug_ACU(`[剧情推进] Applying legacy chat override snapshot for chat "${currentChatFileIdentifier_ACU || 'unknown'}" because no valid global preset link was found.`);
      replaceCurrentPlotSettingsWithSnapshot_ACU(plotSettings, chatScopeState.snapshot);
      _set_currentPlotTaskEditorId_ACU('');
      syncCurrentEditablePlotPresetState_ACU({ source: 'load_chat_override' });

      if (clearPlotPresetBindingForChat_ACU(currentChatFileIdentifier_ACU)) {
        logDebug_ACU('[剧情推进] Cleared legacy plotPresetBindings entry because chat metadata override is authoritative.');
      }

      saveSettings_ACU();
      logDebug_ACU('[剧情推进] Chat override snapshot restored from chat history.');
      return;
    }

    let globalPresetName = normalizePlotPresetSelectionValue_ACU(plotSettings.lastUsedPresetName || '');
    let globalPresetToLoad = findPlotPresetByName_ACU(globalPresetName);
    if (globalPresetName && !globalPresetToLoad) {
      logWarn_ACU(`[剧情推进] Global preset "${globalPresetName}" no longer exists. Falling back to default preset.`);
      globalPresetName = '';
      plotSettings.lastUsedPresetName = '';
    }

    const legacyBinding = getPlotPresetBindingForChat_ACU();
    if (legacyBinding) {
      const legacyPresetName = normalizePlotPresetSelectionValue_ACU(legacyBinding.presetName || '');
      const bindingMatchesGlobal = legacyPresetName === globalPresetName;
      const bindingIsImplicitInherit = legacyBinding.isExplicit !== true || legacyBinding.source === 'inherit';

      if (bindingIsImplicitInherit || bindingMatchesGlobal) {
        if (clearPlotPresetBindingForChat_ACU(currentChatFileIdentifier_ACU)) {
          logDebug_ACU('[剧情推进] Cleared legacy inherit-style plot preset binding for current chat.');
        }
      } else {
        const legacyPresetToLoad = findPlotPresetByName_ACU(legacyPresetName);
        if (legacyPresetToLoad) {
          logDebug_ACU(`[剧情推进] Applying explicit chat preset binding for chat "${currentChatFileIdentifier_ACU || 'unknown'}": "${legacyPresetName}"`);
          applyPlotPresetToSettings_ACU(plotSettings, legacyPresetToLoad);
          setPlotPresetBindingForChat_ACU(currentChatFileIdentifier_ACU, legacyPresetToLoad.name, {
            source: legacyBinding.source || 'ui',
            isExplicit: true,
          });
          _set_currentPlotTaskEditorId_ACU('');
          syncCurrentEditablePlotPresetState_ACU({ source: 'load_chat_preset_binding' });
          saveSettings_ACU();
          logDebug_ACU('[剧情推进] Current chat is using a global preset link.');
          return;
        }

        if (isDefaultPlotPresetSelection_ACU(legacyPresetName)) {
          clearPlotPresetBindingForChat_ACU(currentChatFileIdentifier_ACU);
          logDebug_ACU(`[剧情推进] Cleared default-style explicit binding for chat "${currentChatFileIdentifier_ACU || 'unknown'}".`);
        } else {
          logWarn_ACU(`[剧情推进] Legacy binding preset "${legacyPresetName}" no longer exists. Falling back to inherit global/default.`);
          clearPlotPresetBindingForChat_ACU(currentChatFileIdentifier_ACU);
        }
      }
    }

    if (globalPresetToLoad) {
      logDebug_ACU(`[剧情推进] Applying inherited global preset for chat "${currentChatFileIdentifier_ACU || 'unknown'}": "${globalPresetName}"`);
      applyPlotPresetToSettings_ACU(plotSettings, globalPresetToLoad);
    } else {
      logDebug_ACU(`[剧情推进] Applying inherited default preset for chat "${currentChatFileIdentifier_ACU || 'unknown'}".`);
      resetPlotSettingsToDefault_ACU(plotSettings);
    }

    _set_currentPlotTaskEditorId_ACU('');
    syncCurrentEditablePlotPresetState_ACU({ source: globalPresetToLoad ? 'load_inherit_global' : 'load_inherit_default' });
    saveSettings_ACU();

    logDebug_ACU('[剧情推进] Current chat is inheriting the active global plot preset state.');
  }


  function findPlotHistoryAnchorIndex_ACU(chat: any[], options: any = {}) {
    if (!Array.isArray(chat) || chat.length === 0) return -1;
    const beforeUserInputHash = String(options?.beforeUserInputHash || '').trim();
    const beforeUserInputText = String(options?.beforeUserInputText || '');
    if (!beforeUserInputHash && !beforeUserInputText.trim()) return -1;

    for (let i = chat.length - 1; i >= 0; i--) {
      const message = chat[i];
      if (!message?.is_user) continue;
      if (beforeUserInputHash && getPlotPendingHash_ACU(message) === beforeUserInputHash) {
        return i;
      }
      const messageText = String(message.mes || '');
      if (beforeUserInputHash && hashUserInput_ACU(messageText) === beforeUserInputHash) {
        return i;
      }
      if (!beforeUserInputHash && beforeUserInputText && messageText === beforeUserInputText) {
        return i;
      }
    }

    return -1;
  }

  function getPlotHistorySearchUpperBound_ACU(chat: any[], options: any = {}) {
    if (!Array.isArray(chat) || chat.length === 0) return -1;

    if (Number.isFinite(options?.beforeIndex)) {
      return Math.min(chat.length - 1, Math.floor(options.beforeIndex) - 1);
    }

    const hasHistoryAnchor = Boolean(String(options?.beforeUserInputHash || '').trim() || String(options?.beforeUserInputText || '').trim());
    if (!hasHistoryAnchor) return chat.length - 1;

    const anchorIndex = findPlotHistoryAnchorIndex_ACU(chat, options);
    if (anchorIndex >= 0) {
      return anchorIndex - 1;
    }

    const lastIndex = chat.length - 1;
    const lastMessage = chat[lastIndex];
    if (lastMessage?.is_user && lastMessage.qrf_plot) {
      return lastIndex - 1;
    }
    return lastIndex;
  }

  export function getPlotFromHistory_ACU(options: any = {}) {
    const chat = getChatArray_ACU();
    logDebug_ACU('[剧情推进] [Plot] getPlotFromHistory_ACU 被调用，聊天记录长度:', chat?.length || 0, '，检索选项:', options || {});
    if (!chat || chat.length === 0) {
      logDebug_ACU('[剧情推进] [Plot] 聊天记录为空');
      return '';
    }

    const currentPresetName = getCurrentRuntimePlotPresetName_ACU({ fallbackToGlobal: true });
    logDebug_ACU('[剧情推进] [Plot] 当前聊天实际预设名称:', currentPresetName || '(默认预设)');

    const upperBound = getPlotHistorySearchUpperBound_ACU(chat, options);
    if (upperBound < 0) {
      logDebug_ACU('[剧情推进] [Plot] 当前楼层之前没有更早的用户消息或可检索范围为空，返回空字符串');
      return '';
    }

    const targetTaskId = String(options?.taskId || '').trim();
    if (targetTaskId) {
      for (let i = upperBound; i >= 0; i--) {
        const message = chat[i];
        if (message && message.qrf_plot_tasks && typeof message.qrf_plot_tasks === 'object') {
          const plotPresetName = message.qrf_plot_preset || '';
          if (currentPresetName !== '' && plotPresetName !== currentPresetName) {
            continue;
          }
          const taskContent = message.qrf_plot_tasks[targetTaskId];
          if (typeof taskContent === 'string' && taskContent.trim()) {
            logDebug_ACU(`[剧情推进] [Plot] ✓ 在消息 ${i} 找到任务 "${targetTaskId}" 的 qrf_plot_tasks 数据，长度: ${taskContent.length}`);
            return taskContent;
          }
        }
      }
      logDebug_ACU(`[剧情推进] [Plot] 任务 "${targetTaskId}" 在 qrf_plot_tasks 中未找到，回退到旧 qrf_plot 结构。`);
    }

    let latestPlotContent = '';
    let latestPlotIndex = -1;

    for (let i = upperBound; i >= 0; i--) {
      const message = chat[i];
      if (message && message.qrf_plot) {
        const plotPresetName = message.qrf_plot_preset || '';

        if (currentPresetName === '') {
          latestPlotContent = message.qrf_plot;
          latestPlotIndex = i;
          logDebug_ACU(`[剧情推进] [Plot] (无预设模式) ✓ 在消息 ${i} 找到最新的plot数据，检索上界: ${upperBound}`);
          break;
        }

        if (plotPresetName === currentPresetName) {
          latestPlotContent = message.qrf_plot;
          latestPlotIndex = i;
          logDebug_ACU(`[剧情推进] [Plot] ✓ 在消息 ${i} (is_user=${message.is_user}) 找到精确匹配预设 "${currentPresetName}" 的plot数据，检索上界: ${upperBound}`);
          break;
        }
      }
    }

    if (!latestPlotContent && currentPresetName !== '') {
      logDebug_ACU(`[剧情推进] [Plot] 未找到精确匹配预设 "${currentPresetName}" 的数据，尝试在上界 ${upperBound} 之前寻找无标签旧数据...`);
      for (let i = upperBound; i >= 0; i--) {
        const message = chat[i];
        if (message && message.qrf_plot) {
          const plotPresetName = message.qrf_plot_preset || '';
          if (plotPresetName === '') {
            latestPlotContent = message.qrf_plot;
            latestPlotIndex = i;
            logDebug_ACU(`[剧情推进] [Plot] (兼容模式) ✓ 在消息 ${i} 找到无标签的旧plot数据作为回退，检索上界: ${upperBound}`);
            break;
          }
        }
      }
    }

    if (latestPlotContent) {
      logDebug_ACU(`[剧情推进] [Plot] 返回匹配预设 "${currentPresetName || '(无)'}" 的最新剧情规划数据，消息索引: ${latestPlotIndex}, 检索上界: ${upperBound}, 长度: ${latestPlotContent.length}`);
      return latestPlotContent;
    }

    const skippedPresetLayers = chat
      .slice(0, upperBound + 1)
      .map((message: any, index: number) => ({ message, index }))
      .filter(({ message }: any) => message?.qrf_plot && String(message.qrf_plot_preset || '') && String(message.qrf_plot_preset || '') !== currentPresetName)
      .map(({ message, index }: any) => `#${index}:${String(message.qrf_plot_preset)}`);
    if (currentPresetName && skippedPresetLayers.length > 0) {
      logWarn_ACU(`[剧情推进] [Plot] 未找到当前预设 "${currentPresetName}" 的历史数据；已跳过其他预设层: ${skippedPresetLayers.join(', ')}`);
    }
    logDebug_ACU(`[剧情推进] [Plot] 未找到匹配预设 "${currentPresetName || '(无)'}" 的plot数据，检索上界: ${upperBound}`);
    return '';
  }

  export type PlotSaveOutcome_ACU =
    | { status: 'committed'; targetIndex: number }
    | { status: 'deferred'; reason: 'target_not_found_yet' }
    | { status: 'superseded'; reason: 'newer_round_pending' | 'chat_changed' }
    | { status: 'failed'; reason: 'host_save_failed' | 'empty_content'; error?: unknown };

  export async function savePlotToLatestMessage_ACU(
    force = false,
    options: { syncOnly?: boolean } = {},
  ): Promise<PlotSaveOutcome_ACU> {
    logDebug_ACU('[剧情推进] [Plot] savePlotToLatestMessage_ACU 被调用');
    logDebug_ACU('[剧情推进] [Plot] planningGuard_ACU.inProgress:', planningGuard_ACU.inProgress);
    logDebug_ACU('[剧情推进] [Plot] planningGuard_ACU.ignoreNextGenerationEndedCount:', planningGuard_ACU.ignoreNextGenerationEndedCount);
    logDebug_ACU('[剧情推进] [Plot] tempPlotToSave_ACU:', tempPlotToSave_ACU ? (typeof tempPlotToSave_ACU === 'string' ? `长度=${tempPlotToSave_ACU.length}` : `content长度=${tempPlotToSave_ACU.content?.length}, hash=${tempPlotToSave_ACU.userInputHash}`) : '(空)');

    if (!force && planningGuard_ACU.inProgress) {
      logDebug_ACU('[剧情推进] [Plot] Planning in progress, ignoring GENERATION_ENDED.');
      return { status: 'deferred', reason: 'target_not_found_yet' };
    }
    if (planningGuard_ACU.ignoreNextGenerationEndedCount > 0) {
      planningGuard_ACU.ignoreNextGenerationEndedCount--;
      logDebug_ACU(`[剧情推进] [Plot] Ignoring planning-triggered GENERATION_ENDED (${planningGuard_ACU.ignoreNextGenerationEndedCount} left).`);
      return { status: 'deferred', reason: 'target_not_found_yet' };
    }

    if (!tempPlotToSave_ACU) {
      logDebug_ACU('[剧情推进] [Plot] tempPlotToSave_ACU 为空，无需保存');
      return { status: 'deferred', reason: 'target_not_found_yet' };
    }

    const roundRef = tempPlotToSave_ACU;
    const roundChatId = typeof roundRef === 'object' && roundRef !== null
      ? String((roundRef as any).chatId || currentChatFileIdentifier_ACU || '')
      : (currentChatFileIdentifier_ACU || '');
    const roundScope = typeof roundRef === 'object' && roundRef !== null
      ? (roundRef as any).runtimeScope
      : undefined;
    const isRoundScopeCurrent_ACU = (): boolean => {
      if (!roundScope) return true;
      const currentScope = capturePlotRuntimeScope_ACU();
      if (roundScope.reliable && currentScope?.reliable) {
        return isSamePlotRuntimeScope_ACU(roundScope, currentScope);
      }
      return roundScope.chatId === currentScope?.chatId
        && roundScope.characterId === currentScope?.characterId
        && roundScope.isolationKey === currentScope?.isolationKey;
    };
    const supersedeIfRoundScopeChanged_ACU = (): PlotSaveOutcome_ACU | null => {
      if (isRoundScopeCurrent_ACU()) return null;
      logWarn_ACU('[剧情推进] [Plot] 作用域已切换，放弃本轮剧情写回');
      if (tempPlotToSave_ACU === roundRef) {
        _set_tempPlotToSave_ACU(null);
      }
      return { status: 'superseded', reason: 'chat_changed' };
    };
    let plotContent: string;
    let userInputHash: string | null;
    let finalMessageHash: string | null;
    let roundId: string | null;
    let userInputText: string | null;
    let taskResults: any[] | null;
    if (typeof roundRef === 'string') {
      plotContent = roundRef;
      userInputHash = null;
      finalMessageHash = null;
      roundId = null;
      userInputText = null;
      taskResults = null;
      logDebug_ACU('[剧情推进] [Plot] 检测到旧格式数据，使用回退匹配逻辑');
    } else {
      plotContent = roundRef?.content;
      userInputHash = roundRef?.userInputHash ?? null;
      finalMessageHash = roundRef?.finalMessageHash ?? null;
      roundId = String(roundRef?.roundId || '').trim() || null;
      userInputText = roundRef?.userInputText ?? null;
      taskResults = Array.isArray(roundRef?.taskResults) ? roundRef.taskResults : null;
      logDebug_ACU('[剧情推进] [Plot] 使用新格式，roundId:', roundId || '(兼容)', '，用户输入哈希:', userInputHash, '，原始文本长度:', userInputText?.length || 0);
    }

    const scopeOutcomeBeforeLookup = supersedeIfRoundScopeChanged_ACU();
    if (scopeOutcomeBeforeLookup) return scopeOutcomeBeforeLookup;
    if (roundChatId && (currentChatFileIdentifier_ACU || '') !== roundChatId) {
      logWarn_ACU(`[剧情推进] [Plot] 聊天已切换（${roundChatId} → ${currentChatFileIdentifier_ACU || '(未知)'}），放弃本轮写回`);
      if (tempPlotToSave_ACU === roundRef) {
        _set_tempPlotToSave_ACU(null);
      }
      return { status: 'superseded', reason: 'chat_changed' };
    }

    if (!plotContent) {
      logWarn_ACU('[剧情推进] [Plot] plotContent 为空，无法保存');
      if (tempPlotToSave_ACU === roundRef) {
        _set_tempPlotToSave_ACU(null);
      }
      return { status: 'failed', reason: 'empty_content' };
    }

    const tryFindTarget = () => {
      const chat = getChatArray_ACU();
      if (!chat || chat.length === 0) {
        return null;
      }

      if (roundId) {
        for (let i = chat.length - 1; i >= 0; i--) {
          const msg = chat[i];
          if (msg?.is_user && msg._qrf_plot_round_id === roundId) {
            logDebug_ACU(`[剧情推进] [Plot] ✓ 通过 roundId 命中目标用户消息（索引 ${i}，roundId: ${roundId}）`);
            return { msg, index: i };
          }
        }

        for (let i = chat.length - 1; i >= 0; i--) {
          const msg = chat[i];
          if (msg?.is_user && !msg._qrf_plot_round_id && !msg.qrf_plot && getPlotPendingHash_ACU(msg) === userInputHash) {
            msg._qrf_plot_round_id = roundId;
            logDebug_ACU(`[剧情推进] [Plot] ✓ 通过策略1待处理标记认领目标用户消息（索引 ${i}，roundId: ${roundId}）`);
            return { msg, index: i };
          }
        }

        for (let i = chat.length - 1; i >= 0; i--) {
          const msg = chat[i];
          if (!msg?.is_user || msg._qrf_plot_round_id || msg.qrf_plot) continue;
          const messageHash = hashUserInput_ACU(msg.mes || '');
          if (messageHash !== finalMessageHash && messageHash !== userInputHash) continue;
          msg._qrf_plot_round_id = roundId;
          logDebug_ACU(`[剧情推进] [Plot] ✓ 通过内容哈希首次认领目标用户消息（索引 ${i}，roundId: ${roundId}）`);
          return { msg, index: i };
        }
        return null;
      }

      if (userInputHash) {
        for (let i = chat.length - 1; i >= 0; i--) {
          const msg = chat[i];
          if (msg && msg.is_user && getPlotPendingHash_ACU(msg) === userInputHash) {
            logDebug_ACU(`[剧情推进] [Plot] ✓ 通过消息对象上的哈希标记找到目标用户消息（索引 ${i}，哈希: ${userInputHash}）`);
            return { msg, index: i };
          }
        }
        for (let i = chat.length - 1; i >= 0; i--) {
          const msg = chat[i];
          if (msg && msg.is_user && !msg.qrf_plot && hashUserInput_ACU(msg.mes || '') === userInputHash) {
            logDebug_ACU(`[剧情推进] [Plot] ✓ 通过消息文本哈希精确匹配找到目标用户消息（索引 ${i}，哈希: ${userInputHash}）`);
            return { msg, index: i };
          }
        }
      } else {
        for (let i = chat.length - 1; i >= 0; i--) {
          const msg = chat[i];
          if (msg && msg.is_user && !msg.qrf_plot) {
            logDebug_ACU(`[剧情推进] [Plot] 使用回退逻辑找到目标用户消息于索引 ${i}`);
            return { msg, index: i };
          }
        }
      }

      return null;
    };

    const writeAndCommit = async (found: { msg: any; index: number }): Promise<PlotSaveOutcome_ACU> => {
      const scopeOutcomeBeforeWrite = supersedeIfRoundScopeChanged_ACU();
      if (scopeOutcomeBeforeWrite) return scopeOutcomeBeforeWrite;
      const target = found.msg;
      if (roundId) {
        target._qrf_plot_round_id = roundId;
      }
      target.qrf_plot = plotContent;
      const currentPresetName = getCurrentRuntimePlotPresetName_ACU({ fallbackToGlobal: true });
      target.qrf_plot_preset = currentPresetName;

      if (Array.isArray(taskResults) && taskResults.length > 0) {
        if (!target.qrf_plot_tasks || typeof target.qrf_plot_tasks !== 'object') {
          target.qrf_plot_tasks = {};
        }
        for (const result of taskResults) {
          if (result && result.success && result.taskId && typeof result.rawResponse === 'string' && result.rawResponse.trim()) {
            target.qrf_plot_tasks[result.taskId] = result.rawResponse.trim();
          }
        }
      }

      logDebug_ACU('[剧情推进] [Plot] ✓ Plot数据已精确附加到目标用户消息，长度:', plotContent.length, '，预设:', currentPresetName || '(默认预设)');

      try {
        await saveChatToHostStrict_ACU();
      } catch (error) {
        logWarn_ACU('[剧情推进] [Plot] 请求宿主保存失败，保留 pending 待下一轮重试:', error);
        return { status: 'failed', reason: 'host_save_failed', error };
      }

      clearPlotPendingHash_ACU(target);

      if (tempPlotToSave_ACU === roundRef) {
        _set_tempPlotToSave_ACU(null);
      } else {
        logWarn_ACU('[剧情推进] [Plot] pending 已被其他轮次替换，跳过清空以保护新一轮数据');
      }

      return { status: 'committed', targetIndex: found.index };
    };

    const immediate = tryFindTarget();
    if (immediate) {
      return await writeAndCommit(immediate);
    }

    if (options.syncOnly) {
      logDebug_ACU('[剧情推进] [Plot] syncOnly 模式：未同步命中，直接返回 deferred，不启动轮询');
      return { status: 'deferred', reason: 'target_not_found_yet' };
    }

    const MAX_POLL_ATTEMPTS = 20;
    const POLL_INTERVAL_MS = 100;
    let pollAttempts = 0;
    let delayedFinished = false;

    const pollForTarget = async () => {
      if (delayedFinished) return;
      pollAttempts++;

      const scopeOutcome = supersedeIfRoundScopeChanged_ACU();
      if (scopeOutcome) {
        delayedFinished = true;
        return;
      }
      if (tempPlotToSave_ACU !== null && tempPlotToSave_ACU !== roundRef) {
        logWarn_ACU('[剧情推进] [Plot] 检测到新一轮 pending，放弃本轮延迟提交');
        delayedFinished = true;
        return;
      }
      if (roundChatId && (currentChatFileIdentifier_ACU || '') !== roundChatId) {
        logWarn_ACU(`[剧情推进] [Plot] 聊天已切换（${roundChatId} → ${currentChatFileIdentifier_ACU || '(未知)'}），放弃本轮延迟提交`);
        if (tempPlotToSave_ACU === roundRef) {
          _set_tempPlotToSave_ACU(null);
        }
        delayedFinished = true;
        return;
      }

      const result = tryFindTarget();
      if (result) {
        if (tempPlotToSave_ACU === roundRef) {
          _set_tempPlotToSave_ACU(null);
        }
        delayedFinished = true;
        await writeAndCommit(result);
        return;
      }

      if (pollAttempts >= MAX_POLL_ATTEMPTS) {
        delayedFinished = true;
        logWarn_ACU(`[剧情推进] [Plot] 轮询 ${MAX_POLL_ATTEMPTS} 次后仍未找到目标用户消息。roundId: ${roundId || '(旧格式)'}，用户输入哈希: ${userInputHash || '(无)'}，原始文本: ${userInputText ? `长度=${userInputText.length}` : '(无)'}。pending 已保留，将在下一轮推进入口尝试补写。`);
        return;
      }

      setTimeout(() => { pollForTarget(); }, POLL_INTERVAL_MS);
    };

    setTimeout(() => { pollForTarget(); }, 100);
    return { status: 'deferred', reason: 'target_not_found_yet' };
  }

  export async function flushPlotPendingSave_ACU(): Promise<PlotSaveOutcome_ACU | null> {
    if (!tempPlotToSave_ACU) return null;
    const pendingChatId = typeof tempPlotToSave_ACU === 'object' && tempPlotToSave_ACU !== null
      ? String(tempPlotToSave_ACU.chatId || '')
      : '';
    const currentChatId = currentChatFileIdentifier_ACU || '';
    const pendingScope = typeof tempPlotToSave_ACU === 'object' && tempPlotToSave_ACU !== null
      ? (tempPlotToSave_ACU as any).runtimeScope
      : undefined;
    if (pendingScope) {
      const currentScope = capturePlotRuntimeScope_ACU();
      const scopeMatches = pendingScope.reliable && currentScope?.reliable
        ? isSamePlotRuntimeScope_ACU(pendingScope, currentScope)
        : pendingScope.chatId === currentScope?.chatId
          && pendingScope.characterId === currentScope?.characterId
          && pendingScope.isolationKey === currentScope?.isolationKey;
      if (!scopeMatches) {
        logWarn_ACU('[剧情推进] [Plot] flush 检测到残留 pending 属于其他作用域，丢弃以避免跨作用域误写');
        _set_tempPlotToSave_ACU(null);
        return { status: 'superseded', reason: 'chat_changed' };
      }
    }

    if (pendingChatId && pendingChatId !== currentChatId) {
      logWarn_ACU(`[剧情推进] [Plot] flush 检测到残留 pending 属于其他聊天（${pendingChatId}），丢弃以避免跨聊天误写`);
      _set_tempPlotToSave_ACU(null);
      return { status: 'superseded', reason: 'chat_changed' };
    }

    return await savePlotToLatestMessage_ACU(true, { syncOnly: true });
  }
