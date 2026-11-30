
import { logDebug_ACU } from '../../shared/utils';

export function validateLoopTags_ACU(content: string, tags: string): boolean {
    if (!tags || !tags.trim()) return true;
    const tagList = tags.split(/[,，]/).map((t: string) => t.trim()).filter((t: string) => t);
    if (tagList.length === 0) return true;
    for (const tag of tagList) {
        if (!content.includes(tag)) {
            logDebug_ACU(`[剧情推进] Loop validation failed: missing tag "${tag}"`);
            return false;
        }
    }
    return true;
}
