import { afterEach, describe, expect, it } from 'vitest';
import {
  AGENT_FINAL_GENERATION_GREENLIGHT_COMMENT,
  AGENT_TAKEOVER_META_END,
  AGENT_TAKEOVER_META_START,
  AGENT_WORLDBOOK_CONFIG_COMMENT,
  AGENT_WORLDBOOK_GREENLIGHT_PREFIX,
  AGENT_WORLDBOOK_SNAPSHOT_COMMENT,
  ALL_SETTINGS_KEY,
  ALLOW_LEGACY_LOCAL_STORAGE_MIGRATION,
  API_CALL_LOG_FALLBACK_MAX_JSON_CHARS,
  API_CALL_LOG_FALLBACK_STORAGE_KEY,
  API_CALL_LOG_IDB_KEY,
  API_CALL_LOG_IDB_NAME,
  API_CALL_LOG_IDB_VERSION,
  API_CALL_LOG_MAX_ENTRIES,
  API_CALL_LOG_MAX_FIELD_CHARS,
  API_CALL_LOG_MAX_TOTAL_CHARS,
  API_CALL_LOG_PERSIST_LIMIT_OPTIONS,
  API_CALL_LOG_PERSIST_LIMIT_STORAGE_KEY,
  APP_ROOT_ID,
  AUTO_OPTIMIZATION_PROCESSED_LIMIT,
  AUTO_TABLE_FILL_PROCESSED_LIMIT,
  AUTO_TABLE_FILL_PROCESSED_STORAGE_KEY,
  AUTO_TABLE_FILL_PROCESSED_WINDOW_KEY,
  AUTO_UPDATE_FLOOR_INCREASE_DELAY_MS,
  BRAND_BADGE,
  BRAND_NAME,
  BUILD_BADGE_ID,
  BUILD_STAMP_GLOBAL,
  BUILD_VERSION_GLOBAL,
  CHAT_ARCHIVE_OPTION_PREFIX,
  CHAT_IDENTITY_FALLBACK,
  CHAT_METADATA_OWNER_FIELD_SUFFIX,
  CHAT_SCOPED_CONFIG_KEY,
  CHAT_SCOPED_CONFIG_VERSION,
  CHAT_SHEET_GUIDE_KEY,
  CHAT_SHEET_GUIDE_SEED_ROWS_FIELD,
  CHAT_SHEET_GUIDE_VERSION,
  CHRONICLE_TABLE_NAME,
  CONFIG_BACKUP_SUFFIX,
  CONFIG_IDB_NAME,
  CONFIG_IDB_VERSION,
  CONTENT_OPTIMIZATION_PROCESSED_STORAGE_KEY,
  CONTENT_OPTIMIZATION_PROCESSED_WINDOW_KEY,
  CUSTOM_TEMPLATE_KEY,
  DEBUG_LAST_API_BODY_AT_GLOBAL,
  DEBUG_LAST_API_BODY_GLOBAL,
  DEBUG_LAST_WORLDBOOK_GLOBAL,
  DEBUG_MODE,
  DECISION_RECALL_CODES_PLACEHOLDER,
  DECISION_RECALL_DEFAULT_BATCH_SIZE,
  DECISION_RECALL_DEFAULT_CONCURRENCY,
  DECISION_RECALL_DEFAULT_CONTEXT_AI_FLOORS,
  DECISION_RECALL_DEFAULT_COUNT,
  DECISION_RECALL_DEFAULT_JUDGE_RUNS,
  DECISION_RECALL_DEFAULT_MAX_RETRIES,
  DECISION_RECALL_FIXED_RECENT_COUNT,
  DECISION_RECALL_INPUT_PLACEHOLDER,
  DECISION_RECALL_MAX_BATCH_SIZE,
  DECISION_RECALL_MAX_CONCURRENCY,
  DECISION_RECALL_MAX_CONTEXT_AI_FLOORS,
  DECISION_RECALL_MAX_COUNT,
  DECISION_RECALL_MAX_JUDGE_RUNS,
  DECISION_RECALL_MAX_RETRIES_LIMIT,
  DECISION_RECALL_MAX_TOTAL,
  DECISION_RECALL_TIMEOUT_MS,
  DECISION_RECALL_TOTAL_TIMEOUT_MS,
  DEFAULT_API_CALL_LOG_PERSIST_LIMIT,
  DEFAULT_AUTO_UPDATE_FREQUENCY,
  DEFAULT_AUTO_UPDATE_THRESHOLD,
  DEFAULT_AUTO_UPDATE_TOKEN_THRESHOLD,
  DEFAULT_DECISION_GATE_THRESHOLD,
  DEFAULT_ISOLATION_SLOT,
  DEFAULT_TABLE_FILL_MIN_RESPONSE_LENGTH,
  DDL_COLUMN_MEMO_LIMIT,
  EXTENSION_VERSION_GLOBAL,
  EXTERNAL_TABLE_EXPORT_MARKER,
  EXTERNAL_TABLE_EXPORT_MARKER_VERSION,
  FIRST_MESSAGE_SCOPE_FIELDS,
  FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY,
  FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME,
  FLIGHT_MODE_MAX_VISIBLE_CHRONICLE_ROWS,
  FOREGROUND_GENERATION_CONTEXT_TTL_MS,
  FORBID_BROWSER_LOCAL_STORAGE_FOR_CONFIG,
  GENERATED_WORLDBOOK_COMMENT_PREFIXES,
  GENERATE_INTERCEPTOR_NAME,
  GENERATION_CONTEXT_TTL_MS,
  GLOBAL_API_NAME,
  GLOBAL_ERROR_CAPTURE_FLAG,
  GLOBAL_META_KEY,
  GLOBAL_V2_API_NAME,
  HOST_READY_POLL_INTERVAL_MS,
  HOST_READY_TIMEOUT_MS,
  HOST_REQUEST_TIMEOUT_MS,
  HOST_SETTINGS_SNAPSHOT_TTL_MS,
  HOST_SURFACE_CLASS,
  IDB_OPEN_TIMEOUT_MS,
  IDB_STORE_NAME,
  IMPORT_BATCH_PREFIX,
  IMPORT_TEMP_IDB_NAME,
  IMPORT_TEMP_IDB_VERSION,
  IMPORTED_ENTRY_PREFIX,
  INSTANCE_FLAG,
  ISOLATED_DATA_KEY,
  LAST_DATA_ADMIN_ERROR_GLOBAL,
  LEGACY_DATA_KEY,
  LEGACY_FLAT_DATA_KEYS,
  LEGACY_IDENTITY_KEY,
  LEGACY_INDEPENDENT_DATA_KEY,
  LEGACY_LOCAL_MESSAGE_ANCHOR_KEY,
  LEGACY_MODIFIED_KEYS_KEY,
  LEGACY_SUMMARY_DATA_KEY,
  LEGACY_TABLE_HEADER_GUIDE_KEY,
  LEGACY_UPDATE_GROUP_KEYS_KEY,
  LOCAL_TEMPLATE_BASE_STATE_SEEDED_KEY,
  LOG_BUFFER_CAPACITY,
  LOG_CLEAR_HISTORY_LIMIT,
  LOG_PREFIX,
  MATE_KEY,
  MAX_CHAT_TEMPLATE_ARCHIVES_PER_TAG,
  MAX_ISOLATION_HISTORY,
  MAX_PHYSICAL_TABLE_NAME_LENGTH,
  MAX_SHEET_SLUG_LENGTH,
  MENU_BUTTON_TAURI_WAIT_MS,
  MENU_CONTAINER_ID,
  MENU_ITEM_ID,
  MESSAGE_TABLE_FIELDS,
  NEW_MESSAGE_DEBOUNCE_MS,
  OPTIMIZATION_BASE_STORAGE_KEY,
  OPTIMIZATION_BASE_WINDOW_KEY,
  OUTLINE_TABLE_NAME,
  PANEL_RUNTIME_PROFILE_KEY,
  PLOT_SETTINGS_KEY,
  PROFILE_KEY_PREFIX,
  RECALL_TAG,
  REQUIRED_TAURITAVERN_VERSION,
  RESERVED_ISOLATION_CODE_MESSAGE,
  ROW_ID_COLUMN,
  RUNTIME_EFFECTIVE_SCHEMA_PROPERTY,
  RUNTIME_PERFORMANCE_MAX_SPANS,
  SCRIPT_ID,
  SCRIPT_ID_PREFIX,
  SFC_STYLE_ATTR,
  SHEET_KEY_PREFIX,
  SKILL_META_END,
  SKILL_META_START,
  SQLITE_ENGINE_GLOBAL,
  SQLITE_WASM_BASE64_GLOBAL,
  SQL_BATCH_SAVEPOINT,
  SQL_ROW_ID_DDL,
  SQL_SHEET_META_TABLE,
  SQL_SQLITE_TABLE_PREFIX,
  SQL_SYSTEM_TABLE_PREFIX,
  SUMMARY_TABLE_NAME,
  SUMMARY_TABLE_NAME_PRIORITY,
  TABLE_ORDER_FIELD,
  TAURI_VERSION_GLOBAL,
  TAURITAVERN_GLOBAL,
  TAURITAVERN_MAIN_READY_GLOBAL,
  TAVERN_SETTINGS_NAMESPACE,
  TAVERN_SETTINGS_ROOT_KEY,
  TEMPLATE_PRESETS_KEY,
  TIME_RECALL_ALL_AM_TAG,
  TIME_RECALL_MATCH_TAG,
  TIME_RECALL_SELF_CHECK_TAG,
  TIME_RECALL_TAG_NAMES,
  TOAST_CATEGORIES,
  UI_STATE_APPEARANCE_SECTION,
  UI_STATE_DEV_OPTIONS_SECTION,
  UI_STATE_MODE_SECTION,
  UI_STATE_ROUTER_SECTION,
  UI_STATE_STORAGE_KEY,
  UI_STATE_THEME_SECTION,
  UI_STATE_WARN_LOG_ENABLED_KEY,
  USER_INPUT_SHELL_TAG,
  USER_SEND_INTENT_TTL_MS,
  VECTOR_CONTENT_PACK_PATH_V2_PREFIX,
  VECTOR_DELETE_CLEANUP_DELAY_MS,
  VECTOR_FETCH_TIMEOUT_MS,
  VECTOR_HOT_CACHE_IDB_NAME,
  VECTOR_HOT_CACHE_IDB_VERSION,
  VECTOR_HOT_CACHE_MAX_BYTES,
  VECTOR_MIRROR_MANIFEST_PATH_V2_PREFIX,
  VECTOR_OBJECT_PATH_MAX_LENGTH,
  VECTOR_ORPHAN_SWEEP_DELAY_MS,
  VECTOR_ORPHAN_SWEEP_INTERVAL_MS,
  VECTOR_ORPHAN_SWEEP_LAST_RUN_KEY,
  VECTOR_REGISTRY_PATH,
  VECTOR_RETENTION_GC_INTERVAL_MS,
  VECTOR_SAFE_GC_GRACE_PERIOD_MS,
  VECTOR_SCOPE_FINGERPRINT_LENGTH,
  VECTOR_SNAPSHOT_PATH_V2_PREFIX,
  VECTOR_TEMP_CACHE_IDB_NAME,
  VECTOR_TEMP_CACHE_IDB_VERSION,
  VECTOR_TEMP_CACHE_MAX_BYTES,
  WORLDBOOK_COMMENT_PREFIX,
  WORLDBOOK_CONTEXT_TAG,
  WORLDBOOK_CUSTOM_EXPORT_PREFIX,
  WORLDBOOK_GREENLIGHT_RECOVERY_KEY,
  WORLDBOOK_IMPORTANT_PERSON_PREFIX,
  WORLDBOOK_IMPORTANT_PERSONS_INDEX_COMMENT,
  WORLDBOOK_MEMORY_END_COMMENT,
  WORLDBOOK_MEMORY_START_COMMENT,
  WORLDBOOK_OUTLINE_TABLE_COMMENT,
  WORLDBOOK_PERSONS_HEADER_COMMENT,
  WORLDBOOK_READABLE_TABLE_COMMENT,
  WORLDBOOK_SMALL_SUMMARY_PREFIX,
  WORLDBOOK_SUMMARY_ENTRY_PREFIX,
  WORLDBOOK_SUMMARY_INDEX_COMMENT,
  WORLDBOOK_WRAPPER_END_COMMENT,
  WORLDBOOK_WRAPPER_START_COMMENT,
  formatTagBlock,
  getChatMetadataOwnerField,
  getConfigBackupKey,
  getIsolationCommentPrefix,
  getIsolationSlot,
  getProfileSettingsBackupKey,
  getProfileSettingsKey,
  getProfileTemplateBackupKey,
  getProfileTemplateKey,
  isReservedIsolationCode,
  normalizeIsolationCode,
  readBuildStamp,
  readBuildVersion,
  readSqliteEngine,
} from '../../src/core/constants';

