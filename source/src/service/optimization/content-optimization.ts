import {
  DEFAULT_CONTENT_OPTIMIZATION_PROMPT_GROUP_ACU
} from '../../shared/defaults-json.js';
import {
  currentJsonTableData_ACU,
  currentChatFileIdentifier_ACU,
  settings_ACU
} from '../runtime/state-manager';
import {
  getChatArray_ACU
} from '../../data/gateways/chat-gateway';
import {
  getPersonaDescription_ACU,
  getCharDescription_ACU
} from '../../data/gateways/host-state-gateway';
import {
  callAIWithPreset_ACU
} from '../ai/api-call';
import {
  applyOptimizationsWithStats_ACU,
  filterOptimizationsByExcludeRules_ACU,
  stripMvuUpdateBlocks_ACU
} from '../../shared/text-optimization';
import {
  logDebug_ACU,
  logError_ACU,
  logWarn_ACU
} from '../../shared/utils';
import {
  sha256HexSync_ACU
} from '../../shared/sha256-sync';
import {
  saveOptimizationBaseToCache_ACU,
  loadOptimizationBaseFromCache_ACU,
  findAutoOptimizationProcessedEntry_ACU,
  recordAutoOptimizationProcessed_ACU
} from '../../data/storage/optimization-cache-storage';
import {
  formatOutlineTableForPlot_ACU,
  formatSummaryIndexForPlot_ACU,
  getLatestAIMessageContent_ACU,
  getLatestUserMessageContent_ACU,
  composeSeedMatchContent_ACU,
  getPlotFromHistory_ACU,
  getWorldbookContentForPlot_ACU,
  parseCalcTags_ACU,
  parseIfBlockRecursive_ACU,
  parseMaxTags_ACU,
  parseMinTags_ACU,
  parseRandomTags_ACU,
  replaceCalcVariables_ACU,
  replaceMaxVariables_ACU,
  replaceMinVariables_ACU,
  replaceRandomVariables_ACU
} from '../runtime/helpers-remaining';
import {
  getSummaryIndexContentForPlot_ACU
} from '../runtime/plot-runtime/plot-data-format';
import {
  replaceDbSqlVariables
} from '../runtime/template-vars/sql-query-var';
import { isAiFloor_ACU } from '../../shared/ai-floor';
import { createUntrustedTemplateGuard_ACU } from '../../shared/untrusted-template-guard';
  export { buildDefaultContentOptimizationPromptGroup_ACU } from '../../shared/defaults';

  
  async function getOptimizationPlaceholders_ACU(userMessage = '') {
    const placeholders = {
      $1: '',
      $5: '',
      $6: '',
      $7: '',
      $8: userMessage,
      $U: '',
      $C: ''
    };
    const plotSettings = settings_ACU.plotSettings || {};

    try {
      placeholders.$1 = await getWorldbookContentForPlot_ACU(plotSettings, userMessage, '');
      placeholders.$1 = parseRandomTags_ACU(placeholders.$1);
      placeholders.$1 = replaceRandomVariables_ACU(placeholders.$1);
      placeholders.$1 = replaceDbSqlVariables(placeholders.$1);
      logDebug_ACU('[正文优化] $1 世界书内容:', placeholders.$1 ? `长度=${placeholders.$1.length}` : '(空)');
    } catch (e) {
      logWarn_ACU('[正文优化] 获取世界书内容失败:', e);
    }

    try {
      const summaryIndexWorldbookContent = await getSummaryIndexContentForPlot_ACU(plotSettings);
      if (typeof summaryIndexWorldbookContent === 'string' && summaryIndexWorldbookContent.trim()) {
        placeholders.$5 = summaryIndexWorldbookContent;
        logDebug_ACU('[正文优化] $5 使用世界书纪要索引条目内容:', placeholders.$5 ? `长度=${placeholders.$5.length}` : '(空)');
      } else if (currentJsonTableData_ACU && typeof currentJsonTableData_ACU === 'object') {
        const summaryIndexResult = formatSummaryIndexForPlot_ACU(currentJsonTableData_ACU);
        if (summaryIndexResult.success) {
          placeholders.$5 = summaryIndexResult.content;
        } else {
          placeholders.$5 = formatOutlineTableForPlot_ACU(currentJsonTableData_ACU);
        }
        logDebug_ACU('[正文优化] $5 未找到世界书纪要索引条目，使用本地表格内容:', placeholders.$5 ? `长度=${placeholders.$5.length}` : '(空)');
      }
    } catch (e) {
      logWarn_ACU('[正文优化] 获取纪要表内容失败:', e);
    }

    try {
      placeholders.$6 = getPlotFromHistory_ACU() || '';
      logDebug_ACU('[正文优化] $6 上轮规划数据:', placeholders.$6 ? `长度=${placeholders.$6.length}` : '(空)');
    } catch (e) {
      logWarn_ACU('[正文优化] 获取上轮规划数据失败:', e);
    }

    try {
      const chat = getChatArray_ACU();
      const contextMessages = chat
        .filter(isAiFloor_ACU)
        .slice(-10)
        .map(msg => `assistant："${msg.mes || ''}"`)
        .join('\n');
      placeholders.$7 = contextMessages ? `以下是前文的故事发展（AI输出）：\n${contextMessages}` : '';
      logDebug_ACU('[正文优化] $7 前文上下文:', placeholders.$7 ? `长度=${placeholders.$7.length}` : '(空)');
    } catch (e) {
      logWarn_ACU('[正文优化] 获取前文上下文失败:', e);
    }

    try {
      placeholders.$U = getPersonaDescription_ACU();
      logDebug_ACU('[正文优化] $U 用户设定:', placeholders.$U ? '成功' : '(空)');
    } catch (e) {
      logWarn_ACU('[正文优化] 获取用户设定失败:', e);
    }

    try {
      placeholders.$C = getCharDescription_ACU();
      logDebug_ACU('[正文优化] $C 角色描述:', placeholders.$C ? '成功' : '(空)');
    } catch (e) {
      logWarn_ACU('[正文优化] 获取角色描述失败:', e);
    }

    return placeholders;
  }

   export async function performContentOptimization_ACU(content: any, options: any = {}) {
     const config = settings_ACU.contentOptimizationSettings || {};
     const maxLength = Math.min(100, Math.max(1, Math.floor(Number(config.maxOptimizations) || 10)));
     const currentLoop = options.currentLoop || 1;
     const totalLoops = config.loopCount || 1;
     const maxRetries = config.retryCount || 3;
      
     logDebug_ACU(`[正文优化] 开始执行正文优化，循环 ${currentLoop}/${totalLoops}，原始内容长度:`, content.length);
      
     const placeholders = await getOptimizationPlaceholders_ACU(options.userMessage || '');
      
     const promptGroup = config.promptGroup && config.promptGroup.length > 0
       ? config.promptGroup
       : DEFAULT_CONTENT_OPTIMIZATION_PROMPT_GROUP_ACU;
      
     const messages = JSON.parse(JSON.stringify(promptGroup));
     const untrustedValues: Record<string, string> = { $CONTENT: stripMvuUpdateBlocks_ACU(String(content ?? '')) };
     for (const [key, value] of Object.entries(placeholders)) {
       if (value && typeof value === 'string') untrustedValues[key] = value;
     }
     const untrustedGuard = createUntrustedTemplateGuard_ACU([
       ...messages.map((item: any) => (typeof item?.content === 'string' ? item.content : '')),
       ...Object.values(untrustedValues),
     ], 'CONTENT_OPTIMIZATION_UNTRUSTED');
     messages.forEach((item: any) => {
       if (item.content && typeof item.content === 'string') {
          item.content = item.content.replace(/优化项数量：1-10个/g, `优化项数量：1-${maxLength}个`);
         item.content = item.content.replace(/\$(?:CONTENT|1|5|6|7|8|U|C)(?![0-9A-Za-z_])/g, (match: string) => (
           Object.prototype.hasOwnProperty.call(untrustedValues, match) ? untrustedGuard.protect(untrustedValues[match]) : match
         ));
         
         item.content = parseRandomTags_ACU(item.content);
         item.content = replaceRandomVariables_ACU(item.content);
         const contextForCalc = { allTablesJson: currentJsonTableData_ACU };
         item.content = parseCalcTags_ACU(item.content, contextForCalc);
         item.content = parseMaxTags_ACU(item.content, contextForCalc);
         item.content = parseMinTags_ACU(item.content, contextForCalc);
         item.content = replaceCalcVariables_ACU(item.content);
         item.content = replaceMaxVariables_ACU(item.content);
         item.content = replaceMinVariables_ACU(item.content);
         item.content = replaceDbSqlVariables(item.content);
         const latestAiContentForConditional = composeSeedMatchContent_ACU(
           getLatestUserMessageContent_ACU(),
           getLatestAIMessageContent_ACU(),
         );
         const latestPlotContentForConditional = getPlotFromHistory_ACU();
         const contextForIf = {
           seedContent: latestAiContentForConditional,
           allTablesJson: currentJsonTableData_ACU,
           plotContent: latestPlotContentForConditional
         };
         item.content = parseIfBlockRecursive_ACU(item.content, contextForIf, 0);
         item.content = untrustedGuard.restore(item.content);
       }
       if (item.role && typeof item.role === 'string') {
         item.role = item.role.toLowerCase();
       }
     });
     
     const apiPreset = config.apiPreset || '';
     logDebug_ACU(`[正文优化] 使用API预设: ${apiPreset || '当前配置'}`);
     const cancelGeneration = contentOptimizationCancelGeneration_ACU;
     const abortController = new AbortController();
     activeContentOptimizationAbortControllers_ACU.add(abortController);
     const assertRunNotCancelled = () => {
       if (contentOptimizationCancelGeneration_ACU !== cancelGeneration) throw new Error('用户终止正文优化');
     };
     try {

     let lastError = null;
     let responseContent = null;

     for (let attempt = 1; attempt <= maxRetries; attempt++) {
       assertRunNotCancelled();
       try {
        logDebug_ACU(`[正文优化] 调用AI API... (尝试 ${attempt}/${maxRetries})`);
        responseContent = await callAIWithPreset_ACU(messages, apiPreset, undefined, abortController.signal, { needsJsonFormat: true, sessionNamespace: 'content-replace' });
         
         if (responseContent) {
           break;
         }
         
         lastError = new Error('AI API 返回空响应');
         logDebug_ACU(`[正文优化] API返回空响应，尝试 ${attempt}/${maxRetries}`);
       } catch (error) {
         assertRunNotCancelled();
         lastError = error;
         logError_ACU(`[正文优化] API调用失败 (尝试 ${attempt}/${maxRetries}):`, error);

         if (attempt < maxRetries) {
           const delayMs = Math.min(1000 * Math.pow(2, attempt - 1), 10000);
           logDebug_ACU(`[正文优化] 等待 ${delayMs}ms 后重试...`);
           await new Promise(resolve => setTimeout(resolve, delayMs));
         }
       }
     }
     assertRunNotCancelled();
     
     if (!responseContent) {
       logError_ACU(`[正文优化] 所有重试均失败 (${maxRetries}次)`);
       return {
         success: false,
         error: lastError ? lastError.message : 'API调用失败，已达到最大重试次数',
         retryExhausted: true
       };
     }
     
     let parseRetryResponseContent = responseContent;
     let parseLastError = null;
     
     for (let parseAttempt = 1; parseAttempt <= maxRetries; parseAttempt++) {
       try {
         const parsed = parseOptimizationResponse_ACU(parseRetryResponseContent, maxLength);
         
         if (!parsed.success) {
           throw new Error(parsed.error || '解析失败');
         }
         
         const exclusion = filterOptimizationsByExcludeRules_ACU(content, parsed.optimizations, {
           excludeRules: config.excludeRules,
           excludeTags: config.excludeTags
         });
         if (exclusion.dropped.length > 0) {
           logDebug_ACU(`[正文优化] 循环 ${currentLoop}/${totalLoops} 有 ${exclusion.dropped.length} 个优化项命中标签排除规则，已按写回保护丢弃（不写回、不计入替换数）`);
         }
         const applied = applyOptimizationsWithStats_ACU(content, exclusion.kept, {
           excludeRules: config.excludeRules,
           excludeTags: config.excludeTags,
           alreadyFiltered: true,
         });
         if (exclusion.kept.length > 0 && applied.appliedCount === 0) {
           logWarn_ACU(`[正文优化] 循环 ${currentLoop}/${totalLoops} 没有可应用的优化项，放弃本轮写回`);
           return {
             success: false,
             noOp: true,
             error: 'AI 返回的优化建议均未匹配到正文',
             failedCount: applied.failedCount,
           };
         }
         
         logDebug_ACU(`[正文优化] 循环 ${currentLoop}/${totalLoops} 完成，共 ${exclusion.kept.length} 个优化项` +
           (exclusion.dropped.length > 0 ? `（另有 ${exclusion.dropped.length} 个被排除规则丢弃）` : ''));
         
         return {
           success: true,
           optimizations: exclusion.kept,
           summary: parsed.summary,
           optimizedContent: applied.content,
           appliedCount: applied.appliedCount,
           failedCount: applied.failedCount
         };
         
       } catch (error) {
         parseLastError = error;
         logError_ACU(`[正文优化] 解析/应用失败 (尝试 ${parseAttempt}/${maxRetries}):`, error);
         
         if (parseAttempt >= maxRetries) {
           break;
         }
         
         const delayMs = Math.min(1000 * Math.pow(2, parseAttempt - 1), 10000);
         logDebug_ACU(`[正文优化] 等待 ${delayMs}ms 后重新请求优化结果...`);
         await new Promise(resolve => setTimeout(resolve, delayMs));
         assertRunNotCancelled();

         try {
           logDebug_ACU(`[正文优化] 重新调用AI API以获取更干净的优化结果... (尝试 ${parseAttempt + 1}/${maxRetries})`);
           parseRetryResponseContent = await callAIWithPreset_ACU(messages, apiPreset, undefined, abortController.signal, { needsJsonFormat: true, sessionNamespace: 'content-replace' });
           if (!parseRetryResponseContent) {
             throw new Error('重试请求未返回有效内容');
           }
         } catch (retryError) {
           assertRunNotCancelled();
           parseLastError = retryError;
           logError_ACU(`[正文优化] 解析失败后的重新请求失败 (尝试 ${parseAttempt + 1}/${maxRetries}):`, retryError);
           if (parseAttempt >= maxRetries - 1) {
             break;
           }
         }
       }
     }
     
     return { success: false, error: parseLastError?.message || '解析失败' };
     } finally {
       activeContentOptimizationAbortControllers_ACU.delete(abortController);
     }
   }

  function parseOptimizationResponse_ACU(responseContent: string, maxOptimizations = 10) {
    function extractBalancedJsonObject_ACU(text: string) {
      const start = text.indexOf('{');
      if (start < 0) return '';

      let depth = 0;
      let inString = false;
      let escaped = false;

      for (let i = start; i < text.length; i++) {
        const ch = text[i];

        if (escaped) {
          escaped = false;
          continue;
        }

        if (ch === '\\') {
          escaped = true;
          continue;
        }

        if (ch === '"') {
          inString = !inString;
          continue;
        }

        if (inString) continue;

        if (ch === '{') depth++;
        if (ch === '}') {
          depth--;
          if (depth === 0) {
            return text.slice(start, i + 1);
          }
        }
      }

      return text.slice(start);
    }

    function sanitizeOptimizationJson_ACU(jsonStr: string) {
      if (!jsonStr) return '';

      let sanitized = String(jsonStr)
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/\s*```$/i, '')
        .replace(/[\u201C\u201D]/g, '"')
        .replace(/[\u2018\u2019]/g, "'")
        .replace(/^[^\{]*?(\{)/s, '$1')
        .trim();

      sanitized = extractBalancedJsonObject_ACU(sanitized) || sanitized;

      sanitized = sanitized
        .replace(/,\s*([}\]])/g, '$1')
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n');

      return sanitized;
    }

    function normalizeOptimizationItem_ACU(opt: any) {
      if (!opt || typeof opt !== 'object') return null;

      const type = typeof opt.type === 'string' ? opt.type.trim() : 'replace';
      const original = typeof opt.original === 'string' ? opt.original.trim() : '';
      const optimized = typeof opt.optimized === 'string' ? opt.optimized.trim() : '';
      const plan = [opt.plan, opt.reason, opt.strategy, opt.description, opt.note]
        .find(value => typeof value === 'string' && value.trim())?.trim() || '';

      if (type !== 'replace' || !original || !optimized) {
        return null;
      }

      return {
        type: 'replace',
        original,
        plan,
        optimized
      };
    }

    function extractStringField_ACU(source: string, fieldName: string) {
      if (typeof source !== 'string' || !fieldName) return '';
      const fieldPattern = new RegExp(`"${fieldName}"\\s*:\\s*"`);
      const match = fieldPattern.exec(source);
      if (!match) return '';

      let i = match.index + match[0].length;
      let result = '';
      let escaped = false;

      while (i < source.length) {
        const ch = source[i];

        if (escaped) {
          result += ch;
          escaped = false;
          i++;
          continue;
        }

        if (ch === '\\') {
          result += ch;
          escaped = true;
          i++;
          continue;
        }

        if (ch === '"') {
          break;
        }

        result += ch;
        i++;
      }

      return result
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '\r')
        .replace(/\\t/g, '\t')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
    }

    function salvageOptimizationResponse_ACU(rawText: string) {
      if (typeof rawText !== 'string' || !rawText.trim()) return null;

      const containerText = extractBalancedJsonObject_ACU(rawText) || rawText;
      const arrayMatch = containerText.match(/"optimizations"\s*:\s*\[/);
      if (!arrayMatch) return null;

      const arrayStart = containerText.indexOf('[', arrayMatch.index);
      if (arrayStart < 0) return null;

      let depth = 0;
      let inString = false;
      let escaped = false;
      let arrayEnd = -1;

      for (let i = arrayStart; i < containerText.length; i++) {
        const ch = containerText[i];

        if (escaped) {
          escaped = false;
          continue;
        }

        if (ch === '\\') {
          escaped = true;
          continue;
        }

        if (ch === '"') {
          inString = !inString;
          continue;
        }

        if (inString) continue;

        if (ch === '[') depth++;
        if (ch === ']') {
          depth--;
          if (depth === 0) {
            arrayEnd = i;
            break;
          }
        }
      }

      if (arrayEnd < 0) return null;

      const arrayContent = containerText.slice(arrayStart + 1, arrayEnd);
      const objects = [];
      let objStart = -1;
      depth = 0;
      inString = false;
      escaped = false;

      for (let i = 0; i < arrayContent.length; i++) {
        const ch = arrayContent[i];

        if (escaped) {
          escaped = false;
          continue;
        }

        if (ch === '\\') {
          escaped = true;
          continue;
        }

        if (ch === '"') {
          inString = !inString;
          continue;
        }

        if (inString) continue;

        if (ch === '{') {
          if (depth === 0) objStart = i;
          depth++;
        } else if (ch === '}') {
          depth--;
          if (depth === 0 && objStart >= 0) {
            objects.push(arrayContent.slice(objStart, i + 1));
            objStart = -1;
          }
        }
      }

      const planFieldCandidates = ['plan', 'reason', 'strategy', 'description', 'note'];
      const optimizations = objects
        .map(objText => {
          const fallbackPlan = planFieldCandidates
            .map(field => extractStringField_ACU(objText, field))
            .find(value => value && value.trim()) || '';

          return normalizeOptimizationItem_ACU({
            type: extractStringField_ACU(objText, 'type') || 'replace',
            original: extractStringField_ACU(objText, 'original'),
            plan: fallbackPlan,
            optimized: extractStringField_ACU(objText, 'optimized')
          });
        })
        .filter(Boolean)
        .slice(0, maxOptimizations);

      if (!optimizations.length) return null;

      return {
        success: true,
        optimizations,
        summary: extractStringField_ACU(containerText, 'summary') || ''
      };
    }

    try {
      let jsonStr = responseContent;
      const jsonMatch = responseContent.match(/```json\s*([\s\S]*?)\s*```/i);
      if (jsonMatch) {
        jsonStr = jsonMatch[1];
      } else {
        jsonStr = extractBalancedJsonObject_ACU(responseContent) || responseContent;
      }

      const sanitizedJson = sanitizeOptimizationJson_ACU(jsonStr);
      const parsed = JSON.parse(sanitizedJson);

      if (!parsed || !Array.isArray(parsed.optimizations)) {
        return { success: false, error: '响应格式错误：缺少 optimizations 数组' };
      }

      const optimizations = parsed.optimizations
        .slice(0, maxOptimizations)
        .map(normalizeOptimizationItem_ACU)
        .filter(Boolean);

      return {
        success: true,
        optimizations,
        summary: typeof parsed.summary === 'string' ? parsed.summary : ''
      };

    } catch (error) {
      const salvaged = salvageOptimizationResponse_ACU(responseContent);
      if (salvaged) {
        logDebug_ACU('[正文优化] JSON标准解析失败，已使用容错提取恢复优化结果');
        return salvaged;
      }
      logError_ACU('[正文优化] JSON解析失败:', error);
      return { success: false, error: 'JSON解析失败: ' + error.message };
    }
  }
  
 
  export let contentOptimizationAbortRequested_ACU = false;
  let contentOptimizationCancelGeneration_ACU = 0;
  const activeContentOptimizationAbortControllers_ACU = new Set<AbortController>();
  export let optimizationProgressToast_ACU: any = null;
  let lastOptimizedMessageMeta_ACU: any = null;

  export function setLastOptimizationBase_ACU(payload: any = {}) {
    const cache = {
      messageIndex: Number.isInteger(payload.messageIndex) ? payload.messageIndex : -1,
      messageId: payload.messageId ?? null,
      baseContent: typeof payload.baseContent === 'string' ? payload.baseContent : '',
      chatKey: String(currentChatFileIdentifier_ACU || ''),
      updatedAt: Date.now()
    };

    lastOptimizedMessageMeta_ACU = cache;
    saveOptimizationBaseToCache_ACU(cache);

    return cache;
  }

  function isOptimizationBaseInCurrentChat_ACU(cache: any): boolean {
    if (!cache?.chatKey) return true;
    return String(cache.chatKey) === String(currentChatFileIdentifier_ACU || '');
  }

  export function getLastOptimizationBase_ACU() {
    if (lastOptimizedMessageMeta_ACU?.baseContent) {
      if (!isOptimizationBaseInCurrentChat_ACU(lastOptimizedMessageMeta_ACU)) {
        lastOptimizedMessageMeta_ACU = null;
      } else {
        return lastOptimizedMessageMeta_ACU;
      }
    }

    const cachedBase = loadOptimizationBaseFromCache_ACU();
    if (cachedBase?.baseContent && isOptimizationBaseInCurrentChat_ACU(cachedBase)) {
      lastOptimizedMessageMeta_ACU = cachedBase;
      return cachedBase;
    }

    return null;
  }


  export function computeAutoOptimizationContentHash_ACU(content: any): string {
    return sha256HexSync_ACU(stripMvuUpdateBlocks_ACU(typeof content === 'string' ? content : String(content ?? '')));
  }

  export function shouldSkipDuplicateAutoContentOptimization_ACU(messageId: any, content: any): boolean {
    if (messageId === null || messageId === undefined) return false;
    if (typeof content !== 'string' || content.length === 0) return false;

    try {
      const entry = findAutoOptimizationProcessedEntry_ACU(
        messageId,
        String(currentChatFileIdentifier_ACU ?? '')
      );
      if (!entry?.contentHash) return false;

      return entry.contentHash === computeAutoOptimizationContentHash_ACU(content);
    } catch (error) {
      logDebug_ACU('[正文优化] 读取自动替换已处理集合失败，按放行处理:', error);
      return false;
    }
  }

  export function recordAutoContentOptimizationProcessed_ACU(payload: any = {}) {
    const messageId = payload?.messageId;
    if (messageId === null || messageId === undefined) return null;
    const content = typeof payload?.content === 'string' ? payload.content : '';
    if (!content) return null;

    return recordAutoOptimizationProcessed_ACU({
      messageIndex: Number.isInteger(payload?.messageIndex) ? payload.messageIndex : -1,
      messageId,
      contentHash: computeAutoOptimizationContentHash_ACU(content),
      chatKey: String(currentChatFileIdentifier_ACU ?? ''),
      updatedAt: Date.now()
    });
  }

  export function cancelContentOptimization_ACU(reason = '正文优化已由用户终止。'): { cancelled: boolean; reason: string } {
    contentOptimizationAbortRequested_ACU = true;
    contentOptimizationCancelGeneration_ACU += 1;
    for (const controller of activeContentOptimizationAbortControllers_ACU) {
      try { controller.abort(); } catch {  }
    }
    return { cancelled: true, reason };
  }

  export function trackContentOptimizationAbort_ACU(): { signal: AbortSignal; release: () => void } {
    const controller = new AbortController();
    activeContentOptimizationAbortControllers_ACU.add(controller);
    return {
      signal: controller.signal,
      release: () => { activeContentOptimizationAbortControllers_ACU.delete(controller); },
    };
  }

  export function ensureOptimizationNotCancelled_ACU() {
    if (contentOptimizationAbortRequested_ACU) {
      throw new Error('用户终止正文优化');
    }
  }


export function _set_optimizationProgressToast_ACU(v: any) { optimizationProgressToast_ACU = v; }
export function _set_contentOptimizationAbortRequested_ACU(v: any) { contentOptimizationAbortRequested_ACU = v; }
