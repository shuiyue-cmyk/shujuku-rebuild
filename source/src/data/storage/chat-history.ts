

import { safeJsonParse_ACU } from '../../shared/json-helpers';
import { SillyTavern_API_ACU } from '../../shared/host-api';
import { cloneScopedConfigData_ACU } from '../../shared/utils';

export const CHAT_SCOPED_CONFIG_FIELD_ACU = 'TavernDB_ACU_ScopedConfig';

export const CHAT_SCOPED_CONFIG_VERSION_ACU = 1;

export const CHAT_SHEET_GUIDE_FIELD_ACU = 'TavernDB_ACU_InternalSheetGuide';

export const CHAT_SHEET_GUIDE_VERSION_ACU = 2;

export const LEGACY_CHAT_TABLE_HEADER_GUIDE_FIELD_ACU = 'TavernDB_ACU_TableHeaderGuide';

export const CHAT_SHEET_GUIDE_SEED_ROWS_FIELD_ACU = 'seedRows';

export const CHAT_TEMPLATE_ARCHIVE_OPTION_PREFIX_ACU = '__acu_chat_archive__:';

export const MAX_CHAT_TEMPLATE_ARCHIVES_PER_TAG_ACU = 8;


function getChatFirstLayerMessageLocal_ACU(chat: unknown[]): Record<string, unknown> | null {
    return Array.isArray(chat) && chat.length > 0 && chat[0] && typeof chat[0] === 'object'
        ? chat[0] as Record<string, unknown>
        : null;
}

function getActiveChatId_ACU(): string {
    const api = SillyTavern_API_ACU as any;
    try {
        if (typeof api?.getCurrentChatId === 'function') {
            const id = String(api.getCurrentChatId() ?? '').trim();
            return id && id !== 'null' ? id : '';
        }
        if (api && Object.prototype.hasOwnProperty.call(api, 'chatId')) {
            const id = String(api.chatId ?? '').trim();
            return id && id !== 'null' ? id : '';
        }
    } catch (_) {
        return '';
    }
    return '';
}

export function getActiveChatStorageIdentity_ACU(chat: unknown[]): string {
    if (!getChatFirstLayerMessageLocal_ACU(chat)) return '';
    const api = SillyTavern_API_ACU as any;
    if (api && (typeof api.getCurrentChatId === 'function' || Object.prototype.hasOwnProperty.call(api, 'chatId'))) {
        return getActiveChatId_ACU();
    }
    return '__host_without_chat_id__';
}

function hasActiveChatContext_ACU(chat: unknown[]): boolean {
    return !!getActiveChatStorageIdentity_ACU(chat);
}

function getChatMetadataOwnerField_ACU(field: string): string {
    return `${field}__chatId`;
}

function getChatMetadataOwner_ACU(field: string): string {
    const metadata = getChatMetadata_ACU();
    return String(metadata?.[getChatMetadataOwnerField_ACU(field)] ?? '').trim();
}

function shouldUseChatMetadataContainer_ACU(field: string, metadataContainer: Record<string, unknown> | null, legacyContainer: Record<string, unknown> | null): boolean {
    if (!metadataContainer) return false;
    const activeChatId = getActiveChatId_ACU();
    if (!activeChatId) return true;
    const owner = getChatMetadataOwner_ACU(field);
    if (owner) return owner === activeChatId;
    return true;
}

function cloneContainer_ACU(container: Record<string, unknown>): Record<string, unknown> {
    return cloneScopedConfigData_ACU(container, {}) as Record<string, unknown>;
}

function getChatMetadata_ACU(): Record<string, unknown> | null {
    const metadata = (SillyTavern_API_ACU as any)?.chatMetadata;
    return metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata as Record<string, unknown> : null;
}

