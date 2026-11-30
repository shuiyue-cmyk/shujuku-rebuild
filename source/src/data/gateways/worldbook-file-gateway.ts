import { SillyTavern_API_ACU, TavernHelper_API_ACU } from '../../shared/host-api';
import { getHostWindow } from '../../shared/runtime-env';
import { loadVerifiedHostWorldInfoModule_ACU } from '../../shared/host-compat/host-world-info-module';
import { listLorebooks_ACU } from './worldbook-gateway';
import type { NativeStBackend_ACU, WorldbookContentReplacement_ACU } from '../../shared/host-compat/native-st-backend';

export interface CurrentSingleCharacter_ACU {
    name: string;
    avatar: string;
}

export type AuxWorldbookBindResult_ACU = 'bound' | 'already' | 'unavailable';

function context_ACU(): any {
    return SillyTavern_API_ACU as any;
}

export function getCurrentSingleCharacter_ACU(): CurrentSingleCharacter_ACU | null {
    const ctx = context_ACU();
    if (!ctx || (ctx.groupId !== undefined && ctx.groupId !== null && ctx.groupId !== '')) return null;
    const character = Array.isArray(ctx.characters) ? ctx.characters[Number(ctx.characterId)] : null;
    const name = typeof character?.name === 'string' ? character.name.trim() : '';
    const avatar = typeof character?.avatar === 'string' ? character.avatar : '';
    return name && avatar ? { name, avatar } : null;
}

export async function listWorldbookNamesLive_ACU(): Promise<string[]> {
    const live = context_ACU()?.getWorldInfoNames?.();
    if (Array.isArray(live)) return live.map((name: unknown) => String(name));
    return listLorebooks_ACU();
}

export async function loadWorldbookFile_ACU(name: string): Promise<Record<string, any> | null> {
    const ctx = context_ACU();
    if (typeof ctx?.loadWorldInfo !== 'function') throw new Error('宿主不支持读取整本世界书。');
    const data = await ctx.loadWorldInfo(name);
    return data && typeof data === 'object' ? data : null;
}

export async function replaceWorldbookContentsIfUnchanged_ACU(
    name: string, replacements: readonly WorldbookContentReplacement_ACU[],
): Promise<void> {
    const api = TavernHelper_API_ACU as (typeof TavernHelper_API_ACU
        & Partial<Pick<NativeStBackend_ACU, 'replaceWorldbookContentsIfUnchanged'>>);
    if (typeof api?.replaceWorldbookContentsIfUnchanged !== 'function') {
        throw new Error('当前酒馆不支持安全替换世界书条目。');
    }
    await api.replaceWorldbookContentsIfUnchanged(name, replacements);
}

export async function saveWorldbookFile_ACU(name: string, data: Record<string, any>): Promise<void> {
    const ctx = context_ACU();
    if (typeof ctx?.saveWorldInfo !== 'function') throw new Error('宿主不支持写入整本世界书。');
    await ctx.saveWorldInfo(name, data, true);
    if (typeof ctx.updateWorldInfoList === 'function') await ctx.updateWorldInfoList();
}

export async function addAuxWorldbookToCurrentCharacter_ACU(
    character: CurrentSingleCharacter_ACU,
    bookName: string,
): Promise<AuxWorldbookBindResult_ACU> {
    const helper: any = (getHostWindow() as any)?.TavernHelper;
    if (helper && typeof helper.rebindCharWorldbooks === 'function' && typeof helper.getCharWorldbookNames === 'function') {
        const isSameCharacter = (): boolean => {
            const currentCharacter = getCurrentSingleCharacter_ACU();
            return !!currentCharacter
                && currentCharacter.avatar === character.avatar
                && currentCharacter.name === character.name;
        };
        if (!isSameCharacter()) return 'unavailable';
        const current = await helper.getCharWorldbookNames('current');
        const additional: string[] = Array.isArray(current?.additional) ? current.additional : [];
        if (current?.primary === bookName || additional.includes(bookName)) return 'already';
        if (!isSameCharacter()) return 'unavailable';
        await helper.rebindCharWorldbooks('current', { primary: current?.primary ?? null, additional: [...additional, bookName] });
        return 'bound';
    }

    const mod = await loadVerifiedHostWorldInfoModule_ACU();
    if (!mod) return 'unavailable';
    const avatarBase = character.avatar.replace(/\.[^.]+$/, '');
    const readExtraBooks = (): string[] => {
        const charLore = Array.isArray(mod.world_info.charLore) ? mod.world_info.charLore : [];
        const entry = charLore.find(item => item?.name === avatarBase);
        return Array.isArray(entry?.extraBooks) ? entry!.extraBooks! : [];
    };
    if (readExtraBooks().includes(bookName)) return 'already';
    await mod.charUpdateAddAuxWorld(character.avatar, bookName);
    return readExtraBooks().includes(bookName) ? 'bound' : 'unavailable';
}
