
import type {
  AgentWorldbookPromptTemplates_ACU,
  AgentWorldbookControl_ACU,
  AgentWorldbookControlSnapshot_ACU,
} from '../../shared/models/agent-worldbook-model';

export type {
  AgentWorldbookPromptTemplates_ACU,
  AgentContextSettings_ACU,
  AgentPlotExecutionMode_ACU,
  AgentSkillMetadataPolicy_ACU,
  AgentWorldbookCardConfigMeta_ACU,
  AgentWorldbookControl_ACU,
  AgentWorldbookControlMode_ACU,
  AgentWorldbookControlSnapshot_ACU,
  AgentWorldbookControlSnapshotEntry_ACU,
  AgentWorldbookStateIdentity_ACU,
  AgentWorldbookStateMeta_ACU,
  PromptSegment_ACU,
  WorldbookSkillMeta_ACU,
  WorldbookSkillMetaUpdatedBy_ACU,
} from '../../shared/models/agent-worldbook-model';


export interface WorldbookConfig_ACU {
  source: 'character' | 'manual' | 'active';
  manualSelection: string[];
  injectionTarget: string;
  entryBlockList: string[];
}

export interface Settings_ACU {
  charCardPrompt: Array<{
    role: string;
    content: string;
    deletable: boolean;
    mainSlot?: string;
    isMain?: boolean;
    isMain2?: boolean;
  }>;
  tableTemplate: string;
  autoUpdateEnabled: boolean;
  autoUpdateThresholdNewMessages: number;
  autoUpdateThresholdInterval: number;
  tableMaxRetries: number;
  discardUnauthorizedTableEditsEnabled: boolean;
  worldbookConfig: WorldbookConfig_ACU;
  plotSettings: PlotSettings_ACU;
  plotWorldbookConfigByCharacter?: Record<string, Pick<WorldbookConfig_ACU, 'source' | 'manualSelection'> & { enabledEntries?: Record<string, unknown> }>;
  mergeSummaryPrompt: string;
  hasImportTableSelection: boolean;
  storageMode: 'native' | 'sqlite';
  performanceDiagnosticsEnabled?: boolean;
  performanceSlowThresholdMs?: number;
  performanceLongTaskThresholdMs?: number;
  [key: string]: unknown;
}

export interface PlotSettings_ACU {
  enabled: boolean;
  prompts: Array<{
    id: string;
    name: string;
    role: string;
    content: string;
    deletable: boolean;
  }>;
  rateMain: number;
  ratePersonal: number;
  rateErotic: number;
  rateCuckold: number;
  recallCount: number;
  extractTags: string;
  contextExtractTags: string;
  contextExtractRules: unknown[];
  plotWorldbookConfig?: WorldbookConfig_ACU;
  agentPromptTemplates?: AgentWorldbookPromptTemplates_ACU;
  agentWorldbookControl?: AgentWorldbookControl_ACU;
  agentWorldbookControlSnapshot?: AgentWorldbookControlSnapshot_ACU;
  [key: string]: unknown;
}
