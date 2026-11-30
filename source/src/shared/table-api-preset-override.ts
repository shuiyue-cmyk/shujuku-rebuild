export function resolveTableApiPresetOverride_ACU(overrides: unknown, tableName: unknown): string {
    const normalizedName = String(tableName ?? '').trim();
    if (!normalizedName || !overrides || typeof overrides !== 'object') return '';
    const preset = (overrides as Record<string, unknown>)[normalizedName];
    return typeof preset === 'string' ? preset.trim() : '';
}
