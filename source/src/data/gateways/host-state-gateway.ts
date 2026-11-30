
import { SillyTavern_API_ACU } from '../../shared/host-api';
import { topLevelWindow_ACU } from '../../shared/env';
import { getCurrentCharData_ACU } from './character-gateway';

export function getUserName_ACU(): string {
    return SillyTavern_API_ACU?.name1 || '用户';
}

function normalizeCharacterId_ACU(value: unknown): string | null {
    if (value === null || value === undefined) return null;
    const normalized = String(value).trim();
    if (!normalized || normalized.toLowerCase() === 'null' || normalized.toLowerCase() === 'undefined') {
        return null;
    }
    return normalized;
}

export function getCurrentCharacterId_ACU(win?: any): string | null {
    try {
        const directId = normalizeCharacterId_ACU(SillyTavern_API_ACU?.this_chid);
        if (directId !== null) return directId;

        const w = win || topLevelWindow_ACU || window;
        const contextId = normalizeCharacterId_ACU((w as any)?.SillyTavern?.getContext?.()?.characterId);
        if (contextId !== null) return contextId;

        return normalizeCharacterId_ACU((w as any)?.this_chid);
    } catch {
        return null;
    }
}

export function getCurrentCharacterCardKey_ACU(win?: any): string | null {
    try {
        const w = win || topLevelWindow_ACU || window;
        const stContext = (w as any)?.SillyTavern?.getContext?.();
        const groupId = normalizeCharacterId_ACU((SillyTavern_API_ACU as any)?.groupId ?? stContext?.groupId);
        if (groupId !== null) return `group:${groupId}`;

        const character = getCurrentCharacterFallback_ACU(win);
        const avatar = String(character?.avatar || '').trim();
        if (avatar) return `char:${avatar}`;

        const name = String(character?.name || character?.data?.name || '').trim();
        if (name) return `charname:${name}`;
        return null;
    } catch {
        return null;
    }
}

export function getPersonaDescription_ACU(win?: any): string {
    try {
        const w = win || topLevelWindow_ACU || window;
        const stContext = (w as any)?.SillyTavern?.getContext?.();
        return stContext?.powerUserSettings?.persona_description
            || (w as any)?.power_user?.persona_description
            || SillyTavern_API_ACU?.powerUserSettings?.persona_description
            || '';
    } catch {
        return '';
    }
}

export function getCurrentCharacterFallback_ACU(win?: any): any | null {
    try {
        const charData = getCurrentCharData_ACU();
        if (charData) {
            return charData;
        }

        const w = win || topLevelWindow_ACU || window;
        const stContext = (w as any)?.SillyTavern?.getContext?.();

        return SillyTavern_API_ACU?.characters?.[SillyTavern_API_ACU?.this_chid]
            || stContext?.characters?.[stContext?.characterId]
            || (typeof (w as any)?.characters !== 'undefined' && typeof (w as any)?.this_chid !== 'undefined'
                ? (w as any).characters[(w as any).this_chid]
                : null);
    } catch {
        return null;
    }
}

export function getCharDescription_ACU(win?: any): string {
    try {
        const character = getCurrentCharacterFallback_ACU(win);
        if (character?.description || character?.data?.description) {
            return character.description || character.data.description;
        }

        const w = win || topLevelWindow_ACU || window;
        const stContext = (w as any)?.SillyTavern?.getContext?.();
        let cardDescription = '';
        try {
            cardDescription = stContext?.getCharacterCardFields?.()?.description || '';
        } catch {
            cardDescription = '';
        }
        return cardDescription || stContext?.name2_description || '';
    } catch {
        return '';
    }
}
