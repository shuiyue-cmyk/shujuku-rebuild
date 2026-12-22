import { describe, expect, expectTypeOf, it } from 'vitest';
import type {
  AgentWorldbookControl,
  ApiConfig,
  ApiPresetSettings,
  AutoLoopSettings,
  CharacterSettings,
  ContentOptimizationSettings,
  ContinuationAgentPrompts,
  ContinuationSettings,
  DecisionRecallSettings,
  DevOptionsSettings,
  ExtraPromptTargets,
  FlightModeSettings,
  PlotLoopSettings,
  PlotSettings,
  PromptSegmentConfig,
  SupportAssistantSettings,
  TemplateScopeSettings,
  TokenSavingsSettings,
  UnbirthSettings,
  VectorMemoryConfig,
  WorldbookConfig,
} from '../../../src/core/types/settings';

const emptyTargets = (): ExtraPromptTargets => ({
  fill: false,
  plot: false,
  continuation: false,
  agent: false,
  optimize: false,
  template: false,
  summary: false,
  worldbook: false,
  tokenSavings: false,
});

const apiConfigFixture: ApiConfig = {
  url: 'https://example.invalid/v1/chat/completions',
  apiKey: '',
  model: 'demo-model',
  max_tokens: 60000,
  temperature: 1,
  customApiFormat: 'openai_compat',
  promptPostProcessing: 'strict',
  // Provider passthrough fields must survive normalization via the extension bag.
  top_p: 0.92,
  frequency_penalty: 0.1,
};

const apiPresetFixture: ApiPresetSettings = {
  name: '默认自定义',
  apiMode: 'custom',
  apiConfig: apiConfigFixture,
  nonPrefillSupport: false,
  publicServiceMode: false,
  jsonFormatOutput: false,
};

const promptGroupFixture: PromptSegmentConfig[] = [
  { role: 'SYSTEM', content: '你是一个助手', deletable: true },
  { role: 'USER', content: '处理任务', deletable: false, isMain: true, mainSlot: 'A' },
];

const plotWorldbookConfigFixture = {
  source: 'character' as const,
  manualSelection: [] as string[],
  enabledEntries: {} as Record<string, string[]>,
};

const agentWorldbookControlFixture: AgentWorldbookControl = {
  enabled: false,
  mode: 'disabled',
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
  contextSettingsConfigured: false,
  agentDecisionPromptSegments: [{ role: 'system', content: '决定任务', deletable: false }],
  agentSkillifyPromptSegments: [{ role: 'system', content: '生成 Skill', deletable: false }],
  maxEntriesPerChannel: { plot: 20, tableFill: 20, finalGeneration: 20 },
};

const loopSettingsFixture: PlotLoopSettings = {
  quickReplyContent: [],
  currentPromptIndex: 0,
  loopTags: '',
  loopDelay: 5,
  retryDelay: 3,
  loopTotalDuration: 0,
  maxRetries: 3,
};

