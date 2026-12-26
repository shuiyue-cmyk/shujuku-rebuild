/**
 * app/api/worldbook-plot-api.ts — Plot preset management, game session init,
 * Worldbook sync/control, Agent/Skill metadata APIs, restricted `callAI`, and
 * story context extraction.
 *
 * Plot preset activation goes through the PlotDomain's real entry points
 * (`setDefaultPreset` for global scope, `setActivePresetForCurrentChat` for
 * chat scope — both writing the top-level `plotPresetBindingsByChat` /
 * `plotPresetBindings` sections the domain and UI store actually read), with a
 * settings-level fallback writing those same real keys.
 *
 * Zero global mutable state, zero side-effect imports, zero legacy imports.
 * ES2020-compatible for both root `tsconfig.json` and `tsconfig.vnext.json`.
 */

import { isAiFloor } from '../../core/ai-floor';
import type { PublicApiMethod, UdbAppServices } from '../contracts';
import type { AiChatMessage } from '../../domain/contracts';
import type { AgentSkillMeta, PlotPresetConfig } from '../../domain/m4-contracts';
import { DEFAULT_TABLE_TEMPLATE_JSON } from '../../domain/settings/default-table-template';
import {
  PLOT_PRESET_BINDINGS_LEGACY_SECTION,
  PLOT_PRESET_BINDINGS_SECTION,
  PLOT_PRESETS_SETTINGS_SECTION,
} from '../../domain/plot/plot-domain';
import { normalizePlotPreset } from '../../domain/plot/plot-presets';
import { isDatabaseGeneratedEntry, parseSkillMeta } from '../../domain/worldbook/comment-meta';
import { AGENT_WORLDBOOK_SKILL_METAS_SECTION_KEY } from '../../domain/worldbook/agent-skill-engine';
import type { WorldbookEntryRecord } from '../../core/contracts';
import {
  applyTemplateCatalogToTable,
  createMinimalCatalogFromRaw,
  isPlainCatalogObject,
  isPlainRecord,
  logPublicApiError,
  resolveConfiguredInjectionTarget,
  toErrorMessage,
} from './helpers';

const FORBIDDEN_CALL_AI_KEYS: ReadonlySet<string> = new Set([
  'apiConfig',
  'apiKey',
  'url',
  'requestHeaders',
  'bodyParams',
  'excludeBodyParams',
  'tavernProfile',
  'model',
  'temperature',
  'stream',
]);

type ExtendedAgentMode = 'disabled' | 'agent' | 'passive';

interface AgentTakeoverCallResult {
  readonly ok: boolean;
  readonly updated: number;
  readonly skipped: number;
  readonly failed: number;
  readonly errors: readonly string[];
}

interface WorldbookControlExtensions {
  getEffectiveAgentControlMode?(...args: unknown[]): unknown;
  setAgentControlMode(
    mode: ExtendedAgentMode,
    options?: { bookNames?: readonly string[]; runTakeover?: boolean; restoreOnDisable?: boolean },
  ): Promise<AgentTakeoverCallResult>;
  getStoredSkillMeta?(bookName: string, uid: number | string): AgentSkillMeta | null;
  resolveEntrySkillMeta?(
    bookName: string,
    entry: Pick<WorldbookEntryRecord, 'comment' | 'uid'>,
  ): AgentSkillMeta | null;
}

interface PlotDomainExtensions {
  setDefaultPreset?(presetIdOrName: string): Promise<boolean>;
  setActivePreset?(presetIdOrName: string): Promise<boolean>;
  setActivePresetForCurrentChat?(presetIdOrName: string, explicitChatId?: string): Promise<boolean>;
  clearActivePresetForCurrentChat?(explicitChatId?: string): Promise<boolean>;
}

function clonePlotPreset(preset: PlotPresetConfig): PlotPresetConfig {
  return {
    ...preset,
    tasks: preset.tasks.map(task => ({ ...task })),
  };
}

function normalizeBookNamesArg(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .map(item => String(item ?? '').trim())
      .filter(Boolean);
  }
  if (typeof raw === 'string') {
    return raw
      .split(/[,，\n]/)
      .map(item => item.trim())
      .filter(Boolean);
  }
  return [];
}

/**
 * Role normalization for `callAI` (master passthrough compat): the extended
 * `'developer'` role is accepted and mapped to `'system'` (the gateway's
 * protocol adapters translate system -> developer where supported).
 */
function normalizeCallAiRole(role: unknown): AiChatMessage['role'] | null {
  if (role === 'system' || role === 'user' || role === 'assistant') return role;
  if (role === 'developer') return 'system';
  return null;
}

function extractCallAiTextContent(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === 'string') {
      if (part) parts.push(part);
      continue;
    }
    if (!isPlainRecord(part)) continue;
    const text = part['text'] ?? part['content'];
    if (typeof text === 'string' && text) {
      parts.push(text);
    } else if (part['type'] === 'image_url') {
      const imageUrl = part['image_url'];
      const url = isPlainRecord(imageUrl) && typeof imageUrl['url'] === 'string' ? imageUrl['url'] : '';
      if (url) parts.push(`[image: ${url}]`);
    }
  }
  return parts.join('');
}

function toSkillMetaUpdatedBy(value: unknown): AgentSkillMeta['updatedBy'] | null {
  if (value === undefined || value === null || value === '') return 'manual';
  if (value === 'manual' || value === 'ai' || value === 'import') return value;
  if (value === 'agent-skillify') return 'ai';
  return null;
}

function parseSidecarSkillMeta(value: unknown): AgentSkillMeta | null {
  if (!isPlainRecord(value) || value['version'] !== 1) return null;
  const updatedByRaw = value['updatedBy'];
  const updatedBy: AgentSkillMeta['updatedBy'] | null =
    updatedByRaw === 'manual' || updatedByRaw === 'ai' || updatedByRaw === 'import'
      ? updatedByRaw
      : updatedByRaw === 'agent-skillify'
        ? 'ai'
        : null;
  if (!updatedBy) return null;
  const updatedAt = value['updatedAt'];
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) return null;
  const summary = typeof value['summary'] === 'string'
    ? value['summary']
    : typeof value['description'] === 'string'
      ? value['description']
      : null;
  if (summary === null) return null;
  const skillNameRaw = typeof value['skillName'] === 'string' ? value['skillName'] : '';
  let triggers: string[] = [];
  if (Array.isArray(value['triggers'])) {
    triggers = value['triggers'].map(t => String(t ?? '').trim()).filter(Boolean);
  } else if (typeof value['triggerWhen'] === 'string') {
    triggers = value['triggerWhen'].split(/[,，;；\n]/).map(t => t.trim()).filter(Boolean);
  }
  return {
    version: 1,
    skillName: skillNameRaw.trim() || summary.trim().slice(0, 48),
    summary: summary.trim(),
    triggers,
    updatedAt,
    updatedBy,
  };
}

