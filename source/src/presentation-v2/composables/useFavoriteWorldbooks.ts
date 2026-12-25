/**
 * 常用世界书面板：维护常用名单、显示各本 skill 化进度，把勾选的几本复制并挂到当前角色卡。
 *
 * Backed by `src/` (`services.host`, `services.settings`, `comment-meta`).
 * Zero legacy imports. Safe when `getUiBridge() === null`.
 */
import { computed, ref } from 'vue';
import { isDatabaseGeneratedEntry } from '../../domain/worldbook/comment-meta';
import {
  getUiBridge,
  readSectionFromSettings,
  writeSectionToSettings,
} from '../../ui-bridge/runtime-context';
import { useDialogStore } from '../stores/dialog-store';
import { useToastStore } from '../stores/toast-store';
import { parseUiSkillMetaFromComment } from './worldbook-entry-display';

export interface FavoriteWorldbookSkillStatus_ACU {
  bookName: string;
  exists: boolean;
  candidateCount: number;
  skilledCount: number;
}

export type FavoriteExistingCopyDecision_ACU = 'keep' | 'overwrite' | 'skip';

export interface FavoriteMountItemResult_ACU {
  sourceName: string;
  targetName: string;
  copy: 'created' | 'kept' | 'overwritten' | 'skipped' | 'failed';
  binding: 'bound' | 'already' | 'unavailable' | 'failed' | 'skipped';
  reason?: string;
}

const FAVORITE_WORLDBOOKS_SECTION_KEY = 'favoriteWorldbooks';

