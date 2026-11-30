
export const DEBUG_MODE_ACU = false;

export const UNIQUE_SCRIPT_ID = 'shujuku_v120';

export const SCRIPT_ID_PREFIX_ACU = UNIQUE_SCRIPT_ID;
export const ACU_HOST_SURFACE_CLASS_ACU = 'acu-host-surface';

export const POPUP_ID_ACU = `${SCRIPT_ID_PREFIX_ACU}-popup`;

export const MENU_ITEM_ID_ACU = `${SCRIPT_ID_PREFIX_ACU}-menu-item`;

export const IMPORTED_ENTRY_PREFIX_ACU = 'TavernDB-ACU-ImportedTxt-';
export function getImportStablePrefix_ACU() { return '外部导入-'; }
export function getImportBatchPrefix_ACU() { return getImportStablePrefix_ACU(); }

export const ACU_TOAST_CATEGORY_ACU = {
    ERROR: 'error',
    TABLE_OK: 'table_ok',
    PLAN_OK: 'plan_ok',
    PLANNING: 'planning',
    MANUAL_TABLE: 'manual_table',
    MERGE_TABLE: 'merge_table',
    IMPORT: 'import',
};

export const TABLE_ORDER_FIELD_ACU = 'orderNo';
