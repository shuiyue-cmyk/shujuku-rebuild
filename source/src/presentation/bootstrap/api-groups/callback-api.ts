
import { currentJsonTableData_ACU } from '../../../service/runtime/state-manager';
import { logDebug_ACU, logError_ACU } from '../../../shared/utils';

export interface ApiGroupContext {
    tableUpdateCallbacks: Function[];
    tableFillStartCallbacks: Function[];
    getApi: () => any;
}

export interface TableUpdateNotifyMeta_ACU {
    persisted: boolean;
}

let isNotifyingTableUpdate_ACU = false;
let hasPendingTableUpdateNotification_ACU = false;
let pendingNotificationHasUnpersisted_ACU = false;

function notifyTableUpdateCallbacksOnce_ACU(ctx: ApiGroupContext, meta: TableUpdateNotifyMeta_ACU): void {
    const callbacksSnapshot = [...ctx.tableUpdateCallbacks];
    const callbackCount = callbacksSnapshot.length;
    logDebug_ACU(`Notifying ${callbackCount} callbacks about table update (persisted=${meta.persisted}).`);

    if (callbackCount === 0) return;

    const dataToSend = currentJsonTableData_ACU ? JSON.parse(JSON.stringify(currentJsonTableData_ACU)) : {};
    callbacksSnapshot.forEach((callback, callbackIndex) => {
        try {
            callback(dataToSend, meta);
        } catch (e) {
            logError_ACU('[回调管理] Error executing a table update callback:', {
                callbackIndex,
                callbackName: callback?.name || 'anonymous',
                callbackCount,
                error: e,
            });
        }
    });
}

function notifyTableUpdateCallbacksSafely_ACU(ctx: ApiGroupContext, meta: TableUpdateNotifyMeta_ACU): void {
    if (isNotifyingTableUpdate_ACU) {
        hasPendingTableUpdateNotification_ACU = true;
        if (!meta.persisted) pendingNotificationHasUnpersisted_ACU = true;
        logDebug_ACU('[回调管理] Table update notification is already running; queued one coalesced follow-up notification.');
        return;
    }

    isNotifyingTableUpdate_ACU = true;
    try {
        hasPendingTableUpdateNotification_ACU = false;
        pendingNotificationHasUnpersisted_ACU = false;
        notifyTableUpdateCallbacksOnce_ACU(ctx, meta);

        if (hasPendingTableUpdateNotification_ACU) {
            hasPendingTableUpdateNotification_ACU = false;
            const followUpMeta: TableUpdateNotifyMeta_ACU = { persisted: !pendingNotificationHasUnpersisted_ACU };
            pendingNotificationHasUnpersisted_ACU = false;
            notifyTableUpdateCallbacksOnce_ACU(ctx, followUpMeta);
        }
    } finally {
        isNotifyingTableUpdate_ACU = false;
    }
}

export function createCallbackApi(ctx: ApiGroupContext): Record<string, Function> {
    return {
        registerTableUpdateCallback: function(callback: Function) {
            if (typeof callback === 'function' && !ctx.tableUpdateCallbacks.includes(callback)) {
                ctx.tableUpdateCallbacks.push(callback);
                logDebug_ACU('A new table update callback has been registered.');
            }
        },
        unregisterTableUpdateCallback: function(callback: Function) {
            const index = ctx.tableUpdateCallbacks.indexOf(callback);
            if (index > -1) {
                ctx.tableUpdateCallbacks.splice(index, 1);
                logDebug_ACU('A table update callback has been unregistered.');
            }
        },
        _notifyTableUpdate: function(meta?: Partial<TableUpdateNotifyMeta_ACU>) {
            notifyTableUpdateCallbacksSafely_ACU(ctx, { persisted: meta?.persisted !== false });
        },
        registerTableFillStartCallback: function(callback: Function) {
            if (typeof callback === 'function' && !ctx.tableFillStartCallbacks.includes(callback)) {
                ctx.tableFillStartCallbacks.push(callback);
                logDebug_ACU('A new table fill start callback has been registered.');
            }
        },
        _notifyTableFillStart: function() {
            const callbackCount = ctx.tableFillStartCallbacks.length;
            logDebug_ACU(`Notifying ${callbackCount} callbacks about table fill start.`);
            ctx.tableFillStartCallbacks.forEach((callback, callbackIndex) => {
                try {
                    callback();
                } catch (e) {
                    logError_ACU('[回调管理] Error executing a table fill start callback:', {
                        callbackIndex,
                        callbackName: callback?.name || 'anonymous',
                        callbackCount,
                        error: e,
                    });
                }
            });
        },
    };
}
