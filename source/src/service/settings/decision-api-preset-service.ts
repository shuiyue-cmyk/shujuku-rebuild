/**
 * service/settings/decision-api-preset-service.ts — 决策模型 API 预设单一权威
 *
 * 与普通 apiPresets 完全隔离：独立存储于 settings_ACU.decisionApiPresets（按隔离档案），
 * 不参与聊天绑定、全局默认星标、普通预设解析或普通连接测试。
 * 写操作流程：校验 → 快照 → 改内存 → saveSettings_ACU → 失败回滚。
 */
import { settings_ACU } from '../runtime/state-manager';
import { saveSettings_ACU, type SaveSettingsResult_ACU } from './settings-service';
import { assertSafeHttpEndpoint_ACU } from '../../shared/utils';
import { maskSensitiveText_ACU } from '../../shared/log-buffer';
import {
  DECISION_API_URL_ACU,
  DEFAULT_DECISION_MODEL_ACU,
  DEFAULT_SILICONFLOW_DECISION_MODEL_ACU,
  SILICONFLOW_DECISION_API_URL_ACU,
} from '../../shared/decision-gate-defaults';
import {
  AIHUBMIX_DECISION_API_URL_ACU,
  DECISION_RECALL_PROVIDER_LABELS_ACU,
  DEFAULT_AIHUBMIX_DECISION_MODEL_ACU,
  type DecisionRecallProvider_ACU,
} from '../../shared/decision-recall-defaults';
import { normalizeIsolationCode_ACU } from '../../shared/data-constants';

export const DECISION_API_PRESETS_MIGRATION_VERSION_ACU = 1;

export type DecisionPresetProvider_ACU = DecisionRecallProvider_ACU;

export const DECISION_PRESET_PROVIDERS_ACU: readonly DecisionPresetProvider_ACU[] = [
  'custom',
  'siliconflow',
  'openrouter',
  'aihubmix',
];

export const DECISION_PRESET_PROVIDER_LABELS_ACU = DECISION_RECALL_PROVIDER_LABELS_ACU;

export const DECISION_PRESET_DEFAULT_MODELS_ACU: Record<DecisionPresetProvider_ACU, string> = {
  custom: '',
  openrouter: DEFAULT_DECISION_MODEL_ACU,
  siliconflow: DEFAULT_SILICONFLOW_DECISION_MODEL_ACU,
  aihubmix: DEFAULT_AIHUBMIX_DECISION_MODEL_ACU,
};

export const DECISION_PRESET_FIXED_URLS_ACU: Partial<Record<DecisionPresetProvider_ACU, string>> = {
  openrouter: DECISION_API_URL_ACU,
  siliconflow: SILICONFLOW_DECISION_API_URL_ACU,
  aihubmix: AIHUBMIX_DECISION_API_URL_ACU,
};

export type DecisionPresetFeatureKey_ACU = 'agentChoice' | 'decisionRecall' | 'decisionGate';

export const DECISION_PRESET_FEATURE_LABELS_ACU: Record<DecisionPresetFeatureKey_ACU, string> = {
  agentChoice: '世界书 Agent',
  decisionRecall: '纪要召回',
  decisionGate: '正文替换 · 替换前判定',
};

export interface DecisionApiPreset_ACU {
  id: string;
  name: string;
  provider: DecisionPresetProvider_ACU;
  customUrl?: string;
  apiKey: string;
  model: string;
}

export interface DecisionApiPresetInput_ACU {
  id?: string;
  name: string;
  provider: DecisionPresetProvider_ACU;
  customUrl?: string;
  apiKey: string;
  model: string;
}

export interface DecisionPresetUsage_ACU {
  feature: DecisionPresetFeatureKey_ACU;
  label: string;
  enabled: boolean;
}

export type DecisionPresetResolutionStatus_ACU =
  | 'ok'
  | 'unselected'
  | 'missing'
  | 'invalid'
  | 'incomplete';

export interface ResolvedDecisionPreset_ACU {
  status: DecisionPresetResolutionStatus_ACU;
  presetId: string;
  presetName: string;
  provider: DecisionPresetProvider_ACU;
  label: string;
  url: string;
  apiKey: string;
  model: string;
  version: number;
  missing: string;
  endpointError?: string;
  message: string;
  isLegacyFallback?: boolean;
}

export interface DecisionApiPresetWriteResult_ACU {
  ok: boolean;
  code: 'ok' | 'invalid_input' | 'not_found' | 'save_failed' | 'settings_loading';
  changed: boolean;
  preset?: DecisionApiPreset_ACU;
  saveResult?: SaveSettingsResult_ACU;
  message?: string;
}

