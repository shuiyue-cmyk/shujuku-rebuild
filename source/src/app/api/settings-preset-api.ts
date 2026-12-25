/**
 * app/api/settings-preset-api.ts — UI launcher, update config params, manual
 * table selection, deprecated/secured API preset stubs, Agent prompt templates
 * & context config, and template preset CRUD.
 *
 * Zero global mutable state, zero side-effect imports, zero legacy imports.
 * ES2020-compatible for both root `tsconfig.json` and `tsconfig.vnext.json`.
 */

import { getSortedSheets } from '../../core/table-model';
import { normalizeTemplatePreset, resolveActiveTemplateJson } from '../../domain/settings/template-preset-manager';
import { UdbChatMetaStore } from '../../infra/persistence/chat-meta-store';
import type { PublicApiMethod, UdbAppServices, UiLauncherHooks } from '../contracts';
import { deepClonePlainValue, isPlainRecord } from './helpers';

const AGENT_PROMPT_CONFIG_SECTION = 'agentPromptConfig';
const MANUAL_SELECTION_SECTION = 'manualSelectedTables';

export interface AgentContextSettingsDto {
  readonly decisionRecentContextCharLimit: number;
  readonly decisionPreviousPlotCharLimit: number;
  readonly decisionWorldbookContentPreviewLimit: number;
  readonly decisionWorldbookCandidateLimit: number;
  readonly skillifyContentPreviewLimit: number;
  readonly skillifyMaxEntries: number;
  readonly plotWorldbookScanMessageLimit: number;
  readonly agentAiMaxRetries: number;
  readonly greenlightMinTkBudget: number;
  readonly greenlightMaxTkBudget: number;
}

export interface AgentPromptSegmentDto {
  readonly role: string;
  readonly content: string;
  readonly deletable: boolean;
  readonly mainSlot?: string;
  readonly isMain?: boolean;
  readonly isMain2?: boolean;
}

export interface AgentPromptTemplatesDto {
  readonly agentDecisionPromptSegments: AgentPromptSegmentDto[];
  readonly agentSkillifyPromptSegments: AgentPromptSegmentDto[];
}

export interface AgentPromptConfigDto extends AgentPromptTemplatesDto {
  readonly contextSettings: AgentContextSettingsDto;
}

interface StoredManualSelection {
  readonly selectedTables: string[];
  readonly hasManualSelection: boolean;
}

function createDefaultAgentContextSettings(): AgentContextSettingsDto {
  return {
    decisionRecentContextCharLimit: 2,
    decisionPreviousPlotCharLimit: 1,
    decisionWorldbookContentPreviewLimit: 1000,
    decisionWorldbookCandidateLimit: 100,
    skillifyContentPreviewLimit: 1200,
    skillifyMaxEntries: 100,
    plotWorldbookScanMessageLimit: 3,
    agentAiMaxRetries: 2,
    greenlightMinTkBudget: 20000,
    greenlightMaxTkBudget: 80000,
  };
}

const AGENT_CONTEXT_MIN_LIMITS: Readonly<Record<keyof AgentContextSettingsDto, number>> = {
  decisionRecentContextCharLimit: 1,
  decisionPreviousPlotCharLimit: 1,
  decisionWorldbookContentPreviewLimit: 200,
  decisionWorldbookCandidateLimit: 1,
  skillifyContentPreviewLimit: 200,
  skillifyMaxEntries: 1,
  plotWorldbookScanMessageLimit: 1,
  agentAiMaxRetries: 0,
  greenlightMinTkBudget: 0,
  greenlightMaxTkBudget: 0,
};

function createDefaultDecisionSegments(): AgentPromptSegmentDto[] {
  return [
    {
      role: 'system',
      content: 'Select the minimal set of relevant worldbook skill entries for the current turn.',
      deletable: false,
      mainSlot: 'decision_system',
      isMain: true,
    },
  ];
}

function createDefaultSkillifySegments(): AgentPromptSegmentDto[] {
  return [
    {
      role: 'system',
      content: 'Summarize the worldbook entry into a concise skill name, summary, and trigger keywords.',
      deletable: false,
      mainSlot: 'skillify_system',
      isMain: true,
    },
  ];
}

