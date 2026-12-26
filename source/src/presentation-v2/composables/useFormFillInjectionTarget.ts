/**
 * useFormFillInjectionTarget — 填表"注入目标世界书"（Component A，§4.2）
 *
 * 管理 worldbookConfig.injectionTarget。值为：
 *   - 'character'（写入角色卡主世界书；默认）
 *   - 一个具体的世界书名（写入指定世界书）
 *
 * Backed by `src/` (`services.worldbook`, `services.host`, `services.table`).
 * Zero legacy imports.
 */
import { computed, ref } from 'vue';
import {
  getCurrentChatId,
  getUiBridge,
  getUiLogger,
  readSectionFromSettings,
  writeSectionToSettings,
} from '../../ui-bridge/runtime-context';
import { useToastStore } from '../stores/toast-store';

const CLEANUP_SETTLE_DELAY_MS = 300;
const WORLDBOOK_CONFIG_SECTION_KEY = 'worldbookConfig';
const CHARACTER_SETTINGS_SECTION_KEY = 'characterSettings';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface CharacterIdentity {
  readonly candidates: readonly string[];
  readonly reliableCandidates: readonly string[];
  readonly canonicalKey: string;
  readonly chatId: string;
  readonly hasReliable: boolean;
}

/** See `useFormFillWorldbookConfig` — same candidate-key resolution. */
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
      chatId = typeof host.getChatId === 'function' ? String(host.getChatId() ?? '').trim() : getCurrentChatId();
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

function normalizeTarget(value: unknown): string {
  const trimmed = String(value || '').trim();
  return trimmed || 'character';
}

function readInjectionTarget(): string {
  // Per-character worldbook config wins; profile-wide config is the fallback.
  const identity = resolveCharacterIdentity();
  const perCharacter = pickPerCharacterWorldbookConfig(readCharacterSettingsRecord(), identity);
  const cfg = perCharacter ?? readProfileWideWorldbookConfig();
  return cfg ? normalizeTarget(cfg.injectionTarget) : 'character';
}

async function persistInjectionTarget(nextTarget: string): Promise<boolean> {
  const identity = resolveCharacterIdentity();
  const fallbackCfg = readProfileWideWorldbookConfig() ?? { injectionTarget: 'character' };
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
      entry['worldbookConfig'] = { ...currentCfg, injectionTarget: nextTarget };
      base[key] = entry;
      return base;
    },
    {},
  );
}

function readHiddenChronicleRowIds(): readonly string[] {
  const bridge = getUiBridge();
  const table = bridge?.runtime.services.table as unknown as {
    getHiddenChronicleRowIds?: () => readonly string[];
  } | undefined;
  try {
    return table?.getHiddenChronicleRowIds?.() ?? [];
  } catch {
    return [];
  }
}

async function waitForCleanupSettle(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, CLEANUP_SETTLE_DELAY_MS));
}

async function resolveLorebookName(targetSetting: string): Promise<string | null> {
  if (targetSetting === 'character') {
    const bridge = getUiBridge();
    if (!bridge || !bridge.runtime.services.host.isWorldbookAvailable()) return null;
    try {
      const binding = await bridge.runtime.services.host.getCharacterWorldbookBinding();
      return binding.primary ?? null;
    } catch {
      return null;
    }
  }
  return targetSetting || null;
}

