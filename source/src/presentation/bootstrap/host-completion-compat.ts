import type { SillyTavernAPI_Type } from '../../shared/host-api';
import { logError_ACU } from '../../shared/utils';
import { createPromptTemplateProcessor_ACU, resolveBlockedTextCompletionWorldbookEntries_ACU } from '../../service/runtime/helpers-remaining';
import { getAgentWorldbookRuntimeRevision_ACU } from '../../service/agent/agent-worldbook-runtime-state';
import { pendingFinalGenerationGreenlights_ACU, settings_ACU } from '../../service/runtime/state-manager';

const TEXT_COMPLETION = 'textgenerationwebui';
const MODE_CHANGE_NOTICE = '正文补全模式已切换，本轮发送将停止。输入会保留，可重试本轮。';
const REUSE_TURN_APPROVALS = new Set(['continue', 'regenerate', 'swipe']);
const WORLDINFO_TRIGGERS = new Set(['normal', 'continue', 'impersonate', 'regenerate', 'swipe']);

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
  assembly?: { budget: number; blocked: Set<string>; approvals?: TurnApprovals };
}

interface WorldbookScan {
  trigger?: string;
  isDryRun?: boolean;
  isFinal?: boolean;
  activated?: { entries?: Map<string, { world: string; uid: string | number }> };
}

interface CompletionPayload {
  type?: string;
  prompt?: unknown;
  negative_prompt?: unknown;
}

