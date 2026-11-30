
import { SillyTavern_API_ACU } from '../../shared/host-api';
import { cleanChatName_ACU, logDebug_ACU, logWarn_ACU } from '../../shared/utils';
import { getHostRequestHeaders_ACU } from './ai-gateway';

export function getChatArray_ACU(): any[] {
    return SillyTavern_API_ACU?.chat || [];
}

export function getChatLength_ACU(): number {
    return SillyTavern_API_ACU?.chat?.length || 0;
}

export function getLastMessageIndex_ACU(): number {
    return Math.max(0, getChatLength_ACU() - 1);
}

const postChatSaveListeners_ACU: Array<() => void> = [];

export function registerPostChatSaveListener_ACU(listener: () => void): void {
    postChatSaveListeners_ACU.push(listener);
}

function notifyPostChatSaveListeners_ACU(): void {
    for (const listener of postChatSaveListeners_ACU) {
        try {
            listener();
        } catch (error: any) {
            logWarn_ACU('[ChatGateway] post-save 监听回调异常:', error?.message || error);
        }
    }
}


// 填表批次共用一次宿主全量存盘。删除外置文件之类的不可逆操作仍须等严格保存成功。
export const CHAT_SAVE_COALESCE_DEFER_MAX_MS_ACU = 120_000;

let chatSaveCoalesceDepth_ACU = 0;
let chatSaveDirtySeq_ACU = 0;
let chatSaveCoveredSeq_ACU = 0;
let chatSaveDirtyChatKey_ACU: string | null = null;
let chatSaveInFlight_ACU: Promise<void> | null = null;
let chatSaveLastRealSaveAt_ACU = 0;
let chatSaveDeferTimer_ACU: ReturnType<typeof setTimeout> | null = null;

function currentChatSaveKey_ACU(): string | null {
    const api = SillyTavern_API_ACU as any;
    try {
        const viaGetter = typeof api?.getCurrentChatId === 'function' ? api.getCurrentChatId() : undefined;
        const key = [viaGetter, api?.chatId, api?.this_chid].find(value => value !== undefined && value !== null && String(value) !== '');
        return key === undefined ? null : String(key);
    } catch {
        return null;
    }
}

function hasChatSaveDirty_ACU(): boolean {
    return chatSaveDirtySeq_ACU > chatSaveCoveredSeq_ACU;
}

function clearChatSaveDirty_ACU(): void {
    chatSaveCoveredSeq_ACU = chatSaveDirtySeq_ACU;
    chatSaveDirtyChatKey_ACU = null;
}

function markChatSaveDirty_ACU(): void {
    const key = currentChatSaveKey_ACU();
    if (hasChatSaveDirty_ACU() && chatSaveDirtyChatKey_ACU !== null && key !== null && key !== chatSaveDirtyChatKey_ACU) {
        logWarn_ACU('[ChatGateway] 存盘合并：聊天已切换，上一聊天尚未补存的改动作废。');
        clearChatSaveDirty_ACU();
    }
    if (!hasChatSaveDirty_ACU()) chatSaveDirtyChatKey_ACU = key;
    chatSaveDirtySeq_ACU += 1;
}

function keepChatSaveDirtyIfSameChat_ACU(scene: string): boolean {
    // 宿主只能保存当前聊天，切换后旧聊天的待存改动只能作废。
    if (chatSaveDirtyChatKey_ACU === null) return true;
    const key = currentChatSaveKey_ACU();
    if (key === null || key === chatSaveDirtyChatKey_ACU) return true;
    logWarn_ACU(`[ChatGateway] 存盘合并：${scene}时聊天已切换，上一聊天尚未补存的改动作废。`);
    clearChatSaveDirty_ACU();
    return false;
}

async function runTrackedFullChatSave_ACU(save: () => Promise<void>): Promise<void> {
    // 本次保存只覆盖开始前记下的改动。在途新增改动留待下一次补存。
    const coveredSeq = chatSaveDirtySeq_ACU;
    const sameChat = chatSaveDirtyChatKey_ACU === null || currentChatSaveKey_ACU() === null
        || currentChatSaveKey_ACU() === chatSaveDirtyChatKey_ACU;
    await save();
    chatSaveLastRealSaveAt_ACU = Date.now();
    if (sameChat && coveredSeq > chatSaveCoveredSeq_ACU) {
        chatSaveCoveredSeq_ACU = coveredSeq;
        if (!hasChatSaveDirty_ACU()) chatSaveDirtyChatKey_ACU = null;
    }
}

