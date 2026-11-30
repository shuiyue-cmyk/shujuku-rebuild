
import type {
  Sheet_ACU
} from '../../shared/models/table-data';
import type {
    TableIncrementalUpdate_ACU,
    TableRowDelta_ACU,
    TableStorageMode_ACU,
    IsolationTagData_ACU,
} from '../../data/models/chat-message-data';
import {
  logDebug_ACU,
  logWarn_ACU
} from '../../shared/utils';


const LOG_TAG_DELTA = '[表格增量]';
const LOG_TAG_CHECKPOINT = '[表格Checkpoint]';
const LOG_TAG_REBUILD = '[表格重建]';


export function hasStableRowIds_ACU(content: (string | null)[][]): boolean {
    if (!content || content.length === 0) return true;
    const ids = new Set<string>();
    for (let i = 0; i < content.length; i++) {
        const row = content[i];
        if (!row || row.length === 0) return false;
        const id = row[0];
        if (id == null || id === '') return false;
        if (ids.has(id)) return false;
        ids.add(id);
    }
    return true;
}

function hasStructureChanged_ACU(
    baseContent: (string | null)[][],
    nextContent: (string | null)[][],
): boolean {
    const baseColCount = baseContent.length > 0 ? (baseContent[0]?.length ?? 0) : 0;
    const nextColCount = nextContent.length > 0 ? (nextContent[0]?.length ?? 0) : 0;
    return baseColCount !== nextColCount;
}



const META_KEYS: (keyof Pick<Sheet_ACU, 'name' | 'orderNo' | 'updateConfig' | 'exportConfig' | 'sourceData'>)[] = [
    'name', 'orderNo', 'updateConfig', 'exportConfig', 'sourceData',
];

function detectMetaChanges_ACU(
    base: Sheet_ACU,
    next: Sheet_ACU,
): Partial<Pick<Sheet_ACU, 'name' | 'orderNo' | 'updateConfig' | 'exportConfig' | 'sourceData'>> | undefined {
    const changes: Record<string, unknown> = {};
    let hasChange = false;
    for (const key of META_KEYS) {
        if (base[key] === next[key]) continue;
        if (JSON.stringify(base[key]) !== JSON.stringify(next[key])) {
            changes[key] = next[key];
            hasChange = true;
        }
    }
    return hasChange ? (changes as any) : undefined;
}


function rowsEqual_ACU(baseRow: (string | null)[], nextRow: (string | null)[]): boolean {
    if (baseRow.length !== nextRow.length) return false;
    for (let i = 0; i < baseRow.length; i++) {
        const a = baseRow[i];
        const b = nextRow[i];
        if ((a !== null && typeof a !== 'string') || (b !== null && typeof b !== 'string')) {
            logWarn_ACU(`${LOG_TAG_DELTA} 行内出现非 string|null 元素，回退该行 stringify 比对`);
            return JSON.stringify(baseRow) === JSON.stringify(nextRow);
        }
    }
    for (let i = 0; i < baseRow.length; i++) {
        if (baseRow[i] !== nextRow[i]) return false;
    }
    return true;
}

export interface BuildDeltaResult_ACU {
    degraded: boolean;
    degradeReason?: string;
    delta?: TableIncrementalUpdate_ACU;
}

