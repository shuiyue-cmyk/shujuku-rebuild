/**
 * infra/migration/legacy-types.ts — Self-contained read-only constants and types
 * for pre-rewrite UnbirthDB (`TavernDB_ACU_*` / `shujuku_v120_*`) data migration.
 *
 * Strictly zero imports from legacy `src/{shared,data,service,presentation*}`.
 */

import type { TableCatalog, TableCellValue, TableMate, TableRow } from '../../core/table-model';
import type { UdbV3ChatMeta } from '../persistence/types';

// ─── Legacy Settings Storage Keys ───────────────────────────────────────────

export const LEGACY_STORAGE_KEY_GLOBAL_META = 'shujuku_v120_globalMeta_v1' as const;
export const LEGACY_STORAGE_KEY_ALL_SETTINGS = 'shujuku_v120_allSettings_v2' as const;
export const LEGACY_STORAGE_KEY_PROFILE_PREFIX = 'shujuku_v120_profile_v1' as const;
export const LEGACY_STORAGE_KEY_TEMPLATE_PRESETS = 'shujuku_v120_templatePresets_v1' as const;
export const LEGACY_STORAGE_KEY_CUSTOM_TEMPLATE = 'shujuku_v120_customTemplate' as const;
export const LEGACY_STORAGE_KEY_PLOT_SETTINGS = 'shujuku_v120_plotSettings' as const;
export const LEGACY_DEFAULT_ISOLATION_SLOT = '__default__' as const;

// ─── Legacy Chat-Level (`chat[0]`) Fields ───────────────────────────────────

export const LEGACY_CHAT_SCOPED_CONFIG_FIELD = 'TavernDB_ACU_ScopedConfig' as const;
export const LEGACY_CHAT_SHEET_GUIDE_FIELD = 'TavernDB_ACU_InternalSheetGuide' as const;
export const LEGACY_CHAT_TABLE_HEADER_GUIDE_FIELD = 'TavernDB_ACU_TableHeaderGuide' as const;

export const LEGACY_CHAT_META_FIELDS: readonly string[] = [
  LEGACY_CHAT_SCOPED_CONFIG_FIELD,
  LEGACY_CHAT_SHEET_GUIDE_FIELD,
  LEGACY_CHAT_TABLE_HEADER_GUIDE_FIELD,
];

// ─── Legacy Message-Level Fields ────────────────────────────────────────────

export const LEGACY_MSG_ISOLATED_DATA_FIELD = 'TavernDB_ACU_IsolatedData' as const;
export const LEGACY_MSG_INDEPENDENT_DATA_FIELD = 'TavernDB_ACU_IndependentData' as const;
export const LEGACY_MSG_DATA_FIELD = 'TavernDB_ACU_Data' as const;
export const LEGACY_MSG_SUMMARY_DATA_FIELD = 'TavernDB_ACU_SummaryData' as const;
export const LEGACY_MSG_IDENTITY_FIELD = 'TavernDB_ACU_Identity' as const;
export const LEGACY_MSG_MODIFIED_KEYS_FIELD = 'TavernDB_ACU_ModifiedKeys' as const;
export const LEGACY_MSG_UPDATE_GROUP_KEYS_FIELD = 'TavernDB_ACU_UpdateGroupKeys' as const;

export const LEGACY_MESSAGE_TABLE_FIELDS: readonly string[] = [
  LEGACY_MSG_ISOLATED_DATA_FIELD,
  LEGACY_MSG_INDEPENDENT_DATA_FIELD,
  LEGACY_MSG_DATA_FIELD,
  LEGACY_MSG_SUMMARY_DATA_FIELD,
  LEGACY_MSG_IDENTITY_FIELD,
  LEGACY_MSG_MODIFIED_KEYS_FIELD,
  LEGACY_MSG_UPDATE_GROUP_KEYS_FIELD,
];

// ─── Pure Legacy Profile Key Helpers ────────────────────────────────────────

