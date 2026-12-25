import {
  readTokenSavingsSettingsLive,
  stopChronicleAutoCompression,
  writeTokenSavingsSettingsSection,
  writeTokenSavingsSettingsSectionAsync,
  type SettingsWriteSyncResult,
  type TokenSavingsSettings,
} from '../../ui-bridge';

export interface TokenSavingsPresetRefLike {
  id?: string;
  name?: string;
}

/**
 * Resolves a stored token-savings preset reference to its canonical preset
 * name. Stored values may be either a preset name (current UI) or a preset
 * id (legacy/other writers); both must match so a valid selection is never
 * misreported as missing/expired. Unmatched references pass through trimmed
 * so the UI can still display (and flag) them.
 */
export function canonicalTokenSavingsPresetName(
  ref: string | null | undefined,
  presets: readonly TokenSavingsPresetRefLike[],
): string {
  const trimmed = String(ref ?? '').trim();
  if (!trimmed) return '';
  return presets.find(preset => preset.id === trimmed || preset.name === trimmed)?.name ?? trimmed;
}

/**
 * Legacy synchronous updater kept for existing synchronous callers
 * (Dashboard toggle). Its `ok: true` only means the write was queued —
 * persistence is async underneath. Prefer
 * {@link updateTokenSavingsSettingsAsync_UB} wherever the caller can await.
 */
export function updateTokenSavingsSettings_UB(patch: Partial<TokenSavingsSettings>) {
  const settings = { ...readTokenSavingsSettingsLive(), ...patch };
  const result = writeTokenSavingsSettingsSection(settings);
  if (result.ok && (!settings.enabled || !settings.autoChronicle
    || patch.compressionPreset !== undefined || patch.auditPreset !== undefined)) {
    stopChronicleAutoCompression();
  }
  return result;
}

/**
 * Awaits the real `withWrite` outcome: on failure the optimistic overlay is
 * rolled back by the bridge, auto-compression is left running against the
 * still-persisted settings, and the caller receives `{ ok: false }` instead
 * of a false "saved".
 */
export async function updateTokenSavingsSettingsAsync_UB(
  patch: Partial<TokenSavingsSettings>,
): Promise<SettingsWriteSyncResult> {
  const settings = { ...readTokenSavingsSettingsLive(), ...patch };
  const result = await writeTokenSavingsSettingsSectionAsync(settings);
  if (result.ok && (!settings.enabled || !settings.autoChronicle
    || patch.compressionPreset !== undefined || patch.auditPreset !== undefined)) {
    stopChronicleAutoCompression();
  }
  return result;
}
