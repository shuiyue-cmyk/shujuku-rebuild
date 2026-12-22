/**
 * 宿主分词器不可用时的本地 token 估算：
 * CJK 字/假名/谚文/全角符号沿用旧版回退口径（1 token / 1.5 字，即权重 8/12），
 * 其余字符按约 4 字符 / token（权重 3/12）。用整数分子比较，避免浮点误差。
 */
const CJK_WEIGHT = 8;
const OTHER_WEIGHT = 3;
const TOKEN_SCALE = 12;

function isCjkCodePoint(codePoint: number): boolean {
  return (
    (codePoint >= 0x2e80 && codePoint <= 0x2fff) ||
    (codePoint >= 0x3000 && codePoint <= 0x303f) ||
    (codePoint >= 0x3040 && codePoint <= 0x30ff) ||
    (codePoint >= 0x3100 && codePoint <= 0x312f) ||
    (codePoint >= 0x31a0 && codePoint <= 0x31ff) ||
    (codePoint >= 0x3200 && codePoint <= 0x32ff) ||
    (codePoint >= 0x3400 && codePoint <= 0x4dbf) ||
    (codePoint >= 0x4e00 && codePoint <= 0x9fff) ||
    (codePoint >= 0xa000 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7af) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe4f) ||
    (codePoint >= 0xff01 && codePoint <= 0xff60) ||
    (codePoint >= 0xff61 && codePoint <= 0xff9f) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x20000 && codePoint <= 0x2fa1f) ||
    (codePoint >= 0x30000 && codePoint <= 0x323af)
  );
}

export function estimateTokens(text: string): number {
  if (typeof text !== 'string' || !text) return 0;
  let cjk = 0;
  let other = 0;
  for (const char of text) {
    const codePoint = char.codePointAt(0) as number;
    if (isCjkCodePoint(codePoint)) cjk += 1;
    else other += char.length;
  }
  return Math.ceil((cjk * CJK_WEIGHT + other * OTHER_WEIGHT) / TOKEN_SCALE);
}

/** 截取估算 token 数不超过 maxTokens 的最长前缀；不拆代理对。 */
export function truncateToTokenBudget(text: string, maxTokens: number): string {
  if (typeof text !== 'string' || !text) return '';
  if (typeof maxTokens !== 'number' || Number.isNaN(maxTokens) || maxTokens <= 0) return '';
  if (maxTokens === Infinity) return text;
  const limit = Math.floor(maxTokens);
  if (limit <= 0) return '';

  const budget = limit * TOKEN_SCALE;
  let cjk = 0;
  let other = 0;
  let output = '';
  for (const char of text) {
    const codePoint = char.codePointAt(0) as number;
    if (isCjkCodePoint(codePoint)) cjk += 1;
    else other += char.length;
    if (cjk * CJK_WEIGHT + other * OTHER_WEIGHT > budget) break;
    output += char;
  }
  return output;
}