export function normalizeLegacyIsolationCode(code: unknown): string {
  return typeof code === 'string' ? code.trim() : '';
}

export function getLegacyIsolationSlot(code: string): string {
  const normalized = normalizeLegacyIsolationCode(code);
  return normalized ? encodeURIComponent(normalized) : LEGACY_DEFAULT_ISOLATION_SLOT;
}

export function getLegacyProfileSettingsKey(code: string): string {
  return `${LEGACY_STORAGE_KEY_PROFILE_PREFIX}__${getLegacyIsolationSlot(code)}__settings`;
}

export function getLegacyProfileTemplateKey(code: string): string {
  return `${LEGACY_STORAGE_KEY_PROFILE_PREFIX}__${getLegacyIsolationSlot(code)}__template`;
}

export interface DecodedLegacyProfileKey {
  readonly isolationKey: string;
  readonly rawSlot: string;
  readonly kind: 'settings' | 'template';
  readonly decodeWarning?: string;
}

/**
 * Parses a legacy profile storage key of the form
 * `shujuku_v120_profile_v1__<slot>__(settings|template)`.
 */
export function decodeLegacyProfileKey(key: string): DecodedLegacyProfileKey | null {
  const prefix = `${LEGACY_STORAGE_KEY_PROFILE_PREFIX}__`;
  if (!key.startsWith(prefix)) return null;

  const rest = key.slice(prefix.length);
  let kind: 'settings' | 'template';
  let rawSlot: string;

  if (rest.endsWith('__settings')) {
    kind = 'settings';
    rawSlot = rest.slice(0, -'__settings'.length);
  } else if (rest.endsWith('__template')) {
    kind = 'template';
    rawSlot = rest.slice(0, -'__template'.length);
  } else {
    return null;
  }

  if (!rawSlot) return null;
  if (rawSlot === LEGACY_DEFAULT_ISOLATION_SLOT) {
    return { isolationKey: '', rawSlot, kind };
  }

  try {
    return {
      isolationKey: normalizeLegacyIsolationCode(decodeURIComponent(rawSlot)),
      rawSlot,
      kind,
    };
  } catch {
    return {
      isolationKey: normalizeLegacyIsolationCode(rawSlot),
      rawSlot,
      kind,
      decodeWarning: `Failed to URI-decode legacy profile slot "${rawSlot}" from key "${key}"; using raw slot string.`,
    };
  }
}

// ─── Settings Migration DTOs ────────────────────────────────────────────────

export interface MigratedGlobalMeta {
  readonly version: number;
  readonly activeIsolationCode: string;
  readonly isolationCodeList: readonly string[];
  readonly migratedLegacySingleStore: boolean;
  readonly summaryVectorIndexModeGlobal: boolean;
  readonly plotEnabledGlobal: boolean;
  readonly vectorMemoryConfigGlobal: Readonly<Record<string, unknown>> | null;
  /** Any extra unknown fields preserved losslessly from `globalMeta_v1`. */
  readonly extra: Readonly<Record<string, unknown>>;
}

export interface MigratedProfileEntry {
  readonly isolationKey: string;
  readonly settings: Record<string, unknown> | null;
  readonly template: string | null;
  readonly usedSingleStoreFallback: boolean;
  readonly mergedStandalonePlotSettings: boolean;
  readonly sourceKeys: readonly string[];
}

export interface MigratedSettingsBundle {
  readonly found: boolean;
  readonly globalMeta: MigratedGlobalMeta;
  readonly profiles: Record<string, MigratedProfileEntry>;
  readonly templatePresets: Record<string, unknown> | null;
  readonly standalonePlotSettings: Record<string, unknown> | null;
  readonly sourceKeysRead: readonly string[];
  readonly warnings: readonly string[];
}

// ─── Legacy Vector Mirror Info ──────────────────────────────────────────────

