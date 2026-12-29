import { isLocalRecallActive_ACU } from '../../shared/decision-recall-defaults';
import { getCurrentFlightModeState_ACU } from '../../service/flight-mode/flight-mode-state';
import { disableFlightMode_ACU, enableFlightMode_ACU } from '../../service/flight-mode/flight-mode-transition';
import {
  isDecisionRecallStandaloneActive_ACU,
  isDecisionRecallTaskModeActive_ACU,
  normalizeDecisionRecallSettings_ACU,
} from '../../service/decision-recall/decision-recall-settings';
import { readTokenSavingsSettings_ACU } from '../../service/optimization/token-savings-settings';
import { getDecisionApiPresetById_ACU, listDecisionApiPresets_ACU } from '../../service/settings/decision-api-preset-service';
import { readFavoriteWorldbookNames_ACU, writeFavoriteWorldbookNames_ACU } from '../../service/agent/agent-favorite-worldbooks';
import {
  getCurrentVectorMemoryConfig_ACU,
  updateGlobalVectorMemoryConfigFields_ACU,
  validateSummaryVectorIndexConfig_ACU,
} from '../../service/vector/vector-memory-config';
import { settings_ACU } from '../../service/runtime/state-manager';
import {
  saveSettings_ACU,
  setDecisionRecallEnabled_ACU,
  setGlobalPlotEnabled_ACU,
  setSummaryVectorIndexMode_ACU,
} from '../../service/settings/settings-service';

export interface DecisionRecallEditable {
  enabled: boolean;
  engine: 'local' | 'model';
  mode: 'standalone' | 'plot_task';
  decisionPresetId: string;
  recallCount: number;
  localFixedCount: number;
  contextAiFloors: number;
  batchSize: number;
  judgeRuns: number;
  concurrency: number;
  scoringContent: 'summary' | 'full';
  maxRetries: number;
  directive: string;
}

export interface VectorEditable {
  enabled: boolean;
  embeddingEndpoint: string;
  embeddingModel: string;
  embeddingApiKey: string;
  rerankEndpoint: string;
  rerankModel: string;
  rerankApiKey: string;
  validationErrors: string[];
}

export interface PlotPipelineSnapshot {
  plotEnabled: boolean;
  plotPausedByRecall: boolean;
  plotPausedReason: string;
  plotPresets: string[];
  activePlotPreset: string;
  recallEnabled: boolean;
  recallMode: 'standalone' | 'plot_task';
  recallPresetName: string;
  recall: DecisionRecallEditable;
  decisionPresets: Array<{ id: string; name: string; model: string }>;
  vectorEnabled: boolean;
  vector: VectorEditable;
  agentEnabled: boolean;
  agentFavoriteBooks: string[];
  flightModeActive: boolean;
  contentReplaceEnabled: boolean;
  tokenSavingsEnabled: boolean;
  autoChronicleCompression: boolean;
  tokenSavingsConcurrency: number;
  continuationEnabled: boolean;
}

