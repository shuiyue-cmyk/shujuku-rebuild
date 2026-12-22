/**
 * Agent worldbook, AI support assistant, template assistant, and visualizer
 * view contracts.
 */

import type { AiTokenUsage, ApiProviderType, ApiSendChannel, PromptSegment } from './ai';

// ─── Agent worldbook ────────────────────────────────────────────────────────

export type AgentWorldbookControlMode = 'disabled' | 'passive' | 'agent';
export type AgentPlotExecutionMode = 'sequential' | 'concurrent';
export type AgentSkillMetadataPolicy = 'comment_block' | 'content_block' | 'settings_map';
export type WorldbookSkillMetaUpdatedBy = 'manual' | 'agent-skillify';

export interface WorldbookSkillMeta {
  version: 1;
  description: string;
  triggerWhen: string;
  tk?: number;
  updatedAt: number;
  updatedBy: WorldbookSkillMetaUpdatedBy;
}

/** Agent manages its own worldbook scope; it never reuses plot or fill scopes. */
export interface AgentWorldbookScope {
  source: 'character' | 'manual';
  manualSelection: string[];
}

export interface AgentContextSettings {
  /** Legacy name; runtime interprets it as recent AI layer count. */
  decisionRecentContextCharLimit: number;
  decisionPreviousPlotCharLimit: number;
  decisionWorldbookContentPreviewLimit: number;
  decisionWorldbookCandidateLimit: number;
  skillifyContentPreviewLimit: number;
  skillifyMaxEntries: number;
  plotWorldbookScanMessageLimit: number;
  agentAiMaxRetries: number;
  greenlightMinTkBudget: number;
  greenlightMaxTkBudget: number;
}

export interface AgentWorldbookPromptTemplates {
  agentDecisionPromptSegments: PromptSegment[];
  agentSkillifyPromptSegments: PromptSegment[];
}

export interface AgentWorldbookControl {
  enabled: boolean;
  mode: AgentWorldbookControlMode;
  agentPlotExecutionMode: AgentPlotExecutionMode;
  worldbookScope: AgentWorldbookScope;
  /** Deprecated compatibility field; scope facts come from `worldbookScope`. */
  scopeMode: 'follow_worldbook_page_selection';
  agentApiPreset: string;
  agentSkillApiPreset: string;
  skillMetadataPolicy: AgentSkillMetadataPolicy;
  managedEntryPrefix: string;
  finalInjectionMode: 'prompt_template';
  restoreOnDisable: boolean;
  agentDecisionConcurrency: number;
  maxSkillifyConcurrency: number;
  contextSettings: AgentContextSettings;
  contextSettingsConfigured?: boolean;
  agentDecisionPromptSegments: PromptSegment[];
  agentSkillifyPromptSegments: PromptSegment[];
  maxEntriesPerChannel: {
    plot: number;
    tableFill: number;
    finalGeneration: number;
  };
}

export type AgentWorldbookEntryTakeoverState =
  | 'native'
  | 'skill_ready'
  | 'taken_over'
  | 'final_greenlight'
  | 'initial_disabled';

/** Display/selection item for an Agent-managed worldbook entry. */
export interface AgentWorldbookEntry {
  uid: string | number;
  bookName: string;
  label: string;
  comment: string;
  content?: string;
  keys?: string[];
  skillMeta: WorldbookSkillMeta | null;
  hasSkill: boolean;
  agentTakeoverState: AgentWorldbookEntryTakeoverState;
  checked: boolean;
  skillifySelected: boolean;
  skillifySelectable: boolean;
  isConstant?: boolean;
  disabled: boolean;
  blockedByDefault?: boolean;
}

export interface AgentWorldbookEntryGroup {
  bookName: string;
  entries: AgentWorldbookEntry[];
  expanded: boolean;
}

export interface AgentWorldbookRef {
  bookName: string;
  uid: string | number;
  reason?: string;
  index?: number;
  tk?: number;
}