const plotSettingsFixture: PlotSettings = {
  name: '时间召回',
  enabled: true,
  pendingDisguiseEnabled: false,
  rateMain: 1,
  ratePersonal: 1,
  rateErotic: 0,
  rateCuckold: 1,
  minLength: 0,
  contextTurnCount: 3,
  contextExtractTags: '',
  contextExcludeTags: '',
  contextExtractRules: [],
  contextExcludeRules: [],
  worldbookEnabled: true,
  worldbookSource: 'character',
  selectedWorldbooks: [],
  disabledWorldbookEntries: '__ALL_SELECTED__',
  plotWorldbookConfig: plotWorldbookConfigFixture,
  agentWorldbookControl: agentWorldbookControlFixture,
  agentWorldbookControlSnapshot: {
    active: false,
    selectionSignature: '',
    createdAt: 0,
    books: {},
  },
  agentPromptTemplates: {
    agentDecisionPromptSegments: [{ role: 'system', content: '决定任务', deletable: false }],
    agentSkillifyPromptSegments: [{ role: 'system', content: '生成 Skill', deletable: false }],
  },
  loopSettings: loopSettingsFixture,
  plotTasks: [
    {
      id: 'plotTask1',
      name: '剧情任务1',
      enabled: true,
      promptGroup: promptGroupFixture,
      extractTags: 'recall',
      extractInjectTags: '',
      allowEmptyTags: false,
      finalDirectiveTemplate: '',
      minLength: 0,
      maxRetries: 3,
      mergeStrategy: 'append',
      stage: 1,
      order: 0,
      agentControl: {
        enabled: false,
        selectable: true,
        defaultSelected: false,
        allowSequential: true,
        allowParallel: true,
        dependsOnTaskIds: [],
        blocksTaskIds: [],
      },
    },
  ],
  promptGroup: promptGroupFixture,
  promptPresets: [
    {
      name: '时间召回',
      recallCount: 25,
      extractTags: 'recall',
      prompts: [{ id: 'mainPrompt', name: '主系统提示词', role: 'system', content: '', deletable: false }],
      plotTasks: [],
    },
  ],
  prompts: [{ id: 'mainPrompt', name: '主系统提示词 (通用)', role: 'system', content: '', deletable: false }],
  extractTags: 'recall',
  recallCount: 25,
  finalSystemDirective: '',
  lastUsedPresetName: '',
  globalRevision: 0,
};

const decisionRecallSettingsFixture: DecisionRecallSettings = {
  enabled: false,
  engine: 'model',
  localFixedCount: 5,
  mode: 'standalone',
  replacePlotRecallTasks: false,
  provider: 'custom',
  customUrl: '',
  customApiKey: '',
  customModel: '',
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
  directive: '以下编码是本轮相关记忆：\n{{recall}}',
};

const contentOptimizationSettingsFixture: ContentOptimizationSettings = {
  enabled: false,
  apiPreset: '',
  seamlessMode: true,
  autoApply: true,
  showDiff: true,
  parallelMode: false,
  ignoreMvuUpdate: false,
  decisionGate: {
    enabled: false,
    provider: 'openrouter',
    apiKey: '',
    model: '~typesafe/jev-latest',
    siliconflowApiKey: '',
    siliconflowModel: 'SemIf',
    threshold: 50,
  },
  minLength: 100,
  maxOptimizations: 10,
  loopCount: 1,
  retryCount: 3,
  extractTags: '',
  extractRules: [],
  excludeTags: '',
  excludeRules: [],
  promptGroup: promptGroupFixture,
  promptPresets: [{ name: '默认预设', promptGroup: promptGroupFixture }],
};

