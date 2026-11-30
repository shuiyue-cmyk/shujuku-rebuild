import type { TableLockIdentities_ACU } from '../runtime/helpers-table-lock';

export interface LockRevertItem_ACU {
    sheetKey: string;
    tableName: string;
    kind: 'cell_restored' | 'row_restored' | 'column_restored';
    rowId?: string;
    colName?: string;
}

export interface LockRevertPlan_ACU {
    statements: string[];
    reverted: LockRevertItem_ACU[];
}

export interface BuildLockRevertPlanOptions_ACU {
    sheetKey: string;
    displayTableName: string;
    physicalTableName: string;
    beforeContent: any[][];
    afterContent: any[][] | null;
    identities: TableLockIdentities_ACU;
    displayToPhysicalCol: Map<string, string>;
    physicalColTypes?: Map<string, string | null>;
}

function quoteIdent_ACU(name: string): string {
    return `"${String(name).replace(/"/g, '""')}"`;
}

function quoteValue_ACU(value: any): string {
    if (value === null || value === undefined) return "''";
    return `'${String(value).replace(/'/g, "''")}'`;
}

function normalizeCellValue_ACU(value: any): string {
    return value === null || value === undefined ? '' : String(value);
}

function indexContent_ACU(content: any[][]): { headers: string[]; rows: Map<string, any[]> } {
    const headers = (content[0] || []).slice(1).map((h: any) => String(h ?? ''));
    const rows = new Map<string, any[]>();
    for (let i = 1; i < content.length; i += 1) {
        const row = content[i];
        if (!Array.isArray(row)) continue;
        const rowId = String(row[0] ?? '').trim();
        if (!rowId) continue;
        rows.set(rowId, row.slice(1));
    }
    return { headers, rows };
}

