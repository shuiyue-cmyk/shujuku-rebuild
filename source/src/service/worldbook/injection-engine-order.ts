import {
  logDebug_ACU,
  logWarn_ACU
} from '../../shared/utils';





export function getEntryOrderNumber_ACU(entry: any) {
    const v = entry?.order;
    const n = typeof v === 'number' ? v : parseInt(String(v ?? ''), 10);
    return Number.isFinite(n) ? n : null;
}

export function buildUsedOrderSet_ACU(entries: any[]): Set<number> {
    const used = new Set<number>();
    if (!Array.isArray(entries)) return used;
    entries.forEach(e => {
        const n = getEntryOrderNumber_ACU(e);
        if (n !== null) used.add(n);
    });
    return used;
}

function findFirstFreeOrder_ACU(usedSet: Set<number>, preferred = 1, min = 1, max = 99999) {
    const used = usedSet instanceof Set ? usedSet : new Set<number>();
    let start = parseInt(String(preferred), 10);
    if (!Number.isFinite(start)) start = min;
    if (start < min) start = min;
    if (start > max) start = max;

    for (let o = start; o <= max; o++) {
        if (!used.has(o)) return o;
    }
    for (let o = min; o < start; o++) {
        if (!used.has(o)) return o;
    }
    return null;
}

export function allocOrder_ACU(usedSet: Set<number>, preferred = 1, min = 1, max = 99999) {
    const used = usedSet instanceof Set ? usedSet : new Set<number>();
    const o = findFirstFreeOrder_ACU(used, preferred, min, max);
    if (o === null) {
        logWarn_ACU(`[世界书Order] allocOrder 失败: 无可用 order, preferred=${preferred}, range=[${min},${max}]`);
        throw new Error('无法分配可用的世界书条目 order（插入深度）');
    }
    used.add(o);
    logDebug_ACU(`[世界书Order] allocOrder: preferred=${preferred} -> 分配=${o}`);
    return o;
}

export function allocConsecutiveOrderBlock_ACU(usedSet: Set<number>, blockSize: number, preferred = 1, min = 1, max = 99999) {
    const used = usedSet instanceof Set ? usedSet : new Set<number>();
    const size = Math.max(1, parseInt(String(blockSize), 10) || 1);
    const maxStart = max - size + 1;

    const tryFrom = (start: number) => {
        for (let s = start; s <= maxStart; s++) {
            let ok = true;
            for (let i = 0; i < size; i++) {
                if (used.has(s + i)) { ok = false; break; }
            }
            if (ok) return s;
        }
        return null;
    };

    let start = parseInt(String(preferred), 10);
    if (!Number.isFinite(start)) start = min;
    if (start < min) start = min;
    if (start > maxStart) start = maxStart;

    let s = tryFrom(start);
    if (s === null) s = tryFrom(min);
    if (s === null) throw new Error('无法分配连续的世界书条目 order 区间');

    for (let i = 0; i < size; i++) used.add(s + i);
    return s;
}