const supportAssistantSettingsFixture: SupportAssistantSettings = {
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

const tokenSavingsFixture: TokenSavingsSettings = {
  enabled: false,
  autoChronicle: false,
  concurrency: 2,
  compressionPreset: '',
  auditPreset: '',
};

const vectorMemoryConfigFixture: VectorMemoryConfig = {
  enabled: false,
  summaryIndexArchiveMaxConcurrency: 30,
  summaryIndexArchiveMaxInputChars: 24000,
  summaryIndexArchiveEmbeddingConcurrency: 3,
  topK: 200,
  minScore: 0.35,
  embeddingEndpoint: '',
  embeddingApiKey: '',
  embeddingModel: '',
  rerankEndpoint: '',
  rerankApiKey: '',
  rerankModel: '',
  rerankInstruction: '按相关性排序',
  rerankBatchSize: 300,
  vectorNamespace: 'chat',
  hybridRetrievalEnabled: true,
  bm25CandidateLimit: 1000,
  rrfK: 60,
  summaryIndexKeywordMinRows: 200,
  summaryChunkSentenceCount: 2,
  summaryIndexChunkChronicleBySentence: false,
  recentFixedInjectCount: 50,
  summaryIndexV2WriteEnabled: true,
  summaryIndexV2WriteScopeAllowlist: [],
  summaryIndexRollingDeltaEnabled: false,
  summaryIndexRollingDeltaFoldThreshold: 15,
  summaryIndexContentPackWriteEnabled: false,
  summaryIndexContentPackWriteScopeAllowlist: [],
  keywordApiPreset: '',
  keywordGenerationEnabled: false,
  keywordContextPairCount: 1,
  keywordGenerationMaxAttempts: 3,
  keywordPromptGroup: [{ role: 'system', content: '生成关键词', deletable: false }],
  recallCandidateLimit: 1000,
  defaultsRefreshVersion: 'spv3.6.3-keyword-prompt-content-based-refresh',
  recallParamsForceOverrideVersion: 'spv9.2-recall-params-force-override',
};

const worldbookConfigFixture: WorldbookConfig = {
  source: 'character',
  manualSelection: [],
  enabledEntries: {},
  injectionTarget: 'character',
  outlineEntryEnabled: false,
  zeroTkOccupyMode: true,
  summaryVectorIndexModeEnabled: false,
  summaryVectorMirrorEnabled: true,
};

const characterSettingsFixture: CharacterSettings = {
  worldbookConfig: worldbookConfigFixture,
  decisionRecallWorldbookConfig: {
    source: 'active',
    manualSelection: [],
    enabledEntries: {},
  },
};

const continuationChoice = { mode: 'inherit' as const, presetName: '' };
const emptyAgentPrompts = (): ContinuationAgentPrompts => ({
  main: [],
  arcArchitect: [],
  maintainer: [],
  mainlinePlanner: [],
  beatPlanner: [],
  reviewer: [],
  finalReviewer: [],
  webResearcher: [],
  instructionComposer: [],
  requirementsMaintainer: [],
});

const continuationSettingsFixture: ContinuationSettings = {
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
  minGenerationTokens: 500,
  maxConsecutivePressureTurns: 4,
  storyWindowFloors: 10,
  agentHistoryTokenBudget: 0,
  storyTailFloors: 2,
  agentReadTokenBudget: '20%',
  agentReadFallbackTokens: 2000,
  finalReview: { enabled: false, readTokenBudget: '10%', maxExtraReads: 1 },
  workflow: { autoFixEnabled: true, autoFixMaxAttempts: 2, reviseLimit: 3, repairMaxExtraReads: 2 },
  webResearch: {
    enabled: false,
    sources: { moegirl: true, wikipediaZh: true, wikipediaEn: true, baidu: false },
    searchProvider: 'searxng',
    searxngBaseUrl: '',
    maxToolRounds: 4,
    maxPages: 4,
    pageCharLimit: 8000,
    blockedDomains: '',
  },
  contextExtractRules: [],
  contextExcludeRules: [],
  agentRunBudget: {
    maxIterations: 8,
    maxDelegations: 6,
    maxSameAgent: 2,
    maxConcurrent: 3,
    maxReads: 12,
    maxExtraReads: 2,
  },
  apiPresetMode: 'current',
  fixedApiPresetName: '',
  promptCacheEnabled: true,
  agentApiPresets: {
    main: continuationChoice,
    outline: continuationChoice,
    arcArchitect: continuationChoice,
    maintainer: continuationChoice,
    mainlinePlanner: continuationChoice,
    beatPlanner: continuationChoice,
    reviewer: continuationChoice,
    finalReviewer: continuationChoice,
    webResearcher: continuationChoice,
    instructionComposer: continuationChoice,
    requirementsMaintainer: continuationChoice,
  },
  outlinePrompt: [{ role: 'SYSTEM', content: '大纲提示', enabled: true, deletable: false, pinned: true }],
  agentPrompts: emptyAgentPrompts(),
  promptForceDefaultVersion: 'v39',
};

const templateScopeFixture: TemplateScopeSettings = {
  mode: 'inherit_global',
  isolationKey: '',
  presetName: '',
  templateStr: '',
  guideData: null,
  originGlobalName: '',
  originGlobalRevision: 0,
  updatedAt: 0,
  source: 'inherit',
};

const flightModeConfigFixture: FlightModeSettings = {
  enabled: false,
  enabledAt: 0,
  hiddenRowIds: [],
  bigSummarySheetKey: 'sheet_acu_flight_big_summary',
};

const devOptionsFixture: DevOptionsSettings = {
  developerOptionsEnabled: false,
  plotAdvanced: false,
  warnLogEnabled: false,
  apiReconfirm: true,
};

const settingsFixture: UnbirthSettings = {
  storageMode: 'sqlite',
  apiMode: 'custom',
  apiConfig: apiConfigFixture,
  apiPresets: [apiPresetFixture],
  defaultApiPresetName: '',
  apiPresetBindingsByChat: {},
  tableApiPreset: '',
  plotApiPreset: '',
  tableApiPresetOverridesByName: {},
  plotTaskApiPresetOverridesById: {},
  discardUnauthorizedTableEditsEnabled: true,
  tableFillNativeToolsEnabled: false,
  streamingEnabled: false,
  tavernProfile: '',
  reasoningEffort: 'auto',
  nonPrefillSupport: false,
  charCardPrompt: promptGroupFixture,
  templateAssistantPromptSegments: [],
  tableFillPromptForceDefaultVersion: '',
  templateAssistantPromptForceDefaultVersion: '',
  userPrefillProfileForceDefaultVersion: '',
  autoUpdateEnabled: true,
  autoUpdateThreshold: 3,
  autoUpdateFrequency: 1,
  autoUpdateTokenThreshold: 500,
  tableFillMinResponseLength: 500,
  updateBatchSize: 3,
  maxConcurrentGroups: 1,
  standardizedTableFillEnabled: true,
  toastMuteEnabled: false,
  skipUpdateFloors: 0,
  retainRecentLayers: 100,
  tableMaxRetries: 3,
  manualUpdateBatchSize: 3,
  manualUpdateContextDepth: 3,
  importSplitSize: 10000,
  importPromptExcludeImportedWorldbookEntries: true,
  manualSelectedTables: [],
  hasManualSelection: false,
  importSelectedTables: [],
  hasImportTableSelection: false,
  tableKeyOrder: [],
  tableUpdateLocks: {},
  specialIndexLocks: {},
  tableContextExtractTags: '',
  tableContextExtractRules: [],
  tableContextExcludeTags: '',
  tableContextExcludeRules: [],
  tableEditLastPairOnly: true,
  removeTags: '',
  plotSettings: plotSettingsFixture,
  plotPresetBindings: {},
  plotWorldbookConfigByCharacter: { 'char:main.png': plotWorldbookConfigFixture },
  currentTemplatePresetName: '',
  tableTemplateDefaultsRefreshVersion: '',
  promptTemplateSettings: { enabled: true, maxNestingDepth: 10, debugMode: false },
  summaryVectorIndexModeDefault: false,
  zeroTkOccupyModeDefault: false,
  dataIsolationCode: '',
  dataIsolationEnabled: false,
  dataIsolationHistory: [],
  characterSettings: { 'char:main.png': characterSettingsFixture },
  worldbookConfig: worldbookConfigFixture,
  knownCustomEntryNames: [],
  deleteStartFloor: null,
  deleteEndFloor: null,
  tokenSavings: tokenSavingsFixture,
  contentOptimizationSettings: contentOptimizationSettingsFixture,
  decisionRecallSettings: decisionRecallSettingsFixture,
  supportAssistantSettings: supportAssistantSettingsFixture,
  vectorMemoryConfig: null,
  continuationGlobalSettings: continuationSettingsFixture,
  continuationPageEnabled: true,
  seedMigrationEnabled: false,
  performanceDiagnosticsEnabled: false,
  // Newer-consumer aliases remain optional and mirror canonical sections.
  tableApiPresetOverrides: {},
  batchSize: 3,
  autoLoopConfig: loopSettingsFixture,
  decisionRecallConfig: decisionRecallSettingsFixture,
  flightModeConfig: flightModeConfigFixture,
  vectorConfig: vectorMemoryConfigFixture,
  continuationSettings: continuationSettingsFixture,
  agentWorldbookConfig: agentWorldbookControlFixture,
  supportAssistantConfig: supportAssistantSettingsFixture,
  templateScope: templateScopeFixture,
  devOptions: devOptionsFixture,
};

describe('core/types/settings — lossless legacy contract', () => {
  it('uses exact legacy top-level property names', () => {
    const keys = Object.keys(settingsFixture);
    expect(keys).toEqual(expect.arrayContaining([
      'storageMode',
      'apiMode',
      'apiConfig',
      'apiPresets',
      'defaultApiPresetName',
      'apiPresetBindingsByChat',
      'tableApiPreset',
      'plotApiPreset',
      'tableApiPresetOverridesByName',
      'plotTaskApiPresetOverridesById',
      'tableFillNativeToolsEnabled',
      'charCardPrompt',
      'templateAssistantPromptSegments',
      'autoUpdateEnabled',
      'autoUpdateThreshold',
      'autoUpdateFrequency',
      'autoUpdateTokenThreshold',
      'tableFillMinResponseLength',
      'updateBatchSize',
      'maxConcurrentGroups',
      'skipUpdateFloors',
      'retainRecentLayers',
      'importSplitSize',
      'importPromptExcludeImportedWorldbookEntries',
      'tableUpdateLocks',
      'specialIndexLocks',
      'tableContextExtractTags',
      'tableContextExtractRules',
      'tableContextExcludeTags',
      'tableContextExcludeRules',
      'tableEditLastPairOnly',
      'plotSettings',
      'plotPresetBindings',
      'currentTemplatePresetName',
      'tableTemplateDefaultsRefreshVersion',
      'promptTemplateSettings',
      'summaryVectorIndexModeDefault',
      'dataIsolationCode',
      'characterSettings',
      'knownCustomEntryNames',
      'deleteStartFloor',
      'deleteEndFloor',
      'tokenSavings',
      'contentOptimizationSettings',
      'decisionRecallSettings',
      'supportAssistantSettings',
      'vectorMemoryConfig',
      'continuationGlobalSettings',
    ]));
    const aliases = Object.keys(settingsFixture);
    expect(aliases).toEqual(expect.arrayContaining([
      'tableApiPresetOverrides',
      'batchSize',
      'autoLoopConfig',
      'decisionRecallConfig',
      'flightModeConfig',
      'vectorConfig',
      'continuationSettings',
      'agentWorldbookConfig',
      'supportAssistantConfig',
      'templateScope',
      'devOptions',
    ]));
  });

  it('keeps nested legacy sections structurally intact through JSON', () => {
    const cloned = JSON.parse(JSON.stringify(settingsFixture)) as UnbirthSettings;
    expect(cloned).toEqual(settingsFixture);
    expect(cloned.storageMode).toBe('sqlite');
    expect(cloned.autoUpdateThreshold).toBe(3);
    expect(cloned.plotSettings.plotWorldbookConfig.source).toBe('character');
    expect(cloned.plotSettings.agentWorldbookControl.managedEntryPrefix).toBe('TavernDB-ACU-AgentGreenlight');
    expect(cloned.plotSettings.plotTasks[0].id).toBe('plotTask1');
    expect(cloned.plotSettings.loopSettings.quickReplyContent).toEqual([]);
    expect(cloned.decisionRecallSettings.recallCount).toBe(20);
    expect(cloned.decisionRecallSettings.batchSize).toBe(20);
    expect(cloned.contentOptimizationSettings.decisionGate.threshold).toBe(50);
    expect(cloned.contentOptimizationSettings.promptPresets?.[0].name).toBe('默认预设');
    expect(cloned.characterSettings['char:main.png'].worldbookConfig.zeroTkOccupyMode).toBe(true);
    expect(cloned.continuationGlobalSettings?.agentApiPresets.main.mode).toBe('inherit');
    expect(cloned.vectorConfig?.recallParamsForceOverrideVersion).toBe('spv9.2-recall-params-force-override');
    expect(cloned.apiConfig['top_p']).toBe(0.92);
  });

  it('types known fields strongly while keeping extension bags open', () => {
    expectTypeOf<UnbirthSettings['storageMode']>().toEqualTypeOf<'sqlite' | 'native'>();
    expectTypeOf<UnbirthSettings['apiMode']>().toEqualTypeOf<'custom'>();
    expectTypeOf<UnbirthSettings['apiConfig']>().toEqualTypeOf<ApiConfig>();
    expectTypeOf<UnbirthSettings['contentOptimizationSettings']>().toEqualTypeOf<ContentOptimizationSettings>();
    expectTypeOf<UnbirthSettings['decisionRecallSettings']>().toEqualTypeOf<DecisionRecallSettings>();
    expectTypeOf<UnbirthSettings['supportAssistantSettings']>().toEqualTypeOf<SupportAssistantSettings>();
    expectTypeOf<UnbirthSettings['vectorMemoryConfig']>().toEqualTypeOf<VectorMemoryConfig | null>();
    expectTypeOf<UnbirthSettings['plotSettings']>().toEqualTypeOf<PlotSettings>();
    expectTypeOf<UnbirthSettings['tokenSavings']>().toEqualTypeOf<TokenSavingsSettings>();
    expectTypeOf<UnbirthSettings['characterSettings']['x']>().toEqualTypeOf<CharacterSettings>();
    expectTypeOf<NonNullable<UnbirthSettings['autoLoopConfig']>>().toEqualTypeOf<AutoLoopSettings>();
    expectTypeOf<NonNullable<UnbirthSettings['decisionRecallConfig']>>().toEqualTypeOf<DecisionRecallSettings>();
    expectTypeOf<NonNullable<UnbirthSettings['flightModeConfig']>>().toEqualTypeOf<FlightModeSettings>();
    expectTypeOf<NonNullable<UnbirthSettings['vectorConfig']>>().toEqualTypeOf<VectorMemoryConfig>();
    expectTypeOf<NonNullable<UnbirthSettings['continuationSettings']>>().toEqualTypeOf<ContinuationSettings>();
    expectTypeOf<NonNullable<UnbirthSettings['agentWorldbookConfig']>>().toEqualTypeOf<AgentWorldbookControl>();
    expectTypeOf<NonNullable<UnbirthSettings['supportAssistantConfig']>>().toEqualTypeOf<SupportAssistantSettings>();
    expectTypeOf<NonNullable<UnbirthSettings['templateScope']>>().toEqualTypeOf<TemplateScopeSettings>();
    expectTypeOf<NonNullable<UnbirthSettings['devOptions']>>().toEqualTypeOf<DevOptionsSettings>();

    expectTypeOf<UnbirthSettings>().toHaveProperty('worldbookConfig');
    expectTypeOf<UnbirthSettings>().toHaveProperty('autoLoopConfig');
    expectTypeOf<UnbirthSettings>().toHaveProperty('decisionRecallConfig');
    expectTypeOf<UnbirthSettings>().toHaveProperty('flightModeConfig');
    expectTypeOf<UnbirthSettings>().toHaveProperty('vectorConfig');
    expectTypeOf<UnbirthSettings>().toHaveProperty('continuationSettings');
    expectTypeOf<UnbirthSettings>().toHaveProperty('agentWorldbookConfig');
    expectTypeOf<UnbirthSettings>().toHaveProperty('supportAssistantConfig');
    expectTypeOf<UnbirthSettings>().toHaveProperty('templateScope');
    expectTypeOf<UnbirthSettings>().toHaveProperty('devOptions');

    // Top-level UnbirthSettings deliberately has no catch-all index signature.
    // @ts-expect-error unknown settings keys are rejected
    type UnknownSettingsKey = UnbirthSettings['notARealSetting'];
    // ApiConfig is the extensible provider-config bag.
    const extraProviderField: ApiConfig['top_p'] = 0.92;
    expect(extraProviderField).toBe(0.92);
  });
});
