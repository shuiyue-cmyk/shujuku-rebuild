
import { TavernHelper_API_ACU } from '../../shared/host-api';
import { logWarn_ACU } from '../../shared/utils';

export function getCurrentCharData_ACU(target: string = 'current'): any | null {
    if (!TavernHelper_API_ACU || typeof TavernHelper_API_ACU.getCharData !== 'function') {
        return null;
    }
    return TavernHelper_API_ACU.getCharData(target);
}

export type CharacterWorldbookBindingApiSource_ACU = 'getCharWorldbookNames';

export interface CharacterWorldbookBinding_ACU {
    primary: string | null;
    additional: string[];
    orderedNames: string[];
    apiSource: CharacterWorldbookBindingApiSource_ACU;
}

export class CharacterWorldbookBindingError_ACU extends Error {
    constructor(name: 'CharacterWorldbookApiUnavailableError_ACU' | 'CharacterWorldbookBindingContractError_ACU') {
        super(name);
        this.name = name;
    }
}

function normalizeCharacterWorldbookBinding_ACU(raw: unknown, apiSource: CharacterWorldbookBindingApiSource_ACU): CharacterWorldbookBinding_ACU {
    if (!raw || typeof raw !== 'object') {
        throw new CharacterWorldbookBindingError_ACU('CharacterWorldbookBindingContractError_ACU');
    }
    const { primary, additional } = raw as { primary?: unknown; additional?: unknown };
    if (primary !== null && primary !== undefined && typeof primary !== 'string') {
        throw new CharacterWorldbookBindingError_ACU('CharacterWorldbookBindingContractError_ACU');
    }
    if (!Array.isArray(additional) || additional.some(name => typeof name !== 'string')) {
        throw new CharacterWorldbookBindingError_ACU('CharacterWorldbookBindingContractError_ACU');
    }
    const normalizedPrimary = typeof primary === 'string' && primary.trim() ? primary.trim() : null;
    const normalizedAdditional = additional
        .map(name => name.trim())
        .filter(Boolean);
    const orderedNames = [...new Set([normalizedPrimary, ...normalizedAdditional].filter((name): name is string => !!name))];
    return { primary: normalizedPrimary, additional: [...new Set(normalizedAdditional)], orderedNames, apiSource };
}

export async function getCurrentCharacterWorldbookBinding_ACU(): Promise<CharacterWorldbookBinding_ACU> {
    if (TavernHelper_API_ACU && typeof TavernHelper_API_ACU.getCharWorldbookNames === 'function') {
        return normalizeCharacterWorldbookBinding_ACU(await TavernHelper_API_ACU.getCharWorldbookNames('current'), 'getCharWorldbookNames');
    }
    logWarn_ACU('[CharacterGateway] 当前角色世界书 API 不可用。', { phase: 'character_worldbook_binding' });
    throw new CharacterWorldbookBindingError_ACU('CharacterWorldbookApiUnavailableError_ACU');
}

export async function getCharLorebooks_ACU(options: { type?: 'all' | 'primary' | 'additional' } = { type: 'all' }): Promise<any> {
    if (!TavernHelper_API_ACU || typeof TavernHelper_API_ACU.getCharLorebooks !== 'function') {
        logWarn_ACU('[CharacterGateway] getCharLorebooks 不可用，返回空对象');
        return { primary: '', additional: [] };
    }
    return await TavernHelper_API_ACU.getCharLorebooks(options);
}

export async function getChatMessages_ACU(range?: any, options?: any): Promise<any[]> {
    if (!TavernHelper_API_ACU || typeof TavernHelper_API_ACU.getChatMessages !== 'function') {
        logWarn_ACU('[CharacterGateway] getChatMessages 不可用，返回空数组');
        return [];
    }
    return await TavernHelper_API_ACU.getChatMessages(range, options);
}
