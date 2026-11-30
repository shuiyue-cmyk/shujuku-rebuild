
import { topLevelWindow_ACU } from '../../shared/env';
import { logWarn_ACU } from '../../shared/utils';
import { createCallbackApi, type ApiGroupContext } from './api-groups/callback-api';
import { createCoreDataApi } from './api-groups/core-data-api';
import { createTableHistoryApi } from './api-groups/table-history-api';
import { createTableCrudApi } from './api-groups/table-crud-api';
import { createTableLockApi } from './api-groups/table-lock-api';
import { createTemplatePresetApi } from './api-groups/template-preset-api';
import { createPlotPresetApi } from './api-groups/plot-preset-api';
import { createDataAdminApi } from './api-groups/data-admin-api';
import { createSettingsConfigApi } from './api-groups/settings-config-api';
import { createWorldbookAiApi } from './api-groups/worldbook-ai-api';
import { createAgentWorldbookApi } from './api-groups/agent-worldbook-api';
import { createSqlApi, installRuntimeGatedSqlReadApi_ACU } from './api-groups/sql-api';
import { createPerformanceDiagnosticsApi } from './api-groups/performance-diagnostics-api';

const tableUpdateCallbacks: Function[] = [];
const tableFillStartCallbacks: Function[] = [];

let apiRef: any = null;
const ctx: ApiGroupContext = {
    tableUpdateCallbacks,
    tableFillStartCallbacks,
    getApi: () => apiRef,
};

const sqlApi = createSqlApi(ctx);

const apiGroupEntries: Array<{ name: string; methods: Record<string, Function> }> = [
    { name: 'callback', methods: createCallbackApi(ctx) },
    { name: 'core-data', methods: createCoreDataApi(ctx) },
    { name: 'table-history', methods: createTableHistoryApi() },
    { name: 'table-crud', methods: createTableCrudApi(ctx) },
    { name: 'table-lock', methods: createTableLockApi(ctx) },
    { name: 'template-preset', methods: createTemplatePresetApi(ctx) },
    { name: 'plot-preset', methods: createPlotPresetApi(ctx) },
    { name: 'data-admin', methods: createDataAdminApi(ctx) },
    { name: 'settings-config', methods: createSettingsConfigApi(ctx) },
    { name: 'worldbook-ai', methods: createWorldbookAiApi(ctx) },
    { name: 'agent-worldbook', methods: createAgentWorldbookApi(ctx) },
    { name: 'performance-diagnostics', methods: createPerformanceDiagnosticsApi() },
    { name: 'sql', methods: sqlApi },
];

const api: Record<string, Function> = {};
for (const { name, methods } of apiGroupEntries) {
    for (const key of Object.keys(methods)) {
        if (Object.prototype.hasOwnProperty.call(api, key)) {
            logWarn_ACU(`[API注册] 方法 "${key}" 在多个分组中重复定义，后注册的 "${name}" 分组实现将覆盖先前实现。`);
        }
        api[key] = methods[key];
    }
}

installRuntimeGatedSqlReadApi_ACU(api, sqlApi);

apiRef = api;

(topLevelWindow_ACU as any).AutoCardUpdaterAPI = api;
