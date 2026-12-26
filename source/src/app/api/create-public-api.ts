/**
 * app/api/create-public-api.ts — Assembles and mounts the complete
 * `AutoCardUpdaterAPI` external contract facade without any global mutable state.
 *
 * Zero global mutable singletons, zero side-effect imports, zero legacy imports.
 * ES2020-compatible for both root `tsconfig.json` and `tsconfig.vnext.json`.
 */

import type {
  AutoCardUpdaterPublicApi,
  PublicApiMethod,
  UdbAppServices,
  UiLauncherHooks,
} from '../contracts';
import { createDataAdminApi } from './data-admin-api';
import type { PublicApiSharedState } from './helpers';
import { createSettingsPresetApi } from './settings-preset-api';
import { createSqlPublicApi, installRuntimeGatedSqlReadApi } from './sql-public-api';
import { createTablePublicApi } from './table-public-api';
import { createWorldbookPlotApi } from './worldbook-plot-api';

/**
 * Audited, complete manifest of every method exposed on `AutoCardUpdaterPublicApi`.
 */
export const ALL_PUBLIC_API_METHOD_NAMES: readonly (keyof AutoCardUpdaterPublicApi)[] = [
  // Callback group (6)
  'registerTableUpdateCallback',
  'unregisterTableUpdateCallback',
  '_notifyTableUpdate',
  'registerTableFillStartCallback',
  'unregisterTableFillStartCallback',
  '_notifyTableFillStart',

  // Core data & history group (5)
  'exportTableAsJson',
  'importTableAsJson',
  'restoreTableAsJson',
  'triggerUpdate',
  'exportTableSnapshotsAtMessages',

  // SQL group (7)
  'executeSqlQuery',
  'querySql',
  'queryTableRows',
  'getLastSqlApiError',
  'executeSqlMutation',
  'executeSqlBatch',
  'executeSql',

  // Table CRUD group (4)
  'updateCell',
  'updateRow',
  'insertRow',
  'deleteRow',

  // Table lock group (12)
  'getTableLockState',
  'setTableLockState',
  'clearTableLocks',
  'lockTableRowById',
  'lockTableRow',
  'lockTableCol',
  'lockTableCell',
  'toggleTableRowLock',
  'toggleTableColLock',
  'toggleTableCellLock',
  'getSpecialIndexLockEnabled',
  'setSpecialIndexLockEnabled',

  // Settings, UI launcher, API presets & Agent prompt config group (29)
  'openVisualizer',
  'openSettings',
  'manualUpdate',
  'getUpdateConfigParams',
  'setUpdateConfigParams',
  'getManualSelectedTables',
  'setManualSelectedTables',
  'clearManualSelectedTables',
  'getApiPresets',
  'getTableApiPreset',
  'setTableApiPreset',
  'getPlotApiPreset',
  'setPlotApiPreset',
  'saveApiPreset',
  'loadApiPreset',
  'deleteApiPreset',
  'getAgentPromptConfig',
  'getAgentPromptTemplates',
  'setAgentPromptTemplates',
  'resetAgentPromptTemplates',
  'getAgentContextSettings',
  'setAgentContextSettings',
  'resetAgentContextSettings',
  'getAgentDecisionPromptSegments',
  'setAgentDecisionPromptSegments',
  'resetAgentDecisionPromptSegments',
  'getAgentSkillifyPromptSegments',
  'setAgentSkillifyPromptSegments',
  'resetAgentSkillifyPromptSegments',

  // Template preset group (5)
  'getTemplatePresetNames',
  'switchTemplatePreset',
  'injectTemplatePresetToCurrentChat',
  'importTemplateFromData',
  'getTableTemplate',

  // Plot preset group (10)
  'getPlotPresets',
  'getCurrentPlotPreset',
  'switchPlotPreset',
  'injectPlotPresetToCurrentChat',
  'getPlotPresetDetails',
  'getPlotPresetNames',
  'importPlotPresetFromData',
  'importPlotPresetsFromData',
  'exportAllPlotPresets',
  'initGameSession',

  // Worldbook, Agent/Skill & AI group (19)
  'getAgentWorldbookControl',
  'setAgentWorldbookMode',
  'clearAgentWorldbookSkillMetas',
  'runAgentWorldbookSkillify',
  'saveAgentWorldbookSkillMeta',
  'deleteAgentWorldbookSkillMeta',
  'skillifyWorldbookEntries',
  'saveWorldbookEntrySkillMeta',
  'deleteWorldbookEntrySkillMeta',
  'syncWorldbookEntries',
  'refreshDataAndWorldbook',
  'reoptimizeMessage',
  'cancelContentOptimization',
  'deleteInjectedEntries',
  'setOutlineEntryEnabled',
  'getWorldbookEntrySkillMeta',
  'listWorldbookSkillMetas',
  'callAI',
  'getStoryContext',

  // Data admin & performance diagnostics group (18)
  'importTemplate',
  'exportTemplate',
  'resetTemplate',
  'resetAllDefaults',
  'exportJsonData',
  'importCombinedSettings',
  'exportCombinedSettings',
  'overrideWithTemplate',
  'migrateLegacyVectorIndex',
  'scanSeedPollution',
  'prepareSeedMigration',
  'commitSeedMigration',
  'rollbackSeedMigration',
  'prepareV2Recovery',
  'commitV2Recovery',
  'getRecentPerformanceSpans',
  'getPerformanceRun',
  'clearPerformanceSpans',
] as const;

