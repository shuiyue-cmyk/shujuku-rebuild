/**
 * infra/persistence/index.ts — Public barrel for `udb_v3` canonical persistence engine.
 */

export {
  DEFAULT_UDB_V3_SNAPSHOT_INTERVAL,
  UDB_V3_CHAT_META_FIELD,
  UDB_V3_FORMAT_VERSION,
  UDB_V3_LEGACY_TOMBSTONE_FIELD,
  UDB_V3_MESSAGE_FIELD,
} from './types';
export type {
  ChatStateOrigin,
  CommitFrameResult,
  CompactSheetInput,
  DeltaComputationResult,
  ReplayChatResult,
  UdbV3ChatMeta,
  UdbV3ChatSheetGuide,
  UdbV3CompactCatalog,
  UdbV3CompactSheet,
  UdbV3DeltaFrame,
  UdbV3DeltaPayload,
  UdbV3MessageEnvelope,
  UdbV3MutationSource,
  UdbV3SheetDelta,
  UdbV3SheetGuideEntry,
  UdbV3SheetMetaPatch,
  UdbV3SlotFrame,
  UdbV3SlotFrameBase,
  UdbV3SnapshotFrame,
  UdbV3VectorMirrorRef,
  UdbV3VectorPackRef,
} from './types';

export {
  applyDeltaToCatalog,
  canonicalEqual,
  computeCatalogDelta,
  decodeCatalogCompact,
  deepCloneValue,
  encodeCatalogCompact,
  isPlainObject,
} from './codec';

export { UdbChatMetaStore } from './chat-meta-store';
export type { UdbChatMetaStoreOptions } from './chat-meta-store';

export { UdbV3JournalStore } from './journal-store';
export type { CommitFrameOptions, UdbV3JournalStoreOptions } from './journal-store';
