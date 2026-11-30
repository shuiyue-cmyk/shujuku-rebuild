
import { safeJsonParse_ACU } from '../../shared/json-helpers';
import { cloneScopedConfigData_ACU } from '../../shared/utils';
import { canonicalizeDisplayName_ACU, resolvePhysicalTableName_ACU } from '../../shared/sheet-identity';
import type { Sheet_ACU } from '../../shared/models/table-data';
import type {
    IsolationTagData_ACU,
    IsolatedDataContainer_ACU,
    LegacyTableContainer_ACU,
    IsolationConfig_ACU,
} from '../models/chat-message-data';


export const MESSAGE_TABLE_FIELDS_ACU: readonly string[] = [
    'TavernDB_ACU_IsolatedData',
    'TavernDB_ACU_IndependentData',
    'TavernDB_ACU_Data',
    'TavernDB_ACU_SummaryData',
    'TavernDB_ACU_Identity',
    'TavernDB_ACU_LocalMessageAnchor',
    'TavernDB_ACU_ModifiedKeys',
    'TavernDB_ACU_UpdateGroupKeys',
    '_acu_local_template_base_state_seeded',
] as const;

export const FIRST_MESSAGE_SCOPE_GUIDE_FIELDS_ACU: readonly string[] = [
    'TavernDB_ACU_ScopedConfig',
    'TavernDB_ACU_InternalSheetGuide',
    'TavernDB_ACU_TableHeaderGuide',
] as const;


const isolatedDataParseCache_ACU = new WeakMap<object, { raw: unknown; parsed: IsolatedDataContainer_ACU | null }>();

