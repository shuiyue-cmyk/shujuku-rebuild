
import { buildDefaultTableTemplateObject_ACU } from './table-defaults/index.js';

export function buildDefaultGameTemplate_ACU(): Record<string, any> {
    const templateObj = buildDefaultTableTemplateObject_ACU() as Record<string, any> | null;
    if (!templateObj || typeof templateObj !== 'object' || Array.isArray(templateObj)) {
        throw new Error('内置默认模板不可用：默认表结构未产出模板对象。');
    }
    const sheetKeys = Object.keys(templateObj).filter(key => key.startsWith('sheet_'));
    if (sheetKeys.length === 0) {
        throw new Error('内置默认模板不可用：默认表结构不包含任何 Sheet。');
    }
    return templateObj;
}
