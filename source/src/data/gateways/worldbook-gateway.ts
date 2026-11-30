
import { TavernHelper_API_ACU, SillyTavern_API_ACU } from '../../shared/host-api';
import { getCharLorebooks_ACU, getCurrentCharacterWorldbookBinding_ACU } from './character-gateway';
import { logWarn_ACU } from '../../shared/utils';
import { classifyLorebookReadError_ACU } from '../../shared/lorebook-read-error';
import { nativeToOldEntry_ACU } from '../../shared/host-compat/entry-format';


export function isWorldbookApiAvailable_ACU(): boolean {
    return !!(TavernHelper_API_ACU && typeof TavernHelper_API_ACU.getLorebookEntries === 'function');
}


const LOREBOOK_NAME_IGNORABLE_CHARS_ACU =
  /[\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF\uFE00-\uFE0F]|\uDB40[\uDD00-\uDDEF]/g;

export function normalizeLorebookNameForMatch_ACU(value: unknown): string {
    return String(value ?? '')
        .normalize('NFKC')
        .replace(LOREBOOK_NAME_IGNORABLE_CHARS_ACU, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function getLorebookListItemRawName_ACU(item: unknown): string {
    if (item && typeof item === 'object') return String((item as any).name ?? '');
    return String(item ?? '');
}

export function resolveLorebookNameFromList_ACU(requestedName: unknown, bookList: unknown): string | null {
    const requestedRaw = String(requestedName ?? '');
    const requested = requestedRaw.trim();
    if (!requested || !Array.isArray(bookList)) return null;
    const availableNames = bookList.map(getLorebookListItemRawName_ACU).filter(name => name.trim());
    if (availableNames.includes(requestedRaw)) return requestedRaw;
    const trimmedMatches = availableNames.filter(name => name.trim() === requested);
    if (trimmedMatches.length === 1) return trimmedMatches[0];
    if (trimmedMatches.length > 1) return null;

    const matchKey = normalizeLorebookNameForMatch_ACU(requested);
    if (!matchKey) return null;
    const normalizedMatches = availableNames.filter(name => normalizeLorebookNameForMatch_ACU(name) === matchKey);
    return normalizedMatches.length === 1 ? normalizedMatches[0] : null;
}

function normalizeLorebookEntryTextField_ACU(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

export function normalizeLorebookEntriesForRead_ACU(entries: unknown, bookName = ''): any[] {
    if (!Array.isArray(entries)) return [];
    const normalizedFields: Array<{ uid: unknown; field: 'comment' | 'name'; sourceType: string }> = [];
    const normalizedEntries = entries.map(entry => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
        const source = entry as Record<string, any>;
        const patch: Record<string, string> = {};
        for (const field of ['comment', 'name'] as const) {
            if (!(field in source) || typeof source[field] === 'string') continue;
            patch[field] = normalizeLorebookEntryTextField_ACU(source[field]);
            normalizedFields.push({ uid: source.uid, field, sourceType: typeof source[field] });
        }
        return Object.keys(patch).length > 0 ? { ...source, ...patch } : entry;
    });

    if (normalizedFields.length > 0) {
        logWarn_ACU('[WorldbookGateway] 已归一化宿主返回的非字符串世界书条目文本字段。', {
            phase: 'normalize_entry_text_field',
            bookName,
            normalizedFields,
        });
    }
    return normalizedEntries;
}

export async function getLorebookEntries_ACU(bookName: string): Promise<any[]> {
    if (!TavernHelper_API_ACU || typeof TavernHelper_API_ACU.getLorebookEntries !== 'function') {
        logWarn_ACU('[WorldbookGateway] getLorebookEntries 不可用，返回空数组');
        return [];
    }
    try {
        return normalizeLorebookEntriesForRead_ACU(await TavernHelper_API_ACU.getLorebookEntries(bookName), bookName);
    } catch (error) {
        if (!isLorebookNotFoundError_ACU(error)) throw error;
        let resolvedName: string | null = null;
        try {
            resolvedName = resolveLorebookNameFromList_ACU(bookName, await listLorebooks_ACU());
        } catch {
        }
        if (!resolvedName || resolvedName === bookName) throw error;
        logWarn_ACU('[WorldbookGateway] 世界书名称存在 Unicode 或不可见字符差异，使用宿主真实名称重试读取。', {
            phase: 'resolve_lorebook_name',
            requestedName: bookName,
            resolvedName,
        });
        try {
            return normalizeLorebookEntriesForRead_ACU(await TavernHelper_API_ACU.getLorebookEntries(resolvedName), resolvedName);
        } catch (retryError) {
            try {
                Object.defineProperties(error as object, {
                    lorebookResolvedName: { value: resolvedName, configurable: true },
                    lorebookRetryError: { value: retryError, configurable: true },
                });
            } catch {
                logWarn_ACU('[WorldbookGateway] 世界书真实名称重试失败，原始错误对象不可扩展。', {
                    phase: 'retry_resolved_lorebook_name',
                    requestedName: bookName,
                    resolvedName,
                    error: { category: 'read_failed' },
                });
            }
            throw error;
        }
    }
}

export function isLorebookNotFoundError_ACU(error: unknown): boolean {
    return classifyLorebookReadError_ACU(error) === 'lorebook_not_found';
}

export class WorldbookHostApiUnavailableError_ACU extends Error {
    readonly operation: 'get_entries' | 'set_entries' | 'delete_entries';
    constructor(operation: 'get_entries' | 'set_entries' | 'delete_entries') {
        super(`WorldbookHostApiUnavailable:${operation}`);
        this.name = 'WorldbookHostApiUnavailableError_ACU';
        this.operation = operation;
    }
}

function requireTavernHelperApi_ACU(operation: 'get_entries' | 'set_entries' | 'delete_entries', method: 'getLorebookEntries' | 'setLorebookEntries' | 'deleteLorebookEntries'): void {
    if (!TavernHelper_API_ACU || typeof TavernHelper_API_ACU[method] !== 'function') {
        throw new WorldbookHostApiUnavailableError_ACU(operation);
    }
}

export async function getLorebookEntriesRequired_ACU(bookName: string): Promise<any[]> {
    requireTavernHelperApi_ACU('get_entries', 'getLorebookEntries');
    try {
        return normalizeLorebookEntriesForRead_ACU(await TavernHelper_API_ACU.getLorebookEntries(bookName), bookName);
    } catch (error) {
        if (!isLorebookNotFoundError_ACU(error)) throw error;
        let resolvedName: string | null = null;
        try {
            resolvedName = resolveLorebookNameFromList_ACU(bookName, await listLorebooks_ACU());
        } catch {
        }
        if (!resolvedName || resolvedName === bookName) throw error;
        try {
            return normalizeLorebookEntriesForRead_ACU(await TavernHelper_API_ACU.getLorebookEntries(resolvedName), resolvedName);
        } catch (retryError) {
            try {
                Object.defineProperties(error as object, {
                    lorebookResolvedName: { value: resolvedName, configurable: true },
                    lorebookRetryError: { value: retryError, configurable: true },
                });
            } catch {
                logWarn_ACU('[WorldbookGateway] required 世界书真实名称重试失败，原始错误对象不可扩展。', {
                    phase: 'retry_resolved_lorebook_name',
                    requestedName: bookName,
                    resolvedName,
                    error: { category: 'read_failed' },
                });
            }
            throw error;
        }
    }
}

export async function setLorebookEntriesRequired_ACU(bookName: string, entries: any[]): Promise<void> {
    requireTavernHelperApi_ACU('set_entries', 'setLorebookEntries');
    await TavernHelper_API_ACU.setLorebookEntries(bookName, entries);
}

export async function deleteLorebookEntriesRequired_ACU(bookName: string, uids: any[]): Promise<void> {
    requireTavernHelperApi_ACU('delete_entries', 'deleteLorebookEntries');
    await TavernHelper_API_ACU.deleteLorebookEntries(bookName, uids);
}

export async function setLorebookEntries_ACU(bookName: string, entries: any[]): Promise<void> {
    if (!TavernHelper_API_ACU || typeof TavernHelper_API_ACU.setLorebookEntries !== 'function') {
        logWarn_ACU('[WorldbookGateway] setLorebookEntries 不可用，跳过');
        return;
    }
    await TavernHelper_API_ACU.setLorebookEntries(bookName, entries);
}

export async function createLorebookEntries_ACU(bookName: string, entries: any[]): Promise<void> {
    if (!TavernHelper_API_ACU || typeof TavernHelper_API_ACU.createLorebookEntries !== 'function') {
        logWarn_ACU('[WorldbookGateway] createLorebookEntries 不可用，跳过');
        return;
    }
    await TavernHelper_API_ACU.createLorebookEntries(bookName, entries);
}

export async function deleteLorebookEntries_ACU(bookName: string, uids: any[]): Promise<void> {
    if (!TavernHelper_API_ACU || typeof TavernHelper_API_ACU.deleteLorebookEntries !== 'function') {
        logWarn_ACU('[WorldbookGateway] deleteLorebookEntries 不可用，跳过');
        return;
    }
    await TavernHelper_API_ACU.deleteLorebookEntries(bookName, uids);
}


export async function listLorebooks_ACU(): Promise<string[]> {
    if (TavernHelper_API_ACU && typeof TavernHelper_API_ACU.getLorebooks === 'function') {
        return await TavernHelper_API_ACU.getLorebooks();
    }
    if (SillyTavern_API_ACU && typeof SillyTavern_API_ACU.getWorldBooks === 'function') {
        return await SillyTavern_API_ACU.getWorldBooks();
    }
    try {
        const nativeNames = (SillyTavern_API_ACU as any)?.getWorldInfoNames?.();
        if (Array.isArray(nativeNames)) {
            return nativeNames.map((name: unknown) => String(name));
        }
    } catch (error) {
        logWarn_ACU('[WorldbookGateway] 原生 getWorldInfoNames 调用失败，世界书列表降级为空');
    }
    logWarn_ACU('[WorldbookGateway] listLorebooks 不可用，返回空数组');
    return [];
}

export async function getWorldBooks_ACU(): Promise<string[]> {
    if (SillyTavern_API_ACU && typeof SillyTavern_API_ACU.getWorldBooks === 'function') {
        return await SillyTavern_API_ACU.getWorldBooks();
    }
    logWarn_ACU('[WorldbookGateway] getWorldBooks 不可用，返回空数组');
    return [];
}

export async function getWorldBooksWithEntriesViaNative_ACU(bookNames: string[]): Promise<Array<{ name: string; entries: any[] }>> {
    const loadWorldInfo = (SillyTavern_API_ACU as any)?.loadWorldInfo;
    if (typeof loadWorldInfo !== 'function') {
        logWarn_ACU('[WorldbookGateway] 原生 loadWorldInfo 不可用，世界书条目无可用来源');
        return [];
    }
    const names = (Array.isArray(bookNames) ? bookNames : [])
        .map(name => String(name ?? ''))
        .filter(name => name !== '');
    const books: Array<{ name: string; entries: any[] }> = [];
    for (const name of [...new Set(names)]) {
        try {
            const data = await loadWorldInfo(name);
            const entriesDict = data?.entries;
            if (!entriesDict || typeof entriesDict !== 'object') continue;
            books.push({
                name,
                entries: Object.keys(entriesDict).map(uid => nativeToOldEntry_ACU({ uid, ...entriesDict[uid] })),
            });
        } catch (error) {
            logWarn_ACU('[WorldbookGateway] 原生 loadWorldInfo 读取单本世界书失败，跳过该书。', {
                phase: 'native_load_worldbook',
                bookName: name,
                error: { category: 'read_failed' },
            });
        }
    }
    return books;
}


export function getActiveGlobalWorldbookNames_ACU(): string[] {
  const names: string[] = [];
  const push = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      const name = String(item ?? '').trim();
      if (name && !names.includes(name)) names.push(name);
    }
  };
  const g = globalThis as any;
  try { push(g?.selected_world_info); } catch {  }
  try { push(g?.world_info?.globalSelect); } catch {  }
  try { push(g?.world_info_settings?.world_info?.globalSelect); } catch {  }
  try { push(g?.power_user?.world_info?.globalSelect); } catch {  }
  try {
    const select: any = typeof document !== 'undefined' ? document.querySelector?.('#world_info') : null;
    if (select?.selectedOptions) {
      push(Array.from(select.selectedOptions).map((o: any) => o.textContent || o.label || o.value));
    }
  } catch {  }
  return [...new Set(names.filter(Boolean))];
}