function delayMs(ms: number): Promise<void> {
  return new Promise<void>(resolve => {
    globalThis.setTimeout(resolve, ms);
  });
}

function isAbortError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return true;
  return isPlainRecord(error) && error['name'] === 'AbortError';
}

function isRetryableAiError(error: unknown): boolean {
  if (isAbortError(error)) return false;
  const record: Record<string, unknown> = isPlainRecord(error)
    ? error
    : error instanceof Error
      ? { name: error.name, message: error.message }
      : {};
  const statusRaw = record['status'] ?? record['statusCode'] ?? record['code'];
  const status = typeof statusRaw === 'number' ? statusRaw : Number(statusRaw);
  if (Number.isFinite(status) && status > 0) {
    return status === 408 || status === 429 || status >= 500;
  }
  const text = `${String(record['name'] ?? '')} ${String(record['message'] ?? '')} ${String(record['code'] ?? '')}`;
  return /408|429|5\d\d|timeout|timed\s*out|network|fetch\s+failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|temporar|rate\s*limit/i.test(text);
}

export function createWorldbookPlotApi(services: UdbAppServices): Record<string, PublicApiMethod> {
  const worldbookExt = services.worldbook as unknown as WorldbookControlExtensions;
  const plotExt = services.plot as unknown as PlotDomainExtensions;

  const getEffectiveMode = (): ExtendedAgentMode => {
    try {
      if (typeof worldbookExt.getEffectiveAgentControlMode === 'function') {
        const mode = worldbookExt.getEffectiveAgentControlMode();
        if (mode === 'agent' || mode === 'passive' || mode === 'disabled') return mode;
      }
    } catch {
      // Fall through to the interface getter.
    }
    const mode = services.worldbook.getAgentControlMode() as string;
    return mode === 'agent' || mode === 'passive' ? mode : 'disabled';
  };

  const resolveTargetWorldbookName = async (): Promise<string | null> =>
    resolveConfiguredInjectionTarget(services);

  const resolveBoundWorldbookNames = async (): Promise<string[]> => {
    if (!services.host.isWorldbookAvailable()) return [];
    const binding = await services.host.getCharacterWorldbookBinding();
    const result: string[] = [];
    if (binding.primary && binding.primary.trim()) {
      result.push(binding.primary.trim());
    }
    for (const extra of binding.additional) {
      const trimmed = extra.trim();
      if (trimmed && !result.includes(trimmed)) {
        result.push(trimmed);
      }
    }
    return result;
  };

  /**
   * Sidecar Skill meta (`agentWorldbookSkillMetas`) from settings, matching
   * the raw and trimmed book name and `String(uid)`. The domain service's
   * `getStoredSkillMeta` wins when available (it also covers the engine's
   * in-memory fallback); settings are read directly as a fallback.
   */
  const readSidecarSkillMeta = async (
    bookName: string,
    uid: number | string,
  ): Promise<AgentSkillMeta | null> => {
    try {
      if (typeof worldbookExt.getStoredSkillMeta === 'function') {
        const fromDomain = worldbookExt.getStoredSkillMeta(bookName, uid);
        if (fromDomain) return fromDomain;
      }
    } catch {
      // Fall through to the direct settings read.
    }
    const section = services.settings.getActiveProfile().sections[AGENT_WORLDBOOK_SKILL_METAS_SECTION_KEY];
    if (!isPlainRecord(section)) return null;
    const uidKey = String(uid);
    const trimmedBook = bookName.trim();
    const directBucket = section[bookName];
    if (isPlainRecord(directBucket)) {
      const hit = parseSidecarSkillMeta(directBucket[uidKey]);
      if (hit) return hit;
    }
    for (const key of Object.keys(section)) {
      if (key.trim() !== trimmedBook) continue;
      const bucket = section[key];
      if (!isPlainRecord(bucket)) continue;
      const hit = parseSidecarSkillMeta(bucket[uidKey]);
      if (hit) return hit;
    }
    return null;
  };

  /**
   * Entry Skill meta resolution: domain `resolveEntrySkillMeta` (sidecar +
   * legacy fallback) when available, otherwise sidecar storage checks
   * (requested and host-resolved book names) before the legacy
   * `parseSkillMeta(entry.comment)` fallback.
   */
  const resolveSkillMetaForEntry = async (
    bookName: string,
    entry: Pick<WorldbookEntryRecord, 'comment' | 'uid'>,
  ): Promise<AgentSkillMeta | null> => {
    try {
      if (typeof worldbookExt.resolveEntrySkillMeta === 'function') {
        const resolved = worldbookExt.resolveEntrySkillMeta(bookName, entry);
        if (resolved) return resolved;
      }
    } catch {
      // Fall through to sidecar + legacy resolution below.
    }
    const sidecar = await readSidecarSkillMeta(bookName, entry.uid);
    if (sidecar) return sidecar;
    try {
      const rawBookName = await services.host.resolveRawWorldbookName(bookName);
      if (rawBookName && rawBookName !== bookName) {
        const rawSidecar = await readSidecarSkillMeta(rawBookName, entry.uid);
        if (rawSidecar) return rawSidecar;
      }
    } catch {
      // Host resolution is best-effort here; legacy fallback still applies.
    }
    return parseSkillMeta(entry.comment);
  };

  /** Removes any remaining (orphan) sidecar buckets for the given books. */
  const removeSidecarBucketsForBooks = async (bookNames: readonly string[]): Promise<void> => {
    const trimmedTargets = new Set(bookNames.map(name => name.trim()).filter(Boolean));
    if (trimmedTargets.size === 0) return;
    const isolationCode = services.settings.getActiveIsolationCode();
    await services.settings.withWrite(draft => {
      const profile = draft.profiles[isolationCode];
      if (!profile) return;
      const section = profile.sections[AGENT_WORLDBOOK_SKILL_METAS_SECTION_KEY];
      if (!isPlainRecord(section)) return;
      const next: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(section)) {
        if (!trimmedTargets.has(key.trim())) next[key] = value;
      }
      profile.sections[AGENT_WORLDBOOK_SKILL_METAS_SECTION_KEY] = next;
    });
  };

  /** Sidecar metas stored for a book, keyed by string uid (orphan-safe). */
  const readSidecarMetasForBook = (
    bookName: string,
  ): Array<{ uid: string; meta: AgentSkillMeta }> => {
    const section = services.settings.getActiveProfile().sections[AGENT_WORLDBOOK_SKILL_METAS_SECTION_KEY];
    if (!isPlainRecord(section)) return [];
    const trimmedBook = bookName.trim();
    const out: Array<{ uid: string; meta: AgentSkillMeta }> = [];
    const seenUids = new Set<string>();
    for (const key of Object.keys(section)) {
      if (key.trim() !== trimmedBook) continue;
      const bucket = section[key];
      if (!isPlainRecord(bucket)) continue;
      for (const [uid, metaRaw] of Object.entries(bucket)) {
        if (seenUids.has(uid)) continue;
        const meta = parseSidecarSkillMeta(metaRaw);
        if (!meta) continue;
        seenUids.add(uid);
        out.push({ uid, meta });
      }
    }
    return out;
  };

  const findPlotPresetByNameOrId = (input: string): PlotPresetConfig | null => {
    const trimmed = input.trim();
    if (!trimmed) return null;
    const presets = services.plot.listPresets();
    return (
      presets.find(p => p.name === trimmed) ??
      presets.find(p => p.id === trimmed) ??
      null
    );
  };

  const writePlotBindingFallback = async (
    preset: PlotPresetConfig,
    scope: 'global' | 'chat',
    chatId: string,
  ): Promise<boolean> => {
    const isolationCode = services.settings.getActiveIsolationCode();
    try {
      const res = await services.settings.withWrite(draft => {
        const profile = draft.profiles[isolationCode];
        if (!profile) return;
        const applyBinding = (sectionKey: string, value: string | undefined): void => {
          const existing = isPlainRecord(profile.sections[sectionKey])
            ? { ...(profile.sections[sectionKey] as Record<string, unknown>) }
            : {};
          if (value === undefined) {
            delete existing[chatId];
          } else {
            existing[chatId] = value;
          }
          profile.sections[sectionKey] = existing;
        };
        if (scope === 'chat') {
          if (!chatId) return;
          applyBinding(PLOT_PRESET_BINDINGS_SECTION, preset.name);
          applyBinding(PLOT_PRESET_BINDINGS_LEGACY_SECTION, preset.name);
          return;
        }
        const existingSection = isPlainRecord(profile.sections[PLOT_PRESETS_SETTINGS_SECTION])
          ? { ...profile.sections[PLOT_PRESETS_SETTINGS_SECTION] }
          : {};
        existingSection['activePresetId'] = preset.id;
        if (!Array.isArray(existingSection['presets'])) {
          existingSection['presets'] = [];
        }
        profile.sections[PLOT_PRESETS_SETTINGS_SECTION] = existingSection;
        const plotSettings = isPlainRecord(profile.sections['plotSettings'])
          ? { ...profile.sections['plotSettings'] }
          : {};
        plotSettings['lastUsedPresetName'] = preset.name;
        profile.sections['plotSettings'] = plotSettings;
        if (chatId) {
          applyBinding(PLOT_PRESET_BINDINGS_SECTION, undefined);
          applyBinding(PLOT_PRESET_BINDINGS_LEGACY_SECTION, undefined);
        }
      });
      return res.ok;
    } catch (error) {
      logPublicApiError('activatePlotPreset', error);
      return false;
    }
  };

  const activatePlotPreset = async (presetName: unknown, scope: 'global' | 'chat'): Promise<boolean> => {
    if (presetName === undefined || presetName === null) return false;
    const name = String(presetName).trim();
    if (!name) return false;
    const preset = findPlotPresetByNameOrId(name);
    if (!preset) return false;

    const chatId = services.host.getChatId()?.trim() ?? '';

    try {
      if (scope === 'chat') {
        if (typeof plotExt.setActivePresetForCurrentChat === 'function') {
          return await plotExt.setActivePresetForCurrentChat(preset.id, chatId || undefined);
        }
        if (!chatId) return false;
        return writePlotBindingFallback(preset, 'chat', chatId);
      }
      if (typeof plotExt.setDefaultPreset === 'function') {
        return await plotExt.setDefaultPreset(preset.id);
      }
      if (typeof plotExt.setActivePreset === 'function') {
        const ok = await plotExt.setActivePreset(preset.id);
        if (!ok) return false;
        if (chatId && typeof plotExt.clearActivePresetForCurrentChat === 'function') {
          await plotExt.clearActivePresetForCurrentChat(chatId);
        }
        return true;
      }
      return writePlotBindingFallback(preset, 'global', chatId);
    } catch (error) {
      logPublicApiError(scope === 'chat' ? 'injectPlotPresetToCurrentChat' : 'switchPlotPreset', error);
      return false;
    }
  };

  /**
   * Re-runs Agent takeover reconciliation after skill-metadata changes, but
   * only while Agent mode is actually active (mirrors the UI's
   * `syncAgentWorldbookTakeoverAfterSkillChange` guard — never force-enables
   * Agent mode as a side effect).
   */
  const syncTakeoverAfterSkillChange = async (): Promise<{
    readonly ok: boolean;
    readonly takeover?: AgentTakeoverCallResult;
    readonly error?: string;
  }> => {
    if (getEffectiveMode() !== 'agent') {
      return { ok: true };
    }
    try {
      const takeover = await worldbookExt.setAgentControlMode('agent', { runTakeover: true });
      const ok = takeover.failed === 0;
      return {
        ok,
        takeover,
        ...(ok ? {} : { error: takeover.errors.join('; ') || 'Agent takeover reconciliation incomplete.' }),
      };
    } catch (error) {
      logPublicApiError('syncAgentWorldbookTakeover', error);
      return { ok: false, error: toErrorMessage(error) };
    }
  };

  const readAgentSnapshot = (): unknown => {
    const sections = services.settings.getActiveProfile().sections;
    if (sections['agentWorldbookControlSnapshot'] !== undefined) {
      return sections['agentWorldbookControlSnapshot'];
    }
    const plotSettings = sections['plotSettings'];
    if (isPlainRecord(plotSettings)) {
      return plotSettings['agentWorldbookControlSnapshot'];
    }
    return undefined;
  };

  interface AgentControlView {
    readonly control: Record<string, unknown>;
    readonly source: 'worldbook' | 'legacy_settings' | 'default';
    readonly bookName: string;
    readonly entryUid: string | number | undefined;
    readonly duplicateCount: number;
    readonly writableBookName: string;
    readonly reason: string | undefined;
  }

  /**
   * Builds the agent-worldbook control view plus the legacy read fields
   * (PR-35, master `readAgentWorldbookControlFromWorldbooks_ACU` result):
   * `source` / `bookName` / `entryUid` / `duplicateCount` /
   * `writableBookName` / `reason`. A persisted worldbook state entry wins;
   * otherwise the settings-stored control is reported as the legacy
   * fallback, and finally the built-in default.
   */
  const buildAgentControlView = async (): Promise<AgentControlView> => {
    const mode = getEffectiveMode();
    const sections = services.settings.getActiveProfile().sections;
    const primary = sections['agentWorldbookControl'];
    const plotSettings = isPlainRecord(sections['plotSettings']) ? sections['plotSettings'] : {};
    const rawControl = isPlainRecord(primary)
      ? primary
      : isPlainRecord(plotSettings['agentWorldbookControl'])
        ? plotSettings['agentWorldbookControl']
        : {};
    const ctxRaw = isPlainRecord(rawControl['contextSettings']) ? rawControl['contextSettings'] : {};
    const readCount = (key: string, fallback: number): number => {
      const num = Number(ctxRaw[key]);
      return Number.isFinite(num) && num > 0 ? Math.trunc(num) : fallback;
    };
    const toSegments = (raw: unknown): Array<{ role: string; content: string }> => {
      if (!Array.isArray(raw)) return [];
      const out: Array<{ role: string; content: string }> = [];
      for (const item of raw) {
        if (!isPlainRecord(item) || typeof item['content'] !== 'string') continue;
        out.push({
          role: typeof item['role'] === 'string' && item['role'].trim() ? item['role'].trim() : 'user',
          content: item['content'],
        });
      }
      return out;
    };
    const positiveOr = (value: unknown, fallback: number): number => {
      const num = Number(value);
      return Number.isFinite(num) && num > 0 ? Math.trunc(num) : fallback;
    };
    const scopeRaw = isPlainRecord(rawControl['worldbookScope']) ? rawControl['worldbookScope'] : {};
    const control: Record<string, unknown> = {
      mode,
      enabled: mode !== 'disabled',
      contextSettings: {
        decisionRecentContextCharLimit: readCount('decisionRecentContextCharLimit', 2),
        decisionPreviousPlotCharLimit: readCount('decisionPreviousPlotCharLimit', 1),
        decisionWorldbookContentPreviewLimit: readCount('decisionWorldbookContentPreviewLimit', 1000),
        decisionWorldbookCandidateLimit: readCount('decisionWorldbookCandidateLimit', 100),
        skillifyContentPreviewLimit: readCount('skillifyContentPreviewLimit', 1200),
        skillifyMaxEntries: readCount('skillifyMaxEntries', 100),
        plotWorldbookScanMessageLimit: readCount('plotWorldbookScanMessageLimit', 3),
        agentAiMaxRetries: readCount('agentAiMaxRetries', 2),
        greenlightMinTkBudget: readCount('greenlightMinTkBudget', 20000),
        greenlightMaxTkBudget: readCount('greenlightMaxTkBudget', 80000),
      },
      agentDecisionPromptSegments: toSegments(rawControl['agentDecisionPromptSegments']),
      agentSkillifyPromptSegments: toSegments(rawControl['agentSkillifyPromptSegments']),
      agentApiPreset: typeof rawControl['agentApiPreset'] === 'string' ? rawControl['agentApiPreset'] : '',
      agentSkillApiPreset: typeof rawControl['agentSkillApiPreset'] === 'string' ? rawControl['agentSkillApiPreset'] : '',
      agentDecisionConcurrency: positiveOr(rawControl['agentDecisionConcurrency'], 1),
      maxSkillifyConcurrency: positiveOr(rawControl['maxSkillifyConcurrency'], 1),
      worldbookScope: {
        source: scopeRaw['source'] === 'manual' ? 'manual' : 'character',
        manualSelection: Array.isArray(scopeRaw['manualSelection'])
          ? scopeRaw['manualSelection'].filter((item): item is string => typeof item === 'string')
          : [],
      },
    };

    let boundNames: string[] = [];
    try {
      boundNames = await resolveBoundWorldbookNames();
    } catch {
      boundNames = [];
    }
    const writableBookName = boundNames[0] ?? '';

    let candidateCount = 0;
    let foundBookName = '';
    let foundEntryUid: string | number | undefined;
    for (const bookName of boundNames) {
      let entries: WorldbookEntryRecord[] = [];
      try {
        entries = await services.host.getWorldbookEntries(bookName);
      } catch {
        continue;
      }
      for (const entry of entries) {
        let isStateEntry = false;
        const comment = typeof entry.comment === 'string' ? entry.comment.trim() : '';
        if (comment === 'TavernDB-ACU-AgentWorldbookConfig') {
          isStateEntry = true;
        } else if (typeof entry.content === 'string' && entry.content.trim().startsWith('{')) {
          try {
            const parsed: unknown = JSON.parse(entry.content);
            if (
              isPlainRecord(parsed)
              && (parsed['kind'] === 'agent_worldbook_state' || parsed['kind'] === 'agent_worldbook_config')
            ) {
              isStateEntry = true;
            }
          } catch {
            // Not a JSON state entry; ignore.
          }
        }
        if (!isStateEntry) continue;
        candidateCount += 1;
        if (!foundBookName) {
          foundBookName = bookName;
          foundEntryUid = entry.uid;
        }
      }
    }

    if (candidateCount > 0) {
      return {
        control,
        source: 'worldbook',
        bookName: foundBookName,
        entryUid: foundEntryUid,
        duplicateCount: Math.max(0, candidateCount - 1),
        writableBookName,
        reason: undefined,
      };
    }
    const hasStoredControl = isPlainRecord(primary) || isPlainRecord(plotSettings['agentWorldbookControl']);
    if (hasStoredControl) {
      return {
        control,
        source: 'legacy_settings',
        bookName: '',
        entryUid: undefined,
        duplicateCount: 0,
        writableBookName,
        reason: 'legacy_settings_fallback',
      };
    }
    return {
      control,
      source: 'default',
      bookName: '',
      entryUid: undefined,
      duplicateCount: 0,
      writableBookName,
      reason: writableBookName ? 'worldbook_config_not_found' : 'no_config_host_book',
    };
  };

  const importPlotPresetFromDataImpl = async (
    presetData: unknown,
    options?: unknown,
  ): Promise<Record<string, unknown>> => {
    const opts = isPlainRecord(options) ? options : {};
    const overwrite = opts['overwrite'] === true;
    const switchTo = opts['switchTo'] === true;

    let rawObj: unknown;
    if (typeof presetData === 'string') {
      try {
        rawObj = JSON.parse(presetData) as unknown;
      } catch (error) {
        return { success: false, message: `JSON parse error: ${toErrorMessage(error)}` };
      }
    } else if (isPlainRecord(presetData)) {
      rawObj = JSON.parse(JSON.stringify(presetData)) as unknown;
    } else {
      return { success: false, message: 'Invalid preset data: must be a JSON object or JSON string.' };
    }

    if (!isPlainRecord(rawObj)) {
      return { success: false, message: 'Invalid preset data: must be an object.' };
    }
    const rawName = typeof rawObj['name'] === 'string' ? rawObj['name'].trim() : '';
    if (!rawName) {
      return { success: false, message: 'Invalid preset data: missing non-empty "name".' };
    }

    const existing = services.plot.listPresets();
    let finalName = rawName;
    const conflict = existing.some(p => p.name === rawName);
    if (conflict && !overwrite) {
      let counter = 1;
      while (existing.some(p => p.name === `${rawName} (${counter})`)) {
        counter += 1;
      }
      finalName = `${rawName} (${counter})`;
    }

    const normalized = normalizePlotPreset({
      ...rawObj,
      id: typeof rawObj['id'] === 'string' && rawObj['id'].trim()
        ? (overwrite ? rawObj['id'].trim() : `${rawObj['id'].trim()}_${Date.now()}`)
        : `plot_${finalName.toLowerCase().replace(/[^a-z0-9_-]+/g, '_')}_${Date.now()}`,
      name: finalName,
      builtin: false,
      tasks: Array.isArray(rawObj['tasks']) ? rawObj['tasks'] : [],
    });

    if (!normalized) {
      return { success: false, message: 'Unable to normalize plot preset.' };
    }

    const saved = await services.plot.upsertPreset(normalized);
    if (!saved) {
      return { success: false, message: `Failed to save plot preset "${finalName}".` };
    }

    let switchedCurrentChat = false;
    if (switchTo) {
      // Legacy semantics: `switchTo` injects the preset into the CURRENT
      // chat (chat-scoped binding), it does not change the global default.
      switchedCurrentChat = await activatePlotPreset(finalName, 'chat');
    }

    return {
      success: true,
      presetName: finalName,
      message: switchedCurrentChat
        ? `预设 "${finalName}" 已成功导入到全局预设库，并已切换当前聊天使用该预设。`
        : `预设 "${finalName}" 已成功导入到全局预设库！`,
    };
  };

  const methods: Record<string, PublicApiMethod> = {
    // ── Plot Preset Group ───────────────────────────────────────────────────
    getPlotPresets(): PlotPresetConfig[] {
      return services.plot.listPresets().map(clonePlotPreset);
    },

    getCurrentPlotPreset(): string {
      return services.plot.getActivePreset().name;
    },

    switchPlotPreset(presetName: unknown, options?: unknown): Promise<boolean> {
      // PR-36 (master `plot-preset-api.ts`): switching defaults to the
      // current-chat scope; the global default only changes when the
      // caller explicitly passes `{ scope: 'global' }`.
      const scopeRaw = typeof options === 'string'
        ? options
        : (isPlainRecord(options) ? options['scope'] : undefined);
      const scope = typeof scopeRaw === 'string' && scopeRaw.trim().toLowerCase() === 'global'
        ? 'global'
        : 'chat';
      return activatePlotPreset(presetName, scope);
    },

    injectPlotPresetToCurrentChat(presetName: unknown): Promise<boolean> {
      return activatePlotPreset(presetName, 'chat');
    },

    getPlotPresetDetails(presetName: unknown): PlotPresetConfig | null {
      if (typeof presetName !== 'string' || !presetName.trim()) return null;
      const preset = findPlotPresetByNameOrId(presetName);
      return preset ? clonePlotPreset(preset) : null;
    },

    getPlotPresetNames(): string[] {
      return services.plot.listPresets().map(preset => preset.name);
    },

    importPlotPresetFromData: importPlotPresetFromDataImpl,

    async importPlotPresetsFromData(
      presetsArray: unknown,
      options?: unknown,
    ): Promise<Record<string, unknown>> {
      if (!Array.isArray(presetsArray)) {
        return {
          success: false,
          message: 'Input must be an array.',
          imported: 0,
          failed: 0,
          details: [],
        };
      }
      const opts = isPlainRecord(options) ? options : {};
      const details: Record<string, unknown>[] = [];
      let imported = 0;
      let failed = 0;
      for (const item of presetsArray) {
        const res = await importPlotPresetFromDataImpl(item, { ...opts, switchTo: false });
        details.push(res);
        if (res['success'] === true) imported += 1;
        else failed += 1;
      }
      return {
        success: failed === 0,
        message: `批量导入完成：成功 ${imported} 个，失败 ${failed} 个`,
        imported,
        failed,
        details,
      };
    },

    exportAllPlotPresets(): PlotPresetConfig[] {
      return services.plot.listPresets().map(clonePlotPreset);
    },

    async initGameSession(characterData: unknown, options?: unknown): Promise<Record<string, unknown>> {
      const opts = isPlainRecord(options) ? options : {};
      const result: {
        success: boolean;
        templateInjected: boolean;
        presetLoaded: boolean;
        protagonistInitialized: boolean;
        equipmentInitialized: boolean;
        runtimeReady: boolean;
        warning: string;
        message: string;
      } = {
        success: false,
        templateInjected: false,
        presetLoaded: false,
        protagonistInitialized: false,
        equipmentInitialized: false,
        runtimeReady: services.table.isSqlReadReady(),
        warning: '',
        message: '',
      };
      const appendWarning = (warning: string): void => {
        result.warning = result.warning ? `${result.warning}；${warning}` : warning;
      };

      try {
        if (opts['injectTemplate'] !== false) {
          const rawTemplate: unknown = opts['templateData'] !== undefined
            ? (typeof opts['templateData'] === 'string'
              ? (JSON.parse(opts['templateData']) as unknown)
              : opts['templateData'])
            : (JSON.parse(DEFAULT_TABLE_TEMPLATE_JSON) as unknown);
          if (!isPlainRecord(rawTemplate) || !isPlainCatalogObject(rawTemplate)) {
            throw new Error('Invalid templateData provided to initGameSession.');
          }
          const catalog = createMinimalCatalogFromRaw(rawTemplate as Record<string, unknown>);
          const chat = services.host.getChat();
          if (!Array.isArray(chat) || chat.length === 0) {
            throw new Error('Cannot inject template into an empty chat.');
          }
          const isolationKey = services.table.getSessionState().isolationKey || services.settings.getActiveIsolationCode();
          const resetExisting = opts['resetExistingTableData'] !== false;
          if (resetExisting) {
            const commit = services.persistence.commitSlot(chat, 0, isolationKey, catalog, {
              source: 'import',
              forceSnapshot: true,
              skipIfUnchanged: false,
            });
            if (commit.written) {
              await services.host.saveChat();
            }
            await services.table.loadChatSession(isolationKey);
          } else {
            const applied = await applyTemplateCatalogToTable(services, catalog, true);
            if (!applied) {
              const commit = services.persistence.commitSlot(chat, 0, isolationKey, catalog, {
                source: 'import',
                forceSnapshot: true,
                skipIfUnchanged: false,
              });
              if (commit.written) {
                await services.host.saveChat();
              }
              await services.table.loadChatSession(isolationKey);
            }
          }
          result.templateInjected = true;
          result.runtimeReady = services.table.isSqlReadReady();

          const charRecord = isPlainRecord(characterData) ? characterData : {};
          const nestedData = isPlainRecord(charRecord['data']) ? charRecord['data'] : {};
          const charName =
            (typeof charRecord['name'] === 'string' ? charRecord['name'].trim() : '')
            || (typeof nestedData['name'] === 'string' ? nestedData['name'].trim() : '');
          const presetName =
            typeof opts['templatePresetName'] === 'string' && opts['templatePresetName'].trim()
              ? opts['templatePresetName'].trim()
              : charName;
          if (presetName) {
            try {
              const presetWrite = await services.settings.upsertTemplatePreset({
                name: presetName,
                templateJson: JSON.stringify(catalog),
                updatedAt: Date.now(),
              });
              if (!presetWrite.ok) {
                appendWarning(`模板已保存，但模板预设注册失败：${presetWrite.error ?? 'settings write failed'}`);
              }
            } catch (error) {
              appendWarning(`模板已保存，但模板预设注册失败：${toErrorMessage(error)}`);
            }
          }
        }

        if (opts['loadPreset'] !== false) {
          if (opts['presetData'] === undefined) {
            appendWarning('未提供 presetData，跳过剧情推进预设加载（预设由内容方自备）');
          } else {
            const imported = await importPlotPresetFromDataImpl(opts['presetData'], {
              overwrite: true,
              switchTo: true,
            });
            if (imported['success'] === true) {
              result.presetLoaded = true;
            } else {
              appendWarning(String(imported['message'] ?? 'Plot preset import failed.'));
            }
          }
        }

        result.success = true;
        result.message = '游戏初始化成功';
        result.runtimeReady = services.table.isSqlReadReady();
      } catch (error) {
        logPublicApiError('initGameSession', error);
        result.success = false;
        result.message = `初始化失败: ${toErrorMessage(error)}`;
      }

      return result;
    },

    // ── Worldbook, Agent/Skill & AI Group ───────────────────────────────────
    async getAgentWorldbookControl(): Promise<Record<string, unknown>> {
      try {
        // PR-35: master shape is `{ success, ...readResult }` — the legacy
        // top-level fields sit alongside `control`.
        const view = await buildAgentControlView();
        return {
          success: true,
          mode: view.control['mode'],
          enabled: view.control['enabled'] === true,
          control: view.control,
          source: view.source,
          bookName: view.bookName,
          entryUid: view.entryUid,
          duplicateCount: view.duplicateCount,
          writableBookName: view.writableBookName,
          reason: view.reason,
        };
      } catch (error) {
        logPublicApiError('getAgentWorldbookControl', error);
        return { success: false, error: toErrorMessage(error) };
      }
    },

    async setAgentWorldbookMode(mode: unknown, options?: unknown): Promise<Record<string, unknown>> {
      // `passive` is a first-class mode (read-only candidate observation): it
      // must be passed through verbatim, never coerced to `disabled` (which
      // would trigger a worldbook restore).
      const normalizedMode: ExtendedAgentMode | null =
        mode === 'disabled' || mode === 'agent' || mode === 'passive' ? mode : null;
      if (!normalizedMode) {
        return { success: false, error: 'Agent 世界书模式必须是 disabled、passive 或 agent。' };
      }
      try {
        const opts = isPlainRecord(options) ? options : {};
        const bookNames = normalizeBookNamesArg(opts['bookNames']);
        const result = await worldbookExt.setAgentControlMode(normalizedMode, {
          ...(bookNames.length > 0 ? { bookNames } : {}),
          ...(typeof opts['runTakeover'] === 'boolean' ? { runTakeover: opts['runTakeover'] } : {}),
          ...(typeof opts['restoreOnDisable'] === 'boolean' ? { restoreOnDisable: opts['restoreOnDisable'] } : {}),
        });
        // PR-35 (master): legacy callers read `.control` / `.write` /
        // `.takeover` / `.restore` directly off the result.
        let view: AgentControlView | null = null;
        try {
          view = await buildAgentControlView();
        } catch {
          view = null;
        }
        const control = view?.control ?? {};
        const bookName = view?.bookName || bookNames[0] || view?.writableBookName || '';
        const writeReason = result.ok
          ? undefined
          : (result.errors.join('; ') || '写入 Agent 世界书控制配置失败。');
        const write = {
          updated: result.ok,
          bookName,
          entryUid: view?.entryUid,
          reason: writeReason,
          control,
        };
        return {
          success: result.ok,
          mode: normalizedMode,
          control,
          write,
          result,
          ...(normalizedMode === 'agent' ? { takeover: result } : {}),
          ...(normalizedMode === 'disabled' ? { restore: result } : {}),
          ...(result.errors.length > 0 ? { error: result.errors.join('; ') } : {}),
        };
      } catch (error) {
        logPublicApiError('setAgentWorldbookMode', error);
        return { success: false, error: toErrorMessage(error) };
      }
    },

    async clearAgentWorldbookSkillMetas(bookNames?: unknown): Promise<Record<string, unknown>> {
      try {
        const names = normalizeBookNamesArg(bookNames);
        const targets = names.length > 0 ? names : await resolveBoundWorldbookNames();
        let cleared = 0;
        let failed = 0;
        for (const bookName of targets) {
          const entries = await services.host.getWorldbookEntries(bookName);
          for (const entry of entries) {
            if (!(await resolveSkillMetaForEntry(bookName, entry))) continue;
            const ok = await services.worldbook.deleteSkillMeta(bookName, entry.uid);
            if (ok) cleared += 1;
            else failed += 1;
          }
        }
        // Clean orphan sidecar buckets (metas whose host entries are gone).
        await removeSidecarBucketsForBooks(targets);
        const sync = cleared > 0
          ? await syncTakeoverAfterSkillChange()
          : { ok: true };
        return {
          success: failed === 0 && sync.ok,
          result: { cleared, failed, bookNames: targets },
          ...(sync.takeover ? { takeover: sync.takeover } : {}),
          ...(sync.error ? { error: sync.error } : {}),
        };
      } catch (error) {
        logPublicApiError('clearAgentWorldbookSkillMetas', error);
        return { success: false, error: toErrorMessage(error) };
      }
    },

    async runAgentWorldbookSkillify(options?: unknown): Promise<Record<string, unknown>> {
      try {
        const opts = isPlainRecord(options) ? options : {};
        const names = normalizeBookNamesArg(opts['bookNames']);
        const targets = names.length > 0 ? names : await resolveBoundWorldbookNames();
        const uids = Array.isArray(opts['uids'])
          ? opts['uids'].filter((id): id is string | number => typeof id === 'string' || typeof id === 'number')
          : undefined;
        const runTakeover = opts['runTakeover'] !== false;
        let updated = 0;
        let failed = 0;
        const errors: string[] = [];
        for (const bookName of targets) {
          const res = await services.worldbook.skillifyEntries(bookName, uids);
          updated += res.updated;
          failed += res.failed;
          errors.push(...res.errors);
        }
        const sync = updated > 0 && runTakeover
          ? await syncTakeoverAfterSkillChange()
          : { ok: true };
        const snapshot = sync.takeover ? readAgentSnapshot() : undefined;
        const success = failed === 0 && sync.ok;
        return {
          success,
          skillify: { updated, failed, errors },
          ...(sync.takeover ? { takeover: sync.takeover } : {}),
          ...(snapshot !== undefined ? { snapshot } : {}),
          ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
          ...(sync.error ? { error: sync.error } : {}),
        };
      } catch (error) {
        logPublicApiError('runAgentWorldbookSkillify', error);
        return { success: false, error: toErrorMessage(error) };
      }
    },

    async saveAgentWorldbookSkillMeta(
      bookName: unknown,
      uid: unknown,
      metaDraft: unknown,
      updatedBy?: unknown,
    ): Promise<Record<string, unknown>> {
      const normalizedBook = String(bookName ?? '').trim();
      if (!normalizedBook || (typeof uid !== 'string' && typeof uid !== 'number')) {
        return { success: false, error: 'bookName and uid are required.' };
      }
      const normUpdatedBy = toSkillMetaUpdatedBy(
        isPlainRecord(updatedBy) ? updatedBy['updatedBy'] : updatedBy,
      );
      if (!normUpdatedBy) {
        return { success: false, error: 'updatedBy must be "manual", "ai", "import", or "agent-skillify".' };
      }
      if (!isPlainRecord(metaDraft)) {
        return { success: false, error: 'metaDraft must be an object.' };
      }
      const skillMeta: AgentSkillMeta = {
        version: 1,
        skillName: String(metaDraft['skillName'] ?? '').trim() || `skill_${String(uid)}`,
        summary: String(metaDraft['summary'] ?? '').trim(),
        triggers: Array.isArray(metaDraft['triggers'])
          ? metaDraft['triggers'].map(t => String(t ?? '').trim()).filter(Boolean)
          : [],
        updatedAt: Date.now(),
        updatedBy: normUpdatedBy,
      };
      try {
        const ok = await services.worldbook.saveSkillMeta(normalizedBook, uid, skillMeta);
        return { success: ok, result: { updated: ok, meta: skillMeta } };
      } catch (error) {
        logPublicApiError('saveAgentWorldbookSkillMeta', error);
        return { success: false, error: toErrorMessage(error) };
      }
    },

    async deleteAgentWorldbookSkillMeta(bookName: unknown, uid: unknown): Promise<Record<string, unknown>> {
      const normalizedBook = String(bookName ?? '').trim();
      if (!normalizedBook || (typeof uid !== 'string' && typeof uid !== 'number')) {
        return { success: false, error: 'bookName and uid are required.' };
      }
      try {
        const ok = await services.worldbook.deleteSkillMeta(normalizedBook, uid);
        const sync = ok ? await syncTakeoverAfterSkillChange() : { ok: true };
        return {
          success: ok && sync.ok,
          result: { updated: ok },
          ...(sync.takeover ? { takeover: sync.takeover } : {}),
          ...(sync.error ? { error: sync.error } : {}),
        };
      } catch (error) {
        logPublicApiError('deleteAgentWorldbookSkillMeta', error);
        return { success: false, error: toErrorMessage(error) };
      }
    },

    async syncWorldbookEntries(options?: unknown): Promise<boolean> {
      try {
        const opts = isPlainRecord(options) ? options : {};
        const catalog = services.table.getCatalog();
        if (!catalog) return false;
        const explicitBook =
          (typeof opts['targetBook'] === 'string' ? opts['targetBook'].trim() : '')
          || (typeof opts['bookName'] === 'string' ? opts['bookName'].trim() : '');
        const targetBook = explicitBook || (await resolveTargetWorldbookName());
        if (!targetBook) return false;
        const isolationKey = services.table.getSessionState().isolationKey || services.settings.getActiveIsolationCode();
        const createIfNeeded = opts['createIfNeeded'] !== false;
        if (!createIfNeeded) {
          // Legacy semantics: update-only sync must not create readable
          // entries that do not exist yet.
          const entries = await services.host.getWorldbookEntries(targetBook);
          const hasExisting = entries.some(entry => isDatabaseGeneratedEntry(entry, isolationKey || undefined));
          if (!hasExisting) return true;
        }
        const result = await services.worldbook.syncCatalogToWorldbook(catalog, targetBook, {
          isolationKey,
        });
        return result.ok;
      } catch (error) {
        logPublicApiError('syncWorldbookEntries', error);
        return false;
      }
    },

    async refreshDataAndWorldbook(): Promise<boolean> {
      try {
        await services.table.loadChatSession();
        const catalog = services.table.getCatalog();
        if (!catalog) return false;
        const targetBook = await resolveTargetWorldbookName();
        if (!targetBook) return true;
        const isolationKey = services.table.getSessionState().isolationKey || services.settings.getActiveIsolationCode();
        const result = await services.worldbook.syncCatalogToWorldbook(catalog, targetBook, {
          isolationKey,
        });
        return result.ok;
      } catch (error) {
        logPublicApiError('refreshDataAndWorldbook', error);
        return false;
      }
    },

    async reoptimizeMessage(messageIndex: unknown): Promise<boolean> {
      try {
        const idx = Number(messageIndex);
        if (!Number.isInteger(idx) || idx < 0) return false;
        const chat = services.host.getChat();
        const msg = chat[idx];
        if (!msg || typeof msg.mes !== 'string') return false;
        const res = await services.optimization.optimizeContent({
          messageId: String(idx),
          content: msg.mes,
          bypassGate: true,
        });
        if (res.status !== 'ok') return false;
        if (typeof res.selectedContent === 'string' && res.selectedContent.length > 0) {
          msg.mes = res.selectedContent;
          if (typeof services.host.emitMessageUpdated === 'function') {
            services.host.emitMessageUpdated(idx);
          } else {
            await services.host.setChatMessages(chat, { refresh: 'affected' });
          }
          await services.host.saveChat();
        }
        return true;
      } catch (error) {
        logPublicApiError('reoptimizeMessage', error);
        return false;
      }
    },

    cancelContentOptimization(reason?: unknown): boolean {
      try {
        const msg = typeof reason === 'string' ? reason : undefined;
        if (typeof services.optimization.cancelContentOptimization === 'function') {
          services.optimization.cancelContentOptimization(msg);
        } else {
          services.optimization.stopAutoCompression();
        }
        return true;
      } catch (error) {
        logPublicApiError('cancelContentOptimization', error);
        return false;
      }
    },

    async deleteInjectedEntries(): Promise<boolean> {
      try {
        const targetBook = await resolveTargetWorldbookName();
        if (!targetBook) return false;
        const isolationKey = services.table.getSessionState().isolationKey || services.settings.getActiveIsolationCode();
        await services.worldbook.deleteAllGeneratedEntries(targetBook, isolationKey);
        return true;
      } catch (error) {
        logPublicApiError('deleteInjectedEntries', error);
        return false;
      }
    },

    async setOutlineEntryEnabled(enabled?: unknown): Promise<boolean> {
      try {
        const flag = Boolean(enabled);
        if (typeof services.worldbook.setOutlineEntryEnabled === 'function') {
          return await services.worldbook.setOutlineEntryEnabled(flag);
        }
        // Fallback for domain stubs without the composite method: persist the
        // flag exactly like WorldbookDomainService does, then re-sync so the
        // outline/summary entries pick up the new state.
        const isolationCode = services.settings.getActiveIsolationCode();
        const writeRes = await services.settings.withWrite(draft => {
          const profile = draft.profiles[isolationCode];
          if (!profile) return;
          const wbRaw = profile.sections['worldbookConfig'];
          const wbCfg = isPlainRecord(wbRaw) ? { ...wbRaw } : {};
          wbCfg['outlineEntryEnabled'] = flag;
          wbCfg['zeroTkOccupyMode'] = !flag;
          profile.sections['worldbookConfig'] = wbCfg;
          profile.sections['outlineEntryEnabled'] = flag;
        });
        if (!writeRes.ok) {
          logPublicApiError('setOutlineEntryEnabled', writeRes.error ?? 'settings write failed');
          return false;
        }
        const catalog = services.table.getCatalog();
        if (!catalog) return true;
        const targetBook = await resolveTargetWorldbookName();
        if (!targetBook) return true;
        const isolationKey = services.table.getSessionState().isolationKey || isolationCode;
        const result = await services.worldbook.syncCatalogToWorldbook(catalog, targetBook, {
          isolationKey,
        });
        return result.ok;
      } catch (error) {
        logPublicApiError('setOutlineEntryEnabled', error);
        return false;
      }
    },

    async getWorldbookEntrySkillMeta(bookName: unknown, uid: unknown): Promise<AgentSkillMeta | null> {
      const normalizedBook = String(bookName ?? '').trim();
      if (!normalizedBook || uid === null || uid === undefined || uid === '') return null;
      try {
        const entries = await services.host.getWorldbookEntries(normalizedBook);
        const target = entries.find(entry => String(entry.uid) === String(uid));
        return target ? await resolveSkillMetaForEntry(normalizedBook, target) : null;
      } catch (error) {
        logPublicApiError('getWorldbookEntrySkillMeta', error);
        return null;
      }
    },

    async listWorldbookSkillMetas(bookNames?: unknown): Promise<Array<{ bookName: string; uid: string | number; meta: AgentSkillMeta }>> {
      try {
        const names = normalizeBookNamesArg(bookNames);
        const targets = names.length > 0 ? names : await resolveBoundWorldbookNames();
        const items: Array<{ bookName: string; uid: string | number; meta: AgentSkillMeta }> = [];
        for (const bookName of targets) {
          const entries = await services.host.getWorldbookEntries(bookName);
          const seenUids = new Set<string>();
          for (const entry of entries) {
            const meta = await resolveSkillMetaForEntry(bookName, entry);
            if (meta) {
              items.push({ bookName, uid: entry.uid, meta });
              seenUids.add(String(entry.uid));
            }
          }
          // Merge sidecar-only metas (e.g. host entry removed externally).
          for (const sidecar of readSidecarMetasForBook(bookName)) {
            if (seenUids.has(sidecar.uid)) continue;
            const numericUid = Number(sidecar.uid);
            const uid: string | number = Number.isFinite(numericUid) && String(numericUid) === sidecar.uid
              ? numericUid
              : sidecar.uid;
            items.push({ bookName, uid, meta: sidecar.meta });
          }
        }
        return items;
      } catch (error) {
        logPublicApiError('listWorldbookSkillMetas', error);
        return [];
      }
    },

    async callAI(messages: unknown, options?: unknown): Promise<string | null> {
      // Validate up-front (never retried): shape + forbidden credential keys.
      if (!Array.isArray(messages) || messages.length === 0) {
        logPublicApiError('callAI', 'messages must be a non-empty array');
        return null;
      }
      const opts = isPlainRecord(options) ? options : {};
      for (const key of Object.keys(opts)) {
        if (FORBIDDEN_CALL_AI_KEYS.has(key)) {
          logPublicApiError('callAI', `options contain forbidden key "${key}"`);
          return null;
        }
      }
      const sanitizedMessages: AiChatMessage[] = [];
      for (const rawMsg of messages) {
        const role = isPlainRecord(rawMsg) ? normalizeCallAiRole(rawMsg['role']) : null;
        const content = isPlainRecord(rawMsg) ? extractCallAiTextContent(rawMsg['content']) : null;
        if (!role || content === null) {
          logPublicApiError('callAI', 'each message must have a valid role and string content');
          return null;
        }
        sanitizedMessages.push({ role, content });
      }

      const presetName = typeof opts['presetName'] === 'string' ? opts['presetName'].trim() : '';
      let presetId: string | undefined;
      if (presetName) {
        const found = services.settings.listApiPresets().find(
          preset => preset.name === presetName || preset.id === presetName,
        );
        if (found) {
          presetId = found.id;
        }
      }
      const rawMaxTokens = opts['max_tokens'] ?? opts['maxTokens'];
      const maxTokens =
        rawMaxTokens !== undefined && Number.isFinite(Number(rawMaxTokens)) && Number(rawMaxTokens) > 0
          ? Math.trunc(Number(rawMaxTokens))
          : undefined;

      // Transient-error retry wrapper (legacy parity): up to 3 attempts with
      // 800ms -> 1600ms exponential backoff for 408/429/5xx/network errors;
      // Abort is passed through immediately. Failures are logged WITHOUT the
      // upstream response body.
      const maxAttempts = 3;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          const result = await services.ai.complete({
            messages: sanitizedMessages,
            namespace: 'worldbook-ai',
            ...(presetId !== undefined ? { presetId } : {}),
            ...(maxTokens !== undefined ? { maxTokens } : {}),
          });
          // Master (`callAIWithPreset_ACU`): trimmed text, `null` when empty.
          const text = typeof result.content === 'string' ? result.content.trim() : '';
          return text ? text : null;
        } catch (error) {
          if (isAbortError(error) || attempt >= maxAttempts || !isRetryableAiError(error)) {
            logPublicApiError('callAI', 'AI call failed, returning null');
            return null;
          }
          const backoff = Math.min(800 * 2 ** (attempt - 1), 8000);
          await delayMs(backoff);
        }
      }
      return null;
    },

    getStoryContext(maxTurns?: unknown): string {
      try {
        const limit =
          typeof maxTurns === 'number' && Number.isFinite(maxTurns) && maxTurns > 0
            ? Math.trunc(maxTurns)
            : 3;
        const chat = services.host.getChat();
        if (!Array.isArray(chat) || chat.length === 0) return '';

        const aiMessages: string[] = [];
        for (let i = chat.length - 1; i >= 0 && aiMessages.length < limit; i -= 1) {
          const msg = chat[i];
          // Canonical TT 2.3+ classification: excludes unhidden tool floors
          // (`{ role: 'tool' }`) even after `/unhide` flips `is_system`.
          if (msg && isAiFloor(msg) && typeof msg.mes === 'string' && msg.mes.length > 0) {
            aiMessages.unshift(msg.mes);
          }
        }
        return aiMessages.join('\n\n');
      } catch (error) {
        logPublicApiError('getStoryContext', error);
        return '';
      }
    },
  };

  // PR-35 (master `agent-worldbook-api.ts`): legacy alias names delegate to
  // the canonical implementations (same function identity, as in master).
  methods['skillifyWorldbookEntries'] = methods['runAgentWorldbookSkillify']!;
  methods['saveWorldbookEntrySkillMeta'] = methods['saveAgentWorldbookSkillMeta']!;
  methods['deleteWorldbookEntrySkillMeta'] = methods['deleteAgentWorldbookSkillMeta']!;
  return methods;
}
