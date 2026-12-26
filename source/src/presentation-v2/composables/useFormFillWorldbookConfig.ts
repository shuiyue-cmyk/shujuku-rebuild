/**
 * useFormFillWorldbookConfig — 填表"附加世界书条目"来源（Component B，§4.2）
 *
 * 操作 worldbookConfig.source / worldbookConfig.manualSelection。
 * Backed by `src/`. Zero legacy imports.
 */
import { computed, ref } from 'vue';
import {
  getUiBridge,
  readSectionFromSettings,
  saveDecisionRecallWorldbookConfig,
  writeSectionToSettings,
  type DecisionRecallWorldbookConfig,
} from '../../ui-bridge';

export type FormFillWorldbookSource = 'character' | 'manual' | 'active';

/** 来源与手动选择所在的配置对象（原地读写后保存设置）。 */
export type WorldbookSourceConfigReader = () => Record<string, unknown>;

const WORLDBOOK_CONFIG_SECTION_KEY = 'worldbookConfig';
const CHARACTER_SETTINGS_SECTION_KEY = 'characterSettings';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface CharacterIdentity {
  /** Every key this character's config may live under, most-specific first. */
  readonly candidates: readonly string[];
  /** Reliable character-derived keys only (no chat/default fallbacks). */
  readonly reliableCandidates: readonly string[];
  readonly canonicalKey: string;
  readonly chatId: string;
  readonly hasReliable: boolean;
}

/**
 * Resolves the current character's `characterSettings` keys, mirroring
 * baseline `character-scope` (`char:<avatar>`, `charname:<name>`) while also
 * honouring the bare-avatar / bare-id keys the current UI writes and the
 * legacy per-chat key, so migrated per-character configs are found instead
 * of being shadowed by a single profile-wide config.
 */
function resolveCharacterIdentity(): CharacterIdentity {
  const bridge = getUiBridge();
  const host = bridge?.runtime.services.host;
  let avatar = '';
  let characterName = '';
  let charId = '';
  let chatId = '';
  if (host) {
    try {
      avatar = typeof host.getCharacterAvatar === 'function'
        ? String(host.getCharacterAvatar() ?? '').trim()
        : '';
    } catch { /* identity is best-effort */ }
    try {
      const character = typeof host.getCurrentCharacter === 'function' ? host.getCurrentCharacter() : null;
      characterName = String(character?.name ?? '').trim();
      if (!avatar) {
        const rawAvatar = character?.raw?.['avatar'];
        avatar = typeof rawAvatar === 'string' ? rawAvatar.trim() : '';
      }
    } catch { /* identity is best-effort */ }
    try {
      charId = typeof host.getCharacterId === 'function' ? String(host.getCharacterId() ?? '').trim() : '';
    } catch { /* identity is best-effort */ }
    try {
      chatId = typeof host.getChatId === 'function' ? String(host.getChatId() ?? '').trim() : '';
    } catch { /* identity is best-effort */ }
  }

  const reliable: string[] = [];
  const pushReliable = (key: string): void => {
    if (key && !reliable.includes(key)) reliable.push(key);
  };
  if (avatar) pushReliable(`char:${avatar}`);
  if (avatar) pushReliable(avatar);
  if (characterName) pushReliable(`charname:${characterName}`);
  if (charId) pushReliable(charId);
  if (charId) pushReliable(`group:${charId}`);

  const candidates = [...reliable];
  const pushCandidate = (key: string): void => {
    if (key && !candidates.includes(key)) candidates.push(key);
  };
  if (chatId) pushCandidate(chatId);
  pushCandidate('__default__');
  pushCandidate('default');

  const canonicalKey = avatar
    ? `char:${avatar}`
    : characterName
      ? `charname:${characterName}`
      : charId || chatId || '__default__';
  return {
    candidates,
    reliableCandidates: reliable,
    canonicalKey,
    chatId,
    hasReliable: reliable.length > 0,
  };
}

