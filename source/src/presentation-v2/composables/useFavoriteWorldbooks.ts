/**
 * 常用世界书面板：维护常用名单、显示各本 skill 化进度，把勾选的几本复制并挂到当前角色卡。
 *
 * Backed by `src/` (`services.host`, `services.settings`, `comment-meta`).
 * Zero legacy imports. Safe when `getUiBridge() === null`.
 */
import { computed, ref } from 'vue';
import type { WorldbookEntryRecord } from '../../core/contracts';
import {
  isDatabaseGeneratedEntry,
  isProtectedAgentEntry,
  parseTakeoverMeta,
  stripIsolationPrefix,
  stripTakeoverMetaLoose,
} from '../../domain/worldbook/comment-meta';
import {
  getUiBridge,
  readSectionFromSettings,
  writeSectionToSettings,
} from '../../ui-bridge/runtime-context';
import { useDialogStore } from '../stores/dialog-store';
import { useToastStore } from '../stores/toast-store';
import {
  readAgentSnapshotFromSettings,
  resolveUiSkillMetaForEntry,
} from './worldbook-entry-display';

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
/** Pre-rewrite top-level settings key (`agentFavoriteWorldbooks`). */
const LEGACY_FAVORITE_WORLDBOOKS_SECTION_KEY = 'agentFavoriteWorldbooks';

/**
 * TT stores worldbooks by filename, so mount-copy names must not contain
 * path/reserved characters. Restores the `d681465c` baseline sanitiser:
 * `[\\/:*?"<>|]` and control chars become `_`, trailing dots/spaces trim.
 */
