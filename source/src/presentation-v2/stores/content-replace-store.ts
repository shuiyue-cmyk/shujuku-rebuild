/**
 * content-replace-store — 正文替换页设置与操作边界（vnext 适配）
 *
 * v2/v3 页面只依赖本 store；底层通过 vnext `services.settings` + `services.optimization`
 * + `services.host` + `services.ai` 协作，未绑定 ui-bridge 时优雅降级为内存态。
 */
import { defineStore } from 'pinia';
import { DEFAULT_CONTENT_OPTIMIZATION_PROMPT_GROUP } from '../../domain/optimization';
import {
  DEFAULT_DECISION_MODEL,
  DEFAULT_DECISION_THRESHOLD,
  DEFAULT_SILICONFLOW_DECISION_MODEL,
  assertSafeHttpEndpoint,
  getUiBridge,
  getUiLogger,
  readSectionFromSettings,
  writeSectionToSettings,
  type DecisionProvider,
} from '../../ui-bridge';
import { useToastStore } from './toast-store';
import { downloadJsonToHost_ACU } from '../bootstrap/host-download';

export type ContentReplaceMessageKind = 'info' | 'success' | 'warning' | 'error';
export type ContentReplaceBusyAction = '' | 'test' | 'decision-test' | 'reoptimize' | 'optimize-current' | 'import-presets' | 'export-preset';

export interface ContentReplaceMessage {
  kind: ContentReplaceMessageKind;
  text: string;
  at: number;
}

export interface ContentReplaceRulePair {
  start: string;
  end: string;
}

export interface ContentReplacePromptSegment {
  role: string;
  content: string;
  deletable?: boolean;
  mainSlot?: 'A' | 'B' | '';
  isMain?: boolean;
  isMain2?: boolean;
}

export interface ContentReplacePreset {
  name: string;
  promptGroup: ContentReplacePromptSegment[];
}

export interface DecisionModelOption {
  id: string;
  label?: string;
  description?: string;
}

export interface DecisionGateConfig {
  enabled: boolean;
  provider: DecisionProvider;
  apiKey: string;
  model: string;
  siliconflowApiKey: string;
  siliconflowModel: string;
  threshold: number;
}

const DEFAULT_CONTENT_REPLACE_PRESET_NAME = '默认预设';
export const CUSTOM_CONTENT_REPLACE_PRESET_VALUE = '__acu_content_replace_custom__';

const SECTION_KEY = 'contentOptimizationSettings';

const SILICONFLOW_DECISION_MODELS: readonly DecisionModelOption[] = [
  { id: 'SemIf', label: 'SemIf' },
  { id: 'diffusiongemma', label: 'diffusiongemma' },
  { id: 'Kev-4B', label: 'Kev-4B（较慢）' },
];

const DECISION_TEST_TIMEOUT_MS = 30_000;

function buildDefaultPromptGroup(): ContentReplacePromptSegment[] {
  const contentIdx = DEFAULT_CONTENT_OPTIMIZATION_PROMPT_GROUP.findIndex(seg =>
    /\$CONTENT\b/.test(seg.content),
  );
  return DEFAULT_CONTENT_OPTIMIZATION_PROMPT_GROUP.map((seg, index) => {
    const isSlotA = index === 0;
    const isSlotB = contentIdx >= 0 ? index === contentIdx : index === 1;
    return {
      role: seg.role.toUpperCase(),
      content: seg.content,
      deletable: !isSlotA,
      ...(isSlotA ? { mainSlot: 'A' as const, isMain: true } : {}),
      ...(isSlotB && !isSlotA ? { mainSlot: 'B' as const, isMain2: true } : {}),
    };
  });
}

function normalizeDecisionGate(raw: unknown): DecisionGateConfig {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? (raw as Record<string, unknown>) : {};
  const thresholdRaw = Number(src['threshold']);
  const threshold = Number.isFinite(thresholdRaw)
    ? Math.min(100, Math.max(0, Math.round(thresholdRaw)))
    : DEFAULT_DECISION_THRESHOLD;
  return {
    enabled: src['enabled'] === true,
    provider: src['provider'] === 'siliconflow' ? 'siliconflow' : 'openrouter',
    apiKey: typeof src['apiKey'] === 'string' ? src['apiKey'].trim() : '',
    model: typeof src['model'] === 'string' && src['model'].trim()
      ? src['model'].trim()
      : DEFAULT_DECISION_MODEL,
    siliconflowApiKey: typeof src['siliconflowApiKey'] === 'string' ? src['siliconflowApiKey'].trim() : '',
    siliconflowModel: typeof src['siliconflowModel'] === 'string' && src['siliconflowModel'].trim()
      ? src['siliconflowModel'].trim()
      : DEFAULT_SILICONFLOW_DECISION_MODEL,
    threshold,
  };
}

