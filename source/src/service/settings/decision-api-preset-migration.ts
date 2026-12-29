/**
 * service/settings/decision-api-preset-migration.ts — 旧决策连接自动迁移
 *
 * 在当前隔离档案读取原始设置后、默认值覆盖或清理旧字段前执行：
 * 1. 读取三处全部已填写槽位（含未选中槽位及关闭功能里的配置）；
 * 2. 仅当服务商、完整有效地址、模型、密钥全部一致才复用同一预设；
 * 3. 在副本中完成生成与一致性校验，确认整份写入非内存存储后才标记已迁移；
 * 4. 失败时保留原档案与旧字段，仅在内存登记兼容回退对象，不静默丢失配置。
 *
 * 安全约束：绝不向日志、摘要或警告输出密钥及其哈希。
 */
import {
  DECISION_API_URL_ACU,
  DEFAULT_DECISION_MODEL_ACU,
  DEFAULT_SILICONFLOW_DECISION_MODEL_ACU,
  SILICONFLOW_DECISION_API_URL_ACU,
} from '../../shared/decision-gate-defaults';
import {
  AIHUBMIX_DECISION_API_URL_ACU,
  DEFAULT_AIHUBMIX_DECISION_MODEL_ACU,
} from '../../shared/decision-recall-defaults';
import {
  DECISION_API_PRESETS_MIGRATION_VERSION_ACU,
  DECISION_PRESET_DEFAULT_MODELS_ACU,
  DECISION_PRESET_FEATURE_LABELS_ACU,
  DECISION_PRESET_PROVIDERS_ACU,
  DECISION_PRESET_PROVIDER_LABELS_ACU,
  generateDecisionPresetId_ACU,
  isDecisionPresetProvider_ACU,
  normalizeDecisionApiPresetList_ACU,
  validateDecisionConnection_ACU,
  type DecisionApiPreset_ACU,
  type DecisionMigrationSummary_ACU,
  type DecisionPresetFeatureKey_ACU,
  type DecisionPresetProvider_ACU,
  type LegacyDecisionEndpointFallback_ACU,
} from './decision-api-preset-service';

const AGENT_LEGACY_KEYS = [
  'provider',
  'customUrl',
  'customApiKey',
  'customModel',
  'openrouterApiKey',
  'openrouterModel',
  'siliconflowApiKey',
  'siliconflowModel',
  'aihubmixApiKey',
  'aihubmixModel',
] as const;

const RECALL_LEGACY_KEYS = AGENT_LEGACY_KEYS;

const GATE_LEGACY_KEYS = [
  'provider',
  'apiKey',
  'model',
  'siliconflowApiKey',
  'siliconflowModel',
] as const;

interface RawSlotCandidate_ACU {
  feature: DecisionPresetFeatureKey_ACU;
  provider: DecisionPresetProvider_ACU;
  selected: boolean;
  customUrl: string;
  apiKey: string;
  model: string;
  effectiveUrl: string;
  isIncomplete: boolean;
}

function readText_ACU(value: unknown): { ok: boolean; value: string } {
  if (value === undefined || value === null) return { ok: true, value: '' };
  if (typeof value !== 'string') return { ok: false, value: '' };
  return { ok: true, value: value.trim() };
}

function fixedUrlForProvider_ACU(provider: DecisionPresetProvider_ACU): string {
  if (provider === 'openrouter') return DECISION_API_URL_ACU;
  if (provider === 'siliconflow') return SILICONFLOW_DECISION_API_URL_ACU;
  if (provider === 'aihubmix') return AIHUBMIX_DECISION_API_URL_ACU;
  return '';
}

function buildUniqueName_ACU(existing: DecisionApiPreset_ACU[], baseName: string): string {
  const base = baseName.trim() || '决策预设';
  const taken = new Set(existing.map(item => item.name));
  if (!taken.has(base)) return base;
  let index = 2;
  while (taken.has(`${base} ${index}`)) index += 1;
  return `${base} ${index}`;
}

function samePresetConnection_ACU(a: DecisionApiPreset_ACU, candidate: RawSlotCandidate_ACU): boolean {
  if (a.provider !== candidate.provider) return false;
  const aUrl = a.provider === 'custom' ? (a.customUrl ?? '').trim() : fixedUrlForProvider_ACU(a.provider);
  return aUrl === candidate.effectiveUrl
    && a.model.trim() === candidate.model
    && a.apiKey.trim() === candidate.apiKey;
}