export function sanitizeFavoriteWorldbookNamePart(name: string): string {
  return String(name ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .trim()
    .replace(/[. ]+$/, '');
}

/** Baseline mount-copy naming: `${sanitize(source)}-${sanitize(character)}`. */
export function buildMountedFavoriteWorldbookName(sourceName: string, characterName: string): string {
  const source = sanitizeFavoriteWorldbookNamePart(sourceName) || 'worldbook';
  const character = sanitizeFavoriteWorldbookNamePart(characterName) || 'character';
  return `${source}-${character}`;
}

/** The reversed, unsanitised naming an earlier rewrite build produced. */
function buildLegacyReversedMountedName(sourceName: string, characterName: string): string {
  return `${characterName} - ${sourceName}`;
}

/** Character-first naming (`${character}-${source}`) used by older master builds (PW-37). */
export function buildCharacterFirstFavoriteWorldbookName(sourceName: string, characterName: string): string {
  const source = sanitizeFavoriteWorldbookNamePart(sourceName) || 'worldbook';
  const character = sanitizeFavoriteWorldbookNamePart(characterName) || 'character';
  return `${character}-${source}`;
}

/**
 * Finds an already-created mount copy for `(source, character)` under any
 * historic naming (PW-37): `${book}-${char}` and `${char}-${book}`, each
 * sanitised, raw, and spaced — so upgraded users are offered
 * keep/overwrite instead of being given a duplicate copy.
 */
export function findExistingFavoriteCopyName(
  availableNames: Iterable<string>,
  sourceName: string,
  characterName: string,
): string | undefined {
  const available = [...availableNames].map(name => String(name));
  const exact = new Set(available);
  const candidates = [
    buildMountedFavoriteWorldbookName(sourceName, characterName),
    buildCharacterFirstFavoriteWorldbookName(sourceName, characterName),
    `${sourceName}-${characterName}`,
    `${characterName}-${sourceName}`,
    buildLegacyReversedMountedName(sourceName, characterName),
    `${sourceName} - ${characterName}`,
    `${sanitizeFavoriteWorldbookNamePart(sourceName)} - ${sanitizeFavoriteWorldbookNamePart(characterName)}`,
    `${sanitizeFavoriteWorldbookNamePart(characterName)} - ${sanitizeFavoriteWorldbookNamePart(sourceName)}`,
  ];
  for (const candidate of candidates) {
    if (exact.has(candidate)) return candidate;
  }
  const trimmedAvailable = new Map(available.map(name => [name.trim(), name]));
  for (const candidate of candidates) {
    const hit = trimmedAvailable.get(candidate.trim());
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** Alias kept for call-site readability. */
export const resolveExistingFavoriteCopyName = findExistingFavoriteCopyName;
/** Alias kept for call-site readability. */
export const findMountedFavoriteCopyName = findExistingFavoriteCopyName;

function isRuntimeStateEntryForFavoriteCopy(entry: WorldbookEntryRecord): boolean {
  if (isDatabaseGeneratedEntry(entry) || isProtectedAgentEntry(entry)) return true;
  const { baseComment } = stripIsolationPrefix(String(entry.comment ?? '').trim());
  return baseComment.startsWith('TavernDB-ACU-');
}

/** Minimal snapshot record shape needed to restore a copy (PW-37). */
export interface FavoriteCopySnapshotEntry_ACU {
  readonly uid: number | string;
  readonly previousEnabled?: boolean;
  readonly previousType?: string;
  readonly previousKeys?: readonly string[];
  readonly takeoverStatus?: string;
  readonly [key: string]: unknown;
}

/**
 * Snapshot input for `buildFavoriteCopyEntries`: the source book's snapshot
 * entry list, a `{book: entries[]}` snapshot-books map, a
 * `{snapshotEntries}`/`{books}` wrapper, or a uid-keyed map.
 */
export type FavoriteCopySnapshotInput_ACU =
  | readonly FavoriteCopySnapshotEntry_ACU[]
  | Readonly<Record<string, readonly FavoriteCopySnapshotEntry_ACU[]>>
  | { readonly snapshotEntries?: readonly FavoriteCopySnapshotEntry_ACU[] }
  | { readonly books?: Readonly<Record<string, readonly FavoriteCopySnapshotEntry_ACU[]>> }
  | ReadonlyMap<string, FavoriteCopySnapshotEntry_ACU>;

function favoriteSnapshotByUid(
  input: FavoriteCopySnapshotInput_ACU | undefined,
): Map<string, FavoriteCopySnapshotEntry_ACU> {
  const byUid = new Map<string, FavoriteCopySnapshotEntry_ACU>();
  if (!input) return byUid;
  const addAll = (entries: readonly FavoriteCopySnapshotEntry_ACU[]): void => {
    for (const entry of entries) {
      if (entry && (typeof entry.uid === 'number' || typeof entry.uid === 'string')) {
        byUid.set(String(entry.uid), entry);
      }
    }
  };
  if (input instanceof Map) {
    for (const entry of input.values()) addAll([entry]);
    return byUid;
  }
  if (Array.isArray(input)) {
    addAll(input);
    return byUid;
  }
  const record = input as unknown as Record<string, unknown>;
  if (Array.isArray(record['snapshotEntries'])) {
    addAll(record['snapshotEntries'] as FavoriteCopySnapshotEntry_ACU[]);
    return byUid;
  }
  const booksRaw = record['books'];
  const booksRecord = booksRaw && typeof booksRaw === 'object' && !Array.isArray(booksRaw)
    ? booksRaw as Record<string, unknown>
    : record;
  for (const entriesRaw of Object.values(booksRecord)) {
    if (Array.isArray(entriesRaw)) addAll(entriesRaw as FavoriteCopySnapshotEntry_ACU[]);
  }
  return byUid;
}

/**
 * Builds a clean mount copy of a source book: DB-generated and internal
 * Agent state entries are dropped, and taken-over entries are restored to
 * their pre-takeover baseline (enabled/constant/type/keys) with the
 * takeover meta stripped — so a copy made from a book under takeover is a
 * live book, not a permanently disabled residue.
 *
 * PW-37: baseline restoration consults the settings sidecar snapshot
 * (`agentWorldbookControlSnapshot`) in addition to legacy comment-embedded
 * takeover meta — new takeovers clean the comment, so the snapshot is the
 * only remaining record of the pre-takeover state.
 */
export function buildFavoriteCopyEntries(
  sourceEntries: readonly WorldbookEntryRecord[],
  snapshotInput?: FavoriteCopySnapshotInput_ACU,
): WorldbookEntryRecord[] {
  const snapshotByUid = favoriteSnapshotByUid(snapshotInput);
  const out: WorldbookEntryRecord[] = [];
  for (const entry of sourceEntries) {
    if (isRuntimeStateEntryForFavoriteCopy(entry)) continue;
    const copy: WorldbookEntryRecord = {
      ...entry,
      keys: Array.isArray(entry.keys) ? entry.keys.slice() : [],
      secondaryKeys: Array.isArray(entry.secondaryKeys) ? entry.secondaryKeys.slice() : [],
      ...(entry.raw ? { raw: { ...entry.raw } } : {}),
    };
    const parsed = parseTakeoverMeta(copy.comment);
    if (parsed.meta) {
      const meta = parsed.meta;
      copy.comment = stripTakeoverMetaLoose(copy.comment);
      copy.enabled = meta.originalEnabled;
      copy.keys = meta.originalKeys.slice();
      const originalType = (meta.originalType ?? '').trim().toLowerCase();
      if (originalType) {
        copy.constant = originalType === 'constant';
        copy.selective = originalType === 'selective';
        if (originalType === 'vectorized') {
          copy.raw = { ...(copy.raw ?? {}), type: 'vectorized' };
        }
      } else {
        copy.constant = meta.originalConstant;
      }
    } else {
      if (parsed.unsupportedVersion) {
        copy.comment = stripTakeoverMetaLoose(copy.comment);
      }
      // Sidecar snapshot restore (PW-37): only while the live entry still
      // looks taken over (disabled, or greenlit enabled+constant) and the
      // record is not a never-applied pending one.
      const snap = snapshotByUid.get(String(copy.uid));
      if (
        snap
        && snap.takeoverStatus !== 'pending'
        && (copy.enabled === false || copy.constant === true)
      ) {
        copy.enabled = snap.previousEnabled !== false;
        if (Array.isArray(snap.previousKeys)) {
          copy.keys = snap.previousKeys.map(key => String(key));
        }
        const previousType = typeof snap.previousType === 'string' ? snap.previousType.trim().toLowerCase() : '';
        if (previousType) {
          copy.constant = previousType === 'constant';
          copy.selective = previousType === 'selective';
          if (previousType === 'vectorized') {
            copy.raw = { ...(copy.raw ?? {}), type: 'vectorized' };
          }
        }
      }
    }
    out.push(copy);
  }
  return out;
}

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
  const names = normalizeBookNames(raw);
  if (names.length > 0) return names;
  // Upgrade path: pre-rewrite builds stored the list under the top-level
  // `agentFavoriteWorldbooks` settings key.
  return normalizeBookNames(
    readSectionFromSettings<unknown>(LEGACY_FAVORITE_WORLDBOOKS_SECTION_KEY, []),
  );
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
        if (isRuntimeStateEntryForFavoriteCopy(entry)) continue;
        if (!String(entry.content ?? '').trim()) continue;
        candidateCount += 1;
        // PW-34: Skill meta lives in the settings sidecar
        // (`agentWorldbookSkillMetas`) for new entries — counting only
        // comment-embedded blocks made skilledCount permanently 0.
        if (
          resolveUiSkillMetaForEntry(resolved, entry)
          ?? resolveUiSkillMetaForEntry(bookName, entry)
        ) {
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

  async function refresh(options?: { refreshStatuses?: boolean }): Promise<void> {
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
      if (options?.refreshStatuses === false) {
        // Chat-switch light refresh: re-reading every favorite book in full
        // on each chat change stalls large books. Keep the last computed
        // statuses (pruned to the current favorite list) instead.
        const kept: Record<string, FavoriteWorldbookSkillStatus_ACU> = {};
        for (const name of favorites.value) {
          const status = statuses.value[name];
          if (status) kept[name] = status;
        }
        statuses.value = kept;
        return;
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
    if (item.binding === 'unavailable') return `「${item.targetName}」已建好，但没能自动挂到角色卡，请在酒馆里手动把它加为附加世界书。${item.reason ? `（${item.reason}）` : ''}`;
    if (item.binding === 'failed') return `「${item.targetName}」已建好，挂到角色卡时出错：${item.reason || '未知错误'}，请手动挂载。`;
    return '';
  }

  function isSameCharacter(character: { id: string; name: string }): boolean {
    const bridge = getUiBridge();
    const current = bridge?.runtime.services.host.getCurrentCharacter();
    return !!current && current.id === character.id && current.name === character.name;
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
        // Baseline naming: `${sanitize(source)}-${sanitize(character)}`.
        const targetName = buildMountedFavoriteWorldbookName(sourceName, character.name);
        // PW-37: recognise copies under BOTH historic orders
        // (`${char}-${book}` master naming and `${book}-${char}`), raw and
        // spaced variants — upgrading users must never get a duplicate.
        const existingName = findExistingFavoriteCopyName(available, sourceName, character.name);
        let effectiveTargetName = targetName;
        let copy: FavoriteMountItemResult_ACU['copy'] = 'created';
        let binding: FavoriteMountItemResult_ACU['binding'] = 'unavailable';

        const loadCleanSourceEntries = async (): Promise<WorldbookEntryRecord[] | null> => {
          const resolvedSource = await host.resolveRawWorldbookName(sourceName);
          if (!resolvedSource) return null;
          const sourceEntries = await host.getWorldbookEntries(resolvedSource);
          // PW-37: restore pre-takeover state from the sidecar snapshot too
          // (new takeovers leave clean comments, so legacy meta alone is
          // not enough — the copy would otherwise stay all-disabled).
          const snapshot = readAgentSnapshotFromSettings();
          const snapshotEntries = snapshot.books[resolvedSource] ?? snapshot.books[sourceName]
            ?? snapshot.books[resolvedSource.trim()] ?? snapshot.books[sourceName.trim()] ?? [];
          return buildFavoriteCopyEntries(sourceEntries, snapshotEntries);
        };

        if (existingName) {
          effectiveTargetName = existingName;
          const decision = await resolveExisting(existingName, sourceName);
          if (decision === 'skip') {
            results.push({ sourceName, targetName: existingName, copy: 'skipped', binding: 'skipped' });
            continue;
          }
          if (decision === 'overwrite') {
            const cleaned = await loadCleanSourceEntries();
            if (cleaned === null) {
              results.push({
                sourceName,
                targetName: existingName,
                copy: 'failed',
                binding: 'skipped',
                reason: `找不到常用世界书「${sourceName}」，它可能已被删除或改名。`,
              });
              continue;
            }
            // Full-replace semantics: drop target-only stale entries first,
            // then upsert the cleaned source — never leave deleted source
            // entries behind in the copy.
            const existingEntries = await host.getWorldbookEntries(existingName).catch((): WorldbookEntryRecord[] => []);
            const cleanedUids = new Set(cleaned.map(entry => String(entry.uid)));
            const staleUids = existingEntries
              .map(entry => entry.uid)
              .filter(uid => !cleanedUids.has(String(uid)));
            if (staleUids.length > 0) {
              const deleted = await host.deleteWorldbookEntries(existingName, staleUids);
              if (!deleted) {
                results.push({
                  sourceName,
                  targetName: existingName,
                  copy: 'failed',
                  binding: 'skipped',
                  reason: '删除副本中已失效的旧条目失败',
                });
                continue;
              }
            }
            // TavernHelper's `setLorebookEntries` only updates entries whose
            // UID already exists in the target book — newly added source
            // entries would be silently dropped if sent through it. Partition
            // against the target copy's UIDs: existing -> set, new -> create.
            const existingUidSet = new Set(existingEntries.map(entry => String(entry.uid)));
            const toUpdate = cleaned.filter(entry => existingUidSet.has(String(entry.uid)));
            const toCreate = cleaned.filter(entry => !existingUidSet.has(String(entry.uid)));
            if (toUpdate.length > 0) {
              const saved = await host.setWorldbookEntries(existingName, toUpdate);
              if (!saved) {
                results.push({
                  sourceName,
                  targetName: existingName,
                  copy: 'failed',
                  binding: 'skipped',
                  reason: '覆盖副本世界书失败',
                });
                continue;
              }
            }
            if (toCreate.length > 0) {
              const createdEntries = await host.createWorldbookEntries(existingName, toCreate);
              if (!createdEntries) {
                results.push({
                  sourceName,
                  targetName: existingName,
                  copy: 'failed',
                  binding: 'skipped',
                  reason: '覆盖副本世界书失败',
                });
                continue;
              }
            }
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
          const cleaned = await loadCleanSourceEntries();
          if (cleaned === null) {
            results.push({
              sourceName,
              targetName,
              copy: 'failed',
              binding: 'skipped',
              reason: `找不到常用世界书「${sourceName}」，它可能已被删除或改名。`,
            });
            continue;
          }
          const created = await host.createWorldbook(targetName, cleaned);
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
          available.add(targetName);
          copy = 'created';
        }

        if (attached.has(effectiveTargetName)) {
          binding = 'already';
        } else if (typeof host.bindWorldbookToCharacter === 'function') {
          // The confirm dialogs above give the user time to switch cards;
          // never bind into a different character than the one captured.
          if (!isSameCharacter(character)) {
            results.push({
              sourceName,
              targetName: effectiveTargetName,
              copy,
              binding: 'unavailable',
              reason: '角色卡已切换，未自动挂载',
            });
            continue;
          }
          try {
            const ok = await host.bindWorldbookToCharacter(effectiveTargetName);
            binding = ok ? 'bound' : 'unavailable';
            if (ok) {
              attached.add(effectiveTargetName);
            }
          } catch (bindError: unknown) {
            binding = 'failed';
            results.push({
              sourceName,
              targetName: effectiveTargetName,
              copy,
              binding,
              reason: bindError instanceof Error ? bindError.message : String(bindError),
            });
            continue;
          }
        }
        results.push({ sourceName, targetName: effectiveTargetName, copy, binding });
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