const WORLD_INFO_MODULE_URL_ACU = '/scripts/' + 'world-info.js';

let worldInfoModulePromise_ACU: Promise<any> | null = null;

export function loadHostWorldInfoModule_ACU(): Promise<any> {
  if (!worldInfoModulePromise_ACU) {
    const loadModule = async (): Promise<any> => {
      try {
        return (await import(/* @vite-ignore */ WORLD_INFO_MODULE_URL_ACU)) ?? null;
      } catch (error) {
        worldInfoModulePromise_ACU = null;
        logWarn_ACU('[WorldbookGateway] 动态 import 宿主 world-info 模块失败，激活世界书宿主模块通道降级为空', error);
        return null;
      }
    };
    worldInfoModulePromise_ACU = loadModule();
  }
  return worldInfoModulePromise_ACU;
}

export function resetHostWorldInfoModuleCache_ACU(): void {
  worldInfoModulePromise_ACU = null;
}

export function collectActiveWorldbookNamesFromModule_ACU(mod: any): string[] {
  const names: string[] = [];
  const push = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      const name = String(item ?? '').trim();
      if (name && !names.includes(name)) names.push(name);
    }
  };
  if (!mod) return names;
  try { push(mod.selected_world_info); } catch {  }
  try { push(mod.getWorldInfoSettings?.()?.world_info?.globalSelect); } catch {  }
  return names;
}

