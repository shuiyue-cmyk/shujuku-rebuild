import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  AI_CALL_NAMESPACES,
  API_CALL_STATUSES,
  API_PROMPT_POST_PROCESSING_VALUES,
  API_PROVIDER_TYPES,
  API_SEND_CHANNELS,
  CLIENT_HEADER_PRESET_IDS,
  CLIENT_HEADER_PRESET_NONE,
  EXTRA_PROMPT_KINDS,
  EXTRA_PROMPT_TARGET_KEYS,
  REASONING_EFFORTS,
  type AiCompletionRequest,
  type AiCompletionResponse,
  type AiToolCall,
  type AiToolDefinition,
  type ApiCallLogEntry,
  type ApiCallStatus,
  type ApiConfig,
  type ApiEndpointConfig,
  type ApiPreset,
  type ChatCompletionMessage,
  type ClientHeaderPresetId,
  type PromptBuildResult,
  type PromptSegment,
} from '../../src/core/types/ai';
import {
  BUILTIN_TIME_RECALL_PRESET_ID,
  DECISION_RECALL_PROVIDERS,
  DEFAULT_PLOT_PRESET_SENTINEL,
  FLIGHT_MODE_BIG_SUMMARY_INJECTION_TEMPLATE,
  FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY,
  FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME,
  FLIGHT_MODE_CHRONICLE_SHEET_NAME,
  FLIGHT_MODE_MAX_VISIBLE_CHRONICLE_ROWS,
  PLOT_RATE_FIELDS,
  PLOT_WORLDBOOK_ALL_SELECTED_SENTINEL,
  type AutoLoopConfig,
  type AutoLoopState,
  type DecisionRecallCandidate,
  type DecisionRecallConfig,
  type DecisionRecallResult,
  type FlightModeConfig,
  type FlightModeState,
  type PlotExecutionResult,
  type PlotInterceptorInput,
  type PlotInterceptorResult,
  type PlotPreset,
  type PlotSettings,
  type PlotTask,
} from '../../src/core/types/plot';
import {
  VECTOR_INDEX_STATUSES,
  VECTOR_RERANK_STATUSES,
  type ContentOptimizationConfig,
  type ContentOptimizationRequest,
  type ContentOptimizationResult,
  type OptimizationCacheRecord,
  type VectorChunk,
  type VectorEmbeddingConfig,
  type VectorIndexRecord,
  type VectorIndexScope,
  type VectorRerankConfig,
  type VectorSearchHit,
  type VectorSearchQuery,
} from '../../src/core/types/vector';
import {
  AGENT_PENDING_FIX_SOURCES,
  CONTINUATION_AGENT_API_PRESET_ROLES,
  CONTINUATION_AGENT_PROMPT_KEYS,
  CONTINUATION_MATERIAL_MODULE_IDS,
  CONTINUATION_RECOVERABLE_STOP_REASONS,
  CONTINUATION_SCHEMA_VERSION,
  STAGE_ROLES,
  STAGE_TEMPOS,
  STAGE_TURN_FUNCTIONS,
  STAGE_TURN_MAINLINE_DELTAS,
  STAGE_TURN_PACINGS,
  STAGE_TURN_TIME_ADVANCES,
  type ContinuationEnvelope,
  type ContinuationError,
  type ContinuationMaterialItem,
  type ContinuationMaterialModuleId,
  type ContinuationRunRequest,
  type ContinuationRunResult,
  type ContinuationSessionState,
  type ContinuationSettings,
  type PendingFixCard,
  type StageOutline,
} from '../../src/core/types/continuation';
import {
  type AgentToolAction,
  type AgentWorldbookControl,
  type AgentWorldbookEntry,
  type SupportAssistantRequest,
  type SupportAssistantResponse,
  type SupportKnowledgeChunk,
  type SupportMessage,
  type TemplateAssistantSuggestion,
  type TemplateChatScopeState,
  type TemplatePresetRecord,
  type VisualizerTableViewModel,
} from '../../src/core/types/assistant';
import {
  BUILTIN_THEME_IDS,
  COLOR_MODES,
  LEGACY_UI_PAGE_IDS,
  TOAST_LEVELS,
  UI_MODES,
  UI_PAGE_GROUPS,
  UI_PAGE_IDS,
  UI_SCALES,
  UI_STATE_STORAGE_KEY,
  UI_STYLES,
  type ConfirmOptions,
  type ConfirmResult,
  type CustomThemeDefinition,
  type Theme,
  type ThemeFile,
  type ThemeTokens,
  type ToastItem,
  type ToastLevel,
  type UiModalState,
  type UiPageId,
  type UiStatePersisted,
  type UiThemeId,
} from '../../src/core/types/ui';

const TYPES_DIR = fileURLToPath(new URL('../../src/core/types/', import.meta.url));