interface ContentReplaceState {
  enabled: boolean;
  apiPreset: string;
  apiPresetNames: string[];
  seamlessMode: boolean;
  autoApply: boolean;
  showDiff: boolean;
  parallelMode: boolean;
  ignoreMvuUpdate: boolean;
  decisionGate: DecisionGateConfig;
  decisionModels: DecisionModelOption[];
  decisionModelsLoading: boolean;
  minLength: number;
  maxOptimizations: number;
  loopCount: number;
  retryCount: number;
  extractTags: string;
  excludeTags: string;
  extractRules: ContentReplaceRulePair[];
  excludeRules: ContentReplaceRulePair[];
  promptGroup: ContentReplacePromptSegment[];
  promptDirty: boolean;
  promptPresets: ContentReplacePreset[];
  activePresetHint: string;
  testInput: string;
  testOutput: string;
  lastOptimizedMessageIndex: number;
  busyAction: ContentReplaceBusyAction;
  message: ContentReplaceMessage | null;
}

let fallbackConfig: Record<string, any> = {};

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value ?? null));
}

function normalizeInteger(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function normalizePromptSegment(raw: unknown): ContentReplacePromptSegment | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const role = typeof rec['role'] === 'string' && rec['role'].trim() ? rec['role'] : 'USER';
  const mainSlot = rec['mainSlot'] === 'A' || rec['mainSlot'] === 'B' ? rec['mainSlot'] : '';
  return {
    role,
    content: typeof rec['content'] === 'string' ? rec['content'] : '',
    deletable: rec['deletable'] !== false,
    ...(mainSlot ? { mainSlot } : {}),
    ...(rec['isMain'] ? { isMain: true } : {}),
    ...(rec['isMain2'] ? { isMain2: true } : {}),
  };
}

function normalizePromptGroup(raw: unknown): ContentReplacePromptSegment[] {
  const source = Array.isArray(raw) ? raw : [];
  const normalized = source
    .map(normalizePromptSegment)
    .filter((item): item is ContentReplacePromptSegment => !!item);
  return normalized.length ? normalized : buildDefaultPromptGroup();
}

function normalizePresets(raw: unknown): ContentReplacePreset[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ContentReplacePreset[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec['name'] === 'string' ? rec['name'].trim() : '';
    if (!name || name === DEFAULT_CONTENT_REPLACE_PRESET_NAME || name === CUSTOM_CONTENT_REPLACE_PRESET_VALUE || seen.has(name)) continue;
    seen.add(name);
    out.push({
      name,
      promptGroup: normalizePromptGroup(rec['promptGroup']),
    });
  }
  return out;
}

function coerceRulePairs(rules: unknown): ContentReplaceRulePair[] {
  return Array.isArray(rules)
    ? rules
      .filter(r => r && typeof r === 'object')
      .map(rule => {
        const rec = rule as Record<string, unknown>;
        return {
          start: String(rec['start'] ?? ''),
          end: String(rec['end'] ?? ''),
        };
      })
      .filter(rule => rule.start.trim().length > 0 && rule.end.trim().length > 0)
    : [];
}

function ensureConfigShape(raw: unknown): Record<string, any> {
  const cfg: Record<string, any> = (raw && typeof raw === 'object' && !Array.isArray(raw))
    ? clone(raw as Record<string, any>)
    : {};
  cfg['enabled'] = cfg['enabled'] === true;
  cfg['apiPreset'] = typeof cfg['apiPreset'] === 'string' ? cfg['apiPreset'] : '';
  cfg['seamlessMode'] = cfg['seamlessMode'] !== false;
  cfg['autoApply'] = cfg['autoApply'] !== false;
  cfg['showDiff'] = cfg['showDiff'] !== false;
  cfg['parallelMode'] = cfg['parallelMode'] === true;
  cfg['ignoreMvuUpdate'] = cfg['ignoreMvuUpdate'] === true;
  cfg['decisionGate'] = normalizeDecisionGate(cfg['decisionGate']);
  cfg['minLength'] = normalizeInteger(cfg['minLength'], 100, 0, 1000000);
  cfg['maxOptimizations'] = normalizeInteger(cfg['maxOptimizations'], 10, 1, 100);
  cfg['loopCount'] = normalizeInteger(cfg['loopCount'], 1, 1, 10);
  cfg['retryCount'] = normalizeInteger(cfg['retryCount'], 3, 1, 10);
  cfg['extractTags'] = typeof cfg['extractTags'] === 'string' ? cfg['extractTags'] : '';
  cfg['excludeTags'] = typeof cfg['excludeTags'] === 'string' ? cfg['excludeTags'] : '';
  cfg['extractRules'] = coerceRulePairs(cfg['extractRules']);
  cfg['excludeRules'] = coerceRulePairs(cfg['excludeRules']);
  cfg['promptGroup'] = normalizePromptGroup(cfg['promptGroup']);
  cfg['promptPresets'] = normalizePresets(cfg['promptPresets']);
  return cfg;
}

