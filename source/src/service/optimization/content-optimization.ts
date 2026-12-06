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
import { normalizeContextLimitTokens_ACU } from '../../shared/token-estimate';
import {
  filterCollectedWorldbookEntries_ACU,
  formatWorldbookEntriesText_ACU,
  resolvePresetApiConfigFromSettings_ACU,
  trimWorldbookContextIfNeeded_ACU,
  type CollectedWorldbookEntriesMeta_ACU,
} from '../ai/context-limit-trimmer';
/**
 * service/optimization/content-optimization.ts — 正文优化服务逻辑
 * 从 src/core/02_storage_and_profile.js:630~1325 迁移而来。
 */
  // buildDefaultContentOptimizationPromptGroup_ACU 已移至 shared/defaults.ts
  // 此处 re-export 保持向后兼容
  export { buildDefaultContentOptimizationPromptGroup_ACU } from '../../shared/defaults';

  // --- [正文优化] 核心函数 ---
  
  /**
   * 获取正文优化使用的占位符内容
   * @param {string} userMessage - 用户消息（用于$8占位符）
   * @returns {Promise<object>} 占位符内容映射
   */
  async function getOptimizationPlaceholders_ACU(
    userMessage = '',
    options?: { onWorldbookCollected?: (meta: CollectedWorldbookEntriesMeta_ACU) => void },
  ) {
    const placeholders = {
      $1: '',   // 世界书内容
      $5: '',   // 纪要表/总体大纲表内容
      $6: '',   // 上一轮剧情规划数据
      $7: '',   // 前文上下文
      $8: userMessage,  // 本轮用户输入
      $U: '',   // 用户设定描述
      $C: ''    // 角色描述
    };
    const plotSettings = settings_ACU.plotSettings || {};

    try {
      // $1: 世界书内容（使用剧情推进的世界书读取逻辑）
      placeholders.$1 = await (getWorldbookContentForPlot_ACU as any)(
        plotSettings,
        userMessage,
        '',
        options?.onWorldbookCollected ? { onCollected: options.onWorldbookCollected } : [],
      );
      // [新增] 对世界书内容进行随机数处理
      placeholders.$1 = parseRandomTags_ACU(placeholders.$1);
      placeholders.$1 = replaceRandomVariables_ACU(placeholders.$1);
      // [P4] {[db...]}/{[sql...]} 值替换（SQLite 模式下）
      placeholders.$1 = replaceDbSqlVariables(placeholders.$1);
      logDebug_ACU('[正文优化] $1 世界书内容:', placeholders.$1 ? `长度=${placeholders.$1.length}` : '(空)');
    } catch (e) {
      logWarn_ACU('[正文优化] 获取世界书内容失败:', e);
    }

    try {
      // $5: 纪要索引内容。交火模式会先覆盖世界书“纪要索引”条目；读取不到时再回退本地纪要表/总体大纲。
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
      // $6: 上一轮剧情规划数据
      placeholders.$6 = getPlotFromHistory_ACU() || '';
      logDebug_ACU('[正文优化] $6 上轮规划数据:', placeholders.$6 ? `长度=${placeholders.$6.length}` : '(空)');
    } catch (e) {
      logWarn_ACU('[正文优化] 获取上轮规划数据失败:', e);
    }

    try {
      // $7: 前文上下文（仅AI输出）
      const chat = getChatArray_ACU();
      const contextMessages = chat
        .filter(isAiFloor_ACU)
        .slice(-10) // 最近10条AI消息
        .map(msg => `assistant："${msg.mes || ''}"`)
        .join('\n');
      placeholders.$7 = contextMessages ? `以下是前文的故事发展（AI输出）：\n${contextMessages}` : '';
      logDebug_ACU('[正文优化] $7 前文上下文:', placeholders.$7 ? `长度=${placeholders.$7.length}` : '(空)');
    } catch (e) {
      logWarn_ACU('[正文优化] 获取前文上下文失败:', e);
    }

    try {
      // $U: 用户设定描述 (persona_description)
      placeholders.$U = getPersonaDescription_ACU();
      logDebug_ACU('[正文优化] $U 用户设定:', placeholders.$U ? '成功' : '(空)');
    } catch (e) {
      logWarn_ACU('[正文优化] 获取用户设定失败:', e);
    }

    try {
      // $C: 角色描述 (char_description)
      placeholders.$C = getCharDescription_ACU();
      logDebug_ACU('[正文优化] $C 角色描述:', placeholders.$C ? '成功' : '(空)');
    } catch (e) {
      logWarn_ACU('[正文优化] 获取角色描述失败:', e);
    }

    return placeholders;
  }

  /**
   * 执行正文优化
   * @param {string} content - 需要优化的正文内容
   * @param {object} options - 优化选项
   * @param {number} options.currentLoop - 当前循环次数
   * @param {string} options.userMessage - 用户消息（用于占位符）
   * @returns {Promise<object>} 优化结果 { success, optimizations, summary, optimizedContent }
   */
   export async function performContentOptimization_ACU(content: any, options: any = {}) {
     const config = settings_ACU.contentOptimizationSettings || {};
     const maxLength = Math.min(100, Math.max(1, Math.floor(Number(config.maxOptimizations) || 10)));
     const currentLoop = options.currentLoop || 1;
     const totalLoops = config.loopCount || 1;
     const maxRetries = config.retryCount || 3;
     const apiPreset = config.apiPreset || '';
     const effectiveApiConfig = resolvePresetApiConfigFromSettings_ACU(settings_ACU, apiPreset);
     const hasContextLimit = normalizeContextLimitTokens_ACU(effectiveApiConfig?.contextLimitTokens) !== undefined;

     logDebug_ACU(`[正文优化] 开始执行正文优化，循环 ${currentLoop}/${totalLoops}，原始内容长度:`, content.length);

     // 1. 获取占位符内容
     let worldbookCollected: CollectedWorldbookEntriesMeta_ACU | null = null;
     const placeholders = await getOptimizationPlaceholders_ACU(
       options.userMessage || '',
       hasContextLimit ? { onWorldbookCollected: (meta) => { worldbookCollected = meta; } } : undefined,
     );
      
     // 2. 构建提示词消息
     const promptGroup = config.promptGroup && config.promptGroup.length > 0
       ? config.promptGroup
       : DEFAULT_CONTENT_OPTIMIZATION_PROMPT_GROUP_ACU;
      
     // 替换占位符并转换role为小写（某些API如豆包只接受小写role）
     let messages = JSON.parse(JSON.stringify(promptGroup));
     // 不可信内容（正文与 $1/$5/$6/$7/$8/$U/$C 的值）先换成 nonce token，模板解释器跑完再一次性还原：
     // 原先先插入正文再逐个替换占位符，正文里的「$5」「$C级」被换成纪要/角色描述，`$&` `$'` 被展开，
     // 正文里的 <if>/随机数/{[sql…]} 标签还会被当成模板执行。占位符只在可信模板本身里扫描、单遍替换。
     // MVU 变量块不送给替换模型：省字数和替换项名额，模型也就不会去改变量（写回时块另有保护）
     const untrustedValues: Record<string, string> = { $CONTENT: stripMvuUpdateBlocks_ACU(String(content ?? '')) };
     for (const [key, value] of Object.entries(placeholders)) {
       if (value && typeof value === 'string') untrustedValues[key] = value;
     }
     const wbGuard = hasContextLimit
       ? createUntrustedTemplateGuard_ACU([
         ...messages.map((item: any) => (typeof item?.content === 'string' ? item.content : '')),
         ...Object.values(untrustedValues),
       ], 'CONTENT_OPT_WB')
       : null;
     const wb1Token = wbGuard ? wbGuard.protect('WB1_SLOT') : '';
     const untrustedGuard = createUntrustedTemplateGuard_ACU([
       ...messages.map((item: any) => (typeof item?.content === 'string' ? item.content : '')),
       ...Object.values(untrustedValues),
       wb1Token,
     ], 'CONTENT_OPTIMIZATION_UNTRUSTED');
     messages.forEach((item: any) => {
       if (item.content && typeof item.content === 'string') {
          // 最大替换项数同步设置：默认提示词写死 1-10，这里按配置改写数量行（存量预设同样生效）
          item.content = item.content.replace(/优化项数量：1-10个/g, `优化项数量：1-${maxLength}个`);
         // $CONTENT 与剧情推进占位符：一次全局正则 + 替换函数，值以 token 进入模板
         item.content = item.content.replace(/\$(?:CONTENT|1|5|6|7|8|U|C)(?![0-9A-Za-z_])/g, (match: string) => {
           if (wbGuard && match === '$1') return wb1Token;
           return Object.prototype.hasOwnProperty.call(untrustedValues, match) ? untrustedGuard.protect(untrustedValues[match]) : match;
         });
         
         // [新增] 条件模板支持：随机数、计算变量、条件判断
         // 1. 解析随机数标签
         item.content = parseRandomTags_ACU(item.content);
         // 2. 替换随机数变量引用
         item.content = replaceRandomVariables_ACU(item.content);
         // 3. 解析计算变量标签
         const contextForCalc = { allTablesJson: currentJsonTableData_ACU };
         item.content = parseCalcTags_ACU(item.content, contextForCalc);
         // 4. 解析最大值变量标签
         item.content = parseMaxTags_ACU(item.content, contextForCalc);
         // 5. 解析最小值变量标签
         item.content = parseMinTags_ACU(item.content, contextForCalc);
         // 6. 替换计算变量引用
         item.content = replaceCalcVariables_ACU(item.content);
         // 7. 替换最大值变量引用
         item.content = replaceMaxVariables_ACU(item.content);
         // 8. 替换最小值变量引用
         item.content = replaceMinVariables_ACU(item.content);
         // [P4] {[db...]}/{[sql...]} 值替换（SQLite 模式下，在 <if> 之前执行）
         item.content = replaceDbSqlVariables(item.content);
         // 9. 解析条件模板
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
       // 转换role为小写
       if (item.role && typeof item.role === 'string') {
         item.role = item.role.toLowerCase();
       }
     });
     
     // 3. 若配置了预设级上下文上限，尝试按优先级裁剪世界书后调用AI API
     if (wbGuard) {
       const wb1Occurrences = messages.reduce(
         (sum: number, item: any) => sum + (typeof item?.content === 'string' ? item.content.split(wb1Token).length - 1 : 0),
         0,
       );
       const materializeMessages = (wb1Raw: string) => messages.map((item: any) => (
         typeof item?.content === 'string'
           ? { ...item, content: item.content.split(wb1Token).join(wb1Raw) }
           : item
       ));
       const trimResult = await trimWorldbookContextIfNeeded_ACU({
         limitTokens: effectiveApiConfig?.contextLimitTokens,
         initialMessages: materializeMessages(placeholders.$1 || ''),
         sources: [
           {
             entries: worldbookCollected?.entries || [],
             occurrences: wb1Occurrences,
             primaryBookName: worldbookCollected?.primaryBookName,
             agentGreenlightKeys: worldbookCollected?.agentGreenlightKeys,
           },
         ],
         renderMessages: (droppedKeys) => {
           let nextWb1 = formatWorldbookEntriesText_ACU(
             filterCollectedWorldbookEntries_ACU(worldbookCollected?.entries, droppedKeys),
           );
           if (nextWb1) {
             nextWb1 = parseRandomTags_ACU(nextWb1);
             nextWb1 = replaceRandomVariables_ACU(nextWb1);
             nextWb1 = replaceDbSqlVariables(nextWb1);
           }
           return materializeMessages(nextWb1);
         },
         sourceLabel: '正文优化',
         presetName: apiPreset || '当前配置',
         extraPrompts: effectiveApiConfig?.extraPrompts,
         sessionNamespace: 'content-replace',
       });
       messages = trimResult.messages;
     }

     // 4. 调用AI API（带自动重试）
     logDebug_ACU(`[正文优化] 使用API预设: ${apiPreset || '当前配置'}`);
     // 取消：本轮登记一个 AbortController，取消时中断在途请求；每次请求与退避前后复核取消代次，
     // 已排队的重试不再发出。代次而非全局布尔：旧取消残留的标志不能误伤之后新发起的优化。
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
           // API调用成功，跳出重试循环
           break;
         }
         
         // 空响应视为失败
         lastError = new Error('AI API 返回空响应');
         logDebug_ACU(`[正文优化] API返回空响应，尝试 ${attempt}/${maxRetries}`);
       } catch (error) {
         assertRunNotCancelled();
         lastError = error;
         logError_ACU(`[正文优化] API调用失败 (尝试 ${attempt}/${maxRetries}):`, error);

         if (attempt < maxRetries) {
           // 等待一段时间后重试（指数退避：1秒、2秒、4秒...）
           const delayMs = Math.min(1000 * Math.pow(2, attempt - 1), 10000);
           logDebug_ACU(`[正文优化] 等待 ${delayMs}ms 后重试...`);
           await new Promise(resolve => setTimeout(resolve, delayMs));
         }
       }
     }
     assertRunNotCancelled();
     
     // 检查是否所有重试都失败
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
         // 4. 解析优化结果
         const parsed = parseOptimizationResponse_ACU(parseRetryResponseContent, maxLength);
         
         if (!parsed.success) {
           throw new Error(parsed.error || '解析失败');
         }
         
         // 5. 应用优化到正文
         // [写回保护] 正文替换页「标签排除规则」：建议原文命中排除段的整条丢弃，既不写回也不计入替换数
         const exclusion = filterOptimizationsByExcludeRules_ACU(content, parsed.optimizations, {
           excludeRules: config.excludeRules,
           excludeTags: config.excludeTags
         });
         if (exclusion.dropped.length > 0) {
           logDebug_ACU(`[正文优化] 循环 ${currentLoop}/${totalLoops} 有 ${exclusion.dropped.length} 个优化项命中标签排除规则，已按写回保护丢弃（不写回、不计入替换数）`);
         }
         // 带上排除规则：前面的建议改过正文后，按当前正文复核排除段（预过滤只核对了原文的第一处命中）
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

  /**
   * 解析AI返回的优化响应
   * @param {string} responseContent - AI返回的内容
   * @param {number} maxOptimizations - 最大优化项数
   * @returns {object} { success, optimizations, summary, error }
   */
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
  /** 每次取消递增；运行中的优化据此判断自己是否已被取消。 */
  let contentOptimizationCancelGeneration_ACU = 0;
  const activeContentOptimizationAbortControllers_ACU = new Set<AbortController>();
  export let optimizationProgressToast_ACU: any = null;
  let lastOptimizedMessageMeta_ACU: any = null;

  export function setLastOptimizationBase_ACU(payload: any = {}) {
    const cache = {
      messageIndex: Number.isInteger(payload.messageIndex) ? payload.messageIndex : -1,
      messageId: payload.messageId ?? null,
      baseContent: typeof payload.baseContent === 'string' ? payload.baseContent : '',
      // 盖章：这个槽是全插件共用的一条记录，跨聊天同楼号会撞车 ⇒ 读取侧按聊天划界。
      chatKey: String(payload.chatKey ?? currentChatFileIdentifier_ACU ?? ''),
      updatedAt: Date.now()
    };

    lastOptimizedMessageMeta_ACU = cache;
    saveOptimizationBaseToCache_ACU(cache);

    return cache;
  }

  /**
   * 缓存条目是否属于当前聊天。
   * 旧版本条目没有聊天章（无法判别），保持可用以免打断既有「重新优化」；
   * 有章就必须与当前聊天一致——否则那是别的聊天留下的原文，拿过来会把外来正文钉进本楼。
   */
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

  // --- [自动正文替换] 已处理集合判重 ---
  // 背景：外部 MVU 插件的非静默 generate 收尾会让宿主多派发一条 GENERATION_ENDED，本库门控对
  // 无配对上下文的 ended 一律放行，于是同一楼会被自动替换链再跑一次（多烧一次 API）。
  // 这里按 messageId 记录「已成功写回」的内容指纹：同一楼内容未变 → 跳过；内容变了 → 正常执行并更新记录。
  // 只服务自动链；手动「重新优化」/测试入口不调用这两个函数，因此完全不受影响。

  /** 计算写回后消息内容的指纹（复用仓内同步 sha256，无新增依赖）。 */
  /**
   * 判重指纹不含 MVU 变量块：替换或判定之后 MVU 才往本楼追加变量块（时机不定），
   * 剧情正文没变就应判为同一份内容，否则重复的生成结束事件会再判一次、甚至把已判「不好」的楼替换掉。
   */
  export function computeAutoOptimizationContentHash_ACU(content: any): string {
    return sha256HexSync_ACU(stripMvuUpdateBlocks_ACU(typeof content === 'string' ? content : String(content ?? '')));
  }

  /**
   * 自动链入口判重：该楼是否已经用「当前这份内容」成功自动替换过一次。
   * @param messageId 楼层 message_id（缺失时不判重，保持既有行为）
   * @param content 楼层当前正文
   * @returns true = 内容未变，应跳过本次自动替换
   */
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
      // 失败姿态 fail-open：缓存/环境异常一律放行，宁可多跑一次也不静默漏掉正文替换。
      logDebug_ACU('[正文优化] 读取自动替换已处理集合失败，按放行处理:', error);
      return false;
    }
  }

  /**
   * 自动替换成功写回后登记：记录 {messageId, contentHash(写回后的消息内容), updatedAt}。
   * @returns 登记的条目；messageId / 内容缺失时返回 null（不登记，宁放行不误拦）。
   */
  export function recordAutoContentOptimizationProcessed_ACU(payload: any = {}) {
    const messageId = payload?.messageId;
    if (messageId === null || messageId === undefined) return null;
    const content = typeof payload?.content === 'string' ? payload.content : '';
    if (!content) return null;

    return recordAutoOptimizationProcessed_ACU({
      messageIndex: Number.isInteger(payload?.messageIndex) ? payload.messageIndex : -1,
      messageId,
      contentHash: computeAutoOptimizationContentHash_ACU(content),
      chatKey: String(payload.chatKey ?? currentChatFileIdentifier_ACU ?? ''),
      updatedAt: Date.now()
    });
  }

  /**
   * 取消正文优化
   * @param {string} reason - 取消原因
   * @returns {{ cancelled: boolean; reason: string }}
   */
  export function cancelContentOptimization_ACU(reason = '正文优化已由用户终止。'): { cancelled: boolean; reason: string } {
    contentOptimizationAbortRequested_ACU = true;
    contentOptimizationCancelGeneration_ACU += 1;
    for (const controller of activeContentOptimizationAbortControllers_ACU) {
      try { controller.abort(); } catch { /* 中断失败不影响取消标志 */ }
    }
    return { cancelled: true, reason };
  }

  /**
   * 把一次外部请求（如替换前判定）挂到取消机制上：按「取消」时一并中断。用完必须 release。
   */
  export function trackContentOptimizationAbort_ACU(): { signal: AbortSignal; release: () => void } {
    const controller = new AbortController();
    activeContentOptimizationAbortControllers_ACU.add(controller);
    return {
      signal: controller.signal,
      release: () => { activeContentOptimizationAbortControllers_ACU.delete(controller); },
    };
  }

  /**
   * 检查正文优化是否已被取消
   */
  export function ensureOptimizationNotCancelled_ACU() {
    if (contentOptimizationAbortRequested_ACU) {
      throw new Error('用户终止正文优化');
    }
  }

  /**
   * 显示无感替换遮罩
   * @param {string} message - 显示的消息
   */

export function _set_optimizationProgressToast_ACU(v: any) { optimizationProgressToast_ACU = v; }
export function _set_contentOptimizationAbortRequested_ACU(v: any) { contentOptimizationAbortRequested_ACU = v; }
