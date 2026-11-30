
type UndoEntry_ACU = {
    target: Record<string, any>;
    key: string;
    had: boolean;
    previous: unknown;
    removed: boolean;
    written: unknown;
};

export interface SummaryVectorMirrorUndoLog_ACU {
    set(target: Record<string, any>, key: string, value: unknown): void;
    remove(target: Record<string, any>, key: string): void;
    rollback(): number;
}

export function createSummaryVectorMirrorUndoLog_ACU(): SummaryVectorMirrorUndoLog_ACU {
    const entries: UndoEntry_ACU[] = [];
    const has = (target: Record<string, any>, key: string) => Object.prototype.hasOwnProperty.call(target, key);
    return {
        set(target, key, value) {
            entries.push({ target, key, had: has(target, key), previous: target[key], removed: false, written: value });
            target[key] = value;
        },
        remove(target, key) {
            if (!has(target, key)) return;
            entries.push({ target, key, had: true, previous: target[key], removed: true, written: undefined });
            delete target[key];
        },
        rollback() {
            let skipped = 0;
            for (let index = entries.length - 1; index >= 0; index -= 1) {
                const entry = entries[index];
                const untouched = entry.removed
                    ? !has(entry.target, entry.key)
                    : has(entry.target, entry.key) && entry.target[entry.key] === entry.written;
                if (!untouched) {
                    skipped += 1;
                    continue;
                }
                if (entry.had) entry.target[entry.key] = entry.previous;
                else delete entry.target[entry.key];
            }
            entries.length = 0;
            return skipped;
        },
    };
}
