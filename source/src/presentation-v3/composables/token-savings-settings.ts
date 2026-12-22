import { stopChronicleAutoCompression_ACU } from '../../services/ui-bridge/runtime-settings-bridge';
import { readTokenSavingsSettings_ACU, type TokenSavingsSettings_ACU } from '../../services/ui-bridge/vector-opt-bridge';
import { settings_ACU } from '../../services/ui-bridge/runtime-settings-bridge';
import { withSettingsWrite_ACU } from '../../services/ui-bridge/runtime-settings-bridge';

export function updateTokenSavingsSettings_UB(patch: Partial<TokenSavingsSettings_ACU>) {
  const settings = { ...readTokenSavingsSettings_ACU(), ...patch };
  const result = withSettingsWrite_ACU(['tokenSavings'], () => { settings_ACU.tokenSavings = settings; });
  if (result.ok && (!settings.enabled || !settings.autoChronicle
    || patch.compressionPreset !== undefined || patch.auditPreset !== undefined)) {
    stopChronicleAutoCompression_ACU();
  }
  return result;
}
