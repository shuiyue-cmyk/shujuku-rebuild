
export function captureChatPositions_ACU(chat: readonly unknown[]): (lastIndex?: number) => boolean {
    const messages = chat.slice();
    return (lastIndex = messages.length - 1) => {
        if (lastIndex >= messages.length) return false;
        for (let index = 0; index <= lastIndex; index++) {
            if (chat[index] !== messages[index]) return false;
        }
        return true;
    };
}
