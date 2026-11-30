import { logDebug_ACU } from '../../shared/utils';
import { SillyTavern_API_ACU } from '../../shared/host-api';

const FALLBACK_CHARS_PER_TOKEN_ACU = 1.5;

export async function countTextTokens_ACU(text: string): Promise<number> {
  return (await measureTextTokens_ACU(text)).count;
}

export function estimateTextTokens_ACU(text: string): number {
  return Math.ceil(text.length / FALLBACK_CHARS_PER_TOKEN_ACU);
}

export async function measureTextTokens_ACU(text: string): Promise<{ count: number; estimated: boolean }> {
  const content = String(text ?? '');
  if (!content) return { count: 0, estimated: false };
  const counter = SillyTavern_API_ACU?.getTokenCountAsync;
  if (typeof counter !== 'function') {
    logDebug_ACU('[TokenCounter] 宿主分词器缺失（getTokenCountAsync 不可用），按字符估算 token');
    return { count: estimateTextTokens_ACU(content), estimated: true };
  }
  try {
    const counted = await counter.call(SillyTavern_API_ACU, content);
    if (typeof counted === 'number' && Number.isFinite(counted) && counted >= 0) {
      return { count: Math.ceil(counted), estimated: false };
    }
    logDebug_ACU(`[TokenCounter] 宿主分词器返回非法值（${String(counted)}），按字符估算 token`);
  } catch (error) {
    logDebug_ACU('[TokenCounter] 宿主分词器异常，按字符估算 token', error);
  }
  return { count: estimateTextTokens_ACU(content), estimated: true };
}