function readSettingsConfig(): Record<string, any> {
  if (!getUiBridge()) return ensureConfigShape(fallbackConfig);
  const raw = readSectionFromSettings<unknown>(SECTION_KEY, undefined);
  return ensureConfigShape(raw);
}

function writeSettingsConfig(next: Record<string, any>): boolean {
  fallbackConfig = clone(next);
  if (getUiBridge()) {
    void writeSectionToSettings(SECTION_KEY, () => clone(next), {});
  }
  return true;
}

function readApiPresetNames(): string[] {
  const bridge = getUiBridge();
  if (!bridge) return [];
  const rawSection = readSectionFromSettings<unknown>('apiPresets', undefined);
  if (Array.isArray(rawSection) && rawSection.length > 0) {
    return rawSection
      .map(p => (p && typeof p === 'object' ? String((p as Record<string, unknown>)['name'] ?? '').trim() : ''))
      .filter(Boolean);
  }
  return bridge.runtime.services.settings.listApiPresets().map(p => p.name).filter(Boolean);
}

function setMessage(store: ContentReplaceState, kind: ContentReplaceMessageKind, text: string): void {
  store.message = { kind, text, at: Date.now() };
}

function clearMessageAndToast(store: ContentReplaceState, kind: 'success' | 'info' | 'warning' | 'error', text: string, options?: { muteable?: boolean }): void {
  store.message = null;
  useToastStore()[kind](text, options);
}

/** 指纹构建次数（仅供测试观测）。 */
let promptFingerprintBuilds_ACU = 0;

export function __readContentReplacePromptFingerprintCountForTests_ACU(): number {
  return promptFingerprintBuilds_ACU;
}

function promptFingerprint(segments: ContentReplacePromptSegment[]): string {
  promptFingerprintBuilds_ACU += 1;
  return JSON.stringify(
    segments.map(seg => ({
      role: seg.role,
      content: seg.content,
      mainSlot: seg.mainSlot || '',
      isMain: seg.isMain === true,
      isMain2: seg.isMain2 === true,
    })),
  );
}

const DEFAULT_PROMPT_FINGERPRINT_ACU = promptFingerprint(buildDefaultPromptGroup());
const DEFAULT_PROMPT_SEGMENT_COUNT_ACU = buildDefaultPromptGroup().length;

function findMatchingPresetNameByFingerprint(
  presets: ContentReplacePreset[],
  preferredName: string,
  fingerprint: string,
): string {
  const preferred = preferredName ? presets.find(preset => preset.name === preferredName) : null;
  if (preferred && promptFingerprint(preferred.promptGroup) === fingerprint) return preferred.name;
  return presets.find(preset => promptFingerprint(preset.promptGroup) === fingerprint)?.name || '';
}

function findMatchingPresetName(
  promptGroup: ContentReplacePromptSegment[],
  presets: ContentReplacePreset[],
  preferredName = '',
): string {
  return findMatchingPresetNameByFingerprint(presets, preferredName, promptFingerprint(promptGroup));
}

function uniquePresetName(existing: ContentReplacePreset[], baseName: string): string {
  const base = String(baseName || '').trim() || '新正文替换预设';
  let candidate = base;
  let suffix = 1;
  while (existing.some(p => p.name === candidate) || candidate === DEFAULT_CONTENT_REPLACE_PRESET_NAME) {
    suffix += 1;
    candidate = `${base} (${suffix})`;
  }
  return candidate;
}

async function readFileText(file: File): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error ?? new Error('文件读取失败'));
    reader.readAsText(file, 'UTF-8');
  });
}

function stripMvuBlocks(text: string): string {
  return String(text ?? '').replace(/<UpdateVariable>[\s\S]*?<\/UpdateVariable>/gi, '').trim();
}

