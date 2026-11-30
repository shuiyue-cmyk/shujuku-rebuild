
import { TABLE_ORDER_FIELD_ACU } from '../../shared/constants';

export function isSameSheetHeader_ACU(left: unknown, right: unknown): boolean {
    if (!Array.isArray(left) || !Array.isArray(right)) return false;
    if (left.length !== right.length) return false;
    for (let i = 0; i < left.length; i++) {
        if (String(left[i] ?? '') !== String(right[i] ?? '')) return false;
    }
    return true;
}

export interface GuideMetadataOverlayResult_ACU {
    changed: boolean;
}

export function applyGuideMetadataToSheet_ACU(
    targetSheet: Record<string, any>,
    guideSheet: Record<string, any> | null | undefined,
    options: { inheritDdl: boolean },
): GuideMetadataOverlayResult_ACU {
    if (!targetSheet || typeof targetSheet !== 'object') {
        return { changed: false };
    }
    if (!guideSheet || typeof guideSheet !== 'object') {
        return { changed: false };
    }

    let changed = false;

    if (typeof guideSheet.name === 'string' && guideSheet.name.trim() !== '') {
        targetSheet.name = guideSheet.name;
        changed = true;
    }

    if (guideSheet.updateConfig && typeof guideSheet.updateConfig === 'object') {
        targetSheet.updateConfig = JSON.parse(JSON.stringify(guideSheet.updateConfig));
        changed = true;
    }

    if (guideSheet.exportConfig && typeof guideSheet.exportConfig === 'object') {
        targetSheet.exportConfig = JSON.parse(JSON.stringify(guideSheet.exportConfig));
        changed = true;
    }

    if (Number.isFinite(guideSheet[TABLE_ORDER_FIELD_ACU])) {
        targetSheet[TABLE_ORDER_FIELD_ACU] = Math.trunc(guideSheet[TABLE_ORDER_FIELD_ACU]);
        changed = true;
    }

    if (guideSheet.sourceData && typeof guideSheet.sourceData === 'object') {
        const targetSourceData = (targetSheet.sourceData && typeof targetSheet.sourceData === 'object')
            ? JSON.parse(JSON.stringify(targetSheet.sourceData))
            : {};
        const merged: Record<string, any> = { ...targetSourceData };
        Object.entries(guideSheet.sourceData).forEach(([key, value]) => {
            if (key === 'ddl') return;
            merged[key] = JSON.parse(JSON.stringify(value));
        });
        if (options.inheritDdl && guideSheet.sourceData.ddl !== undefined) {
            merged.ddl = JSON.parse(JSON.stringify(guideSheet.sourceData.ddl));
        } else if (targetSourceData.ddl !== undefined) {
            merged.ddl = targetSourceData.ddl;
        }
        targetSheet.sourceData = merged;
        changed = true;
    }

    return { changed };
}