function normalizeBookNames(names: unknown): string[] {
  if (!Array.isArray(names)) return [];
  const out: string[] = [];
  for (const name of names) {
    const trimmed = String(name ?? '').trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

function readFavoriteNames(): string[] {
  const raw = readSectionFromSettings<unknown>(FAVORITE_WORLDBOOKS_SECTION_KEY, []);
  return normalizeBookNames(raw);
}

async function writeFavoriteNames(names: string[]): Promise<{ names: string[]; saved: boolean; error?: string }> {
  const normalized = normalizeBookNames(names);
  const bridge = getUiBridge();
  if (!bridge) {
    return { names: normalized, saved: false, error: '运行时未绑定' };
  }
  const ok = await writeSectionToSettings<string[]>(
    FAVORITE_WORLDBOOKS_SECTION_KEY,
    () => normalized,
    [],
  );
  return ok
    ? { names: normalized, saved: true }
    : { names: normalized, saved: false, error: '保存设置失败' };
}

export function useFavoriteWorldbooks(options: { skillifyBooks: (bookNames: string[]) => Promise<boolean> }) {
  const dialog = useDialogStore();
  const toast = useToastStore();

  const favorites = ref<string[]>([]);
  const statuses = ref<Record<string, FavoriteWorldbookSkillStatus_ACU>>({});
  const allNames = ref<string[]>([]);
  const characterName = ref('');
  const selected = ref<string[]>([]);
  const loading = ref(false);
  const mounting = ref(false);

  const addableNames = computed(() => allNames.value.filter(name => !favorites.value.includes(name)));
  const canMount = computed(() => !!characterName.value && !mounting.value);

  async function refreshStatus(bookName: string): Promise<void> {
    const bridge = getUiBridge();
    if (!bridge || !bridge.runtime.services.host.isWorldbookAvailable()) {
      statuses.value = {
        ...statuses.value,
        [bookName]: { bookName, exists: false, candidateCount: 0, skilledCount: 0 },
      };
      return;
    }
    try {
      const host = bridge.runtime.services.host;
      const resolved = await host.resolveRawWorldbookName(bookName);
      if (!resolved) {
        statuses.value = {
          ...statuses.value,
          [bookName]: { bookName, exists: false, candidateCount: 0, skilledCount: 0 },
        };
        return;
      }
      const entries = await host.getWorldbookEntries(resolved);
      let candidateCount = 0;
      let skilledCount = 0;
      for (const entry of entries) {
        if (isDatabaseGeneratedEntry(entry)) continue;
        if (!String(entry.content ?? '').trim()) continue;
        candidateCount += 1;
        if (parseUiSkillMetaFromComment(entry.comment)) {
          skilledCount += 1;
        }
      }
      statuses.value = {
        ...statuses.value,
        [bookName]: { bookName, exists: true, candidateCount, skilledCount },
      };
    } catch {
      statuses.value = {
        ...statuses.value,
        [bookName]: { bookName, exists: false, candidateCount: 0, skilledCount: 0 },
      };
    }
  }

  async function refresh(): Promise<void> {
    loading.value = true;
    try {
      const bridge = getUiBridge();
      favorites.value = readFavoriteNames();
      selected.value = selected.value.filter(name => favorites.value.includes(name));
      characterName.value = bridge?.runtime.services.host.getCurrentCharacter()?.name || '';
      if (bridge && bridge.runtime.services.host.isWorldbookAvailable()) {
        try {
          allNames.value = await bridge.runtime.services.host.listWorldbooks();
        } catch {
          allNames.value = [];
        }
      } else {
        allNames.value = [];
      }
      statuses.value = {};
      await Promise.all(favorites.value.map(refreshStatus));
    } finally {
      loading.value = false;
    }
  }

  async function add(bookName: string): Promise<void> {
    if (!bookName || favorites.value.includes(bookName)) return;
    const prev = favorites.value.slice();
    const result = await writeFavoriteNames([...favorites.value, bookName]);
    if (!result.saved) {
      favorites.value = prev;
      toast.error(`加入常用名单失败：${result.error || '保存设置失败'}`, { muteable: false });
      return;
    }
    favorites.value = result.names;
    await refreshStatus(bookName);
  }

  function remove(bookName: string): void {
    const prev = favorites.value.slice();
    const nextList = favorites.value.filter(name => name !== bookName);
    favorites.value = nextList;
    selected.value = selected.value.filter(name => name !== bookName);
    const nextStatuses = { ...statuses.value };
    delete nextStatuses[bookName];
    statuses.value = nextStatuses;
    void writeFavoriteNames(nextList).then((result) => {
      if (!result.saved) {
        favorites.value = prev;
        toast.error(`移出常用名单失败：${result.error || '保存设置失败'}`, { muteable: false });
      }
    });
  }

  function toggleSelected(bookName: string, checked: boolean): void {
    const rest = selected.value.filter(name => name !== bookName);
    selected.value = checked ? [...rest, bookName] : rest;
  }

  async function resolveExisting(targetName: string, sourceName: string): Promise<FavoriteExistingCopyDecision_ACU> {
    const choice = await dialog.choose<FavoriteExistingCopyDecision_ACU>({
      title: '副本已存在',
      message: `这张角色卡已经有「${targetName}」（来自常用世界书「${sourceName}」）。要怎么处理？`,
      actions: [
        { value: 'keep', label: '保留副本，只确保挂上', variant: 'primary' },
        { value: 'overwrite', label: '用常用书覆盖（副本里的改动会丢失）', variant: 'danger' },
        { value: 'skip', label: '跳过这本' },
      ],
      cancelLabel: '跳过这本',
    });
    return choice || 'skip';
  }

  function describeItem(item: FavoriteMountItemResult_ACU): string {
    if (item.copy === 'failed') return `「${item.sourceName}」没有复制：${item.reason || '未知错误'}`;
    if (item.binding === 'unavailable') return `「${item.targetName}」已建好，但没能自动挂到角色卡，请在酒馆里手动把它加为附加世界书。`;
    if (item.binding === 'failed') return `「${item.targetName}」已建好，挂到角色卡时出错：${item.reason || '未知错误'}，请手动挂载。`;
    return '';
  }

  async function mountSelected(enableTakeover?: (bookNames: string[]) => Promise<boolean>): Promise<boolean> {
    const bridge = getUiBridge();
    if (!canMount.value || selected.value.length === 0 || !bridge) return false;
    const host = bridge.runtime.services.host;
    const character = host.getCurrentCharacter();
    if (!character) return false;
    mounting.value = true;
    try {
      const ordered = favorites.value.filter(name => selected.value.includes(name));
      const bindingInfo = await host.getCharacterWorldbookBinding().catch((): { primary: string | null; additional: readonly string[] } => ({ primary: null, additional: [] }));
      const attached = new Set([
        ...(bindingInfo.primary ? [bindingInfo.primary] : []),
        ...bindingInfo.additional,
      ]);
      const available = new Set(await host.listWorldbooks().catch((): string[] => []));
      const results: FavoriteMountItemResult_ACU[] = [];

      for (const sourceName of ordered) {
        const targetName = `${character.name} - ${sourceName}`;
        let copy: FavoriteMountItemResult_ACU['copy'] = 'created';
        let binding: FavoriteMountItemResult_ACU['binding'] = 'unavailable';

        if (available.has(targetName)) {
          const decision = await resolveExisting(targetName, sourceName);
          if (decision === 'skip') {
            results.push({ sourceName, targetName, copy: 'skipped', binding: 'skipped' });
            continue;
          }
          if (decision === 'overwrite') {
            const entries = await host.getWorldbookEntries(sourceName);
            await host.setWorldbookEntries(targetName, entries);
            copy = 'overwritten';
          } else {
            copy = 'kept';
          }
        } else {
          if (typeof host.createWorldbook !== 'function') {
            results.push({
              sourceName,
              targetName,
              copy: 'failed',
              binding: 'unavailable',
              reason: '当前运行时暂不支持自动复制并挂载世界书',
            });
            continue;
          }
          const sourceEntries = await host.getWorldbookEntries(sourceName);
          const created = await host.createWorldbook(targetName, sourceEntries);
          if (!created) {
            results.push({
              sourceName,
              targetName,
              copy: 'failed',
              binding: 'skipped',
              reason: '创建副本世界书失败',
            });
            continue;
          }
          copy = 'created';
        }

        if (attached.has(targetName)) {
          binding = 'already';
        } else if (typeof host.bindWorldbookToCharacter === 'function') {
          try {
            const ok = await host.bindWorldbookToCharacter(targetName);
            binding = ok ? 'bound' : 'unavailable';
            if (ok) {
              attached.add(targetName);
            }
          } catch (bindError: unknown) {
            binding = 'failed';
            results.push({
              sourceName,
              targetName,
              copy,
              binding,
              reason: bindError instanceof Error ? bindError.message : String(bindError),
            });
            continue;
          }
        }
        results.push({ sourceName, targetName, copy, binding });
      }

      const mounted = results.filter(item => item.binding === 'bound' || item.binding === 'already');
      const problems = results.map(describeItem).filter(Boolean);
      if (mounted.length > 0) {
        toast.success(`已挂到「${character.name}」：${mounted.map(item => item.targetName).join('、')}`, { muteable: false });
      }
      if (problems.length > 0) toast.warning(problems.join('\n'), { muteable: false });
      if (mounted.length === 0 && problems.length === 0) toast.info('没有挂载任何世界书（都已跳过）。', { muteable: false });
      selected.value = [];
      if (enableTakeover && mounted.length > 0) {
        const current = host.getCurrentCharacter();
        if (current?.id !== character.id || current?.name !== character.name) {
          toast.warning('世界书已挂载。当前角色卡已切换，请切回原角色卡启用 Agent 接管。', { muteable: false });
        } else {
          try {
            await enableTakeover(mounted.map(item => item.targetName));
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            toast.warning(`世界书已挂载，启用 Agent 接管时出错：${reason}`, { muteable: false });
          }
        }
      }
      try {
        allNames.value = await host.listWorldbooks();
      } catch {
        // 列表刷新失败不影响结果
      }
      return mounted.length > 0;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : '未知错误';
      toast.error(`挂载常用世界书失败：${msg}`, { muteable: false });
      return false;
    } finally {
      mounting.value = false;
    }
  }

  async function skillify(bookName: string): Promise<void> {
    await options.skillifyBooks([bookName]);
    await refreshStatus(bookName);
  }

  return {
    favorites,
    statuses,
    allNames,
    addableNames,
    characterName,
    selected,
    loading,
    mounting,
    canMount,
    refresh,
    add,
    remove,
    toggleSelected,
    mountSelected,
    skillify,
  };
}
