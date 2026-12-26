/**
 * content-replace-store — 正文替换页设置与操作边界（vnext 适配）
 *
 * v2/v3 页面只依赖本 store；底层通过 vnext `services.settings` + `services.optimization`
 * + `services.host` + `services.ai` 协作，未绑定 ui-bridge 时优雅降级为内存态。
 */
import { defineStore, type Pinia } from 'pinia';
import {
  DEFAULT_CONTENT_OPTIMIZATION_PROMPT_GROUP,
  buildPersistedOptimizationExtra,
  findLastOptimizedMessageIndexInChat,
  prepareTextForDecisionTest,
  readPersistedOriginalContent,
} from '../../domain/optimization';
import { buildContentQualityDecisionBody } from '../../domain/recall/decision-api-client';
import {
  DEFAULT_DECISION_MODEL,
  DEFAULT_DECISION_THRESHOLD,
  DEFAULT_SILICONFLOW_DECISION_MODEL,
  assertSafeHttpEndpoint,
  getUiBridge,
  getUiLogger,
  onManualOptimizationReview,
  readSectionFromSettings,
  writeSectionToSettings,
  type DecisionProvider,
  type ManualOptimizationReviewEvent,
} from '../../ui-bridge';
import { useDialogStore } from './dialog-store';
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
  name?: string;
  free?: boolean;
  description?: string;
}

/** Decision returned to the host-event router for a manual Diff review. */
export type ManualOptimizationReviewDecision_ACU =
  | 'apply'
  | 'skip'
  | 'cancel'
  | 'reoptimize'
  | { readonly action: 'apply' | 'skip' | 'cancel' | 'reoptimize'; readonly content?: string };

/**
 * TB-05 payload from `HostEventRouter.onOptimizationApplied`
 * (structurally mirrors the router's `OptimizationAppliedEvent`).
 */
export interface OptimizationAppliedEvent_ACU {
  readonly floorIndex: number;
  readonly originalContent: string;
  readonly optimizedContent: string;
  readonly showDiff: boolean;
  readonly seamlessMode?: boolean;
  readonly improvementCount?: number;
  readonly appliedCount?: number;
  readonly loopCount?: number;
  readonly openReview?: boolean;
  readonly manualMode?: boolean;
}