export interface AgentWorldbookSnapshotEntry {
  uid: string | number;
  /** Historical entries without a status are treated as applied. */
  takeoverStatus?: 'pending' | 'applied';
  previousEnabled: boolean;
  previousKeys?: string[];
  previousType?: string;
  commentHash?: string;
}

export interface AgentWorldbookSnapshot {
  active: boolean;
  selectionSignature: string;
  createdAt: number;
  books: Record<string, AgentWorldbookSnapshotEntry[]>;
}

export type AgentSearchScope = 'story' | 'tables' | 'modules' | 'outline' | 'worldbook';

export interface AgentReadCall {
  kind: 'read';
  reads: string[];
}

export interface AgentSearchCall {
  kind: 'search';
  query: string;
  scope: AgentSearchScope[];
  isRegex: boolean;
  maxResults: number;
}

export interface AgentEncyclopediaSearchCall {
  kind: 'encyclopedia_search';
  query: string;
  sources: Array<'moegirl' | 'wikipediaZh' | 'wikipediaEn' | 'baidu'>;
}

export interface AgentEncyclopediaReadCall {
  kind: 'encyclopedia_read';
  source: 'moegirl' | 'wikipediaZh' | 'wikipediaEn' | 'baidu';
  title: string;
}

export interface AgentWebSearchCall {
  kind: 'web_search';
  query: string;
}

export interface AgentWebReadCall {
  kind: 'web_read';
  url: string;
}

export type AgentWebToolCall =
  | AgentEncyclopediaSearchCall
  | AgentEncyclopediaReadCall
  | AgentWebSearchCall
  | AgentWebReadCall;

export type AgentToolCall = AgentReadCall | AgentSearchCall | AgentWebToolCall;

/** Text-protocol tool batch emitted by the continuation Agent (not native tool calling). */
export interface AgentToolAction {
  kind: 'tools';
  thought: string;
  calls: AgentToolCall[];
}

// ─── AI support assistant ───────────────────────────────────────────────────

export type SupportApiSource = 'preset' | 'custom';
export type SupportCustomApiFormat = ApiProviderType;

export interface SupportCustomApiConfig {
  url: string;
  apiKey: string;
  model: string;
  customApiFormat: SupportCustomApiFormat;
  sendChannel: ApiSendChannel;
  maxTokens: number;
  temperature: number;
}

export interface SupportAssistantSettings {
  apiSource: SupportApiSource;
  apiPresetName: string;
  customApiConfig: SupportCustomApiConfig;
  includeDiagnostics: boolean;
}

/** Static product knowledge topic returned by the on-demand `read_support_kb` tool. */
export interface SupportKnowledgeChunk {
  id: string;
  title: string;
  summary: string;
  content: string;
  keywords: readonly string[];
  alwaysInclude?: boolean;
}

export type SupportKbTopic = SupportKnowledgeChunk;

export type SupportMessageRole = 'user' | 'assistant';

export interface SupportChatTurn {
  role: SupportMessageRole;
  content: string;
}

export interface SupportMessage extends SupportChatTurn {
  id?: string;
  createdAt?: number;
  matchedTopics?: Array<{ id: string; title: string }>;
  lookupRounds?: number;
  usedDiagnostics?: boolean;
  apiLabel?: string;
  model?: string;
  usage?: AiTokenUsage;
  isError?: boolean;
}

export interface SupportAgentProgress {
  phase: 'analyzing' | 'reading_kb' | 'answering';
  message: string;
  topicTitles?: string[];
}

export interface SupportAssistantRequest {
  question: string;
  history: readonly SupportChatTurn[];
  settings: SupportAssistantSettings;
  uiModeLabel?: string;
  includeDiagnostics?: boolean;
  signal?: AbortSignal | null;
  onProgress?: (progress: SupportAgentProgress) => void;
}

export interface SupportAssistantResponse {
  reply: string;
  matchedTopics: Array<{ id: string; title: string }>;
  lookupRounds: number;
  usedDiagnostics: boolean;
  apiLabel: string;
  model: string;
  usage?: AiTokenUsage;
}

