/**
 * usePlotWorldbookAgentControl — Agent 世界书总控（模式 / 范围 / 提示词 / Skill 化）
 *
 * Backed by `src/` (`services.worldbook`, `services.settings`, `services.host`).
 * Zero legacy imports. Safe when `getUiBridge() === null`.
 */
import { computed, onScopeDispose, ref } from 'vue';
import type { AgentWorldbookControlMode } from '../../domain/m4-contracts';
import {
  buildDefaultAgentDecisionPromptSegments,
  buildDefaultAgentSkillifyPromptSegments,
  type SkillifyEntriesOptions,
  type SkillifyEntriesResult,
} from '../../domain/worldbook/agent-skill-engine';
import type { WorldbookDomainService } from '../../domain/worldbook/worldbook-domain';
import {
  getUiBridge,
  readSectionFromSettings,
  writeSectionToSettings,
} from '../../ui-bridge/runtime-context';
import { plotCopy } from '../copy/plot-copy';
import { useDialogStore } from '../stores/dialog-store';
import { useToastStore } from '../stores/toast-store';
import {
  createEmptyAgentSnapshot,
  readAgentSnapshotFromSettings,
  resolveUiSkillMetaForEntry,
  type AgentWorldbookControlSnapshot_ACU,
} from './worldbook-entry-display';

export type AgentWorldbookBusyAction = 'restore' | 'skillify' | 'clearSkillMeta' | null;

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

export type AgentPlotExecutionMode_ACU = 'sequential' | 'concurrent';
export type AgentWorldbookControlMode_ACU = AgentWorldbookControlMode | 'passive';
export type AgentWorldbookScope_ACU = {
  source: 'character' | 'manual';
  manualSelection: string[];
};
export type PromptSegment_ACU = {
  role: string;
  content: string;
  deletable?: boolean;
};

export type AgentPromptKind_ACU = 'decision' | 'skillify';
export type AgentContextSettingKey_ACU = keyof AgentContextSettings_ACU;
export type AgentPlotExecutionModeSetting_ACU = AgentPlotExecutionMode_ACU;
export type AgentWorldbookConfigSource_ACU = 'default' | 'worldbook' | 'legacy_settings';

export interface AgentSkillifyCursor_ACU {
  bookName: string;
  uid: string;
}

export interface AgentSkillifySelectedEntry_ACU {
  bookName: string;
  uid: number;
}

export interface AgentSkillifyBatchStats_ACU {
  totalMatched: number;
  selectedForRun: number;
  remaining: number;
  truncated: boolean;
  /** Entries skipped because usable Skill metadata already existed. */
  skipped?: number;
}

interface AgentApiPresetOption {
  value: string;
  label: string;
}

interface AgentWorldbookControlState {
  mode: AgentWorldbookControlMode_ACU;
  enabled: boolean;
  agentPlotExecutionMode: AgentPlotExecutionMode_ACU;
  agentApiPreset: string;
  agentSkillApiPreset: string;
  agentDecisionConcurrency: number;
  maxSkillifyConcurrency: number;
  worldbookScope: AgentWorldbookScope_ACU;
  contextSettings: AgentContextSettings_ACU;
  contextSettingsConfigured?: boolean;
  agentDecisionPromptSegments: PromptSegment_ACU[];
  agentSkillifyPromptSegments: PromptSegment_ACU[];
  /** Where the control state was read from (drives the config status line). */
  configOrigin: 'primary' | 'legacy' | 'none';
}

const AGENT_CONTROL_SECTION_KEY = 'agentWorldbookControl';
const AGENT_PROMPT_TEMPLATE_DEFAULTS_SECTION_KEY = 'agentPromptTemplateDefaults';

export const AGENT_CONTEXT_SETTINGS_LIMITS_ACU: Record<AgentContextSettingKey_ACU, { min: number }> = {
  decisionRecentContextCharLimit: { min: 1 },
  decisionPreviousPlotCharLimit: { min: 1 },
  decisionWorldbookContentPreviewLimit: { min: 200 },
  decisionWorldbookCandidateLimit: { min: 1 },
  skillifyContentPreviewLimit: { min: 200 },
  skillifyMaxEntries: { min: 1 },
  plotWorldbookScanMessageLimit: { min: 1 },
  agentAiMaxRetries: { min: 1 },
  greenlightMinTkBudget: { min: 0 },
  greenlightMaxTkBudget: { min: 1 },
};