export async function getActiveGlobalWorldbookNamesAsync_ACU(
  loadModule: () => Promise<any> = loadHostWorldInfoModule_ACU,
): Promise<string[]> {
  const names = getActiveGlobalWorldbookNames_ACU();
  const push = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      const name = String(item ?? '').trim();
      if (name && !names.includes(name)) names.push(name);
    }
  };
  try {
    push(collectActiveWorldbookNamesFromModule_ACU(await loadModule()));
  } catch {  }
  return names;
}

export async function getActiveWorldbookNamesForFill_ACU(
  worldInfoModuleLoader?: () => Promise<any>,
): Promise<string[]> {
  const names = await getActiveGlobalWorldbookNamesAsync_ACU(
    worldInfoModuleLoader ?? loadHostWorldInfoModule_ACU,
  );
  for (const fn of [(globalThis as any).getLorebookSettings, (globalThis as any).TavernHelper?.getLorebookSettings] as Array<(() => any) | undefined>) {
    if (typeof fn !== 'function') continue;
    try {
      const cfg = await Promise.resolve(fn());
      const list = cfg?.selected_global_lorebooks ?? cfg?.selected_world_info ?? [];
      if (Array.isArray(list)) {
        for (const item of list) {
          const n = String(item ?? '').trim();
          if (n && !names.includes(n)) names.push(n);
        }
      }
    } catch {  }
  }
  try {
    const charLorebooks = await getCharLorebooks_ACU({ type: 'all' });
    if (charLorebooks?.primary) {
      const p = String(charLorebooks.primary).trim();
      if (p && !names.includes(p)) names.push(p);
    }
    if (Array.isArray(charLorebooks?.additional)) {
      for (const b of charLorebooks.additional) {
        const n = String(b ?? '').trim();
        if (n && !names.includes(n)) names.push(n);
      }
    }
  } catch {  }
  return names;
}

export async function getCurrentCharPrimaryLorebook_ACU(): Promise<string | null> {
    if (!TavernHelper_API_ACU || typeof TavernHelper_API_ACU.getCurrentCharPrimaryLorebook !== 'function') {
        logWarn_ACU('[WorldbookGateway] getCurrentCharPrimaryLorebook 不可用，返回 null');
        return null;
    }
    return await TavernHelper_API_ACU.getCurrentCharPrimaryLorebook();
}

export { getCharLorebooks_ACU, getCurrentCharacterWorldbookBinding_ACU };