export interface LegacyVectorPackRef {
  readonly packHash: string;
  readonly path: string;
  readonly chunkCount: number;
  readonly byteLength: number;
}

export interface LegacyVectorEmbeddingIdentity {
  readonly endpointFingerprint?: string;
  readonly model?: string;
  readonly dimension?: number;
  readonly sourceTextVersion?: number;
}

export interface LegacyVectorMirrorInfo {
  readonly kind: 'v2_frame_mirror' | 'legacy_manifest' | 'legacy_state';
  readonly sourceTableKey: string;
  readonly sourceMessageIndex: number;
  readonly vectorRevision?: string;
  readonly manifestHash?: string;
  readonly manifestPath?: string;
  readonly manifestByteLength?: number;
  readonly rowCount?: number;
  readonly logEntryCount?: number;
  readonly embedding?: LegacyVectorEmbeddingIdentity;
  readonly packRefs: readonly LegacyVectorPackRef[];
  /** Preserved raw payload for legacy manifest/state objects when no V2 mirror exists. */
  readonly rawLegacyPayload?: Readonly<Record<string, unknown>>;
}

// ─── Legacy Chat Migration DTOs ─────────────────────────────────────────────

export type LegacyImportEra = 'v2_frame' | 'isolated_v1' | 'legacy_flat' | 'empty';

export interface LegacyImportedSlot {
  readonly isolationKey: string;
  readonly era: LegacyImportEra;
  readonly catalog: TableCatalog | null;
  readonly sourceMessageIndices: readonly number[];
  readonly vectorMirror: LegacyVectorMirrorInfo | null;
  readonly warnings: readonly string[];
}

export interface LegacyChatImportResult {
  readonly hasLegacyData: boolean;
  readonly meta: UdbV3ChatMeta | null;
  readonly isolationKeys: readonly string[];
  readonly slots: Record<string, LegacyImportedSlot>;
  readonly warnings: readonly string[];
}

// ─── Pure Legacy Decoder Shapes (Untrusted Host Data) ──────────────────────

export type LegacySqlBindValue = string | number | null;

export interface LegacyTransitionCutoff {
  readonly messageIndex: number;
  readonly seq: number;
  readonly operationIndex: number;
}

export interface LegacyTransitionCheckpoint {
  readonly version: number;
  readonly kind: 'spv79_duplicate_row_id_transition' | 'compat_replay_transition';
  readonly createdAt: number;
  readonly data: Readonly<Record<string, unknown>>;
  readonly cutoff: LegacyTransitionCutoff;
  readonly tolerances?: readonly string[];
}

export interface LegacySheetTimeline {
  readonly kind: 'sheet_introduction' | 'sheet_rebase' | 'sheet_reveal' | 'sheet_hide';
  readonly activateAtMessageIndex: number;
  readonly afterSeq: number;
}

export interface LegacySheetCheckpointV2 {
  readonly kind: 'sheet_full';
  readonly createdAt?: number;
  readonly reason?: string;
  readonly sheetKey: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly timeline?: LegacySheetTimeline;
}

export interface LegacyRowDeltaV1 {
  readonly row_id: string;
  readonly op: 'upsert' | 'delete';
  readonly cells?: readonly TableCellValue[];
}

export interface LegacyIncrementalSheetUpdateV1 {
  readonly sheetUid?: string;
  readonly rowDeltas?: readonly LegacyRowDeltaV1[];
  readonly metaChanged?: Readonly<Record<string, unknown>>;
  readonly structureChanged?: boolean;
}

export interface LegacyHeaderGuideItem {
  readonly uid?: string;
  readonly name?: string;
  readonly headers?: readonly TableCellValue[];
  readonly seedRows?: readonly TableRow[];
  readonly ddl?: string;
  readonly orderNo?: number;
}

export interface LegacyMateShape {
  readonly mate?: Partial<TableMate> & Readonly<Record<string, unknown>>;
}
