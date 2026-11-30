import type { AcuV2ApiMode, AcuV2ApiPreset } from '../stores/api-preset-store';
import {
  API_PROMPT_POST_PROCESSING_DEFAULT_ACU,
  normalizeApiSendChannel_ACU,
  normalizePromptPostProcessing_ACU,
  type ApiSendChannel_ACU,
} from '../../service/settings/api-preset-service';

export interface ApiPresetDraft {
  name: string;
  apiMode: AcuV2ApiMode;
  url: string;
  apiKey: string;
  model: string;
  max_tokens: number;
  temperature: number;
  bodyParams: string;
  excludeBodyParams: string;
  requestHeaders: string;
  nonPrefillSupport: boolean;
  streamingEnabled?: boolean;
  reasoningEffort?: string;
  publicServiceMode: boolean;
  jsonFormatOutput: boolean;
  customApiFormat: string;
  promptPostProcessing: string;
  preserveMultipleSystem: boolean;
  sendChannel: ApiSendChannel_ACU;
}

export type ConnectionMode = 'custom';

export function createEmptyApiPresetDraft(): ApiPresetDraft {
  return {
    name: '',
    apiMode: 'custom',
    url: '',
    apiKey: '',
    model: '',
    max_tokens: 60000,
    temperature: 1,
    bodyParams: '',
    excludeBodyParams: '',
    requestHeaders: '',
    nonPrefillSupport: false,
    jsonFormatOutput: false,
    streamingEnabled: false,
    reasoningEffort: 'medium',
    publicServiceMode: false,
    customApiFormat: 'openai_compat',
    promptPostProcessing: API_PROMPT_POST_PROCESSING_DEFAULT_ACU,
    preserveMultipleSystem: true,
    sendChannel: 'tavern',
  };
}

export function apiPresetDraftFromPreset(preset: AcuV2ApiPreset): ApiPresetDraft {
  return {
    name: preset.name,
    apiMode: preset.apiMode,
    url: preset.apiConfig.url || '',
    apiKey: preset.apiConfig.apiKey || '',
    model: preset.apiConfig.model || '',
    max_tokens: Number(preset.apiConfig.max_tokens || 60000),
    temperature: Number(preset.apiConfig.temperature ?? 1),
    bodyParams: preset.apiConfig.bodyParams || '',
    excludeBodyParams: preset.apiConfig.excludeBodyParams || '',
    requestHeaders: preset.apiConfig.requestHeaders || '',
    nonPrefillSupport: preset.nonPrefillSupport === true,
    jsonFormatOutput: preset.jsonFormatOutput === true,
    streamingEnabled: typeof preset.apiConfig.streamingEnabled === 'boolean' ? preset.apiConfig.streamingEnabled : undefined,
    reasoningEffort: typeof preset.apiConfig.reasoningEffort === 'string' && preset.apiConfig.reasoningEffort ? preset.apiConfig.reasoningEffort : undefined,
    publicServiceMode: preset.publicServiceMode === true,
    customApiFormat: preset.apiConfig.customApiFormat || 'openai_compat',
    promptPostProcessing: normalizePromptPostProcessing_ACU(preset.apiConfig.promptPostProcessing),
    preserveMultipleSystem: preset.apiConfig.preserveMultipleSystem !== false,
    sendChannel: normalizeApiSendChannel_ACU(preset.apiConfig.sendChannel),
  };
}

export function apiPresetFromDraft(draft: ApiPresetDraft): AcuV2ApiPreset {
  return {
    name: draft.name.trim(),
    apiMode: draft.apiMode,
    apiConfig: {
      url: draft.url.trim(),
      apiKey: draft.apiKey,
      model: draft.model.trim(),
      max_tokens: Math.max(1, Math.floor(Number(draft.max_tokens) || 60000)),
      temperature: Number.isFinite(Number(draft.temperature)) ? Number(draft.temperature) : 1,
      bodyParams: draft.bodyParams || '',
      excludeBodyParams: draft.excludeBodyParams || '',
      requestHeaders: draft.requestHeaders || '',
      ...(draft.streamingEnabled === true || draft.streamingEnabled === false
        ? { streamingEnabled: draft.streamingEnabled }
        : {}),
      ...(typeof draft.reasoningEffort === 'string' && (['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'false', 'auto'] as const).includes(draft.reasoningEffort as any)
        ? { reasoningEffort: draft.reasoningEffort as 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'false' | 'auto' }
        : {}),
      customApiFormat: (['openai_compat', 'openai_responses', 'claude_messages', 'gemini_interactions', 'gemini_generate_content'] as const).includes(draft.customApiFormat as any)
        ? (draft.customApiFormat as 'openai_compat' | 'openai_responses' | 'claude_messages' | 'gemini_interactions' | 'gemini_generate_content')
        : 'openai_compat',
      promptPostProcessing: normalizePromptPostProcessing_ACU(draft.promptPostProcessing),
      preserveMultipleSystem: draft.preserveMultipleSystem !== false,
      sendChannel: normalizeApiSendChannel_ACU(draft.sendChannel),
    },
    nonPrefillSupport: draft.nonPrefillSupport === true,
    jsonFormatOutput: draft.jsonFormatOutput === true,
    publicServiceMode: draft.publicServiceMode === true,
  };
}