function parseIsolatedDataField(msg: any): IsolatedDataContainer_ACU | null {
    const raw = msg?.TavernDB_ACU_IsolatedData;
    if (!raw) return null;
    if (typeof raw === 'string') {
        if (msg && typeof msg === 'object') {
            const cached = isolatedDataParseCache_ACU.get(msg);
            if (cached && cached.raw === raw) return cached.parsed;
        }
        const parsed = safeJsonParse_ACU(raw, null);
        const result = (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
            ? parsed as IsolatedDataContainer_ACU
            : null;
        if (msg && typeof msg === 'object') isolatedDataParseCache_ACU.set(msg, { raw, parsed: result });
        return result;
    }
    if (typeof raw === 'object' && !Array.isArray(raw)) {
        return raw as IsolatedDataContainer_ACU;
    }
    return null;
}

function hasAnySheetKey(obj: any): boolean {
    return obj && typeof obj === 'object' && Object.keys(obj).some(k => k.startsWith('sheet_'));
}

function removeFromArray(arr: string[], key: string): { result: string[]; changed: boolean } {
    if (!Array.isArray(arr) || arr.length === 0) return { result: arr || [], changed: false };
    const next = arr.filter(x => x !== key);
    return { result: next, changed: next.length !== arr.length };
}

function isObjectRecord_ACU(value: any): value is Record<string, any> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function hasSheetKeyInRecord_ACU(record: any): boolean {
    return isObjectRecord_ACU(record) && Object.keys(record).some(k => k.startsWith('sheet_'));
}


function deleteSheetKeysFromRecord_ACU(record: any, sheetKeys: Set<string>): boolean {
    if (!isObjectRecord_ACU(record)) return false;
    let changed = false;
    sheetKeys.forEach(key => {
        if (Object.prototype.hasOwnProperty.call(record, key)) {
            delete record[key];
            changed = true;
        }
    });
    return changed;
}

function filterSheetKeyArray_ACU(value: any, sheetKeys: Set<string>): { value: any; changed: boolean } {
    if (!Array.isArray(value)) return { value, changed: false };
    const next = value.filter(item => !sheetKeys.has(item));
    return { value: next, changed: next.length !== value.length };
}

function purgeEventSheetKeysV2_ACU(eventLike: any, sheetKeys: Set<string>): boolean {
    if (!isObjectRecord_ACU(eventLike)) return false;
    let changed = false;
    ['filledSheetKeys', 'changedSheetKeys', 'groupKeys'].forEach(field => {
        const result = filterSheetKeyArray_ACU(eventLike[field], sheetKeys);
        if (result.changed) {
            eventLike[field] = result.value;
            changed = true;
        }
    });
    return changed;
}

const RUNTIME_REVISION_SNAPSHOT_PREFIX_V2_ACU = 'runtime-v1:';

function normalizeSqlIdentifierForPurge_ACU(value: any): string {
    return typeof value === 'string' ? value.trim().replace(/^[`'"\[]|[`'"\]]$/g, '').toLowerCase() : '';
}

function parseSqlDDLTableNameForPurge_ACU(ddl: any): string {
    if (typeof ddl !== 'string') return '';
    const match = ddl.match(/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:`([^`]+)`|'([^']+)'|"([^"]+)"|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_]*))/i);
    return normalizeSqlIdentifierForPurge_ACU(match?.slice(1).find(Boolean));
}

function collectSqlTableNameCandidatesFromSheetForPurge_ACU(sheetKey: string, sheet: any, targetNames: Set<string>): void {
    const sheetKeyName = normalizeSqlIdentifierForPurge_ACU(sheetKey);
    if (sheetKeyName) targetNames.add(sheetKeyName);
    if (!isObjectRecord_ACU(sheet)) return;
    const uid = normalizeSqlIdentifierForPurge_ACU(sheet.uid);
    const name = normalizeSqlIdentifierForPurge_ACU(sheet.name);
    const ddlName = parseSqlDDLTableNameForPurge_ACU(sheet.sourceData?.ddl);
    const physicalName = normalizeSqlIdentifierForPurge_ACU(resolvePhysicalTableName_ACU(sheet as Sheet_ACU, sheetKey));
    if (uid) targetNames.add(uid);
    if (name) targetNames.add(name);
    if (ddlName) targetNames.add(ddlName);
    if (physicalName) targetNames.add(physicalName);
}

function collectSqlTargetTableNamesFromRecordForPurge_ACU(record: any, sheetKeys: Set<string>, targetNames: Set<string>): void {
    if (!isObjectRecord_ACU(record)) return;
    sheetKeys.forEach(sheetKey => {
        if (Object.prototype.hasOwnProperty.call(record, sheetKey)) {
            collectSqlTableNameCandidatesFromSheetForPurge_ACU(sheetKey, record[sheetKey], targetNames);
        }
    });
}

function collectSqlTargetTableNamesFromOperationForPurge_ACU(operation: any, sheetKeys: Set<string>, targetNames: Set<string>): void {
    if (!isObjectRecord_ACU(operation)) return;
    if (operation.kind === 'sheet_replace' && sheetKeys.has(operation.sheetKey)) {
        collectSqlTableNameCandidatesFromSheetForPurge_ACU(operation.sheetKey, operation.sheet, targetNames);
        return;
    }
    if (operation.kind === 'data_replace') {
        collectSqlTargetTableNamesFromRecordForPurge_ACU(operation.data, sheetKeys, targetNames);
    }
}

export function collectSqlTargetTableNamesFromStorageFrameV2_ACU(frame: any, sheetKeys: Set<string>): Set<string> {
    const targetNames = new Set<string>();
    sheetKeys.forEach(sheetKey => {
        const normalizedSheetKey = normalizeSqlIdentifierForPurge_ACU(sheetKey);
        if (normalizedSheetKey) targetNames.add(normalizedSheetKey);
    });
    collectSqlTargetTableNamesFromRecordForPurge_ACU(frame?.checkpoint?.data, sheetKeys, targetNames);
    if (isObjectRecord_ACU(frame?.perSheetCheckpoints)) {
        sheetKeys.forEach(sheetKey => {
            const checkpoint = frame.perSheetCheckpoints[sheetKey];
            if (!isObjectRecord_ACU(checkpoint)) return;
            collectSqlTableNameCandidatesFromSheetForPurge_ACU(sheetKey, checkpoint.data, targetNames);
        });
    }
    if (Array.isArray(frame?.logEntries)) {
        frame.logEntries.forEach((entry: any) => {
            if (!isObjectRecord_ACU(entry)) return;
            if (Array.isArray(entry.operations)) {
                entry.operations.forEach(operation => collectSqlTargetTableNamesFromOperationForPurge_ACU(operation, sheetKeys, targetNames));
            }
            if (Array.isArray(entry.patches)) {
                entry.patches.forEach(patch => collectSqlTargetTableNamesFromOperationForPurge_ACU(patch, sheetKeys, targetNames));
            }
        });
    }
    return targetNames;
}

interface SqlPurgeToken_ACU {
    value: string;
    quoted: boolean;
}

interface SqlPurgeTokenizeResult_ACU {
    tokens: SqlPurgeToken_ACU[];
    reliable: boolean;
}

function tokenizeTopLevelSqlForPurge_ACU(statement: string): SqlPurgeTokenizeResult_ACU {
    const tokens: SqlPurgeToken_ACU[] = [];
    let depth = 0;
    let index = 0;
    let reliable = true;
    while (index < statement.length) {
        const char = statement[index];
        const next = statement[index + 1];
        if (/\s/.test(char)) {
            index += 1;
            continue;
        }
        if (char === '-' && next === '-') {
            index += 2;
            while (index < statement.length && statement[index] !== '\n' && statement[index] !== '\r') index += 1;
            continue;
        }
        if (char === '/' && next === '*') {
            index += 2;
            while (index < statement.length && !(statement[index] === '*' && statement[index + 1] === '/')) index += 1;
            if (index >= statement.length) {
                reliable = false;
                break;
            }
            index += 2;
            continue;
        }
        if (char === '(') {
            depth += 1;
            index += 1;
            continue;
        }
        if (char === ')') {
            if (depth === 0) reliable = false;
            depth = Math.max(0, depth - 1);
            index += 1;
            continue;
        }
        if (char === "'" || char === '"' || char === '`' || char === '[') {
            const closing = char === '[' ? ']' : char;
            let value = '';
            let closed = false;
            index += 1;
            while (index < statement.length) {
                const current = statement[index];
                if (current === closing) {
                    if (statement[index + 1] === closing) {
                        value += closing;
                        index += 2;
                        continue;
                    }
                    index += 1;
                    closed = true;
                    break;
                }
                value += current;
                index += 1;
            }
            if (!closed) {
                reliable = false;
                break;
            }
            if (depth === 0) tokens.push({ value, quoted: true });
            continue;
        }
        if (char === '.') {
            if (depth === 0) tokens.push({ value: '.', quoted: false });
            index += 1;
            continue;
        }
        if (/[A-Za-z_]/.test(char)) {
            const start = index;
            index += 1;
            while (index < statement.length && /[A-Za-z0-9_]/.test(statement[index])) index += 1;
            if (depth === 0) tokens.push({ value: statement.slice(start, index), quoted: false });
            continue;
        }
        index += 1;
    }
    return { tokens, reliable: reliable && depth === 0 };
}

function findTopLevelSqlKeywordForPurge_ACU(tokens: SqlPurgeToken_ACU[], keyword: string, startIndex = 0): number {
    for (let index = startIndex; index < tokens.length; index++) {
        if (!tokens[index].quoted && tokens[index].value.toUpperCase() === keyword) return index;
    }
    return -1;
}

interface SqlPurgeTableTokenResult_ACU {
    names: string[];
    nextIndex: number;
}

function readSqlTableTokenForPurge_ACU(tokens: SqlPurgeToken_ACU[], index: number): SqlPurgeTableTokenResult_ACU {
    const token = tokens[index];
    if (!token || (!token.quoted && token.value === '.')) return { names: [], nextIndex: index };
    const tableName = normalizeSqlIdentifierForPurge_ACU(token.value);
    if (!tableName) return { names: [], nextIndex: index };

    const separator = tokens[index + 1];
    const qualifiedTableToken = tokens[index + 2];
    if (!separator?.quoted && separator?.value === '.' && qualifiedTableToken
        && (qualifiedTableToken.quoted || qualifiedTableToken.value !== '.')) {
        const qualifiedTableName = normalizeSqlIdentifierForPurge_ACU(qualifiedTableToken.value);
        if (qualifiedTableName) {
            return {
                names: [`${tableName}.${qualifiedTableName}`, qualifiedTableName],
                nextIndex: index + 3,
            };
        }
    }

    return { names: [tableName], nextIndex: index + 1 };
}

function extractMutatedSqlTableNamesForPurge_ACU(statement: any): string[] {
    if (typeof statement !== 'string') return [];
    const tokenized = tokenizeTopLevelSqlForPurge_ACU(statement);
    if (!tokenized.reliable) return [];
    const tokens = tokenized.tokens;
    const conflictActions = new Set(['ROLLBACK', 'ABORT', 'REPLACE', 'FAIL', 'IGNORE']);
    const mutationKeywords = new Set(['INSERT', 'REPLACE', 'UPDATE', 'DELETE', 'ALTER']);
    const firstKeyword = tokens.find(token => !token.quoted)?.value.toUpperCase();
    if (!firstKeyword || (!mutationKeywords.has(firstKeyword) && firstKeyword !== 'WITH')) return [];
    const startIndex = firstKeyword === 'WITH' ? 1 : 0;
    for (let index = startIndex; index < tokens.length; index++) {
        if (tokens[index].quoted) continue;
        const keyword = tokens[index].value.toUpperCase();
        if (!mutationKeywords.has(keyword)) continue;
        if (keyword === 'INSERT') {
            const intoIndex = findTopLevelSqlKeywordForPurge_ACU(tokens, 'INTO', index + 1);
            return intoIndex >= 0 ? readSqlTableTokenForPurge_ACU(tokens, intoIndex + 1).names : [];
        }
        if (keyword === 'REPLACE') {
            const intoIndex = findTopLevelSqlKeywordForPurge_ACU(tokens, 'INTO', index + 1);
            return intoIndex >= 0 ? readSqlTableTokenForPurge_ACU(tokens, intoIndex + 1).names : [];
        }
        if (keyword === 'UPDATE') {
            let tableIndex = index + 1;
            if (!tokens[tableIndex]?.quoted && tokens[tableIndex]?.value.toUpperCase() === 'OR') {
                const action = tokens[tableIndex + 1];
                if (!action || action.quoted || !conflictActions.has(action.value.toUpperCase())) return [];
                tableIndex += 2;
            }
            return readSqlTableTokenForPurge_ACU(tokens, tableIndex).names;
        }
        if (keyword === 'DELETE') {
            const fromIndex = findTopLevelSqlKeywordForPurge_ACU(tokens, 'FROM', index + 1);
            return fromIndex >= 0 ? readSqlTableTokenForPurge_ACU(tokens, fromIndex + 1).names : [];
        }
        if (keyword === 'ALTER') {
            const tableIndex = findTopLevelSqlKeywordForPurge_ACU(tokens, 'TABLE', index + 1);
            if (tableIndex < 0) return [];
            const sourceTable = readSqlTableTokenForPurge_ACU(tokens, tableIndex + 1);
            const renameToken = tokens[sourceTable.nextIndex];
            const toToken = tokens[sourceTable.nextIndex + 1];
            if (!renameToken?.quoted && renameToken?.value.toUpperCase() === 'RENAME'
                && !toToken?.quoted && toToken?.value.toUpperCase() === 'TO') {
                const targetTable = readSqlTableTokenForPurge_ACU(tokens, sourceTable.nextIndex + 2);
                return [...sourceTable.names, ...targetTable.names];
            }
            return sourceTable.names;
        }
    }
    return [];
}

function purgeRuntimeRevisionSnapshotSheetKeysV2_ACU(value: any, sheetKeys: Set<string>): { value: any; changed: boolean } {
    if (typeof value !== 'string' || !value.startsWith(RUNTIME_REVISION_SNAPSHOT_PREFIX_V2_ACU)) {
        return { value, changed: false };
    }

    let snapshot: any;
    try {
        snapshot = JSON.parse(value.slice(RUNTIME_REVISION_SNAPSHOT_PREFIX_V2_ACU.length));
    } catch {
        return { value, changed: false };
    }

    if (!isObjectRecord_ACU(snapshot) || !isObjectRecord_ACU(snapshot.sheets)) {
        return { value, changed: false };
    }

    if (!deleteSheetKeysFromRecord_ACU(snapshot.sheets, sheetKeys)) {
        return { value, changed: false };
    }

    return {
        value: `${RUNTIME_REVISION_SNAPSHOT_PREFIX_V2_ACU}${JSON.stringify(snapshot)}`,
        changed: true,
    };
}

function purgeManualRefillProgressV2_ACU(progress: any, sheetKeys: Set<string>): boolean {
    if (!isObjectRecord_ACU(progress)) return false;
    let changed = false;
    const selected = filterSheetKeyArray_ACU(progress.selectedSheetKeys, sheetKeys);
    if (selected.changed) {
        progress.selectedSheetKeys = selected.value;
        changed = true;
    }
    if (deleteSheetKeysFromRecord_ACU(progress.completedSheetMessageIndexByKey, sheetKeys)) {
        changed = true;
    }
    if (Array.isArray(progress.selectedSheetKeys) && progress.selectedSheetKeys.length === 0) {
        progress.status = 'complete';
        if (typeof progress.lastError === 'string') delete progress.lastError;
        changed = true;
    }
    return changed;
}

function purgeSqlBatchOperationV2_ACU(operation: any, targetSqlTableNames: Set<string>): { operation: any | null; changed: boolean } {
    if (!Array.isArray(operation.statements) || targetSqlTableNames.size === 0) {
        return { operation, changed: false };
    }
    const keepIndices: number[] = [];
    operation.statements.forEach((statement: any, index: number) => {
        const mutatedTables = extractMutatedSqlTableNamesForPurge_ACU(statement);
        const touchesTarget = mutatedTables.some(tableName => targetSqlTableNames.has(tableName));
        if (!touchesTarget) keepIndices.push(index);
    });
    if (keepIndices.length === operation.statements.length) return { operation, changed: false };
    if (keepIndices.length === 0) return { operation: null, changed: true };
    const nextOperation: any = {
        ...operation,
        statements: keepIndices.map(index => operation.statements[index]),
    };
    if (Array.isArray(operation.params)) {
        nextOperation.params = keepIndices.map(index => operation.params[index]);
    }
    return { operation: nextOperation, changed: true };
}

function purgeSqlSheetBatchOperationV2_ACU(operation: any, targetSqlTableNames: Set<string>): { operation: any | null; changed: boolean } {
    const tableName = normalizeSqlIdentifierForPurge_ACU(operation.tableName);
    if (tableName && targetSqlTableNames.has(tableName)) {
        return { operation: null, changed: true };
    }
    return purgeSqlBatchOperationV2_ACU(operation, targetSqlTableNames);
}

function purgeOperationV2_ACU(operation: any, sheetKeys: Set<string>, targetSqlTableNames: Set<string>): { operation: any | null; changed: boolean } {
    if (!isObjectRecord_ACU(operation)) return { operation, changed: false };

    if (
        (operation.kind === 'sheet_replace'
            || operation.kind === 'sheet_schema_migrate'
            || operation.kind === 'row_upsert'
            || operation.kind === 'row_delete'
            || operation.kind === 'meta_update'
            || operation.kind === 'sql_sheet_batch')
        && sheetKeys.has(operation.sheetKey)
    ) {
        return { operation: null, changed: true };
    }

    if (operation.kind === 'data_replace') {
        return { operation, changed: false };
    }

    if (operation.kind === 'sql_batch') {
        return purgeSqlBatchOperationV2_ACU(operation, targetSqlTableNames);
    }

    if (operation.kind === 'sql_sheet_batch') {
        return purgeSqlSheetBatchOperationV2_ACU(operation, targetSqlTableNames);
    }

    return { operation, changed: false };
}

function purgePatchV2_ACU(patch: any, sheetKeys: Set<string>, targetSqlTableNames: Set<string>): { patch: any | null; changed: boolean } {
    if (!isObjectRecord_ACU(patch)) return { patch, changed: false };
    if (
        (patch.kind === 'sheet_replace'
            || patch.kind === 'row_upsert'
            || patch.kind === 'row_delete'
            || patch.kind === 'meta_update'
            || patch.kind === 'sql_sheet_batch')
        && sheetKeys.has(patch.sheetKey)
    ) {
        return { patch: null, changed: true };
    }

    if (patch.kind === 'data_replace') {
        return { patch, changed: false };
    }

    if (patch.kind === 'sql_batch') {
        const result = purgeSqlBatchOperationV2_ACU(patch, targetSqlTableNames);
        return { patch: result.operation, changed: result.changed };
    }
    if (patch.kind === 'sql_sheet_batch') {
        const result = purgeSqlSheetBatchOperationV2_ACU(patch, targetSqlTableNames);
        return { patch: result.operation, changed: result.changed };
    }
    return { patch, changed: false };
}

function purgeWriteSetV2_ACU(writeSet: any, sheetKeys: Set<string>): { writeSet: any; changed: boolean } {
    if (!Array.isArray(writeSet)) return { writeSet, changed: false };
    const next = writeSet.filter(unit => {
        if (!isObjectRecord_ACU(unit)) return true;
        if (unit.kind === 'all') return true;
        return !sheetKeys.has(unit.sheetKey);
    });
    return { writeSet: next, changed: next.length !== writeSet.length };
}

function purgeOperationArrayV2_ACU(operations: any, sheetKeys: Set<string>, targetSqlTableNames: Set<string>): { value: any; changed: boolean } {
    if (!Array.isArray(operations)) return { value: operations, changed: false };
    let changed = false;
    const next: any[] = [];
    operations.forEach(operation => {
        const result = purgeOperationV2_ACU(operation, sheetKeys, targetSqlTableNames);
        if (result.changed) changed = true;
        if (result.operation) next.push(result.operation);
    });
    return { value: next, changed };
}

function hasNonEmptyArray_ACU(value: any): boolean {
    return Array.isArray(value) && value.length > 0;
}

function hasMeaningfulManualRefillLogPayloadV2_ACU(entry: any): boolean {
    return hasNonEmptyArray_ACU(entry?.operations) || hasNonEmptyArray_ACU(entry?.patches) || hasNonEmptyArray_ACU(entry?.filledSheetKeys) || hasNonEmptyArray_ACU(entry?.changedSheetKeys) || hasNonEmptyArray_ACU(entry?.groupKeys) || hasNonEmptyArray_ACU(entry?.event?.filledSheetKeys) || hasNonEmptyArray_ACU(entry?.event?.changedSheetKeys) || hasNonEmptyArray_ACU(entry?.event?.groupKeys) || (Array.isArray(entry?.writeSet) && entry.writeSet.some((unit: any) => isObjectRecord_ACU(unit) && unit.kind !== 'all')) || hasNonEmptyArray_ACU(entry?.manualRefillProgress?.selectedSheetKeys) || (isObjectRecord_ACU(entry?.manualRefillProgress?.completedSheetMessageIndexByKey) && Object.keys(entry.manualRefillProgress.completedSheetMessageIndexByKey).length > 0);
}

function purgePatchArrayV2_ACU(patches: any, sheetKeys: Set<string>, targetSqlTableNames: Set<string>): { value: any; changed: boolean } {
    if (!Array.isArray(patches)) return { value: patches, changed: false };
    let changed = false;
    const next: any[] = [];
    patches.forEach(patch => {
        const result = purgePatchV2_ACU(patch, sheetKeys, targetSqlTableNames);
        if (result.changed) changed = true;
        if (result.patch) next.push(result.patch);
    });
    return { value: next, changed };
}

function purgeTransitionDataReplacePayloads_ACU(frame: any, sheetKeys: Set<string>): boolean {
    if (!Array.isArray(frame?.logEntries)) return false;
    let changed = false;
    for (const entry of frame.logEntries) {
        if (!isObjectRecord_ACU(entry)) continue;
        for (const field of ['operations', 'patches']) {
            const artifacts = entry[field];
            if (!Array.isArray(artifacts)) continue;
            for (const artifact of artifacts) {
                if (!isObjectRecord_ACU(artifact) || artifact.kind !== 'data_replace') continue;
                if (deleteSheetKeysFromRecord_ACU(artifact.data, sheetKeys)) changed = true;
            }
        }
    }
    return changed;
}

function purgeSpv79TransitionCheckpointSheetKeys_ACU(tagData: any, sheetKeys: Set<string>): boolean {
    let changed = false;
    for (const slotKey of ['spv79TransitionCheckpoint', 'compatTransitionCheckpoint'] as const) {
        const checkpoint = tagData?.[slotKey];
        if (!isObjectRecord_ACU(checkpoint)) continue;
        let slotChanged = false;
        if (deleteSheetKeysFromRecord_ACU(checkpoint.data, sheetKeys)) slotChanged = true;
        if (deleteSheetKeysFromRecord_ACU(checkpoint.scheduleSummary, sheetKeys)) slotChanged = true;
        if (purgeTransitionDataReplacePayloads_ACU(tagData.storageFrame, sheetKeys)) slotChanged = true;
        if (slotChanged && !hasSheetKeyInRecord_ACU(checkpoint.data)) {
            delete tagData[slotKey];
        }
        if (slotChanged) changed = true;
    }
    return changed;
}

function mergeKnownSqlTableNamesForPurge_ACU(targetSqlTableNames: Set<string>, knownSqlTableNames?: Iterable<string>): void {
    if (!knownSqlTableNames) return;
    for (const tableName of knownSqlTableNames) {
        const normalized = normalizeSqlIdentifierForPurge_ACU(tableName);
        if (normalized) targetSqlTableNames.add(normalized);
    }
}

function purgeSummaryVectorMirrorForDeletedSheetsV2_ACU(frame: any, sheetKeys: Set<string>): boolean {
    if (!isObjectRecord_ACU(frame)) return false;
    const mirror = frame.summaryVectorIndexFrame;
    if (!isObjectRecord_ACU(mirror)) return false;
    const sourceTableKey = typeof mirror.sourceTableKey === 'string' ? mirror.sourceTableKey : '';
    if (!sourceTableKey || !sheetKeys.has(sourceTableKey)) return false;
    delete frame.summaryVectorIndexFrame;
    return true;
}

function purgeSummaryVectorCheckpointWithoutTableCheckpointV2_ACU(frame: any): boolean {
    if (!isObjectRecord_ACU(frame)) return false;
    const mirror = frame.summaryVectorIndexFrame;
    if (!isObjectRecord_ACU(mirror) || mirror.checkpoint === undefined) return false;
    if (frame.checkpoint?.kind === 'full') return false;
    delete mirror.checkpoint;
    return true;
}

function purgeOrphanSummaryVectorDeltasV2_ACU(frame: any): boolean {
    if (!isObjectRecord_ACU(frame)) return false;
    const mirror = frame.summaryVectorIndexFrame;
    if (!isObjectRecord_ACU(mirror)) return false;
    let changed = false;
    if (Array.isArray(mirror.logEntries)) {
        const tableEntryIds = new Set<string>(
            (Array.isArray(frame.logEntries) ? frame.logEntries : [])
                .map((entry: any) => entry?.entryId)
                .filter((entryId: unknown): entryId is string => typeof entryId === 'string' && entryId.length > 0),
        );
        const nextDeltas = mirror.logEntries.filter((delta: any) => {
            const sourceEntryId = delta?.sourceTableEntry?.entryId;
            return typeof sourceEntryId === 'string' && tableEntryIds.has(sourceEntryId);
        });
        if (nextDeltas.length !== mirror.logEntries.length) {
            mirror.logEntries = nextDeltas;
            changed = true;
        }
    }
    const hasDeltas = Array.isArray(mirror.logEntries) && mirror.logEntries.length > 0;
    if (!hasDeltas && mirror.checkpoint === undefined) {
        delete frame.summaryVectorIndexFrame;
        changed = true;
    }
    return changed;
}

export function isEmptyV2StorageFrameShell_ACU(frame: unknown): boolean {
    if (!isObjectRecord_ACU(frame) || frame.version !== 2
        || !Array.isArray(frame.logEntries) || frame.logEntries.length !== 0) return false;
    return Object.entries(frame).every(([key, value]) => {
        if (key === 'version' || key === 'logEntries') return true;
        if (key === 'headRevision') return value === undefined || value === null || value === '';
        if (key === 'perSheetCheckpoints') return value === undefined
            || (isObjectRecord_ACU(value) && Object.keys(value).length === 0);
        if (key === 'checkpoint' || key === 'manualRefillProgress' || key === 'summaryVectorIndexFrame' || key === 'event') {
            return value === undefined;
        }
        return false;
    });
}

function pruneEmptyV2StorageFrame_ACU(isolated: Record<string, any>, tagKey: string): void {
    const tag = isolated[tagKey];
    if (!isEmptyV2StorageFrameShell_ACU(tag.storageFrame)) return;
    delete tag.storageFrame;
    if (tag._acu_storage_version === 2) delete tag._acu_storage_version;
    if (Object.entries(tag).every(([key, value]) => {
        if (key === 'independentData') return isObjectRecord_ACU(value) && Object.keys(value).length === 0;
        return (key === 'modifiedKeys' || key === 'updateGroupKeys') && Array.isArray(value) && value.length === 0;
    })) delete isolated[tagKey];
}

function purgeSheetKeysFromStorageFrameV2_ACU(frame: any, sheetKeys: Set<string>, knownSqlTableNames?: Iterable<string>): boolean {
    if (!isObjectRecord_ACU(frame)) return false;
    let changed = false;
    const previousHeadRevision = frame.headRevision;
    const targetSqlTableNames = collectSqlTargetTableNamesFromStorageFrameV2_ACU(frame, sheetKeys);
    mergeKnownSqlTableNamesForPurge_ACU(targetSqlTableNames, knownSqlTableNames);

    if (purgeSummaryVectorMirrorForDeletedSheetsV2_ACU(frame, sheetKeys)) changed = true;

    const checkpoint = frame.checkpoint;
    if (isObjectRecord_ACU(checkpoint)) {
        const isImportCheckpoint = (checkpoint as any).reason === 'import';
        if (!isImportCheckpoint) {
            const checkpointDataChanged = deleteSheetKeysFromRecord_ACU(checkpoint.data, sheetKeys);
            if (checkpointDataChanged) changed = true;
            if (deleteSheetKeysFromRecord_ACU(checkpoint.scheduleSummary, sheetKeys)) changed = true;
            if (purgeEventSheetKeysV2_ACU(checkpoint.event, sheetKeys)) changed = true;
            if (purgeManualRefillProgressV2_ACU(checkpoint.manualRefillProgress, sheetKeys)) changed = true;
            // 仅移除因本次删除而变空的根。已有的空根或仍承载进度的根可能是合法基线。
            if (checkpointDataChanged && !hasSheetKeyInRecord_ACU(checkpoint.data) && checkpoint.manualRefillProgress === undefined) {
                delete frame.checkpoint;
                changed = true;
                if (purgeSummaryVectorCheckpointWithoutTableCheckpointV2_ACU(frame)) changed = true;
            }
        }
    }

    if (purgeEventSheetKeysV2_ACU(frame.event, sheetKeys)) changed = true;

    if (purgeManualRefillProgressV2_ACU(frame.manualRefillProgress, sheetKeys)) changed = true;

    if (isObjectRecord_ACU(frame.perSheetCheckpoints)) {
        sheetKeys.forEach(sheetKey => {
            if (!Object.prototype.hasOwnProperty.call(frame.perSheetCheckpoints, sheetKey)) return;
            delete frame.perSheetCheckpoints[sheetKey];
            changed = true;
        });
    }

    if (Array.isArray(frame.logEntries)) {
        const previousEntryRevisions = new Set(frame.logEntries
            .map((entry: any) => entry?.commitRevision)
            .filter((revision: unknown): revision is string => typeof revision === 'string'));
        const nextEntries: any[] = [];
        frame.logEntries.forEach((entry: any) => {
            if (!isObjectRecord_ACU(entry)) {
                nextEntries.push(entry);
                return;
            }
            let entryChanged = false;
            if (purgeEventSheetKeysV2_ACU(entry, sheetKeys)) entryChanged = true;
            const operations = purgeOperationArrayV2_ACU(entry.operations, sheetKeys, targetSqlTableNames);
            if (operations.changed) {
                entry.operations = operations.value;
                entryChanged = true;
            }
            const patches = purgePatchArrayV2_ACU(entry.patches, sheetKeys, targetSqlTableNames);
            if (patches.changed) {
                entry.patches = patches.value;
                entryChanged = true;
            }
            const writeSet = purgeWriteSetV2_ACU(entry.writeSet, sheetKeys);
            if (writeSet.changed) {
                entry.writeSet = writeSet.writeSet;
                entryChanged = true;
            }
            if (purgeManualRefillProgressV2_ACU(entry.manualRefillProgress, sheetKeys)) entryChanged = true;
            const baseRevision = purgeRuntimeRevisionSnapshotSheetKeysV2_ACU(entry.baseRevision, sheetKeys);
            if (baseRevision.changed) {
                entry.baseRevision = baseRevision.value;
                entryChanged = true;
            }
            const parentRevision = purgeRuntimeRevisionSnapshotSheetKeysV2_ACU(entry.parentRevision, sheetKeys);
            if (parentRevision.changed) {
                entry.parentRevision = parentRevision.value;
                entryChanged = true;
            }
            if (entryChanged) changed = true;
            if (!entryChanged || hasMeaningfulManualRefillLogPayloadV2_ACU(entry)) nextEntries.push(entry);
        });
        if (nextEntries.length !== frame.logEntries.length) changed = true;
        frame.logEntries = nextEntries;
        if (changed) normalizeManualRefillFrameHeadRevisionV2_ACU(frame, previousHeadRevision, previousEntryRevisions);
        if (frame.logEntries.length === 0 && frame.headRevision !== undefined && frame.headRevision !== null) {
            frame.headRevision = null;
            changed = true;
        }
    }

    if (purgeOrphanSummaryVectorDeltasV2_ACU(frame)) changed = true;

    return changed;
}

function normalizeManualRefillFrameHeadRevisionV2_ACU(frame: any, previousHeadRevision: unknown, previousEntryRevisions: Set<string>): void {
    const entries = Array.isArray(frame.logEntries) ? frame.logEntries : [];
    const latestEntryRevision = [...entries].reverse().find((entry: any) => typeof entry?.commitRevision === 'string')?.commitRevision;
    frame.headRevision = latestEntryRevision || (typeof previousHeadRevision === 'string' && !previousEntryRevisions.has(previousHeadRevision) ? previousHeadRevision : null);
}

export function purgeManualRefillIncrementalSheetKeysFromStorageFrameV2_ACU(frame: any, sheetKeys: Set<string>, knownSqlTableNames?: Iterable<string>): boolean {
    if (!isObjectRecord_ACU(frame)) return false;
    let changed = false;
    const targetSqlTableNames = collectSqlTargetTableNamesFromStorageFrameV2_ACU(frame, sheetKeys);
    mergeKnownSqlTableNamesForPurge_ACU(targetSqlTableNames, knownSqlTableNames);

    const checkpoint = frame.checkpoint;
    if (isObjectRecord_ACU(checkpoint)) {
        if (purgeManualRefillProgressV2_ACU(checkpoint.manualRefillProgress, sheetKeys)) changed = true;
    }

    if (purgeEventSheetKeysV2_ACU(frame.event, sheetKeys)) changed = true;

    if (purgeManualRefillProgressV2_ACU(frame.manualRefillProgress, sheetKeys)) changed = true;

    if (Array.isArray(frame.logEntries)) {
        const previousHeadRevision = frame.headRevision;
        const previousEntryRevisions = new Set(frame.logEntries
            .map((entry: any) => entry?.commitRevision)
            .filter((revision: unknown): revision is string => typeof revision === 'string'));
        const nextEntries: any[] = [];
        frame.logEntries.forEach((entry: any) => {
            if (!isObjectRecord_ACU(entry)) {
                nextEntries.push(entry);
                return;
            }
            let entryChanged = false;
            if (purgeEventSheetKeysV2_ACU(entry, sheetKeys)) entryChanged = true;
            if (purgeEventSheetKeysV2_ACU(entry.event, sheetKeys)) entryChanged = true;
            const operations = purgeOperationArrayV2_ACU(entry.operations, sheetKeys, targetSqlTableNames);
            if (operations.changed) {
                entry.operations = operations.value;
                entryChanged = true;
            }
            const patches = purgePatchArrayV2_ACU(entry.patches, sheetKeys, targetSqlTableNames);
            if (patches.changed) {
                entry.patches = patches.value;
                entryChanged = true;
            }
            const writeSet = purgeWriteSetV2_ACU(entry.writeSet, sheetKeys);
            if (writeSet.changed) {
                entry.writeSet = writeSet.writeSet;
                entryChanged = true;
            }
            if (purgeManualRefillProgressV2_ACU(entry.manualRefillProgress, sheetKeys)) entryChanged = true;
            const baseRevision = purgeRuntimeRevisionSnapshotSheetKeysV2_ACU(entry.baseRevision, sheetKeys);
            if (baseRevision.changed) {
                entry.baseRevision = baseRevision.value;
                entryChanged = true;
            }
            const parentRevision = purgeRuntimeRevisionSnapshotSheetKeysV2_ACU(entry.parentRevision, sheetKeys);
            if (parentRevision.changed) {
                entry.parentRevision = parentRevision.value;
                entryChanged = true;
            }
            if (entryChanged) changed = true;
            if (!entryChanged || hasMeaningfulManualRefillLogPayloadV2_ACU(entry)) {
                nextEntries.push(entry);
            }
        });
        if (nextEntries.length !== frame.logEntries.length) changed = true;
        frame.logEntries = nextEntries;
        if (changed) normalizeManualRefillFrameHeadRevisionV2_ACU(frame, previousHeadRevision, previousEntryRevisions);
    }

    if (purgeOrphanSummaryVectorDeltasV2_ACU(frame)) changed = true;

    return changed;
}

export function purgeManualRefillIncrementalSheetKeysFromMessage_ACU(msg: any, isolationKey: string, sheetKeys: string[], knownSqlTableNames?: Iterable<string>): boolean {
    if (!msg || !Array.isArray(sheetKeys) || sheetKeys.length === 0) return false;

    let msgChanged = false;
    const sheetKeySet = new Set(sheetKeys);
    const isolated = parseIsolatedDataField(msg);
    if (!isolated) return false;

    const nextIsolated = cloneScopedConfigData_ACU(isolated);
    const tagData = nextIsolated[isolationKey || ''];
    if (!tagData || typeof tagData !== 'object') return false;
    if (purgeManualRefillIncrementalSheetKeysFromStorageFrameV2_ACU((tagData as any).storageFrame, sheetKeySet, knownSqlTableNames)) {
        msgChanged = true;
    }

    if (msgChanged) {
        msg.TavernDB_ACU_IsolatedData = nextIsolated;
    }
    return msgChanged;
}

export function purgeSheetKeysFromMessageForIsolation_ACU(
    msg: any,
    isolationKey: string,
    sheetKeys: string[],
    knownSqlTableNames?: Iterable<string>,
): boolean {
    if (!msg || !Array.isArray(sheetKeys) || sheetKeys.length === 0) return false;

    let msgChanged = false;
    const sheetKeySet = new Set(sheetKeys);
    const isolated = parseIsolatedDataField(msg);
    if (!isolated) return false;

    const nextIsolated = cloneScopedConfigData_ACU(isolated);
    const tagKey = isolationKey || '';
    const tagData = nextIsolated[tagKey];
    if (!tagData || typeof tagData !== 'object') return false;

    if ((tagData as any).independentData && typeof (tagData as any).independentData === 'object') {
        sheetKeys.forEach(key => {
            if (Object.prototype.hasOwnProperty.call((tagData as any).independentData, key)) {
                delete (tagData as any).independentData[key];
                msgChanged = true;
            }
        });
    }

    if (Array.isArray((tagData as any).modifiedKeys)) {
        sheetKeys.forEach(key => {
            const result = removeFromArray((tagData as any).modifiedKeys, key);
            if (result.changed) {
                (tagData as any).modifiedKeys = result.result;
                msgChanged = true;
            }
        });
    }

    if (Array.isArray((tagData as any).updateGroupKeys)) {
        sheetKeys.forEach(key => {
            const result = removeFromArray((tagData as any).updateGroupKeys, key);
            if (result.changed) {
                (tagData as any).updateGroupKeys = result.result;
                msgChanged = true;
            }
        });
    }

    if (purgeSpv79TransitionCheckpointSheetKeys_ACU(tagData, sheetKeySet)) {
        msgChanged = true;
    }
    if (purgeSheetKeysFromStorageFrameV2_ACU((tagData as any).storageFrame, sheetKeySet, knownSqlTableNames)) {
        pruneEmptyV2StorageFrame_ACU(nextIsolated, tagKey);
        msgChanged = true;
    }

    if (msgChanged) {
        if (Object.keys(nextIsolated).length) msg.TavernDB_ACU_IsolatedData = nextIsolated;
        else delete msg.TavernDB_ACU_IsolatedData;
    }
    return msgChanged;
}

export interface SheetIdentityAliasesForPurge_ACU {
    sheetKeys: string[];
    sqlTableNames: string[];
}

function forEachSheetDefinitionInTagData_ACU(
    tagData: any,
    visit: (sheetKey: string, sheet: any) => void,
): void {
    if (!isObjectRecord_ACU(tagData)) return;
    const visitRecord = (record: any): void => {
        if (!isObjectRecord_ACU(record)) return;
        Object.keys(record).forEach(sheetKey => {
            if (sheetKey.startsWith('sheet_')) visit(sheetKey, record[sheetKey]);
        });
    };
    for (const slotKey of ['spv79TransitionCheckpoint', 'compatTransitionCheckpoint'] as const) {
        visitRecord(tagData[slotKey]?.data);
    }
    const frame = tagData.storageFrame;
    if (!isObjectRecord_ACU(frame)) return;
    visitRecord(frame.checkpoint?.data);
    if (isObjectRecord_ACU(frame.perSheetCheckpoints)) {
        Object.keys(frame.perSheetCheckpoints).forEach(sheetKey => {
            if (!sheetKey.startsWith('sheet_')) return;
            visit(sheetKey, frame.perSheetCheckpoints[sheetKey]?.data);
        });
    }
    if (!Array.isArray(frame.logEntries)) return;
    frame.logEntries.forEach((entry: any) => {
        if (!isObjectRecord_ACU(entry)) return;
        for (const field of ['operations', 'patches'] as const) {
            const artifacts = entry[field];
            if (!Array.isArray(artifacts)) continue;
            artifacts.forEach(artifact => {
                if (!isObjectRecord_ACU(artifact)) return;
                if (artifact.kind === 'sheet_replace' && typeof artifact.sheetKey === 'string') {
                    visit(artifact.sheetKey, artifact.sheet);
                } else if (artifact.kind === 'data_replace') {
                    visitRecord(artifact.data);
                }
            });
        }
    });
}

export function collectSheetIdentityAliasesForPurge_ACU(
    chat: any[] | null | undefined,
    isolationKey: string,
    sheetKeys: string[],
    runtimeData?: Record<string, any> | null,
): SheetIdentityAliasesForPurge_ACU {
    const targetKeys = new Set(
        (Array.isArray(sheetKeys) ? sheetKeys : []).filter(key => typeof key === 'string' && key.startsWith('sheet_')),
    );
    if (targetKeys.size === 0) return { sheetKeys: [], sqlTableNames: [] };

    const targetDisplayNames = new Set<string>();
    const noteDisplayName = (sheet: any): void => {
        const canonical = canonicalizeDisplayName_ACU(sheet?.name);
        if (canonical) targetDisplayNames.add(canonical);
    };
    const messages = Array.isArray(chat) ? chat : [];
    const tagDataList: any[] = [];
    messages.forEach(message => {
        if (!message || message.is_user) return;
        const tagData = readIsolatedTagData_ACU(message, isolationKey);
        if (tagData) tagDataList.push(tagData);
    });

    if (isObjectRecord_ACU(runtimeData)) {
        targetKeys.forEach(sheetKey => noteDisplayName(runtimeData[sheetKey]));
    }
    tagDataList.forEach(tagData => forEachSheetDefinitionInTagData_ACU(tagData, (sheetKey, sheet) => {
        if (targetKeys.has(sheetKey)) noteDisplayName(sheet);
    }));

    const expandedKeys = new Set(targetKeys);
    if (targetDisplayNames.size > 0) {
        tagDataList.forEach(tagData => forEachSheetDefinitionInTagData_ACU(tagData, (sheetKey, sheet) => {
            if (targetDisplayNames.has(canonicalizeDisplayName_ACU(sheet?.name))) expandedKeys.add(sheetKey);
        }));
        if (isObjectRecord_ACU(runtimeData)) {
            Object.keys(runtimeData).forEach(sheetKey => {
                if (!sheetKey.startsWith('sheet_')) return;
                if (targetDisplayNames.has(canonicalizeDisplayName_ACU(runtimeData[sheetKey]?.name))) expandedKeys.add(sheetKey);
            });
        }
    }

    const sqlTableNames = new Set<string>();
    expandedKeys.forEach(sheetKey => {
        collectSqlTableNameCandidatesFromSheetForPurge_ACU(sheetKey, isObjectRecord_ACU(runtimeData) ? runtimeData[sheetKey] : undefined, sqlTableNames);
    });
    tagDataList.forEach(tagData => {
        if (!isObjectRecord_ACU(tagData?.storageFrame)) return;
        collectSqlTargetTableNamesFromStorageFrameV2_ACU(tagData.storageFrame, expandedKeys)
            .forEach(tableName => sqlTableNames.add(tableName));
    });

    return {
        sheetKeys: [...expandedKeys].sort(),
        sqlTableNames: [...sqlTableNames].sort(),
    };
}

export function readIsolatedDataContainer_ACU(msg: any): IsolatedDataContainer_ACU | null {
    return parseIsolatedDataField(msg);
}

// 旧楼层的隔离数据可能以字符串存放。写入时须完整保留其他隔离槽，遇到损坏原串应停止。
export function ensureWritableIsolatedDataContainer_ACU(msg: any): IsolatedDataContainer_ACU {
    const raw = msg?.TavernDB_ACU_IsolatedData;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        return raw as IsolatedDataContainer_ACU;
    }
    if (!msg || typeof msg !== 'object') return {};
    if (typeof raw === 'string') {
        const parsed = parseIsolatedDataField(msg);
        if (!parsed && raw.trim()) throw new Error('存档容器无法解析，已保留原始数据，本次写入已放弃。');
        const container: IsolatedDataContainer_ACU = parsed ? cloneScopedConfigData_ACU(parsed) : {};
        msg.TavernDB_ACU_IsolatedData = container;
        return container;
    }
    msg.TavernDB_ACU_IsolatedData = {};
    return msg.TavernDB_ACU_IsolatedData as IsolatedDataContainer_ACU;
}