export const useContentReplaceStore = defineStore('acu-v2-content-replace', {
  state: (): ContentReplaceState => ({
    enabled: false,
    apiPreset: '',
    apiPresetNames: [],
    seamlessMode: true,
    autoApply: true,
    showDiff: true,
    parallelMode: false,
    ignoreMvuUpdate: false,
    decisionGate: normalizeDecisionGate(null),
    decisionModels: [],
    decisionModelsLoading: false,
    minLength: 100,
    maxOptimizations: 10,
    loopCount: 1,
    retryCount: 3,
    extractTags: '',
    excludeTags: '',
    extractRules: [],
    excludeRules: [],
    promptGroup: [],
    promptDirty: false,
    promptPresets: [],
    activePresetHint: '',
    testInput: '',
    testOutput: '',
    lastOptimizedMessageIndex: -1,
    busyAction: '',
    message: null,
  }),
  getters: {
    activeDecisionModels(state): readonly DecisionModelOption[] {
      return state.decisionGate.provider === 'siliconflow' ? SILICONFLOW_DECISION_MODELS : state.decisionModels;
    },
    promptIdentity(state): { fingerprint: string; isDefault: boolean; presetName: string } {
      const fingerprint = promptFingerprint(state.promptGroup);
      return {
        fingerprint,
        isDefault: fingerprint === DEFAULT_PROMPT_FINGERPRINT_ACU,
        presetName: findMatchingPresetNameByFingerprint(state.promptPresets, state.activePresetHint, fingerprint),
      };
    },
    hasUnsavedCustomPrompt(): boolean {
      return !this.promptIdentity.isDefault && !this.promptIdentity.presetName;
    },
    hasSelectedPreset(): boolean {
      return !!this.promptIdentity.presetName;
    },
    selectedPresetName(): string {
      if (this.promptIdentity.presetName) return this.promptIdentity.presetName;
      return this.promptIdentity.isDefault ? '' : CUSTOM_CONTENT_REPLACE_PRESET_VALUE;
    },
    promptSegmentCount(state): number {
      return state.promptGroup.length;
    },
    defaultPromptSegmentCount(): number {
      return DEFAULT_PROMPT_SEGMENT_COUNT_ACU;
    },
    activePresetLabel(): string {
      return this.promptIdentity.presetName
        || (this.promptIdentity.isDefault ? DEFAULT_CONTENT_REPLACE_PRESET_NAME : '自定义提示词');
    },
    promptTemplateMode(): 'default' | 'custom' {
      return this.promptIdentity.isDefault ? 'default' : 'custom';
    },
    lastOptimizedLabel(state): string {
      return state.lastOptimizedMessageIndex >= 0
        ? `第 ${state.lastOptimizedMessageIndex + 1} 条消息`
        : '暂无可重新优化的消息';
    },
  },
  actions: {
    refreshFromSettings(): void {
      const cfg = readSettingsConfig();
      this.enabled = cfg['enabled'] === true;
      this.apiPresetNames = readApiPresetNames();
      this.apiPreset = this.apiPresetNames.includes(cfg['apiPreset']) ? cfg['apiPreset'] : '';
      this.seamlessMode = cfg['seamlessMode'] !== false;
      this.autoApply = cfg['autoApply'] !== false;
      this.showDiff = cfg['showDiff'] !== false;
      this.parallelMode = cfg['parallelMode'] === true;
      this.ignoreMvuUpdate = cfg['ignoreMvuUpdate'] === true;
      this.decisionGate = normalizeDecisionGate(cfg['decisionGate']);
      this.minLength = cfg['minLength'];
      this.maxOptimizations = cfg['maxOptimizations'];
      this.loopCount = cfg['loopCount'];
      this.retryCount = cfg['retryCount'];
      this.extractTags = cfg['extractTags'] || '';
      this.excludeTags = cfg['excludeTags'] || '';
      this.extractRules = clone(cfg['extractRules'] || []);
      this.excludeRules = clone(cfg['excludeRules'] || []);
      this.promptGroup = clone(cfg['promptGroup'] || []);
      this.promptDirty = false;
      this.promptPresets = clone(cfg['promptPresets'] || []);
      if (this.activePresetHint && !findMatchingPresetName(this.promptGroup, this.promptPresets, this.activePresetHint)) {
        this.activePresetHint = '';
      }
    },
    saveBasicSettings(): boolean {
      const cfg = readSettingsConfig();
      this.writeBasicFields(cfg);
      const saved = writeSettingsConfig(cfg);
      const draft = this.promptDirty ? clone(this.promptGroup) : null;
      this.refreshFromSettings();
      if (draft) {
        this.promptGroup = draft;
        this.promptDirty = true;
      }
      return saved;
    },
    discardPromptDraft(): void {
      const cfg = readSettingsConfig();
      this.promptGroup = clone(cfg['promptGroup'] || []);
      this.promptDirty = false;
    },
    writeBasicFields(cfg: Record<string, any>): void {
      cfg['enabled'] = this.enabled;
      cfg['apiPreset'] = this.apiPreset;
      cfg['seamlessMode'] = this.seamlessMode;
      cfg['autoApply'] = this.autoApply;
      cfg['showDiff'] = this.showDiff;
      cfg['parallelMode'] = this.parallelMode;
      cfg['ignoreMvuUpdate'] = this.ignoreMvuUpdate;
      cfg['decisionGate'] = normalizeDecisionGate(this.decisionGate);
      cfg['minLength'] = normalizeInteger(this.minLength, 100, 0, 1000000);
      cfg['maxOptimizations'] = normalizeInteger(this.maxOptimizations, 10, 1, 100);
      cfg['loopCount'] = normalizeInteger(this.loopCount, 1, 1, 10);
      cfg['retryCount'] = normalizeInteger(this.retryCount, 3, 1, 10);
      cfg['extractTags'] = this.extractTags;
      cfg['excludeTags'] = this.excludeTags;
      cfg['extractRules'] = coerceRulePairs(this.extractRules);
      cfg['excludeRules'] = coerceRulePairs(this.excludeRules);
    },
    saveToSettings(): boolean {
      const cfg = readSettingsConfig();
      this.writeBasicFields(cfg);
      cfg['promptGroup'] = normalizePromptGroup(this.promptGroup);
      cfg['promptPresets'] = normalizePresets(this.promptPresets);
      const saved = writeSettingsConfig(cfg);
      this.refreshFromSettings();
      return saved;
    },
    setBoolean(key: 'enabled' | 'seamlessMode' | 'autoApply' | 'showDiff' | 'parallelMode' | 'ignoreMvuUpdate', value: boolean): void {
      this[key] = !!value;
      this.saveBasicSettings();
    },
    setDecisionGate(patch: Partial<Record<keyof DecisionGateConfig, unknown>>): void {
      this.decisionGate = normalizeDecisionGate({ ...this.decisionGate, ...patch });
      this.saveBasicSettings();
    },
    async loadDecisionModels(): Promise<void> {
      if (this.decisionGate.provider !== 'openrouter' || this.decisionModelsLoading) return;
      this.decisionModelsLoading = true;
      try {
        const url = 'https://openrouter.ai/api/v1/models?output_modalities=decisions';
        assertSafeHttpEndpoint(url);
        const response = await fetch(url, { method: 'GET' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const json = (await response.json()) as { data?: Array<{ id?: string; name?: string }> };
        this.decisionModels = Array.isArray(json.data)
          ? json.data
            .filter(item => typeof item?.id === 'string' && item.id.trim().length > 0)
            .map(item => ({ id: item.id!.trim(), label: item.name || item.id!.trim() }))
          : [];
      } catch (e) {
        getUiLogger().error('[ACU-V2] load decision models failed', e);
        setMessage(this, 'warning', `读取决策模型列表失败（${e instanceof Error ? e.message : '未知错误'}），可稍后重试；当前所选模型不受影响。`);
      } finally {
        this.decisionModelsLoading = false;
      }
    },
    async runDecisionTest(): Promise<void> {
      const input = stripMvuBlocks(this.testInput);
      if (input.length < 10) {
        setMessage(this, 'warning', '请输入至少 10 个字符的测试文本。');
        return;
      }
      const isSf = this.decisionGate.provider === 'siliconflow';
      const apiKey = isSf ? this.decisionGate.siliconflowApiKey : this.decisionGate.apiKey;
      if (!apiKey) {
        setMessage(this, 'warning', `请先填写${isSf ? '硅基流动' : 'OpenRouter'} Key。`);
        return;
      }
      if (this.busyAction) return;
      this.busyAction = 'decision-test';
      this.testOutput = '正在请求决策模型...';
      const controller = new AbortController();
      let timedOut = false;
      const timer = globalThis.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, DECISION_TEST_TIMEOUT_MS);
      try {
        const endpoint = isSf
          ? 'https://api.siliconflow.cn/v1/systemone'
          : 'https://openrouter.ai/api/alpha/decisions';
        assertSafeHttpEndpoint(endpoint);
        const model = isSf
          ? (this.decisionGate.siliconflowModel || DEFAULT_SILICONFLOW_DECISION_MODEL)
          : (this.decisionGate.model || DEFAULT_DECISION_MODEL);
        const response = await fetch(endpoint, {
          method: 'POST',
          credentials: 'omit',
          redirect: 'error',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model,
            input,
            questions: {
              quality: {
                type: 'choice',
                choices: ['好', '不好'],
              },
            },
          }),
        });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        const payload = (await response.json()) as {
          answers?: { quality?: { choice?: string; probabilities?: Record<string, number> } };
        };
        const quality = payload.answers?.quality;
        const goodProb = Number(quality?.probabilities?.['好']);
        const threshold = this.decisionGate.threshold / 100;
        const shouldReplace = Number.isFinite(goodProb)
          ? goodProb >= threshold
          : quality?.choice === '好';
        const probText = Number.isFinite(goodProb) ? `（好 ${(goodProb * 100).toFixed(1)}%）` : '';
        this.testOutput = `判定结果：${shouldReplace ? '会替换' : '不会替换'}${probText}\n模型：${model}`;
        clearMessageAndToast(this, 'success', '判定测试完成。', { muteable: false });
      } catch (e) {
        getUiLogger().error('[ACU-V2] decision test failed', e);
        const msg = timedOut ? '决策测试请求超时（30 秒内无响应）。' : (e instanceof Error ? e.message : '未知错误');
        this.testOutput = `判定测试失败：${msg}`;
        setMessage(this, 'error', `判定测试失败：${msg}`);
      } finally {
        globalThis.clearTimeout(timer);
        this.busyAction = '';
      }
    },
    setString(key: 'apiPreset' | 'extractTags' | 'excludeTags' | 'testInput', value: string): void {
      this[key] = String(value ?? '');
      if (key !== 'testInput') this.saveBasicSettings();
    },
    setNumber(key: 'minLength' | 'maxOptimizations' | 'loopCount' | 'retryCount', value: number | string): void {
      const bounds = {
        minLength: [100, 0, 1000000],
        maxOptimizations: [10, 1, 100],
        loopCount: [1, 1, 10],
        retryCount: [3, 1, 10],
      } as const;
      const [fallback, min, max] = bounds[key];
      this[key] = normalizeInteger(value, fallback, min, max);
      this.saveBasicSettings();
    },
    setExtractRules(value: ContentReplaceRulePair[]): void {
      this.extractRules = Array.isArray(value)
        ? value.filter(r => r && typeof r === 'object').map(r => ({ start: String(r.start ?? ''), end: String(r.end ?? '') }))
        : [];
      const complete = coerceRulePairs(this.extractRules);
      const cfg = readSettingsConfig();
      const prevComplete = coerceRulePairs(cfg['extractRules']);
      cfg['extractRules'] = complete;
      cfg['extractTags'] = this.extractTags;
      if (JSON.stringify(complete) !== JSON.stringify(prevComplete)) {
        writeSettingsConfig(cfg);
      }
    },
    setExcludeRules(value: ContentReplaceRulePair[]): void {
      this.excludeRules = Array.isArray(value)
        ? value.filter(r => r && typeof r === 'object').map(r => ({ start: String(r.start ?? ''), end: String(r.end ?? '') }))
        : [];
      const complete = coerceRulePairs(this.excludeRules);
      const cfg = readSettingsConfig();
      const prevComplete = coerceRulePairs(cfg['excludeRules']);
      cfg['excludeRules'] = complete;
      cfg['excludeTags'] = this.excludeTags;
      if (JSON.stringify(complete) !== JSON.stringify(prevComplete)) {
        writeSettingsConfig(cfg);
      }
    },
    addPromptSegment(position: 'top' | 'bottom'): void {
      const segment: ContentReplacePromptSegment = { role: 'USER', content: '', deletable: true };
      if (position === 'top') this.promptGroup.unshift(segment);
      else this.promptGroup.push(segment);
      this.promptDirty = true;
    },
    updatePromptSegment(index: number, patch: Partial<ContentReplacePromptSegment>): void {
      if (index < 0 || index >= this.promptGroup.length) return;
      this.promptGroup[index] = { ...this.promptGroup[index]!, ...patch };
      this.promptDirty = true;
    },
    deletePromptSegment(index: number): void {
      const target = this.promptGroup[index];
      if (!target || target.deletable === false) return;
      this.promptGroup.splice(index, 1);
      this.promptDirty = true;
    },
    resetPromptGroup(): void {
      this.promptGroup = buildDefaultPromptGroup();
      this.promptDirty = true;
      setMessage(this, 'warning', '已载入默认正文替换提示词组，保存后生效。');
    },
    savePromptGroup(): void {
      if (!this.saveToSettings()) return;
      clearMessageAndToast(this, 'success', '正文替换提示词已保存。');
    },
    savePromptGroupToPreset(name: string): void {
      const normalized = String(name || '').trim();
      if (!normalized || normalized === CUSTOM_CONTENT_REPLACE_PRESET_VALUE) {
        this.savePromptGroup();
        return;
      }
      const index = this.promptPresets.findIndex(p => p.name === normalized);
      if (index < 0) {
        setMessage(this, 'warning', '找不到要保存的正文替换预设。');
        return;
      }
      this.promptPresets[index] = {
        name: normalized,
        promptGroup: normalizePromptGroup(this.promptGroup),
      };
      this.activePresetHint = normalized;
      if (!this.saveToSettings()) return;
      clearMessageAndToast(this, 'success', `预设"${normalized}"已更新。`);
    },
    selectPreset(name: string): void {
      const normalized = String(name || '').trim();
      if (normalized === CUSTOM_CONTENT_REPLACE_PRESET_VALUE) return;
      if (!normalized) {
        this.activePresetHint = '';
        this.promptGroup = buildDefaultPromptGroup();
        this.saveToSettings();
        this.message = null;
        return;
      }
      const preset = this.promptPresets.find(p => p.name === normalized);
      if (!preset) return;
      this.activePresetHint = preset.name;
      this.promptGroup = clone(preset.promptGroup);
      this.saveToSettings();
      this.message = null;
    },
    createPresetFromDefault(): void {
      const name = uniquePresetName(this.promptPresets, '新正文替换预设');
      const nextPreset = { name, promptGroup: buildDefaultPromptGroup() };
      this.promptPresets.push(nextPreset);
      this.activePresetHint = name;
      this.promptGroup = clone(nextPreset.promptGroup);
      this.saveToSettings();
      this.message = null;
    },
    deletePresetByName(name: string): void {
      if (!name) return;
      this.promptPresets = this.promptPresets.filter(p => p.name !== name);
      if (this.selectedPresetName === name) {
        this.activePresetHint = '';
        this.promptGroup = buildDefaultPromptGroup();
      }
      this.saveToSettings();
      this.message = null;
    },
    renamePreset(oldName: string, newName: string): void {
      const source = String(oldName || '').trim();
      const target = String(newName || '').trim();
      if (!source || !target || source === target) return;
      if (target === DEFAULT_CONTENT_REPLACE_PRESET_NAME || target === CUSTOM_CONTENT_REPLACE_PRESET_VALUE) {
        setMessage(this, 'warning', '「默认预设」是内置预设，请换一个名称。');
        return;
      }
      const sourceIndex = this.promptPresets.findIndex(p => p.name === source);
      if (sourceIndex < 0) {
        setMessage(this, 'warning', '找不到要重命名的正文替换预设。');
        return;
      }
      if (this.promptPresets.some(p => p.name === target)) {
        setMessage(this, 'warning', `预设"${target}"已存在，请换一个名称。`);
        return;
      }
      this.promptPresets[sourceIndex] = {
        ...this.promptPresets[sourceIndex]!,
        name: target,
      };
      if (this.activePresetHint === source) this.activePresetHint = target;
      this.saveToSettings();
      this.message = null;
    },
    exportPresetByName(name: string): void {
      const preset = this.promptPresets.find(p => p.name === name);
      if (!preset) {
        setMessage(this, 'warning', '请先选择要导出的预设。');
        return;
      }
      if (this.busyAction) return;
      this.busyAction = 'export-preset';
      try {
        const safeName = preset.name.replace(/[^a-z0-9_\-\u4e00-\u9fa5]/gi, '_');
        downloadJsonToHost_ACU(`optimization_preset_${safeName}.json`, [preset]);
        clearMessageAndToast(this, 'success', '正文替换预设 JSON 已导出。');
      } finally {
        this.busyAction = '';
      }
    },
    async importPresets(file: File): Promise<void> {
      if (this.busyAction) return;
      this.busyAction = 'import-presets';
      try {
        const text = await readFileText(file);
        const imported = normalizePresets(JSON.parse(text));
        if (!imported.length) throw new Error('未找到有效的正文替换预设。');
        let added = 0;
        let replaced = 0;
        for (const preset of imported) {
          const index = this.promptPresets.findIndex(p => p.name === preset.name);
          if (index >= 0) {
            this.promptPresets[index] = preset;
            replaced += 1;
          } else {
            this.promptPresets.push(preset);
            added += 1;
          }
        }
        this.activePresetHint = imported[0]!.name;
        this.promptGroup = clone(imported[0]!.promptGroup);
        if (!this.saveToSettings()) return;
        clearMessageAndToast(this, 'success', `已导入 ${added} 个正文替换预设，覆盖 ${replaced} 个同名预设。`, { muteable: false });
      } catch (e) {
        getUiLogger().error('[ACU-V2] import content replace presets failed', e);
        setMessage(this, 'error', `导入预设失败：${e instanceof Error ? e.message : '未知错误'}`);
      } finally {
        this.busyAction = '';
      }
    },
    async runTest(): Promise<void> {
      const input = this.testInput.trim();
      if (input.length < 10) {
        setMessage(this, 'warning', '请输入至少 10 个字符的测试文本。');
        return;
      }
      if (this.busyAction) return;
      this.busyAction = 'test';
      this.testOutput = '正在调用 AI 进行正文替换测试...';
      try {
        const bridge = getUiBridge();
        if (!bridge) {
          this.testOutput = '当前运行时未绑定（ui-bridge 未初始化）。';
          return;
        }
        const result = await bridge.runtime.services.optimization.optimizeContent({
          messageId: '__content_replace_test__',
          content: input,
          bypassGate: true,
        });
        if (result.status === 'ok' && result.selectedContent) {
          const count = Math.max(1, result.candidates?.length || 1);
          this.testOutput = `优化完成：${count} 处建议\n\n${result.selectedContent}`;
          clearMessageAndToast(this, 'success', '正文替换测试完成。', { muteable: false });
        } else {
          this.testOutput = `优化失败：${result.error || result.status}`;
          setMessage(this, 'error', '上一次正文替换测试失败，请检查配置或查看运行日志。');
          useToastStore().error(`正文替换测试失败：${result.error || result.status}`, { muteable: false });
        }
      } catch (e) {
        getUiLogger().error('[ACU-V2] content replace test failed', e);
        const msg = e instanceof Error ? e.message : '未知错误';
        this.testOutput = `优化出错：${msg}`;
        setMessage(this, 'error', '上一次正文替换测试失败，请检查配置或查看运行日志。');
        useToastStore().error(`正文替换测试失败：${msg}`, { muteable: false });
      } finally {
        this.busyAction = '';
      }
    },
    async optimizeCurrentContent(): Promise<void> {
      if (!this.enabled) {
        setMessage(this, 'warning', '正文替换功能未启用。');
        return;
      }
      if (this.busyAction) return;
      const bridge = getUiBridge();
      if (!bridge) {
        setMessage(this, 'warning', '当前运行时未绑定（ui-bridge 未初始化）。');
        return;
      }
      const chat = bridge.runtime.services.host.getChat();
      let messageIndex = -1;
      for (let i = chat.length - 1; i >= 0; i -= 1) {
        const msg = chat[i];
        if (msg && msg.is_user !== true && msg.is_system !== true) {
          messageIndex = i;
          break;
        }
      }
      const currentContent = messageIndex >= 0 ? String(chat[messageIndex]?.mes ?? '') : '';
      if (!currentContent.trim()) {
        setMessage(this, 'warning', '当前聊天里还没有可优化的 AI 回复。');
        return;
      }
      this.busyAction = 'optimize-current';
      try {
        const result = await bridge.runtime.services.optimization.optimizeContent({
          messageId: String(messageIndex),
          content: currentContent,
          bypassGate: true,
        });
        if (result.status !== 'ok' || !result.selectedContent) {
          throw new Error(result.error || '正文替换失败。');
        }
        const nextMessages = chat.map((msg, idx) => (idx === messageIndex ? { ...msg, mes: result.selectedContent! } : msg));
        const ok = await bridge.runtime.services.host.setChatMessages(nextMessages);
        if (!ok) throw new Error('写回聊天消息失败。');
        this.lastOptimizedMessageIndex = messageIndex;
        clearMessageAndToast(this, 'success', '已在当前正文基础上完成优化。', { muteable: false });
      } catch (e) {
        getUiLogger().error('[ACU-V2] optimize current content failed', e);
        const msg = e instanceof Error ? e.message : '未知错误';
        setMessage(this, 'error', '上一次优化当前正文失败，请检查配置或查看运行日志。');
        useToastStore().error(`优化当前正文失败：${msg}`, { muteable: false });
      } finally {
        this.busyAction = '';
      }
    },
    async reoptimizeLatest(): Promise<void> {
      if (!this.enabled) {
        setMessage(this, 'warning', '正文替换功能未启用。');
        return;
      }
      const messageIndex = this.lastOptimizedMessageIndex;
      if (messageIndex < 0) {
        setMessage(this, 'warning', '当前还没有已被正文替换过的 AI 回复。');
        return;
      }
      if (this.busyAction) return;
      const bridge = getUiBridge();
      if (!bridge) {
        setMessage(this, 'warning', '当前运行时未绑定（ui-bridge 未初始化）。');
        return;
      }
      this.busyAction = 'reoptimize';
      try {
        const originalContent = bridge.runtime.services.optimization.getCachedOriginal(String(messageIndex));
        if (!originalContent) throw new Error('无法获取上次替换前的原文。');
        const result = await bridge.runtime.services.optimization.optimizeContent({
          messageId: String(messageIndex),
          content: originalContent,
          bypassGate: true,
        });
        if (result.status !== 'ok' || !result.selectedContent) {
          throw new Error(result.error || '正文替换失败。');
        }
        const chat = bridge.runtime.services.host.getChat();
        const nextMessages = chat.map((msg, idx) => (idx === messageIndex ? { ...msg, mes: result.selectedContent! } : msg));
        const ok = await bridge.runtime.services.host.setChatMessages(nextMessages);
        if (!ok) throw new Error('写回聊天消息失败。');
        clearMessageAndToast(this, 'success', '已重新优化并替换正文。', { muteable: false });
      } catch (e) {
        getUiLogger().error('[ACU-V2] reoptimize latest failed', e);
        const msg = e instanceof Error ? e.message : '未知错误';
        setMessage(this, 'error', '上一次重新优化失败，请检查配置或查看运行日志。');
        useToastStore().error(`重新优化失败：${msg}`, { muteable: false });
      } finally {
        this.busyAction = '';
      }
    },
  },
});