function readFourProviderSlots_ACU(
  rawObj: Record<string, any> | undefined,
  feature: DecisionPresetFeatureKey_ACU,
  anomalies: string[],
): { candidates: RawSlotCandidate_ACU[]; selectedProvider: DecisionPresetProvider_ACU } {
  const source = rawObj && typeof rawObj === 'object' && !Array.isArray(rawObj) ? rawObj : {};
  let selectedProvider: DecisionPresetProvider_ACU = 'custom';
  if (source.provider !== undefined && source.provider !== null && source.provider !== '') {
    if (isDecisionPresetProvider_ACU(source.provider)) {
      selectedProvider = source.provider;
    } else {
      anomalies.push(`${DECISION_PRESET_FEATURE_LABELS_ACU[feature]}存在无法识别的服务商字段，已保留原数据。`);
    }
  }

  const candidates: RawSlotCandidate_ACU[] = [];
  const checkField = (label: string, value: unknown): string | null => {
    const read = readText_ACU(value);
    if (!read.ok) {
      anomalies.push(`${DECISION_PRESET_FEATURE_LABELS_ACU[feature]}的 ${label} 字段格式异常，已保留原数据。`);
      return null;
    }
    return read.value;
  };

  for (const provider of DECISION_PRESET_PROVIDERS_ACU) {
    if (provider === 'custom') {
      const url = checkField('customUrl', source.customUrl);
      const apiKey = checkField('customApiKey', source.customApiKey);
      const model = checkField('customModel', source.customModel);
      if (url === null || apiKey === null || model === null) continue;
      if (!url && !apiKey && !model) continue;
      const checked = validateDecisionConnection_ACU({ provider: 'custom', customUrl: url, apiKey, model });
      candidates.push({
        feature,
        provider: 'custom',
        selected: selectedProvider === 'custom',
        customUrl: url,
        apiKey,
        model,
        effectiveUrl: url,
        isIncomplete: Boolean(checked.missing || checked.endpointError),
      });
      continue;
    }

    const keyField = `${provider}ApiKey`;
    const modelField = `${provider}Model`;
    const apiKey = checkField(keyField, source[keyField]);
    const rawModel = checkField(modelField, source[modelField]);
    if (apiKey === null || rawModel === null) continue;
    const defaultModel = DECISION_PRESET_DEFAULT_MODELS_ACU[provider];
    const hasCustomModel = rawModel !== '' && rawModel !== defaultModel;
    // 只有内置默认模型且无 Key 的空槽不创建预设。
    if (!apiKey && !hasCustomModel) continue;
    const effectiveModel = rawModel || defaultModel;
    const checked = validateDecisionConnection_ACU({ provider, apiKey, model: effectiveModel });
    candidates.push({
      feature,
      provider,
      selected: selectedProvider === provider,
      customUrl: '',
      apiKey,
      model: effectiveModel,
      effectiveUrl: fixedUrlForProvider_ACU(provider),
      isIncomplete: Boolean(checked.missing || checked.endpointError),
    });
  }

  return { candidates, selectedProvider };
}

