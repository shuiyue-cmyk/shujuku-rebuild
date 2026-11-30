import {
  currentAbortController_ACU,
  trackAbortController_ACU,
  untrackAbortController_ACU,
  _set_currentAbortController_ACU
} from '../../runtime/state-manager';
import {
  getApiConfigByPreset_ACU,
  buildCustomApiRequestBody_ACU,
  postChatCompletion_ACU,
  postChatCompletionTurn_ACU
} from '../api-call';
import {
  buildTableFillNativeTools_ACU,
  buildTableSqlToolPrompt_ACU,
  resolveTableFillToolTurn_ACU,
  shouldUseTableFillNativeTools_ACU
} from './table-fill-tools';
import { acquirePresetRateLimitSlot_ACU } from '../preset-rate-limiter';
import {
  currentJsonTableData_ACU,
  settings_ACU
} from '../../runtime/state-manager';
import {
  getPersonaDescription_ACU,
  getCharDescription_ACU
} from '../../../data/gateways/host-state-gateway';
import {
  logDebug_ACU,
  logError_ACU,
  logWarn_ACU,
  normalizeExcludeRules_ACU
} from '../../../shared/utils';
import {
  applyExcludeRulesToText_ACU,
  getLatestAIMessageContent_ACU,
  getPlotFromHistory_ACU,
  parseIfBlocksInContent_ACU,
  parseRandomTags_ACU,
  replaceRandomVariables_ACU
} from '../../runtime/helpers-remaining';
import {
  replaceDbSqlVariables
} from '../../runtime/template-vars/sql-query-var';
import {
  isSqliteMode
} from '../../table/storage-mode';
import { createUntrustedTemplateGuard_ACU } from '../../../shared/untrusted-template-guard';
import { withTableFillRetryHistory_ACU } from './table-fill-retry';
import { runWithAbortSignal_ACU } from '../../../shared/abort-signal';

export class RetryableAiResponseError_ACU extends Error {
  readonly code = 'empty_or_invalid_api_response';

