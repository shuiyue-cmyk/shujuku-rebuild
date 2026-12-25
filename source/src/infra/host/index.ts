/**
 * infra/host/index.ts — Public barrel for Host Gateway & Settings Storage Bridge.
 */

export {
  CHAT_SAVE_COALESCE_DEFER_MAX_MS,
  TauriTavernHostGateway,
  normalizeWorldbookName,
  resolveWorldbookNameFromList,
} from './host-gateway';
export type { HostGatewayOptions } from './host-gateway';

export {
  LEGACY_SETTINGS_NAMESPACE,
  SettingsStorageBridge,
  VNEXT_SETTINGS_NAMESPACE,
} from './storage-bridge';
export type { SettingsStorageBridgeOptions } from './storage-bridge';
