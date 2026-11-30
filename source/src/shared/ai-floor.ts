
export function isAiFloor_ACU(message: any): boolean {
    if (!message || typeof message !== 'object') return false;
    if (message.is_user) return false;
    if (message.is_system) return false;
    // 宿主允许取消工具消息的隐藏状态，消息角色仍能识别工具楼。
    if (message.role === 'tool') return false;
    return true;
}

export function countAiFloors_ACU(chat: any): number {
    if (!Array.isArray(chat)) return 0;
    let count = 0;
    for (let index = 0; index < chat.length; index += 1) {
        if (isAiFloor_ACU(chat[index])) count += 1;
    }
    return count;
}

export function isAiModelOutputFloor_ACU(message: any): boolean {
    // 旁白占用楼号，但宿主可在一次生成未产生正文时单独追加旁白。
    if (!isAiFloor_ACU(message)) return false;
    return message.extra?.type !== 'narrator';
}

export function countAiModelOutputFloors_ACU(chat: any): number {
    if (!Array.isArray(chat)) return 0;
    let count = 0;
    for (let index = 0; index < chat.length; index += 1) {
        if (isAiModelOutputFloor_ACU(chat[index])) count += 1;
    }
    return count;
}

export function isDataBearingMessage_ACU(message: any): boolean {
    // 隐藏楼和工具楼仍可能承载旧存档。迁移、清理和快照扫描需要覆盖这些消息。
    return !!message && typeof message === 'object' && !message.is_user;
}