export function buildTableDelta_ACU(
    base: Sheet_ACU | undefined,
    next: Sheet_ACU,
    sheetKey: string,
): BuildDeltaResult_ACU {
    if (!base) {
        logDebug_ACU(`${LOG_TAG_DELTA} ${sheetKey}: 无基底，退化为 checkpoint`);
        return { degraded: true, degradeReason: 'no_base' };
    }

    const baseContent = base.content ?? [];
    const nextContent = next.content ?? [];

    if (hasStructureChanged_ACU(baseContent, nextContent)) {
        logWarn_ACU(`${LOG_TAG_DELTA} ${sheetKey}: 列结构变化，退化为 checkpoint`);
        return { degraded: true, degradeReason: 'structure_changed' };
    }

    if (!hasStableRowIds_ACU(baseContent)) {
        logWarn_ACU(`${LOG_TAG_DELTA} ${sheetKey}: base 缺少稳定 row_id，退化为 checkpoint`);
        return { degraded: true, degradeReason: 'base_no_stable_row_id' };
    }
    if (!hasStableRowIds_ACU(nextContent)) {
        logWarn_ACU(`${LOG_TAG_DELTA} ${sheetKey}: next 缺少稳定 row_id，退化为 checkpoint`);
        return { degraded: true, degradeReason: 'next_no_stable_row_id' };
    }

    const baseMap = new Map<string, (string | null)[]>();
    for (const row of baseContent) {
        baseMap.set(row[0]!, row);
    }

    const nextMap = new Map<string, (string | null)[]>();
    for (const row of nextContent) {
        nextMap.set(row[0]!, row);
    }

    const rowDeltas: TableRowDelta_ACU[] = [];

    for (const [rowId, nextRow] of nextMap) {
        const baseRow = baseMap.get(rowId);
        if (!baseRow) {
            rowDeltas.push({ row_id: rowId, op: 'upsert', cells: nextRow });
        } else if (!rowsEqual_ACU(baseRow, nextRow)) {
           rowDeltas.push({ row_id: rowId, op: 'upsert', cells: nextRow });
        }
    }

    for (const rowId of baseMap.keys()) {
        if (!nextMap.has(rowId)) {
            rowDeltas.push({ row_id: rowId, op: 'delete' });
        }
    }

    const metaChanged = detectMetaChanges_ACU(base, next);

    if (rowDeltas.length === 0 && !metaChanged) {
        logDebug_ACU(`${LOG_TAG_DELTA} ${sheetKey}: 无变化，noop`);
    } else {
        logDebug_ACU(`${LOG_TAG_DELTA} ${sheetKey}: ${rowDeltas.length} 行变更, meta=${metaChanged ? 'changed' : 'unchanged'}`);
    }

    return {
        degraded: false,
        delta: {
            sheetUid: next.uid,
            rowDeltas,
            metaChanged,
            structureChanged: false,
        },
    };
}


export function applyTableDelta_ACU(
    base: Sheet_ACU,
    delta: TableIncrementalUpdate_ACU,
    sheetKey: string,
): Sheet_ACU {
    logDebug_ACU(`${LOG_TAG_REBUILD} ${sheetKey}: 应用 ${delta.rowDeltas.length} 行变更`);

    const result: Sheet_ACU = JSON.parse(JSON.stringify(base));

    if (delta.metaChanged) {
        if (delta.metaChanged.name !== undefined) result.name = delta.metaChanged.name;
        if (delta.metaChanged.orderNo !== undefined) result.orderNo = delta.metaChanged.orderNo;
        if (delta.metaChanged.updateConfig !== undefined) result.updateConfig = delta.metaChanged.updateConfig;
        if (delta.metaChanged.exportConfig !== undefined) result.exportConfig = delta.metaChanged.exportConfig;
        if (delta.metaChanged.sourceData !== undefined) result.sourceData = delta.metaChanged.sourceData;
    }

    const rowIndexMap = new Map<string, number>();
    for (let i = 0; i < result.content.length; i++) {
        const row = result.content[i];
        if (row && row[0]) {
            rowIndexMap.set(row[0], i);
        }
    }

    const toDelete = new Set<number>();
    for (const rd of delta.rowDeltas) {
        if (rd.op === 'delete') {
            const idx = rowIndexMap.get(rd.row_id);
            if (idx !== undefined) {
                toDelete.add(idx);
            } else {
                logWarn_ACU(`${LOG_TAG_REBUILD} ${sheetKey}: 删除目标 row_id=${rd.row_id} 不存在，跳过`);
            }
        } else if (rd.op === 'upsert') {
            const idx = rowIndexMap.get(rd.row_id);
            if (idx !== undefined) {
                result.content[idx] = rd.cells!;
            } else {
                result.content.push(rd.cells!);
                rowIndexMap.set(rd.row_id, result.content.length - 1);
            }
        }
    }

    if (toDelete.size > 0) {
        const sortedIndices = [...toDelete].sort((a, b) => b - a);
        for (const idx of sortedIndices) {
            result.content.splice(idx, 1);
        }
    }

    return result;
}


export function isDeltaTagData_ACU(tagData: IsolationTagData_ACU): boolean {
    return tagData._acu_storage_mode === 'delta';
}

export function isCheckpointTagData_ACU(tagData: IsolationTagData_ACU): boolean {
    return tagData._acu_storage_mode === 'checkpoint'
        || tagData._acu_storage_mode === 'legacy'
        || !tagData._acu_storage_mode;
}