function readContainer_ACU(raw: unknown): Record<string, unknown> | null {
    if (!raw) return null;
    const obj = (typeof raw === 'string') ? safeJsonParse_ACU(raw, null) : raw;
    return (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj as Record<string, unknown> : null;
}

export type ChatMetadataFieldsSnapshot_ACU = {
    metadata: Record<string, unknown> | null;
    fields: Array<{
        field: string;
        ownerField: string;
        fieldExisted: boolean;
        fieldValue: unknown;
        ownerExisted: boolean;
        ownerValue: unknown;
    }>;
};

export function snapshotChatMetadataFields_ACU(fields: readonly string[]): ChatMetadataFieldsSnapshot_ACU {
    const metadata = getChatMetadata_ACU();
    return {
        metadata,
        fields: fields.map(field => {
            const ownerField = getChatMetadataOwnerField_ACU(field);
            return {
                field,
                ownerField,
                fieldExisted: !!metadata && Object.prototype.hasOwnProperty.call(metadata, field),
                fieldValue: metadata?.[field],
                ownerExisted: !!metadata && Object.prototype.hasOwnProperty.call(metadata, ownerField),
                ownerValue: metadata?.[ownerField],
            };
        }),
    };
}

export function restoreChatMetadataFields_ACU(snapshot: ChatMetadataFieldsSnapshot_ACU): void {
    const metadata = snapshot.metadata;
    if (!metadata) return;
    const hostPayload: Record<string, unknown> = {};
    for (const entry of snapshot.fields) {
        if (entry.fieldExisted) metadata[entry.field] = entry.fieldValue;
        else delete metadata[entry.field];
        if (entry.ownerExisted) metadata[entry.ownerField] = entry.ownerValue;
        else delete metadata[entry.ownerField];
        hostPayload[entry.field] = entry.fieldExisted ? entry.fieldValue : undefined;
        hostPayload[entry.ownerField] = entry.ownerExisted ? entry.ownerValue : undefined;
    }
    try {
        const updater = (SillyTavern_API_ACU as any)?.updateChatMetadata;
        if (typeof updater === 'function') updater(hostPayload, false);
    } catch (_) {}
}

function writeChatMetadataField_ACU(field: string, value: Record<string, unknown> | null): void {
    const metadata = getChatMetadata_ACU();
    if (!metadata) return;
    const ownerField = getChatMetadataOwnerField_ACU(field);
    const activeChatId = getActiveChatId_ACU();
    const ownerValue = value && Object.keys(value).length > 0 && activeChatId ? activeChatId : undefined;
    if (value && Object.keys(value).length > 0) {
        metadata[field] = value;
        if (ownerValue) metadata[ownerField] = ownerValue;
        else delete metadata[ownerField];
    } else {
        delete metadata[field];
        delete metadata[ownerField];
    }
    try {
        const updater = (SillyTavern_API_ACU as any)?.updateChatMetadata;
        if (typeof updater === 'function') updater({ [field]: value || undefined, [ownerField]: ownerValue }, false);
    } catch (_) {}
}

function mergeObjectSlots_ACU(target: Record<string, unknown>, fallback: Record<string, unknown>): boolean {
    let changed = false;
    Object.entries(fallback).forEach(([key, value]) => {
        if (!Object.prototype.hasOwnProperty.call(target, key)) {
            target[key] = cloneScopedConfigData_ACU(value, value as any) as unknown;
            changed = true;
        }
    });
    return changed;
}

function mergeLegacyScopedConfigIntoMetadata_ACU(metadataContainer: Record<string, unknown> | null, legacyContainer: Record<string, unknown> | null): { container: Record<string, unknown> | null; changed: boolean } {
    if (!metadataContainer && !legacyContainer) return { container: null, changed: false };
    if (!metadataContainer) return { container: cloneContainer_ACU(legacyContainer as Record<string, unknown>), changed: true };
    if (!legacyContainer) return { container: cloneContainer_ACU(metadataContainer), changed: false };

    const merged = cloneContainer_ACU(metadataContainer);
    let changed = false;
    Object.entries(legacyContainer).forEach(([key, value]) => {
        if (key === 'version') return;
        const targetValue = merged[key];
        if (
            value && typeof value === 'object' && !Array.isArray(value)
            && targetValue && typeof targetValue === 'object' && !Array.isArray(targetValue)
        ) {
            changed = mergeObjectSlots_ACU(targetValue as Record<string, unknown>, value as Record<string, unknown>) || changed;
        } else if (!Object.prototype.hasOwnProperty.call(merged, key)) {
            merged[key] = cloneScopedConfigData_ACU(value, value as any) as unknown;
            changed = true;
        }
    });
    return { container: merged, changed };
}

function mergeLegacyGuideIntoMetadata_ACU(metadataContainer: Record<string, unknown> | null, legacyContainer: Record<string, unknown> | null): { container: Record<string, unknown> | null; changed: boolean } {
    if (!metadataContainer && !legacyContainer) return { container: null, changed: false };
    if (!metadataContainer) return { container: cloneContainer_ACU(legacyContainer as Record<string, unknown>), changed: true };
    if (!legacyContainer) return { container: cloneContainer_ACU(metadataContainer), changed: false };

    const merged = cloneContainer_ACU(metadataContainer);
    const legacyTags = legacyContainer.tags;
    if (legacyTags && typeof legacyTags === 'object' && !Array.isArray(legacyTags)) {
        if (!merged.tags || typeof merged.tags !== 'object' || Array.isArray(merged.tags)) merged.tags = {};
        const changed = mergeObjectSlots_ACU(merged.tags as Record<string, unknown>, legacyTags as Record<string, unknown>);
        return { container: merged, changed };
    }
    return { container: merged, changed: false };
}

function readChatScopedConfigSources_ACU(chat: unknown[]): { metadataContainer: Record<string, unknown> | null; legacyContainer: Record<string, unknown> | null } | null {
    if (!hasActiveChatContext_ACU(chat)) return null;
    const rawMetadataContainer = readContainer_ACU(getChatMetadata_ACU()?.[CHAT_SCOPED_CONFIG_FIELD_ACU]);
    const first = getChatFirstLayerMessageLocal_ACU(chat);
    const legacyContainer = first ? readContainer_ACU(first[CHAT_SCOPED_CONFIG_FIELD_ACU]) : null;
    const metadataContainer = shouldUseChatMetadataContainer_ACU(CHAT_SCOPED_CONFIG_FIELD_ACU, rawMetadataContainer, legacyContainer)
        ? rawMetadataContainer
        : null;
    return { metadataContainer, legacyContainer };
}

function readChatScopedConfigContainer_ACU(chat: unknown[], persistLegacyMerge: boolean): Record<string, unknown> | null {
    const sources = readChatScopedConfigSources_ACU(chat);
    if (!sources) return null;
    const { metadataContainer, legacyContainer } = sources;
    const merged = mergeLegacyScopedConfigIntoMetadata_ACU(metadataContainer, legacyContainer);
    if (persistLegacyMerge && merged.changed && merged.container) writeChatMetadataField_ACU(CHAT_SCOPED_CONFIG_FIELD_ACU, merged.container);
    return merged.container;
}

export function getChatScopedConfigContainer_ACU(chat: unknown[]): Record<string, unknown> | null {
    return readChatScopedConfigContainer_ACU(chat, true);
}

export function peekChatScopedConfigContainer_ACU(chat: unknown[]): Record<string, unknown> | null {
    return readChatScopedConfigContainer_ACU(chat, false);
}

function hasLegacyScopedConfigAdditions_ACU(metadata: Record<string, unknown> | null, legacy: Record<string, unknown> | null): boolean {
    if (!legacy) return false;
    if (!metadata) return true;
    return Object.keys(legacy).some(key => {
        if (key === 'version') return false;
        if (!Object.prototype.hasOwnProperty.call(metadata, key)) return true;
        const target = metadata[key];
        const fallback = legacy[key];
        return !!target && typeof target === 'object' && !Array.isArray(target)
            && !!fallback && typeof fallback === 'object' && !Array.isArray(fallback)
            && Object.keys(fallback).some(slot => !Object.prototype.hasOwnProperty.call(target, slot));
    });
}

export function getChatScopedConfigField_ACU(chat: unknown[], field: string): unknown {
    const sources = readChatScopedConfigSources_ACU(chat);
    if (!sources) return undefined;
    const { metadataContainer, legacyContainer } = sources;
    if (hasLegacyScopedConfigAdditions_ACU(metadataContainer, legacyContainer)) {
        const merged = mergeLegacyScopedConfigIntoMetadata_ACU(metadataContainer, legacyContainer);
        if (merged.changed && merged.container) writeChatMetadataField_ACU(CHAT_SCOPED_CONFIG_FIELD_ACU, merged.container);
        return merged.container?.[field];
    }
    const project = (container: Record<string, unknown> | null): Record<string, unknown> | null => container
        ? { [field]: container[field] }
        : null;
    return mergeLegacyScopedConfigIntoMetadata_ACU(project(metadataContainer), project(legacyContainer)).container?.[field];
}

export function normalizeChatScopedConfigContainer_ACU(container: unknown): Record<string, unknown> {
    const cloned = cloneScopedConfigData_ACU(container, {});
    const normalized: Record<string, unknown> = (cloned && typeof cloned === 'object' && !Array.isArray(cloned))
        ? cloned as Record<string, unknown>
        : {};
    const ver = normalized.version as number;
    normalized.version = Number.isFinite(ver)
        ? Math.max(CHAT_SCOPED_CONFIG_VERSION_ACU, Math.trunc(ver))
        : CHAT_SCOPED_CONFIG_VERSION_ACU;
    return normalized;
}

function readChatSheetGuideContainer_ACU(chat: unknown[], persistLegacyMerge: boolean): Record<string, unknown> | null {
    if (!hasActiveChatContext_ACU(chat)) return null;
    const rawMetadataContainer = readContainer_ACU(getChatMetadata_ACU()?.[CHAT_SHEET_GUIDE_FIELD_ACU]);
    const first = getChatFirstLayerMessageLocal_ACU(chat);
    const legacyContainer = first ? readContainer_ACU(first[CHAT_SHEET_GUIDE_FIELD_ACU]) : null;
    const metadataContainer = shouldUseChatMetadataContainer_ACU(CHAT_SHEET_GUIDE_FIELD_ACU, rawMetadataContainer, legacyContainer)
        ? rawMetadataContainer
        : null;
    const merged = mergeLegacyGuideIntoMetadata_ACU(metadataContainer, legacyContainer);
    if (persistLegacyMerge && merged.changed && merged.container) writeChatMetadataField_ACU(CHAT_SHEET_GUIDE_FIELD_ACU, merged.container);
    return merged.container;
}

export function getChatSheetGuideContainer_ACU(chat: unknown[]): Record<string, unknown> | null {
    return readChatSheetGuideContainer_ACU(chat, true);
}

export function peekChatSheetGuideContainer_ACU(chat: unknown[]): Record<string, unknown> | null {
    return readChatSheetGuideContainer_ACU(chat, false);
}

export function setChatScopedConfigContainer_ACU(chat: unknown[], container: Record<string, unknown> | null): void {
    if (!hasActiveChatContext_ACU(chat)) return;
    const first = getChatFirstLayerMessageLocal_ACU(chat);
    if (!first) return;
    writeChatMetadataField_ACU(CHAT_SCOPED_CONFIG_FIELD_ACU, container);
    if (container && Object.keys(container).length > 0) {
        (first as Record<string, unknown>)[CHAT_SCOPED_CONFIG_FIELD_ACU] = container;
    } else {
        delete (first as Record<string, unknown>)[CHAT_SCOPED_CONFIG_FIELD_ACU];
    }
}

export function setChatSheetGuideContainer_ACU(chat: unknown[], container: Record<string, unknown> | null): void {
    if (!hasActiveChatContext_ACU(chat)) return;
    const first = getChatFirstLayerMessageLocal_ACU(chat);
    if (!first) return;
    writeChatMetadataField_ACU(CHAT_SHEET_GUIDE_FIELD_ACU, container);
    if (container && Object.keys(container).length > 0) {
        (first as Record<string, unknown>)[CHAT_SHEET_GUIDE_FIELD_ACU] = container;
    } else {
        delete (first as Record<string, unknown>)[CHAT_SHEET_GUIDE_FIELD_ACU];
    }
}