export interface DecisionEndpointValidation_ACU {
  provider: DecisionPresetProvider_ACU;
  label: string;
  url: string;
  apiKey: string;
  model: string;
  missing: string;
  endpointError?: string;
}

export interface DecisionConnectionTestResult_ACU {
  ok: boolean;
  elapsedMs: number;
  choice?: string;
  model?: string;
  error?: string;
  protocolIncompatible?: boolean;
}

export interface DecisionMigrationWarningState_ACU {
  profileCode: string;
  reason: string;
  at: number;
}

export interface DecisionMigrationSummary_ACU {
  profileCode: string;
  createdCount: number;
  sharedGroups: Array<{ presetName: string; features: string[] }>;
  incompleteNames: string[];
  anomalies: string[];
}

export interface LegacyDecisionEndpointFallback_ACU {
  feature: DecisionPresetFeatureKey_ACU;
  provider: DecisionPresetProvider_ACU;
  label: string;
  url: string;
  apiKey: string;
  model: string;
  missing: string;
  endpointError?: string;
}

// ═══ 运行态修订号、在途取消与迁移回退态 ═══

let presetGlobalRevision_ACU = 1;
const presetRevisionById_ACU = new Map<string, number>();
const featureRevisionByKey_ACU = new Map<DecisionPresetFeatureKey_ACU, number>();

interface ActiveDecisionScopeEntry_ACU {
  id: number;
  profileCode: string;
  feature: DecisionPresetFeatureKey_ACU;
  presetId: string;
  presetRevision: number;
  featureRevision: number;
  controller: AbortController;
}

let scopeSeq_ACU = 0;
const activeDecisionScopes_ACU = new Set<ActiveDecisionScopeEntry_ACU>();

// 仅在旧档案迁移写入失败/未落盘期间保存在内存里；已迁移档案（migrationVersion === 1）严禁读取。
const legacyFallbacksByProfile_ACU = new Map<string, Partial<Record<DecisionPresetFeatureKey_ACU, LegacyDecisionEndpointFallback_ACU>>>();
let migrationWarning_ACU: DecisionMigrationWarningState_ACU | null = null;
let lastMigrationSummary_ACU: DecisionMigrationSummary_ACU | null = null;

function getActiveProfileCode_ACU(): string {
  return normalizeIsolationCode_ACU(settings_ACU?.dataIsolationCode || '');
}

export function setDecisionMigrationFallbackForProfile_ACU(
  profileCode: string,
  fallbacks: Partial<Record<DecisionPresetFeatureKey_ACU, LegacyDecisionEndpointFallback_ACU>> | null,
  warning?: string,
): void {
  const code = normalizeIsolationCode_ACU(profileCode);
  if (!fallbacks) {
    legacyFallbacksByProfile_ACU.delete(code);
    if (migrationWarning_ACU?.profileCode === code) migrationWarning_ACU = null;
    return;
  }
  legacyFallbacksByProfile_ACU.set(code, fallbacks);
  if (warning) {
    migrationWarning_ACU = { profileCode: code, reason: warning, at: Date.now() };
  }
}

export function getDecisionMigrationWarning_ACU(): DecisionMigrationWarningState_ACU | null {
  if (!migrationWarning_ACU) return null;
  return migrationWarning_ACU.profileCode === getActiveProfileCode_ACU() ? migrationWarning_ACU : null;
}

export function setLastDecisionMigrationSummary_ACU(summary: DecisionMigrationSummary_ACU | null): void {
  lastMigrationSummary_ACU = summary;
}

export function getLastDecisionMigrationSummary_ACU(): DecisionMigrationSummary_ACU | null {
  if (!lastMigrationSummary_ACU) return null;
  return lastMigrationSummary_ACU.profileCode === getActiveProfileCode_ACU() ? lastMigrationSummary_ACU : null;
}

export function isDecisionPresetsMigrated_ACU(): boolean {
  return settings_ACU?.decisionApiPresetsMigrationVersion === DECISION_API_PRESETS_MIGRATION_VERSION_ACU;
}

export function getDecisionPresetRevision_ACU(presetId?: string): number {
  if (!presetId) return presetGlobalRevision_ACU;
  return presetRevisionById_ACU.get(presetId) ?? 0;
}

function abortScopesMatching_ACU(predicate: (entry: ActiveDecisionScopeEntry_ACU) => boolean): void {
  for (const entry of [...activeDecisionScopes_ACU]) {
    if (!predicate(entry)) continue;
    try {
      entry.controller.abort();
    } catch {
      /* ignore */
    }
    activeDecisionScopes_ACU.delete(entry);
  }
}