export function readPlotPipelineSnapshot(): PlotPipelineSnapshot {
  const recall = normalizeDecisionRecallSettings_ACU(settings_ACU.decisionRecallSettings);
  const recallRaw = (recall as unknown as Record<string, unknown>);
  const recallEnabled = recall.enabled === true;
  const standalone = isDecisionRecallStandaloneActive_ACU(settings_ACU.decisionRecallSettings);
  const taskMode = isDecisionRecallTaskModeActive_ACU(settings_ACU.decisionRecallSettings);
  const paused = isLocalRecallActive_ACU(settings_ACU.decisionRecallSettings) || standalone;
  const presetId = String(recallRaw.decisionPresetId || '');
  const preset = presetId ? getDecisionApiPresetById_ACU(presetId) : null;
  const decisionPresets = listDecisionApiPresets_ACU().map((p) => ({ id: p.id, name: p.name, model: p.model }));
  const tokenSavings = readTokenSavingsSettings_ACU();
  const flight = (() => {
    try { return getCurrentFlightModeState_ACU().enabled === true; } catch { return false; }
  })();
  const vecCfg = (() => {
    try { return getCurrentVectorMemoryConfig_ACU(); } catch { return null; }
  })();
  const vecValid = (() => {
    try { return vecCfg ? validateSummaryVectorIndexConfig_ACU(vecCfg).errors : []; } catch { return []; }
  })();
  const plotPresetsRaw = Array.isArray(settings_ACU.plotSettings?.promptPresets)
    ? settings_ACU.plotSettings.promptPresets
    : [];
  const plotPresets = plotPresetsRaw.map((p: any) => String(p?.name || '')).filter(Boolean);
  const activePlotPreset = String(settings_ACU.plotSettings?.lastUsedPresetName || '');
  const favBooks = (() => {
    try { return readFavoriteWorldbookNames_ACU(); } catch { return []; }
  })();

  return {
    plotEnabled: settings_ACU.plotSettings?.enabled !== false,
    plotPausedByRecall: paused,
    plotPausedReason: paused
      ? '纪要召回处于「单独召回」或本地召回模式，因此剧情推进已被自动暂停；切换为「替换剧情推进任务」或关闭纪要召回即可恢复。'
      : '',
    plotPresets,
    activePlotPreset,
    recallEnabled,
    recallMode: standalone ? 'standalone' : taskMode ? 'plot_task' : (recall.mode === 'plot_task' ? 'plot_task' : 'standalone'),
    recallPresetName: preset ? `${preset.name}（${preset.model}）` : '未绑定专用决策预设',
    recall: {
      enabled: recallEnabled,
      engine: recallRaw.engine === 'local' ? 'local' : 'model',
      mode: recall.mode === 'plot_task' ? 'plot_task' : 'standalone',
      decisionPresetId: presetId,
      recallCount: Number(recall.recallCount ?? 20),
      localFixedCount: Number(recallRaw.localFixedCount ?? 5),
      contextAiFloors: Number(recall.contextAiFloors ?? 2),
      batchSize: Number(recall.batchSize ?? 20),
      judgeRuns: Number(recall.judgeRuns ?? 1),
      concurrency: Number(recall.concurrency ?? 3),
      scoringContent: recall.scoringContent === 'summary' ? 'summary' : 'full',
      maxRetries: Number(recall.maxRetries ?? 2),
      directive: String(recall.directive ?? ''),
    },
    decisionPresets,
    vectorEnabled: settings_ACU.summaryVectorIndexModeDefault === true,
    vector: {
      enabled: settings_ACU.summaryVectorIndexModeDefault === true,
      embeddingEndpoint: String((vecCfg as any)?.embeddingEndpoint || ''),
      embeddingModel: String((vecCfg as any)?.embeddingModel || ''),
      embeddingApiKey: String((vecCfg as any)?.embeddingApiKey || ''),
      rerankEndpoint: String((vecCfg as any)?.rerankEndpoint || ''),
      rerankModel: String((vecCfg as any)?.rerankModel || ''),
      rerankApiKey: String((vecCfg as any)?.rerankApiKey || ''),
      validationErrors: vecValid,
    },
    agentEnabled: settings_ACU.agentWorldbookControl?.enabled === true,
    agentFavoriteBooks: favBooks,
    flightModeActive: flight,
    contentReplaceEnabled: settings_ACU.contentOptimizationSettings?.enabled === true,
    tokenSavingsEnabled: tokenSavings.enabled === true,
    autoChronicleCompression: tokenSavings.autoChronicle === true,
    tokenSavingsConcurrency: Number(tokenSavings.concurrency ?? 2),
    continuationEnabled: settings_ACU.continuationSettings?.enabled === true,
  };
}

export function togglePlotEnabled(enabled: boolean): void {
  setGlobalPlotEnabled_ACU(enabled);
  saveSettings_ACU();
}

export function selectPlotPreset(name: string): { ok: boolean; message: string } {
  if (!settings_ACU.plotSettings || typeof settings_ACU.plotSettings !== 'object') {
    settings_ACU.plotSettings = {};
  }
  settings_ACU.plotSettings.lastUsedPresetName = name.trim();
  const res = saveSettings_ACU();
  return res.saved
    ? { ok: true, message: name.trim() ? `已切换到剧情预设「${name.trim()}」。` : '已切回默认剧情预设。' }
    : { ok: false, message: res.error || '保存剧情预设失败。' };
}