export function readIsolatedTagData_ACU(msg: any, isolationKey: string): IsolationTagData_ACU | null {
    const container = readIsolatedDataContainer_ACU(msg);
    if (!container) return null;
    const tagData = container[isolationKey];
    if (!tagData || typeof tagData !== 'object') return null;
    return tagData;
}

export function readLegacyIndependentData_ACU(msg: any): Record<string, Sheet_ACU> | null {
    const data = msg?.TavernDB_ACU_IndependentData;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    return data as Record<string, Sheet_ACU>;
}

export function readLegacyStandardData_ACU(msg: any): LegacyTableContainer_ACU | null {
    const data = msg?.TavernDB_ACU_Data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    return data as LegacyTableContainer_ACU;
}

export function readLegacySummaryData_ACU(msg: any): LegacyTableContainer_ACU | null {
    const data = msg?.TavernDB_ACU_SummaryData;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    return data as LegacyTableContainer_ACU;
}

export function readMessageIdentity_ACU(msg: any): string | undefined {
    return msg?.TavernDB_ACU_Identity;
}

export function readModifiedKeys_ACU(msg: any): string[] {
    const keys = msg?.TavernDB_ACU_ModifiedKeys;
    return Array.isArray(keys) ? keys : [];
}

export function readUpdateGroupKeys_ACU(msg: any): string[] {
    const keys = msg?.TavernDB_ACU_UpdateGroupKeys;
    return Array.isArray(keys) ? keys : [];
}