export function invalidateDecisionPresetRequests_ACU(presetId: string): void {
  const id = String(presetId || '').trim();
  if (!id) return;
  const next = presetGlobalRevision_ACU + 1;
  presetGlobalRevision_ACU = next;
  presetRevisionById_ACU.set(id, next);
  abortScopesMatching_ACU(entry => entry.presetId === id);
}

export function invalidateDecisionFeatureRequests_ACU(feature: DecisionPresetFeatureKey_ACU): void {
  const next = (featureRevisionByKey_ACU.get(feature) ?? 0) + 1;
  featureRevisionByKey_ACU.set(feature, next);
  abortScopesMatching_ACU(entry => entry.feature === feature);
}

export function invalidateAllDecisionRequestsForProfileChange_ACU(nextProfileCode?: string): void {
  const code = nextProfileCode === undefined ? getActiveProfileCode_ACU() : normalizeIsolationCode_ACU(nextProfileCode);
  presetGlobalRevision_ACU += 1;
  abortScopesMatching_ACU(entry => entry.profileCode !== code);
}

export interface DecisionRequestScope_ACU {
  signal: AbortSignal;
  profileCode: string;
  presetId: string;
  presetRevision: number;
  featureRevision: number;
  isCurrent: () => boolean;
  release: () => void;
}

export function acquireDecisionRequestScope_ACU(
  feature: DecisionPresetFeatureKey_ACU,
  presetId: string,
  externalSignal?: AbortSignal | null,
): DecisionRequestScope_ACU {
  const controller = new AbortController();
  const profileCode = getActiveProfileCode_ACU();
  const presetRevision = getDecisionPresetRevision_ACU(presetId);
  const featureRevision = featureRevisionByKey_ACU.get(feature) ?? 0;
  const entry: ActiveDecisionScopeEntry_ACU = {
    id: ++scopeSeq_ACU,
    profileCode,
    feature,
    presetId,
    presetRevision,
    featureRevision,
    controller,
  };
  activeDecisionScopes_ACU.add(entry);

  const onExternalAbort = () => {
    try { controller.abort(); } catch { /* ignore */ }
  };
  if (externalSignal?.aborted) onExternalAbort();
  else externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  const isInvalidated = () => (
    getActiveProfileCode_ACU() !== profileCode
    || getDecisionPresetRevision_ACU(presetId) !== presetRevision
    || (featureRevisionByKey_ACU.get(feature) ?? 0) !== featureRevision
  );

  const isCurrent = () => !isInvalidated();

  const release = () => {
    activeDecisionScopes_ACU.delete(entry);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  };

  return {
    signal: controller.signal,
    profileCode,
    presetId,
    presetRevision,
    featureRevision,
    isCurrent,
    release,
  };
}

// ═══ 纯校验与请求头工具 ═══

export function isDecisionPresetProvider_ACU(value: unknown): value is DecisionPresetProvider_ACU {
  return typeof value === 'string' && (DECISION_PRESET_PROVIDERS_ACU as readonly string[]).includes(value);
}

export function sanitizeDecisionError_ACU(error: unknown, apiKey = ''): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const cleanKey = String(apiKey || '').replace(/[\r\n\0]+/g, '').trim();
  const stripped = cleanKey ? raw.split(cleanKey).join('***') : raw;
  return maskSensitiveText_ACU(stripped).slice(0, 400);
}

export function buildDecisionAuthHeaders_ACU(apiKey: string): Record<string, string> {
  const cleaned = String(apiKey || '').replace(/[\r\n\0]+/g, '').trim();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cleaned) headers.Authorization = `Bearer ${cleaned}`;
  return headers;
}

export function validateCustomDecisionEndpointUrl_ACU(rawUrl: string): { url: string; error?: string } {
  const url = String(rawUrl || '').trim();
  if (!url) return { url: '' };
  try {
    if (!/^https?:\/\//i.test(url)) {
      throw new Error('请输入完整的 HTTP 或 HTTPS 接口地址。');
    }
    assertSafeHttpEndpoint_ACU(url);
    const parsed = new URL(url);
    if (parsed.username || parsed.password) {
      throw new Error('请把密钥填写在 Key 栏，不要写在地址中。');
    }
    return { url };
  } catch (error) {
    return {
      url,
      error: error instanceof Error ? error.message : '接口地址无法使用。',
    };
  }
}

