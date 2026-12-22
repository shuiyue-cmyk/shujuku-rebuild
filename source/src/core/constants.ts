/**
 * core/constants.ts — canonical brand, storage-key, host-contract and compatibility constants.
 *
 * Values here are persisted in user chats/settings or consumed by host surfaces and
 * other layers; their string values are compatibility contracts and must not change.
 * Pure module: no imports from data/, services/ or ui/.
 */

// ── Brand & logging ─────────────────────────────────────────────────────────

export const BRAND_NAME = 'UnbirthDB';
export const BRAND_BADGE = 'UB';
export const LOG_PREFIX = '[UB·数据库]';
export const DEBUG_MODE = false;

// ── Build info & runtime global names ───────────────────────────────────────

export const BUILD_VERSION_GLOBAL = '__ACU_BUILD_VERSION__';
export const BUILD_STAMP_GLOBAL = '__ACU_BUILD_STAMP__';
export const SQLITE_ENGINE_GLOBAL = '__ACU_SQLITE_ENGINE__';
export const SQLITE_WASM_BASE64_GLOBAL = '__ACU_SQLITE_WASM_BASE64__';
export const TAURI_VERSION_GLOBAL = '__ACU_TAURI_VERSION__';
export const EXTENSION_VERSION_GLOBAL = '__ACU_EXTENSION_VERSION__';

export const INSTANCE_FLAG = '__ACU_STAR_DB_III_LOADED__';
export const GLOBAL_ERROR_CAPTURE_FLAG = '__ACU_GLOBAL_ERROR_CAPTURE_INSTALLED__';

export const DEBUG_LAST_API_BODY_GLOBAL = '__ACU_DEBUG_LAST_API_BODY__';
export const DEBUG_LAST_API_BODY_AT_GLOBAL = '__ACU_DEBUG_LAST_API_BODY_AT__';
export const DEBUG_LAST_WORLDBOOK_GLOBAL = '__ACU_DEBUG_LAST_WORLDBOOK__';
export const LAST_DATA_ADMIN_ERROR_GLOBAL = '__ACU_LAST_DATA_ADMIN_ERROR__';

export const TAURITAVERN_GLOBAL = '__TAURITAVERN__';
export const TAURITAVERN_MAIN_READY_GLOBAL = '__TAURITAVERN_MAIN_READY__';

interface BuildGlobals {
  __ACU_BUILD_VERSION__?: unknown;
  __ACU_BUILD_STAMP__?: unknown;
  __ACU_SQLITE_ENGINE__?: unknown;
}