type BuildGlobalKey = '__ACU_BUILD_VERSION__' | '__ACU_BUILD_STAMP__' | '__ACU_SQLITE_ENGINE__';

const savedGlobals = new Map<BuildGlobalKey, PropertyDescriptor | undefined>();

function saveGlobal(key: BuildGlobalKey): void {
  if (!savedGlobals.has(key)) savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
}

function setGlobal(key: BuildGlobalKey, value: unknown): void {
  saveGlobal(key);
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}

function deleteGlobal(key: BuildGlobalKey): void {
  saveGlobal(key);
  Reflect.deleteProperty(globalThis, key);
}

afterEach(() => {
  for (const [key, descriptor] of savedGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  savedGlobals.clear();
});

describe('brand and logging', () => {
  it('exposes the canonical brand strings', () => {
    expect(BRAND_NAME).toBe('UnbirthDB');
    expect(BRAND_BADGE).toBe('UB');
    expect(LOG_PREFIX).toBe('[UB·数据库]');
    expect(DEBUG_MODE).toBe(false);
  });
});

describe('build info globals and readers', () => {
  it('uses the exact global property names', () => {
    expect(BUILD_VERSION_GLOBAL).toBe('__ACU_BUILD_VERSION__');
    expect(BUILD_STAMP_GLOBAL).toBe('__ACU_BUILD_STAMP__');
    expect(SQLITE_ENGINE_GLOBAL).toBe('__ACU_SQLITE_ENGINE__');
    expect(SQLITE_WASM_BASE64_GLOBAL).toBe('__ACU_SQLITE_WASM_BASE64__');
    expect(TAURI_VERSION_GLOBAL).toBe('__ACU_TAURI_VERSION__');
    expect(EXTENSION_VERSION_GLOBAL).toBe('__ACU_EXTENSION_VERSION__');
  });

  it('reads the build version with the legacy unknown fallback', () => {
    deleteGlobal('__ACU_BUILD_VERSION__');
    expect(readBuildVersion()).toBe('unknown');

    setGlobal('__ACU_BUILD_VERSION__', 'Unbirth A.D. 6386');
    expect(readBuildVersion()).toBe('Unbirth A.D. 6386');

    setGlobal('__ACU_BUILD_VERSION__', '');
    expect(readBuildVersion()).toBe('unknown');

    setGlobal('__ACU_BUILD_VERSION__', 42);
    expect(readBuildVersion()).toBe('unknown');
  });

  it('reads the build stamp with the legacy dev fallback', () => {
    deleteGlobal('__ACU_BUILD_STAMP__');
    expect(readBuildStamp()).toBe('dev');

    setGlobal('__ACU_BUILD_STAMP__', '2026-12-22-23');
    expect(readBuildStamp()).toBe('2026-12-22-23');

    setGlobal('__ACU_BUILD_STAMP__', '');
    expect(readBuildStamp()).toBe('dev');

    setGlobal('__ACU_BUILD_STAMP__', null);
    expect(readBuildStamp()).toBe('dev');
  });

  it('reads and normalizes the SQLite engine selector', () => {
    deleteGlobal('__ACU_SQLITE_ENGINE__');
    expect(readSqliteEngine()).toBe('');

    setGlobal('__ACU_SQLITE_ENGINE__', 'wasm');
    expect(readSqliteEngine()).toBe('wasm');

    setGlobal('__ACU_SQLITE_ENGINE__', '  ASM  ');
    expect(readSqliteEngine()).toBe('asm');

    setGlobal('__ACU_SQLITE_ENGINE__', 1);
    expect(readSqliteEngine()).toBe('');
  });

  it('never throws when a global getter throws', () => {
    saveGlobal('__ACU_BUILD_VERSION__');
    saveGlobal('__ACU_BUILD_STAMP__');
    saveGlobal('__ACU_SQLITE_ENGINE__');
    for (const key of ['__ACU_BUILD_VERSION__', '__ACU_BUILD_STAMP__', '__ACU_SQLITE_ENGINE__'] as const) {
      Object.defineProperty(globalThis, key, {
        configurable: true,
        get() { throw new Error('blocked'); },
      });
    }
    expect(readBuildVersion()).toBe('unknown');
    expect(readBuildStamp()).toBe('dev');
    expect(readSqliteEngine()).toBe('');
  });
});

describe('configuration and profile storage keys', () => {
  it('keeps the exact script id, host namespace and config keys', () => {
    expect(SCRIPT_ID).toBe('shujuku_v120');
    expect(SCRIPT_ID_PREFIX).toBe('shujuku_v120');
    expect(TAVERN_SETTINGS_ROOT_KEY).toBe('__userscripts');
    expect(TAVERN_SETTINGS_NAMESPACE).toBe('shujuku_v120__userscript_settings_v1');
    expect(CUSTOM_TEMPLATE_KEY).toBe('shujuku_v120_customTemplate');
    expect(ALL_SETTINGS_KEY).toBe('shujuku_v120_allSettings_v2');
    expect(GLOBAL_META_KEY).toBe('shujuku_v120_globalMeta_v1');
    expect(PROFILE_KEY_PREFIX).toBe('shujuku_v120_profile_v1');
    expect(TEMPLATE_PRESETS_KEY).toBe('shujuku_v120_templatePresets_v1');
    expect(PLOT_SETTINGS_KEY).toBe('shujuku_v120_plotSettings');
    expect(CONFIG_BACKUP_SUFFIX).toBe('.bak');
    expect(FORBID_BROWSER_LOCAL_STORAGE_FOR_CONFIG).toBe(true);
    expect(ALLOW_LEGACY_LOCAL_STORAGE_MIGRATION).toBe(false);
  });

  it('normalizes isolation codes without coercing non-strings', () => {
    expect(DEFAULT_ISOLATION_SLOT).toBe('__default__');
    expect(MAX_ISOLATION_HISTORY).toBe(20);
    expect(RESERVED_ISOLATION_CODE_MESSAGE).toBe('「default」与「__default__」是默认数据的保留名，不能用作隔离标识，请换一个名字。');
    expect(normalizeIsolationCode('  主角  ')).toBe('主角');
    expect(normalizeIsolationCode('   ')).toBe('');
    expect(normalizeIsolationCode(undefined)).toBe('');
    expect(normalizeIsolationCode(null)).toBe('');
    expect(normalizeIsolationCode(42)).toBe('');
  });

  it('builds profile keys with the legacy slot encoding', () => {
    expect(getIsolationSlot('')).toBe('__default__');
    expect(getIsolationSlot('   ')).toBe('__default__');
    expect(getIsolationSlot(' 主角 A ')).toBe(encodeURIComponent('主角 A'));
    expect(getIsolationSlot('__default__')).toBe('__default__');
    expect(getProfileSettingsKey('')).toBe('shujuku_v120_profile_v1____default____settings');
    expect(getProfileSettingsKey(' 主角 A ')).toBe(`shujuku_v120_profile_v1__${encodeURIComponent('主角 A')}__settings`);
    expect(getProfileTemplateKey('')).toBe('shujuku_v120_profile_v1____default____template');
    expect(getProfileTemplateKey('slot/1')).toBe('shujuku_v120_profile_v1__slot%2F1__template');
    expect(getConfigBackupKey('some_key')).toBe('some_key.bak');
    expect(getProfileSettingsBackupKey('')).toBe('shujuku_v120_profile_v1____default____settings.bak');
    expect(getProfileTemplateBackupKey('')).toBe('shujuku_v120_profile_v1____default____template.bak');
  });

  it('reserves default sentinel names while allowing empty default slot and ordinary codes', () => {
    expect(isReservedIsolationCode('default')).toBe(true);
    expect(isReservedIsolationCode(' DEFAULT ')).toBe(true);
    expect(isReservedIsolationCode('__default__')).toBe(true);
    expect(isReservedIsolationCode('  __default__  ')).toBe(true);
    expect(isReservedIsolationCode('')).toBe(false);
    expect(isReservedIsolationCode('defaults')).toBe(false);
    expect(isReservedIsolationCode('_default_')).toBe(false);
    expect(isReservedIsolationCode('my_slot')).toBe(false);
    expect(isReservedIsolationCode(null)).toBe(false);
  });
});

describe('IndexedDB and browser cache namespaces', () => {
  it('keeps the exact IndexedDB database, version and store names', () => {
    expect(IDB_STORE_NAME).toBe('kv');
    expect(CONFIG_IDB_NAME).toBe('shujuku_v120_config_v1');
    expect(CONFIG_IDB_VERSION).toBe(1);
    expect(IMPORT_TEMP_IDB_NAME).toBe('shujuku_v120_importTemp_v1');
    expect(IMPORT_TEMP_IDB_VERSION).toBe(1);
    expect(API_CALL_LOG_IDB_NAME).toBe('shujuku_v120_apiCallLog_v1');
    expect(API_CALL_LOG_IDB_VERSION).toBe(1);
    expect(API_CALL_LOG_IDB_KEY).toBe('entries');
    expect(VECTOR_HOT_CACHE_IDB_NAME).toBe('TavernDB_ACU_VectorHotCache');
    expect(VECTOR_HOT_CACHE_IDB_VERSION).toBe(3);
    expect(VECTOR_TEMP_CACHE_IDB_NAME).toBe('TavernDB_ACU_VectorTempCache');
    expect(VECTOR_TEMP_CACHE_IDB_VERSION).toBe(2);
  });

  it('keeps the exact localStorage key names for UI state and caches', () => {
    expect(UI_STATE_STORAGE_KEY).toBe('acu_v2_ui_state');
    expect(UI_STATE_DEV_OPTIONS_SECTION).toBe('devOptions');
    expect(UI_STATE_APPEARANCE_SECTION).toBe('appearance');
    expect(UI_STATE_ROUTER_SECTION).toBe('router');
    expect(UI_STATE_THEME_SECTION).toBe('theme');
    expect(UI_STATE_MODE_SECTION).toBe('uiMode');
    expect(UI_STATE_WARN_LOG_ENABLED_KEY).toBe('warnLogEnabled');

    expect(API_CALL_LOG_PERSIST_LIMIT_STORAGE_KEY).toBe('acu_api_call_log_persist_limit_v1');
    expect(API_CALL_LOG_FALLBACK_STORAGE_KEY).toBe('acu_api_call_log_entries_v1');
    expect(API_CALL_LOG_PERSIST_LIMIT_OPTIONS).toEqual([1, 3, 5, 10, 20]);
    expect(DEFAULT_API_CALL_LOG_PERSIST_LIMIT).toBe(5);
    expect(API_CALL_LOG_FALLBACK_MAX_JSON_CHARS).toBe(512_000);

    expect(OPTIMIZATION_BASE_WINDOW_KEY).toBe('__ACU_LAST_OPTIMIZATION_BASE__');
    expect(OPTIMIZATION_BASE_STORAGE_KEY).toBe('ACU_LAST_OPTIMIZATION_BASE');
    expect(CONTENT_OPTIMIZATION_PROCESSED_WINDOW_KEY).toBe('__ACU_CONTENT_OPTIMIZATION_PROCESSED__');
    expect(CONTENT_OPTIMIZATION_PROCESSED_STORAGE_KEY).toBe('ACU_CONTENT_OPTIMIZATION_PROCESSED');
    expect(AUTO_TABLE_FILL_PROCESSED_WINDOW_KEY).toBe('__ACU_AUTO_TABLE_FILL_PROCESSED__');
    expect(AUTO_TABLE_FILL_PROCESSED_STORAGE_KEY).toBe('ACU_AUTO_TABLE_FILL_PROCESSED');
    expect(AUTO_OPTIMIZATION_PROCESSED_LIMIT).toBe(20);
    expect(AUTO_TABLE_FILL_PROCESSED_LIMIT).toBe(20);

    expect(WORLDBOOK_GREENLIGHT_RECOVERY_KEY).toBe('unbirthdb.pending-worldbook-greenlights.v1');
    expect(VECTOR_ORPHAN_SWEEP_LAST_RUN_KEY).toBe('TavernDB_ACU_vector_orphan_sweep_last_run');
    expect(PANEL_RUNTIME_PROFILE_KEY).toBe('tt:panelRuntimeProfile');
  });
});

describe('chat message fields', () => {
  it('keeps the exact isolated container and legacy flat field names', () => {
    expect(ISOLATED_DATA_KEY).toBe('TavernDB_ACU_IsolatedData');
    expect(LEGACY_INDEPENDENT_DATA_KEY).toBe('TavernDB_ACU_IndependentData');
    expect(LEGACY_DATA_KEY).toBe('TavernDB_ACU_Data');
    expect(LEGACY_SUMMARY_DATA_KEY).toBe('TavernDB_ACU_SummaryData');
    expect(LEGACY_IDENTITY_KEY).toBe('TavernDB_ACU_Identity');
    expect(LEGACY_MODIFIED_KEYS_KEY).toBe('TavernDB_ACU_ModifiedKeys');
    expect(LEGACY_UPDATE_GROUP_KEYS_KEY).toBe('TavernDB_ACU_UpdateGroupKeys');
    expect(LEGACY_LOCAL_MESSAGE_ANCHOR_KEY).toBe('TavernDB_ACU_LocalMessageAnchor');
    expect(LOCAL_TEMPLATE_BASE_STATE_SEEDED_KEY).toBe('_acu_local_template_base_state_seeded');
    expect(LEGACY_FLAT_DATA_KEYS).toEqual([
      'TavernDB_ACU_IndependentData',
      'TavernDB_ACU_Data',
      'TavernDB_ACU_SummaryData',
      'TavernDB_ACU_Identity',
      'TavernDB_ACU_LocalMessageAnchor',
      'TavernDB_ACU_ModifiedKeys',
      'TavernDB_ACU_UpdateGroupKeys',
      '_acu_local_template_base_state_seeded',
    ]);
    expect(MESSAGE_TABLE_FIELDS).toEqual(['TavernDB_ACU_IsolatedData', ...LEGACY_FLAT_DATA_KEYS]);
  });

  it('keeps the exact chat-scoped config and guide fields', () => {
    expect(CHAT_SCOPED_CONFIG_KEY).toBe('TavernDB_ACU_ScopedConfig');
    expect(CHAT_SHEET_GUIDE_KEY).toBe('TavernDB_ACU_InternalSheetGuide');
    expect(LEGACY_TABLE_HEADER_GUIDE_KEY).toBe('TavernDB_ACU_TableHeaderGuide');
    expect(CHAT_SCOPED_CONFIG_VERSION).toBe(1);
    expect(CHAT_SHEET_GUIDE_VERSION).toBe(2);
    expect(CHAT_SHEET_GUIDE_SEED_ROWS_FIELD).toBe('seedRows');
    expect(FIRST_MESSAGE_SCOPE_FIELDS).toEqual([
      'TavernDB_ACU_ScopedConfig',
      'TavernDB_ACU_InternalSheetGuide',
      'TavernDB_ACU_TableHeaderGuide',
    ]);
    expect(CHAT_ARCHIVE_OPTION_PREFIX).toBe('__acu_chat_archive__:');
    expect(MAX_CHAT_TEMPLATE_ARCHIVES_PER_TAG).toBe(8);
    expect(CHAT_IDENTITY_FALLBACK).toBe('__host_without_chat_id__');
    expect(CHAT_METADATA_OWNER_FIELD_SUFFIX).toBe('__chatId');
    expect(getChatMetadataOwnerField('TavernDB_ACU_ScopedConfig')).toBe('TavernDB_ACU_ScopedConfig__chatId');
    expect(getChatMetadataOwnerField('TavernDB_ACU_InternalSheetGuide')).toBe('TavernDB_ACU_InternalSheetGuide__chatId');
  });
});

describe('table, sheet and SQLite conventions', () => {
  it('keeps sheet prefixes and summary/outline table names exact', () => {
    expect(SHEET_KEY_PREFIX).toBe('sheet_');
    expect(MATE_KEY).toBe('mate');
    expect(ROW_ID_COLUMN).toBe('row_id');
    expect(TABLE_ORDER_FIELD).toBe('orderNo');
    expect(SUMMARY_TABLE_NAME).toBe('总结表');
    expect(OUTLINE_TABLE_NAME).toBe('总体大纲');
    expect(CHRONICLE_TABLE_NAME).toBe('纪要表');
    expect(SUMMARY_TABLE_NAME_PRIORITY).toEqual(['纪要表', '总结表', '总体大纲']);
    expect(FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY).toBe('sheet_acu_flight_big_summary');
    expect(FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME).toBe('大总结');
    expect(MAX_SHEET_SLUG_LENGTH).toBe(48);
    expect(MAX_PHYSICAL_TABLE_NAME_LENGTH).toBe(48);
    expect(DDL_COLUMN_MEMO_LIMIT).toBe(128);
    expect(FLIGHT_MODE_MAX_VISIBLE_CHRONICLE_ROWS).toBe(15);
  });

  it('keeps the SQLite workspace internal names exact', () => {
    expect(SQL_SHEET_META_TABLE).toBe('_acu_sheet_meta');
    expect(SQL_SYSTEM_TABLE_PREFIX).toBe('_acu_');
    expect(SQL_SQLITE_TABLE_PREFIX).toBe('sqlite_');
    expect(SQL_BATCH_SAVEPOINT).toBe('_acu_batch');
    expect(SQL_ROW_ID_DDL).toBe('row_id INTEGER PRIMARY KEY');
    expect(RUNTIME_EFFECTIVE_SCHEMA_PROPERTY).toBe('_acu_runtimeEffectiveSchema');
  });
});

describe('worldbook entry comment conventions', () => {
  it('keeps every generated entry comment prefix verbatim', () => {
    expect(WORLDBOOK_COMMENT_PREFIX).toBe('TavernDB-ACU-');
    expect(IMPORTED_ENTRY_PREFIX).toBe('TavernDB-ACU-ImportedTxt-');
    expect(IMPORT_BATCH_PREFIX).toBe('外部导入-');
    expect(WORLDBOOK_CUSTOM_EXPORT_PREFIX).toBe('TavernDB-ACU-CustomExport');
    expect(WORLDBOOK_SUMMARY_INDEX_COMMENT).toBe('TavernDB-ACU-CustomExport-纪要索引');
    expect(WORLDBOOK_READABLE_TABLE_COMMENT).toBe('TavernDB-ACU-ReadableDataTable');
    expect(WORLDBOOK_OUTLINE_TABLE_COMMENT).toBe('TavernDB-ACU-OutlineTable');
    expect(WORLDBOOK_IMPORTANT_PERSONS_INDEX_COMMENT).toBe('TavernDB-ACU-ImportantPersonsIndex');
    expect(WORLDBOOK_PERSONS_HEADER_COMMENT).toBe('TavernDB-ACU-PersonsHeader');
    expect(WORLDBOOK_WRAPPER_START_COMMENT).toBe('TavernDB-ACU-WrapperStart');
    expect(WORLDBOOK_WRAPPER_END_COMMENT).toBe('TavernDB-ACU-WrapperEnd');
    expect(WORLDBOOK_MEMORY_START_COMMENT).toBe('TavernDB-ACU-MemoryStart');
    expect(WORLDBOOK_MEMORY_END_COMMENT).toBe('TavernDB-ACU-MemoryEnd');
    expect(WORLDBOOK_SUMMARY_ENTRY_PREFIX).toBe('总结条目');
    expect(WORLDBOOK_SMALL_SUMMARY_PREFIX).toBe('小总结条目');
    expect(WORLDBOOK_IMPORTANT_PERSON_PREFIX).toBe('重要人物条目');
    expect(GENERATED_WORLDBOOK_COMMENT_PREFIXES).toEqual([
      'TavernDB-ACU-ReadableDataTable',
      'TavernDB-ACU-OutlineTable',
      '重要人物条目',
      'TavernDB-ACU-ImportantPersonsIndex',
      '总结条目',
      '小总结条目',
      'TavernDB-ACU-CustomExport',
      'TavernDB-ACU-WrapperStart',
      'TavernDB-ACU-WrapperEnd',
      'TavernDB-ACU-MemoryStart',
      'TavernDB-ACU-MemoryEnd',
      'TavernDB-ACU-PersonsHeader',
    ]);
  });

  it('keeps agent, skill and export marker constants exact', () => {
    expect(AGENT_WORLDBOOK_GREENLIGHT_PREFIX).toBe('TavernDB-ACU-AgentGreenlight');
    expect(AGENT_WORLDBOOK_CONFIG_COMMENT).toBe('TavernDB-ACU-AgentWorldbookConfig');
    expect(AGENT_WORLDBOOK_SNAPSHOT_COMMENT).toBe('TavernDB-ACU-AgentWorldbookSnapshot');
    expect(AGENT_FINAL_GENERATION_GREENLIGHT_COMMENT).toBe('TavernDB-ACU-AgentFinalGenerationGreenlights');
    expect(AGENT_TAKEOVER_META_START).toBe('ACU_AGENT_WORLDBOOK_TAKEOVER_META_START');
    expect(AGENT_TAKEOVER_META_END).toBe('ACU_AGENT_WORLDBOOK_TAKEOVER_META_END');
    expect(SKILL_META_START).toBe('ACU_SKILL_META_START');
    expect(SKILL_META_END).toBe('ACU_SKILL_META_END');
    expect(EXTERNAL_TABLE_EXPORT_MARKER).toBe('ACU_CUSTOM_TABLE_EXPORT_V1');
    expect(EXTERNAL_TABLE_EXPORT_MARKER_VERSION).toBe(1);
  });

  it('builds legacy isolation comment prefixes from normalized codes', () => {
    expect(getIsolationCommentPrefix('')).toBe('');
    expect(getIsolationCommentPrefix('   ')).toBe('');
    expect(getIsolationCommentPrefix(null)).toBe('');
    expect(getIsolationCommentPrefix(' 主角 ')).toBe('ACU-[主角]-');
  });
});

describe('recall and prompt tags', () => {
  it('keeps the recall tag names and placeholders exact', () => {
    expect(RECALL_TAG).toBe('recall');
    expect(TIME_RECALL_ALL_AM_TAG).toBe('all_am');
    expect(TIME_RECALL_SELF_CHECK_TAG).toBe('self_check');
    expect(TIME_RECALL_MATCH_TAG).toBe('match');
    expect(TIME_RECALL_TAG_NAMES).toEqual(['all_am', 'self_check', 'match', 'recall']);
    expect(USER_INPUT_SHELL_TAG).toBe('本轮用户输入');
    expect(WORLDBOOK_CONTEXT_TAG).toBe('worldbook_context');
    expect(DECISION_RECALL_INPUT_PLACEHOLDER).toBe('$8');
    expect(DECISION_RECALL_CODES_PLACEHOLDER).toBe('{{recall}}');
  });

  it('formats tag blocks in the protocol shape', () => {
    expect(formatTagBlock('recall', 'AM0001\nAM0002')).toBe('<recall>\nAM0001\nAM0002\n</recall>');
    expect(formatTagBlock('match', 'AM0001')).toBe('<match>\nAM0001\n</match>');
  });
});

describe('public API names, DOM ids and global contracts', () => {
  it('keeps the legacy window API and interceptor names exact', () => {
    expect(GLOBAL_API_NAME).toBe('AutoCardUpdaterAPI');
    expect(GLOBAL_V2_API_NAME).toBe('AutoCardUpdaterV2API');
    expect(GENERATE_INTERCEPTOR_NAME).toBe('unbirthDBPrepareCompletion');
  });

  it('keeps runtime globals and DOM attributes exact', () => {
    expect(INSTANCE_FLAG).toBe('__ACU_STAR_DB_III_LOADED__');
    expect(GLOBAL_ERROR_CAPTURE_FLAG).toBe('__ACU_GLOBAL_ERROR_CAPTURE_INSTALLED__');
    expect(DEBUG_LAST_API_BODY_GLOBAL).toBe('__ACU_DEBUG_LAST_API_BODY__');
    expect(DEBUG_LAST_API_BODY_AT_GLOBAL).toBe('__ACU_DEBUG_LAST_API_BODY_AT__');
    expect(DEBUG_LAST_WORLDBOOK_GLOBAL).toBe('__ACU_DEBUG_LAST_WORLDBOOK__');
    expect(LAST_DATA_ADMIN_ERROR_GLOBAL).toBe('__ACU_LAST_DATA_ADMIN_ERROR__');
    expect(TAURITAVERN_GLOBAL).toBe('__TAURITAVERN__');
    expect(TAURITAVERN_MAIN_READY_GLOBAL).toBe('__TAURITAVERN_MAIN_READY__');

    expect(APP_ROOT_ID).toBe('acu-app-v2');
    expect(MENU_CONTAINER_ID).toBe('acu-v2-menu-container');
    expect(MENU_ITEM_ID).toBe('acu-v2-menu-item');
    expect(BUILD_BADGE_ID).toBe('acu-build-stamp-badge');
    expect(HOST_SURFACE_CLASS).toBe('acu-host-surface');
    expect(SFC_STYLE_ATTR).toBe('data-acu-v2-sfc');
  });

  it('keeps the toast category contract exact', () => {
    expect(TOAST_CATEGORIES).toEqual({
      ERROR: 'error',
      TABLE_OK: 'table_ok',
      PLAN_OK: 'plan_ok',
      PLANNING: 'planning',
      MANUAL_TABLE: 'manual_table',
      MERGE_TABLE: 'merge_table',
      IMPORT: 'import',
    });
  });
});

describe('limits and timeouts', () => {
  it('keeps host readiness and request boundaries exact', () => {
    expect(REQUIRED_TAURITAVERN_VERSION).toBe('2.4.0');
    expect(HOST_READY_TIMEOUT_MS).toBe(15_000);
    expect(HOST_READY_POLL_INTERVAL_MS).toBe(100);
    expect(MENU_BUTTON_TAURI_WAIT_MS).toBe(15_000);
    expect(HOST_SETTINGS_SNAPSHOT_TTL_MS).toBe(8_000);
    expect(HOST_REQUEST_TIMEOUT_MS).toBe(15_000);
  });

  it('keeps runtime, log and call-log limits exact', () => {
    expect(LOG_BUFFER_CAPACITY).toBe(50_000);
    expect(LOG_CLEAR_HISTORY_LIMIT).toBe(20);
    expect(RUNTIME_PERFORMANCE_MAX_SPANS).toBe(200);
    expect(API_CALL_LOG_MAX_ENTRIES).toBe(100);
    expect(API_CALL_LOG_MAX_FIELD_CHARS).toBe(500_000);
    expect(API_CALL_LOG_MAX_TOTAL_CHARS).toBe(20_000_000);

    expect(DEFAULT_AUTO_UPDATE_THRESHOLD).toBe(3);
    expect(DEFAULT_AUTO_UPDATE_FREQUENCY).toBe(1);
    expect(DEFAULT_AUTO_UPDATE_TOKEN_THRESHOLD).toBe(500);
    expect(DEFAULT_TABLE_FILL_MIN_RESPONSE_LENGTH).toBe(500);
    expect(AUTO_UPDATE_FLOOR_INCREASE_DELAY_MS).toBe(2000);

    expect(NEW_MESSAGE_DEBOUNCE_MS).toBe(500);
    expect(USER_SEND_INTENT_TTL_MS).toBe(12_000);
    expect(GENERATION_CONTEXT_TTL_MS).toBe(60_000);
    expect(FOREGROUND_GENERATION_CONTEXT_TTL_MS).toBe(1_800_000);
  });

  it('keeps vector persistence limits and timeouts exact', () => {
    expect(VECTOR_REGISTRY_PATH).toBe('TavernDB_ACU_vector_registry');
    expect(VECTOR_SNAPSHOT_PATH_V2_PREFIX).toBe('TavernDB_ACU_vector_v2_');
    expect(VECTOR_CONTENT_PACK_PATH_V2_PREFIX).toBe('TavernDB_ACU_vector_v2pack_');
    expect(VECTOR_MIRROR_MANIFEST_PATH_V2_PREFIX).toBe('TavernDB_ACU_vector_v2vcp_');
    expect(VECTOR_SCOPE_FINGERPRINT_LENGTH).toBe(43);
    expect(VECTOR_OBJECT_PATH_MAX_LENGTH).toBe(240);
    expect(VECTOR_HOT_CACHE_MAX_BYTES).toBe(64 * 1024 * 1024);
    expect(VECTOR_TEMP_CACHE_MAX_BYTES).toBe(64 * 1024 * 1024);
    expect(IDB_OPEN_TIMEOUT_MS).toBe(10_000);
    expect(VECTOR_FETCH_TIMEOUT_MS).toBe(30_000);
    expect(VECTOR_DELETE_CLEANUP_DELAY_MS).toBe(5_000);
    expect(VECTOR_ORPHAN_SWEEP_DELAY_MS).toBe(60_000);
    expect(VECTOR_ORPHAN_SWEEP_INTERVAL_MS).toBe(24 * 60 * 60 * 1000);
    expect(VECTOR_SAFE_GC_GRACE_PERIOD_MS).toBe(10 * 60 * 1000);
    expect(VECTOR_RETENTION_GC_INTERVAL_MS).toBe(30 * 60_000);
  });

  it('keeps decision recall and decision gate limits exact', () => {
    expect(DECISION_RECALL_FIXED_RECENT_COUNT).toBe(5);
    expect(DECISION_RECALL_DEFAULT_COUNT).toBe(20);
    expect(DECISION_RECALL_MAX_TOTAL).toBe(50);
    expect(DECISION_RECALL_MAX_COUNT).toBe(45);
    expect(DECISION_RECALL_DEFAULT_BATCH_SIZE).toBe(20);
    expect(DECISION_RECALL_MAX_BATCH_SIZE).toBe(50);
    expect(DECISION_RECALL_DEFAULT_CONTEXT_AI_FLOORS).toBe(2);
    expect(DECISION_RECALL_MAX_CONTEXT_AI_FLOORS).toBe(10);
    expect(DECISION_RECALL_DEFAULT_CONCURRENCY).toBe(3);
    expect(DECISION_RECALL_MAX_CONCURRENCY).toBe(100);
    expect(DECISION_RECALL_DEFAULT_JUDGE_RUNS).toBe(1);
    expect(DECISION_RECALL_MAX_JUDGE_RUNS).toBe(10);
    expect(DECISION_RECALL_DEFAULT_MAX_RETRIES).toBe(2);
    expect(DECISION_RECALL_MAX_RETRIES_LIMIT).toBe(5);
    expect(DECISION_RECALL_TIMEOUT_MS).toBe(60_000);
    expect(DECISION_RECALL_TOTAL_TIMEOUT_MS).toBe(90_000);
    expect(DEFAULT_DECISION_GATE_THRESHOLD).toBe(50);
  });
});