export interface CreatedPublicApi {
  readonly api: AutoCardUpdaterPublicApi;
  dispose(): void;
}

export interface CreatePublicApiOptions {
  readonly onDuplicateKey?: (key: string, groupName: string) => void;
}

/**
 * Constructs a fresh, instance-scoped `AutoCardUpdaterPublicApi` facade wired to
 * `services`. Returns `{ api, dispose }` where `dispose()` unsubscribes all
 * domain event listeners cleanly.
 */
export function createAutoCardUpdaterApi(
  services: UdbAppServices,
  uiLauncher?: UiLauncherHooks,
  options?: CreatePublicApiOptions,
): CreatedPublicApi {
  // Shared instance state: the settings facade writes the manual-selection
  // overlay here synchronously; the table facade's `triggerUpdate` reads it
  // so a just-set selection applies even before the settings queue flushes.
  const sharedState: PublicApiSharedState = { manualSelection: null };
  const tableBundle = createTablePublicApi(services, sharedState);
  const sqlApi = createSqlPublicApi(
    services,
    persisted => tableBundle.notifyTableUpdate(persisted),
    { suppressNotifyRun: fn => tableBundle.runWithSuppressedTableUpdateNotify(fn) },
  );
  const settingsPresetApi = createSettingsPresetApi(
    services,
    () => uiLauncher,
    async () => {
      const fn = tableBundle.methods['triggerUpdate'];
      if (typeof fn !== 'function') return false;
      return (await fn()) === true;
    },
    sharedState,
  );
  const worldbookPlotApi = createWorldbookPlotApi(services);
  const dataAdminApi = createDataAdminApi(services, persisted => tableBundle.notifyTableUpdate(persisted));

  const groups: ReadonlyArray<{ readonly name: string; readonly methods: Record<string, PublicApiMethod> }> = [
    { name: 'table', methods: tableBundle.methods },
    { name: 'settings-preset', methods: settingsPresetApi },
    { name: 'worldbook-plot', methods: worldbookPlotApi },
    { name: 'data-admin', methods: dataAdminApi },
    { name: 'sql', methods: sqlApi },
  ];

  const target: Record<string, unknown> = {};
  for (const group of groups) {
    for (const key of Object.keys(group.methods)) {
      if (Object.prototype.hasOwnProperty.call(target, key)) {
        if (options?.onDuplicateKey) {
          options.onDuplicateKey(key, group.name);
        } else {
          // Non-invasive warning for accidental duplicate registration
          console.warn(
            `[AutoCardUpdaterAPI] Duplicate method "${key}" overridden by group "${group.name}".`,
          );
        }
      }
      target[key] = group.methods[key];
    }
  }

  // Install runtime-gated SQL read getters AFTER merging so the 3 sync read
  // methods dynamically return `undefined` whenever SQLite runtime is unready.
  installRuntimeGatedSqlReadApi(target, sqlApi, () => services.table.isSqlReadReady());

  const unsubscribeTableEvents = tableBundle.subscribeToTableEvents();
  let disposed = false;

  return {
    api: target as unknown as AutoCardUpdaterPublicApi,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      unsubscribeTableEvents();
    },
  };
}

/**
 * Mounts `api` onto `targetWindow[globalName]` (default `'AutoCardUpdaterAPI'`)
 * and returns an unmount function that cleanly restores the previous property
 * descriptor (or deletes the property if it did not exist prior to mounting).
 */
export function mountAutoCardUpdaterApi(
  targetWindow: Record<string, unknown>,
  api: AutoCardUpdaterPublicApi,
  globalName = 'AutoCardUpdaterAPI',
): () => void {
  const key = globalName.trim() || 'AutoCardUpdaterAPI';
  const hadOwn = Object.prototype.hasOwnProperty.call(targetWindow, key);
  const previousDescriptor = hadOwn ? Object.getOwnPropertyDescriptor(targetWindow, key) : undefined;

  targetWindow[key] = api;

  let unmounted = false;
  return () => {
    if (unmounted) return;
    unmounted = true;
    if (targetWindow[key] !== api) {
      // Another instance replaced it; avoid clobbering the newer mount.
      return;
    }
    if (hadOwn && previousDescriptor) {
      Object.defineProperty(targetWindow, key, previousDescriptor);
    } else {
      delete targetWindow[key];
    }
  };
}