  constructor(message = 'API响应格式不正确或内容为空。', readonly rawResponse = '') {
    super(message);
    this.name = 'RetryableAiResponseError';
  }
}

  function normalizeRoleForApi_ACU(role: any) {
    const ru = String(role || '').toUpperCase();
    const rl = String(role || '').toLowerCase();
    if (ru === 'AI' || ru === 'ASSISTANT' || rl === 'assistant') return 'assistant';
    if (ru === 'SYSTEM' || rl === 'system') return 'system';
    if (ru === 'USER' || rl === 'user') return 'user';
    return 'user';
  }

  export async function callCustomOpenAI_ACU(dynamicContent: any, abortController: AbortController | null = null, options: any = null) {
    const localAbortController = abortController || new AbortController();
    _set_currentAbortController_ACU(localAbortController);
    trackAbortController_ACU(localAbortController);
    const abortSignal = localAbortController.signal;

    try {
        abortSignal.throwIfAborted();

        const effectiveTableApiPreset = options?.tableApiPreset !== undefined
            ? String(options.tableApiPreset)
            : (settings_ACU.tableApiPreset || '');
        const apiPresetConfig = getApiConfigByPreset_ACU(effectiveTableApiPreset);
        const effectiveApiMode = apiPresetConfig.apiMode;
        const effectiveApiConfig = apiPresetConfig.apiConfig;
        const effectiveTavernProfile = apiPresetConfig.tavernProfile;

        const messages: Array<{ role: string; content: string }> = [];
        const sqliteMode = isSqliteMode();
        const charCardPromptSetting = settings_ACU.charCardPrompt;

        let promptSegments = [];
        if (Array.isArray(charCardPromptSetting)) {
            promptSegments = charCardPromptSetting;
        } else if (typeof charCardPromptSetting === 'string') {
            promptSegments = [{ role: 'USER', content: charCardPromptSetting }];
        }

        const fillRequestWantsStream = effectiveApiConfig.streamingEnabled !== undefined
            ? effectiveApiConfig.streamingEnabled === true
            : settings_ACU.streamingEnabled === true;
        const fillNativeToolsOn = shouldUseTableFillNativeTools_ACU({
            enabled: settings_ACU.tableFillNativeToolsEnabled === true,
            streaming: fillRequestWantsStream,
        });
        if (fillNativeToolsOn) {
            promptSegments = promptSegments.map((segment: any) => (
                (segment?.mainSlot === 'A' || segment?.isMain) && typeof segment?.content === 'string'
                    ? { ...segment, content: buildTableSqlToolPrompt_ACU(segment.content) }
                    : segment
            ));
        }

        let userInfoContent_Table = '';
        try {
          userInfoContent_Table = getPersonaDescription_ACU();
          logDebug_ACU(`[填表] $U (persona_description) 获取结果: ${userInfoContent_Table ? '成功' : '为空'}`);
        } catch (e) {
          logWarn_ACU('[填表] 获取用户设定描述时出错:', e);
          userInfoContent_Table = '';
        }

        let charInfoContent_Table = '';
        try {
          charInfoContent_Table = getCharDescription_ACU();
          logDebug_ACU(`[填表] $C (char_description) 获取结果: ${charInfoContent_Table ? '成功，长度=' + charInfoContent_Table.length : '为空'}`);
        } catch (e) {
          logWarn_ACU('[填表] 获取角色描述时出错:', e);
          charInfoContent_Table = '';
        }

        const lastPlotContent = getPlotFromHistory_ACU();
        logDebug_ACU('[填表] $6 上轮规划数据:', lastPlotContent ? `长度=${lastPlotContent.length}` : '(空)');

        const tableExcludeTags = (settings_ACU.tableContextExcludeTags || '').trim();
        const tableExcludeRules = normalizeExcludeRules_ACU(settings_ACU.tableContextExcludeRules, tableExcludeTags);
        const filterTableInjectedContent = (value: any, placeholderKey = '') => {
            const text = value !== undefined && value !== null ? String(value) : '';
            if (!['$0', '$1', '$4', '$6', '$8', '$9', '$U', '$C'].includes(placeholderKey)) return text;
            return applyExcludeRulesToText_ACU(text, { excludeRules: tableExcludeRules, excludeTags: tableExcludeTags });
        };
        const wrapUntrusted = (text: string, label: string) => text ? `<${label}>\n${text}\n</${label}>` : text;
        const untrustedPlaceholderValues: Record<string, string> = {
            '$0': filterTableInjectedContent(wrapUntrusted(dynamicContent.tableDataText, 'table_data'), '$0'),
            '$1': filterTableInjectedContent(dynamicContent.messagesText, '$1'),
            '$4': filterTableInjectedContent(wrapUntrusted(dynamicContent.worldbookContent, 'worldbook_data'), '$4'),
            '$6': filterTableInjectedContent(lastPlotContent || '', '$6'),
            '$8': filterTableInjectedContent(dynamicContent.manualExtraHint || '', '$8'),
            '$9': filterTableInjectedContent(wrapUntrusted(dynamicContent.worldbookDatabaseExcludedContent || '', 'worldbook_data'), '$9'),
            '$U': filterTableInjectedContent(userInfoContent_Table, '$U'),
            '$C': filterTableInjectedContent(charInfoContent_Table, '$C'),
        };

        const resolvedTableTokensBySegment: Array<Array<{ raw: string; value: string }>> = [];
        for (const segment of promptSegments) {
            const trustedContent = String(segment?.content ?? '');
            const resolvedTokens: Array<{ raw: string; value: string }> = [];
            const seenTableTokens = new Set<string>();
            for (const match of trustedContent.matchAll(/\{\{([^{}]+)\}\}/g)) {
                const raw = String(match[0] || '');
                if (!raw || seenTableTokens.has(raw)) continue;
                seenTableTokens.add(raw);
                if (typeof dynamicContent?.resolveTableWorldbookContent !== 'function') continue;
                const tableName = String(match[1] || '');
                try {
                    const resolvedContent = await dynamicContent.resolveTableWorldbookContent(tableName);
                    if (typeof resolvedContent === 'string') resolvedTokens.push({ raw, value: resolvedContent });
                } catch (error) {
                    logWarn_ACU(`[填表] 无法解析表名占位符 "${tableName}"，保留原 token。`, error);
                }
            }
            resolvedTableTokensBySegment.push(resolvedTokens);
        }

        const untrustedGuard = createUntrustedTemplateGuard_ACU([
            ...promptSegments.map(segment => segment?.content ?? ''),
            ...Object.values(untrustedPlaceholderValues),
            ...resolvedTableTokensBySegment.flat().map(token => token.value),
        ], 'TABLE_FILL_UNTRUSTED');

        try {
            for (let segmentIndex = 0; segmentIndex < promptSegments.length; segmentIndex += 1) {
                const segment = promptSegments[segmentIndex];
                let finalContent = String(segment?.content ?? '');
                finalContent = finalContent.replace(/\$(?:0|1|4|6|8|9|U|C)(?![0-9A-Za-z_])/g, (match: string) => (
                    untrustedGuard.protect(untrustedPlaceholderValues[match])
                ));
                for (const token of resolvedTableTokensBySegment[segmentIndex] || []) {
                    finalContent = finalContent.split(token.raw).join(untrustedGuard.protect(token.value));
                }

                if (typeof (globalThis as any).EjsTemplate?.evalTemplate === 'function') {
                  try {
                    finalContent = await runWithAbortSignal_ACU(abortSignal, () =>
                      (globalThis as any).EjsTemplate.evalTemplate(finalContent));
                    logDebug_ACU('[填表] 已通过 st-prompt-template 处理提示词');
                  } catch (e) {
                    abortSignal.throwIfAborted();
                    if ((e as { name?: string })?.name === 'AbortError') throw e;
                    logWarn_ACU('[填表] st-prompt-template 处理失败，使用原始内容:', e);
                  }
                }

                abortSignal.throwIfAborted();
                finalContent = parseRandomTags_ACU(finalContent);
                finalContent = replaceRandomVariables_ACU(finalContent);

                finalContent = replaceDbSqlVariables(finalContent);

                if (settings_ACU.promptTemplateSettings?.enabled !== false) {
                  const conditionalSeedContent = typeof dynamicContent?.conditionalSeedContent === 'string'
                    ? dynamicContent.conditionalSeedContent
                    : getLatestAIMessageContent_ACU();
                  const templateContext = {
                    seedContent: conditionalSeedContent,
                    allTablesJson: currentJsonTableData_ACU,
                    plotContent: lastPlotContent || ''
                  };
                  finalContent = parseIfBlocksInContent_ACU(finalContent, templateContext, 0);
                }

                messages.push({ role: normalizeRoleForApi_ACU(segment.role), content: finalContent });
            }
        } finally {
            for (const message of messages) message.content = untrustedGuard.restore(message.content);
        }

        const requestMessages = withTableFillRetryHistory_ACU(messages, options?.tableFillRetryHistory, { tools: fillNativeToolsOn });
        const reportTableFillResponse = (raw: string) => {
            try { options?.onTableFillResponse?.(raw); } catch {  }
        };

        logDebug_ACU('Final messages array being sent to API:', requestMessages);
        logDebug_ACU(`使用API预设: ${effectiveTableApiPreset || '当前配置'}, 模式: ${effectiveApiMode}`);

        if (!effectiveApiConfig.url || !effectiveApiConfig.model) {
            throw new Error('自定义API的URL或模型未配置。');
        }
        if (apiPresetConfig.publicServiceMode) {
            await acquirePresetRateLimitSlot_ACU(effectiveTableApiPreset || '_current_config', { signal: abortSignal });
        }
        logDebug_ACU('ACU: 调用后端生成 API, Model:', effectiveApiConfig.model);
        if (fillNativeToolsOn) {
            const turn = await postChatCompletionTurn_ACU(buildCustomApiRequestBody_ACU(requestMessages, effectiveApiConfig, { stripModelPrefix: false, nonPrefillSupport: apiPresetConfig.nonPrefillSupport, sessionNamespace: 'table-fill', tools: buildTableFillNativeTools_ACU(sqliteMode), toolChoice: 'auto' }), abortSignal);
            const rawTurn = [
                typeof turn?.content === 'string' ? turn.content : '',
                ...(turn?.toolCalls || []).map(call => `${call.name}(${call.arguments})`),
            ].filter(Boolean).join('\n');
            reportTableFillResponse(rawTurn);
            const resolved = resolveTableFillToolTurn_ACU(turn ?? { content: '', toolCalls: [] });
            if (!resolved.ok) throw new RetryableAiResponseError_ACU((resolved as { ok: false; error: string }).error, rawTurn);
            if (resolved.viaTool) logDebug_ACU('[填表] 原生工具调用已合成为 <tableEdit>，走既有解析链。');
            if (resolved.text) {
                return resolved.text.trim();
            }
            throw new RetryableAiResponseError_ACU(undefined, rawTurn);
        }
        const content = await postChatCompletion_ACU(buildCustomApiRequestBody_ACU(requestMessages, effectiveApiConfig, { stripModelPrefix: false, nonPrefillSupport: apiPresetConfig.nonPrefillSupport, sessionNamespace: 'table-fill' }), abortSignal);
        if (content) {
            const trimmed = content.trim();
            reportTableFillResponse(trimmed);
            return trimmed;
        }
        throw new RetryableAiResponseError_ACU();
    } finally {
        untrackAbortController_ACU(localAbortController);
        if (currentAbortController_ACU === localAbortController) {
            _set_currentAbortController_ACU(null);
        }
    }
  }


  export interface AiUsageMetadata_ACU {
    promptTokens?: number;
    completionTokens?: number;
    cachedTokens?: number;
    cacheWriteTokens?: number;
  }

  function toUsageCount_ACU(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 0
      ? value
      : undefined;
  }

  function firstUsageCount_ACU(...values: unknown[]): number | undefined {
    for (const value of values) {
      const count = toUsageCount_ACU(value);
      if (count !== undefined) return count;
    }
    return undefined;
  }

  function mergeAiUsageMetadata_ACU(
    current: AiUsageMetadata_ACU | null,
    incoming: AiUsageMetadata_ACU | null,
  ): AiUsageMetadata_ACU | null {
    if (!incoming) return current;
    const merged: AiUsageMetadata_ACU = current ? { ...current } : {};
    if (incoming.promptTokens !== undefined) merged.promptTokens = incoming.promptTokens;
    if (incoming.completionTokens !== undefined) merged.completionTokens = incoming.completionTokens;
    if (incoming.cachedTokens !== undefined) merged.cachedTokens = incoming.cachedTokens;
    if (incoming.cacheWriteTokens !== undefined) merged.cacheWriteTokens = incoming.cacheWriteTokens;
    return merged;
  }

  function extractResponseUsageMetadata_ACU(raw: any): AiUsageMetadata_ACU | null {
    return mergeAiUsageMetadata_ACU(
      extractAiUsageMetadata_ACU(raw?.usage),
      extractAiUsageMetadata_ACU(raw?.usageMetadata),
    );
  }

  export function extractAiUsageMetadata_ACU(raw: any): AiUsageMetadata_ACU | null {
    if (!raw || typeof raw !== 'object') return null;
    const promptTokens = firstUsageCount_ACU(raw.prompt_tokens, raw.input_tokens, raw.promptTokenCount);
    const completionTokens = firstUsageCount_ACU(raw.completion_tokens, raw.output_tokens, raw.candidatesTokenCount);
    const cachedTokens = firstUsageCount_ACU(
      raw.prompt_tokens_details?.cached_tokens,
      raw.input_tokens_details?.cached_tokens,
      raw.cache_read_input_tokens,
      raw.prompt_cache_hit_tokens,
      raw.cachedContentTokenCount,
    );
    const cacheWriteTokens = firstUsageCount_ACU(
      raw.cache_creation_input_tokens,
      raw.cache_write_input_tokens,
      raw.cache_write_tokens,
    );

    const usage: AiUsageMetadata_ACU = {};
    if (promptTokens !== undefined) usage.promptTokens = promptTokens;
    if (completionTokens !== undefined) usage.completionTokens = completionTokens;
    if (cachedTokens !== undefined) usage.cachedTokens = cachedTokens;
    if (cacheWriteTokens !== undefined) usage.cacheWriteTokens = cacheWriteTokens;
    return Object.keys(usage).length ? usage : null;
  }

  async function parseNonStreamResponse_ACU(response: any, onUsage?: (usage: AiUsageMetadata_ACU) => void) {
    try {
        const data = await response.json();
        const usage = extractResponseUsageMetadata_ACU(data);
        if (usage && onUsage) {
          try { onUsage(usage); } catch {  }
        }
        if (data?.choices?.[0]?.message?.content) {
            return data.choices[0].message.content;
        }
        if (data?.content) {
            return data.content;
        }
        if (typeof data === 'string') {
            return data;
        }
        logError_ACU('[parseNonStreamResponse] Unknown response format:', data);
        return null;
    } catch (e: any) {
        if (e?.name === 'AbortError') throw e;
        logError_ACU('[parseNonStreamResponse] Failed to parse response:', e);
        return null;
    }
  }

  async function readStreamBodyText_ACU(response: any, onProgress?: () => void): Promise<string> {
    const reader = onProgress && typeof response?.body?.getReader === 'function' ? response.body.getReader() : null;
    if (!reader) return await response.text();
    const decoder = new TextDecoder();
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      try { onProgress!(); } catch {  }
      text += typeof value === 'string' ? value : decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  }

  async function parseStreamResponse_ACU(response: any, onUsage?: (usage: AiUsageMetadata_ACU) => void, onProgress?: () => void) {
    try {
      const text = await readStreamBodyText_ACU(response, onProgress);
      let result = '';
      let sawDone = false;
      let capturedUsage: AiUsageMetadata_ACU | null = null;
      for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice(5).trim();
        if (!payload) continue;
        if (payload === '[DONE]') {
          sawDone = true;
          continue;
        }
        try {
          const data = JSON.parse(payload);
          const delta = data?.choices?.[0]?.delta?.content;
          if (typeof delta === 'string') { result += delta; }
          const usage = extractResponseUsageMetadata_ACU(data);
          capturedUsage = mergeAiUsageMetadata_ACU(capturedUsage, usage);
          if (data?.type === 'content_block_delta' && data?.delta?.type === 'text_delta' && typeof data?.delta?.text === 'string') {
            result += data.delta.text;
          } else if (data?.type === 'message_stop') {
            sawDone = true;
          }
          if (data?.choices?.[0]?.finish_reason) sawDone = true;
          if (data?.type === 'response.output_text.delta' && typeof data?.delta === 'string') {
            result += data.delta;
          } else if (data?.type === 'response.completed') {
            sawDone = true;
          }
          if (data?.event_type === 'step.start' && data?.step?.type === 'model_output' && Array.isArray(data.step.content)) {
            for (const block of data.step.content) {
              if (block?.type === 'text' && typeof block.text === 'string') result += block.text;
            }
          } else if (data?.event_type === 'step.delta' && data?.delta?.type === 'text' && typeof data?.delta?.text === 'string') {
            result += data.delta.text;
          } else if (data?.event_type === 'interaction.completed') {
            sawDone = true;
          }
          const geminiCandidate = Array.isArray(data?.candidates) ? data.candidates[0] : null;
          if (geminiCandidate && typeof geminiCandidate === 'object') {
            const parts = Array.isArray(geminiCandidate?.content?.parts) ? geminiCandidate.content.parts : [];
            for (const part of parts) {
              if (typeof part?.text === 'string' && part.thought !== true) result += part.text;
            }
            if (geminiCandidate.finishReason) sawDone = true;
          }
        } catch {
        }
      }
      if (capturedUsage && onUsage) {
        try { onUsage(capturedUsage); } catch {  }
      }
      if (!sawDone) {
        logWarn_ACU(`[parseStreamResponse] 流式响应未收到 [DONE]（可能被网络中断/截断），丢弃已收集的部分内容，长度: ${result.length}`);
        return null;
      }
      if (!result) {
        logWarn_ACU('[parseStreamResponse] 流式响应未解析出任何内容。');
      }
      return result || null;
    } catch (e: any) {
      if (e?.name === 'AbortError') throw e;
      logError_ACU('[parseStreamResponse] Failed to parse stream:', e);
      return null;
    }
  }

  export async function handleApiResponse_ACU(
    response: any,
    requestWantsStream?: boolean,
    onUsage?: (usage: AiUsageMetadata_ACU) => void,
    options?: { onProgress?: () => void },
  ) {
    const wantsStream = requestWantsStream !== undefined
      ? requestWantsStream === true
      : settings_ACU.streamingEnabled === true;
    if (wantsStream) {
      return await parseStreamResponse_ACU(response, onUsage, options?.onProgress);
    }
    return await parseNonStreamResponse_ACU(response, onUsage);
  }