function normalizeContextSettings(raw: unknown): AgentContextSettingsDto {
  const defaults = createDefaultAgentContextSettings();
  if (!isPlainRecord(raw)) return defaults;

  const readInt = (key: keyof AgentContextSettingsDto): number => {
    const fallback = defaults[key];
    const min = AGENT_CONTEXT_MIN_LIMITS[key];
    const num = Number(raw[key]);
    if (!Number.isFinite(num)) return fallback;
    return Math.max(min, Math.trunc(num));
  };

  return {
    decisionRecentContextCharLimit: readInt('decisionRecentContextCharLimit'),
    decisionPreviousPlotCharLimit: readInt('decisionPreviousPlotCharLimit'),
    decisionWorldbookContentPreviewLimit: readInt('decisionWorldbookContentPreviewLimit'),
    decisionWorldbookCandidateLimit: readInt('decisionWorldbookCandidateLimit'),
    skillifyContentPreviewLimit: readInt('skillifyContentPreviewLimit'),
    skillifyMaxEntries: readInt('skillifyMaxEntries'),
    plotWorldbookScanMessageLimit: readInt('plotWorldbookScanMessageLimit'),
    agentAiMaxRetries: readInt('agentAiMaxRetries'),
    greenlightMinTkBudget: readInt('greenlightMinTkBudget'),
    greenlightMaxTkBudget: readInt('greenlightMaxTkBudget'),
  };
}

function normalizePromptSegment(raw: unknown): AgentPromptSegmentDto | null {
  if (!isPlainRecord(raw)) return null;
  const role = typeof raw['role'] === 'string' && raw['role'].trim() ? raw['role'].trim() : 'system';
  const content = typeof raw['content'] === 'string' ? raw['content'] : '';
  const deletable = raw['deletable'] !== false;
  const segment: {
    role: string;
    content: string;
    deletable: boolean;
    mainSlot?: string;
    isMain?: boolean;
    isMain2?: boolean;
  } = { role, content, deletable };
  if (typeof raw['mainSlot'] === 'string') segment.mainSlot = raw['mainSlot'];
  if (typeof raw['isMain'] === 'boolean') segment.isMain = raw['isMain'];
  if (typeof raw['isMain2'] === 'boolean') segment.isMain2 = raw['isMain2'];
  return segment;
}

function normalizePromptSegmentList(
  raw: unknown,
  fallback: readonly AgentPromptSegmentDto[],
): AgentPromptSegmentDto[] {
  if (!Array.isArray(raw)) {
    return fallback.map(seg => ({ ...seg }));
  }
  const normalized: AgentPromptSegmentDto[] = [];
  for (const item of raw) {
    const seg = normalizePromptSegment(item);
    if (seg) normalized.push(seg);
  }
  return normalized;
}

function cloneSegments(segments: readonly AgentPromptSegmentDto[]): AgentPromptSegmentDto[] {
  return segments.map(seg => ({ ...seg }));
}

function normalizeScope(scope: unknown): 'global' | 'chat' {
  return String(scope ?? '').trim().toLowerCase() === 'chat' ? 'chat' : 'global';
}