function readCharacterSettingsRecord(): Record<string, unknown> {
  const raw = readSectionFromSettings<unknown>(CHARACTER_SETTINGS_SECTION_KEY, undefined);
  return isPlainRecord(raw) ? raw : {};
}

function readProfileWideWorldbookConfig(): Record<string, unknown> | undefined {
  const raw = readSectionFromSettings<unknown>(WORLDBOOK_CONFIG_SECTION_KEY, null);
  return isPlainRecord(raw) ? { ...raw } : undefined;
}

/** First per-character `worldbookConfig` found under any candidate key. */
function pickPerCharacterWorldbookConfig(
  charSettings: Readonly<Record<string, unknown>>,
  identity: CharacterIdentity,
): Record<string, unknown> | undefined {
  for (const candidate of identity.candidates) {
    const entry = charSettings[candidate];
    if (!isPlainRecord(entry)) continue;
    const cfg = entry['worldbookConfig'];
    if (isPlainRecord(cfg)) return { ...cfg };
  }
  return undefined;
}

/**
 * Chooses the entry key to write under: an existing reliable-character
 * entry first (preserving its key format and sibling fields), then a move
 * of the legacy per-chat entry to the reliable canonical key, then any
 * existing chat/default entry, then the canonical key itself.
 */
function resolveWriteKey(
  charSettings: Readonly<Record<string, unknown>>,
  identity: CharacterIdentity,
): { readonly key: string; readonly moveFrom?: string } {
  for (const candidate of identity.reliableCandidates) {
    if (isPlainRecord(charSettings[candidate])) return { key: candidate };
  }
  if (
    identity.hasReliable
    && identity.chatId
    && identity.chatId !== identity.canonicalKey
    && isPlainRecord(charSettings[identity.chatId])
  ) {
    return { key: identity.canonicalKey, moveFrom: identity.chatId };
  }
  for (const candidate of identity.candidates) {
    if (isPlainRecord(charSettings[candidate])) return { key: candidate };
  }
  return { key: identity.canonicalKey };
}

function normalizeSelection(names: unknown): string[] {
  if (!Array.isArray(names)) return [];
  const result: string[] = [];
  for (const name of names) {
    const trimmed = String(name || '').trim();
    if (trimmed && !result.includes(trimmed)) result.push(trimmed);
  }
  return result;
}

function readDefaultWorldbookConfig(): Record<string, unknown> {
  // Per-character config wins; the profile-wide `sections.worldbookConfig`
  // is only a fallback for characters with no saved config of their own.
  const identity = resolveCharacterIdentity();
  const perCharacter = pickPerCharacterWorldbookConfig(readCharacterSettingsRecord(), identity);
  if (perCharacter) return perCharacter;
  return readProfileWideWorldbookConfig()
    ?? { source: 'character', manualSelection: [], enabledEntries: {} };
}

function persistDefaultWorldbookConfig(updater: (current: Record<string, unknown>) => Record<string, unknown>): Promise<boolean> {
  const identity = resolveCharacterIdentity();
  const fallbackCfg = readProfileWideWorldbookConfig()
    ?? { source: 'character', manualSelection: [], enabledEntries: {} };
  return writeSectionToSettings<Record<string, unknown>>(
    CHARACTER_SETTINGS_SECTION_KEY,
    (current) => {
      const base: Record<string, unknown> = isPlainRecord(current) ? { ...current } : {};
      const { key, moveFrom } = resolveWriteKey(base, identity);
      const sourceEntry = moveFrom && isPlainRecord(base[moveFrom])
        ? (base[moveFrom] as Record<string, unknown>)
        : base[key];
      const entry: Record<string, unknown> = isPlainRecord(sourceEntry) ? { ...sourceEntry } : {};
      if (moveFrom) delete base[moveFrom];
      const currentCfg = isPlainRecord(entry['worldbookConfig'])
        ? { ...(entry['worldbookConfig'] as Record<string, unknown>) }
        : { ...fallbackCfg };
      entry['worldbookConfig'] = updater(currentCfg);
      base[key] = entry;
      return base;
    },
    {},
  );
}