export interface OptimizationAppliedReview_ACU {
  readonly floorIndex: number;
  readonly originalContent: string;
  readonly optimizedContent: string;
  readonly improvementCount: number;
  readonly seamlessMode: boolean;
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
  { id: 'SemIf', label: 'SemIf', name: 'SemIf', free: false },
  { id: 'diffusiongemma', label: 'diffusiongemma', name: 'diffusiongemma', free: false },
  { id: 'Kev-4B', label: 'Kev-4B（较慢）', name: 'Kev-4B（较慢）', free: false },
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
    // Keys are strictly per-provider: the OpenRouter key (`apiKey`) is never
    // used as a SiliconFlow fallback (and vice versa). CR/LF/NUL are stripped
    // so a pasted key can never smuggle extra headers.
    apiKey: typeof src['apiKey'] === 'string' ? src['apiKey'].replace(/[\r\n\u0000]/g, '').trim() : '',
    model: typeof src['model'] === 'string' && src['model'].trim()
      ? src['model'].trim()
      : DEFAULT_DECISION_MODEL,
    siliconflowApiKey: typeof src['siliconflowApiKey'] === 'string' ? src['siliconflowApiKey'].replace(/[\r\n\u0000]/g, '').trim() : '',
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
  lastOptimizedChatId: string;
  /** TB-05: last auto-chain applied review (read-only diff + re-optimize). */
  lastAppliedReview: OptimizationAppliedReview_ACU | null;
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

async function writeSettingsConfig(next: Record<string, any>): Promise<boolean> {
  if (!getUiBridge()) {
    fallbackConfig = clone(next);
    return true;
  }
  const ok = await writeSectionToSettings(SECTION_KEY, () => clone(next), {});
  if (ok) fallbackConfig = clone(next);
  return ok;
}

interface ApiPresetRefLike {
  id: string;
  name: string;
}

function readApiPresetRefs(): ApiPresetRefLike[] {
  const bridge = getUiBridge();
  if (!bridge) return [];
  const rawSection = readSectionFromSettings<unknown>('apiPresets', undefined);
  if (Array.isArray(rawSection) && rawSection.length > 0) {
    return rawSection
      .filter(p => p && typeof p === 'object')
      .map(p => ({
        id: String((p as Record<string, unknown>)['id'] ?? '').trim(),
        name: String((p as Record<string, unknown>)['name'] ?? '').trim(),
      }))
      .filter(p => p.name.length > 0);
  }
  return bridge.runtime.services.settings.listApiPresets()
    .map(p => ({ id: String(p.id ?? '').trim(), name: String(p.name ?? '').trim() }))
    .filter(p => p.name.length > 0);
}

/** Resolves a stored preset reference (either preset id or preset name) to the canonical preset name used by the select options. */
function canonicalApiPresetName(ref: unknown, refs: readonly ApiPresetRefLike[]): string {
  const trimmed = String(ref ?? '').trim();
  if (!trimmed) return '';
  return refs.find(p => p.id === trimmed || p.name === trimmed)?.name ?? '';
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

interface ExtendedOptimizationResultLike {
  status: string;
  error?: string;
  selectedContent?: string | null;
  candidates?: readonly string[];
  appliedCount?: number;
  noChange?: boolean;
}

interface ExtendedOptimizationRequestLike {
  messageId: string;
  content: string;
  chatId?: string;
  bypassGate?: boolean;
  bypassEnabled?: boolean;
  testMode?: boolean;
  recentContext?: string;
  userMessage?: string;
  signal?: AbortSignal;
}

interface ExtendedOptimizationServiceLike {
  optimizeContent(request: ExtendedOptimizationRequestLike): Promise<ExtendedOptimizationResultLike>;
  getCachedOriginal(messageId: string, chatId?: string): string | null;
}

/**
 * The bound `IOptimizationDomain` contract predates the richer domain
 * request (`chatId`/`testMode`/`bypassEnabled`) and result (`appliedCount`/
 * `noChange`) fields; narrow structurally so test/manual paths can use the
 * guarded domain capabilities without an `any` shim.
 */
function extendedOptimizationService(): ExtendedOptimizationServiceLike | null {
  const bridge = getUiBridge();
  if (!bridge) return null;
  return bridge.runtime.services.optimization as unknown as ExtendedOptimizationServiceLike;
}

/**
 * TB-07: manual review shows the FULL diff (d681465c
 * `optimization-ui-diff` parity) — never truncated at a char limit.
 */
export function buildManualOptimizationDiffMessage_ACU(
  original: string,
  optimized: string,
  showDiff: boolean,
  loopInfo?: { readonly currentLoop?: number; readonly totalLoops?: number },
): string {
  if (!showDiff) {
    return '生成已完成，正文替换发现可优化的内容。确定要应用替换吗？原文将保留在缓存中，可从原文重新优化。';
  }
  const lines: string[] = [];
  if (loopInfo?.totalLoops !== undefined && loopInfo.totalLoops > 1) {
    lines.push(`第 ${loopInfo.currentLoop ?? 1}/${loopInfo.totalLoops} 轮优化`, '');
  }
  lines.push(
    '替换前的原文：',
    String(original ?? ''),
    '',
    '优化后的正文：',
    String(optimized ?? ''),
    '',
    '确定要应用这份优化结果吗？',
  );
  return lines.join('\n');
}

/**
 * TB-05: read-only result-review text for the auto-chain applied dialog
 * (full, untruncated original vs optimized + improvement count).
 */
export function buildOptimizationResultReviewMessage_ACU(
  original: string,
  optimized: string,
  improvementCount?: number,
): string {
  const count = improvementCount !== undefined && Number.isFinite(improvementCount)
    ? Math.max(0, Math.floor(improvementCount))
    : 0;
  return [
    `正文替换完成，累计 ${count} 处改进。`,
    '',
    '替换前的原文：',
    String(original ?? ''),
    '',
    '优化后的正文：',
    String(optimized ?? ''),
    '',
    '可点「重新优化」从原文重新计算，或点「关闭」结束。',
  ].join('\n');
}

let installedManualReviewRuntime: object | null = null;
let installedManualReviewDispose: (() => void) | null = null;
let installedOptimizationAppliedRuntime: object | null = null;
let installedOptimizationAppliedDispose: (() => void) | null = null;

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
    lastOptimizedChatId: '',
    lastAppliedReview: null,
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
      const presetRefs = readApiPresetRefs();
      this.apiPresetNames = presetRefs.map(p => p.name);
      this.apiPreset = canonicalApiPresetName(cfg['apiPreset'], presetRefs);
      // A "re-optimize" target recorded in another chat must never be reused
      // here: the cached original belongs to the chat it was captured in.
      const currentChatId = getUiBridge()?.runtime.services.host.getChatId() ?? '';
      if (this.lastOptimizedChatId && currentChatId && this.lastOptimizedChatId !== currentChatId) {
        this.lastOptimizedMessageIndex = -1;
        this.lastOptimizedChatId = '';
      }
      // TB-08: after reload/restart the in-memory index is -1; rediscover
      // the last optimized floor from its persisted `extra` original.
      if (this.lastOptimizedMessageIndex < 0) {
        try {
          const host = getUiBridge()?.runtime.services.host;
          const chat = host?.getChat() ?? [];
          const discovered = findLastOptimizedMessageIndexInChat(chat);
          if (discovered >= 0) {
            this.lastOptimizedMessageIndex = discovered;
            this.lastOptimizedChatId = currentChatId;
          }
        } catch {
          // Discovery is best-effort; manual optimization re-seeds the index.
        }
      }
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
      // Never silently discard an unsaved prompt draft on refresh (e.g. a
      // chat-changed event fired by the end of an unrelated generation).
      if (!this.promptDirty) {
        this.promptGroup = clone(cfg['promptGroup'] || []);
      }
      this.promptPresets = clone(cfg['promptPresets'] || []);
      if (this.activePresetHint && !findMatchingPresetName(this.promptGroup, this.promptPresets, this.activePresetHint)) {
        this.activePresetHint = '';
      }
    },
    async saveBasicSettings(): Promise<boolean> {
      const cfg = readSettingsConfig();
      this.writeBasicFields(cfg);
      const saved = await writeSettingsConfig(cfg);
      if (!saved) {
        setMessage(this, 'error', '设置保存失败，已恢复为上次保存的值，请重试。');
      }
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
    async saveToSettings(): Promise<boolean> {
      const cfg = readSettingsConfig();
      // UI-05 (d681465c parity): snapshot the attempted draft before the
      // write so a persistence failure can restore it after the refresh
      // rollback instead of silently discarding the user's edits.
      const attemptedPromptGroup = clone(this.promptGroup);
      const attemptedPromptPresets = clone(this.promptPresets);
      const attemptedActivePresetHint = this.activePresetHint;
      const wasPromptDirty = this.promptDirty === true;
      this.writeBasicFields(cfg);
      cfg['promptGroup'] = normalizePromptGroup(this.promptGroup);
      cfg['promptPresets'] = normalizePresets(this.promptPresets);
      const saved = await writeSettingsConfig(cfg);
      if (!saved) {
        setMessage(this, 'error', '设置保存失败，当前编辑的提示词已保留为未保存草稿，请重试。');
        this.refreshFromSettings();
        const draftWasRolledBack = JSON.stringify(attemptedPromptGroup) !== JSON.stringify(this.promptGroup);
        if (draftWasRolledBack) {
          this.promptGroup = attemptedPromptGroup;
        }
        this.promptPresets = attemptedPromptPresets;
        this.activePresetHint = attemptedActivePresetHint;
        if (draftWasRolledBack || wasPromptDirty) {
          this.promptDirty = true;
        }
        return false;
      }
      this.promptDirty = false;
      this.refreshFromSettings();
      return saved;
    },
    async setBoolean(key: 'enabled' | 'seamlessMode' | 'autoApply' | 'showDiff' | 'parallelMode' | 'ignoreMvuUpdate', value: boolean): Promise<void> {
      this[key] = !!value;
      await this.saveBasicSettings();
    },
    async setDecisionGate(patch: Partial<Record<keyof DecisionGateConfig, unknown>>): Promise<void> {
      this.decisionGate = normalizeDecisionGate({ ...this.decisionGate, ...patch });
      await this.saveBasicSettings();
    },
    async loadDecisionModels(): Promise<void> {
      if (this.decisionGate.provider !== 'openrouter' || this.decisionModelsLoading) return;
      this.decisionModelsLoading = true;
      const controller = new AbortController();
      let timedOut = false;
      const timer = globalThis.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 15_000);
      try {
        const url = 'https://openrouter.ai/api/v1/models?output_modalities=decisions';
        assertSafeHttpEndpoint(url);
        const response = await fetch(url, { method: 'GET', credentials: 'omit', redirect: 'error', signal: controller.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const json = (await response.json()) as {
          data?: Array<{
            id?: string;
            name?: string;
            architecture?: { output_modalities?: string[] };
            pricing?: { prompt?: string | number; completion?: string | number };
          }>;
        };
        this.decisionModels = Array.isArray(json.data)
          ? json.data
            .filter(item => typeof item?.id === 'string' && item.id.trim().length > 0)
            .filter(item => {
              const modalities = item.architecture?.output_modalities;
              return !Array.isArray(modalities) || modalities.length === 0 || modalities.includes('decisions');
            })
            .map(item => {
              const id = item.id!.trim();
              const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id;
              const promptPrice = Number(item.pricing?.prompt);
              const completionPrice = Number(item.pricing?.completion);
              const free = item.pricing !== undefined
                && Number.isFinite(promptPrice) && promptPrice === 0
                && Number.isFinite(completionPrice) && completionPrice === 0;
              return { id, label: name, name, free };
            })
          : [];
      } catch (e) {
        getUiLogger().error('[ACU-V2] load decision models failed', e);
        const detail = timedOut ? '请求超时（15 秒）' : (e instanceof Error ? e.message : '未知错误');
        setMessage(this, 'warning', `读取决策模型列表失败（${detail}），可稍后重试；当前所选模型不受影响。`);
      } finally {
        globalThis.clearTimeout(timer);
        this.decisionModelsLoading = false;
      }
    },
    async runDecisionTest(): Promise<void> {
      // Simulate the real automatic pipeline: tag filters first, then MVU strip.
      const input = prepareTextForDecisionTest(this.testInput, {
        extractTags: this.extractTags,
        extractRules: JSON.stringify(coerceRulePairs(this.extractRules)),
        excludeTags: this.excludeTags,
        excludeRules: JSON.stringify(coerceRulePairs(this.excludeRules)),
      });
      if (input.length < 10) {
        setMessage(this, 'warning', '请输入至少 10 个字符的测试文本。');
        return;
      }
      const isSf = this.decisionGate.provider === 'siliconflow';
      const rawKey = isSf ? this.decisionGate.siliconflowApiKey : this.decisionGate.apiKey;
      const apiKey = rawKey.replace(/[\r\n\u0000]/g, '').trim();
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
          body: JSON.stringify(buildContentQualityDecisionBody(model, input)),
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
        if (!Number.isFinite(goodProb) && quality?.choice !== '好' && quality?.choice !== '不好') {
          throw new Error('决策模型没有给出「好 / 不好」的判断。');
        }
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
    async setString(key: 'apiPreset' | 'extractTags' | 'excludeTags' | 'testInput', value: string): Promise<void> {
      this[key] = String(value ?? '');
      if (key !== 'testInput') await this.saveBasicSettings();
    },
    async setNumber(key: 'minLength' | 'maxOptimizations' | 'loopCount' | 'retryCount', value: number | string): Promise<void> {
      const bounds = {
        minLength: [100, 0, 1000000],
        maxOptimizations: [10, 1, 100],
        loopCount: [1, 1, 10],
        retryCount: [3, 1, 10],
      } as const;
      const [fallback, min, max] = bounds[key];
      this[key] = normalizeInteger(value, fallback, min, max);
      await this.saveBasicSettings();
    },
    async setExtractRules(value: ContentReplaceRulePair[]): Promise<void> {
      this.extractRules = Array.isArray(value)
        ? value.filter(r => r && typeof r === 'object').map(r => ({ start: String(r.start ?? ''), end: String(r.end ?? '') }))
        : [];
      const complete = coerceRulePairs(this.extractRules);
      const cfg = readSettingsConfig();
      const prevComplete = coerceRulePairs(cfg['extractRules']);
      cfg['extractRules'] = complete;
      cfg['extractTags'] = this.extractTags;
      if (JSON.stringify(complete) !== JSON.stringify(prevComplete)) {
        const saved = await writeSettingsConfig(cfg);
        if (!saved) setMessage(this, 'error', '提取规则保存失败，请重试。');
      }
    },
    async setExcludeRules(value: ContentReplaceRulePair[]): Promise<void> {
      this.excludeRules = Array.isArray(value)
        ? value.filter(r => r && typeof r === 'object').map(r => ({ start: String(r.start ?? ''), end: String(r.end ?? '') }))
        : [];
      const complete = coerceRulePairs(this.excludeRules);
      const cfg = readSettingsConfig();
      const prevComplete = coerceRulePairs(cfg['excludeRules']);
      cfg['excludeRules'] = complete;
      cfg['excludeTags'] = this.excludeTags;
      if (JSON.stringify(complete) !== JSON.stringify(prevComplete)) {
        const saved = await writeSettingsConfig(cfg);
        if (!saved) setMessage(this, 'error', '排除规则保存失败，请重试。');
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
    async savePromptGroup(): Promise<boolean> {
      if (!(await this.saveToSettings())) return false;
      clearMessageAndToast(this, 'success', '正文替换提示词已保存。');
      return true;
    },
    async savePromptGroupToPreset(name: string): Promise<boolean> {
      const normalized = String(name || '').trim();
      if (!normalized || normalized === CUSTOM_CONTENT_REPLACE_PRESET_VALUE) {
        return this.savePromptGroup();
      }
      const index = this.promptPresets.findIndex(p => p.name === normalized);
      if (index < 0) {
        setMessage(this, 'warning', '找不到要保存的正文替换预设。');
        return false;
      }
      this.promptPresets[index] = {
        name: normalized,
        promptGroup: normalizePromptGroup(this.promptGroup),
      };
      this.activePresetHint = normalized;
      if (!(await this.saveToSettings())) return false;
      clearMessageAndToast(this, 'success', `预设"${normalized}"已更新。`);
      return true;
    },
    async selectPreset(name: string): Promise<boolean> {
      const normalized = String(name || '').trim();
      if (normalized === CUSTOM_CONTENT_REPLACE_PRESET_VALUE) return false;
      if (!normalized) {
        this.activePresetHint = '';
        this.promptGroup = buildDefaultPromptGroup();
        const saved = await this.saveToSettings();
        if (saved) this.message = null;
        return saved;
      }
      const preset = this.promptPresets.find(p => p.name === normalized);
      if (!preset) return false;
      this.activePresetHint = preset.name;
      this.promptGroup = clone(preset.promptGroup);
      const saved = await this.saveToSettings();
      if (saved) this.message = null;
      return saved;
    },
    async createPresetFromDefault(): Promise<boolean> {
      const name = uniquePresetName(this.promptPresets, '新正文替换预设');
      const nextPreset = { name, promptGroup: buildDefaultPromptGroup() };
      this.promptPresets.push(nextPreset);
      this.activePresetHint = name;
      this.promptGroup = clone(nextPreset.promptGroup);
      const saved = await this.saveToSettings();
      if (saved) this.message = null;
      return saved;
    },
    async deletePresetByName(name: string): Promise<boolean> {
      if (!name) return false;
      this.promptPresets = this.promptPresets.filter(p => p.name !== name);
      if (this.selectedPresetName === name) {
        this.activePresetHint = '';
        this.promptGroup = buildDefaultPromptGroup();
      }
      const saved = await this.saveToSettings();
      if (saved) this.message = null;
      return saved;
    },
    async renamePreset(oldName: string, newName: string): Promise<boolean> {
      const source = String(oldName || '').trim();
      const target = String(newName || '').trim();
      if (!source || !target || source === target) return false;
      if (target === DEFAULT_CONTENT_REPLACE_PRESET_NAME || target === CUSTOM_CONTENT_REPLACE_PRESET_VALUE) {
        setMessage(this, 'warning', '「默认预设」是内置预设，请换一个名称。');
        return false;
      }
      const sourceIndex = this.promptPresets.findIndex(p => p.name === source);
      if (sourceIndex < 0) {
        setMessage(this, 'warning', '找不到要重命名的正文替换预设。');
        return false;
      }
      if (this.promptPresets.some(p => p.name === target)) {
        setMessage(this, 'warning', `预设"${target}"已存在，请换一个名称。`);
        return false;
      }
      this.promptPresets[sourceIndex] = {
        ...this.promptPresets[sourceIndex]!,
        name: target,
      };
      if (this.activePresetHint === source) this.activePresetHint = target;
      const saved = await this.saveToSettings();
      if (saved) this.message = null;
      return saved;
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
        if (!(await this.saveToSettings())) return;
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
        const optimization = extendedOptimizationService();
        if (!bridge || !optimization) {
          this.testOutput = '当前运行时未绑定（ui-bridge 未初始化）。';
          return;
        }
        // testMode: runs even when the feature toggle is off, tag-filters the
        // input like the real pipeline, and never pollutes the original cache.
        const result = await optimization.optimizeContent({
          messageId: '__content_replace_test__',
          content: input,
          bypassGate: true,
          bypassEnabled: true,
          testMode: true,
        });
        if (result.status === 'ok' && result.selectedContent) {
          if (result.noChange === true || result.appliedCount === 0) {
            this.testOutput = `无需优化：模型没有改动原文。\n\n${result.selectedContent}`;
            clearMessageAndToast(this, 'info', '正文替换测试完成：无需优化。', { muteable: false });
          } else {
            const count = result.appliedCount ?? Math.max(1, result.candidates?.length || 1);
            this.testOutput = `优化完成：${count} 处建议\n\n${result.selectedContent}`;
            clearMessageAndToast(this, 'success', '正文替换测试完成。', { muteable: false });
          }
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
      const optimization = extendedOptimizationService();
      if (!optimization) {
        setMessage(this, 'warning', '当前运行时未绑定（ui-bridge 未初始化）。');
        return;
      }
      const capturedChatId = bridge.runtime.services.host.getChatId() ?? '';
      this.busyAction = 'optimize-current';
      try {
        const result = await optimization.optimizeContent({
          messageId: String(messageIndex),
          content: currentContent,
          ...(capturedChatId ? { chatId: capturedChatId } : {}),
          bypassGate: true,
        });
        if (result.status !== 'ok' || !result.selectedContent) {
          throw new Error(result.error || '正文替换失败。');
        }
        this.lastOptimizedMessageIndex = messageIndex;
        this.lastOptimizedChatId = capturedChatId;
        if (result.noChange === true || result.appliedCount === 0 || result.selectedContent === currentContent) {
          clearMessageAndToast(this, 'info', '无需优化：模型没有改动当前正文。', { muteable: false });
          return;
        }
        const latestChatId = bridge.runtime.services.host.getChatId() ?? '';
        if (capturedChatId && latestChatId !== capturedChatId) {
          throw new Error('聊天已切换，已取消写回。');
        }
        const latestChat = bridge.runtime.services.host.getChat();
        if (!latestChat[messageIndex]) throw new Error('目标楼已不存在，已取消写回。');
        // TB-08: persist original on the message `extra` (never overwrite).
        const nextMessages = latestChat.map((msg, idx) => (idx === messageIndex
          ? {
            ...msg,
            mes: result.selectedContent!,
            extra: buildPersistedOptimizationExtra(msg.extra, currentContent, Date.now(), msg['message_id']),
          }
          : msg));
        const ok = await bridge.runtime.services.host.setChatMessages(nextMessages);
        if (!ok) throw new Error('写回聊天消息失败。');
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
      const optimization = extendedOptimizationService();
      if (!optimization) {
        setMessage(this, 'warning', '当前运行时未绑定（ui-bridge 未初始化）。');
        return;
      }
      const currentChatId = bridge.runtime.services.host.getChatId() ?? '';
      if (this.lastOptimizedChatId && currentChatId && this.lastOptimizedChatId !== currentChatId) {
        this.lastOptimizedMessageIndex = -1;
        this.lastOptimizedChatId = '';
        setMessage(this, 'warning', '已切换聊天，之前记录的那条消息不属于当前聊天，请先在当前聊天优化一条 AI 回复。');
        return;
      }
      const capturedChat = bridge.runtime.services.host.getChat();
      const capturedFloor = capturedChat[messageIndex];
      if (!capturedFloor || capturedFloor.is_user === true || capturedFloor.is_system === true) {
        this.lastOptimizedMessageIndex = -1;
        this.lastOptimizedChatId = '';
        setMessage(this, 'warning', '之前优化的那条消息已不存在或不是 AI 回复，无法从原文重新优化。');
        return;
      }
      this.busyAction = 'reoptimize';
      try {
        // TB-08: cache first, then the persisted message `extra` original
        // (survives reload/chat-switch where the LRU may be cold).
        const originalContent = optimization.getCachedOriginal(String(messageIndex), currentChatId || undefined)
          ?? readPersistedOriginalContent(capturedFloor.extra);
        if (!originalContent) throw new Error('无法获取上次替换前的原文。');
        const result = await optimization.optimizeContent({
          messageId: String(messageIndex),
          content: originalContent,
          ...(currentChatId ? { chatId: currentChatId } : {}),
          bypassGate: true,
        });
        if (result.status !== 'ok' || !result.selectedContent) {
          throw new Error(result.error || '正文替换失败。');
        }
        if (result.noChange === true || result.appliedCount === 0 || result.selectedContent === originalContent) {
          clearMessageAndToast(this, 'info', '无需优化：模型没有改动原文。', { muteable: false });
          return;
        }
        const latestChatId = bridge.runtime.services.host.getChatId() ?? '';
        if (currentChatId && latestChatId !== currentChatId) {
          throw new Error('聊天已切换，已取消写回。');
        }
        const chat = bridge.runtime.services.host.getChat();
        if (!chat[messageIndex]) throw new Error('目标楼已不存在，已取消写回。');
        // TB-08: keep the FIRST original in `extra` across re-optimizations.
        const nextMessages = chat.map((msg, idx) => (idx === messageIndex
          ? {
            ...msg,
            mes: result.selectedContent!,
            extra: buildPersistedOptimizationExtra(msg.extra, originalContent, Date.now(), msg['message_id']),
          }
          : msg));
        const ok = await bridge.runtime.services.host.setChatMessages(nextMessages);
        if (!ok) throw new Error('写回聊天消息失败。');
        this.lastOptimizedChatId = currentChatId;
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
    /**
     * Manual-mode Diff review (`!autoApply && !seamlessMode`): runs the
     * optimization once, shows the original-vs-optimized comparison when
     * `showDiff` is on, and returns the user's decision to the router.
     * Approving returns the reviewed content so the router never re-runs
     * (and potentially changes) the optimization behind the dialog.
     */
    async handleManualOptimizationReview(event: ManualOptimizationReviewEvent): Promise<ManualOptimizationReviewDecision_ACU> {
      const original = event.originalContent ?? event.message.mes;
      const toast = useToastStore();
      // TB-07: router may carry per-loop info on the extended event.
      const loopInfo = event as ManualOptimizationReviewEvent & {
        readonly currentLoop?: number;
        readonly totalLoops?: number;
        readonly loopCount?: number;
      };
      const currentLoop = loopInfo.currentLoop;
      const totalLoops = loopInfo.totalLoops ?? loopInfo.loopCount ?? this.loopCount;
      const isLastLoop = totalLoops === undefined || currentLoop === undefined || currentLoop >= totalLoops;
      const runOnce = async (): Promise<string | null> => {
        try {
          return event.runOptimization ? await event.runOptimization() : null;
        } catch (e) {
          getUiLogger().error('[ACU-V2] manual optimization review run failed', e);
          toast.warning('正文优化未能生成替换结果，本轮已跳过替换。', { muteable: false });
          return null;
        }
      };
      let optimized = await runOnce();
      // TB-07:「重新优化」inside the review re-runs this loop and re-prompts,
      // instead of discarding the review (d681465c parity).
      while (true) {
        if (!optimized) {
          toast.warning('正文优化没有生成替换结果，本轮已跳过替换。', { muteable: false });
          return 'skip';
        }
        if (optimized === original) {
          toast.info('正文无需优化，本轮保持原文。');
          return 'skip';
        }
        const showDiff = event.showDiff === true || this.showDiff;
        const choice = await useDialogStore().choose<'apply' | 'skip' | 'reoptimize'>({
          title: '确认替换正文',
          message: buildManualOptimizationDiffMessage_ACU(original, optimized, showDiff, {
            ...(currentLoop !== undefined ? { currentLoop } : {}),
            ...(totalLoops !== undefined ? { totalLoops } : {}),
          }),
          actions: [
            {
              value: 'apply',
              label: isLastLoop ? (totalLoops !== undefined && totalLoops > 1 ? '应用并完成' : '应用替换') : '应用并继续',
              variant: 'primary',
            },
            { value: 'skip', label: '跳过本轮' },
            { value: 'reoptimize', label: '重新优化' },
          ],
          cancelLabel: '取消优化',
        });
        if (choice === 'apply') return { action: 'apply', content: optimized };
        if (choice === 'skip') return 'skip';
        if (choice === 'reoptimize') {
          optimized = await runOnce();
          continue;
        }
        return 'cancel';
      }
    },
    /**
     * TB-05: auto-chain applied handler. Always records the applied review
     * (so「查看对比」/re-optimize can reopen it); presents the read-only
     * diff dialog with「重新优化」when `showDiff && !seamlessMode`, or when
     * the seamless toast's「查看对比」action asks via `openReview`.
     */
    async handleOptimizationApplied(event: OptimizationAppliedEvent_ACU): Promise<void> {
      const improvementCount = event.improvementCount ?? event.appliedCount ?? 0;
      this.lastOptimizedMessageIndex = event.floorIndex;
      try {
        this.lastOptimizedChatId = getUiBridge()?.runtime.services.host.getChatId() ?? this.lastOptimizedChatId;
      } catch {
        // Keep the previously recorded chat scope.
      }
      this.lastAppliedReview = {
        floorIndex: event.floorIndex,
        originalContent: event.originalContent,
        optimizedContent: event.optimizedContent,
        improvementCount,
        seamlessMode: event.seamlessMode === true,
      };
      this.message = null;
      const shouldPresent = event.openReview === true
        || (event.showDiff === true && event.seamlessMode !== true && event.manualMode !== true);
      if (!shouldPresent) return;
      const choice = await useDialogStore().choose<'reoptimize' | 'close'>({
        title: '正文替换完成',
        message: buildOptimizationResultReviewMessage_ACU(
          event.originalContent,
          event.optimizedContent,
          improvementCount,
        ),
        badge: { label: '已替换', variant: 'success' },
        actions: [
          { value: 'reoptimize', label: '重新优化' },
          { value: 'close', label: '关闭', variant: 'primary' },
        ],
      });
      if (choice === 'reoptimize') {
        await this.reoptimizeLatest();
      }
    },
    /**
     * TB-05: registers {@link handleOptimizationApplied} on the live event
     * router (`setOptimizationAppliedHandler`). Idempotent per runtime.
     */
    installOptimizationAppliedHandler(): () => void {
      const bridge = getUiBridge();
      if (!bridge) return () => {};
      const runtime = bridge.runtime;
      if (installedOptimizationAppliedRuntime === runtime && installedOptimizationAppliedDispose) {
        return installedOptimizationAppliedDispose;
      }
      installedOptimizationAppliedDispose?.();
      installedOptimizationAppliedRuntime = null;
      installedOptimizationAppliedDispose = null;
      const eventRouter = runtime.services.eventRouter as unknown as {
        setOptimizationAppliedHandler?: (
          handler: ((event: OptimizationAppliedEvent_ACU) => void | Promise<void>) | null | undefined,
        ) => void;
      };
      if (typeof eventRouter.setOptimizationAppliedHandler !== 'function') {
        return () => {};
      }
      const handler = (event: OptimizationAppliedEvent_ACU): Promise<void> =>
        this.handleOptimizationApplied(event);
      const clearIfCurrent = (): void => {
        if (installedOptimizationAppliedRuntime === runtime) {
          installedOptimizationAppliedRuntime = null;
          installedOptimizationAppliedDispose = null;
        }
      };
      eventRouter.setOptimizationAppliedHandler(handler);
      const dispose = (): void => {
        if (installedOptimizationAppliedRuntime !== runtime) return;
        eventRouter.setOptimizationAppliedHandler?.(null);
        clearIfCurrent();
      };
      installedOptimizationAppliedRuntime = runtime;
      installedOptimizationAppliedDispose = dispose;
      return dispose;
    },
    /**
     * Registers the manual Diff-review handler with the Wave-3 runtime
     * (`setManualOptimizationReviewHandler`, which forwards the decision to
     * `HostEventRouter`). Falls back to the ui-bridge listener when the
     * runtime exposes no setter, applying the approved text itself under a
     * chat/floor scope check. Idempotent per bound runtime; the returned
     * disposer only unregisters while this registration is still current.
     * Presentation layers should install on mount and intentionally keep the
     * handler for the app lifetime (the dialog host is global, and reviews
     * arrive at generation end when this page may not be mounted).
     */
    installManualOptimizationReviewHandler(): () => void {
      const bridge = getUiBridge();
      if (!bridge) return () => {};
      const runtime = bridge.runtime;
      if (installedManualReviewRuntime === runtime && installedManualReviewDispose) {
        return installedManualReviewDispose;
      }
      installedManualReviewDispose?.();
      installedManualReviewRuntime = null;
      installedManualReviewDispose = null;
      // TB-05: boot installs the applied-review handler alongside manual
      // review so auto-chain diff feedback works without visiting the page.
      this.installOptimizationAppliedHandler();

      const handler = (event: ManualOptimizationReviewEvent): Promise<ManualOptimizationReviewDecision_ACU> =>
        this.handleManualOptimizationReview(event);
      const clearIfCurrent = (): void => {
        if (installedManualReviewRuntime === runtime) {
          installedManualReviewRuntime = null;
          installedManualReviewDispose = null;
          installedOptimizationAppliedDispose?.();
        }
      };

      let dispose: () => void;
      const setRuntimeHandler = runtime.setManualOptimizationReviewHandler;
      const setRouterHandler = runtime.services.eventRouter.setManualOptimizationReviewHandler;
      if (typeof setRuntimeHandler === 'function') {
        setRuntimeHandler.call(runtime, handler);
        dispose = () => {
          if (installedManualReviewRuntime !== runtime) return;
          setRuntimeHandler.call(runtime, null);
          clearIfCurrent();
        };
      } else if (typeof setRouterHandler === 'function') {
        setRouterHandler.call(runtime.services.eventRouter, handler);
        dispose = () => {
          if (installedManualReviewRuntime !== runtime) return;
          setRouterHandler.call(runtime.services.eventRouter, null);
          clearIfCurrent();
        };
      } else {
        const host = runtime.services.host;
        const unsubscribe = onManualOptimizationReview(async (event: ManualOptimizationReviewEvent): Promise<void> => {
          const capturedChatId = host.getChatId() ?? '';
          const expectedOriginal = event.originalContent ?? event.message.mes;
          const decision = await handler(event);
          if (!decision || typeof decision !== 'object' || decision.action !== 'apply' || !decision.content) return;
          if (capturedChatId && (host.getChatId() ?? '') !== capturedChatId) return;
          const chat = host.getChat();
          const floor = chat[event.floorIndex];
          if (!floor || floor.mes !== expectedOriginal) return;
          // TB-08: fallback write-back also persists the message `extra`.
          const next = chat.map((msg, idx) => (idx === event.floorIndex
            ? {
              ...msg,
              mes: decision.content!,
              extra: buildPersistedOptimizationExtra(msg.extra, expectedOriginal, Date.now(), msg['message_id']),
            }
            : msg));
          const ok = await host.setChatMessages(next);
          if (ok && typeof host.saveChat === 'function') await host.saveChat();
        });
        dispose = () => {
          if (installedManualReviewRuntime !== runtime) return;
          unsubscribe();
          clearIfCurrent();
        };
      }
      installedManualReviewRuntime = runtime;
      installedManualReviewDispose = dispose;
      return dispose;
    },
  },
});

/**
 * Root-boot entry point for the manual Diff-review handler. App bootstrap
 * (`presentation-v2/bootstrap/mount.ts` + `presentation-v3/App.vue`) calls
 * this during root app mount so manual confirmation is active immediately
 * after TT startup — without the user first visiting `ContentReplacePage`.
 * Registration is idempotent per bound runtime (see
 * `installManualOptimizationReviewHandler`); an unbound runtime yields a
 * no-op disposer, and boot must never fail because of this wiring.
 */
export function installManualOptimizationReviewHandlerAtBoot_ACU(pinia?: Pinia): () => void {
  try {
    return useContentReplaceStore(pinia).installManualOptimizationReviewHandler();
  } catch (error) {
    getUiLogger().warn('[ACU-V2] 手动优化复核处理器的启动注册失败:', error);
    return () => {};
  }
}

/** TB-05 root-boot entry point for the auto-chain applied-review handler. */
export function installOptimizationAppliedHandlerAtBoot_ACU(pinia?: Pinia): () => void {
  try {
    return useContentReplaceStore(pinia).installOptimizationAppliedHandler();
  } catch (error) {
    getUiLogger().warn('[ACU-V2] 正文替换完成复核处理器的启动注册失败:', error);
    return () => {};
  }
}
