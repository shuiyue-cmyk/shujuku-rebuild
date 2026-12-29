import type { AcuV2ApiMode, AcuV2ApiPreset } from '../stores/api-preset-store';
import {
  createDefaultExtraPromptsConfig_ACU,
  normalizeExtraPromptsConfig_ACU,
  type ExtraPromptsConfig_ACU,
} from '../../service/ai/scope-guard-prompt';
import {
  API_PROMPT_POST_PROCESSING_DEFAULT_ACU,
  DEFAULT_UNIQUE_SESSION_HEADER_NAME_ACU,
  normalizeApiSendChannel_ACU,
  normalizeContextLimitTokens_ACU,
  normalizePresetMaxConcurrency_ACU,
  normalizePromptPostProcessing_ACU,
  normalizeUniqueSessionHeaderName_ACU,
  type ApiSendChannel_ACU,
} from '../../service/settings/api-preset-service';

import {
  DECISION_PRESET_DEFAULT_MODELS_ACU,
  type DecisionApiPreset_ACU,
  type DecisionApiPresetInput_ACU,
  type DecisionPresetProvider_ACU,
} from '../../service/settings/decision-api-preset-service';

export interface DecisionApiPresetDraft {
  id: string;
  name: string;
  provider: DecisionPresetProvider_ACU;
  customUrl: string;
  apiKey: string;
  model: string;
}

export function createEmptyDecisionApiPresetDraft(
  provider: DecisionPresetProvider_ACU = 'custom',
): DecisionApiPresetDraft {
  return {
    id: '',
    name: '',
    provider,
    customUrl: '',
    apiKey: '',
    model: DECISION_PRESET_DEFAULT_MODELS_ACU[provider] || '',
  };
}

export function decisionPresetDraftFromPreset(preset: DecisionApiPreset_ACU): DecisionApiPresetDraft {
  return {
    id: preset.id,
    name: preset.name,
    provider: preset.provider,
    customUrl: preset.provider === 'custom' ? (preset.customUrl || '') : '',
    apiKey: preset.apiKey || '',
    model: preset.model || '',
  };
}

export function decisionPresetInputFromDraft(draft: DecisionApiPresetDraft): DecisionApiPresetInput_ACU {
  return {
    ...(draft.id ? { id: draft.id } : {}),
    name: draft.name.trim(),
    provider: draft.provider,
    ...(draft.provider === 'custom' ? { customUrl: draft.customUrl.trim() } : {}),
    apiKey: draft.apiKey.trim(),
    model: draft.model.trim(),
  };
}

export interface ApiPresetDraft {
  name: string;
  apiMode: AcuV2ApiMode;
  url: string;
  apiKey: string;
  model: string;
  max_tokens: number;
  /** 上下文上限（预设级，可选）：空串表示不限制 */
  contextLimitTokens: number | '';
  /** 并发限制（预设级，可选）：空串表示不限制 */
  maxConcurrency: number | '';
  temperature: number;
  bodyParams: string;
  excludeBodyParams: string;
  requestHeaders: string;
  /** 非预填充支持（预设级）：assistant 消息改写为 user +「助手：」前缀 */
  nonPrefillSupport: boolean;
  /** 流式输出（预设级）：undefined=未配置（跟随全局），保存时不写键 */
  streamingEnabled?: boolean;
  /** 思考强度（预设级）：minimal / low / medium / high / xhigh / max / ultra / false / auto；undefined=未配置（跟随全局），保存时不写键 */
  reasoningEffort?: string;
  /** 公益站兼容（预设级）：限速每分钟最多 3 次请求（各预设独立计数） */
  publicServiceMode: boolean;
  /** JSON 格式化输出（预设级）：开启后，需要明确返回 JSON 的调用会在请求体附加 response_format json_object */
  jsonFormatOutput: boolean;
  /** 接口协议（预设级）：openai_compat / openai_responses / claude_messages / gemini_interactions */
  customApiFormat: string;
  /**
   * 提示词后处理（预设级）：strict（默认）/ merge / semi / single / *_tools；
   * 显式 '' = 未选择（请求体省略该字段）。旧预设缺失时归一为 strict（与运行时发送一致），
   * 草稿若回显「未选择」，用户直接保存会把行为静默改成透传，故缺失必须回 strict。
   */
  promptPostProcessing: string;
  /** 保留多个 system（预设级）：默认开启；严格/半严格后处理也不把中部 system 降级为 user */
  preserveMultipleSystem: boolean;
  /** 发送方式（预设级）：tavern = 经酒馆转接发送（默认）；direct = 数据库直接发送 */
  sendChannel: ApiSendChannel_ACU;
  /** 附加提示词（预设级）：每个提示词独立开关并选择附加到的功能 */
  extraPrompts: ExtraPromptsConfig_ACU;
  /** 独特会话请求头开关（预设级，可选） */
  uniqueSessionHeaderEnabled: boolean;
  /** 独特会话请求头名称（预设级，可选，默认 x-unbirthdb-session） */
  uniqueSessionHeaderName: string;
}