/** Bundled version string; falls back to 'unknown' outside the build. */
export function readBuildVersion(): string {
  try {
    const value = (globalThis as BuildGlobals).__ACU_BUILD_VERSION__;
    return typeof value === 'string' && value ? value : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Build timestamp watermark; falls back to 'dev' outside the build. */
export function readBuildStamp(): string {
  try {
    const value = (globalThis as BuildGlobals).__ACU_BUILD_STAMP__;
    return typeof value === 'string' && value ? value : 'dev';
  } catch {
    return 'dev';
  }
}

/** Normalized SQLite engine selector ('wasm' | 'asm'); empty when not injected. */
export function readSqliteEngine(): string {
  try {
    const value = (globalThis as BuildGlobals).__ACU_SQLITE_ENGINE__;
    return typeof value === 'string' ? value.trim().toLowerCase() : '';
  } catch {
    return '';
  }
}

// ── Script identity & configuration keys ────────────────────────────────────

export const SCRIPT_ID = 'shujuku_v120';
export const SCRIPT_ID_PREFIX = SCRIPT_ID;

/** Host `extensionSettings.__userscripts[TAVERN_SETTINGS_NAMESPACE]` container (legacy double underscore). */
export const TAVERN_SETTINGS_ROOT_KEY = '__userscripts';
export const TAVERN_SETTINGS_NAMESPACE = `${SCRIPT_ID}__userscript_settings_v1`;

export const CUSTOM_TEMPLATE_KEY = `${SCRIPT_ID}_customTemplate`;
export const ALL_SETTINGS_KEY = `${SCRIPT_ID}_allSettings_v2`;
export const GLOBAL_META_KEY = `${SCRIPT_ID}_globalMeta_v1`;
export const PROFILE_KEY_PREFIX = `${SCRIPT_ID}_profile_v1`;
export const TEMPLATE_PRESETS_KEY = `${SCRIPT_ID}_templatePresets_v1`;
export const PLOT_SETTINGS_KEY = `${SCRIPT_ID}_plotSettings`;

export const CONFIG_BACKUP_SUFFIX = '.bak';
export const FORBID_BROWSER_LOCAL_STORAGE_FOR_CONFIG = true;
export const ALLOW_LEGACY_LOCAL_STORAGE_MIGRATION = false;

export const DEFAULT_ISOLATION_SLOT = '__default__';
export const MAX_ISOLATION_HISTORY = 20;
export const RESERVED_ISOLATION_CODE_MESSAGE = '「default」与「__default__」是默认数据的保留名，不能用作隔离标识，请换一个名字。';

export function normalizeIsolationCode(code: unknown): string {
  return typeof code === 'string' ? code.trim() : '';
}

export function getIsolationSlot(code: unknown): string {
  const normalized = normalizeIsolationCode(code);
  return normalized ? encodeURIComponent(normalized) : DEFAULT_ISOLATION_SLOT;
}

/** `default` (case-insensitive) and any code whose slot collides with `__default__` are reserved. */
export function isReservedIsolationCode(code: unknown): boolean {
  const normalized = normalizeIsolationCode(code);
  if (normalized.toLowerCase() === 'default') return true;
  return !!normalized && getIsolationSlot(normalized) === DEFAULT_ISOLATION_SLOT;
}

export function getProfileSettingsKey(code: unknown): string {
  return `${PROFILE_KEY_PREFIX}__${getIsolationSlot(code)}__settings`;
}

export function getProfileTemplateKey(code: unknown): string {
  return `${PROFILE_KEY_PREFIX}__${getIsolationSlot(code)}__template`;
}

export function getConfigBackupKey(key: string): string {
  return `${key}${CONFIG_BACKUP_SUFFIX}`;
}

export function getProfileSettingsBackupKey(code: unknown): string {
  return getConfigBackupKey(getProfileSettingsKey(code));
}

export function getProfileTemplateBackupKey(code: unknown): string {
  return getConfigBackupKey(getProfileTemplateKey(code));
}

// ── IndexedDB namespaces ────────────────────────────────────────────────────

export const IDB_STORE_NAME = 'kv';

export const CONFIG_IDB_NAME = `${SCRIPT_ID}_config_v1`;
export const CONFIG_IDB_VERSION = 1;
export const IMPORT_TEMP_IDB_NAME = `${SCRIPT_ID}_importTemp_v1`;
export const IMPORT_TEMP_IDB_VERSION = 1;
export const API_CALL_LOG_IDB_NAME = `${SCRIPT_ID}_apiCallLog_v1`;
export const API_CALL_LOG_IDB_VERSION = 1;
export const API_CALL_LOG_IDB_KEY = 'entries';

export const VECTOR_HOT_CACHE_IDB_NAME = 'TavernDB_ACU_VectorHotCache';
export const VECTOR_HOT_CACHE_IDB_VERSION = 3;
export const VECTOR_TEMP_CACHE_IDB_NAME = 'TavernDB_ACU_VectorTempCache';
export const VECTOR_TEMP_CACHE_IDB_VERSION = 2;

// ── localStorage / browser-side caches ──────────────────────────────────────

export const UI_STATE_STORAGE_KEY = 'acu_v2_ui_state';
export const UI_STATE_DEV_OPTIONS_SECTION = 'devOptions';
export const UI_STATE_APPEARANCE_SECTION = 'appearance';
export const UI_STATE_ROUTER_SECTION = 'router';
export const UI_STATE_THEME_SECTION = 'theme';
export const UI_STATE_MODE_SECTION = 'uiMode';
export const UI_STATE_WARN_LOG_ENABLED_KEY = 'warnLogEnabled';

export const API_CALL_LOG_PERSIST_LIMIT_STORAGE_KEY = 'acu_api_call_log_persist_limit_v1';
export const API_CALL_LOG_FALLBACK_STORAGE_KEY = 'acu_api_call_log_entries_v1';
export const API_CALL_LOG_PERSIST_LIMIT_OPTIONS = [1, 3, 5, 10, 20] as const;
export type ApiCallLogPersistLimit = (typeof API_CALL_LOG_PERSIST_LIMIT_OPTIONS)[number];
export const DEFAULT_API_CALL_LOG_PERSIST_LIMIT: ApiCallLogPersistLimit = 5;
export const API_CALL_LOG_FALLBACK_MAX_JSON_CHARS = 512_000;

export const OPTIMIZATION_BASE_WINDOW_KEY = '__ACU_LAST_OPTIMIZATION_BASE__';
export const OPTIMIZATION_BASE_STORAGE_KEY = 'ACU_LAST_OPTIMIZATION_BASE';
export const CONTENT_OPTIMIZATION_PROCESSED_WINDOW_KEY = '__ACU_CONTENT_OPTIMIZATION_PROCESSED__';
export const CONTENT_OPTIMIZATION_PROCESSED_STORAGE_KEY = 'ACU_CONTENT_OPTIMIZATION_PROCESSED';
export const AUTO_TABLE_FILL_PROCESSED_WINDOW_KEY = '__ACU_AUTO_TABLE_FILL_PROCESSED__';
export const AUTO_TABLE_FILL_PROCESSED_STORAGE_KEY = 'ACU_AUTO_TABLE_FILL_PROCESSED';
export const AUTO_OPTIMIZATION_PROCESSED_LIMIT = 20;
export const AUTO_TABLE_FILL_PROCESSED_LIMIT = 20;

export const WORLDBOOK_GREENLIGHT_RECOVERY_KEY = 'unbirthdb.pending-worldbook-greenlights.v1';
export const VECTOR_ORPHAN_SWEEP_LAST_RUN_KEY = 'TavernDB_ACU_vector_orphan_sweep_last_run';
export const PANEL_RUNTIME_PROFILE_KEY = 'tt:panelRuntimeProfile';

// ── Chat message table fields ───────────────────────────────────────────────

export const ISOLATED_DATA_KEY = 'TavernDB_ACU_IsolatedData';
export const LEGACY_INDEPENDENT_DATA_KEY = 'TavernDB_ACU_IndependentData';
export const LEGACY_DATA_KEY = 'TavernDB_ACU_Data';
export const LEGACY_SUMMARY_DATA_KEY = 'TavernDB_ACU_SummaryData';
export const LEGACY_IDENTITY_KEY = 'TavernDB_ACU_Identity';
export const LEGACY_MODIFIED_KEYS_KEY = 'TavernDB_ACU_ModifiedKeys';
export const LEGACY_UPDATE_GROUP_KEYS_KEY = 'TavernDB_ACU_UpdateGroupKeys';
export const LEGACY_LOCAL_MESSAGE_ANCHOR_KEY = 'TavernDB_ACU_LocalMessageAnchor';
export const LOCAL_TEMPLATE_BASE_STATE_SEEDED_KEY = '_acu_local_template_base_state_seeded';

/** Legacy flat table fields still read/migrated and must be purged and snapshotted with the container. */
export const LEGACY_FLAT_DATA_KEYS = [
  LEGACY_INDEPENDENT_DATA_KEY,
  LEGACY_DATA_KEY,
  LEGACY_SUMMARY_DATA_KEY,
  LEGACY_IDENTITY_KEY,
  LEGACY_LOCAL_MESSAGE_ANCHOR_KEY,
  LEGACY_MODIFIED_KEYS_KEY,
  LEGACY_UPDATE_GROUP_KEYS_KEY,
  LOCAL_TEMPLATE_BASE_STATE_SEEDED_KEY,
] as const;

/** Every per-message table field (container plus legacy flat fields). */
export const MESSAGE_TABLE_FIELDS = [ISOLATED_DATA_KEY, ...LEGACY_FLAT_DATA_KEYS] as const;

export const CHAT_SCOPED_CONFIG_KEY = 'TavernDB_ACU_ScopedConfig';
export const CHAT_SHEET_GUIDE_KEY = 'TavernDB_ACU_InternalSheetGuide';
export const LEGACY_TABLE_HEADER_GUIDE_KEY = 'TavernDB_ACU_TableHeaderGuide';
export const CHAT_SCOPED_CONFIG_VERSION = 1;
export const CHAT_SHEET_GUIDE_VERSION = 2;
export const CHAT_SHEET_GUIDE_SEED_ROWS_FIELD = 'seedRows';
export const FIRST_MESSAGE_SCOPE_FIELDS = [
  CHAT_SCOPED_CONFIG_KEY,
  CHAT_SHEET_GUIDE_KEY,
  LEGACY_TABLE_HEADER_GUIDE_KEY,
] as const;

export const CHAT_ARCHIVE_OPTION_PREFIX = '__acu_chat_archive__:';
export const MAX_CHAT_TEMPLATE_ARCHIVES_PER_TAG = 8;
export const CHAT_IDENTITY_FALLBACK = '__host_without_chat_id__';
export const CHAT_METADATA_OWNER_FIELD_SUFFIX = '__chatId';

export function getChatMetadataOwnerField(field: string): string {
  return `${field}${CHAT_METADATA_OWNER_FIELD_SUFFIX}`;
}

// ── Table & sheet conventions ───────────────────────────────────────────────

export const SHEET_KEY_PREFIX = 'sheet_';
export const MATE_KEY = 'mate';
export const ROW_ID_COLUMN = 'row_id';
export const TABLE_ORDER_FIELD = 'orderNo';

export const SUMMARY_TABLE_NAME = '总结表';
export const OUTLINE_TABLE_NAME = '总体大纲';
export const CHRONICLE_TABLE_NAME = '纪要表';
/** Summary-sheet lookup priority: 纪要表 > 总结表 > 总体大纲. */
export const SUMMARY_TABLE_NAME_PRIORITY = [
  CHRONICLE_TABLE_NAME,
  SUMMARY_TABLE_NAME,
  OUTLINE_TABLE_NAME,
] as const;

export const FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY = `${SHEET_KEY_PREFIX}acu_flight_big_summary`;
export const FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME = '大总结';

export const MAX_SHEET_SLUG_LENGTH = 48;
export const MAX_PHYSICAL_TABLE_NAME_LENGTH = 48;
export const DDL_COLUMN_MEMO_LIMIT = 128;
export const FLIGHT_MODE_MAX_VISIBLE_CHRONICLE_ROWS = 15;

// ── SQLite workspace conventions ────────────────────────────────────────────

export const SQL_SHEET_META_TABLE = '_acu_sheet_meta';
export const SQL_SYSTEM_TABLE_PREFIX = '_acu_';
export const SQL_SQLITE_TABLE_PREFIX = 'sqlite_';
export const SQL_BATCH_SAVEPOINT = '_acu_batch';
export const SQL_ROW_ID_DDL = 'row_id INTEGER PRIMARY KEY';
export const RUNTIME_EFFECTIVE_SCHEMA_PROPERTY = '_acu_runtimeEffectiveSchema';

// ── Worldbook entry comment conventions ─────────────────────────────────────

export const WORLDBOOK_COMMENT_PREFIX = 'TavernDB-ACU-';
export const IMPORTED_ENTRY_PREFIX = 'TavernDB-ACU-ImportedTxt-';
export const IMPORT_BATCH_PREFIX = '外部导入-';

export const WORLDBOOK_CUSTOM_EXPORT_PREFIX = 'TavernDB-ACU-CustomExport';
export const WORLDBOOK_SUMMARY_INDEX_COMMENT = 'TavernDB-ACU-CustomExport-纪要索引';
export const WORLDBOOK_READABLE_TABLE_COMMENT = 'TavernDB-ACU-ReadableDataTable';
export const WORLDBOOK_OUTLINE_TABLE_COMMENT = 'TavernDB-ACU-OutlineTable';
export const WORLDBOOK_IMPORTANT_PERSONS_INDEX_COMMENT = 'TavernDB-ACU-ImportantPersonsIndex';
export const WORLDBOOK_PERSONS_HEADER_COMMENT = 'TavernDB-ACU-PersonsHeader';
export const WORLDBOOK_WRAPPER_START_COMMENT = 'TavernDB-ACU-WrapperStart';
export const WORLDBOOK_WRAPPER_END_COMMENT = 'TavernDB-ACU-WrapperEnd';
export const WORLDBOOK_MEMORY_START_COMMENT = 'TavernDB-ACU-MemoryStart';
export const WORLDBOOK_MEMORY_END_COMMENT = 'TavernDB-ACU-MemoryEnd';
export const WORLDBOOK_SUMMARY_ENTRY_PREFIX = '总结条目';
export const WORLDBOOK_SMALL_SUMMARY_PREFIX = '小总结条目';
export const WORLDBOOK_IMPORTANT_PERSON_PREFIX = '重要人物条目';

/** Base comment prefixes owned/generated by the extension (cleanup scans). */
export const GENERATED_WORLDBOOK_COMMENT_PREFIXES = [
  WORLDBOOK_READABLE_TABLE_COMMENT,
  WORLDBOOK_OUTLINE_TABLE_COMMENT,
  WORLDBOOK_IMPORTANT_PERSON_PREFIX,
  WORLDBOOK_IMPORTANT_PERSONS_INDEX_COMMENT,
  WORLDBOOK_SUMMARY_ENTRY_PREFIX,
  WORLDBOOK_SMALL_SUMMARY_PREFIX,
  WORLDBOOK_CUSTOM_EXPORT_PREFIX,
  WORLDBOOK_WRAPPER_START_COMMENT,
  WORLDBOOK_WRAPPER_END_COMMENT,
  WORLDBOOK_MEMORY_START_COMMENT,
  WORLDBOOK_MEMORY_END_COMMENT,
  WORLDBOOK_PERSONS_HEADER_COMMENT,
] as const;

export const AGENT_WORLDBOOK_GREENLIGHT_PREFIX = 'TavernDB-ACU-AgentGreenlight';
export const AGENT_WORLDBOOK_CONFIG_COMMENT = 'TavernDB-ACU-AgentWorldbookConfig';
export const AGENT_WORLDBOOK_SNAPSHOT_COMMENT = 'TavernDB-ACU-AgentWorldbookSnapshot';
export const AGENT_FINAL_GENERATION_GREENLIGHT_COMMENT = 'TavernDB-ACU-AgentFinalGenerationGreenlights';

export const AGENT_TAKEOVER_META_START = 'ACU_AGENT_WORLDBOOK_TAKEOVER_META_START';
export const AGENT_TAKEOVER_META_END = 'ACU_AGENT_WORLDBOOK_TAKEOVER_META_END';
export const SKILL_META_START = 'ACU_SKILL_META_START';
export const SKILL_META_END = 'ACU_SKILL_META_END';

export const EXTERNAL_TABLE_EXPORT_MARKER = 'ACU_CUSTOM_TABLE_EXPORT_V1';
export const EXTERNAL_TABLE_EXPORT_MARKER_VERSION = 1;

/** Legacy isolation-tagged comment prefix `ACU-[<code>]-`; empty when code is empty. */
export function getIsolationCommentPrefix(code: unknown): string {
  const normalized = normalizeIsolationCode(code);
  return normalized ? `ACU-[${normalized}]-` : '';
}

// ── Recall & prompt tag names ───────────────────────────────────────────────

export const RECALL_TAG = 'recall';
export const TIME_RECALL_ALL_AM_TAG = 'all_am';
export const TIME_RECALL_SELF_CHECK_TAG = 'self_check';
export const TIME_RECALL_MATCH_TAG = 'match';
export const TIME_RECALL_TAG_NAMES = [
  TIME_RECALL_ALL_AM_TAG,
  TIME_RECALL_SELF_CHECK_TAG,
  TIME_RECALL_MATCH_TAG,
  RECALL_TAG,
] as const;

export const USER_INPUT_SHELL_TAG = '本轮用户输入';
export const WORLDBOOK_CONTEXT_TAG = 'worldbook_context';
export const DECISION_RECALL_INPUT_PLACEHOLDER = '$8';
export const DECISION_RECALL_CODES_PLACEHOLDER = '{{recall}}';

/** `<tag>\ncontent\n</tag>` block, matching the decision-recall output protocol. */
export function formatTagBlock(tag: string, content: string): string {
  return `<${tag}>\n${content}\n</${tag}>`;
}

// ── Public API, DOM & host surface identifiers ──────────────────────────────

export const GLOBAL_API_NAME = 'AutoCardUpdaterAPI';
export const GLOBAL_V2_API_NAME = 'AutoCardUpdaterV2API';
export const GENERATE_INTERCEPTOR_NAME = 'unbirthDBPrepareCompletion';

export const APP_ROOT_ID = 'acu-app-v2';
export const MENU_CONTAINER_ID = 'acu-v2-menu-container';
export const MENU_ITEM_ID = 'acu-v2-menu-item';
export const BUILD_BADGE_ID = 'acu-build-stamp-badge';
export const HOST_SURFACE_CLASS = 'acu-host-surface';
export const SFC_STYLE_ATTR = 'data-acu-v2-sfc';

export const TOAST_CATEGORIES = {
  ERROR: 'error',
  TABLE_OK: 'table_ok',
  PLAN_OK: 'plan_ok',
  PLANNING: 'planning',
  MANUAL_TABLE: 'manual_table',
  MERGE_TABLE: 'merge_table',
  IMPORT: 'import',
} as const;
export type ToastCategory = (typeof TOAST_CATEGORIES)[keyof typeof TOAST_CATEGORIES];

// ── Host readiness & request boundaries ─────────────────────────────────────

export const REQUIRED_TAURITAVERN_VERSION = '2.4.0';
export const HOST_READY_TIMEOUT_MS = 15_000;
export const HOST_READY_POLL_INTERVAL_MS = 100;
export const MENU_BUTTON_TAURI_WAIT_MS = 15_000;
export const HOST_SETTINGS_SNAPSHOT_TTL_MS = 8_000;
export const HOST_REQUEST_TIMEOUT_MS = 15_000;

// ── Runtime limits & timing ─────────────────────────────────────────────────

export const LOG_BUFFER_CAPACITY = 50_000;
export const LOG_CLEAR_HISTORY_LIMIT = 20;
export const RUNTIME_PERFORMANCE_MAX_SPANS = 200;

export const API_CALL_LOG_MAX_ENTRIES = 100;
export const API_CALL_LOG_MAX_FIELD_CHARS = 500_000;
export const API_CALL_LOG_MAX_TOTAL_CHARS = 20_000_000;

export const DEFAULT_AUTO_UPDATE_THRESHOLD = 3;
export const DEFAULT_AUTO_UPDATE_FREQUENCY = 1;
export const DEFAULT_AUTO_UPDATE_TOKEN_THRESHOLD = 500;
export const DEFAULT_TABLE_FILL_MIN_RESPONSE_LENGTH = 500;
export const AUTO_UPDATE_FLOOR_INCREASE_DELAY_MS = 2_000;
export const NEW_MESSAGE_DEBOUNCE_MS = 500;

export const USER_SEND_INTENT_TTL_MS = 12_000;
export const GENERATION_CONTEXT_TTL_MS = 60_000;
export const FOREGROUND_GENERATION_CONTEXT_TTL_MS = 30 * 60_000;

// ── Vector persistence limits & timeouts ────────────────────────────────────

export const VECTOR_REGISTRY_PATH = 'TavernDB_ACU_vector_registry';
export const VECTOR_SNAPSHOT_PATH_V2_PREFIX = 'TavernDB_ACU_vector_v2_';
export const VECTOR_CONTENT_PACK_PATH_V2_PREFIX = 'TavernDB_ACU_vector_v2pack_';
export const VECTOR_MIRROR_MANIFEST_PATH_V2_PREFIX = 'TavernDB_ACU_vector_v2vcp_';
export const VECTOR_SCOPE_FINGERPRINT_LENGTH = 43;
export const VECTOR_OBJECT_PATH_MAX_LENGTH = 240;
export const VECTOR_HOT_CACHE_MAX_BYTES = 64 * 1024 * 1024;
export const VECTOR_TEMP_CACHE_MAX_BYTES = 64 * 1024 * 1024;
export const IDB_OPEN_TIMEOUT_MS = 10_000;
export const VECTOR_FETCH_TIMEOUT_MS = 30_000;
export const VECTOR_DELETE_CLEANUP_DELAY_MS = 5_000;
export const VECTOR_ORPHAN_SWEEP_DELAY_MS = 60_000;
export const VECTOR_ORPHAN_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const VECTOR_SAFE_GC_GRACE_PERIOD_MS = 10 * 60 * 1000;
export const VECTOR_RETENTION_GC_INTERVAL_MS = 30 * 60_000;

// ── Decision recall & decision gate limits ──────────────────────────────────

export const DECISION_RECALL_FIXED_RECENT_COUNT = 5;
export const DECISION_RECALL_DEFAULT_COUNT = 20;
export const DECISION_RECALL_MAX_TOTAL = 50;
export const DECISION_RECALL_MAX_COUNT = DECISION_RECALL_MAX_TOTAL - DECISION_RECALL_FIXED_RECENT_COUNT;
export const DECISION_RECALL_DEFAULT_BATCH_SIZE = 20;
export const DECISION_RECALL_MAX_BATCH_SIZE = 50;
export const DECISION_RECALL_DEFAULT_CONTEXT_AI_FLOORS = 2;
export const DECISION_RECALL_MAX_CONTEXT_AI_FLOORS = 10;
export const DECISION_RECALL_DEFAULT_CONCURRENCY = 3;
export const DECISION_RECALL_MAX_CONCURRENCY = 100;
export const DECISION_RECALL_DEFAULT_JUDGE_RUNS = 1;
export const DECISION_RECALL_MAX_JUDGE_RUNS = 10;
export const DECISION_RECALL_DEFAULT_MAX_RETRIES = 2;
export const DECISION_RECALL_MAX_RETRIES_LIMIT = 5;
export const DECISION_RECALL_TIMEOUT_MS = 60_000;
export const DECISION_RECALL_TOTAL_TIMEOUT_MS = 90_000;
export const DEFAULT_DECISION_GATE_THRESHOLD = 50;
