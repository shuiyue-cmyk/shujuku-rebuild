import type { SillyTavernAPI_Type } from '../../shared/host-api';
import { logError_ACU } from '../../shared/utils';
import { createPromptTemplateProcessor_ACU, resolveBlockedTextCompletionWorldbookEntries_ACU } from '../../service/runtime/helpers-remaining';
import { getAgentWorldbookRuntimeRevision_ACU } from '../../service/agent/agent-worldbook-runtime-state';
import { pendingFinalGenerationGreenlights_ACU, settings_ACU } from '../../service/runtime/state-manager';

const TEXT_COMPLETION = 'textgenerationwebui';
const MODE_CHANGE_NOTICE = '正文补全模式已切换，本轮发送将停止。输入会保留，可重试本轮。';
const WORLDBOOK_CONFIRMATION_NOTICE = '未能确认本轮世界书放行范围。这次发送已停止，请重试。';
const REUSE_TURN_APPROVALS = new Set(['continue', 'regenerate', 'swipe']);
// TT's provider adapters drop the negative prompt for these backends.
const BACKENDS_WITHOUT_NEGATIVE_PROMPT = new Set(['generic', 'vllm', 'featherless', 'infermaticai', 'togetherai', 'openrouter', 'ollama']);

type Approvals = typeof pendingFinalGenerationGreenlights_ACU;

interface TurnApprovals {
  chat: unknown;
  user: unknown;
  text: unknown;
  revision: number;
  approvals: Approvals;
}

interface CompletionTurn {
  mode: string;
  type: string;
  isCurrent: () => boolean;
  previousApprovals: Approvals;
  revision: number;
  controller: AbortController;
  group?: GroupBatch;
  assembly?: { budget: number; blocked: Set<string>; worldbooksFiltered: boolean; approvals?: TurnApprovals };
}

interface GroupBatch {
  id: unknown;
  trigger?: string;
  mode: string;
  revision: number;
  approvals?: Approvals;
  modeChanged: boolean;
  stopped: boolean;
}

type LoadedWorldbooks = Partial<Record<'globalLore' | 'characterLore' | 'chatLore' | 'personaLore',
  { world: string; uid: string | number }[]>>;

interface CompletionPayload {
  type?: string;
  api_type?: string;
  prompt?: unknown;
  negative_prompt?: unknown;
}