export function createSettingsPresetApi(
  services: UdbAppServices,
  getUiLauncher: () => UiLauncherHooks | undefined,
  triggerUpdate: () => Promise<boolean>,
): Record<string, PublicApiMethod> {
  // Instance-scoped overlays so sync setter -> immediate sync getter reflects writes cleanly
  let pendingManualSelection: StoredManualSelection | null = null;
  let manualSelectionSeq = 0;
  let pendingAgentConfig: AgentPromptConfigDto | null = null;
  let agentConfigSeq = 0;

  const readAgentPromptConfigFromSettings = (): AgentPromptConfigDto => {
    if (pendingAgentConfig) {
      return {
        contextSettings: { ...pendingAgentConfig.contextSettings },
        agentDecisionPromptSegments: cloneSegments(pendingAgentConfig.agentDecisionPromptSegments),
        agentSkillifyPromptSegments: cloneSegments(pendingAgentConfig.agentSkillifyPromptSegments),
      };
    }
    const rawSection = services.settings.getActiveProfile().sections[AGENT_PROMPT_CONFIG_SECTION];
    const section = isPlainRecord(rawSection) ? rawSection : {};
    return {
      contextSettings: normalizeContextSettings(section['contextSettings']),
      agentDecisionPromptSegments: normalizePromptSegmentList(
        section['agentDecisionPromptSegments'],
        createDefaultDecisionSegments(),
      ),
      agentSkillifyPromptSegments: normalizePromptSegmentList(
        section['agentSkillifyPromptSegments'],
        createDefaultSkillifySegments(),
      ),
    };
  };

  const writeAgentPromptConfig = (next: AgentPromptConfigDto): void => {
    const seq = ++agentConfigSeq;
    const isolationCode = services.settings.getActiveIsolationCode();
    pendingAgentConfig = next;
    void services.settings
      .withWrite(draft => {
        const profile = draft.profiles[isolationCode];
        if (!profile) return;
        profile.sections[AGENT_PROMPT_CONFIG_SECTION] = deepClonePlainValue(next);
      })
      .finally(() => {
        if (agentConfigSeq === seq) {
          pendingAgentConfig = null;
        }
      });
  };

  const readManualSelection = (): StoredManualSelection => {
    if (pendingManualSelection) {
      return {
        selectedTables: pendingManualSelection.selectedTables.slice(),
        hasManualSelection: pendingManualSelection.hasManualSelection,
      };
    }
    const rawSection = services.settings.getActiveProfile().sections[MANUAL_SELECTION_SECTION];
    if (Array.isArray(rawSection)) {
      return {
        selectedTables: rawSection.filter((item): item is string => typeof item === 'string'),
        hasManualSelection: rawSection.length > 0,
      };
    }
    if (!isPlainRecord(rawSection)) {
      return { selectedTables: [], hasManualSelection: false };
    }
    const selectedTables = Array.isArray(rawSection['selectedTables'])
      ? rawSection['selectedTables'].filter((item): item is string => typeof item === 'string')
      : [];
    return {
      selectedTables,
      hasManualSelection: rawSection['hasManualSelection'] === true,
    };
  };

  const writeManualSelection = (next: StoredManualSelection): void => {
    const seq = ++manualSelectionSeq;
    const isolationCode = services.settings.getActiveIsolationCode();
    pendingManualSelection = next;
    void services.settings
      .withWrite(draft => {
        const profile = draft.profiles[isolationCode];
        if (!profile) return;
        profile.sections[MANUAL_SELECTION_SECTION] = {
          selectedTables: next.selectedTables.slice(),
          hasManualSelection: next.hasManualSelection,
        };
      })
      .finally(() => {
        if (manualSelectionSeq === seq) {
          pendingManualSelection = null;
        }
      });
  };

  const switchTemplatePresetImpl = async (
    presetName: unknown,
    options?: unknown,
  ): Promise<Record<string, unknown>> => {
    const opts = isPlainRecord(options) ? options : {};
    const scope = normalizeScope(opts['scope']);
    const name = typeof presetName === 'string' ? presetName.trim() : '';
    const displayName = name || '默认预设';

    const snapshot = services.settings.getSnapshot();
    if (name && !Object.prototype.hasOwnProperty.call(snapshot.templatePresets, name)) {
      return {
        success: false,
        scope,
        message: `Template preset not found: ${displayName}`,
        error: `Template preset not found: ${displayName}`,
      };
    }

    const isolationCode = services.settings.getActiveIsolationCode();
    if (scope === 'chat') {
      const chat = services.host.getChat();
      if (!Array.isArray(chat) || chat.length === 0) {
        return {
          success: false,
          scope,
          message: 'No active chat message to attach chat-scoped template preset.',
          error: 'empty_chat',
        };
      }
      const metaStore = new UdbChatMetaStore();
      const existing = metaStore.getScopedConfig(chat, isolationCode) ?? {};
      const preset = name ? snapshot.templatePresets[name] : undefined;
      const updated = metaStore.setScopedConfig(chat, isolationCode, {
        ...existing,
        activeTemplatePresetName: name,
        ...(preset ? { templateJson: preset.templateJson } : {}),
      });
      if (!updated) {
        return {
          success: false,
          scope,
          message: `Failed to bind chat template preset: ${displayName}`,
          error: 'write_failed',
        };
      }
      await services.host.saveChat();
      return {
        success: true,
        scope,
        message: `当前聊天模板预设已切换：${displayName}`,
        runtimeReady: services.table.isSqlReadReady(),
      };
    }

    const writeResult = await services.settings.withWrite(draft => {
      const profile = draft.profiles[isolationCode];
      if (!profile) return;
      profile.activeTemplatePresetName = name;
    });

    if (!writeResult.ok) {
      return {
        success: false,
        scope,
        message: writeResult.error ?? `Failed to switch template preset: ${displayName}`,
        ...(writeResult.error ? { error: writeResult.error } : {}),
      };
    }

    return {
      success: true,
      scope,
      message: `全局模板预设已切换：${displayName}`,
      runtimeReady: services.table.isSqlReadReady(),
    };
  };

  return {
    // ── UI Launcher ─────────────────────────────────────────────────────────
    async openVisualizer(): Promise<boolean> {
      const launcher = getUiLauncher();
      if (!launcher?.openVisualizer) return false;
      try {
        await launcher.openVisualizer();
        return true;
      } catch {
        return false;
      }
    },

    async openSettings(pageId?: unknown): Promise<boolean> {
      const launcher = getUiLauncher();
      if (!launcher?.openSettings) return false;
      try {
        await launcher.openSettings(typeof pageId === 'string' ? pageId : undefined);
        return true;
      } catch {
        return false;
      }
    },

    async manualUpdate(): Promise<boolean> {
      try {
        return await triggerUpdate();
      } catch {
        return false;
      }
    },

    // ── Update Config Params ────────────────────────────────────────────────
    getUpdateConfigParams(): {
      autoUpdateThreshold: number;
      autoUpdateFrequency: number;
      updateBatchSize: number;
      autoUpdateTokenThreshold: number;
      tableFillMinResponseLength: number;
    } {
      const autoFill = services.settings.getActiveProfile().autoFill;
      return {
        autoUpdateThreshold: autoFill.floorThreshold,
        autoUpdateFrequency: autoFill.updateFrequency,
        updateBatchSize: autoFill.batchSize,
        autoUpdateTokenThreshold: autoFill.tokenThreshold,
        tableFillMinResponseLength: autoFill.minResponseLength,
      };
    },

    setUpdateConfigParams(params: unknown): boolean {
      if (!isPlainRecord(params)) return false;
      const isolationCode = services.settings.getActiveIsolationCode();

      const hasThreshold = typeof params['autoUpdateThreshold'] === 'number' && Number.isFinite(params['autoUpdateThreshold']) && params['autoUpdateThreshold'] >= 0;
      const hasFreq = typeof params['autoUpdateFrequency'] === 'number' && Number.isFinite(params['autoUpdateFrequency']) && params['autoUpdateFrequency'] >= 1;
      const hasBatch = typeof params['updateBatchSize'] === 'number' && Number.isFinite(params['updateBatchSize']) && params['updateBatchSize'] >= 1;
      const hasToken = typeof params['autoUpdateTokenThreshold'] === 'number' && Number.isFinite(params['autoUpdateTokenThreshold']) && params['autoUpdateTokenThreshold'] >= 0;
      const hasMinLen = typeof params['tableFillMinResponseLength'] === 'number' && Number.isFinite(params['tableFillMinResponseLength']) && params['tableFillMinResponseLength'] >= 0;

      void services.settings.withWrite(draft => {
        const profile = draft.profiles[isolationCode];
        if (!profile) return;
        if (hasThreshold) profile.autoFill.floorThreshold = Math.floor(params['autoUpdateThreshold'] as number);
        if (hasFreq) profile.autoFill.updateFrequency = Math.floor(params['autoUpdateFrequency'] as number);
        if (hasBatch) profile.autoFill.batchSize = Math.floor(params['updateBatchSize'] as number);
        if (hasToken) profile.autoFill.tokenThreshold = Math.floor(params['autoUpdateTokenThreshold'] as number);
        if (hasMinLen) profile.autoFill.minResponseLength = Math.floor(params['tableFillMinResponseLength'] as number);
      });
      return true;
    },

    // ── Manual Selected Tables ──────────────────────────────────────────────
    getManualSelectedTables(): StoredManualSelection {
      return readManualSelection();
    },

    setManualSelectedTables(sheetKeys: unknown): boolean {
      if (!Array.isArray(sheetKeys)) return false;
      const catalog = services.table.getCatalog();
      const available = catalog ? new Set(getSortedSheets(catalog).map(entry => entry.sheetKey)) : null;
      const validKeys: string[] = [];
      for (const item of sheetKeys) {
        if (typeof item !== 'string') continue;
        const trimmed = item.trim();
        if (!trimmed) continue;
        if (!available || available.has(trimmed)) {
          validKeys.push(trimmed);
        }
      }
      writeManualSelection({
        selectedTables: validKeys,
        hasManualSelection: true,
      });
      return true;
    },

    clearManualSelectedTables(): boolean {
      writeManualSelection({
        selectedTables: [],
        hasManualSelection: false,
      });
      return true;
    },

    // ── API Presets (Security-hardened deprecated public surface) ───────────
    // Public scripts cannot read raw API keys or mutate endpoints; use `callAI`.
    getApiPresets(): unknown[] {
      return [];
    },

    getTableApiPreset(): string {
      return '';
    },

    setTableApiPreset(_presetName?: unknown): boolean {
      return false;
    },

    getPlotApiPreset(): string {
      return '';
    },

    setPlotApiPreset(_presetName?: unknown): boolean {
      return false;
    },

    saveApiPreset(_presetData?: unknown): boolean {
      return false;
    },

    loadApiPreset(_presetName?: unknown): boolean {
      return false;
    },

    deleteApiPreset(_presetName?: unknown): boolean {
      return false;
    },

    // ── Agent Prompt Config ─────────────────────────────────────────────────
    async getAgentPromptConfig(): Promise<AgentPromptConfigDto> {
      return readAgentPromptConfigFromSettings();
    },

    getAgentPromptTemplates(): AgentPromptTemplatesDto {
      const cfg = readAgentPromptConfigFromSettings();
      return {
        agentDecisionPromptSegments: cfg.agentDecisionPromptSegments,
        agentSkillifyPromptSegments: cfg.agentSkillifyPromptSegments,
      };
    },

    setAgentPromptTemplates(templates: unknown): boolean {
      if (!isPlainRecord(templates)) return false;
      if (
        !Array.isArray(templates['agentDecisionPromptSegments']) ||
        !Array.isArray(templates['agentSkillifyPromptSegments'])
      ) {
        return false;
      }
      const current = readAgentPromptConfigFromSettings();
      writeAgentPromptConfig({
        contextSettings: current.contextSettings,
        agentDecisionPromptSegments: normalizePromptSegmentList(
          templates['agentDecisionPromptSegments'],
          createDefaultDecisionSegments(),
        ),
        agentSkillifyPromptSegments: normalizePromptSegmentList(
          templates['agentSkillifyPromptSegments'],
          createDefaultSkillifySegments(),
        ),
      });
      return true;
    },

    resetAgentPromptTemplates(): boolean {
      const current = readAgentPromptConfigFromSettings();
      writeAgentPromptConfig({
        contextSettings: current.contextSettings,
        agentDecisionPromptSegments: createDefaultDecisionSegments(),
        agentSkillifyPromptSegments: createDefaultSkillifySegments(),
      });
      return true;
    },

    async getAgentContextSettings(): Promise<AgentContextSettingsDto> {
      return readAgentPromptConfigFromSettings().contextSettings;
    },

    async setAgentContextSettings(patch: unknown): Promise<boolean> {
      if (!isPlainRecord(patch)) return false;
      const current = readAgentPromptConfigFromSettings();
      const nextBase: Record<keyof AgentContextSettingsDto, number> = {
        ...current.contextSettings,
      };
      for (const key of Object.keys(nextBase) as (keyof AgentContextSettingsDto)[]) {
        if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
        const num = Number(patch[key]);
        if (!Number.isFinite(num) || num < AGENT_CONTEXT_MIN_LIMITS[key]) return false;
        nextBase[key] = Math.trunc(num);
      }
      writeAgentPromptConfig({
        ...current,
        contextSettings: normalizeContextSettings(nextBase),
      });
      return true;
    },

    async resetAgentContextSettings(): Promise<boolean> {
      const current = readAgentPromptConfigFromSettings();
      writeAgentPromptConfig({
        ...current,
        contextSettings: createDefaultAgentContextSettings(),
      });
      return true;
    },

    async getAgentDecisionPromptSegments(): Promise<AgentPromptSegmentDto[]> {
      return readAgentPromptConfigFromSettings().agentDecisionPromptSegments;
    },

    async setAgentDecisionPromptSegments(segments: unknown): Promise<boolean> {
      if (!Array.isArray(segments)) return false;
      const current = readAgentPromptConfigFromSettings();
      writeAgentPromptConfig({
        ...current,
        agentDecisionPromptSegments: normalizePromptSegmentList(segments, createDefaultDecisionSegments()),
      });
      return true;
    },

    async resetAgentDecisionPromptSegments(): Promise<boolean> {
      const current = readAgentPromptConfigFromSettings();
      writeAgentPromptConfig({
        ...current,
        agentDecisionPromptSegments: createDefaultDecisionSegments(),
      });
      return true;
    },

    async getAgentSkillifyPromptSegments(): Promise<AgentPromptSegmentDto[]> {
      return readAgentPromptConfigFromSettings().agentSkillifyPromptSegments;
    },

    async setAgentSkillifyPromptSegments(segments: unknown): Promise<boolean> {
      if (!Array.isArray(segments)) return false;
      const current = readAgentPromptConfigFromSettings();
      writeAgentPromptConfig({
        ...current,
        agentSkillifyPromptSegments: normalizePromptSegmentList(segments, createDefaultSkillifySegments()),
      });
      return true;
    },

    async resetAgentSkillifyPromptSegments(): Promise<boolean> {
      const current = readAgentPromptConfigFromSettings();
      writeAgentPromptConfig({
        ...current,
        agentSkillifyPromptSegments: createDefaultSkillifySegments(),
      });
      return true;
    },

    // ── Template Preset Group ───────────────────────────────────────────────
    getTemplatePresetNames(): string[] {
      return services.settings.listTemplatePresets().map(preset => preset.name);
    },

    switchTemplatePreset: switchTemplatePresetImpl,

    async injectTemplatePresetToCurrentChat(presetName: unknown): Promise<Record<string, unknown>> {
      return switchTemplatePresetImpl(presetName, { scope: 'chat' });
    },

    async importTemplateFromData(templateData: unknown, options?: unknown): Promise<Record<string, unknown>> {
      const opts = isPlainRecord(options) ? options : {};
      const scope = normalizeScope(opts['scope']);
      const rawPresetName = typeof opts['presetName'] === 'string' ? opts['presetName'].trim() : '';
      const fallbackName = `导入模板_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}`;
      const presetName = rawPresetName || fallbackName;

      let templateJson = '';
      if (typeof templateData === 'string') {
        const trimmed = templateData.trim();
        if (!trimmed) {
          return { success: false, scope, message: 'Template data is empty.', error: 'empty_template' };
        }
        try {
          JSON.parse(trimmed);
          templateJson = trimmed;
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          return { success: false, scope, message: `Invalid JSON: ${msg}`, error: msg };
        }
      } else if (isPlainRecord(templateData)) {
        templateJson = JSON.stringify(templateData);
      } else {
        return { success: false, scope, message: 'Template data must be a JSON string or object.', error: 'invalid_template' };
      }

      const normalized = normalizeTemplatePreset(
        { name: presetName, templateJson, updatedAt: Date.now() },
        presetName,
      );
      if (!normalized) {
        return { success: false, scope, message: 'Unable to normalize template preset.', error: 'invalid_template' };
      }

      const writeRes = await services.settings.upsertTemplatePreset(normalized);
      if (!writeRes.ok) {
        return {
          success: false,
          scope,
          message: writeRes.error ?? 'Failed to save template preset.',
          error: writeRes.error ?? 'save_failed',
        };
      }

      if (scope === 'chat') {
        const isolationCode = services.settings.getActiveIsolationCode();
        await services.settings.withWrite(draft => {
          draft.customTemplates[isolationCode] = normalized.templateJson;
          const profile = draft.profiles[isolationCode];
          if (profile) {
            profile.activeTemplatePresetName = normalized.name;
          }
        });
      }

      return {
        success: true,
        scope,
        presetName: normalized.name,
        message:
          scope === 'global'
            ? `模板已保存为全局预设：${normalized.name}`
            : `模板已成功导入到当前聊天（预设名：${normalized.name}）`,
        deduplication: [],
      };
    },

    getTableTemplate(options?: unknown): Record<string, unknown> | null {
      const opts = isPlainRecord(options) ? options : {};
      const presetName = typeof opts['presetName'] === 'string' ? opts['presetName'].trim() : '';
      const snapshot = services.settings.getSnapshot();

      let jsonText = '';
      if (presetName && Object.prototype.hasOwnProperty.call(snapshot.templatePresets, presetName)) {
        jsonText = snapshot.templatePresets[presetName]?.templateJson ?? '';
      }
      if (!jsonText) {
        jsonText = resolveActiveTemplateJson(snapshot);
      }
      if (!jsonText) return null;

      try {
        const parsed: unknown = JSON.parse(jsonText);
        return isPlainRecord(parsed) ? parsed : null;
      } catch {
        return null;
      }
    },
  };
}