export function isLegacyMatchForIsolation_ACU(msg: any, isolationConfig: IsolationConfig_ACU): boolean {
    const msgIdentity = msg?.TavernDB_ACU_Identity;
    if (isolationConfig.enabled) {
        return msgIdentity === isolationConfig.code;
    }
    return !msgIdentity;
}


export function writeMessageIdentity_ACU(msg: any, isolationConfig: IsolationConfig_ACU): void {
    if (!msg) return;
    if (isolationConfig.enabled) {
        msg.TavernDB_ACU_Identity = isolationConfig.code;
    } else {
        delete msg.TavernDB_ACU_Identity;
    }
}


export function purgeSheetKeysFromMessage_ACU(msg: any, sheetKeys: string[]): boolean {
    if (!msg || !Array.isArray(sheetKeys) || sheetKeys.length === 0) return false;

    let msgChanged = false;
    const sheetKeySet = new Set(sheetKeys);

    const isolated = parseIsolatedDataField(msg);
    if (isolated) {
        const nextIsolated = cloneScopedConfigData_ACU(isolated);
        Object.keys(nextIsolated).forEach(tagKey => {
            const tagData = nextIsolated[tagKey];
            if (!tagData || typeof tagData !== 'object') return;

            if (tagData.independentData && typeof tagData.independentData === 'object') {
                sheetKeys.forEach(k => {
                    if (tagData.independentData[k]) {
                        delete tagData.independentData[k];
                        msgChanged = true;
                    }
                });
            }

            if (Array.isArray(tagData.modifiedKeys)) {
                sheetKeys.forEach(k => {
                    const r = removeFromArray(tagData.modifiedKeys, k);
                    if (r.changed) {
                        tagData.modifiedKeys = r.result;
                        msgChanged = true;
                    }
                });
            }

            if (Array.isArray(tagData.updateGroupKeys)) {
                sheetKeys.forEach(k => {
                    const r = removeFromArray(tagData.updateGroupKeys, k);
                    if (r.changed) {
                        tagData.updateGroupKeys = r.result;
                        msgChanged = true;
                    }
                });
            }

            if (purgeSpv79TransitionCheckpointSheetKeys_ACU(tagData, sheetKeySet)) {
                msgChanged = true;
            }
            if (purgeSheetKeysFromStorageFrameV2_ACU((tagData as any).storageFrame, sheetKeySet)) {
                pruneEmptyV2StorageFrame_ACU(nextIsolated, tagKey);
                msgChanged = true;
            }
        });
        if (msgChanged) {
            if (Object.keys(nextIsolated).length) msg.TavernDB_ACU_IsolatedData = nextIsolated;
            else delete msg.TavernDB_ACU_IsolatedData;
        }
    }

    if (msg.TavernDB_ACU_IndependentData && typeof msg.TavernDB_ACU_IndependentData === 'object') {
        const next = cloneScopedConfigData_ACU(msg.TavernDB_ACU_IndependentData);
        let indepChanged = false;
        sheetKeys.forEach(k => {
            if (next[k]) {
                delete next[k];
                indepChanged = true;
            }
        });
        if (indepChanged) {
            msgChanged = true;
            if (!hasAnySheetKey(next)) {
                const hasNonSheet = Object.keys(next).some(k => !k.startsWith('sheet_'));
                if (!hasNonSheet) {
                    delete msg.TavernDB_ACU_IndependentData;
                } else {
                    msg.TavernDB_ACU_IndependentData = next;
                }
            } else {
                msg.TavernDB_ACU_IndependentData = next;
            }
        }
    }

    if (Array.isArray(msg.TavernDB_ACU_ModifiedKeys)) {
        let next = [...msg.TavernDB_ACU_ModifiedKeys];
        let any = false;
        sheetKeys.forEach(k => {
            const r = removeFromArray(next, k);
            if (r.changed) { next = r.result; any = true; }
        });
        if (any) { msg.TavernDB_ACU_ModifiedKeys = next; msgChanged = true; }
    }
    if (Array.isArray(msg.TavernDB_ACU_UpdateGroupKeys)) {
        let next = [...msg.TavernDB_ACU_UpdateGroupKeys];
        let any = false;
        sheetKeys.forEach(k => {
            const r = removeFromArray(next, k);
            if (r.changed) { next = r.result; any = true; }
        });
        if (any) { msg.TavernDB_ACU_UpdateGroupKeys = next; msgChanged = true; }
    }

    if (msg.TavernDB_ACU_Data && typeof msg.TavernDB_ACU_Data === 'object') {
        const next = cloneScopedConfigData_ACU(msg.TavernDB_ACU_Data);
        let dataChanged = false;
        sheetKeys.forEach(k => {
            if (next[k]) { delete next[k]; dataChanged = true; }
        });
        if (dataChanged) {
            msgChanged = true;
            if (!hasAnySheetKey(next)) {
                const hasNonSheet = Object.keys(next).some(k => !k.startsWith('sheet_'));
                if (!hasNonSheet) {
                    delete msg.TavernDB_ACU_Data;
                } else {
                    msg.TavernDB_ACU_Data = next;
                }
            } else {
                msg.TavernDB_ACU_Data = next;
            }
        }
    }

    if (msg.TavernDB_ACU_SummaryData && typeof msg.TavernDB_ACU_SummaryData === 'object') {
        const next = cloneScopedConfigData_ACU(msg.TavernDB_ACU_SummaryData);
        let summaryChanged = false;
        sheetKeys.forEach(k => {
            if (next[k]) { delete next[k]; summaryChanged = true; }
        });
        if (summaryChanged) {
            msgChanged = true;
            if (!hasAnySheetKey(next)) {
                const hasNonSheet = Object.keys(next).some(k => !k.startsWith('sheet_'));
                if (!hasNonSheet) {
                    delete msg.TavernDB_ACU_SummaryData;
                } else {
                    msg.TavernDB_ACU_SummaryData = next;
                }
            } else {
                msg.TavernDB_ACU_SummaryData = next;
            }
        }
    }

    return msgChanged;
}