function readGateSlots_ACU(
  rawObj: Record<string, any> | undefined,
  anomalies: string[],
): { candidates: RawSlotCandidate_ACU[]; selectedProvider: DecisionPresetProvider_ACU } {
  const source = rawObj && typeof rawObj === 'object' && !Array.isArray(rawObj) ? rawObj : {};
  let selectedProvider: DecisionPresetProvider_ACU = 'openrouter';
  if (source.provider !== undefined && source.provider !== null && source.provider !== '') {
    if (source.provider === 'siliconflow' || source.provider === 'openrouter') {
      selectedProvider = source.provider;
    } else {
      anomalies.push(`${DECISION_PRESET_FEATURE_LABELS_ACU.decisionGate}存在无法识别的服务商字段，已保留原数据。`);
    }
  }

  const candidates: RawSlotCandidate_ACU[] = [];
  const checkField = (label: string, value: unknown): string | null => {
    const read = readText_ACU(value);
    if (!read.ok) {
      anomalies.push(`${DECISION_PRESET_FEATURE_LABELS_ACU.decisionGate}的 ${label} 字段格式异常，已保留原数据。`);
      return null;
    }
    return read.value;
  };

  // OpenRouter 老字段没有前缀：apiKey / model
  const orKey = checkField('apiKey', source.apiKey);
  const orModel = checkField('model', source.model);
  if (orKey !== null && orModel !== null) {
    const hasCustomModel = orModel !== '' && orModel !== DEFAULT_DECISION_MODEL_ACU;
    if (orKey || hasCustomModel) {
      const effectiveModel = orModel || DEFAULT_DECISION_MODEL_ACU;
      const checked = validateDecisionConnection_ACU({ provider: 'openrouter', apiKey: orKey, model: effectiveModel });
      candidates.push({
        feature: 'decisionGate',
        provider: 'openrouter',
        selected: selectedProvider === 'openrouter',
        customUrl: '',
        apiKey: orKey,
        model: effectiveModel,
        effectiveUrl: DECISION_API_URL_ACU,
        isIncomplete: Boolean(checked.missing || checked.endpointError),
      });
    }
  }

  const sfKey = checkField('siliconflowApiKey', source.siliconflowApiKey);
  const sfModel = checkField('siliconflowModel', source.siliconflowModel);
  if (sfKey !== null && sfModel !== null) {
    const hasCustomModel = sfModel !== '' && sfModel !== DEFAULT_SILICONFLOW_DECISION_MODEL_ACU;
    if (sfKey || hasCustomModel) {
      const effectiveModel = sfModel || DEFAULT_SILICONFLOW_DECISION_MODEL_ACU;
      const checked = validateDecisionConnection_ACU({ provider: 'siliconflow', apiKey: sfKey, model: effectiveModel });
      candidates.push({
        feature: 'decisionGate',
        provider: 'siliconflow',
        selected: selectedProvider === 'siliconflow',
        customUrl: '',
        apiKey: sfKey,
        model: effectiveModel,
        effectiveUrl: SILICONFLOW_DECISION_API_URL_ACU,
        isIncomplete: Boolean(checked.missing || checked.endpointError),
      });
    }
  }

  return { candidates, selectedProvider };
}

export function stripLegacyDecisionConnectionFields_ACU(settingsObj: Record<string, any>): void {
  if (!settingsObj || typeof settingsObj !== 'object') return;
  if (settingsObj.agentChoiceSettings && typeof settingsObj.agentChoiceSettings === 'object') {
    for (const key of AGENT_LEGACY_KEYS) delete settingsObj.agentChoiceSettings[key];
  }
  if (settingsObj.decisionRecallSettings && typeof settingsObj.decisionRecallSettings === 'object') {
    for (const key of RECALL_LEGACY_KEYS) delete settingsObj.decisionRecallSettings[key];
  }
  const gate = settingsObj.contentOptimizationSettings?.decisionGate;
  if (gate && typeof gate === 'object') {
    for (const key of GATE_LEGACY_KEYS) delete gate[key];
  }
}

export function extractLegacyDecisionFallbacks_ACU(
  rawSettings: Record<string, any>,
): Partial<Record<DecisionPresetFeatureKey_ACU, LegacyDecisionEndpointFallback_ACU>> {
  const dummyAnomalies: string[] = [];
  const fallbacks: Partial<Record<DecisionPresetFeatureKey_ACU, LegacyDecisionEndpointFallback_ACU>> = {};

  const agentParsed = readFourProviderSlots_ACU(rawSettings?.agentChoiceSettings, 'agentChoice', dummyAnomalies);
  const recallParsed = readFourProviderSlots_ACU(rawSettings?.decisionRecallSettings, 'decisionRecall', dummyAnomalies);
  const gateParsed = readGateSlots_ACU(rawSettings?.contentOptimizationSettings?.decisionGate, dummyAnomalies);

  const assign = (feature: DecisionPresetFeatureKey_ACU, candidates: RawSlotCandidate_ACU[]) => {
    const selected = candidates.find(item => item.selected);
    if (!selected) return;
    const checked = validateDecisionConnection_ACU({
      provider: selected.provider,
      customUrl: selected.customUrl,
      apiKey: selected.apiKey,
      model: selected.model,
    });
    fallbacks[feature] = {
      feature,
      provider: checked.provider,
      label: checked.label,
      url: checked.url,
      apiKey: checked.apiKey,
      model: checked.model,
      missing: checked.missing,
      ...(checked.endpointError ? { endpointError: checked.endpointError } : {}),
    };
  };

  assign('agentChoice', agentParsed.candidates);
  assign('decisionRecall', recallParsed.candidates);
  assign('decisionGate', gateParsed.candidates);
  return fallbacks;
}