export function validateDecisionConnection_ACU(input: {
  provider: DecisionPresetProvider_ACU;
  customUrl?: string;
  apiKey?: string;
  model?: string;
}): DecisionEndpointValidation_ACU {
  const provider: DecisionPresetProvider_ACU = isDecisionPresetProvider_ACU(input.provider) ? input.provider : 'custom';
  const label = DECISION_PRESET_PROVIDER_LABELS_ACU[provider];
  const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
  const model = typeof input.model === 'string' ? input.model.trim() : '';

  if (provider === 'custom') {
    const checked = validateCustomDecisionEndpointUrl_ACU(input.customUrl || '');
    const missing = !checked.url || checked.error ? '接口地址' : (!model ? '模型名' : '');
    return {
      provider,
      label,
      url: checked.url,
      apiKey,
      model,
      missing,
      ...(checked.error ? { endpointError: checked.error } : {}),
    };
  }

  const url = DECISION_PRESET_FIXED_URLS_ACU[provider] || '';
  const missing = !model ? '模型名' : (!apiKey ? 'Key' : '');
  return {
    provider,
    label,
    url,
    apiKey,
    model,
    missing,
  };
}

export function generateDecisionPresetId_ACU(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `dp_${crypto.randomUUID()}`;
    }
  } catch {
    /* ignore */
  }
  return `dp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function normalizeDecisionApiPreset_ACU(raw: unknown): DecisionApiPreset_ACU | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  const id = typeof source.id === 'string' ? source.id.trim() : '';
  const name = typeof source.name === 'string' ? source.name.trim() : '';
  if (!id || !name) return null;
  if (!isDecisionPresetProvider_ACU(source.provider)) return null;
  const provider = source.provider;
  const customUrl = provider === 'custom' && typeof source.customUrl === 'string' ? source.customUrl.trim() : '';
  const apiKey = typeof source.apiKey === 'string' ? source.apiKey.trim() : '';
  const model = typeof source.model === 'string' ? source.model.trim() : '';
  return {
    id,
    name,
    provider,
    ...(provider === 'custom' ? { customUrl } : {}),
    apiKey,
    model,
  };
}

export function normalizeDecisionApiPresetList_ACU(value: unknown): DecisionApiPreset_ACU[] {
  if (!Array.isArray(value)) return [];
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const result: DecisionApiPreset_ACU[] = [];
  for (const item of value) {
    const normalized = normalizeDecisionApiPreset_ACU(item);
    if (!normalized) continue;
    if (seenIds.has(normalized.id) || seenNames.has(normalized.name)) continue;
    seenIds.add(normalized.id);
    seenNames.add(normalized.name);
    result.push(normalized);
  }
  return result;
}

export function ensureDecisionApiPresetsShape_ACU(): void {
  if (!settings_ACU || typeof settings_ACU !== 'object') return;
  if (!Array.isArray(settings_ACU.decisionApiPresets)) {
    settings_ACU.decisionApiPresets = [];
  } else {
    settings_ACU.decisionApiPresets = normalizeDecisionApiPresetList_ACU(settings_ACU.decisionApiPresets);
  }
  if (typeof settings_ACU.decisionApiPresetsMigrationVersion !== 'number') {
    settings_ACU.decisionApiPresetsMigrationVersion = 0;
  }
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value ?? null));
}

function hasSameConnectionFields_ACU(a: DecisionApiPreset_ACU, b: DecisionApiPreset_ACU): boolean {
  return (
    a.provider === b.provider
    && (a.customUrl ?? '') === (b.customUrl ?? '')
    && a.apiKey === b.apiKey
    && a.model === b.model
  );
}

// ═══ 读取与解析 ═══

export function listDecisionApiPresets_ACU(): DecisionApiPreset_ACU[] {
  ensureDecisionApiPresetsShape_ACU();
  return clone(settings_ACU.decisionApiPresets);
}

export function getDecisionApiPresetById_ACU(id: unknown): DecisionApiPreset_ACU | null {
  const target = typeof id === 'string' ? id.trim() : '';
  if (!target) return null;
  ensureDecisionApiPresetsShape_ACU();
  const found = (settings_ACU.decisionApiPresets as DecisionApiPreset_ACU[]).find(item => item.id === target);
  return found ? clone(found) : null;
}

export function readFeatureDecisionPresetId_ACU(feature: DecisionPresetFeatureKey_ACU): string {
  const s = settings_ACU || {};
  let raw: unknown;
  if (feature === 'agentChoice') raw = s.agentChoiceSettings?.decisionPresetId;
  else if (feature === 'decisionRecall') raw = s.decisionRecallSettings?.decisionPresetId;
  else raw = s.contentOptimizationSettings?.decisionGate?.decisionPresetId;
  return typeof raw === 'string' ? raw.trim() : '';
}

function writeFeatureDecisionPresetId_ACU(feature: DecisionPresetFeatureKey_ACU, presetId: string): void {
  if (!settings_ACU || typeof settings_ACU !== 'object') return;
  if (feature === 'agentChoice') {
    if (!settings_ACU.agentChoiceSettings || typeof settings_ACU.agentChoiceSettings !== 'object') {
      settings_ACU.agentChoiceSettings = {};
    }
    settings_ACU.agentChoiceSettings.decisionPresetId = presetId;
    return;
  }
  if (feature === 'decisionRecall') {
    if (!settings_ACU.decisionRecallSettings || typeof settings_ACU.decisionRecallSettings !== 'object') {
      settings_ACU.decisionRecallSettings = {};
    }
    settings_ACU.decisionRecallSettings.decisionPresetId = presetId;
    return;
  }
  if (!settings_ACU.contentOptimizationSettings || typeof settings_ACU.contentOptimizationSettings !== 'object') {
    settings_ACU.contentOptimizationSettings = {};
  }
  if (!settings_ACU.contentOptimizationSettings.decisionGate || typeof settings_ACU.contentOptimizationSettings.decisionGate !== 'object') {
    settings_ACU.contentOptimizationSettings.decisionGate = {};
  }
  settings_ACU.contentOptimizationSettings.decisionGate.decisionPresetId = presetId;
}

/** 列出正在引用指定决策预设的功能（含暂时关闭但仍保留绑定的功能）。 */
export function getDecisionApiPresetUsage_ACU(presetId: string): DecisionPresetUsage_ACU[] {
  const target = String(presetId || '').trim();
  if (!target) return [];
  const usages: DecisionPresetUsage_ACU[] = [];
  if (readFeatureDecisionPresetId_ACU('agentChoice') === target) {
    usages.push({
      feature: 'agentChoice',
      label: DECISION_PRESET_FEATURE_LABELS_ACU.agentChoice,
      enabled: true,
    });
  }
  if (readFeatureDecisionPresetId_ACU('decisionRecall') === target) {
    usages.push({
      feature: 'decisionRecall',
      label: DECISION_PRESET_FEATURE_LABELS_ACU.decisionRecall,
      enabled: settings_ACU?.decisionRecallSettings?.enabled === true,
    });
  }
  if (readFeatureDecisionPresetId_ACU('decisionGate') === target) {
    usages.push({
      feature: 'decisionGate',
      label: DECISION_PRESET_FEATURE_LABELS_ACU.decisionGate,
      enabled: settings_ACU?.contentOptimizationSettings?.decisionGate?.enabled === true,
    });
  }
  return usages;
}

export function resolveDecisionPresetById_ACU(presetId: unknown): ResolvedDecisionPreset_ACU {
  const id = typeof presetId === 'string' ? presetId.trim() : '';
  if (!id) {
    return {
      status: 'unselected',
      presetId: '',
      presetName: '',
      provider: 'custom',
      label: '',
      url: '',
      apiKey: '',
      model: '',
      version: 0,
      missing: '决策模型预设',
      message: '未选择决策模型预设。',
    };
  }
  const preset = getDecisionApiPresetById_ACU(id);
  if (!preset) {
    return {
      status: 'missing',
      presetId: id,
      presetName: '',
      provider: 'custom',
      label: '',
      url: '',
      apiKey: '',
      model: '',
      version: 0,
      missing: '决策模型预设',
      message: '所选决策模型预设不存在或已删除，请重新选择。',
    };
  }
  const checked = validateDecisionConnection_ACU(preset);
  if (checked.endpointError) {
    return {
      status: 'invalid',
      presetId: preset.id,
      presetName: preset.name,
      provider: checked.provider,
      label: checked.label,
      url: checked.url,
      apiKey: checked.apiKey,
      model: checked.model,
      version: getDecisionPresetRevision_ACU(preset.id),
      missing: checked.missing,
      endpointError: checked.endpointError,
      message: `预设「${preset.name}」的接口地址无效：${checked.endpointError}`,
    };
  }
  if (checked.missing) {
    return {
      status: 'incomplete',
      presetId: preset.id,
      presetName: preset.name,
      provider: checked.provider,
      label: checked.label,
      url: checked.url,
      apiKey: checked.apiKey,
      model: checked.model,
      version: getDecisionPresetRevision_ACU(preset.id),
      missing: checked.missing,
      message: `预设「${preset.name}」缺少${checked.missing}，请在 API 页补全。`,
    };
  }
  return {
    status: 'ok',
    presetId: preset.id,
    presetName: preset.name,
    provider: checked.provider,
    label: checked.label,
    url: checked.url,
    apiKey: checked.apiKey,
    model: checked.model,
    version: getDecisionPresetRevision_ACU(preset.id),
    missing: '',
    message: '',
  };
}

/**
 * 解析某个功能当前绑定的决策模型连接。
 * 严格隔离：禁止调用普通预设解析器兜底。
 * 仅在当前档案尚未完成迁移且写入失败期间，允许读取内存中的旧槽位兼容对象。
 */
export function resolveDecisionPresetForFeature_ACU(
  feature: DecisionPresetFeatureKey_ACU,
  overridePresetId?: unknown,
): ResolvedDecisionPreset_ACU {
  const effectiveId = overridePresetId !== undefined ? overridePresetId : readFeatureDecisionPresetId_ACU(feature);
  const id = typeof effectiveId === 'string' ? effectiveId.trim() : '';
  if (id) {
    return resolveDecisionPresetById_ACU(id);
  }
  // 已迁移档案严禁回读任何旧槽位连接。
  if (!isDecisionPresetsMigrated_ACU()) {
    const profileFallbacks = legacyFallbacksByProfile_ACU.get(getActiveProfileCode_ACU());
    const fallback = profileFallbacks?.[feature];
    if (fallback) {
      if (fallback.endpointError) {
        return {
          status: 'invalid',
          presetId: '',
          presetName: `${fallback.label}（旧配置兼容）`,
          provider: fallback.provider,
          label: fallback.label,
          url: fallback.url,
          apiKey: fallback.apiKey,
          model: fallback.model,
          version: 0,
          missing: fallback.missing,
          endpointError: fallback.endpointError,
          message: `旧配置接口地址无效：${fallback.endpointError}`,
          isLegacyFallback: true,
        };
      }
      if (fallback.missing) {
        return {
          status: 'incomplete',
          presetId: '',
          presetName: `${fallback.label}（旧配置兼容）`,
          provider: fallback.provider,
          label: fallback.label,
          url: fallback.url,
          apiKey: fallback.apiKey,
          model: fallback.model,
          version: 0,
          missing: fallback.missing,
          message: `旧配置缺少${fallback.missing}。`,
          isLegacyFallback: true,
        };
      }
      return {
        status: 'ok',
        presetId: '',
        presetName: `${fallback.label}（旧配置兼容）`,
        provider: fallback.provider,
        label: fallback.label,
        url: fallback.url,
        apiKey: fallback.apiKey,
        model: fallback.model,
        version: 0,
        missing: '',
        message: '',
        isLegacyFallback: true,
      };
    }
  }
  return resolveDecisionPresetById_ACU('');
}

export function formatDecisionPresetSummary_ACU(preset: DecisionApiPreset_ACU): string {
  const providerLabel = DECISION_PRESET_PROVIDER_LABELS_ACU[preset.provider] || preset.provider;
  const checked = validateDecisionConnection_ACU(preset);
  if (checked.endpointError) return `${providerLabel} · 地址无效`;
  if (checked.missing) return `${providerLabel} · ${preset.model || '待补全'}（缺${checked.missing}）`;
  return `${providerLabel} · ${preset.model}`;
}

// ═══ 写操作（事务式，完全不触碰普通 apiPresets 与聊天绑定） ═══

function snapshotDecisionFields_ACU() {
  ensureDecisionApiPresetsShape_ACU();
  return {
    decisionApiPresets: clone(settings_ACU.decisionApiPresets),
    agentPresetId: readFeatureDecisionPresetId_ACU('agentChoice'),
    recallPresetId: readFeatureDecisionPresetId_ACU('decisionRecall'),
    gatePresetId: readFeatureDecisionPresetId_ACU('decisionGate'),
  };
}

function restoreDecisionFields_ACU(snapshot: ReturnType<typeof snapshotDecisionFields_ACU>): void {
  settings_ACU.decisionApiPresets = clone(snapshot.decisionApiPresets);
  if (settings_ACU.agentChoiceSettings && typeof settings_ACU.agentChoiceSettings === 'object') {
    settings_ACU.agentChoiceSettings.decisionPresetId = snapshot.agentPresetId;
  }
  if (settings_ACU.decisionRecallSettings && typeof settings_ACU.decisionRecallSettings === 'object') {
    settings_ACU.decisionRecallSettings.decisionPresetId = snapshot.recallPresetId;
  }
  if (settings_ACU.contentOptimizationSettings?.decisionGate && typeof settings_ACU.contentOptimizationSettings.decisionGate === 'object') {
    settings_ACU.contentOptimizationSettings.decisionGate.decisionPresetId = snapshot.gatePresetId;
  }
}

export function saveDecisionApiPreset_ACU(input: DecisionApiPresetInput_ACU): DecisionApiPresetWriteResult_ACU {
  ensureDecisionApiPresetsShape_ACU();
  const name = String(input?.name ?? '').trim();
  if (!name) {
    return { ok: false, code: 'invalid_input', changed: false, message: '预设名称不能为空。' };
  }
  if (!isDecisionPresetProvider_ACU(input?.provider)) {
    return { ok: false, code: 'invalid_input', changed: false, message: '请选择有效的决策服务商。' };
  }
  const provider = input.provider;
  const customUrl = provider === 'custom' ? String(input.customUrl ?? '').trim() : '';
  const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
  const model = String(input.model ?? '').trim();

  if (provider === 'custom' && customUrl) {
    const checkedUrl = validateCustomDecisionEndpointUrl_ACU(customUrl);
    if (checkedUrl.error) {
      return { ok: false, code: 'invalid_input', changed: false, message: checkedUrl.error };
    }
  }

  const list = settings_ACU.decisionApiPresets as DecisionApiPreset_ACU[];
  const requestedId = typeof input.id === 'string' ? input.id.trim() : '';
  const existingIndex = requestedId ? list.findIndex(item => item.id === requestedId) : -1;
  if (requestedId && existingIndex < 0) {
    return { ok: false, code: 'not_found', changed: false, message: '要编辑的决策预设不存在或已被删除。' };
  }
  const duplicateNameIndex = list.findIndex(item => item.name === name);
  if (duplicateNameIndex >= 0 && duplicateNameIndex !== existingIndex) {
    return {
      ok: false,
      code: 'invalid_input',
      changed: false,
      message: `决策预设名称「${name}」已存在，请换一个名称。`,
    };
  }

  const previous = existingIndex >= 0 ? clone(list[existingIndex]) : null;
  const nextPreset: DecisionApiPreset_ACU = {
    id: previous ? previous.id : generateDecisionPresetId_ACU(),
    name,
    provider,
    ...(provider === 'custom' ? { customUrl } : {}),
    apiKey,
    model,
  };

  const snapshot = snapshotDecisionFields_ACU();
  const targetList = settings_ACU.decisionApiPresets as DecisionApiPreset_ACU[];
  if (existingIndex >= 0) {
    targetList[existingIndex] = nextPreset;
  } else {
    targetList.push(nextPreset);
  }

  const saveResult = saveSettings_ACU();
  if (!saveResult.saved) {
    restoreDecisionFields_ACU(snapshot);
    return {
      ok: false,
      code: saveResult.code === 'settings_loading' ? 'settings_loading' : 'save_failed',
      changed: false,
      saveResult,
      message: saveResult.warning || saveResult.error || '保存失败，已回滚。',
    };
  }

  // 仅连接参数变化时作废旧测试和受影响的在途请求；仅改名时不断链、不取消。
  if (previous && !hasSameConnectionFields_ACU(previous, nextPreset)) {
    invalidateDecisionPresetRequests_ACU(nextPreset.id);
  }

  return { ok: true, code: 'ok', changed: true, preset: clone(nextPreset), saveResult };
}

export function deleteDecisionApiPreset_ACU(
  id: string,
  options: { rebindToId?: string } = {},
): DecisionApiPresetWriteResult_ACU {
  ensureDecisionApiPresetsShape_ACU();
  const targetId = String(id || '').trim();
  const list = settings_ACU.decisionApiPresets as DecisionApiPreset_ACU[];
  const target = list.find(item => item.id === targetId);
  if (!target) {
    return { ok: false, code: 'not_found', changed: false, message: '要删除的决策预设不存在。' };
  }

  const rebindToId = typeof options.rebindToId === 'string' ? options.rebindToId.trim() : '';
  if (rebindToId) {
    if (rebindToId === targetId) {
      return { ok: false, code: 'invalid_input', changed: false, message: '不能改绑到即将删除的预设本身。' };
    }
    const replacement = list.find(item => item.id === rebindToId);
    if (!replacement) {
      return { ok: false, code: 'not_found', changed: false, message: '要改绑的目标决策预设不存在。' };
    }
  }

  const usages = getDecisionApiPresetUsage_ACU(targetId);
  const snapshot = snapshotDecisionFields_ACU();
  settings_ACU.decisionApiPresets = list.filter(item => item.id !== targetId);
  for (const usage of usages) {
    writeFeatureDecisionPresetId_ACU(usage.feature, rebindToId);
  }

  const saveResult = saveSettings_ACU();
  if (!saveResult.saved) {
    restoreDecisionFields_ACU(snapshot);
    return {
      ok: false,
      code: saveResult.code === 'settings_loading' ? 'settings_loading' : 'save_failed',
      changed: false,
      saveResult,
      message: saveResult.warning || saveResult.error || '删除失败，已回滚。',
    };
  }

  invalidateDecisionPresetRequests_ACU(targetId);
  for (const usage of usages) {
    invalidateDecisionFeatureRequests_ACU(usage.feature);
  }

  return { ok: true, code: 'ok', changed: true, preset: clone(target), saveResult };
}

// ═══ 统一连接测试（固定无用户数据选择题） ═══

const DECISION_TEST_QUESTION_KEY_ACU = 'connection_check';
const DECISION_TEST_OK_LABEL_ACU = '正常';
const DECISION_TEST_BAD_LABEL_ACU = '异常';
const DECISION_TEST_TIMEOUT_MS_ACU = 15000;

export function buildDecisionConnectionTestBody_ACU(model: string) {
  return {
    model,
    state: '连接检测',
    questions: {
      [DECISION_TEST_QUESTION_KEY_ACU]: {
        type: 'choice' as const,
        instructions: '这是一次接口连接测试，请选择「正常」。',
        criteria: {
          [DECISION_TEST_OK_LABEL_ACU]: '接口可用',
          [DECISION_TEST_BAD_LABEL_ACU]: '接口不可用',
        },
      },
    },
  };
}

export async function testDecisionApiPresetConnection_ACU(
  draft: {
    provider: DecisionPresetProvider_ACU;
    customUrl?: string;
    apiKey?: string;
    model?: string;
  },
  deps: { fetch?: typeof fetch; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<DecisionConnectionTestResult_ACU> {
  const startedAt = Date.now();
  const checked = validateDecisionConnection_ACU(draft);
  if (checked.endpointError) {
    return { ok: false, elapsedMs: 0, error: checked.endpointError };
  }
  if (checked.missing) {
    return { ok: false, elapsedMs: 0, error: `缺少${checked.missing}，请先补全。` };
  }

  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const controller = new AbortController();
  let abortReason = '';
  const abortWith = (reason: string) => {
    if (!abortReason) abortReason = reason;
    controller.abort();
  };
  const aborted = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener('abort', () => reject(new Error(abortReason)), { once: true });
  });
  const timer = setTimeout(() => abortWith('超时未响应'), deps.timeoutMs ?? DECISION_TEST_TIMEOUT_MS_ACU);
  const onExternalAbort = () => abortWith('已取消');
  if (deps.signal?.aborted) onExternalAbort();
  else deps.signal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    const result = await Promise.race([
      (async (): Promise<DecisionConnectionTestResult_ACU> => {
        const response = await fetchImpl(checked.url, {
          method: 'POST',
          redirect: 'error',
          credentials: 'omit',
          headers: buildDecisionAuthHeaders_ACU(checked.apiKey),
          body: JSON.stringify(buildDecisionConnectionTestBody_ACU(checked.model)),
          signal: controller.signal,
        });
        const elapsedMs = Math.max(0, Date.now() - startedAt);
        if (!response.ok) {
          let detail = '';
          try {
            const body: any = await response.json();
            detail = String(body?.error?.message ?? body?.message ?? '').trim();
          } catch {
            detail = '';
          }
          const safeDetail = sanitizeDecisionError_ACU(detail, checked.apiKey);
          return {
            ok: false,
            elapsedMs,
            error: `HTTP ${response.status}${safeDetail ? `：${safeDetail}` : ''}`,
          };
        }
        let payload: any;
        try {
          payload = await response.json();
        } catch {
          return {
            ok: false,
            elapsedMs,
            protocolIncompatible: true,
            error: '接口返回成功，但响应不是有效的 JSON（协议不兼容）。',
          };
        }
        const answer = payload?.answers?.[DECISION_TEST_QUESTION_KEY_ACU];
        const choice = String(answer?.choice ?? '');
        if (choice !== DECISION_TEST_OK_LABEL_ACU && choice !== DECISION_TEST_BAD_LABEL_ACU) {
          return {
            ok: false,
            elapsedMs,
            protocolIncompatible: true,
            error: '接口返回成功，但缺少可识别的测试题号或合法答案（协议不兼容）。',
          };
        }
        return {
          ok: true,
          elapsedMs,
          choice,
          model: String(payload?.model ?? checked.model),
        };
      })(),
      aborted,
    ]);
    return result;
  } catch (error) {
    const elapsedMs = Math.max(0, Date.now() - startedAt);
    if (abortReason) {
      return { ok: false, elapsedMs, error: abortReason === '已取消' ? '测试已取消' : `决策接口${abortReason}` };
    }
    return { ok: false, elapsedMs, error: sanitizeDecisionError_ACU(error, checked.apiKey) };
  } finally {
    clearTimeout(timer);
    deps.signal?.removeEventListener('abort', onExternalAbort);
  }
}
