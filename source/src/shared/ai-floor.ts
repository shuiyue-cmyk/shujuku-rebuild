
export function isAiFloor_ACU(message: any): boolean {
    if (!message || typeof message !== 'object') return false;
    if (message.is_user) return false;
    if (message.is_system) return false;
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
    return !!message && typeof message === 'object' && !message.is_user;
}