export interface DecisionPresetMigrationPlan_ACU {
  alreadyMigrated: boolean;
  verified: boolean;
  migratedSettings: Record<string, any>;
  summary: DecisionMigrationSummary_ACU;
  fallbacks: Partial<Record<DecisionPresetFeatureKey_ACU, LegacyDecisionEndpointFallback_ACU>>;
}

function resolveSignature_ACU(preset: DecisionApiPreset_ACU | null): string {
  if (!preset) return 'NONE';
  const checked = validateDecisionConnection_ACU(preset);
  return JSON.stringify([checked.provider, checked.url, checked.model, checked.apiKey, checked.missing, checked.endpointError ?? '']);
}

function candidateSignature_ACU(candidate: RawSlotCandidate_ACU | undefined): string {
  if (!candidate) return 'NONE';
  const checked = validateDecisionConnection_ACU({
    provider: candidate.provider,
    customUrl: candidate.customUrl,
    apiKey: candidate.apiKey,
    model: candidate.model,
  });
  return JSON.stringify([checked.provider, checked.url, checked.model, checked.apiKey, checked.missing, checked.endpointError ?? '']);
}

/**
 * 纯函数：在副本上生成迁移结果并核对新旧解析一致；绝不发起网络请求或修改入参对象。
 */
export function buildDecisionApiPresetMigrationPlan_ACU(
  rawSettings: Record<string, any>,
  profileCode: string,
): DecisionPresetMigrationPlan_ACU {
  const copy = JSON.parse(JSON.stringify(rawSettings || {})) as Record<string, any>;
  const emptySummary: DecisionMigrationSummary_ACU = {
    profileCode,
    createdCount: 0,
    sharedGroups: [],
    incompleteNames: [],
    anomalies: [],
  };

  if (copy.decisionApiPresetsMigrationVersion === DECISION_API_PRESETS_MIGRATION_VERSION_ACU) {
    return {
      alreadyMigrated: true,
      verified: true,
      migratedSettings: copy,
      summary: emptySummary,
      fallbacks: {},
    };
  }

  const anomalies: string[] = [];
  const existingPresets = normalizeDecisionApiPresetList_ACU(copy.decisionApiPresets);
  const presets: DecisionApiPreset_ACU[] = [...existingPresets];
  const initialCount = presets.length;

  const agentParsed = readFourProviderSlots_ACU(copy.agentChoiceSettings, 'agentChoice', anomalies);
  const recallParsed = readFourProviderSlots_ACU(copy.decisionRecallSettings, 'decisionRecall', anomalies);
  const gateParsed = readGateSlots_ACU(copy.contentOptimizationSettings?.decisionGate, anomalies);

  const allCandidates = [
    ...agentParsed.candidates,
    ...recallParsed.candidates,
    ...gateParsed.candidates,
  ];

  const incompleteNames: string[] = [];
  const selectedPresetByFeature = new Map<DecisionPresetFeatureKey_ACU, DecisionApiPreset_ACU>();

  for (const candidate of allCandidates) {
    let matched = presets.find(item => samePresetConnection_ACU(item, candidate));
    if (!matched) {
      const providerLabel = DECISION_PRESET_PROVIDER_LABELS_ACU[candidate.provider];
      const baseName = `${providerLabel} · ${candidate.model || '待补全'}`;
      matched = {
        id: generateDecisionPresetId_ACU(),
        name: buildUniqueName_ACU(presets, baseName),
        provider: candidate.provider,
        ...(candidate.provider === 'custom' ? { customUrl: candidate.customUrl } : {}),
        apiKey: candidate.apiKey,
        model: candidate.model,
      };
      presets.push(matched);
      if (candidate.isIncomplete) incompleteNames.push(matched.name);
    }
    if (candidate.selected) {
      selectedPresetByFeature.set(candidate.feature, matched);
    }
  }

  // 已有新绑定优先（包括用户主动解除绑定写的空串 ''）。
  const applyBinding = (
    feature: DecisionPresetFeatureKey_ACU,
    ensureTarget: () => Record<string, any>,
    rawTarget: Record<string, any> | undefined,
  ): { hadExistingBinding: boolean; boundPreset: DecisionApiPreset_ACU | null } => {
    if (rawTarget && typeof rawTarget.decisionPresetId === 'string') {
      const existingId = rawTarget.decisionPresetId.trim();
      const target = ensureTarget();
      target.decisionPresetId = existingId;
      return {
        hadExistingBinding: true,
        boundPreset: presets.find(item => item.id === existingId) ?? null,
      };
    }
    const chosen = selectedPresetByFeature.get(feature) ?? null;
    if (chosen || rawTarget) {
      const target = ensureTarget();
      target.decisionPresetId = chosen ? chosen.id : '';
    }
    return { hadExistingBinding: false, boundPreset: chosen };
  };

  const agentResult = applyBinding(
    'agentChoice',
    () => (copy.agentChoiceSettings ||= {}),
    copy.agentChoiceSettings,
  );
  const recallResult = applyBinding(
    'decisionRecall',
    () => (copy.decisionRecallSettings ||= {}),
    copy.decisionRecallSettings,
  );
  const gateResult = applyBinding(
    'decisionGate',
    () => {
      copy.contentOptimizationSettings ||= {};
      return (copy.contentOptimizationSettings.decisionGate ||= {});
    },
    copy.contentOptimizationSettings?.decisionGate,
  );

  // 核对新旧解析结果完全一致（仅对未有显式新绑定的功能比较）。
  let verified = anomalies.length === 0;
  const verifyFeature = (
    result: { hadExistingBinding: boolean; boundPreset: DecisionApiPreset_ACU | null },
    candidates: RawSlotCandidate_ACU[],
  ) => {
    if (result.hadExistingBinding) return;
    const selectedCandidate = candidates.find(item => item.selected);
    if (resolveSignature_ACU(result.boundPreset) !== candidateSignature_ACU(selectedCandidate)) {
      verified = false;
    }
  };
  verifyFeature(agentResult, agentParsed.candidates);
  verifyFeature(recallResult, recallParsed.candidates);
  verifyFeature(gateResult, gateParsed.candidates);

  // 生成共享摘要（不含密钥与密钥摘要）。
  const featuresByPresetId = new Map<string, string[]>();
  const recordBinding = (feature: DecisionPresetFeatureKey_ACU, preset: DecisionApiPreset_ACU | null) => {
    if (!preset) return;
    const list = featuresByPresetId.get(preset.id) ?? [];
    list.push(DECISION_PRESET_FEATURE_LABELS_ACU[feature]);
    featuresByPresetId.set(preset.id, list);
  };
  recordBinding('agentChoice', agentResult.boundPreset);
  recordBinding('decisionRecall', recallResult.boundPreset);
  recordBinding('decisionGate', gateResult.boundPreset);

  const sharedGroups: Array<{ presetName: string; features: string[] }> = [];
  for (const [presetId, features] of featuresByPresetId.entries()) {
    if (features.length < 2) continue;
    const preset = presets.find(item => item.id === presetId);
    if (preset) sharedGroups.push({ presetName: preset.name, features });
  }

  copy.decisionApiPresets = presets;

  const fallbacks = extractLegacyDecisionFallbacks_ACU(rawSettings);
  if (verified) {
    copy.decisionApiPresetsMigrationVersion = DECISION_API_PRESETS_MIGRATION_VERSION_ACU;
    stripLegacyDecisionConnectionFields_ACU(copy);
  }

  return {
    alreadyMigrated: false,
    verified,
    migratedSettings: copy,
    summary: {
      profileCode,
      createdCount: Math.max(0, presets.length - initialCount),
      sharedGroups,
      incompleteNames,
      anomalies,
    },
    fallbacks,
  };
}