describe('core/types contract strings', () => {
  it('keeps AI wire formats, channels, post-processing, reasoning, extra prompts and header presets exact', () => {
    expect(API_PROVIDER_TYPES).toEqual([
      'openai_compat',
      'openai_responses',
      'claude_messages',
      'gemini_interactions',
      'gemini_generate_content',
    ]);
    expect(API_SEND_CHANNELS).toEqual(['tavern', 'direct']);
    expect(API_PROMPT_POST_PROCESSING_VALUES).toEqual([
      '',
      'merge',
      'semi',
      'strict',
      'single',
      'merge_tools',
      'semi_tools',
      'strict_tools',
    ]);
    expect(REASONING_EFFORTS).toEqual(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'false', 'auto']);
    expect(EXTRA_PROMPT_TARGET_KEYS).toEqual([
      'fill',
      'plot',
      'continuation',
      'agent',
      'optimize',
      'template',
      'summary',
      'worldbook',
      'tokenSavings',
    ]);
    expect(EXTRA_PROMPT_KINDS).toEqual(['scopeGuard', 'safetyReview']);
    expect(CLIENT_HEADER_PRESET_IDS).toEqual([
      'claude-code',
      'zcode',
      'codex-cli',
      'gemini-cli',
      'qwen-code',
      'roo-code',
      'opencode',
      'kilo-code',
      'grok-build',
      'mimo-code',
      'deepseek-harness',
      'openclaw',
      'open-design',
      'cline',
      'iflow',
      'cherry-studio',
      'lobehub',
      'goose',
      'continue',
      'librechat',
      'hermes-agent',
    ]);
    expect(CLIENT_HEADER_PRESET_NONE).toBe('__none__');
    expect(AI_CALL_NAMESPACES).toEqual([
      'table-fill',
      'plot',
      'agent-decision',
      'agent-skillify',
      'content-replace',
      'template-assistant',
      'summary',
      'worldbook-ai',
      'token-savings',
      'connection-test',
    ]);
    expect(API_CALL_STATUSES).toEqual(['pending', 'success', 'error', 'aborted']);
  });

  it('keeps plot, decision recall and flight mode contract values exact', () => {
    expect(DEFAULT_PLOT_PRESET_SENTINEL).toBe('__ACU_DEFAULT_PRESET__');
    expect(BUILTIN_TIME_RECALL_PRESET_ID).toBe('time-recall');
    expect(PLOT_WORLDBOOK_ALL_SELECTED_SENTINEL).toBe('__ALL_SELECTED__');
    expect(PLOT_RATE_FIELDS).toEqual(['rateMain', 'ratePersonal', 'rateErotic', 'rateCuckold', 'recallCount']);
    expect(DECISION_RECALL_PROVIDERS).toEqual(['custom', 'siliconflow', 'openrouter', 'aihubmix']);
    expect(FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY).toBe('sheet_acu_flight_big_summary');
    expect(FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME).toBe('大总结');
    expect(FLIGHT_MODE_CHRONICLE_SHEET_NAME).toBe('纪要表');
    expect(FLIGHT_MODE_MAX_VISIBLE_CHRONICLE_ROWS).toBe(15);
    expect(FLIGHT_MODE_BIG_SUMMARY_INJECTION_TEMPLATE).toBe('<大总结>\n$1\n</大总结>');
  });

  it('keeps vector and continuation contract values exact', () => {
    expect(VECTOR_INDEX_STATUSES).toContain('ready');
    expect(VECTOR_INDEX_STATUSES).toContain('superseded');
    expect(VECTOR_RERANK_STATUSES).toEqual([
      'applied',
      'not_configured',
      'no_candidates',
      'skipped_within_topk',
      'empty_response',
      'failed',
    ]);
    expect(CONTINUATION_SCHEMA_VERSION).toBe(1);
    expect(CONTINUATION_MATERIAL_MODULE_IDS).toEqual([
      'hooks',
      'infoGap',
      'constraints',
      'storyArc',
      'chronology',
      'webRefs',
      'userRequirements',
    ]);
    expect(CONTINUATION_RECOVERABLE_STOP_REASONS).toEqual([
      'manual',
      'state_invalid',
      'host_input_unavailable',
      'generation_retry_exhausted',
    ]);
    expect(STAGE_TURN_PACINGS).toEqual(['setup', 'pressure', 'turn', 'cooldown']);
    expect(STAGE_TURN_FUNCTIONS).toContain('daily_bond');
    expect(STAGE_TURN_MAINLINE_DELTAS).toEqual(['hold', 'micro', 'step', 'milestone']);
    expect(STAGE_TURN_TIME_ADVANCES).toEqual(['continuous', 'same_day', 'overnight', 'days', 'weeks', 'months', 'years']);
    expect(STAGE_TEMPOS).toEqual(['buildup', 'mixed', 'surge', 'aftermath']);
    expect(STAGE_ROLES).toEqual(['setup', 'development', 'escalation', 'turn', 'payoff', 'aftermath']);
    expect(CONTINUATION_AGENT_PROMPT_KEYS).toHaveLength(10);
    expect(CONTINUATION_AGENT_API_PRESET_ROLES).toHaveLength(11);
    expect(AGENT_PENDING_FIX_SOURCES).toContain('transaction_rejected');
  });

  it('keeps UI state key, themes, pages, groups and toast levels exact', () => {
    expect(UI_STATE_STORAGE_KEY).toBe('acu_v2_ui_state');
    expect(UI_MODES).toEqual(['basic', 'advanced']);
    expect(UI_SCALES).toEqual(['100', '110', '125']);
    expect(UI_STYLES).toEqual(['default', 'claude', 'minimax', 'astra']);
    expect(COLOR_MODES).toEqual(['light', 'system', 'dark']);
    expect(BUILTIN_THEME_IDS).toEqual([
      'default-light',
      'default-dark',
      'creamy-minimal',
      'jirai-kei',
      'claude',
      'claude-night',
      'mist-blue',
      'midnight',
    ]);
    expect(UI_PAGE_IDS).toEqual([
      'basic-config',
      'dashboard',
      'form-fill',
      'table',
      'templates',
      'plot',
      'agent',
      'api',
      'continuation',
      'vector-index',
      'optimization',
      'data-mgmt',
      'ai-support',
      'developer',
    ]);
    expect(LEGACY_UI_PAGE_IDS).toEqual([
      'decision-recall',
      'content-replace',
      'token-savings',
      'advanced-tools',
      'sql-console',
      'log-viewer',
    ]);
    expect(UI_PAGE_GROUPS).toEqual(['overview', 'config', 'feature', 'tool', 'developer']);
    expect(TOAST_LEVELS).toEqual(['info', 'success', 'warning', 'error']);
  });
});

