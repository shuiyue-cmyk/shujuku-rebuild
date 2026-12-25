/**
 * infra/persistence/types.ts — Canonical `udb_v3` chat-message persistence schema.
 *
 * Single versioned format replacing all historical `TavernDB_ACU_*` multi-format
 * writers, mixed-storage patches, and transition checkpoints.
 *
 * Layout on host chat messages:
 * - `chat[0].udb_v3_meta`: chat-level metadata (scoped config, sheet guides, isolation tags).
 * - `chat[i].udb_v3`: per-floor map `{ [isolationKey]: UdbV3SlotFrame }` containing
 *   either a sparse canonical snapshot (`kind: 'snap'`) or a minimal row-level delta
 *   (`kind: 'delta'`).
 */

import type {
  GlobalInjectionConfig,
  SheetExportConfig,
  SheetSourceData,
  SheetUpdateConfig,
  TableCatalog,
  TableCellValue,
  TableMate,
  TableRow,
  TableSheet,
} from '../../core/table-model';

export const UDB_V3_FORMAT_VERSION = 3 as const;
export const UDB_V3_MESSAGE_FIELD = 'udb_v3' as const;
export const UDB_V3_CHAT_META_FIELD = 'udb_v3_meta' as const;
/**
 * Legacy-suppression tombstones also mirrored to this dedicated `chat[0]`
 * field so they survive a wholesale deletion/rewrite of `udb_v3_meta`
 * (e.g. purge flows that drop the meta anchor but must keep "cleared"
 * semantics preventing `TavernDB_ACU_*` resurrection on reload).
 */
export const UDB_V3_LEGACY_TOMBSTONE_FIELD = 'udb_v3_legacy_tombstones' as const;
export const DEFAULT_UDB_V3_SNAPSHOT_INTERVAL = 12;

export type UdbV3MutationSource =
  | 'auto_fill'
  | 'manual_fill'
  | 'group_fill'
  | 'manual_crud'
  | 'raw_sql'
  | 'import'
  | 'migration'
  | 'merge_summary'
  | 'template_assistant'
  | 'system';

// ─── Compact Snapshot Representation ────────────────────────────────────────

export interface UdbV3CompactSheet {
  readonly sheetKey: string;
  readonly uid: string;
  readonly name: string;
  readonly orderNo?: number;
  readonly headers: readonly TableCellValue[];
  readonly rows: readonly (readonly TableCellValue[])[];
  readonly ddl?: string;
  readonly sourceData?: Partial<SheetSourceData>;
  readonly updateConfig?: Partial<SheetUpdateConfig>;
  readonly exportConfig?: Partial<SheetExportConfig>;
  readonly extra?: Readonly<Record<string, unknown>>;
}

export interface UdbV3CompactCatalog {
  readonly mate: TableMate;
  readonly sheets: readonly UdbV3CompactSheet[];
}

// ─── Minimal Delta Representation ───────────────────────────────────────────

export interface UdbV3SheetMetaPatch {
  readonly name?: string;
  readonly orderNo?: number;
  readonly sourceData?: Partial<SheetSourceData>;
  readonly updateConfig?: Partial<SheetUpdateConfig>;
  readonly exportConfig?: Partial<SheetExportConfig>;
}

export interface UdbV3SheetDelta {
  readonly sheetKey: string;
  /** Row upserts keyed by row_id (col 0). Full canonical row values. */
  readonly upsertRows?: readonly (readonly TableCellValue[])[];
  /** Row IDs removed in this floor. */
  readonly deleteRowIds?: readonly string[];
  /** Optional row order (array of row_ids) when reordering occurred without schema change. */
  readonly rowOrder?: readonly string[];
  /** Non-structural sheet metadata changes. */
  readonly metaPatch?: UdbV3SheetMetaPatch;
}

export interface UdbV3DeltaPayload {
  /** Per-sheet minimal row/meta deltas. */
  readonly sheets?: readonly UdbV3SheetDelta[];
  /** Newly added sheets (compact full sheet definition). */
  readonly addedSheets?: readonly UdbV3CompactSheet[];
  /** Sheet keys deleted in this floor. */
  readonly droppedSheetKeys?: readonly string[];
  /** Catalog-level mate changes (only present when mate changed). */
  readonly matePatch?: Partial<TableMate> & {
    readonly globalInjectionConfig?: GlobalInjectionConfig;
  };
}

// ─── Vector Mirror Pointer (Floor-Synchronized) ─────────────────────────────

