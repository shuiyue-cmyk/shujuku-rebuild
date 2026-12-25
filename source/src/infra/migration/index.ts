/**
 * infra/migration/index.ts — Public barrel for the read-only legacy data migration suite.
 */

export * from './legacy-types';
export {
  LegacySettingsMigrator,
  type LegacySettingsMigratorOptions,
} from './settings-migrator';
export {
  LegacyChatImporter,
  type LegacyChatImporterOptions,
} from './chat-migrator';
export {
  UnifiedChatPersistence,
  type LoadedChatMetaResult,
  type UnifiedChatPersistenceOptions,
} from './unified-chat-loader';