describe('core/types shape compatibility', () => {
  const scopeGuardTargets = {
    fill: true,
    plot: false,
    continuation: false,
    agent: false,
    optimize: false,
    template: false,
    summary: false,
    worldbook: false,
    tokenSavings: false,
  };

  it('models persisted API presets with legacy names and unknown passthrough keys', () => {
    const endpoint: ApiEndpointConfig = {
      url: 'https://api.example.com/v1',
      apiKey: 'sk-test',
      model: 'gpt-x',
      customApiFormat: 'openai_responses',
      sendChannel: 'direct',
    };
    const config: ApiConfig = {
      ...endpoint,
      max_tokens: 60000,
      maxTokens: 60000,
      temperature: 1,
      bodyParams: '',
      excludeBodyParams: '',
      requestHeaders: 'User-Agent: test',
      customApiFormat: 'openai_responses',
      sendChannel: 'direct',
      promptPostProcessing: 'strict',
      preserveMultipleSystem: true,
      extraPrompts: {
        scopeGuard: { ...scopeGuardTargets },
        safetyReview: { ...scopeGuardTargets, fill: false, plot: true },
      },
      reasoningEffort: 'xhigh',
      uniqueSessionHeaderEnabled: true,
      uniqueSessionHeaderName: 'x-unbirthdb-session',
      top_p: 0.95,
    };
    const preset: ApiPreset = {
      name: '默认',
      apiMode: 'custom',
      apiConfig: config,
      nonPrefillSupport: true,
      publicServiceMode: false,
      jsonFormatOutput: true,
    };
    expect(preset.apiConfig.top_p).toBe(0.95);
    expect(preset.apiConfig.max_tokens).toBe(60000);
    expectTypeOf(preset.apiConfig.max_tokens).toEqualTypeOf<number>();
  });

  it('covers chat messages, tool calls, completion request/response, prompt segments and build result', () => {
    const toolDef: AiToolDefinition = {
      type: 'function',
      function: {
        name: 'table_sql',
        description: '提交 SQL',
        parameters: {
          type: 'object',
          properties: { sql: { type: 'string' } },
          required: ['sql'],
          additionalProperties: false,
        },
      },
    };
    const toolCall: AiToolCall = { id: 'call_1', name: 'table_sql', arguments: '{"sql":"SELECT 1"}' };
    const wireMessage: ChatCompletionMessage = {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'table_sql', arguments: '{}' } }],
      reasoning_content: '',
    };
    const request: AiCompletionRequest = {
      messages: [wireMessage, { role: 'tool', content: 'ok', tool_call_id: 'call_1' }],
      presetName: '默认',
      stream: false,
      tools: [toolDef],
      toolChoice: 'auto',
      namespace: 'table-fill',
      subScope: 'group:1',
      responseFormat: { type: 'json_object' },
      promptCacheKey: 'key_1',
    };
    const response: AiCompletionResponse = {
      text: '',
      toolCalls: [toolCall],
      usage: { promptTokens: 10, completionTokens: 5, cachedTokens: 0 },
      finishReason: 'tool_calls',
      truncated: false,
    };
    const segment: PromptSegment = {
      role: 'SYSTEM',
      content: 'hello',
      deletable: true,
      mainSlot: 'A',
      isMain: true,
      isMain2: false,
    };
    const built: PromptBuildResult = {
      segments: [segment],
      messages: [{ role: 'system', content: 'hello' }],
      removedEmptySegments: 0,
      usedTableTokens: ['纪要表'],
      droppedWorldbookKeys: [],
      toolMode: true,
    };
    expect(request.namespace).toBe('table-fill');
    expect(response.toolCalls[0].name).toBe('table_sql');
    expect(built.segments).toHaveLength(1);
    expectTypeOf<AiCompletionRequest['namespace']>().toEqualTypeOf<
      typeof AI_CALL_NAMESPACES[number] | `cont-${string}` | undefined
    >();
  });

  it('models the persisted API call log entry schema', () => {
    const status: ApiCallStatus = 'success';
    const entry: ApiCallLogEntry = {
      id: 1,
      startedAt: 1000,
      finishedAt: 1500,
      durationMs: 500,
      status,
      channel: 'direct',
      kind: 'chat',
      source: '填表',
      presetName: '默认',
      model: 'gpt-x',
      format: 'openai_compat',
      stream: false,
      method: 'POST',
      url: 'https://api.example.com/v1/chat/completions',
      proxyPath: '/api/backends/chat-completions/generate',
      httpStatus: 200,
      requestHeaders: [{ name: 'Content-Type', value: 'application/json' }],
      requestMessages: [{ role: 'user', content: 'msg', toolCalls: [{ name: 'a', arguments: '{}' }], toolCallId: 'id' }],
      requestBodyText: '{}',
      responseText: 'ok',
      reasoningText: '',
      responseToolCalls: [{ id: 'c1', name: 'table_sql', arguments: '{}' }],
      responseRawText: '{"ok":true}',
      error: undefined,
      usage: { promptTokens: 1, completionTokens: 2, cachedTokens: 0, cacheWriteTokens: 0 },
    };
    expect(entry.requestHeaders[0]).toEqual({ name: 'Content-Type', value: 'application/json' });
    expectTypeOf<ClientHeaderPresetId>().toEqualTypeOf<(typeof CLIENT_HEADER_PRESET_IDS)[number]>();
  });

  it('models plot tasks, presets, settings, execution and interceptor results', () => {
    const task: PlotTask = {
      id: 'defaultPlotTask',
      name: '默认任务',
      enabled: true,
      promptGroup: [{ role: 'SYSTEM', content: 'x', deletable: true, mainSlot: 'A', isMain: true }],
      extractTags: 'recall',
      extractInjectTags: '',
      allowEmptyTags: false,
      finalDirectiveTemplate: '',
      minLength: 0,
      maxRetries: 3,
      mergeStrategy: 'append',
      stage: 1,
      order: 0,
      description: '',
      triggerWhen: '',
      agentControl: {
        enabled: false,
        selectable: true,
        defaultSelected: false,
        allowSequential: true,
        allowParallel: true,
        dependsOnTaskIds: [],
        blocksTaskIds: [],
      },
    };
    const autoLoop: AutoLoopConfig = {
      quickReplyContent: [],
      currentPromptIndex: 0,
      loopTags: '',
      loopDelay: 5,
      retryDelay: 3,
      loopTotalDuration: 0,
      maxRetries: 3,
    };
    const preset: PlotPreset = {
      name: '时间召回',
      promptGroup: task.promptGroup,
      finalSystemDirective: '<本轮用户输入>$8</本轮用户输入>',
      extractTags: 'recall',
      recallCount: 25,
      rateMain: 1,
      ratePersonal: 1,
      rateErotic: 0,
      rateCuckold: 1,
      contextTurnCount: 3,
      contextExtractRules: [],
      contextExcludeRules: [{ start: '<think', end: '</think>' }],
      minLength: 0,
      plotTasks: [task],
      loopSettings: autoLoop,
      _acuBuiltinPresetId: 'time-recall',
      _acuBuiltinPresetVersion: 'v4.9',
    };
    const settings: PlotSettings = {
      enabled: true,
      pendingDisguiseEnabled: false,
      plotTasks: [task],
      promptPresets: [preset],
      lastUsedPresetName: '时间召回',
      globalRevision: 0,
      promptGroup: task.promptGroup,
      prompts: [{ id: 'mainPrompt', name: '主系统提示词', role: 'system', content: '', deletable: false }],
      finalSystemDirective: '',
      extractTags: 'recall',
      recallCount: 25,
      rateMain: 1,
      ratePersonal: 1,
      rateErotic: 0,
      rateCuckold: 1,
      contextTurnCount: 3,
      contextExtractRules: [],
      contextExcludeRules: [],
      minLength: 0,
      plotWorldbookConfig: { source: 'character', manualSelection: [], enabledEntries: {} },
      loopSettings: autoLoop,
    };
    const input: PlotInterceptorInput = {
      userInput: '你好',
      hasExistingUserMessage: false,
      signal: null,
      isCurrent: () => true,
    };
    const intercepted: PlotInterceptorResult = {
      finalMessage: 'final',
      skipped: false,
      aborted: false,
      apiRetriesExhausted: false,
      stopSend: false,
    };
    const execution: PlotExecutionResult = {
      success: true,
      finalMessage: 'final',
      successCount: 1,
      failCount: 0,
      enabledTaskCount: 1,
      aggregatedTagNames: ['recall'],
      hasPartialFailure: false,
      taskResults: [
        {
          taskId: task.id,
          taskName: task.name,
          success: true,
          rawResponse: '<recall>x</recall>',
          extractedTags: { recall: 'x' },
          injectedFragments: ['x'],
          error: null,
        },
      ],
    };
    const loopState: AutoLoopState = {
      enabled: false,
      active: false,
      currentIteration: 0,
      retryCount: 0,
      startedAt: null,
      deadlineAt: null,
      lastRunAt: null,
      stopReason: null,
      lastError: null,
    };
    expect(settings.promptPresets[0].plotTasks[0].stage).toBe(1);
    expect(input.hasExistingUserMessage).toBe(false);
    expect(intercepted.finalMessage).toBe('final');
    expect(execution.taskResults?.[0].extractedTags.recall).toBe('x');
    expect(loopState.stopReason).toBeNull();
  });

  it('models decision recall config, candidates and discriminated results; flight mode state/config', () => {
    const config: DecisionRecallConfig = {
      enabled: true,
      engine: 'local',
      localFixedCount: 5,
      mode: 'standalone',
      replacePlotRecallTasks: false,
      provider: 'custom',
      customUrl: 'https://decision.example.com',
      customApiKey: '',
      customModel: 'judge',
      openrouterApiKey: '',
      openrouterModel: '~typesafe/jev-latest',
      siliconflowApiKey: '',
      siliconflowModel: 'SemIf',
      aihubmixApiKey: '',
      aihubmixModel: 'jev-latest',
      recallCount: 20,
      contextAiFloors: 2,
      batchSize: 20,
      judgeRuns: 1,
      concurrency: 3,
      scoringContent: 'full',
      maxRetries: 2,
      directive: '<本轮用户输入>$8</本轮用户输入>\n{{recall}}',
    };
    const candidate: DecisionRecallCandidate = {
      rowKey: 'summary-row:1',
      rowOrder: 1,
      indexCode: 'AM0001',
      timeSpan: '2026-01-01 10:00',
      location: '图书馆',
      summary: '遇见某人',
      chronicleText: '详细经过',
      recallTags: '人物',
      keyDialogue: '你好',
    };
    const okResult: DecisionRecallResult = {
      status: 'ok',
      selected: [candidate],
      fixed: [candidate],
      scored: [{ row: candidate, score: 4.5, reasons: ['相关'] }],
      candidateCount: 1,
      candidateSource: 'local',
      batchCount: 1,
      failedBatchCount: 0,
      judgeRuns: 1,
      failedRunCount: 0,
      unscoredCount: 0,
      worldbookChars: 0,
      missingKey: false,
      providerLabel: '自定义',
      errors: [],
    };
    const summarize = (result: DecisionRecallResult): string => {
      if (result.status === 'aborted') return 'aborted';
      if (result.status === 'skipped') return `${result.reason}:${result.message}`;
      return `${result.selected.length}/${result.fixed.length}/${result.scored.length}`;
    };
    expect(summarize(okResult)).toBe('1/1/1');
    expect(summarize({ status: 'aborted' })).toBe('aborted');
    expect(summarize({ status: 'skipped', reason: 'no_match', message: 'none' })).toBe('no_match:none');
    expect(config.mode).toBe('standalone');

    const flightConfig: FlightModeConfig = {
      chronicleSheetName: FLIGHT_MODE_CHRONICLE_SHEET_NAME,
      bigSummarySheetName: FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME,
      bigSummarySheetPlaceholderKey: FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY,
      maxVisibleChronicleRows: FLIGHT_MODE_MAX_VISIBLE_CHRONICLE_ROWS,
      injectionTemplate: FLIGHT_MODE_BIG_SUMMARY_INJECTION_TEMPLATE,
      placement: { position: 'at_depth_as_system', depth: 1000, order: 10010 },
    };
    const flightState: FlightModeState = {
      enabled: true,
      enabledAt: 100,
      hiddenRowIds: ['r1', 'r2'],
      bigSummarySheetKey: 'sheet_abc',
      archive: {
        chronicleExportConfig: { entryType: 'constant' },
        templateScopeWasAbsent: true,
        enabledTemplateStr: '{}',
      },
    };
    expect(flightConfig.maxVisibleChronicleRows).toBe(15);
    expect(flightState.hiddenRowIds).toEqual(['r1', 'r2']);
  });

  it('models vector config, records, search and content optimization', () => {
    const embedding: VectorEmbeddingConfig = {
      embeddingEndpoint: 'https://embed.example.com/v1',
      embeddingApiKey: 'k',
      embeddingModel: 'text-embedding',
      summaryIndexArchiveMaxConcurrency: 30,
      summaryIndexArchiveMaxInputChars: 24000,
      summaryIndexArchiveEmbeddingConcurrency: 3,
    };
    const rerank: VectorRerankConfig = {
      rerankEndpoint: '',
      rerankApiKey: '',
      rerankModel: '',
      rerankInstruction: '排序',
      rerankBatchSize: 300,
    };
    const scope: VectorIndexScope = { chatKey: 'chat-1', isolationKey: 'default', sourceTableKey: 'summary' };
    const chunk: VectorChunk = {
      chunkId: 'c1',
      rowKey: 'summary-row:1',
      text: 'summary\nchronicle',
      vector: new Float32Array([0.1, 0.2]),
      sequence: 1,
    };
    const record: VectorIndexRecord = {
      indexId: 'idx-1',
      scope,
      embedding: { endpointFingerprint: 'fp', model: 'text-embedding', dimension: 2, sourceTextVersion: 2 },
      vectorRevision: 'rev-1',
      status: 'ready',
      rows: [
        {
          rowId: '1',
          rowKey: 'summary-row:1',
          rowOrder: 1,
          timeSpan: '',
          location: '',
          summary: 'summary',
          indexCode: 'AM0001',
        },
      ],
      chunks: [chunk],
      updatedAt: '2026-01-01T00:00:00Z',
    };
    const query: VectorSearchQuery = {
      queryText: '你好\n关键词：人物',
      keywords: ['人物'],
      scope,
      topK: 200,
      minScore: 0.35,
      hybrid: true,
      rerank: false,
    };
    const hit: VectorSearchHit = {
      row: record.rows[0],
      chunk,
      score: 0.9,
      denseScore: 0.8,
      sparseScore: 1.2,
      rank: 1,
      source: 'hybrid',
    };
    const optimizationConfig: ContentOptimizationConfig = {
      enabled: false,
      apiPreset: '',
      seamlessMode: true,
      autoApply: true,
      showDiff: true,
      parallelMode: false,
      ignoreMvuUpdate: false,
      minLength: 100,
      maxOptimizations: 10,
      loopCount: 1,
      retryCount: 3,
      extractTags: '',
      excludeTags: '',
      extractRules: [],
      excludeRules: [{ start: '<think', end: '</think>' }],
      promptGroup: [{ role: 'system', content: '优化 $CONTENT', deletable: false }],
      promptPresets: [],
      decisionGate: {
        enabled: false,
        provider: 'openrouter',
        apiKey: '',
        model: '~typesafe/jev-latest',
        siliconflowApiKey: '',
        siliconflowModel: 'SemIf',
        threshold: 50,
      },
    };
    const request: ContentOptimizationRequest = {
      content: '正文',
      userMessage: '输入',
      currentLoop: 1,
      config: optimizationConfig,
      signal: null,
    };
    const result: ContentOptimizationResult = {
      success: true,
      optimizations: [{ type: 'replace', original: 'a', optimized: 'b', plan: '更顺' }],
      summary: 'summary',
      optimizedContent: 'b',
      appliedCount: 1,
      failedCount: 0,
    };
    const cache: OptimizationCacheRecord = {
      messageIndex: 3,
      messageId: 'm3',
      baseContent: 'a',
      chatKey: 'chat-1',
      updatedAt: 100,
    };
    expect(embedding.embeddingModel).toBe('text-embedding');
    expect(rerank.rerankBatchSize).toBe(300);
    expect(hit.source).toBe('hybrid');
    expect(request.config?.decisionGate.threshold).toBe(50);
    expect(result.optimizations?.[0].optimized).toBe('b');
    expect(cache.baseContent).toBe('a');
  });

  it('models continuation envelope, materials, pending fixes, session and run shapes', () => {
    const settings: ContinuationSettings = {
      stageSize: 'standard',
      customTurnMin: null,
      customTurnMax: null,
      storyArcVolumePlan: 'medium',
      customStoryArcVolumeCount: null,
      outlinePreview: false,
      autoNextStage: true,
      maxAutomaticStages: 6,
      loopTags: '',
      loopDelaySeconds: 5,
      totalDurationMinutes: 0,
      retryDelaySeconds: 3,
      generationRetryLimit: 3,
      internalAiRetryLimit: 3,
      minGenerationTokens: 1000,
      maxConsecutivePressureTurns: 8,
      storyWindowFloors: 20,
      agentHistoryTokenBudget: 120000,
      storyTailFloors: 2,
      agentReadTokenBudget: '20%',
      agentReadFallbackTokens: 6000,
      finalReview: { enabled: false, readTokenBudget: '50%', maxExtraReads: 6 },
      workflow: { autoFixEnabled: true, autoFixMaxAttempts: 3, reviseLimit: 3, repairMaxExtraReads: 2 },
      webResearch: {
        enabled: false,
        sources: { moegirl: true, wikipediaZh: true, wikipediaEn: false, baidu: false },
        searchProvider: 'searxng',
        searxngBaseUrl: '',
        maxToolRounds: 8,
        maxPages: 8,
        pageCharLimit: 4000,
        blockedDomains: '',
      },
      contextExtractRules: [],
      contextExcludeRules: [],
      agentRunBudget: {
        maxIterations: 8,
        maxDelegations: 6,
        maxSameAgent: 2,
        maxConcurrent: 3,
        maxReads: 8,
        maxExtraReads: 3,
      },
      apiPresetMode: 'current',
      fixedApiPresetName: '',
      promptCacheEnabled: true,
      agentApiPresets: {} as ContinuationSettings['agentApiPresets'],
      outlinePrompt: [{ role: 'system', content: 'outline', deletable: true }],
      agentPrompts: {} as ContinuationSettings['agentPrompts'],
      promptForceDefaultVersion: 'V39',
    };
    const outline: StageOutline = {
      schemaVersion: 1,
      title: '第一阶段',
      goal: '起步',
      role: 'setup',
      tempo: 'mixed',
      totalTurns: 1,
      nodes: [
        {
          id: 'n1',
          title: '节点',
          goal: '目标',
          suggestedTurns: 1,
          turns: [{ id: 't1', goal: '轮次', pacing: 'setup', function: 'daily_bond', mainlineDelta: 'hold', timeAdvance: 'same_day' }],
        },
      ],
    };
    const envelope: ContinuationEnvelope = {
      schemaVersion: 1,
      settings,
      activeTask: {
        taskId: 'task-1',
        originInstruction: '继续故事',
        status: 'paused',
        createdAt: 1,
        updatedAt: 2,
        runStartedAt: null,
        deadlineAt: null,
        runStageCount: 0,
        activeStageId: null,
        stages: [],
        timeline: [],
        stopReason: null,
        lastError: null,
        pendingHostTurn: null,
      },
    };
    const item: ContinuationMaterialItem = {
      module: 'hooks',
      id: 'hook-1',
      title: '伏笔',
      content: '{}',
      data: {},
    };
    const card: PendingFixCard = {
      module: 'hooks',
      title: '伏笔账本',
      attempts: 2,
      detail: '字段缺失',
      meta: 'maintainer · 第 2 次 · 自楼层 5 · 字段缺失',
    };
    const session: ContinuationSessionState = {
      enabled: true,
      chatIdentity: 'chat-1',
      taskId: 'task-1',
      status: 'paused',
      stageNumber: 1,
      completedTurns: 0,
      totalTurns: 1,
      running: false,
      awaitingHost: false,
      stopReason: 'manual',
      lastError: null,
      deadlineAt: null,
      updatedAt: 2,
    };
    const request: ContinuationRunRequest = {
      action: 'accept_outline',
      outline,
      chatIdentity: 'chat-1',
    };
    const error: ContinuationError = {
      code: 'CONTINUATION_TASK_STATE_INVALID',
      message: 'invalid',
      phase: 'load',
      retryable: false,
    };
    const result: ContinuationRunResult = {
      ok: true,
      action: 'accept_outline',
      status: 'paused',
      stopReason: null,
      error: null,
      envelope,
      task: envelope.activeTask,
      awaitingHost: false,
    };
    const moduleId: ContinuationMaterialModuleId = 'storyArc';
    expect(envelope.schemaVersion).toBe(1);
    expect(item.module).toBe('hooks');
    expect(card.module).toBe('hooks');
    expect(session.status).toBe('paused');
    expect(request.outline?.nodes[0].turns[0].pacing).toBe('setup');
    expect(error.code).toContain('CONTINUATION_');
    expect(result.envelope?.activeTask?.taskId).toBe('task-1');
    expect(moduleId).toBe('storyArc');
  });

  it('models agent worldbook, support assistant, template scope/assistant and visualizer view', () => {
    const control: AgentWorldbookControl = {
      enabled: true,
      mode: 'agent',
      agentPlotExecutionMode: 'concurrent',
      worldbookScope: { source: 'character', manualSelection: [] },
      scopeMode: 'follow_worldbook_page_selection',
      agentApiPreset: '',
      agentSkillApiPreset: '',
      skillMetadataPolicy: 'comment_block',
      managedEntryPrefix: 'TavernDB-ACU-AgentGreenlight',
      finalInjectionMode: 'prompt_template',
      restoreOnDisable: true,
      agentDecisionConcurrency: 1,
      maxSkillifyConcurrency: 3,
      contextSettings: {
        decisionRecentContextCharLimit: 2,
        decisionPreviousPlotCharLimit: 1,
        decisionWorldbookContentPreviewLimit: 1000,
        decisionWorldbookCandidateLimit: 100,
        skillifyContentPreviewLimit: 1200,
        skillifyMaxEntries: 100,
        plotWorldbookScanMessageLimit: 3,
        agentAiMaxRetries: 2,
        greenlightMinTkBudget: 20000,
        greenlightMaxTkBudget: 80000,
      },
      agentDecisionPromptSegments: [],
      agentSkillifyPromptSegments: [],
      maxEntriesPerChannel: { plot: 20, tableFill: 20, finalGeneration: 20 },
    };
    const entry: AgentWorldbookEntry = {
      uid: 3,
      bookName: '角色世界书',
      label: '设定条目',
      comment: '设定',
      skillMeta: {
        version: 1,
        description: 'desc',
        triggerWhen: 'when',
        tk: 120,
        updatedAt: 1,
        updatedBy: 'manual',
      },
      hasSkill: true,
      agentTakeoverState: 'skill_ready',
      checked: true,
      skillifySelected: false,
      skillifySelectable: true,
      disabled: false,
    };
    const action: AgentToolAction = {
      kind: 'tools',
      thought: '查资料',
      calls: [
        { kind: 'read', reads: ['story:1'] },
        { kind: 'search', query: '钥匙', scope: ['story', 'modules'], isRegex: false, maxResults: 5 },
        { kind: 'web_search', query: '设定' },
      ],
    };
    const chunk: SupportKnowledgeChunk = {
      id: 'overview',
      title: '基础总览',
      summary: '概要',
      content: '正文',
      keywords: ['unbirthdb'],
      alwaysInclude: true,
    };
    const message: SupportMessage = {
      id: 'm1',
      role: 'assistant',
      content: '回复',
      createdAt: 1,
      matchedTopics: [{ id: 'overview', title: '基础总览' }],
      lookupRounds: 1,
      usedDiagnostics: false,
      apiLabel: '预设',
      model: 'gpt-x',
    };
    const request: SupportAssistantRequest = {
      question: '怎么用',
      history: [{ role: 'user', content: '你好' }, message],
      settings: {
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
      },
    };
    const response: SupportAssistantResponse = {
      reply: '这样用',
      matchedTopics: [{ id: 'overview', title: '基础总览' }],
      lookupRounds: 1,
      usedDiagnostics: false,
      apiLabel: '预设',
      model: 'gpt-x',
    };
    const presetRecord: TemplatePresetRecord = { name: '默认模板', templateStr: '{}', updatedAt: 1 };
    const scopeState: TemplateChatScopeState = {
      mode: 'chat_override',
      isolationKey: '',
      presetName: '默认模板',
      templateStr: '{}',
      guideData: null,
      originGlobalName: '',
      originGlobalRevision: 0,
      updatedAt: 1,
      source: 'inherit',
    };
    const suggestion: TemplateAssistantSuggestion = {
      id: 's1',
      kind: 'replace_sheet',
      sheetKey: 'sheet_a',
      sheetName: '角色表',
      title: '替换表结构',
      detail: '新增一列',
      risky: true,
      requiresConfirmation: true,
    };
    const viewModel: VisualizerTableViewModel = {
      sheetKey: 'sheet_a',
      sheetName: '角色表',
      columns: [{ index: 0, key: 'name', label: '名称', editable: true, locked: false }],
      rows: [
        {
          rowId: '1',
          cells: [{ rowId: '1', columnKey: 'name', columnIndex: 0, value: '主角', locked: false }],
        },
      ],
      rowCount: 1,
      columnCount: 1,
      isTemplate: false,
      readonly: false,
    };
    expect(control.mode).toBe('agent');
    expect(entry.skillMeta?.version).toBe(1);
    expect(action.calls).toHaveLength(3);
    expect(chunk.alwaysInclude).toBe(true);
    expect(request.history[1].role).toBe('assistant');
    expect(response.matchedTopics[0].id).toBe('overview');
    expect(presetRecord.templateStr).toBe('{}');
    expect(scopeState.mode).toBe('chat_override');
    expect(suggestion.kind).toBe('replace_sheet');
    expect(viewModel.rows[0].cells[0].value).toBe('主角');
  });

  it('models exact acu_v2_ui_state shape and preserves unknown sections', () => {
    const tokens: ThemeTokens = {
      bg0: '#000',
      bg1: '#111',
      bg2: '#222',
      sidebarBg: '#333',
      hoverOverlay: '#444',
      border: '#555',
      border2: '#666',
      text1: '#fff',
      text2: '#eee',
      text3: '#ddd',
      accent: '#f00',
      accent2: '#0f0',
      onAccent: '#000',
      accentGlow: '#f003',
      success: '#0a0',
      warning: '#aa0',
      danger: '#a00',
      fontUi: 'sans-serif',
      fontMono: 'monospace',
      radiusLg: '12px',
      radiusMd: '8px',
      radiusSm: '4px',
      shadow: '0 1px 2px #000',
    };
    const customId = 'custom:my-theme' as const;
    const customDef: CustomThemeDefinition = {
      id: customId,
      name: '我的主题',
      colorScheme: 'dark',
      tokens,
    };
    const theme: Theme = {
      id: customId,
      name: '我的主题',
      colorScheme: 'dark',
      tokens,
    };
    const themeFile: ThemeFile = {
      kind: 'acu-v2-theme',
      version: 1,
      theme: { name: '我的主题', colorScheme: 'dark', tokens },
    };
    const state: UiStatePersisted = {
      router: { activePageId: 'optimization' },
      uiMode: { mode: 'advanced' },
      appearance: {
        uiScale: '110',
        uiStyle: 'claude',
        liquidGlass: false,
        railCollapsed: true,
        claudeColorMode: 'system',
        claudeStyleSuggested: false,
      },
      theme: { activeId: customId, customThemes: [theme] },
      devOptions: {
        developerOptionsEnabled: true,
        plotAdvanced: false,
        warnLogEnabled: true,
        apiReconfirm: true,
      },
      'future-section': { kept: true },
    };
    const restored = JSON.parse(JSON.stringify(state)) as UiStatePersisted;
    expect(restored['future-section']).toEqual({ kept: true });
    expect(restored.router?.activePageId).toBe('optimization');
    expect(restored.uiMode?.mode).toBe('advanced');
    expect(restored.appearance?.claudeColorMode).toBe('system');
    expect(restored.theme?.customThemes?.[0].id).toBe('custom:my-theme');
    expect(restored.devOptions?.apiReconfirm).toBe(true);

    const toast: ToastItem = {
      id: 'toast-1',
      kind: 'warning',
      text: '提示',
      createdAt: 1,
      durationMs: 4000,
      dismissible: true,
      action: { label: '撤销', onClick: () => undefined, variant: 'default' },
    };
    const level: ToastLevel = toast.kind;
    const confirmOptions: ConfirmOptions = {
      title: '确认',
      message: '继续？',
      dangerMessage: '不可撤销',
      confirmLabel: '确定',
      cancelLabel: '取消',
      confirmVariant: 'danger',
      confirmCountdownSeconds: 3,
    };
    const confirmResult: ConfirmResult = { confirmed: true, value: null, values: [] };
    const modal: UiModalState = {
      open: true,
      kind: 'confirm',
      title: confirmOptions.title,
      message: confirmOptions.message,
      confirmCountdownRemaining: 2,
    };
    const pageId: UiPageId = 'plot';
    const themeId: UiThemeId = 'claude-night';
    const customThemeId: UiThemeId = 'custom:abc';
    expect(themeFile.kind).toBe('acu-v2-theme');
    expect(customDef.name).toBe('我的主题');
    expect(level).toBe('warning');
    expect(confirmResult.confirmed).toBe(true);
    expect(modal.kind).toBe('confirm');
    expect(pageId).toBe('plot');
    expect(themeId).toBe('claude-night');
    expect(customThemeId.startsWith('custom:')).toBe(true);
  });

  it('exposes narrow literal unions for UI and recall types', () => {
    expectTypeOf<UiPageId>().not.toEqualTypeOf<string>();
    expectTypeOf<ToastLevel>().toEqualTypeOf<'info' | 'success' | 'warning' | 'error'>();
    expectTypeOf<UiThemeId>().toEqualTypeOf<
      | 'default-light'
      | 'default-dark'
      | 'creamy-minimal'
      | 'jirai-kei'
      | 'claude'
      | 'claude-night'
      | 'mist-blue'
      | 'midnight'
      | `custom:${string}`
    >();
    expectTypeOf<DecisionRecallResult['status']>().toEqualTypeOf<'aborted' | 'skipped' | 'ok'>();
    expectTypeOf<ApiCallStatus>().toEqualTypeOf<'pending' | 'success' | 'error' | 'aborted'>();
    expectTypeOf<ClientHeaderPresetId>().not.toEqualTypeOf<string>();
  });
});