async function saveChatToHostRaw_ACU(): Promise<void> {
    await SillyTavern_API_ACU.saveChat();
    notifyPostChatSaveListeners_ACU();
}

export async function saveChatToHost_ACU(): Promise<void> {
    if (typeof SillyTavern_API_ACU?.saveChat !== 'function') {
        logWarn_ACU('[ChatGateway] saveChat 不可用，跳过保存');
        return;
    }
    await runTrackedFullChatSave_ACU(saveChatToHostRaw_ACU);
}

function startCoalescedRealChatSave_ACU(): Promise<void> {
    if (chatSaveInFlight_ACU) return chatSaveInFlight_ACU;
    const run: Promise<void> = (async () => {
        while (hasChatSaveDirty_ACU()) {
            if (!keepChatSaveDirtyIfSameChat_ACU('补存')) break;
            await runTrackedFullChatSave_ACU(saveChatToHostRaw_ACU);
        }
    })().finally(() => {
        if (chatSaveInFlight_ACU === run) chatSaveInFlight_ACU = null;
    });
    chatSaveInFlight_ACU = run;
    return run;
}

function armChatSaveDeferTimer_ACU(): void {
    if (chatSaveDeferTimer_ACU !== null) return;
    const delay = Math.max(0, CHAT_SAVE_COALESCE_DEFER_MAX_MS_ACU - (Date.now() - chatSaveLastRealSaveAt_ACU));
    chatSaveDeferTimer_ACU = setTimeout(() => {
        chatSaveDeferTimer_ACU = null;
        if (!hasChatSaveDirty_ACU() || chatSaveInFlight_ACU) return;
        if (!keepChatSaveDirtyIfSameChat_ACU('兜底定时器')) return;
        void startCoalescedRealChatSave_ACU().catch((error: any) => {
            logWarn_ACU('[ChatGateway] 存盘合并兜底补存失败:', error?.message || error);
        });
    }, delay);
}

export function beginChatSaveCoalescing_ACU(): void {
    if (chatSaveCoalesceDepth_ACU === 0) chatSaveLastRealSaveAt_ACU = Math.max(chatSaveLastRealSaveAt_ACU, Date.now());
    chatSaveCoalesceDepth_ACU += 1;
}

export async function endChatSaveCoalescing_ACU(): Promise<void> {
    if (chatSaveCoalesceDepth_ACU > 0) chatSaveCoalesceDepth_ACU -= 1;
    if (chatSaveCoalesceDepth_ACU === 0) await forceFlushChatSave_ACU();
}

export async function saveChatToHostCoalesced_ACU(): Promise<void> {
    if (typeof SillyTavern_API_ACU?.saveChat !== 'function') {
        logWarn_ACU('[ChatGateway] saveChat 不可用，跳过保存');
        return;
    }
    markChatSaveDirty_ACU();
    if (chatSaveCoalesceDepth_ACU > 0 && Date.now() - chatSaveLastRealSaveAt_ACU < CHAT_SAVE_COALESCE_DEFER_MAX_MS_ACU) {
        armChatSaveDeferTimer_ACU();
        notifyPostChatSaveListeners_ACU();
        return;
    }
    await startCoalescedRealChatSave_ACU();
}

export async function forceFlushChatSave_ACU(): Promise<void> {
    try {
        if (chatSaveDeferTimer_ACU !== null) {
            clearTimeout(chatSaveDeferTimer_ACU);
            chatSaveDeferTimer_ACU = null;
        }
        if (chatSaveInFlight_ACU) {
            try { await chatSaveInFlight_ACU; } catch {  }
        }
        if (hasChatSaveDirty_ACU() && keepChatSaveDirtyIfSameChat_ACU('冲洗') && typeof SillyTavern_API_ACU?.saveChat === 'function') {
            await startCoalescedRealChatSave_ACU();
        }
    } catch (error: any) {
        logWarn_ACU('[ChatGateway] 存盘合并补存失败，改动保留到下一次:', error?.message || error);
    }
}

export function hasPendingCoalescedChatSave_ACU(): boolean {
    return hasChatSaveDirty_ACU();
}

export async function flushChatSaveOnPageHidden_ACU(reason: 'visibilitychange' | 'pagehide'): Promise<void> {
    if (!hasChatSaveDirty_ACU() && !chatSaveInFlight_ACU) return;
    logDebug_ACU(`[ChatGateway] 页面${reason === 'pagehide' ? '关闭' : '转入后台'}，补存填表运行中记下的改动。`);
    await forceFlushChatSave_ACU();
}

let chatSavePageHideFlushInstalled_ACU = false;