export function clearAllTableFields_ACU(msg: any): void {
    if (!msg) return;
    MESSAGE_TABLE_FIELDS_ACU.forEach(field => {
        delete msg[field];
    });
}

export function scanResidualTableFields_ACU(msg: any): string[] {
    if (!msg || typeof msg !== 'object') return [];
    const residual: string[] = [];
    MESSAGE_TABLE_FIELDS_ACU.forEach(field => {
        if (Object.prototype.hasOwnProperty.call(msg, field)) {
            residual.push(field);
        }
    });
    return residual;
}

export function scanResidualFirstMessageScopeFields_ACU(chat: unknown[]): string[] {
    const first = Array.isArray(chat) && chat.length > 0 ? chat[0] : null;
    if (!first || typeof first !== 'object') return [];
    const residual: string[] = [];
    FIRST_MESSAGE_SCOPE_GUIDE_FIELDS_ACU.forEach(field => {
        if (Object.prototype.hasOwnProperty.call(first, field)) {
            residual.push(field);
        }
    });
    return residual;
}

export function clearTableFieldsForIsolation_ACU(
    msg: any,
    isolationKey: string,
    isolationConfig: IsolationConfig_ACU,
): boolean {
    if (!msg) return false;

    let changed = false;

    const container = parseIsolatedDataField(msg);
    if (container && container[isolationKey]) {
        const nextContainer = { ...container };
        delete nextContainer[isolationKey];
        changed = true;
        if (Object.keys(nextContainer).length === 0) {
            delete msg.TavernDB_ACU_IsolatedData;
        } else {
            msg.TavernDB_ACU_IsolatedData = nextContainer;
        }
    }

    if (isLegacyMatchForIsolation_ACU(msg, isolationConfig)) {
        if (msg.TavernDB_ACU_IndependentData) {
            delete msg.TavernDB_ACU_IndependentData;
            changed = true;
        }
        if (msg.TavernDB_ACU_Data) {
            delete msg.TavernDB_ACU_Data;
            changed = true;
        }
        if (msg.TavernDB_ACU_SummaryData) {
            delete msg.TavernDB_ACU_SummaryData;
            changed = true;
        }
        if (msg.TavernDB_ACU_Identity !== undefined) {
            delete msg.TavernDB_ACU_Identity;
            changed = true;
        }
        if (msg.TavernDB_ACU_ModifiedKeys) {
            delete msg.TavernDB_ACU_ModifiedKeys;
            changed = true;
        }
        if (msg.TavernDB_ACU_UpdateGroupKeys) {
            delete msg.TavernDB_ACU_UpdateGroupKeys;
            changed = true;
        }
    }

    return changed;
}