describe('core/types module hygiene', () => {
  const ownedFiles = ['ai.ts', 'plot.ts', 'vector.ts', 'continuation.ts', 'assistant.ts', 'ui.ts'] as const;

  const requiredExports: Record<(typeof ownedFiles)[number], string[]> = {
    'ai.ts': [
      'ApiProviderType',
      'ClientHeaderPresetId',
      'ApiEndpointConfig',
      'ApiPreset',
      'ChatCompletionMessage',
      'AiToolDefinition',
      'AiToolCall',
      'AiCompletionRequest',
      'AiCompletionResponse',
      'PromptSegment',
      'PromptBuildResult',
      'ApiCallLogEntry',
      'ApiCallStatus',
    ],
    'plot.ts': [
      'PlotTask',
      'PlotPreset',
      'PlotExecutionResult',
      'PlotInterceptorInput',
      'PlotInterceptorResult',
      'AutoLoopState',
      'AutoLoopConfig',
      'DecisionRecallConfig',
      'DecisionRecallCandidate',
      'DecisionRecallResult',
      'FlightModeConfig',
      'FlightModeState',
    ],
    'vector.ts': [
      'VectorEmbeddingConfig',
      'VectorRerankConfig',
      'VectorChunk',
      'VectorIndexRecord',
      'VectorSearchQuery',
      'VectorSearchHit',
      'VectorIndexScope',
      'ContentOptimizationConfig',
      'ContentOptimizationRequest',
      'ContentOptimizationResult',
      'OptimizationCacheRecord',
    ],
    'continuation.ts': [
      'ContinuationMaterialModuleId',
      'ContinuationMaterialItem',
      'ContinuationSessionState',
      'PendingFixCard',
      'ContinuationRunRequest',
      'ContinuationRunResult',
    ],
    'assistant.ts': [
      'AgentWorldbookEntry',
      'AgentToolAction',
      'SupportKnowledgeChunk',
      'SupportMessage',
      'SupportAssistantRequest',
      'SupportAssistantResponse',
      'TemplatePresetRecord',
      'TemplateChatScopeState',
      'TemplateAssistantSuggestion',
      'VisualizerTableViewModel',
    ],
    'ui.ts': [
      'UiPageId',
      'UiThemeId',
      'CustomThemeDefinition',
      'UiStatePersisted',
      'ToastLevel',
      'ToastItem',
      'ConfirmOptions',
      'ConfirmResult',
      'UiModalState',
    ],
  };

  it('exports every required type from its owned file', () => {
    for (const file of ownedFiles) {
      const source = readFileSync(path.join(TYPES_DIR, file), 'utf8');
      for (const name of requiredExports[file]) {
        expect(source, `${file} must export ${name}`).toMatch(
          new RegExp(`export\\s+(?:interface|type|const)\\s+${name}\\b`),
        );
      }
    }
  });

  it('does not expose legacy _ACU-suffixed symbol names or forbidden layer imports', () => {
    const allowedSiblingImports = new Set(['./ai', './assistant', './plot', './vector', './continuation', './ui']);
    for (const file of ownedFiles) {
      const source = readFileSync(path.join(TYPES_DIR, file), 'utf8');
      const exportedNames = [...source.matchAll(/export\s+(?:interface|type|const)\s+(\w+)/g)].map((m) => m[1]);
      expect(exportedNames.filter((name) => name.endsWith('_ACU')), `${file} exported _ACU names`).toEqual([]);

      const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
      for (const specifier of imports) {
        expect(allowedSiblingImports.has(specifier), `${file} imports ${specifier}`).toBe(true);
        expect(specifier.startsWith('@') || specifier.includes('data/') || specifier.includes('services/') || specifier.includes('ui/')).toBe(false);
      }
      // Type modules carry only literal contract constants; no classes/functions/side effects.
      expect(source).not.toMatch(/^\s*(?:export\s+)?class\s/m);
      expect(source).not.toMatch(/^\s*import\s+(?!type\b)/m);
    }
  });

  it('keeps UiStatePersisted restricted to the five persisted sections plus unknown passthrough', () => {
    const source = readFileSync(path.join(TYPES_DIR, 'ui.ts'), 'utf8');
    const match = source.match(/export interface UiStatePersisted \{([\s\S]*?)\n\}/);
    expect(match).not.toBeNull();
    const body = match![1];
    for (const section of ['router', 'uiMode', 'appearance', 'theme', 'devOptions']) {
      expect(body).toContain(section);
    }
    expect(body).toContain('[section: string]: unknown');
  });
});