export function installHostCompletionCompatibility_ACU(
  host: SillyTavernAPI_Type,
  stop: (message?: string, abort?: (immediate: boolean) => void) => void,
  notify: (message: string) => void,
) {
  const { eventSource } = host;
  const eventTypes: Partial<Record<string, string>> = host.eventTypes;
  if (!eventTypes.GENERATE_AFTER_DATA) return;

  let preparing: CompletionTurn | undefined;
  let previousTurn: TurnApprovals | undefined;
  let groupApprovals: { revision: number; approvals: Approvals } | undefined;

  const freshApprovals = (turn: CompletionTurn) => turn.revision === getAgentWorldbookRuntimeRevision_ACU()
    && turn.previousApprovals !== pendingFinalGenerationGreenlights_ACU ? pendingFinalGenerationGreenlights_ACU : undefined;

  const modeChanged = (turn: CompletionTurn) => turn.controller.signal.aborted || host.mainApi !== turn.mode;
  const stopForModeChange = (abort?: (immediate: boolean) => void) => {
    const alreadyNotified = preparing?.controller.signal.aborted;
    preparing = undefined;
    stop(alreadyNotified ? undefined : MODE_CHANGE_NOTICE, abort);
  };

  const registerLast = (event: string | undefined, listener: (...args: any[]) => any) => {
    if (!event) return;
    if (typeof eventSource.makeLast === 'function') eventSource.makeLast(event, listener);
    else eventSource.on(event, listener);
  };

  registerLast(eventTypes.MAIN_API_CHANGED, ({ apiId }: { apiId: string }) => {
    const turn = preparing;
    if (!turn || apiId === turn.mode || !turn.isCurrent() || turn.controller.signal.aborted) return;
    turn.controller.abort();
    notify(MODE_CHANGE_NOTICE);
    if (turn.assembly) stopForModeChange();
  });

  registerLast(eventTypes.GROUP_WRAPPER_STARTED, () => {
    const turn = preparing;
    if (turn?.isCurrent() && modeChanged(turn)) return stopForModeChange();
    const approvals = turn?.isCurrent() && !modeChanged(turn) ? freshApprovals(turn) : undefined;
    groupApprovals = turn && approvals ? { revision: turn.revision, approvals } : undefined;
  });
  registerLast(eventTypes.GROUP_WRAPPER_FINISHED, () => { groupApprovals = undefined; });

  // The manifest interceptor runs after pre-send tasks and before the host scans worldbooks.
  Object.assign(globalThis, { unbirthDBPrepareCompletion: async (_chat: unknown, budget: number, abort: (immediate: boolean) => void, type: string) => {
    const turn = preparing;
    if (!turn || turn.type !== type || !turn.isCurrent()) return;
    if (modeChanged(turn)) return stopForModeChange(abort);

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
    const approvals = freshApprovals(turn)
      ?? (host.groupId && groupApprovals?.revision === revision ? groupApprovals.approvals : undefined)
      ?? (REUSE_TURN_APPROVALS.has(type) && sameUserTurn ? previousTurn?.approvals : undefined)
      ?? [];

    try {
      const blocked = turn.mode === TEXT_COMPLETION ? await resolveBlockedTextCompletionWorldbookEntries_ACU(approvals) : new Set<string>();
      if (preparing !== turn || !turn.isCurrent()) return;
      if (modeChanged(turn)) return stopForModeChange(abort);
      if (blocked.size && !eventTypes.WORLDINFO_SCAN_DONE) throw new Error('宿主缺少世界书扫描事件');
      turn.assembly = { budget, blocked, approvals: user ? { chat, user, text: user.mes, revision, approvals } : undefined };
    } catch (error) {
      if (preparing !== turn || !turn.isCurrent()) return;
      preparing = undefined;
      logError_ACU('[文本补全] 无法确认世界书放行范围:', error);
      stop('未能确认本轮世界书放行范围。这次发送已停止，请重试。', abort);
    }
  } });

  registerLast(eventTypes.WORLDINFO_SCAN_DONE, (scan: WorldbookScan) => {
    const turn = preparing;
    if (!turn?.assembly?.blocked.size || !turn.isCurrent() || modeChanged(turn) || scan?.isDryRun !== false || scan.isFinal !== true) return;
    const trigger = WORLDINFO_TRIGGERS.has(turn.type) ? turn.type : 'normal';
    if (scan.trigger !== trigger || !(scan.activated?.entries instanceof Map)) return;
    for (const [key, entry] of scan.activated.entries) {
      if (entry && turn.assembly.blocked.has(`${entry.world}\u0000${String(entry.uid).trim()}`)) scan.activated.entries.delete(key);
    }
  });

  registerLast(eventTypes.GENERATE_AFTER_DATA, async (data: CompletionPayload, dryRun: boolean) => {
    const turn = preparing;
    if (!turn?.assembly || dryRun || data?.type === 'quiet' || !turn.isCurrent()) return;
    if (modeChanged(turn)) return stopForModeChange();

    try {
      if (turn.mode === TEXT_COMPLETION && typeof data?.prompt === 'string' && settings_ACU?.promptTemplateSettings?.enabled) {
        const render = createPromptTemplateProcessor_ACU();
        const prompt = render(data.prompt);
        const negative = typeof data.negative_prompt === 'string' && data.negative_prompt !== data.prompt
          ? render(data.negative_prompt) : typeof data.negative_prompt === 'string' ? prompt : undefined;
        const count = host.getTokenCountAsync;
        if (Number.isFinite(turn.assembly.budget) && turn.assembly.budget > 0 && typeof count === 'function') {
          for (const [original, expanded] of [[data.prompt, prompt], [data.negative_prompt, negative]]) {
            if (typeof original !== 'string' || typeof expanded !== 'string' || expanded === original) continue;
            const expandedCount = await count.call(host, expanded);
            if (preparing !== turn || !turn.isCurrent()) return;
            if (expandedCount > turn.assembly.budget && expandedCount > await count.call(host, original)) {
              if (preparing !== turn || !turn.isCurrent()) return;
              preparing = undefined;
              stop('展开数据库提示词后超出当前模型的上下文上限。这次发送已停止，请缩短提示词或调大上下文后重试。');
              return;
            }
          }
        }
        if (preparing !== turn || !turn.isCurrent()) return;
        if (modeChanged(turn)) return stopForModeChange();
        data.prompt = prompt;
        if (negative !== undefined) data.negative_prompt = negative;
      }
      previousTurn = turn.assembly.approvals;
      preparing = undefined;
    } catch (error) {
      if (preparing !== turn || !turn.isCurrent()) return;
      preparing = undefined;
      logError_ACU('[文本补全] 正文提示词处理失败:', error);
      stop('数据库提示词处理失败。这次发送已停止，请重试。');
    }
  });

  return {
    begin(type: string, isCurrent: () => boolean) {
      const mode = host.mainApi;
      if (mode !== 'openai' && mode !== TEXT_COMPLETION) return;
      const turn = { mode, type, isCurrent, controller: new AbortController(), previousApprovals: pendingFinalGenerationGreenlights_ACU, revision: getAgentWorldbookRuntimeRevision_ACU() };
      preparing = turn;
      return { modeChanged: () => modeChanged(turn), signal: turn.controller.signal };
    },
    clear() {
      preparing = undefined;
      previousTurn = undefined;
      groupApprovals = undefined;
    },
  };
}
