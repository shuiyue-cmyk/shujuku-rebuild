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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeTarget(value: unknown): string {
  const trimmed = String(value || '').trim();
  return trimmed || 'character';
}

function readInjectionTarget(): string {
  const cfg = readSectionFromSettings<unknown>(WORLDBOOK_CONFIG_SECTION_KEY, null);
  return isPlainRecord(cfg) ? normalizeTarget(cfg.injectionTarget) : 'character';
}

async function persistInjectionTarget(nextTarget: string): Promise<boolean> {
  return writeSectionToSettings<Record<string, unknown>>(
    WORLDBOOK_CONFIG_SECTION_KEY,
    current => ({ ...(isPlainRecord(current) ? current : {}), injectionTarget: nextTarget }),
    { injectionTarget: 'character' },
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