export function toggleDecisionRecallEnabled(enabled: boolean): void {
  setDecisionRecallEnabled_ACU(enabled);
  saveSettings_ACU();
}

export function setDecisionRecallMode(mode: 'standalone' | 'plot_task'): void {
  const current = normalizeDecisionRecallSettings_ACU(settings_ACU.decisionRecallSettings);
  settings_ACU.decisionRecallSettings = { ...current, mode };
  saveSettings_ACU();
}

export function saveDecisionRecallConfig(patch: Partial<DecisionRecallEditable>): { ok: boolean; message: string } {
  const current = normalizeDecisionRecallSettings_ACU(settings_ACU.decisionRecallSettings);
  settings_ACU.decisionRecallSettings = { ...current, ...patch };
  const res = saveSettings_ACU();
  return res.saved
    ? { ok: true, message: '纪要召回配置已保存。' }
    : { ok: false, message: res.error || '保存纪要召回配置失败。' };
}

export function toggleVectorMode(enabled: boolean): void {
  setSummaryVectorIndexMode_ACU(enabled);
}

export function saveVectorConfig(patch: Partial<Omit<VectorEditable, 'enabled' | 'validationErrors'>>): { ok: boolean; message: string } {
  try {
    updateGlobalVectorMemoryConfigFields_ACU(patch as Record<string, unknown>);
    const res = saveSettings_ACU();
    return res.saved
      ? { ok: true, message: '交火向量配置已保存。' }
      : { ok: false, message: res.error || '保存交火配置失败。' };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export function toggleAgentEnabled(enabled: boolean): void {
  if (!settings_ACU.agentWorldbookControl || typeof settings_ACU.agentWorldbookControl !== 'object') {
    settings_ACU.agentWorldbookControl = {};
  }
  settings_ACU.agentWorldbookControl.enabled = enabled === true;
  saveSettings_ACU();
}

export function saveFavoriteWorldbooks(namesText: string): { ok: boolean; message: string } {
  const list = namesText.split(/[\n,，]+/).map((s) => s.trim()).filter(Boolean);
  const res = writeFavoriteWorldbookNames_ACU(list);
  return res.saved
    ? { ok: true, message: `已保存 ${res.names.length} 本常用世界书。` }
    : { ok: false, message: res.error || '保存常用世界书失败。' };
}

export async function setFlightMode(enabled: boolean): Promise<{ ok: boolean; message: string }> {
  try {
    const res = enabled ? await enableFlightMode_ACU() : await disableFlightMode_ACU();
    if (!res.ok) return { ok: false, message: res.error || '交火飞行模式切换失败。' };
    return { ok: true, message: enabled ? '已开启飞行模式。' : '已关闭飞行模式。' };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export function toggleContentReplace(enabled: boolean): void {
  if (!settings_ACU.contentOptimizationSettings || typeof settings_ACU.contentOptimizationSettings !== 'object') {
    settings_ACU.contentOptimizationSettings = {};
  }
  settings_ACU.contentOptimizationSettings.enabled = enabled === true;
  saveSettings_ACU();
}

export function saveTokenSavingsConfig(patch: { enabled?: boolean; autoChronicle?: boolean; concurrency?: number }): void {
  if (!settings_ACU.tokenSavingsSettings || typeof settings_ACU.tokenSavingsSettings !== 'object') {
    settings_ACU.tokenSavingsSettings = {};
  }
  if (patch.enabled !== undefined) settings_ACU.tokenSavingsSettings.enabled = patch.enabled;
  if (patch.autoChronicle !== undefined) settings_ACU.tokenSavingsSettings.autoChronicle = patch.autoChronicle;
  if (patch.concurrency !== undefined) settings_ACU.tokenSavingsSettings.concurrency = Math.max(1, Math.min(16, Math.floor(Number(patch.concurrency) || 1)));
  saveSettings_ACU();
}

export function toggleTokenSavings(enabled: boolean): void {
  saveTokenSavingsConfig({ enabled });
}

export function toggleContinuation(enabled: boolean): void {
  if (!settings_ACU.continuationSettings || typeof settings_ACU.continuationSettings !== 'object') {
    settings_ACU.continuationSettings = {};
  }
  settings_ACU.continuationSettings.enabled = enabled === true;
  saveSettings_ACU();
}