export function installChatSavePageHideFlush_ACU(): void {
    if (chatSavePageHideFlushInstalled_ACU) return;
    const g: any = globalThis as any;
    const doc = g?.document;
    const win = g?.window;
    let installed = false;
    try {
        if (typeof doc?.addEventListener === 'function') {
            doc.addEventListener('visibilitychange', () => {
                if (doc.visibilityState === 'hidden') void flushChatSaveOnPageHidden_ACU('visibilitychange');
            });
            installed = true;
        }
        if (typeof win?.addEventListener === 'function') {
            win.addEventListener('pagehide', () => { void flushChatSaveOnPageHidden_ACU('pagehide'); });
            installed = true;
        }
    } catch (error: any) {
        logWarn_ACU('[ChatGateway] 注册页面隐藏补存失败:', error?.message || error);
    }
    chatSavePageHideFlushInstalled_ACU = installed;
}

export function resetChatSaveCoalescerForTests_ACU(): void {
    if (chatSaveDeferTimer_ACU !== null) clearTimeout(chatSaveDeferTimer_ACU);
    chatSaveDeferTimer_ACU = null;
    chatSaveCoalesceDepth_ACU = 0;
    chatSaveDirtySeq_ACU = 0;
    chatSaveCoveredSeq_ACU = 0;
    chatSaveDirtyChatKey_ACU = null;
    chatSaveInFlight_ACU = null;
    chatSaveLastRealSaveAt_ACU = 0;
    chatSavePageHideFlushInstalled_ACU = false;
}

export async function saveChatToHostStrict_ACU(): Promise<void> {
    if (typeof SillyTavern_API_ACU?.saveChat !== 'function') {
        throw new Error('宿主 saveChat 不可用，无法提交破坏性聊天数据变更。');
    }
    let unloading = false;
    const markUnloading = () => { unloading = true; };
    const listenTargets: Array<{ addEventListener: Function; removeEventListener: Function }> = [];
    try {
        const g: any = globalThis as any;
        const wins: any[] = [];
        if (g?.window) wins.push(g.window);
        if (g?.window?.parent && g.window.parent !== g.window) wins.push(g.window.parent);
        for (const win of wins) {
            if (typeof win?.addEventListener === 'function' && typeof win?.removeEventListener === 'function') {
                listenTargets.push(win);
            }
        }
    } catch {  }
    for (const win of listenTargets) {
        try { win.addEventListener('pagehide', markUnloading); } catch {  }
    }
    try {
        await runTrackedFullChatSave_ACU(() => SillyTavern_API_ACU.saveChat());
    } finally {
        for (const win of listenTargets) {
            try { win.removeEventListener('pagehide', markUnloading); } catch {  }
        }
    }
    if (unloading) {
        throw new Error('宿主页面在保存返回时已开始卸载（疑似 integrity 冲突未确认覆盖），中止本事务的破坏性变更。');
    }
    notifyPostChatSaveListeners_ACU();
}


export function stopGeneration_ACU(): void {
    if (typeof SillyTavern_API_ACU?.stopGeneration !== 'function') {
        logWarn_ACU('[ChatGateway] stopGeneration 不可用，跳过');
        return;
    }
    SillyTavern_API_ACU.stopGeneration();
    logDebug_ACU('[ChatGateway] 已调用 stopGeneration');
}

export async function deleteLastMessage_ACU(): Promise<void> {
    if (typeof SillyTavern_API_ACU?.deleteLastMessage !== 'function') {
        logWarn_ACU('[ChatGateway] deleteLastMessage 不可用，跳过');
        return;
    }
    await SillyTavern_API_ACU.deleteLastMessage();
}

export async function setChatMessages_ACU(
    messages: any[],
    options?: { refresh?: string; [key: string]: any }
): Promise<boolean> {
    if (typeof SillyTavern_API_ACU?.setChatMessages !== 'function') {
        logWarn_ACU('[ChatGateway] setChatMessages 不可用');
        return false;
    }
    await SillyTavern_API_ACU.setChatMessages(messages, options);
    return true;
}


function buildHostJsonRequestHeaders_ACU(): Record<string, string> {
    const headers = { ...getHostRequestHeaders_ACU() };
    if (!headers['Content-Type'] && !headers['content-type']) {
        headers['Content-Type'] = 'application/json';
    }
    return headers;
}