function saveCustomConfigIfNeeded(
  getConfig: WorldbookSourceConfigReader | undefined,
  cfg?: Record<string, unknown>,
): void {
  if (!getConfig) return;
  const bridge = getUiBridge();
  if (!bridge) return;
  if (cfg) {
    void saveDecisionRecallWorldbookConfig(cfg as unknown as DecisionRecallWorldbookConfig);
  } else {
    bridge.runtime.services.host.saveSettingsDebounced();
  }
}

export function useFormFillWorldbookConfig(getConfig?: WorldbookSourceConfigReader) {
  const reader: WorldbookSourceConfigReader = getConfig ?? readDefaultWorldbookConfig;
  const source = ref<FormFillWorldbookSource>('character');
  const manualSelection = ref<string[]>([]);
  const manualBook = computed<string>(() => manualSelection.value[0] || '');

  function refreshFromSettings(): void {
    const cfg = reader();
    source.value = cfg.source === 'manual' ? 'manual' : (cfg.source === 'active' ? 'active' : 'character');
    const normalized = normalizeSelection(cfg.manualSelection);
    cfg.manualSelection = normalized;
    manualSelection.value = [...normalized];
  }

  function setSource(next: FormFillWorldbookSource): void {
    const previous = source.value;
    if (getConfig) {
      const cfg = getConfig();
      cfg.source = next;
      saveCustomConfigIfNeeded(getConfig, cfg);
    } else {
      void persistDefaultWorldbookConfig(current => ({ ...current, source: next })).then(ok => {
        if (!ok && source.value === next) {
          source.value = previous;
        }
      });
    }
    source.value = next;
  }

  function setManualSelection(names: string[]): void {
    const next = normalizeSelection(names);
    const previousSource = source.value;
    const previousSelection = manualSelection.value.slice();
    if (getConfig) {
      const cfg = getConfig();
      cfg.source = 'manual';
      cfg.manualSelection = next;
      saveCustomConfigIfNeeded(getConfig, cfg);
    } else {
      void persistDefaultWorldbookConfig(current => ({
        ...current,
        source: 'manual',
        manualSelection: next,
      })).then(ok => {
        if (!ok && manualSelection.value.join('\n') === next.join('\n')) {
          source.value = previousSource;
          manualSelection.value = previousSelection;
        }
      });
    }
    source.value = 'manual';
    manualSelection.value = [...next];
  }

  function toggleManualBook(name: string, checked: boolean): void {
    const trimmed = String(name || '').trim();
    if (!trimmed) return;
    const current = normalizeSelection(manualSelection.value);
    const next = checked
      ? (current.includes(trimmed) ? current : [...current, trimmed])
      : current.filter(item => item !== trimmed);
    setManualSelection(next);
  }

  async function resolveBookNames(): Promise<string[]> {
    const cfg = reader();
    if (cfg.source === 'manual') {
      return normalizeSelection(cfg.manualSelection);
    }
    const bridge = getUiBridge();
    if (!bridge) return [];
    const host = bridge.runtime.services.host;
    if (!host.isWorldbookAvailable()) return [];
    if (cfg.source === 'active') {
      try {
        const binding = await host.getCharacterWorldbookBinding();
        const names: string[] = [];
        if (binding.primary) names.push(binding.primary);
        if (binding.additional?.length) names.push(...binding.additional);
        return [...new Set(names.filter(Boolean))];
      } catch {
        return [];
      }
    }
    const names: string[] = [];
    try {
      const binding = await host.getCharacterWorldbookBinding();
      if (binding.primary) names.push(binding.primary);
      if (binding.additional?.length) names.push(...binding.additional);
    } catch {
      // Graceful fallback
    }
    return [...new Set(names.filter(Boolean))];
  }

  return {
    source,
    manualSelection,
    manualBook,
    refreshFromSettings,
    setSource,
    setManualSelection,
    toggleManualBook,
    resolveBookNames,
  };
}