export function buildLockRevertPlanForSheet_ACU(options: BuildLockRevertPlanOptions_ACU): LockRevertPlan_ACU {
    const { sheetKey, displayTableName, physicalTableName, beforeContent, afterContent, identities, displayToPhysicalCol } = options;
    const plan: LockRevertPlan_ACU = { statements: [], reverted: [] };
    if (!identities.hasAny || !Array.isArray(beforeContent) || !Array.isArray(beforeContent[0])) return plan;
    if (!afterContent || !Array.isArray(afterContent[0])) return plan;

    const before = indexContent_ACU(beforeContent);
    const after = indexContent_ACU(afterContent);
    const beforeColIndex = new Map(before.headers.map((name, index) => [name, index]));
    const afterColSet = new Set(after.headers);
    const physicalCol = (displayName: string): string => displayToPhysicalCol.get(displayName) ?? displayName;

    const lockedCellsByRow = new Map<string, Set<string>>();
    for (const [rowId, colName] of identities.cellPairs) {
        if (!lockedCellsByRow.has(rowId)) lockedCellsByRow.set(rowId, new Set());
        lockedCellsByRow.get(rowId)!.add(colName);
    }

    const columnsToRestore: string[] = [];
    for (const colName of identities.colNames) {
        if (beforeColIndex.has(colName) && !afterColSet.has(colName)) columnsToRestore.push(colName);
    }
    for (const [, colNames] of lockedCellsByRow) {
        for (const colName of colNames) {
            if (beforeColIndex.has(colName) && !afterColSet.has(colName) && !columnsToRestore.includes(colName)) {
                columnsToRestore.push(colName);
            }
        }
    }

    const rowsToRestore: string[] = [];
    for (const rowId of identities.rowIds) {
        if (before.rows.has(rowId) && !after.rows.has(rowId)) rowsToRestore.push(rowId);
    }
    for (const [rowId] of lockedCellsByRow) {
        if (before.rows.has(rowId) && !after.rows.has(rowId) && !rowsToRestore.includes(rowId)) {
            rowsToRestore.push(rowId);
        }
    }
    const rowRestoreSet = new Set(rowsToRestore);

    const cellRestores = new Map<string, Map<string, any>>();
    const addCellRestore = (rowId: string, colName: string): void => {
        if (rowRestoreSet.has(rowId)) return;
        const beforeRow = before.rows.get(rowId);
        const afterRow = after.rows.get(rowId);
        const beforeIdx = beforeColIndex.get(colName);
        if (!beforeRow || !afterRow || beforeIdx === undefined) return;
        const afterIdx = after.headers.indexOf(colName);
        if (afterIdx < 0) return;
        const beforeValue = beforeRow[beforeIdx];
        const afterValue = afterRow[afterIdx];
        if (normalizeCellValue_ACU(beforeValue) === normalizeCellValue_ACU(afterValue)) return;
        if (!cellRestores.has(rowId)) cellRestores.set(rowId, new Map());
        cellRestores.get(rowId)!.set(colName, beforeValue);
    };

    for (const rowId of identities.rowIds) {
        if (!before.rows.has(rowId) || !after.rows.has(rowId)) continue;
        for (const colName of before.headers) {
            if (afterColSet.has(colName)) addCellRestore(rowId, colName);
        }
    }
    for (const colName of identities.colNames) {
        if (!beforeColIndex.has(colName) || !afterColSet.has(colName)) continue;
        for (const rowId of after.rows.keys()) {
            if (before.rows.has(rowId)) addCellRestore(rowId, colName);
        }
    }
    for (const [rowId, colNames] of lockedCellsByRow) {
        for (const colName of colNames) {
            if (beforeColIndex.has(colName)) addCellRestore(rowId, colName);
        }
    }

    const table = quoteIdent_ACU(physicalTableName);

    for (const colName of columnsToRestore) {
        const physical = physicalCol(colName);
        const declaredType = options.physicalColTypes?.get(physical) || 'TEXT';
        plan.statements.push(`ALTER TABLE ${table} ADD COLUMN ${quoteIdent_ACU(physical)} ${declaredType};`);
        plan.reverted.push({ sheetKey, tableName: displayTableName, kind: 'column_restored', colName });
        const beforeIdx = beforeColIndex.get(colName)!;
        for (const [rowId, beforeRow] of before.rows) {
            if (!after.rows.has(rowId) && !rowRestoreSet.has(rowId)) continue;
            if (rowRestoreSet.has(rowId)) continue;
            const value = beforeRow[beforeIdx];
            if (normalizeCellValue_ACU(value) === '') continue;
            plan.statements.push(
                `UPDATE ${table} SET ${quoteIdent_ACU(physical)} = ${quoteValue_ACU(value)} WHERE ${quoteIdent_ACU('row_id')} = ${quoteValue_ACU(rowId)};`,
            );
        }
    }

    const restorableCols = before.headers.filter(colName => afterColSet.has(colName) || columnsToRestore.includes(colName));
    for (const rowId of rowsToRestore) {
        const beforeRow = before.rows.get(rowId)!;
        const insertCols = ['row_id', ...restorableCols.map(physicalCol)];
        const insertValues = [
            quoteValue_ACU(rowId),
            ...restorableCols.map(colName => quoteValue_ACU(beforeRow[beforeColIndex.get(colName)!])),
        ];
        plan.statements.push(
            `INSERT INTO ${table} (${insertCols.map(quoteIdent_ACU).join(', ')}) VALUES (${insertValues.join(', ')});`,
        );
        plan.reverted.push({ sheetKey, tableName: displayTableName, kind: 'row_restored', rowId });
    }

    const reportedCells = new Set<string>();
    for (const [rowId, colValues] of cellRestores) {
        const setClauses: string[] = [];
        for (const [colName, beforeValue] of colValues) {
            setClauses.push(`${quoteIdent_ACU(physicalCol(colName))} = ${quoteValue_ACU(beforeValue)}`);
            const cellKey = `${rowId}\u0000${colName}`;
            if (!reportedCells.has(cellKey)) {
                reportedCells.add(cellKey);
                plan.reverted.push({ sheetKey, tableName: displayTableName, kind: 'cell_restored', rowId, colName });
            }
        }
        if (setClauses.length === 0) continue;
        plan.statements.push(
            `UPDATE ${table} SET ${setClauses.join(', ')} WHERE ${quoteIdent_ACU('row_id')} = ${quoteValue_ACU(rowId)};`,
        );
    }

    return plan;
}

export function formatLockViolationSummary_ACU(reverted: readonly LockRevertItem_ACU[]): string {
    const parts = reverted.map(item => {
        if (item.kind === 'row_restored') return `${item.tableName} 行 ${item.rowId}（删除）`;
        if (item.kind === 'column_restored') return `${item.tableName} 列「${item.colName}」（删除）`;
        return `${item.tableName} 行 ${item.rowId} 列「${item.colName}」（修改）`;
    });
    return `写入触及 ${reverted.length} 处已锁定的内容，已整笔拒绝并回滚：${parts.join('；')}。如需修改请先解锁。`;
}

export function formatLockRevertSummary_ACU(reverted: readonly LockRevertItem_ACU[]): string {
    if (!reverted.length) return '';
    const parts = reverted.map(item => {
        if (item.kind === 'row_restored') return `${item.tableName} 行 ${item.rowId} 已恢复（行被删除）`;
        if (item.kind === 'column_restored') return `${item.tableName} 列「${item.colName}」已恢复（列被删除）`;
        return `${item.tableName} 行 ${item.rowId} 列「${item.colName}」已恢复（值被修改）`;
    });
    return `锁定保护已回滚 ${reverted.length} 处修改：${parts.join('；')}`;
}
