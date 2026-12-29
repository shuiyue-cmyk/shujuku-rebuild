/**
 * api-preset-store — API 页状态边界（阶段 1 / D17，阶段 B 重构）
 *
 * Vue 组件只读写本 store；本 store 是 service 的薄包装。
 * 所有写操作委托 service/api-preset-service，不再直接改 settings_ACU。
 * 保存失败时 service 已回滚内存，store 同步恢复快照并传播失败结果。
 */
import {
  defineStore
} from 'pinia';
import {
  settings_ACU
} from '../../service/runtime/state-manager';
import {
  ensureApiSettingsShape_ACU,
  findPresetByName_ACU,
  getCurrentChatKey_ACU,
  normalizeApiConfig_ACU,
  resolveDisplayedActiveApiPresetName_ACU,
  saveApiPreset_ACU,
  saveCurrentConfigAsPreset_ACU,
  deleteApiPreset_ACU,
  setActivePresetForCurrentChat_ACU,
  setDefaultApiPreset_ACU,
  type ApiPreset_ACU,
  type ApiPresetApiConfig_ACU,
  type ApiPresetApiMode_ACU,
  type ApiPresetBinding_ACU,
  type ApiPresetWriteResult_ACU,
} from '../../service/settings/api-preset-service';
import {
  fetchAvailableModels_ACU,
  testApiConnection_ACU,
  type ApiConnectionTestResult_ACU,
} from '../../service/ai/ai-service';
import {
  deleteDecisionApiPreset_ACU,
  getDecisionApiPresetUsage_ACU,
  getDecisionMigrationWarning_ACU,
  getLastDecisionMigrationSummary_ACU,
  listDecisionApiPresets_ACU,
  saveDecisionApiPreset_ACU,
  testDecisionApiPresetConnection_ACU,
  type DecisionApiPreset_ACU,
  type DecisionApiPresetInput_ACU,
  type DecisionApiPresetWriteResult_ACU,
  type DecisionConnectionTestResult_ACU,
  type DecisionMigrationSummary_ACU,
  type DecisionMigrationWarningState_ACU,
  type DecisionPresetProvider_ACU,
  type DecisionPresetUsage_ACU,
} from '../../service/settings/decision-api-preset-service';
import {
  SILICONFLOW_DECISION_MODELS_ACU,
  fetchDecisionModels_ACU,
  type DecisionModelOption_ACU,
} from '../../service/optimization/decision-gate';
import { AIHUBMIX_DECISION_MODELS_ACU } from '../../shared/decision-recall-defaults';

export type AcuV2ApiMode = ApiPresetApiMode_ACU;

export interface AcuV2ApiConfig extends ApiPresetApiConfig_ACU {}

export interface AcuV2ApiPreset extends ApiPreset_ACU {}

export interface AcuV2ApiPresetBinding extends ApiPresetBinding_ACU {}

interface ApiPresetState {
  presets: AcuV2ApiPreset[];
  decisionPresets: DecisionApiPreset_ACU[];
  defaultApiPresetName: string;
  activePresetName: string;
  currentConfigReady: boolean;
  currentConfigLabel: string;
  currentChatKey: string;
  modelOptions: string[];
  modelLoadStatus: 'idle' | 'loading' | 'success' | 'error';
  modelLoadError: string;
  /** 模型列表所属表单的代数：切预设/新建/放弃修改时 +1，迟到的加载结果代数不符即丢弃（与测试连接的代数守卫同口径） */
  modelListGeneration: number;
  decisionModelOptions: DecisionModelOption_ACU[];
  decisionModelLoadStatus: 'idle' | 'loading' | 'success' | 'error';
  decisionModelLoadError: string;
  decisionModelListGeneration: number;
  decisionMigrationWarning: DecisionMigrationWarningState_ACU | null;
  decisionMigrationSummary: DecisionMigrationSummary_ACU | null;
  /** 最近一次读取配置失败时的错误信息；存在时页面展示「读取失败，重试」并禁止覆盖为空白配置。 */
  readError: string;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value ?? null));
}

function resolveCurrentConfigStatus(): { ready: boolean; label: string } {
  ensureApiSettingsShape_ACU();
  const config = normalizeApiConfig_ACU(settings_ACU.apiConfig);

  if (config.url.trim() && config.model.trim()) {
    return { ready: true, label: config.model.trim() };
  }

  return { ready: false, label: '当前 API 配置不完整' };
}