export function hasAnyTableData_ACU(
    msg: any,
    isolationKey?: string | null,
    isolationConfig?: IsolationConfig_ACU,
): boolean {
    if (!msg) return false;

    if (isolationKey !== undefined && isolationKey !== null) {
        const tagData = readIsolatedTagData_ACU(msg, isolationKey);
        if (tagData?.independentData && Object.keys(tagData.independentData).some(k => k.startsWith('sheet_'))) {
            return true;
        }
        const frame = (tagData as any)?.storageFrame;
        if (frame && typeof frame === 'object' && frame.version === 2 && Array.isArray(frame.logEntries)) {
            return true;
        }
    } else {
        const container = parseIsolatedDataField(msg);
        if (container && Object.keys(container).length > 0) {
            return true;
        }
    }

    if (isolationConfig && !isLegacyMatchForIsolation_ACU(msg, isolationConfig)) {
        return false;
    }

    if (msg.TavernDB_ACU_IndependentData && hasAnySheetKey(msg.TavernDB_ACU_IndependentData)) return true;
    if (msg.TavernDB_ACU_Data && hasAnySheetKey(msg.TavernDB_ACU_Data)) return true;
    if (msg.TavernDB_ACU_SummaryData && hasAnySheetKey(msg.TavernDB_ACU_SummaryData)) return true;

    return false;
}

