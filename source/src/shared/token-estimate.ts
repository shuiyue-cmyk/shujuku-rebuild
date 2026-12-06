export function normalizeTkBudgetNumber_ACU(value: unknown, fallback = 0): number {
  const raw = Number(value);
  const base = Number.isFinite(raw) ? Math.trunc(raw) : fallback;
  return Math.max(0, base);
}

/** 归一化预设级上下文大小限制（token 数）：仅正整数生效，留空或非法值视为不限制（undefined）。 */
export function normalizeContextLimitTokens_ACU(value: unknown): number | undefined {
  if (typeof value === 'boolean') return undefined;
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' && value.trim() === '') return undefined;
  const raw = Number(value);
  if (!Number.isFinite(raw) || raw < 1) return undefined;
  return Math.floor(raw);
}