export async function fetchCharacterChatNames_ACU(avatar: string): Promise<Set<string> | null> {
    const names = new Set<string>();
    try {
        const response = await fetch('/api/characters/chats', {
            method: 'POST',
            headers: buildHostJsonRequestHeaders_ACU(),
            body: JSON.stringify({ avatar_url: avatar, simple: true }),
        });
        if (!response.ok) {
            logWarn_ACU(`[ChatGateway] 枚举角色聊天失败（HTTP ${response.status}）：${avatar}`);
            return null;
        }
        const payload = await response.json();
        if (!Array.isArray(payload)) {
            logWarn_ACU(`[ChatGateway] 角色聊天响应不是数组，无法证明枚举完整：${avatar}`);
            return null;
        }
        for (const entry of payload) {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof (entry as any).file_name !== 'string') {
                logWarn_ACU(`[ChatGateway] 角色聊天响应包含畸形 entry，无法证明枚举完整：${avatar}`);
                return null;
            }
            const fileName = (entry as any).file_name.trim();
            if (!fileName) {
                logWarn_ACU(`[ChatGateway] 角色聊天响应包含空 file_name，无法证明枚举完整：${avatar}`);
                return null;
            }
            const normalized = cleanChatName_ACU(fileName);
            if (!normalized) {
                logWarn_ACU(`[ChatGateway] 角色聊天名无法归一化，无法证明枚举完整：${avatar}`);
                return null;
            }
            names.add(normalized);
        }
    } catch (error: any) {
        logWarn_ACU(`[ChatGateway] 枚举角色聊天异常：${avatar}: ${error?.message || error}`);
        return null;
    }
    return names;
}

export async function deleteCharacterChatFile_ACU(avatar: string, chatName: string): Promise<boolean> {
    const response = await fetch('/api/chats/delete', {
        method: 'POST',
        headers: buildHostJsonRequestHeaders_ACU(),
        body: JSON.stringify({ chatfile: `${chatName}.jsonl`, avatar_url: avatar }),
    });
    if (!response.ok) logWarn_ACU(`[ChatGateway] 删除聊天文件失败（HTTP ${response.status}）：${avatar} / ${chatName}`);
    return response.ok;
}

export async function listAllHostChatNames_ACU(): Promise<Set<string> | null> {
    const characters = SillyTavern_API_ACU?.characters;
    if (!Array.isArray(characters)) {
        logWarn_ACU('[ChatGateway] characters 列表不可用，无法枚举全部聊天');
        return null;
    }
    const names = new Set<string>();
    for (const character of characters) {
        const avatar = typeof character?.avatar === 'string' ? character.avatar.trim() : '';
        if (!avatar) {
            logWarn_ACU('[ChatGateway] 角色条目缺少头像标识，无法证明枚举完整');
            return null;
        }
        const characterChatNames = await fetchCharacterChatNames_ACU(avatar);
        if (!characterChatNames) return null;
        characterChatNames.forEach(name => names.add(name));
    }
    try {
        const groups = (globalThis as any).SillyTavern?.getContext?.()?.groups
            ?? (SillyTavern_API_ACU as any)?.groups;
        if (!Array.isArray(groups)) {
            logWarn_ACU('[ChatGateway] groups 列表不可用，无法枚举群组聊天');
            return null;
        }
        for (const group of groups) {
            if (!Array.isArray(group?.chats)) {
                logWarn_ACU('[ChatGateway] 群组聊天列表不是数组，无法证明枚举完整');
                return null;
            }
            for (const chatId of group.chats) {
                const raw = typeof chatId === 'string' ? chatId.trim()
                    : (typeof chatId === 'number' && Number.isFinite(chatId) ? String(chatId) : '');
                const normalized = raw ? cleanChatName_ACU(raw) : '';
                if (!normalized) {
                    logWarn_ACU('[ChatGateway] 群组聊天标识无效，无法证明枚举完整');
                    return null;
                }
                names.add(normalized);
            }
        }
    } catch (error: any) {
        logWarn_ACU(`[ChatGateway] 枚举群组聊天异常：${error?.message || error}`);
        return null;
    }
    return names;
}

export function emitMessageUpdated_ACU(messageIndex: number): void {
    if (!SillyTavern_API_ACU?.eventSource?.emit) {
        logWarn_ACU('[ChatGateway] eventSource.emit 不可用，跳过事件通知');
        return;
    }
    if (SillyTavern_API_ACU?.eventTypes?.MESSAGE_UPDATED) {
        SillyTavern_API_ACU.eventSource.emit(
            SillyTavern_API_ACU.eventTypes.MESSAGE_UPDATED,
            messageIndex
        );
    } else {
        SillyTavern_API_ACU.eventSource.emit('message_updated', messageIndex);
    }
}
