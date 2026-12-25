/**
 * infra/host/index.ts — Public barrel for Host Gateway & Settings Storage Bridge.
 */

export {
  CHAT_SAVE_COALESCE_DEFER_MAX_MS,
  TauriTavernHostGateway,
  normalizeWorldbookName,
  resolveWorldbookNameFromList,
} from './host-gateway';
export type { ExpectedCharacterIdentity, HostGatewayOptions } from './host-gateway';
export {
  loadVerifiedHostWorldInfoModule,
  resolveHostWorldInfoModuleUrl,
} from './host-world-info-module';
export type {
  HostWorldInfoCharLoreEntry,
  HostWorldInfoModule,
  HostWorldInfoModuleImporter,
  LoadVerifiedWorldInfoModuleOptions,
} from './host-world-info-module';

export {
  LEGACY_SETTINGS_NAMESPACE,
  SettingsStorageBridge,
  VNEXT_SETTINGS_NAMESPACE,
} from './storage-bridge';
export type { SettingsStorageBridgeOptions } from './storage-bridge';