const DEFAULT_AGENT_CONTEXT_SETTINGS: AgentContextSettings_ACU = {
  decisionRecentContextCharLimit: 10,
  decisionPreviousPlotCharLimit: 1,
  decisionWorldbookContentPreviewLimit: 800,
  decisionWorldbookCandidateLimit: 80,
  skillifyContentPreviewLimit: 1200,
  skillifyMaxEntries: 40,
  plotWorldbookScanMessageLimit: 8,
  agentAiMaxRetries: 3,
  greenlightMinTkBudget: 0,
  greenlightMaxTkBudget: 4000,
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toEditablePromptSegments(
  segments: readonly { role: string; content: string }[],
): PromptSegment_ACU[] {
  // Single source of truth: the engine's built-in defaults, whose JSON
  // schemas (`selectedUids/greenlight/reasoning` and
  // `skillName/summary/triggers`) are exactly what the engine parsers
  // accept. The UI must never ship a divergent default protocol.
  return segments.map(seg => ({
    role: seg.role,
    content: seg.content,
    deletable: seg.role !== 'system',
  }));
}

function getDefaultDecisionPromptSegments(): PromptSegment_ACU[] {
  return toEditablePromptSegments(buildDefaultAgentDecisionPromptSegments());
}

function getDefaultSkillifyPromptSegments(): PromptSegment_ACU[] {
  return toEditablePromptSegments(buildDefaultAgentSkillifyPromptSegments());
}

function clonePromptSegments(segments: readonly PromptSegment_ACU[] | undefined): PromptSegment_ACU[] {
  if (!Array.isArray(segments)) return [];
  return segments.map(seg => ({
    role: typeof seg?.role === 'string' && seg.role.trim() ? seg.role.trim() : 'user',
    content: typeof seg?.content === 'string' ? seg.content : '',
    deletable: seg?.deletable !== false,
  }));
}

function normalizeEditablePromptSegments(
  segments: readonly PromptSegment_ACU[],
  fallback: readonly PromptSegment_ACU[],
): PromptSegment_ACU[] {
  const cleaned = clonePromptSegments(segments).filter(seg => seg.content.trim().length > 0 || seg.deletable === false);
  return cleaned.length > 0 ? cleaned : clonePromptSegments(fallback);
}

function normalizeContextSettings(raw: unknown): AgentContextSettings_ACU {
  const src = isPlainRecord(raw) ? raw : {};
  const next = { ...DEFAULT_AGENT_CONTEXT_SETTINGS };
  (Object.keys(DEFAULT_AGENT_CONTEXT_SETTINGS) as AgentContextSettingKey_ACU[]).forEach((key) => {
    // `decisionRecentContextCharLimit` is a legacy misnomer: the value is a
    // count of recent AI layers (1 layer = 1 AI reply + its preceding user
    // input), never a character count. Accept the explicit layer alias too.
    const rawValue = key === 'decisionRecentContextCharLimit'
      ? (src[key] ?? (src as Record<string, unknown>)['decisionRecentContextLayers'])
      : src[key];
    const val = Number(rawValue);
    const min = AGENT_CONTEXT_SETTINGS_LIMITS_ACU[key].min;
    if (Number.isFinite(val)) {
      next[key] = Math.max(min, Math.trunc(val));
    }
  });
  return next;
}

function cloneContextSettings(value: AgentContextSettings_ACU): AgentContextSettings_ACU {
  return { ...value };
}

function parseFiniteIntegerInput(value: unknown): number | null {
  if (typeof value === 'string' && !value.trim()) return null;
  const raw = Number(value);
  return Number.isFinite(raw) ? Math.trunc(raw) : null;
}

function normalizePositiveInt(value: unknown): number | null {
  const raw = parseFiniteIntegerInput(value);
  return raw === null ? null : Math.max(1, Math.min(Number.MAX_SAFE_INTEGER, raw));
}

function moveSegment(segments: PromptSegment_ACU[], index: number, delta: -1 | 1): PromptSegment_ACU[] {
  const target = index + delta;
  if (index < 0 || index >= segments.length || target < 0 || target >= segments.length) return segments;
  const next = clonePromptSegments(segments);
  const [item] = next.splice(index, 1);
  if (item) next.splice(target, 0, item);
  return next;
}

function countSnapshotEntries(snapshot: AgentWorldbookControlSnapshot_ACU): number {
  return Object.values(snapshot.books || {}).reduce(
    (sum, entries) => sum + (Array.isArray(entries) ? entries.length : 0),
    0,
  );
}

function cloneWorldbookScope(scope: AgentWorldbookScope_ACU): AgentWorldbookScope_ACU {
  return {
    source: scope.source === 'manual' ? 'manual' : 'character',
    manualSelection: Array.isArray(scope.manualSelection) ? [...scope.manualSelection] : [],
  };
}

/** Legacy nesting used by pre-rewrite builds: `plotSettings.agentWorldbookControl`. */
function readLegacyPlotSettingsRecord(): Record<string, unknown> {
  const plot = readSectionFromSettings<unknown>('plotSettings', null);
  return isPlainRecord(plot) ? plot : {};
}

/** Primary control section, falling back to the legacy `plotSettings` nesting (mirrors the engine). */
function readAgentControlSectionRawWithOrigin(): {
  section: Record<string, unknown>;
  origin: 'primary' | 'legacy' | 'none';
} {
  const primary = readSectionFromSettings<unknown>(AGENT_CONTROL_SECTION_KEY, null);
  if (isPlainRecord(primary)) {
    return { section: primary, origin: 'primary' };
  }
  const legacy = readLegacyPlotSettingsRecord()['agentWorldbookControl'];
  if (isPlainRecord(legacy)) {
    return { section: legacy, origin: 'legacy' };
  }
  return { section: {}, origin: 'none' };
}

function pickPromptSegmentsArray(
  ...candidates: unknown[]
): PromptSegment_ACU[] {
  for (const candidate of candidates) {
    if (Array.isArray(candidate) && candidate.length > 0) {
      return candidate as PromptSegment_ACU[];
    }
  }
  return [];
}

function readGlobalPromptTemplateDefaults(): {
  agentDecisionPromptSegments: PromptSegment_ACU[];
  agentSkillifyPromptSegments: PromptSegment_ACU[];
} {
  const rawPrimary = readSectionFromSettings<unknown>(AGENT_PROMPT_TEMPLATE_DEFAULTS_SECTION_KEY, null);
  const legacyTemplates = readLegacyPlotSettingsRecord()['agentPromptTemplates'];
  const raw: Record<string, unknown> = isPlainRecord(rawPrimary)
    ? rawPrimary
    : (isPlainRecord(legacyTemplates) ? legacyTemplates : {});
  const promptTemplates = isPlainRecord(raw['promptTemplates']) ? raw['promptTemplates'] : {};
  return {
    agentDecisionPromptSegments: normalizeEditablePromptSegments(
      pickPromptSegmentsArray(
        raw.agentDecisionPromptSegments,
        raw['decisionPromptSegments'],
        promptTemplates['decision'],
        promptTemplates['agentDecisionPromptSegments'],
        raw['decision'],
      ),
      getDefaultDecisionPromptSegments(),
    ),
    agentSkillifyPromptSegments: normalizeEditablePromptSegments(
      pickPromptSegmentsArray(
        raw.agentSkillifyPromptSegments,
        raw['skillifyPromptSegments'],
        promptTemplates['skillify'],
        promptTemplates['agentSkillifyPromptSegments'],
        raw['skillify'],
      ),
      getDefaultSkillifyPromptSegments(),
    ),
  };
}

function readControlState(): AgentWorldbookControlState {
  const bridge = getUiBridge();
  const domainMode = bridge?.runtime.services.worldbook.getAgentControlMode();
  const { section: rec, origin } = readAgentControlSectionRawWithOrigin();
  const defaults = readGlobalPromptTemplateDefaults();
  const promptTemplates = isPlainRecord(rec['promptTemplates']) ? rec['promptTemplates'] : {};

  const rawMode = rec.mode === 'agent' || rec.mode === 'passive' || rec.mode === 'disabled'
    ? rec.mode
    : (domainMode ?? 'disabled');

  const rawScope = isPlainRecord(rec.worldbookScope) ? rec.worldbookScope : {};
  const worldbookScope: AgentWorldbookScope_ACU = {
    source: rawScope.source === 'manual' ? 'manual' : 'character',
    manualSelection: Array.isArray(rawScope.manualSelection)
      ? [...new Set(rawScope.manualSelection.map(name => String(name ?? '').trim()).filter(Boolean))]
      : [],
  };

  return {
    mode: rawMode,
    enabled: rawMode !== 'disabled',
    agentPlotExecutionMode: rec.agentPlotExecutionMode === 'sequential' ? 'sequential' : 'concurrent',
    agentApiPreset: typeof rec.agentApiPreset === 'string' ? rec.agentApiPreset.trim() : '',
    agentSkillApiPreset: typeof rec.agentSkillApiPreset === 'string' ? rec.agentSkillApiPreset.trim() : '',
    agentDecisionConcurrency: normalizePositiveInt(rec.agentDecisionConcurrency) ?? 1,
    maxSkillifyConcurrency: normalizePositiveInt(rec.maxSkillifyConcurrency) ?? 3,
    worldbookScope,
    contextSettings: normalizeContextSettings(rec.contextSettings),
    contextSettingsConfigured: rec.contextSettingsConfigured === true,
    agentDecisionPromptSegments: normalizeEditablePromptSegments(
      pickPromptSegmentsArray(
        rec.agentDecisionPromptSegments,
        rec['decisionPromptSegments'],
        promptTemplates['decision'],
        promptTemplates['agentDecisionPromptSegments'],
      ),
      defaults.agentDecisionPromptSegments,
    ),
    agentSkillifyPromptSegments: normalizeEditablePromptSegments(
      pickPromptSegmentsArray(
        rec.agentSkillifyPromptSegments,
        rec['skillifyPromptSegments'],
        promptTemplates['skillify'],
        promptTemplates['agentSkillifyPromptSegments'],
      ),
      defaults.agentSkillifyPromptSegments,
    ),
    configOrigin: origin,
  };
}

function getApiPresetOptions(): AgentApiPresetOption[] {
  const seen = new Set<string>();
  const options: AgentApiPresetOption[] = [{
    value: '',
    label: plotCopy.agentControl.apiPresets.followCurrentLabel,
  }];
  const bridge = getUiBridge();
  if (!bridge) return options;
  const presets = bridge.runtime.services.settings.listApiPresets();
  for (const preset of presets) {
    const name = typeof preset.name === 'string' ? preset.name.trim() : '';
    if (!name || seen.has(name)) continue;
    seen.add(name);
    options.push({ value: name, label: name });
  }
  return options;
}

function normalizeApiPresetName(value: unknown): string {
  const name = String(value || '').trim();
  if (!name) return '';
  return getApiPresetOptions().some(option => option.value === name) ? name : '';
}

async function resolveTargetBookNames(scope: AgentWorldbookScope_ACU): Promise<string[]> {
  if (scope.source === 'manual') {
    return [...new Set(scope.manualSelection.map(n => n.trim()).filter(Boolean))];
  }
  const bridge = getUiBridge();
  if (!bridge || !bridge.runtime.services.host.isWorldbookAvailable()) return [];
  const binding = await bridge.runtime.services.host.getCharacterWorldbookBinding();
  const names: string[] = [];
  if (binding.primary) names.push(binding.primary.trim());
  for (const extra of binding.additional) {
    const trimmed = extra.trim();
    if (trimmed && !names.includes(trimmed)) names.push(trimmed);
  }
  return names.filter(Boolean);
}

export function usePlotWorldbookAgentControl() {
  let activeSkillifyAbort: AbortController | null = null;
  onScopeDispose(() => {
    activeSkillifyAbort?.abort();
    activeSkillifyAbort = null;
  });

  const toast = useToastStore();
  const dialog = useDialogStore();
  const mode = ref<AgentWorldbookControlMode_ACU>('disabled');
  const agentPlotExecutionMode = ref<AgentPlotExecutionMode_ACU>('concurrent');
  const agentApiPreset = ref('');
  const agentSkillApiPreset = ref('');
  const agentDecisionConcurrency = ref(1);
  const maxSkillifyConcurrency = ref(3);
  const worldbookScope = ref<AgentWorldbookScope_ACU>({ source: 'character', manualSelection: [] });
  const snapshot = ref<AgentWorldbookControlSnapshot_ACU>(createEmptyAgentSnapshot());
  const busy = ref<AgentWorldbookBusyAction>(null);
  const configSource = ref<AgentWorldbookConfigSource_ACU>('default');
  const configBookName = ref('');
  const writableConfigBookName = ref('');
  const configReason = ref('');
  const contextSettings = ref<AgentContextSettings_ACU>(normalizeContextSettings(undefined));
  const agentDecisionPromptSegments = ref<PromptSegment_ACU[]>(getDefaultDecisionPromptSegments());
  const agentSkillifyPromptSegments = ref<PromptSegment_ACU[]>(getDefaultSkillifyPromptSegments());
  const skillifyCursor = ref<AgentSkillifyCursor_ACU | undefined>();
  const skillifyBatchStats = ref<AgentSkillifyBatchStats_ACU | null>(null);
  const globalPromptTemplates = ref(readGlobalPromptTemplateDefaults());
  const isReady = ref(false);
  const initializationFailed = ref(false);
  let initialization: Promise<void> | null = null;

  const isAgentMode = computed(() => mode.value === 'agent');
  const snapshotEntryCount = computed(() => countSnapshotEntries(snapshot.value));
  const apiPresetOptions = computed<AgentApiPresetOption[]>(getApiPresetOptions);
  const configStatusText = computed(() => plotCopy.agentControl.config.status({
    source: configSource.value,
    bookName: configBookName.value,
    writableBookName: writableConfigBookName.value,
    reason: configReason.value,
  }));

  let skillifyScopeIdentity = '';

  function clearSkillifyBatchState(): void {
    skillifyCursor.value = undefined;
    skillifyBatchStats.value = null;
  }

  /** Book names that still hold taken-over entries in the persisted snapshot. */
  function snapshotBookNames(): string[] {
    return Object.keys(snapshot.value.books || {});
  }

  function unionBookNames(...lists: readonly (readonly string[] | undefined)[]): string[] {
    const out: string[] = [];
    for (const list of lists) {
      for (const name of list ?? []) {
        const trimmed = String(name ?? '').trim();
        if (trimmed && !out.includes(trimmed)) out.push(trimmed);
      }
    }
    return out;
  }

  /**
   * Re-runs physical takeover for the current scope. The domain restores
   * snapshot books that fell out of scope first, so books removed from the
   * scope (or left behind by a character switch) never stay disabled.
   */
  async function syncTakeoverForScope(scope: AgentWorldbookScope_ACU): Promise<void> {
    const bridge = getUiBridge();
    if (!bridge) return;
    try {
      const targetBooks = await resolveTargetBookNames(scope);
      const result = await bridge.runtime.services.worldbook.setAgentControlMode('agent', {
        bookNames: targetBooks,
        runTakeover: true,
      });
      snapshot.value = readAgentSnapshotFromSettings();
      if (!result.ok || result.failed > 0) {
        toast.warning(`Agent 世界书范围已更新，但物理接管未完全完成：${result.errors.join('；') || 'unknown'}`, { muteable: false });
      }
    } catch (error: unknown) {
      snapshot.value = readAgentSnapshotFromSettings();
      const msg = error instanceof Error ? error.message : '未知错误';
      toast.warning(`Agent 世界书范围已更新，但物理接管失败：${msg}`, { muteable: false });
    }
  }

  function applyControlToRefs(control: AgentWorldbookControlState): void {
    mode.value = control.mode;
    agentPlotExecutionMode.value = control.agentPlotExecutionMode;
    agentApiPreset.value = normalizeApiPresetName(control.agentApiPreset);
    agentSkillApiPreset.value = normalizeApiPresetName(control.agentSkillApiPreset);
    agentDecisionConcurrency.value = normalizePositiveInt(control.agentDecisionConcurrency) ?? 1;
    maxSkillifyConcurrency.value = normalizePositiveInt(control.maxSkillifyConcurrency) ?? 3;
    worldbookScope.value = cloneWorldbookScope(control.worldbookScope);
    contextSettings.value = cloneContextSettings(normalizeContextSettings(control.contextSettings));
    agentDecisionPromptSegments.value = clonePromptSegments(control.agentDecisionPromptSegments);
    agentSkillifyPromptSegments.value = clonePromptSegments(control.agentSkillifyPromptSegments);
  }

  async function refresh(): Promise<void> {
    const control = readControlState();
    const nextSnapshot = readAgentSnapshotFromSettings();
    globalPromptTemplates.value = readGlobalPromptTemplateDefaults();
    const nextIdentity = JSON.stringify({
      scope: cloneWorldbookScope(control.worldbookScope),
      selectionSignature: nextSnapshot.selectionSignature,
    });
    if (skillifyScopeIdentity && skillifyScopeIdentity !== nextIdentity) {
      clearSkillifyBatchState();
    }
    skillifyScopeIdentity = nextIdentity;
    // Report where the control state actually came from instead of always
    // claiming "default config". Legacy-nested settings are surfaced as
    // `legacy_settings`; the primary settings section is the current store.
    configSource.value = control.configOrigin === 'legacy' ? 'legacy_settings' : 'default';
    configBookName.value = '';
    writableConfigBookName.value = control.worldbookScope.manualSelection[0] ?? '';
    configReason.value = '';
    applyControlToRefs(control);
    snapshot.value = nextSnapshot;
  }

  async function writeControlPatch(patch: Partial<AgentWorldbookControlState>): Promise<boolean> {
    if (!isReady.value) {
      toast.warning(
        initializationFailed.value
          ? 'Agent 世界书配置读取失败，已拒绝保存以避免默认值覆盖已保存配置。'
          : 'Agent 世界书配置仍在加载，已拒绝保存以避免覆盖已保存提示词。',
        { muteable: false },
      );
      return false;
    }
    const bridge = getUiBridge();
    if (!bridge) {
      // Headless fallback: apply locally without throwing.
      applyControlToRefs({ ...readControlState(), ...patch });
      return true;
    }
    const ok = await writeSectionToSettings<Record<string, unknown>>(
      AGENT_CONTROL_SECTION_KEY,
      current => ({
        ...(isPlainRecord(current) ? current : {}),
        ...patch,
      }),
      {},
    );
    if (!ok) {
      toast.error(plotCopy.agentControl.config.saveFailed('save_failed'), { muteable: false });
      return false;
    }
    await refresh();
    return true;
  }

  async function setMode(next: AgentWorldbookControlMode_ACU, mountedBookNames: string[] = []): Promise<boolean> {
    const patch: Partial<AgentWorldbookControlState> = { mode: next, enabled: next !== 'disabled' };
    const scope = worldbookScope.value;
    if (next === 'agent' && scope.source === 'manual' && mountedBookNames.length > 0) {
      patch.worldbookScope = {
        source: 'manual',
        manualSelection: [...new Set([...scope.manualSelection, ...mountedBookNames])],
      };
    }
    const saved = await writeControlPatch(patch);
    if (!saved) return false;

    const bridge = getUiBridge();
    if (next === 'agent' && bridge) {
      try {
        const targetBooks = await resolveTargetBookNames(patch.worldbookScope ?? scope);
        const result = await bridge.runtime.services.worldbook.setAgentControlMode('agent', {
          bookNames: targetBooks,
          runTakeover: true,
        });
        snapshot.value = readAgentSnapshotFromSettings();
        if (!result.ok || result.failed > 0) {
          toast.warning(`Agent 世界书已切换为接管模式，但物理接管未完全完成：${result.errors.join('；') || 'unknown'}`, { muteable: false });
          return true;
        }
      } catch (error: unknown) {
        snapshot.value = readAgentSnapshotFromSettings();
        const msg = error instanceof Error ? error.message : '未知错误';
        toast.warning(`Agent 世界书已切换为接管模式，但物理接管失败：${msg}`, { muteable: false });
        return true;
      }
      toast.info(plotCopy.agentControl.modeChanged.agent, { muteable: false });
      return true;
    }

    if (next === 'disabled' && bridge) {
      try {
        // Restore across every previously taken-over book (snapshot union),
        // not just the current scope — books that left the scope earlier
        // must not stay disabled forever.
        const targetBooks = unionBookNames(
          await resolveTargetBookNames(scope),
          snapshotBookNames(),
        );
        const result = await bridge.runtime.services.worldbook.setAgentControlMode('disabled', {
          bookNames: targetBooks,
          restoreOnDisable: true,
        });
        snapshot.value = readAgentSnapshotFromSettings();
        if (!result.ok || result.failed > 0) {
          toast.warning(`Agent 世界书已关闭，但恢复受控条目未完全完成：${result.errors.join('；') || 'unknown'}`, { muteable: false });
          return true;
        }
        toast.info(plotCopy.agentControl.modeChanged.disabled, { muteable: false });
        return true;
      } catch (error: unknown) {
        snapshot.value = readAgentSnapshotFromSettings();
        const msg = error instanceof Error ? error.message : '未知错误';
        toast.warning(`Agent 世界书已关闭，但恢复受控条目失败：${msg}`, { muteable: false });
        return true;
      }
    }

    toast.info(plotCopy.agentControl.modeChanged[next], { muteable: false });
    return true;
  }

  async function setAgentPlotExecutionMode(next: AgentPlotExecutionMode_ACU): Promise<boolean> {
    return writeControlPatch({ agentPlotExecutionMode: next === 'concurrent' ? 'concurrent' : 'sequential' });
  }

  async function setAgentApiPreset(next: string): Promise<void> {
    await writeControlPatch({ agentApiPreset: normalizeApiPresetName(next) });
  }

  async function setAgentSkillApiPreset(next: string): Promise<void> {
    await writeControlPatch({ agentSkillApiPreset: normalizeApiPresetName(next) });
  }

  async function setWorldbookScope(
    source: AgentWorldbookScope_ACU['source'],
    manualSelection = worldbookScope.value.manualSelection,
  ): Promise<boolean> {
    const normalizedSource = source === 'manual' ? 'manual' : 'character';
    const normalizedSelection = normalizedSource === 'manual'
      ? [...new Set((Array.isArray(manualSelection) ? manualSelection : []).map(name => String(name || '').trim()).filter(Boolean))]
      : [];
    const nextScope: AgentWorldbookScope_ACU = {
      source: normalizedSource,
      manualSelection: normalizedSelection,
    };
    const saved = await writeControlPatch({ worldbookScope: nextScope });
    if (!saved) return false;
    // While Agent takeover is active, a scope change must physically
    // restore books that left the scope and take over the new scope;
    // merely rewriting the setting would strand old entries disabled.
    if (mode.value === 'agent') {
      await syncTakeoverForScope(nextScope);
    }
    return true;
  }

  async function toggleWorldbookScopeBook(name: string, checked: boolean): Promise<boolean> {
    const normalizedName = String(name || '').trim();
    if (!normalizedName) return false;
    const selected = new Set(worldbookScope.value.manualSelection);
    if (checked) selected.add(normalizedName);
    else selected.delete(normalizedName);
    return setWorldbookScope('manual', Array.from(selected));
  }

  async function setAgentDecisionConcurrency(value: unknown): Promise<boolean> {
    const next = normalizePositiveInt(value);
    if (next === null) return false;
    return writeControlPatch({ agentDecisionConcurrency: next });
  }

  async function setMaxSkillifyConcurrency(value: unknown): Promise<boolean> {
    const next = normalizePositiveInt(value);
    if (next === null) return false;
    return writeControlPatch({ maxSkillifyConcurrency: next });
  }

  async function setContextSetting(key: AgentContextSettingKey_ACU, value: unknown): Promise<boolean> {
    const raw = parseFiniteIntegerInput(value);
    if (raw === null) return false;
    const next = normalizeContextSettings({ ...contextSettings.value, [key]: raw });
    return writeControlPatch({ contextSettings: next, contextSettingsConfigured: true });
  }

  async function resetContextSettings(): Promise<void> {
    await writeControlPatch({
      contextSettings: normalizeContextSettings(undefined),
      contextSettingsConfigured: true,
    });
  }

  async function setPromptSegments(kind: AgentPromptKind_ACU, segments: PromptSegment_ACU[]): Promise<void> {
    const fallback = kind === 'decision'
      ? globalPromptTemplates.value.agentDecisionPromptSegments
      : globalPromptTemplates.value.agentSkillifyPromptSegments;
    const normalized = normalizeEditablePromptSegments(segments, fallback);
    if (kind === 'decision') {
      await writeControlPatch({ agentDecisionPromptSegments: normalized });
    } else {
      await writeControlPatch({ agentSkillifyPromptSegments: normalized });
    }
  }

  async function savePromptSegmentsToCurrentWorldbook(
    decisionSegments: PromptSegment_ACU[],
    skillifySegments: PromptSegment_ACU[],
  ): Promise<boolean> {
    const decision = normalizeEditablePromptSegments(
      decisionSegments,
      globalPromptTemplates.value.agentDecisionPromptSegments,
    );
    const skillify = normalizeEditablePromptSegments(
      skillifySegments,
      globalPromptTemplates.value.agentSkillifyPromptSegments,
    );
    return writeControlPatch({
      agentDecisionPromptSegments: decision,
      agentSkillifyPromptSegments: skillify,
    });
  }

  function getBuiltInPromptSegments(kind: AgentPromptKind_ACU): PromptSegment_ACU[] {
    return kind === 'decision' ? getDefaultDecisionPromptSegments() : getDefaultSkillifyPromptSegments();
  }

  async function savePromptSegmentsAsGlobalTemplate(
    decisionSegments: PromptSegment_ACU[],
    skillifySegments: PromptSegment_ACU[],
  ): Promise<boolean> {
    if (!isReady.value) {
      toast.warning('Agent 世界书配置仍在加载，已拒绝保存以避免覆盖已保存提示词。', { muteable: false });
      return false;
    }
    const payload = {
      agentDecisionPromptSegments: normalizeEditablePromptSegments(decisionSegments, getDefaultDecisionPromptSegments()),
      agentSkillifyPromptSegments: normalizeEditablePromptSegments(skillifySegments, getDefaultSkillifyPromptSegments()),
    };
    const bridge = getUiBridge();
    if (!bridge) {
      globalPromptTemplates.value = payload;
      return true;
    }
    const ok = await writeSectionToSettings<typeof payload>(
      AGENT_PROMPT_TEMPLATE_DEFAULTS_SECTION_KEY,
      () => payload,
      payload,
    );
    if (!ok) {
      toast.error('全局 Agent 提示词模板保存失败。', { muteable: false });
      return false;
    }
    globalPromptTemplates.value = readGlobalPromptTemplateDefaults();
    return true;
  }

  async function addPromptSegment(kind: AgentPromptKind_ACU, position: 'top' | 'bottom'): Promise<void> {
    const current = kind === 'decision' ? agentDecisionPromptSegments.value : agentSkillifyPromptSegments.value;
    const next = clonePromptSegments(current);
    const segment: PromptSegment_ACU = { role: 'user', content: '', deletable: true };
    if (position === 'top') next.unshift(segment);
    else next.push(segment);
    await setPromptSegments(kind, next);
  }

  async function updatePromptSegment(
    kind: AgentPromptKind_ACU,
    index: number,
    patch: Partial<PromptSegment_ACU>,
  ): Promise<void> {
    const current = kind === 'decision' ? agentDecisionPromptSegments.value : agentSkillifyPromptSegments.value;
    const existing = current[index];
    if (!existing) return;
    const next = clonePromptSegments(current);
    next[index] = { ...existing, ...patch };
    await setPromptSegments(kind, next);
  }

  async function deletePromptSegment(kind: AgentPromptKind_ACU, index: number): Promise<void> {
    const current = kind === 'decision' ? agentDecisionPromptSegments.value : agentSkillifyPromptSegments.value;
    if (index < 0 || index >= current.length || current[index]?.deletable === false) return;
    const next = clonePromptSegments(current);
    next.splice(index, 1);
    await setPromptSegments(kind, next);
  }

  async function movePromptSegment(kind: AgentPromptKind_ACU, index: number, delta: -1 | 1): Promise<void> {
    const current = kind === 'decision' ? agentDecisionPromptSegments.value : agentSkillifyPromptSegments.value;
    await setPromptSegments(kind, moveSegment(current, index, delta));
  }

  async function restore(): Promise<boolean> {
    if (busy.value) return false;
    const confirmed = await dialog.confirm(plotCopy.agentControl.restore.confirm);
    if (!confirmed || busy.value) return false;
    busy.value = 'restore';
    try {
      const saved = await writeControlPatch({ mode: 'disabled', enabled: false });
      if (!saved) return false;
      const bridge = getUiBridge();
      if (!bridge) {
        toast.info(plotCopy.agentControl.restore.noop, { muteable: false });
        return true;
      }
      const targetBooks = unionBookNames(
        await resolveTargetBookNames(worldbookScope.value),
        snapshotBookNames(),
      );
      const result = await bridge.runtime.services.worldbook.setAgentControlMode('disabled', {
        bookNames: targetBooks,
        restoreOnDisable: true,
      });
      await refresh();
      snapshot.value = readAgentSnapshotFromSettings();
      if (!result.ok || result.failed > 0) {
        toast.warning(`部分世界书条目恢复失败：${result.errors.join('；') || 'unknown'}`, { muteable: false });
        return result.updated > 0 || result.failed > 0;
      }
      if (result.updated > 0) {
        toast.success(plotCopy.agentControl.restore.success(), { muteable: false });
        return true;
      }
      toast.info(plotCopy.agentControl.restore.noop, { muteable: false });
      return true;
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : '';
      toast.error(`${plotCopy.agentControl.restore.error}${msg ? `：${msg}` : ''}`, { muteable: false });
      return false;
    } finally {
      busy.value = null;
    }
  }

  async function syncAgentWorldbookTakeoverAfterSkillChange(): Promise<boolean> {
    try {
      await refresh();
      // No active takeover means there is nothing to reconcile — that is a
      // successful no-op, not a failure. Callers (e.g. Skill-meta deletion)
      // must not surface a false "deletion failed" error for it.
      if (!isAgentMode.value) return true;
      const bridge = getUiBridge();
      if (!bridge) return true;
      const targetBooks = await resolveTargetBookNames(worldbookScope.value);
      const result = await bridge.runtime.services.worldbook.setAgentControlMode('agent', {
        bookNames: targetBooks,
        runTakeover: true,
      });
      snapshot.value = readAgentSnapshotFromSettings();
      if (result.failed > 0) {
        toast.warning(`Skill 元数据已更新，但 Agent 世界书接管同步未完全完成：${result.errors.join('；') || 'unknown'}`, { muteable: false });
      }
      return true;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : '未知错误';
      toast.warning(`Skill 元数据已更新，但 Agent 世界书接管同步失败：${msg}`, { muteable: false });
      return false;
    }
  }

  let skillifyConfirmPending = false;

  async function runSkillifyWithOptions(
    optionsPatch: { selectedEntries?: AgentSkillifySelectedEntry_ACU[] } = {},
    bookNames?: string[],
  ): Promise<boolean> {
    if (busy.value || skillifyConfirmPending) return false;
    skillifyConfirmPending = true;
    let confirmed = false;
    try {
      await refresh();
      const confirmCopy = plotCopy.agentControl.skillify.confirm;
      confirmed = await dialog.confirm(bookNames
        ? { ...confirmCopy, message: plotCopy.agentControl.skillify.booksConfirmMessage(bookNames) }
        : optionsPatch.selectedEntries
          ? { ...confirmCopy, message: plotCopy.agentControl.skillify.selectedConfirmMessage(optionsPatch.selectedEntries.length) }
          : confirmCopy);
    } finally {
      skillifyConfirmPending = false;
    }
    if (!confirmed || busy.value) return false;

    const bridge = getUiBridge();
    if (!bridge) return false;

    busy.value = 'skillify';
    const skillifyAbort = new AbortController();
    activeSkillifyAbort = skillifyAbort;
    // UI-06: persistent, updatable progress toast for the whole batch run.
    // The engine exposes no per-entry progress callback, so live updates
    // are emitted at each book boundary (scanning / processing / saving,
    // with cumulative updated/skipped/failed counts); the toast is
    // dismissed in `finally` so it never outlives the run.
    let progressToastId: string | null = null;
    const progressToastOptions = { durationMs: 0, muteable: false, dismissible: false } as const;
    const notifySkillifyProgress = (text: string): void => {
      if (progressToastId && toast.update(progressToastId, 'info', text, progressToastOptions)) return;
      progressToastId = toast.info(text, progressToastOptions);
    };
    const dismissSkillifyProgressToast = (): void => {
      if (!progressToastId) return;
      toast.dismiss(progressToastId);
      progressToastId = null;
    };
    notifySkillifyProgress('正在扫描当前世界书范围内可 Skill 化的条目…');
    try {
      // The public `IWorldbookDomain` surface narrows `skillifyEntries`;
      // the concrete domain also accepts batching/rate-limit options and
      // reports skipped/remaining/cursor. Pass the user's context settings
      // through cleanly instead of silently running an unbounded pass.
      const worldbookDomain = bridge.runtime.services.worldbook as unknown as WorldbookDomainService;
      const ctx = contextSettings.value;
      const skillifyOptions: SkillifyEntriesOptions = {
        contentPreviewLimit: ctx.skillifyContentPreviewLimit,
        maxRetries: ctx.agentAiMaxRetries,
      };

      let totalUpdated = 0;
      let totalFailed = 0;
      let totalMatched = 0;
      let totalSkipped = 0;
      let totalRemaining = 0;
      let firstTruncatedCursor: AgentSkillifyCursor_ACU | undefined;
      let scannedBooks = 0;

      const formatSkillifyProgress = (bookName: string, bookTotal: number): string => {
        const processed = totalUpdated + totalFailed + totalSkipped;
        return `正在 Skill 化「${bookName}」（已扫描 ${scannedBooks}/${bookTotal} 本书）：已处理 ${processed} 条，更新 ${totalUpdated} 条（已保存），跳过 ${totalSkipped} 条，失败 ${totalFailed} 条（失败条目后续批次重试），剩余 ${totalRemaining} 条…`;
      };

      if (optionsPatch.selectedEntries && optionsPatch.selectedEntries.length > 0) {
        const uidsByBook = new Map<string, (number | string)[]>();
        for (const item of optionsPatch.selectedEntries) {
          const list = uidsByBook.get(item.bookName) ?? [];
          list.push(item.uid);
          uidsByBook.set(item.bookName, list);
        }
        for (const [bookName, uids] of uidsByBook) {
          totalMatched += uids.length;
          notifySkillifyProgress(`正在扫描「${bookName}」中已勾选的 ${uids.length} 条条目…`);
          const res: SkillifyEntriesResult = await worldbookDomain.skillifyEntries(
            bookName,
            uids,
            skillifyAbort.signal,
            // Explicit selection: process every selected entry in this run.
            { ...skillifyOptions, maxEntries: uids.length },
          );
          totalUpdated += res.updated;
          totalFailed += res.failed;
          totalSkipped += res.skipped;
          totalRemaining += res.remaining;
          scannedBooks += 1;
          notifySkillifyProgress(formatSkillifyProgress(bookName, uidsByBook.size));
        }
        // Explicit selections are one-shot targets: never read or mutate
        // the whole-library resume cursor here (UI-07).
      } else {
        const hasExplicitBooks = Array.isArray(bookNames) && bookNames.length > 0;
        const targets = hasExplicitBooks
          ? bookNames
          : await resolveTargetBookNames(worldbookScope.value);
        // UI-07: explicit `skillifyBooks(...)` runs (favorite / selected
        // books) must NEVER read the whole-library resume cursor — a
        // previously truncated library run would otherwise skip every
        // entry before the cursor in that book. Only scope-wide runs
        // resume after the persisted cursor; already-skilled entries are
        // additionally skipped by the engine itself.
        const cursor = hasExplicitBooks ? undefined : skillifyCursor.value;
        let cursorArmed = cursor !== undefined;
        for (let targetIndex = 0; targetIndex < targets.length; targetIndex += 1) {
          const bookName = targets[targetIndex]!;
          let cursorUid: number | string | undefined;
          if (cursorArmed && cursor) {
            if (bookName !== cursor.bookName) continue;
            cursorUid = cursor.uid;
            cursorArmed = false;
          }
          notifySkillifyProgress(`正在扫描「${bookName}」可 Skill 化的条目…`);
          const res: SkillifyEntriesResult = await worldbookDomain.skillifyEntries(
            bookName,
            undefined,
            skillifyAbort.signal,
            {
              ...skillifyOptions,
              // Whole-book runs skip entries that already have usable Skill
              // metadata (manual or AI) and stop after one configured batch.
              forceOverwrite: false,
              maxEntries: ctx.skillifyMaxEntries,
              ...(cursorUid !== undefined ? { cursorUid } : {}),
            },
          );
          totalUpdated += res.updated;
          totalFailed += res.failed;
          totalMatched += res.totalMatched;
          totalSkipped += res.skipped;
          totalRemaining += res.remaining;
          scannedBooks += 1;
          notifySkillifyProgress(formatSkillifyProgress(bookName, targets.length));
          if (res.truncated) {
            if (res.nextCursor && !firstTruncatedCursor) {
              firstTruncatedCursor = { bookName, uid: String(res.nextCursor.uid) };
            }
            // Batch cap hit: stop scanning remaining books this run — the
            // cursor resumes on the next run instead of widening the batch.
            break;
          }
        }
      }

      const truncated = totalRemaining > 0;
      skillifyBatchStats.value = {
        totalMatched,
        selectedForRun: totalUpdated + totalFailed,
        remaining: totalRemaining,
        truncated,
        skipped: totalSkipped,
      };
      // UI-07: explicit selections (`skillifyBooks` / `skillifySelected`)
      // neither consume nor overwrite the whole-library cursor, so a later
      // scope-wide run still resumes exactly where it truncated.
      const hasExplicitSelection = (Array.isArray(bookNames) && bookNames.length > 0)
        || (Array.isArray(optionsPatch.selectedEntries) && optionsPatch.selectedEntries.length > 0);
      if (!hasExplicitSelection) {
        skillifyCursor.value = truncated ? firstTruncatedCursor : undefined;
      }

      if (totalUpdated === 0 && totalFailed === 0 && totalSkipped === 0) {
        toast.warning(plotCopy.agentControl.skillify.noCandidates, { muteable: false });
        return false;
      }

      const remainingHint = truncated
        ? `还有 ${totalRemaining} 条待处理，可再次点击「一键 Skill 化」继续。`
        : '';
      const baseText = totalFailed > 0
        ? plotCopy.agentControl.skillify.partial(totalUpdated, totalSkipped, totalFailed)
        : plotCopy.agentControl.skillify.success(totalUpdated, totalSkipped);
      const text = remainingHint ? `${baseText}${remainingHint}` : baseText;
      if (totalFailed > 0) toast.warning(text, { muteable: false });
      else toast.success(text, { muteable: false });

      if (totalUpdated > 0) {
        notifySkillifyProgress('Skill 元数据已保存，正在同步 Agent 世界书接管范围…');
        await syncAgentWorldbookTakeoverAfterSkillChange();
      }
      return totalUpdated > 0;
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : '';
      toast.error(`${plotCopy.agentControl.skillify.error}${msg ? `：${msg}` : ''}`, { muteable: false });
      return false;
    } finally {
      dismissSkillifyProgressToast();
      if (activeSkillifyAbort === skillifyAbort) activeSkillifyAbort = null;
      busy.value = null;
    }
  }

  async function skillifyAll(): Promise<boolean> {
    return runSkillifyWithOptions();
  }

  async function skillifySelected(selectedEntries: AgentSkillifySelectedEntry_ACU[]): Promise<boolean> {
    if (!Array.isArray(selectedEntries) || selectedEntries.length === 0) {
      toast.warning(plotCopy.agentControl.skillify.noSelection, { muteable: false });
      return false;
    }
    return runSkillifyWithOptions({ selectedEntries });
  }

  async function skillifyBooks(bookNames: string[]): Promise<boolean> {
    const names = Array.isArray(bookNames) ? bookNames.filter(name => typeof name === 'string' && name.trim()) : [];
    if (names.length === 0) return false;
    return runSkillifyWithOptions({}, names);
  }

  async function clearSkillMeta(): Promise<boolean> {
    if (busy.value) return false;
    const confirmed = await dialog.confirm({ ...plotCopy.agentControl.clearSkillMeta.confirm, confirmVariant: 'danger' });
    if (!confirmed || busy.value) return false;
    const bridge = getUiBridge();
    if (!bridge) return false;

    busy.value = 'clearSkillMeta';
    try {
      clearSkillifyBatchState();
      // Include snapshot books: entries taken over under a previous scope
      // still carry Skill meta + disabled state and must be cleaned too.
      // Per-entry `deleteSkillMeta` restores taken-over entries to their
      // pre-takeover baseline and removes their snapshot records.
      // PW-34: include books that only exist in the sidecar Skill-meta map,
      // and detect Skill meta via the sidecar first (new Skillification
      // never writes comment blocks — comment-only detection used to skip
      // every sidecar entry and report "no change").
      const sidecarRaw = readSectionFromSettings<unknown>('agentWorldbookSkillMetas', null);
      const sidecarBooks = isPlainRecord(sidecarRaw) ? Object.keys(sidecarRaw) : [];
      const targetBooks = unionBookNames(
        await resolveTargetBookNames(worldbookScope.value),
        snapshotBookNames(),
        sidecarBooks,
      );
      let cleared = 0;
      let failed = 0;
      for (const bookName of targetBooks) {
        const entries = await bridge.runtime.services.host.getWorldbookEntries(bookName).catch((): never[] => []);
        for (const entry of entries) {
          if (!resolveUiSkillMetaForEntry(bookName, entry)) continue;
          const ok = await bridge.runtime.services.worldbook.deleteSkillMeta(bookName, entry.uid);
          if (ok) cleared += 1;
          else failed += 1;
        }
      }
      if (failed === 0) {
        // Orphan mop-up: sidecar metas whose host entry was deleted are not
        // reachable by the per-entry loop above.
        const worldbookDomain = bridge.runtime.services.worldbook as unknown as {
          clearSkillMetas?: (books: readonly string[]) => Promise<number>;
        };
        if (typeof worldbookDomain.clearSkillMetas === 'function') {
          try {
            cleared += await worldbookDomain.clearSkillMetas(targetBooks);
          } catch {
            // Best-effort: the per-entry pass above already cleared live entries.
          }
        }
      }
      await refresh();
      if (failed > 0) {
        toast.warning(plotCopy.agentControl.clearSkillMeta.partial(cleared, 0, failed), { muteable: false });
        return cleared > 0;
      }
      if (cleared > 0) {
        toast.success(plotCopy.agentControl.clearSkillMeta.success(cleared), { muteable: false });
        return true;
      }
      toast.info(plotCopy.agentControl.clearSkillMeta.noop, { muteable: false });
      return false;
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : '';
      toast.error(`${plotCopy.agentControl.clearSkillMeta.error}${msg ? `：${msg}` : ''}`, { muteable: false });
      return false;
    } finally {
      busy.value = null;
    }
  }

  function retryInitialization(): Promise<void> {
    if (initialization) return initialization;
    isReady.value = false;
    initializationFailed.value = false;
    initialization = refresh()
      .then(() => {
        initializationFailed.value = false;
        isReady.value = true;
      })
      .catch(error => {
        initializationFailed.value = true;
        const msg = error instanceof Error ? error.message : '未知错误';
        toast.error(`Agent 世界书配置加载失败：${msg}`, { muteable: false });
      })
      .finally(() => {
        initialization = null;
      });
    return initialization;
  }

  void retryInitialization();

  return {
    mode,
    agentPlotExecutionMode,
    agentApiPreset,
    agentSkillApiPreset,
    agentDecisionConcurrency,
    maxSkillifyConcurrency,
    worldbookScope,
    snapshot,
    busy,
    configSource,
    configBookName,
    writableConfigBookName,
    configStatusText,
    contextSettings,
    contextSettingsLimits: AGENT_CONTEXT_SETTINGS_LIMITS_ACU,
    agentDecisionPromptSegments,
    agentSkillifyPromptSegments,
    globalPromptTemplates,
    skillifyCursor,
    skillifyBatchStats,
    isReady,
    initializationFailed,
    isAgentMode,
    snapshotEntryCount,
    apiPresetOptions,
    refresh,
    retryInitialization,
    setMode,
    setAgentPlotExecutionMode,
    setAgentApiPreset,
    setAgentSkillApiPreset,
    setWorldbookScope,
    toggleWorldbookScopeBook,
    setAgentDecisionConcurrency,
    setMaxSkillifyConcurrency,
    setContextSetting,
    resetContextSettings,
    setPromptSegments,
    savePromptSegmentsToCurrentWorldbook,
    getBuiltInPromptSegments,
    savePromptSegmentsAsGlobalTemplate,
    addPromptSegment,
    updatePromptSegment,
    deletePromptSegment,
    movePromptSegment,
    restore,
    skillifyAll,
    skillifySelected,
    skillifyBooks,
    syncAgentWorldbookTakeoverAfterSkillChange,
    clearSkillMeta,
  };
}