export function installHostCompletionCompatibility_ACU(
  host: SillyTavernAPI_Type,
  stop: (message?: string, abort?: (immediate: boolean) => void, stopQueue?: boolean) => void,
  notify: (message: string) => void,
) {
  const { eventSource } = host;
  const eventTypes: Partial<Record<string, string>> = host.eventTypes;
  if (!eventTypes.GENERATE_AFTER_DATA) return;

  let preparing: CompletionTurn | undefined;
  let previousTurn: TurnApprovals | undefined;
  let group: GroupBatch | undefined;

  const freshApprovals = (turn: CompletionTurn) => turn.revision === getAgentWorldbookRuntimeRevision_ACU()
    && turn.previousApprovals !== pendingFinalGenerationGreenlights_ACU ? pendingFinalGenerationGreenlights_ACU : undefined;

  const modeChanged = (turn: CompletionTurn) =>
    turn.controller.signal.aborted || turn.group?.modeChanged === true || host.mainApi !== turn.mode;
  const stopTurn = (turn: CompletionTurn, message?: string, abort?: (immediate: boolean) => void) => {
    if (turn.group) turn.group.stopped = true;
    preparing = undefined;
    stop(message, abort, turn.group !== undefined);
  };
  const stopForModeChange = (turn: CompletionTurn, abort?: (immediate: boolean) => void) => {
    stopTurn(turn, turn.controller.signal.aborted ? undefined : MODE_CHANGE_NOTICE, abort);
  };

  const registerLast = (event: string | undefined, listener: (...args: any[]) => any) => {
    if (!event) return;
    if (typeof eventSource.makeLast === 'function') eventSource.makeLast(event, listener);
    else eventSource.on(event, listener);
  };

  registerLast(eventTypes.MAIN_API_CHANGED, ({ apiId }: { apiId: string }) => {
    if (group && apiId !== group.mode) group.modeChanged = true;
    const turn = preparing;
    if (!turn || apiId === turn.mode || !turn.isCurrent() || turn.controller.signal.aborted) return;
    turn.controller.abort();
    notify(MODE_CHANGE_NOTICE);
    if (turn.assembly) stopForModeChange(turn);
  });

  registerLast(eventTypes.GROUP_WRAPPER_STARTED, ({ selected_group, type } = {}) => {
    if (type === 'quiet') return;
    const turn = preparing;
    const parent = turn?.isCurrent() ? turn : undefined;
    const mode = parent?.mode ?? host.mainApi;
    if (mode !== 'openai' && mode !== TEXT_COMPLETION) return;
    group = {
      id: selected_group ?? host.groupId, trigger: type, mode, revision: getAgentWorldbookRuntimeRevision_ACU(),
      approvals: parent && freshApprovals(parent), modeChanged: false, stopped: false,
    };
    if (!parent) return;
    parent.group = group;
    if (modeChanged(parent)) stopForModeChange(parent);
    else preparing = undefined;
  });
  registerLast(eventTypes.GROUP_WRAPPER_FINISHED, ({ selected_group, type } = {}) => {
    if (!group || (selected_group ?? host.groupId) !== group.id || type !== group.trigger) return;
    if (preparing?.group === group) preparing = undefined;
    group = undefined;
  });

  // The manifest interceptor runs after pre-send tasks and before the host scans worldbooks.
  Object.assign(globalThis, { unbirthDBPrepareCompletion: async (_chat: unknown, budget: number, abort: (immediate: boolean) => void, type: string) => {
    const turn = preparing;
    if (!turn || turn.type !== type || !turn.isCurrent()) return;
    if (turn.group?.stopped) {
      preparing = undefined;
      abort(true);
      return;
    }
    if (modeChanged(turn)) return stopForModeChange(turn, abort);

    const chat = host.chat;
    let user: SillyTavern.ChatMessage | undefined;
    for (let index = (chat?.length ?? 0) - 1; index >= 0; index--) {
      if (chat[index]?.is_user !== true) continue;
      user = chat[index];
      break;
    }
    const revision = getAgentWorldbookRuntimeRevision_ACU();
    const sameUserTurn = user && previousTurn?.chat === chat && previousTurn.user === user
      && previousTurn.text === user.mes && previousTurn.revision === revision;
    // TT dispatches both a new group reply and "regenerate group" as normal.
    const canReuseApprovals = REUSE_TURN_APPROVALS.has(type) || (turn.group?.trigger === 'normal' && type === 'normal');
    const approvals = freshApprovals(turn)
      ?? (turn.group?.revision === revision ? turn.group.approvals : undefined)
      ?? (canReuseApprovals && sameUserTurn ? previousTurn?.approvals : undefined)
      ?? [];

    try {
      const blocked = turn.mode === TEXT_COMPLETION ? await resolveBlockedTextCompletionWorldbookEntries_ACU(approvals) : new Set<string>();
      if (preparing !== turn || !turn.isCurrent()) return;
      if (modeChanged(turn)) return stopForModeChange(turn, abort);
      if (blocked.size && !eventTypes.WORLDINFO_ENTRIES_LOADED) throw new Error('宿主缺少世界书扫描前事件');
      turn.assembly = {
        budget, blocked, worldbooksFiltered: blocked.size === 0,
        approvals: user ? { chat, user, text: user.mes, revision, approvals } : undefined,
      };
    } catch (error) {
      if (preparing !== turn || !turn.isCurrent()) return;
      logError_ACU('[文本补全] 无法确认世界书放行范围:', error);
      stopTurn(turn, WORLDBOOK_CONFIRMATION_NOTICE, abort);
    }
  } });

  // TT passes cloned entry arrays here, before keyword matching, recursion and budget checks.
  registerLast(eventTypes.WORLDINFO_ENTRIES_LOADED, (books: LoadedWorldbooks) => {
    const turn = preparing;
    const assembly = turn?.assembly;
    if (!assembly?.blocked.size || !turn.isCurrent() || modeChanged(turn)) return;
    for (const entries of [books.globalLore, books.characterLore, books.chatLore, books.personaLore]) {
      if (!Array.isArray(entries)) continue;
      for (let index = entries.length - 1; index >= 0; index--) {
        const entry = entries[index];
        if (entry && assembly.blocked.has(`${entry.world}\u0000${String(entry.uid).trim()}`)) entries.splice(index, 1);
      }
    }
    assembly.worldbooksFiltered = true;
  });

  registerLast(eventTypes.GENERATE_AFTER_DATA, async (data: CompletionPayload, dryRun: boolean) => {
    const turn = preparing;
    if (!turn?.assembly || dryRun || data?.type === 'quiet' || !turn.isCurrent()) return;
    if (modeChanged(turn)) return stopForModeChange(turn);
    if (!turn.assembly.worldbooksFiltered) return stopTurn(turn, WORLDBOOK_CONFIRMATION_NOTICE);

    try {
      if (turn.mode === TEXT_COMPLETION && typeof data?.prompt === 'string' && settings_ACU?.promptTemplateSettings?.enabled) {
        const render = createPromptTemplateProcessor_ACU();
        const prompt = render(data.prompt);
        const originalNegative = data.negative_prompt;
        const negative = typeof originalNegative === 'string' && !BACKENDS_WITHOUT_NEGATIVE_PROMPT.has(data.api_type?.trim() ?? '')
          ? (originalNegative === data.prompt ? prompt : render(originalNegative)) : undefined;
        const count = host.getTokenCountAsync;
        if (Number.isFinite(turn.assembly.budget) && turn.assembly.budget > 0 && typeof count === 'function') {
          for (const [original, expanded] of [[data.prompt, prompt], [originalNegative, negative]]) {
            if (typeof original !== 'string' || typeof expanded !== 'string' || expanded === original) continue;
            const expandedCount = await count.call(host, expanded);
            if (preparing !== turn || !turn.isCurrent()) return;
            if (expandedCount > turn.assembly.budget && expandedCount > await count.call(host, original)) {
              if (preparing !== turn || !turn.isCurrent()) return;
              stopTurn(turn, '展开数据库提示词后超出当前模型的上下文上限。这次发送已停止，请缩短提示词或调大上下文后重试。');
              return;
            }
          }
        }
        if (preparing !== turn || !turn.isCurrent()) return;
        if (modeChanged(turn)) return stopForModeChange(turn);
        data.prompt = prompt;
        if (negative !== undefined) data.negative_prompt = negative;
      }
      previousTurn = turn.assembly.approvals;
      preparing = undefined;
    } catch (error) {
      if (preparing !== turn || !turn.isCurrent()) return;
      logError_ACU('[文本补全] 正文提示词处理失败:', error);
      stopTurn(turn, '数据库提示词处理失败。这次发送已停止，请重试。');
    }
  });

  return {
    begin(type: string, isCurrent: () => boolean) {
      const batch = group && group.id === host.groupId ? group : undefined;
      const mode = batch?.mode ?? host.mainApi;
      if (mode !== 'openai' && mode !== TEXT_COMPLETION) return;
      const turn = { mode, type, isCurrent, group: batch, controller: new AbortController(), previousApprovals: pendingFinalGenerationGreenlights_ACU, revision: getAgentWorldbookRuntimeRevision_ACU() };
      preparing = turn;
      return { modeChanged: () => modeChanged(turn), signal: turn.controller.signal };
    },
    clear() {
      preparing = undefined;
      previousTurn = undefined;
      group = undefined;
    },
  };
}
