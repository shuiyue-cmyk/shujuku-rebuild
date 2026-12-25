import {
  readTokenSavingsSettingsLive,
  stopChronicleAutoCompression,
  writeTokenSavingsSettingsSection,
  type TokenSavingsSettings,
} from '../../ui-bridge';

export function updateTokenSavingsSettings_UB(patch: Partial<TokenSavingsSettings>) {
  const settings = { ...readTokenSavingsSettingsLive(), ...patch };
  const result = writeTokenSavingsSettingsSection(settings);
  if (result.ok && (!settings.enabled || !settings.autoChronicle
    || patch.compressionPreset !== undefined || patch.auditPreset !== undefined)) {
    stopChronicleAutoCompression();
  }
  return result;
}
