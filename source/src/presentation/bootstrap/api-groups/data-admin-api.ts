
import { logError_ACU } from '../../../shared/utils';
import { exportCurrentJsonData_ACU, exportTableTemplate_ACU, importTableTemplate_ACU, migrateLegacySummaryVectorIndex_ACU, overrideLatestLayerWithTemplate_ACU, resetAllToDefaults_ACU, resetTableTemplate_ACU } from '../../triggers/data-admin-ui';
import { importCombinedSettings_ACU } from '../../triggers/data-admin-ui';
import { exportCombinedSettings_ACU, handleManualMergeSummary_ACU } from '../../triggers/update-trigger';
import { commitPreparedV2Recovery_ACU, prepareV2Recovery_ACU } from '../../../service/table/table-v2-recovery-service';
import { scanSeedPollution_ACU } from '../../../service/template/template-seed-pollution-diagnostics';
import { commitSeedMigration_ACU, prepareSeedMigration_ACU, rollbackSeedMigration_ACU } from '../../../service/template/template-seed-pollution-migration';
import type { ApiGroupContext } from './callback-api';

function dataAdminApiError_ACU(error: unknown, fallback: string): { success: false; error: string } {
    return { success: false, error: error instanceof Error ? error.message : fallback };
}

function recordDataAdminFailure_ACU(method: string, error: unknown): false {
    try {
        (globalThis as any).__ACU_LAST_DATA_ADMIN_ERROR__ = { method, error, at: Date.now() };
    } catch {}
    return false;
}

async function dataAdminBoolContract_ACU(result: unknown): Promise<boolean> {
    const r = await result;
    return r !== false;
}

export function createDataAdminApi(_ctx: ApiGroupContext): Record<string, Function> {
    return {
        importTemplate: async function(options: any = {}) { try { return await dataAdminBoolContract_ACU(importTableTemplate_ACU(options)); } catch (e) { logError_ACU('importTemplate failed:', e); return recordDataAdminFailure_ACU('importTemplate', e); } },
        exportTemplate: async function(options: any = {}) { try { return await dataAdminBoolContract_ACU(exportTableTemplate_ACU(options)); } catch (e) { logError_ACU('exportTemplate failed:', e); return recordDataAdminFailure_ACU('exportTemplate', e); } },
        resetTemplate: async function(options: any = {}) { try { return await dataAdminBoolContract_ACU(resetTableTemplate_ACU(options)); } catch (e) { logError_ACU('resetTemplate failed:', e); return recordDataAdminFailure_ACU('resetTemplate', e); } },
        resetAllDefaults: async function() { try { return await dataAdminBoolContract_ACU(resetAllToDefaults_ACU()); } catch (e) { logError_ACU('resetAllDefaults failed:', e); return recordDataAdminFailure_ACU('resetAllDefaults', e); } },
        exportJsonData: async function() { try { return await dataAdminBoolContract_ACU(exportCurrentJsonData_ACU()); } catch (e) { logError_ACU('exportJsonData failed:', e); return recordDataAdminFailure_ACU('exportJsonData', e); } },
        importCombinedSettings: async function() { try { return await dataAdminBoolContract_ACU(importCombinedSettings_ACU()); } catch (e) { logError_ACU('importCombinedSettings failed:', e); return recordDataAdminFailure_ACU('importCombinedSettings', e); } },
        exportCombinedSettings: async function() { try { return await dataAdminBoolContract_ACU(exportCombinedSettings_ACU()); } catch (e) { logError_ACU('exportCombinedSettings failed:', e); return recordDataAdminFailure_ACU('exportCombinedSettings', e); } },
        overrideWithTemplate: async function() { try { return await dataAdminBoolContract_ACU(overrideLatestLayerWithTemplate_ACU()); } catch (e) { logError_ACU('overrideWithTemplate failed:', e); return recordDataAdminFailure_ACU('overrideWithTemplate', e); } },
        migrateLegacyVectorIndex: async function() { try { return await migrateLegacySummaryVectorIndex_ACU(); } catch (e) { logError_ACU('migrateLegacyVectorIndex failed:', e); return recordDataAdminFailure_ACU('migrateLegacyVectorIndex', e); } },

        scanSeedPollution: async function() { try { return scanSeedPollution_ACU(); } catch (e) { logError_ACU('scanSeedPollution failed:', e); return dataAdminApiError_ACU(e, 'seed 污染只读诊断失败。'); } },

        prepareSeedMigration: async function(options: any = {}) { try { if (options === null || typeof options !== 'object' || Array.isArray(options)) return { success: false, error: 'seed 迁移准备选项必须是对象。' }; return prepareSeedMigration_ACU({ isolationKey: typeof options.isolationKey === 'string' ? options.isolationKey : undefined }); } catch (e) { logError_ACU('prepareSeedMigration failed:', e); return dataAdminApiError_ACU(e, 'seed 迁移准备失败。'); } },
        commitSeedMigration: async function(planId: any, options: any = {}) { try { if (typeof planId !== 'string' || !planId.trim()) return { success: false, error: 'planId 必须是非空字符串。' }; if (options === null || typeof options !== 'object' || Array.isArray(options)) return { success: false, error: 'seed 迁移确认选项必须是对象。' }; return await commitSeedMigration_ACU(planId.trim(), { confirm: options.confirm === true }); } catch (e) { logError_ACU('commitSeedMigration failed:', e); return dataAdminApiError_ACU(e, 'seed 迁移提交失败。'); } },
        rollbackSeedMigration: async function(planId: any) { try { if (typeof planId !== 'string' || !planId.trim()) return { success: false, error: 'planId 必须是非空字符串。' }; return await rollbackSeedMigration_ACU(planId.trim()); } catch (e) { logError_ACU('rollbackSeedMigration failed:', e); return dataAdminApiError_ACU(e, 'seed 迁移回滚失败。'); } },

        prepareV2Recovery: async function() { try { return prepareV2Recovery_ACU(); } catch (e) { logError_ACU('prepareV2Recovery failed:', e); return dataAdminApiError_ACU(e, 'V2 恢复诊断失败。'); } },
        commitV2Recovery: async function(planId: any, options: any = {}) { try { if (typeof planId !== 'string' || !planId.trim()) return { success: false, error: 'planId 必须是非空字符串。' }; if (options === null || typeof options !== 'object' || Array.isArray(options)) return { success: false, error: 'V2 恢复确认选项必须是对象。' }; return await commitPreparedV2Recovery_ACU(planId.trim(), { confirmOrphanDataReplace: options.confirmOrphanDataReplace === true }); } catch (e) { logError_ACU('commitV2Recovery failed:', e); return dataAdminApiError_ACU(e, 'V2 恢复提交失败。'); } },

        mergeSummaryNow: async function() { try { return await dataAdminBoolContract_ACU(handleManualMergeSummary_ACU()); } catch (e) { logError_ACU('mergeSummaryNow failed:', e); return recordDataAdminFailure_ACU('mergeSummaryNow', e); } },
    };
}