// ─── Templates ──────────────────────────────────────────────────────────────

export type TemplateScopeMode = 'chat_override' | 'preset_link' | 'inherit_global';

/** Entry in `shujuku_v120_templatePresets_v1.presets[name]`. */
export interface TemplatePresetLibraryEntry {
  templateStr: string;
  updatedAt?: number;
}

export interface TemplatePresetRecord extends TemplatePresetLibraryEntry {
  name: string;
}

/** Chat-slot template state stored under `TavernDB_ACU_ScopedConfig.template[isolationKey]`. */
export interface TemplateChatScopeState {
  mode: TemplateScopeMode;
  isolationKey: string;
  presetName: string;
  templateStr: string;
  guideData: Record<string, unknown> | null;
  originGlobalName: string;
  originGlobalRevision: number;
  updatedAt: number;
  source: string;
  reason?: string;
}

export interface TemplateAssistantDiff {
  addedSheets: Array<{ sheetKey: string; name: string }>;
  deletedSheets: Array<{ sheetKey: string; name: string }>;
  renamedSheets: Array<{ sheetKey: string; beforeName: string; afterName: string }>;
  movedSheets: Array<{ sheetKey: string; name: string; fromIndex: number; toIndex: number }>;
  patchedSourceDataSheets: Array<{ sheetKey: string; name: string; keys: string[] }>;
  patchedUpdateConfigSheets: Array<{ sheetKey: string; name: string; keys: string[] }>;
  patchedExportConfigSheets: Array<{ sheetKey: string; name: string; keys: string[] }>;
  patchedContentSheets: Array<{ sheetKey: string; name: string; changes: string[] }>;
  patchedSchemaSheets: Array<{ sheetKey: string; name: string; changes: string[] }>;
  patchedLockSheets: Array<{ sheetKey: string; name: string; changes: string[] }>;
  globalInjectionChanged: boolean;
}

export interface TemplateAssistantHighRiskItem {
  type: string;
  label: string;
}

/** User-facing summary of one proposed template change, derived from assistant compile output. */
export interface TemplateAssistantSuggestion {
  id: string;
  kind:
    | 'add_sheet'
    | 'replace_sheet'
    | 'delete_sheet'
    | 'rename_sheet'
    | 'move_sheet'
    | 'patch_sheet'
    | 'patch_global_injection'
    | 'warning';
  sheetKey?: string;
  sheetName?: string;
  title: string;
  detail?: string;
  risky?: boolean;
  requiresConfirmation?: boolean;
}

// ─── Visualizer ─────────────────────────────────────────────────────────────

export type VisualizerMode = 'data' | 'config' | 'assistant' | 'global' | 'table-management';
export type VisualizerOpenSource = 'external-api' | 'shell' | 'v2-shell';
export type VisualizerSaveTarget = 'data' | 'template-chat' | 'template-global' | 'chat' | 'global';

export interface VisualizerSheetSummary {
  key: string;
  name: string;
  rowCount: number;
  columnCount: number;
}

export interface VisualizerLockDraft {
  rows: number[];
  cols: number[];
  cells: string[];
  specialIndexLocked: boolean;
}

export interface VisualizerTableColumn {
  index: number;
  key: string;
  label: string;
  editable: boolean;
  locked: boolean;
}

export interface VisualizerTableCell {
  rowId: string;
  columnKey: string;
  columnIndex: number;
  value: string;
  locked: boolean;
}

export interface VisualizerTableRow {
  rowId: string;
  cells: VisualizerTableCell[];
  isTemporary?: boolean;
  locked?: boolean;
}

export interface VisualizerTableViewModel {
  sheetKey: string;
  sheetName: string;
  columns: VisualizerTableColumn[];
  rows: VisualizerTableRow[];
  rowCount: number;
  columnCount: number;
  isTemplate: boolean;
  readonly: boolean;
}
