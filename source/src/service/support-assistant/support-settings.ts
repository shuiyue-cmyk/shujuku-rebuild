/**
 * AI 客服配置归一化与读取。
 * 默认复用已有 API 预设（空串跟随当前活动预设），也支持单独配置独立客服 API。
 */
import type { ApiSendChannel_ACU } from '../settings/api-preset-service';

export type SupportApiSource_ACU = 'preset' | 'custom';
export type SupportCustomApiFormat_ACU =
  | 'openai_compat'
  | 'openai_responses'
  | 'claude_messages'
  | 'gemini_interactions'
  | 'gemini_generate_content';

export interface SupportCustomApiConfig_ACU {
  url: string;
  apiKey: string;
  model: string;
  customApiFormat: SupportCustomApiFormat_ACU;
  sendChannel: ApiSendChannel_ACU;
  maxTokens: number;
  temperature: number;
}

export interface SupportAssistantSettings_ACU {
  apiSource: SupportApiSource_ACU;
  apiPresetName: string;
  customApiConfig: SupportCustomApiConfig_ACU;
  includeDiagnostics: boolean;
}

const VALID_CUSTOM_API_FORMATS: readonly SupportCustomApiFormat_ACU[] = [
  'openai_compat',
  'openai_responses',
  'claude_messages',
  'gemini_interactions',
  'gemini_generate_content',
];

export const SUPPORT_CUSTOM_API_FORMAT_OPTIONS_ACU: readonly { value: SupportCustomApiFormat_ACU; label: string }[] = [
  { value: 'openai_compat', label: '兼容 OpenAI' },
  { value: 'openai_responses', label: '兼容 OpenAI Responses' },
  { value: 'claude_messages', label: '兼容 Claude Messages' },
  { value: 'gemini_interactions', label: '兼容 Gemini Interactions' },
  { value: 'gemini_generate_content', label: '兼容 Gemini generateContent' },
];

export function buildDefaultSupportAssistantSettings_ACU(): SupportAssistantSettings_ACU {
  return {
    apiSource: 'preset',
    apiPresetName: '',
    customApiConfig: {
      url: '',
      apiKey: '',
      model: '',
      customApiFormat: 'openai_compat',
      sendChannel: 'tavern',
      maxTokens: 4096,
      temperature: 0.3,
    },
    includeDiagnostics: false,
  };
}

function clampFiniteNumber(value: unknown, fallback: number, min: number, max: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

export function normalizeSupportCustomApiFormat_ACU(value: unknown): SupportCustomApiFormat_ACU {
  const raw = String(value ?? '').trim() as SupportCustomApiFormat_ACU;
  return VALID_CUSTOM_API_FORMATS.includes(raw) ? raw : 'openai_compat';
}

export function normalizeSupportSendChannel_ACU(value: unknown): ApiSendChannel_ACU {
  return String(value ?? '').trim() === 'direct' ? 'direct' : 'tavern';
}

export function normalizeSupportAssistantSettings_ACU(raw: unknown): SupportAssistantSettings_ACU {
  const defaults = buildDefaultSupportAssistantSettings_ACU();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaults;
  const src = raw as Record<string, any>;
  const customSrc = src.customApiConfig && typeof src.customApiConfig === 'object' ? src.customApiConfig : {};
  return {
    apiSource: src.apiSource === 'custom' ? 'custom' : 'preset',
    apiPresetName: String(src.apiPresetName ?? '').trim(),
    customApiConfig: {
      url: String(customSrc.url ?? '').trim(),
      apiKey: String(customSrc.apiKey ?? '').trim(),
      model: String(customSrc.model ?? '').trim(),
      customApiFormat: normalizeSupportCustomApiFormat_ACU(customSrc.customApiFormat),
      sendChannel: normalizeSupportSendChannel_ACU(customSrc.sendChannel),
      maxTokens: Math.trunc(clampFiniteNumber(customSrc.maxTokens, defaults.customApiConfig.maxTokens, 256, 65536)),
      temperature: Number(clampFiniteNumber(customSrc.temperature, defaults.customApiConfig.temperature, 0, 2).toFixed(2)),
    },
    includeDiagnostics: src.includeDiagnostics === true,
  };
}