export function cloneIsolatedData_ACU(msg: any): IsolatedDataContainer_ACU {
    const container = parseIsolatedDataField(msg);
    if (!container) return {};
    return cloneScopedConfigData_ACU(container);
}



export const ISOLATED_TAG_METADATA_PATCH_FORBIDDEN_ACU = 'ISOLATED_TAG_METADATA_PATCH_FORBIDDEN_ACU' as const;

export const ISOLATED_TAG_METADATA_PATCH_CONFLICT_ACU = 'ISOLATED_TAG_METADATA_PATCH_CONFLICT_ACU' as const;

export const ISOLATED_TAG_METADATA_PATCH_ALLOWLIST_ACU: readonly string[] = [
    'summaryVectorIndexState',
    'summaryVectorIndexManifest',
] as const;

function collectNonAllowlistedTagFields_ACU(tagData: Record<string, any>): string[] {
    return Object.keys(tagData).filter((key) => !ISOLATED_TAG_METADATA_PATCH_ALLOWLIST_ACU.includes(key as any));
}

function isDeepEqualJson_ACU(left: unknown, right: unknown): boolean {
    try {
        return JSON.stringify(left) === JSON.stringify(right);
    } catch {
        return false;
    }
}

function hasEquivalentTableProjection_ACU(
    currentTagData: Record<string, any> | null,
    candidateTagData: Record<string, any>,
): boolean {
    const currentKeys = new Set(currentTagData ? collectNonAllowlistedTagFields_ACU(currentTagData) : []);
    const candidateKeys = new Set(collectNonAllowlistedTagFields_ACU(candidateTagData));
    if (currentKeys.size !== candidateKeys.size) return false;
    for (const key of currentKeys) {
        if (!candidateKeys.has(key)) return false;
    }
    return true;
}