export interface UdbV3VectorPackRef {
  readonly packHash: string;
  readonly path: string;
  readonly chunkCount: number;
  readonly byteLength: number;
}

export interface UdbV3VectorMirrorRef {
  readonly sourceTableKey: string;
  readonly manifestHash?: string;
  readonly manifestPath?: string;
  readonly vectorRevision?: string;
  readonly packRefs?: readonly UdbV3VectorPackRef[];
}

// ─── Floor Slot Frame & Message Envelope ────────────────────────────────────

export interface UdbV3SlotFrameBase {
  readonly v: typeof UDB_V3_FORMAT_VERSION;
  readonly seq: number;
  readonly createdAt: number;
  readonly source: UdbV3MutationSource;
  readonly swipeId?: number;
  readonly changedSheetKeys?: readonly string[];
  readonly vectorMirror?: UdbV3VectorMirrorRef;
}

export interface UdbV3SnapshotFrame extends UdbV3SlotFrameBase {
  readonly kind: 'snap';
  readonly catalog: UdbV3CompactCatalog;
}

export interface UdbV3DeltaFrame extends UdbV3SlotFrameBase {
  readonly kind: 'delta';
  readonly delta: UdbV3DeltaPayload;
}

export type UdbV3SlotFrame = UdbV3SnapshotFrame | UdbV3DeltaFrame;

/** Stored on `chat[i][UDB_V3_MESSAGE_FIELD]`, keyed by normalized isolationKey. */
export type UdbV3MessageEnvelope = Record<string, UdbV3SlotFrame>;

// ─── Chat-Level Metadata Anchor (`chat[0].udb_v3_meta`) ─────────────────────

export interface UdbV3SheetGuideEntry {
  readonly sheetKey: string;
  readonly uid: string;
  readonly name: string;
  readonly orderNo?: number;
  readonly headers: readonly TableCellValue[];
  readonly seedRows?: readonly TableRow[];
  readonly ddl?: string;
  readonly sourceData?: Partial<SheetSourceData>;
  readonly updateConfig?: Partial<SheetUpdateConfig>;
  readonly exportConfig?: Partial<SheetExportConfig>;
}

export interface UdbV3ChatSheetGuide {
  readonly version: number;
  readonly updatedAt: number;
  readonly mate?: TableMate;
  readonly sheets: readonly UdbV3SheetGuideEntry[];
}

export interface UdbV3ChatMeta {
  readonly v: typeof UDB_V3_FORMAT_VERSION;
  readonly updatedAt: number;
  readonly isolationTags: readonly string[];
  readonly scopedConfigs: Record<string, Record<string, unknown>>;
  readonly sheetGuides: Record<string, UdbV3ChatSheetGuide>;
  readonly migratedFromLegacyAt?: number;
  /**
   * Isolation slots explicitly cleared by the user. While a slot is listed
   * here, loaders must NOT fall back to legacy `TavernDB_ACU_*` data for it
   * (prevents cleared chats from resurrecting on reload). Writing a new
   * `udb_v3` frame for the slot removes it from this list.
   */
  readonly legacySuppressedSlots?: readonly string[];
}

// ─── Replay & Commit Results ────────────────────────────────────────────────

export type ChatStateOrigin = 'udb_v3' | 'legacy_migrated' | 'empty';

export interface ReplayChatResult {
  readonly found: boolean;
  readonly source: ChatStateOrigin;
  readonly catalog: TableCatalog | null;
  readonly lastFrameMessageIndex: number | null;
  readonly lastSnapshotMessageIndex: number | null;
  readonly lastSeq: number;
  readonly deltasSinceSnapshot: number;
  readonly framesReplayed: number;
  readonly vectorMirror: UdbV3VectorMirrorRef | null;
  readonly warnings: readonly string[];
}

export interface CommitFrameResult {
  readonly written: boolean;
  readonly kind: 'snap' | 'delta' | 'noop';
  readonly seq: number;
  readonly messageIndex: number;
  readonly serializedBytes: number;
  readonly reason?: string;
}

export type DeltaComputationResult =
  | { readonly status: 'noop' }
  | { readonly status: 'delta'; readonly delta: UdbV3DeltaPayload; readonly changedSheetKeys: readonly string[] }
  | { readonly status: 'requires_snapshot'; readonly reason: string; readonly changedSheetKeys: readonly string[] };

export type CompactSheetInput = TableSheet;