export function useFormFillInjectionTarget() {
  const target = ref<string>('character');
  const switching = ref(false);
  const toast = useToastStore();

  function refreshFromSettings(): void {
    target.value = readInjectionTarget();
  }

  function setTarget(value: string): void {
    const next = normalizeTarget(value);
    const previous = target.value;
    target.value = next;
    void persistInjectionTarget(next).then(ok => {
      if (!ok) {
        target.value = previous;
        toast.error('注入目标保存失败，已恢复为保存前设置。', { muteable: false });
      }
    });
  }

  async function switchTarget(value: string): Promise<void> {
    const oldTargetSetting = readInjectionTarget();
    const newTargetSetting = normalizeTarget(value);
    if (oldTargetSetting === newTargetSetting) return;

    const bridge = getUiBridge();
    const logger = getUiLogger();
    switching.value = true;
    try {
      const oldLorebookName = await resolveLorebookName(oldTargetSetting);
      // 旧书清理失败不阻断切换，但必须如实告知旧条目可能残留
      let cleanupFailedBook = '';
      if (oldLorebookName && bridge) {
        toast.info(`正在从旧目标 [${oldLorebookName}] 中清除条目...`, { muteable: false });
        try {
          const isolationKey = bridge.runtime.services.settings.getActiveIsolationCode();
          await bridge.runtime.services.worldbook.deleteAllGeneratedEntries(oldLorebookName, isolationKey);
          await waitForCleanupSettle();
        } catch (e) {
          logger.error(`Failed to clean up old target ${oldLorebookName}:`, e);
          cleanupFailedBook = oldLorebookName;
        }
      } else {
        logger.warn('Old lorebook name could not be determined, skipping cleanup.');
      }

      const persisted = await persistInjectionTarget(newTargetSetting);
      if (!persisted) {
        target.value = oldTargetSetting;
        toast.error('数据注入目标保存失败，已恢复为保存前设置，旧目标条目未清理。', { muteable: false });
        return;
      }
      target.value = newTargetSetting;
      logger.debug(
        `Injection target changed from "${oldTargetSetting}" to "${newTargetSetting}" for char ${getCurrentChatId()}.`,
      );

      const catalog = bridge?.runtime.services.table.getCatalog() ?? null;
      if (catalog && bridge) {
        toast.info('正在向新目标注入条目...', { muteable: false });
        try {
          const newLorebookName = await resolveLorebookName(newTargetSetting);
          if (!newLorebookName) {
            throw new Error('未能解析到目标世界书');
          }
          const isolationKey = bridge.runtime.services.settings.getActiveIsolationCode();
          const syncOptions: { isolationKey: string } & { hiddenChronicleRowIds: readonly string[] } = {
            isolationKey,
            hiddenChronicleRowIds: readHiddenChronicleRowIds(),
          };
          const syncResult = await bridge.runtime.services.worldbook.syncCatalogToWorldbook(
            catalog,
            newLorebookName,
            syncOptions,
          );
          if (!syncResult.ok) {
            throw new Error(syncResult.skippedReason || '同步条目失败');
          }
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : '未知错误';
          logger.error('Failed to inject entries into new target:', e);
          toast.error(`数据注入目标已更新，但向新目标写入条目失败：${msg}。下次填表时会重新写入。`, { muteable: false });
          return;
        }
        if (cleanupFailedBook) {
          toast.warning(`数据注入目标已切换，但旧目标 [${cleanupFailedBook}] 的表格条目清理失败；若该世界书仍启用，提示词里可能出现两份表格数据，请手动清理。`, { muteable: false, durationMs: 8000 });
        } else {
          toast.success('数据注入目标已成功切换！', { muteable: false });
        }
      } else if (cleanupFailedBook) {
        toast.warning(`数据注入目标已更新，但旧目标 [${cleanupFailedBook}] 的表格条目清理失败，请手动清理。`, { muteable: false, durationMs: 8000 });
      } else {
        toast.warning('数据注入目标已更新，但当前无数据可注入。', { muteable: false });
      }
    } finally {
      switching.value = false;
    }
  }

  /** WorldbookSelector 用的 modelValue：'character' 或 bookName。 */
  const selectorValue = computed<string>(() => target.value || 'character');

  async function onSelectorChange(value: string): Promise<void> {
    await switchTarget(value);
  }

  /** 文案：当前注入目标的人类可读名。 */
  async function describeTarget(): Promise<string> {
    if (target.value === 'character') {
      const bridge = getUiBridge();
      if (!bridge || !bridge.runtime.services.host.isWorldbookAvailable()) {
        return '角色卡绑定世界书（当前未解析到角色卡）';
      }
      try {
        const binding = await bridge.runtime.services.host.getCharacterWorldbookBinding();
        return binding.primary
          ? `角色卡绑定世界书 · ${binding.primary}`
          : '角色卡绑定世界书（当前未解析到角色卡）';
      } catch {
        return '角色卡绑定世界书';
      }
    }
    return target.value || '（未选择）';
  }

  return {
    target,
    switching,
    selectorValue,
    refreshFromSettings,
    setTarget,
    switchTarget,
    onSelectorChange,
    describeTarget,
  };
}