export function patchIsolatedTagMetadata_ACU(
    msg: any,
    isolationKey: string,
    patch: Partial<Pick<IsolationTagData_ACU, 'summaryVectorIndexState' | 'summaryVectorIndexManifest'>>,
    options?: { expectedIndexId?: string },
): { changed: boolean; tagData: IsolationTagData_ACU | null } {
    if (!msg || isolationKey == null) return { changed: false, tagData: null };
    if (!isObjectRecord_ACU(patch)) {
        const error = new Error(
            `[metadata-patch] patch 必须是对象：${ISOLATED_TAG_METADATA_PATCH_FORBIDDEN_ACU} isolationKey=${String(isolationKey)}`,
        );
        (error as any).code = ISOLATED_TAG_METADATA_PATCH_FORBIDDEN_ACU;
        throw error;
    }

    const patchKeys = Object.keys(patch);
    const forbiddenKeys = patchKeys.filter((key) => !ISOLATED_TAG_METADATA_PATCH_ALLOWLIST_ACU.includes(key as any));
    if (forbiddenKeys.length > 0) {
        const error = new Error(
            `[metadata-patch] 越权修改非批准字段：${ISOLATED_TAG_METADATA_PATCH_FORBIDDEN_ACU} `
            + `isolationKey=${String(isolationKey)} fields=${forbiddenKeys.join(',')}`,
        );
        (error as any).code = ISOLATED_TAG_METADATA_PATCH_FORBIDDEN_ACU;
        throw error;
    }
    const effectivePatchKeys = patchKeys.filter((key) => (patch as Record<string, any>)[key] !== undefined);

    const container = readIsolatedDataContainer_ACU(msg);
    const currentTagData = (container && isObjectRecord_ACU(container[isolationKey])) ? container[isolationKey] : null;

    const expectedIndexId = options?.expectedIndexId;
    if (expectedIndexId != null) {
        const currentManifest = currentTagData?.summaryVectorIndexManifest || currentTagData?.summaryVectorIndexState?.manifest || null;
        const currentIndexId = currentManifest?.indexId ?? currentTagData?.summaryVectorIndexState?.indexId;
        if (String(currentIndexId || '') !== String(expectedIndexId)) {
            const error = new Error(
                `[metadata-patch] 预期 indexId 冲突：${ISOLATED_TAG_METADATA_PATCH_CONFLICT_ACU} `
                + `isolationKey=${String(isolationKey)} expected=${String(expectedIndexId)} actual=${String(currentIndexId || '')}`,
            );
            (error as any).code = ISOLATED_TAG_METADATA_PATCH_CONFLICT_ACU;
            throw error;
        }
    }

    const baseTagData: Record<string, any> = currentTagData ? cloneScopedConfigData_ACU(currentTagData) : {};
    const candidateTagData: Record<string, any> = { ...baseTagData };
    for (const key of effectivePatchKeys) {
        const value = (patch as Record<string, any>)[key];
        if (value === null) {
            delete candidateTagData[key];
        } else {
            candidateTagData[key] = value;
        }
    }

    if (currentTagData) {
        if (!hasEquivalentTableProjection_ACU(currentTagData, candidateTagData)) {
            const error = new Error(
                `[metadata-patch] 表存储投影不得被 metadata patch 修改：${ISOLATED_TAG_METADATA_PATCH_FORBIDDEN_ACU} `
                + `isolationKey=${String(isolationKey)}`,
            );
            (error as any).code = ISOLATED_TAG_METADATA_PATCH_FORBIDDEN_ACU;
            throw error;
        }
    } else {
        const nonAllowlisted = collectNonAllowlistedTagFields_ACU(candidateTagData);
        if (nonAllowlisted.length > 0) {
            const error = new Error(
                `[metadata-patch] 新槽不得携带表字段：${ISOLATED_TAG_METADATA_PATCH_FORBIDDEN_ACU} `
                + `isolationKey=${String(isolationKey)} fields=${nonAllowlisted.join(',')}`,
            );
            (error as any).code = ISOLATED_TAG_METADATA_PATCH_FORBIDDEN_ACU;
            throw error;
        }
    }

    const patchedValuesEqual = effectivePatchKeys.every((key) => isDeepEqualJson_ACU(
        currentTagData ? (currentTagData as Record<string, any>)[key] : undefined,
        (candidateTagData as Record<string, any>)[key],
    ));
    if (currentTagData && patchedValuesEqual) return { changed: false, tagData: currentTagData };

    const currentContainer = readIsolatedDataContainer_ACU(msg);
    const nextContainer = isObjectRecord_ACU(currentContainer)
        ? { ...currentContainer, [isolationKey]: candidateTagData }
        : { [isolationKey]: candidateTagData };
    msg.TavernDB_ACU_IsolatedData = nextContainer;
    return { changed: true, tagData: candidateTagData as IsolationTagData_ACU };
}
