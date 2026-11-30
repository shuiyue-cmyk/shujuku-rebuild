import { getCurrentCharSettings_ACU } from '../settings/settings-readers';
import { getCombinedWorldbookContent_ACU } from '../worldbook/pipeline';
import { resolvePreTakeoverWorldbookSnapshot_ACU } from '../agent/agent-worldbook-takeover';
import { logWarn_ACU } from '../../shared/utils';

export type DecisionRecallWorldbookSource_ACU = 'character' | 'manual' | 'active';

export interface DecisionRecallWorldbookConfig_ACU {
  source: DecisionRecallWorldbookSource_ACU;
  manualSelection: string[];
  enabledEntries: Record<string, number[]>;
}

const SOURCES_ACU: readonly string[] = ['character', 'manual', 'active'];

export function getCurrentDecisionRecallWorldbookConfig_ACU(): DecisionRecallWorldbookConfig_ACU {
  const charSettings = getCurrentCharSettings_ACU() as Record<string, any>;
  const saved = charSettings.decisionRecallWorldbookConfig;
  const config: Record<string, any> = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  if (!SOURCES_ACU.includes(config.source)) config.source = 'active';
  if (!Array.isArray(config.manualSelection)) config.manualSelection = [];
  if (!config.enabledEntries || typeof config.enabledEntries !== 'object' || Array.isArray(config.enabledEntries)) config.enabledEntries = {};
  charSettings.decisionRecallWorldbookConfig = config;
  return config as DecisionRecallWorldbookConfig_ACU;
}

export async function loadDecisionRecallWorldbookContent_ACU(scanText: string): Promise<string> {
  const worldbookConfig = getCurrentDecisionRecallWorldbookConfig_ACU();
  let entryStateSnapshot: unknown;
  let entryStateSnapshotSignature = '';
  try {
    const resolved = await resolvePreTakeoverWorldbookSnapshot_ACU();
    entryStateSnapshot = resolved.snapshot;
    entryStateSnapshotSignature = resolved.expectedSignature;
  } catch (error) {
    logWarn_ACU('[决策召回] 无法读取 Agent 世界书接管快照，世界书条目按当前状态取舍。', error);
  }
  return getCombinedWorldbookContent_ACU(scanText, {
    worldbookConfig,
    entryStateView: 'pre_takeover',
    entryStateSnapshot,
    entryStateSnapshotSignature,
  });
}
