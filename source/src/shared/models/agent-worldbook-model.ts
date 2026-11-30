
export type AgentWorldbookControlMode_ACU = 'disabled' | 'passive' | 'agent';
export type AgentPlotExecutionMode_ACU = 'sequential' | 'concurrent';
export type AgentSkillMetadataPolicy_ACU = 'comment_block' | 'content_block' | 'settings_map';
export type WorldbookSkillMetaUpdatedBy_ACU = 'manual' | 'agent-skillify';

export interface PromptSegment_ACU {
  role: string;
  content: string;
  deletable: boolean;
  mainSlot?: string;
  isMain?: boolean;
  isMain2?: boolean;
}

export interface AgentWorldbookPromptTemplates_ACU {
  agentDecisionPromptSegments: PromptSegment_ACU[];
  agentSkillifyPromptSegments: PromptSegment_ACU[];
}

export interface AgentContextSettings_ACU {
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

export interface WorldbookSkillMeta_ACU {
  version: 1;
  description: string;
  triggerWhen: string;
  tk?: number;
  updatedAt: number;
  updatedBy: WorldbookSkillMetaUpdatedBy_ACU;
}

export interface AgentWorldbookScope_ACU {
  source: 'character' | 'manual';
  manualSelection: string[];
}

export interface AgentWorldbookControl_ACU {
  enabled: boolean;
  mode: AgentWorldbookControlMode_ACU;
  agentPlotExecutionMode: AgentPlotExecutionMode_ACU;
  worldbookScope: AgentWorldbookScope_ACU;
  scopeMode: 'follow_worldbook_page_selection';
  agentApiPreset: string;
  agentSkillApiPreset: string;
  skillMetadataPolicy: AgentSkillMetadataPolicy_ACU;
  managedEntryPrefix: string;
  finalInjectionMode: 'prompt_template';
  restoreOnDisable: boolean;
  agentDecisionConcurrency: number;
  maxSkillifyConcurrency: number;
  contextSettings: AgentContextSettings_ACU;
  contextSettingsConfigured?: boolean;
  agentDecisionPromptSegments: PromptSegment_ACU[];
  agentSkillifyPromptSegments: PromptSegment_ACU[];
  maxEntriesPerChannel: {
    plot: number;
    tableFill: number;
    finalGeneration: number;
  };
}

export interface AgentWorldbookCardConfigMeta_ACU {
  version: 1;
  kind: 'agent_worldbook_config';
  updatedAt: number;
  control: Partial<AgentWorldbookControl_ACU>;
}

export interface AgentWorldbookStateIdentity_ACU {
  stateEntryUid?: string | number;
  hostBookName?: string;
  marker: string;
}

export interface AgentWorldbookStateMeta_ACU {
  version: 2;
  kind: 'agent_worldbook_state';
  updatedAt: number;
  identity?: AgentWorldbookStateIdentity_ACU;
  control: Partial<AgentWorldbookControl_ACU>;
  snapshot: AgentWorldbookControlSnapshot_ACU;
}

export interface AgentWorldbookControlSnapshotEntry_ACU {
  uid: string | number;
  takeoverStatus?: 'pending' | 'applied';
  previousEnabled: boolean;
  previousKeys?: string[];
  previousType?: string;
  commentHash?: string;
}

export interface AgentWorldbookControlSnapshot_ACU {
  active: boolean;
  selectionSignature: string;
  createdAt: number;
  books: Record<string, AgentWorldbookControlSnapshotEntry_ACU[]>;
}