/** 连接模式（酒馆主 API / 酒馆预设已剥离，恒为自定义 API） */
export type ConnectionMode = 'custom';

export function createEmptyApiPresetDraft(): ApiPresetDraft {
  return {
    name: '',
    apiMode: 'custom',
    url: '',
    apiKey: '',
    model: '',
    max_tokens: 60000,
    contextLimitTokens: '',
    maxConcurrency: '',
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
    extraPrompts: createDefaultExtraPromptsConfig_ACU(),
    uniqueSessionHeaderEnabled: false,
    uniqueSessionHeaderName: '',
  };
}

export function apiPresetDraftFromPreset(preset: AcuV2ApiPreset): ApiPresetDraft {
  const uniqueSessionHeaderEnabled = preset.apiConfig.uniqueSessionHeaderEnabled === true;
  const savedUniqueHeaderName = normalizeUniqueSessionHeaderName_ACU(preset.apiConfig.uniqueSessionHeaderName);
  return {
    name: preset.name,
    apiMode: preset.apiMode,
    url: preset.apiConfig.url || '',
    apiKey: preset.apiConfig.apiKey || '',
    model: preset.apiConfig.model || '',
    max_tokens: Number(preset.apiConfig.max_tokens || 60000),
    contextLimitTokens: normalizeContextLimitTokens_ACU(preset.apiConfig.contextLimitTokens) ?? '',
    maxConcurrency: normalizePresetMaxConcurrency_ACU(preset.apiConfig.maxConcurrency) ?? '',
    temperature: Number(preset.apiConfig.temperature ?? 1),
    bodyParams: preset.apiConfig.bodyParams || '',
    excludeBodyParams: preset.apiConfig.excludeBodyParams || '',
    requestHeaders: preset.apiConfig.requestHeaders || '',
    nonPrefillSupport: preset.nonPrefillSupport === true,
    jsonFormatOutput: preset.jsonFormatOutput === true,
    // A2 修复：undefined 必须原样保留（=跟随全局）。旧版把 undefined 读成 false/'medium'
    // 再恒写具体值，旧预设只要「打开面板并保存」一次就被固化为显式配置，永久失去全局回退。
    streamingEnabled: typeof preset.apiConfig.streamingEnabled === 'boolean' ? preset.apiConfig.streamingEnabled : undefined,
    reasoningEffort: typeof preset.apiConfig.reasoningEffort === 'string' && preset.apiConfig.reasoningEffort ? preset.apiConfig.reasoningEffort : undefined,
    publicServiceMode: preset.publicServiceMode === true,
    customApiFormat: preset.apiConfig.customApiFormat || 'openai_compat',
    // 与请求体共用同一归一化：缺失 → strict；显式 ''（未选择）保留；非法 → strict。
    promptPostProcessing: normalizePromptPostProcessing_ACU(preset.apiConfig.promptPostProcessing),
    preserveMultipleSystem: preset.apiConfig.preserveMultipleSystem !== false,
    sendChannel: normalizeApiSendChannel_ACU(preset.apiConfig.sendChannel),
    extraPrompts: normalizeExtraPromptsConfig_ACU(preset.apiConfig.extraPrompts),
    uniqueSessionHeaderEnabled,
    uniqueSessionHeaderName: savedUniqueHeaderName || (uniqueSessionHeaderEnabled ? DEFAULT_UNIQUE_SESSION_HEADER_NAME_ACU : ''),
  };
}