export const useApiPresetStore = defineStore('acu-v2-api-presets', {
  state: (): ApiPresetState => ({
    presets: [],
    decisionPresets: [],
    defaultApiPresetName: '',
    activePresetName: '',
    currentConfigReady: false,
    currentConfigLabel: '当前 API 配置不完整',
    currentChatKey: getCurrentChatKey_ACU(),
    modelOptions: [],
    modelLoadStatus: 'idle',
    modelLoadError: '',
    modelListGeneration: 0,
    decisionModelOptions: [],
    decisionModelLoadStatus: 'idle',
    decisionModelLoadError: '',
    decisionModelListGeneration: 0,
    decisionMigrationWarning: null,
    decisionMigrationSummary: null,
    readError: '',
  }),
  getters: {
    defaultPreset(state): AcuV2ApiPreset | null {
      return findPresetByName_ACU(state.presets, state.defaultApiPresetName);
    },
    activePreset(state): AcuV2ApiPreset | null {
      return findPresetByName_ACU(state.presets, state.activePresetName);
    },
    hasPresets(state): boolean {
      return state.presets.length > 0;
    },
    hasAnyPresets(state): boolean {
      return state.presets.length > 0 || state.decisionPresets.length > 0;
    },
    hasDecisionPresets(state): boolean {
      return state.decisionPresets.length > 0;
    },
  },
  actions: {
    /**
     * 仅刷新展示用状态。只读消费 service 快照，不写回运行配置。
     * 聊天切换后的运行配置投影由 service 层 reconcile（loadSettings_ACU 末尾）完成。
     */
    refreshFromSettings(): void {
      try {
        ensureApiSettingsShape_ACU();
        this.currentChatKey = getCurrentChatKey_ACU();
        this.presets = clone(settings_ACU.apiPresets);
        this.decisionPresets = listDecisionApiPresets_ACU();
        this.decisionMigrationWarning = getDecisionMigrationWarning_ACU();
        this.decisionMigrationSummary = getLastDecisionMigrationSummary_ACU();
        const defaultName = findPresetByName_ACU(this.presets, settings_ACU.defaultApiPresetName)
          ? settings_ACU.defaultApiPresetName
          : '';
        this.defaultApiPresetName = defaultName;

        this.activePresetName = resolveDisplayedActiveApiPresetName_ACU(this.currentChatKey);
        const currentConfig = resolveCurrentConfigStatus();
        this.currentConfigReady = currentConfig.ready;
        this.currentConfigLabel = currentConfig.label;
        this.readError = '';
      } catch (error: any) {
        this.readError = error?.message || '读取 API 配置失败';
      }
    },
    saveDecisionPreset(input: DecisionApiPresetInput_ACU): DecisionApiPresetWriteResult_ACU {
      const result = saveDecisionApiPreset_ACU(input);
      this.refreshFromSettings();
      return result;
    },
    deleteDecisionPreset(id: string, options?: { rebindToId?: string }): DecisionApiPresetWriteResult_ACU {
      const result = deleteDecisionApiPreset_ACU(id, options);
      this.refreshFromSettings();
      return result;
    },
    getDecisionPresetUsage(id: string): DecisionPresetUsage_ACU[] {
      return getDecisionApiPresetUsage_ACU(id);
    },
    testDecisionConnection(
      draft: { provider: DecisionPresetProvider_ACU; customUrl?: string; apiKey?: string; model?: string },
      options?: { signal?: AbortSignal; timeoutMs?: number },
    ): Promise<DecisionConnectionTestResult_ACU> {
      return testDecisionApiPresetConnection_ACU(draft, options);
    },
    resetDecisionModelListState(): void {
      this.decisionModelListGeneration += 1;
      this.decisionModelOptions = [];
      this.decisionModelLoadStatus = 'idle';
      this.decisionModelLoadError = '';
    },
    async loadDecisionModelsForProvider(provider: DecisionPresetProvider_ACU): Promise<boolean> {
      this.decisionModelListGeneration += 1;
      const generation = this.decisionModelListGeneration;
      if (provider === 'siliconflow') {
        this.decisionModelOptions = [...SILICONFLOW_DECISION_MODELS_ACU];
        this.decisionModelLoadStatus = 'success';
        this.decisionModelLoadError = '';
        return true;
      }
      if (provider === 'aihubmix') {
        this.decisionModelOptions = [...AIHUBMIX_DECISION_MODELS_ACU];
        this.decisionModelLoadStatus = 'success';
        this.decisionModelLoadError = '';
        return true;
      }
      if (provider === 'custom') {
        this.decisionModelOptions = [];
        this.decisionModelLoadStatus = 'idle';
        this.decisionModelLoadError = '';
        return false;
      }
      this.decisionModelLoadStatus = 'loading';
      this.decisionModelLoadError = '';
      try {
        const models = await fetchDecisionModels_ACU();
        if (generation !== this.decisionModelListGeneration) return false;
        this.decisionModelOptions = models;
        this.decisionModelLoadStatus = 'success';
        return true;
      } catch (error: any) {
        if (generation !== this.decisionModelListGeneration) return false;
        this.decisionModelOptions = [];
        this.decisionModelLoadStatus = 'error';
        this.decisionModelLoadError = error?.message || '决策模型列表加载失败';
        return false;
      }
    },
    /** 应用写操作结果：成功与失败都同步展示态（失败时 service 已回滚内存）；返回 boolean 保持旧契约。 */
    applyWriteResult(result: ApiPresetWriteResult_ACU): boolean {
      this.refreshFromSettings();
      return result.ok === true;
    },
    setDefaultPreset(name: string): boolean {
      return this.applyWriteResult(setDefaultApiPreset_ACU(name));
    },
    setActivePresetForCurrentChat(name: string): boolean {
      return this.applyWriteResult(setActivePresetForCurrentChat_ACU(name));
    },
    savePreset(presetInput: AcuV2ApiPreset, originalName = ''): boolean {
      return this.applyWriteResult(saveApiPreset_ACU(presetInput, originalName));
    },
    saveCurrentConfigAsPreset(name: string): boolean {
      return this.applyWriteResult(saveCurrentConfigAsPreset_ACU(name));
    },
    deletePreset(name: string): boolean {
      return this.applyWriteResult(deleteApiPreset_ACU(name));
    },
    /**
     * 模型探活（status）：customApiFormat 允许未归一化的草稿值，
     * service 侧按五值白名单校验、非法降级 ''（等价 TT 默认 openai_compat）。
     */
    /** 测试连接：用填写中的配置（可未保存）发一条最短请求；结果由调用方展示，不改 store 状态。 */
    testConnectionForConfig(
      apiConfig: Partial<AcuV2ApiConfig>,
      options?: { nonPrefillSupport?: boolean; signal?: AbortSignal },
    ): Promise<ApiConnectionTestResult_ACU> {
      return testApiConnection_ACU(apiConfig, options);
    },
    /**
     * 模型列表只属于加载它时的那份草稿。切换预设 / 新建草稿 / 放弃修改 / 表单重载时
     * 整份清空并换代，避免 alpha 端点的模型下拉与报错文案挂在 beta 表单下、误选写错模型名。
     */
    resetModelListState(): void {
      this.modelListGeneration += 1;
      this.modelOptions = [];
      this.modelLoadStatus = 'idle';
      this.modelLoadError = '';
    },
    async loadModelsForConfig(
      apiConfig: Partial<Omit<AcuV2ApiConfig, 'customApiFormat'>> & { customApiFormat?: string },
    ): Promise<boolean> {
      const generation = this.modelListGeneration;
      this.modelLoadStatus = 'loading';
      this.modelLoadError = '';
      const result = await fetchAvailableModels_ACU(
        String(apiConfig.url || ''),
        String(apiConfig.apiKey || ''),
        String(apiConfig.customApiFormat || ''),
        // 「拉取模型列表」是用户的显式刷新动作：跳过探活缓存读，避免 5 分钟 TTL 吞掉新配置。
        // 数据库直接发送的预设同样直接向端点要模型列表。
        { force: true, ...(apiConfig.sendChannel === 'direct' ? { sendChannel: 'direct' as const } : {}) },
      );
      // 加载期间切了预设/新建/放弃修改：迟到的结果已不属于当前表单，整份丢弃
      if (generation !== this.modelListGeneration) return false;
      if (!result.success) {
        this.modelOptions = [];
        this.modelLoadStatus = 'error';
        this.modelLoadError = result.error || '模型列表加载失败';
        return false;
      }
      this.modelOptions = result.models || [];
      this.modelLoadStatus = 'success';
      return true;
    },
  },
});