export function apiPresetFromDraft(draft: ApiPresetDraft): AcuV2ApiPreset {
  const contextLimitTokens = normalizeContextLimitTokens_ACU(draft.contextLimitTokens);
  const maxConcurrency = normalizePresetMaxConcurrency_ACU(draft.maxConcurrency);
  const uniqueSessionHeaderEnabled = draft.uniqueSessionHeaderEnabled === true;
  const normalizedUniqueHeaderName = normalizeUniqueSessionHeaderName_ACU(draft.uniqueSessionHeaderName);
  return {
    name: draft.name.trim(),
    apiMode: draft.apiMode,
    apiConfig: {
      url: draft.url.trim(),
      apiKey: draft.apiKey,
      model: draft.model.trim(),
      max_tokens: Math.max(1, Math.floor(Number(draft.max_tokens) || 60000)),
      ...(contextLimitTokens !== undefined ? { contextLimitTokens } : {}),
      ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
      temperature: Number.isFinite(Number(draft.temperature)) ? Number(draft.temperature) : 1,
      bodyParams: draft.bodyParams || '',
      excludeBodyParams: draft.excludeBodyParams || '',
      requestHeaders: draft.requestHeaders || '',
      // undefined = 用户未显式配置 → 整个键不写，保持「跟随全局」语义（A2 修复）。
      ...(draft.streamingEnabled === true || draft.streamingEnabled === false
        ? { streamingEnabled: draft.streamingEnabled }
        : {}),
      ...(typeof draft.reasoningEffort === 'string' && (['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'false', 'auto'] as const).includes(draft.reasoningEffort as any)
        ? { reasoningEffort: draft.reasoningEffort as 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'false' | 'auto' }
        : {}),
      customApiFormat: (['openai_compat', 'openai_responses', 'claude_messages', 'gemini_interactions', 'gemini_generate_content'] as const).includes(draft.customApiFormat as any)
        ? (draft.customApiFormat as 'openai_compat' | 'openai_responses' | 'claude_messages' | 'gemini_interactions' | 'gemini_generate_content')
        : 'openai_compat',
      // 白名单校验仿 customApiFormat：显式 ''（未选择）保留，非法值降级 strict，不写入预设。
      promptPostProcessing: normalizePromptPostProcessing_ACU(draft.promptPostProcessing),
      preserveMultipleSystem: draft.preserveMultipleSystem !== false,
      sendChannel: normalizeApiSendChannel_ACU(draft.sendChannel),
      extraPrompts: normalizeExtraPromptsConfig_ACU(draft.extraPrompts),
      ...(uniqueSessionHeaderEnabled ? { uniqueSessionHeaderEnabled: true } : {}),
      ...(normalizedUniqueHeaderName && normalizedUniqueHeaderName !== DEFAULT_UNIQUE_SESSION_HEADER_NAME_ACU
        ? { uniqueSessionHeaderName: normalizedUniqueHeaderName }
        : {}),
    },
    nonPrefillSupport: draft.nonPrefillSupport === true,
    jsonFormatOutput: draft.jsonFormatOutput === true,
    publicServiceMode: draft.publicServiceMode === true,
  };
}
