/**
 * app/api/worldbook-plot-api.ts — Plot preset management, game session init,
 * Worldbook sync/control, Agent/Skill metadata APIs, restricted `callAI`, and
 * story context extraction.
 *
 * Zero global mutable state, zero side-effect imports, zero legacy imports.
 * ES2020-compatible for both root `tsconfig.json` and `tsconfig.vnext.json`.
 */

import type { PublicApiMethod, UdbAppServices } from '../contracts';
import type { AiChatMessage } from '../../domain/contracts';
import type { AgentSkillMeta, AgentWorldbookControlMode, PlotPresetConfig } from '../../domain/m4-contracts';
import { PLOT_PRESETS_SETTINGS_SECTION } from '../../domain/plot/plot-domain';
import { normalizePlotPreset } from '../../domain/plot/plot-presets';
import { parseSkillMeta } from '../../domain/worldbook/comment-meta';
import {
  createMinimalCatalogFromRaw,
  isPlainCatalogObject,
  isPlainRecord,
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

function isAiMessageRecord(msg: { is_user?: boolean; is_system?: boolean }): boolean {
  return msg.is_user !== true && msg.is_system !== true;
}

function isValidRole(role: unknown): role is AiChatMessage['role'] {
  return role === 'system' || role === 'user' || role === 'assistant';
}

function toSkillMetaUpdatedBy(value: unknown): AgentSkillMeta['updatedBy'] | null {
  if (value === undefined || value === null || value === '') return 'manual';
  if (value === 'manual' || value === 'ai' || value === 'import') return value;
  if (value === 'agent-skillify') return 'ai';
  return null;
}

export function createWorldbookPlotApi(services: UdbAppServices): Record<string, PublicApiMethod> {
  const resolveTargetWorldbookName = async (): Promise<string | null> => {
    if (!services.host.isWorldbookAvailable()) return null;
    if (typeof services.worldbook.resolveInjectionTarget === 'function') {
      return services.worldbook.resolveInjectionTarget();
    }
    const binding = await services.host.getCharacterWorldbookBinding();
    if (binding.primary && binding.primary.trim()) {
      return binding.primary.trim();
    }
    return null;
  };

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

  const activatePlotPreset = async (presetName: unknown, scope: 'global' | 'chat'): Promise<boolean> => {
    if (presetName === undefined || presetName === null) return false;
    const name = String(presetName).trim();
    if (!name) return false;
    const preset = findPlotPresetByNameOrId(name);
    if (!preset) return false;

    const isolationCode = services.settings.getActiveIsolationCode();
    const chatId = services.host.getChatId()?.trim() ?? '';

    const res = await services.settings.withWrite(draft => {
      const profile = draft.profiles[isolationCode];
      if (!profile) return;
      const existingPlotSettings = isPlainRecord(profile.sections['plotSettings'])
        ? { ...profile.sections['plotSettings'] }
        : {};
      if (scope === 'chat' && chatId) {
        const existingBindings = isPlainRecord(existingPlotSettings['plotPresetBindingsByChat'])
          ? { ...(existingPlotSettings['plotPresetBindingsByChat'] as Record<string, unknown>) }
          : {};
        existingBindings[chatId] = preset.name;
        existingPlotSettings['plotPresetBindingsByChat'] = existingBindings;
        profile.sections['plotSettings'] = existingPlotSettings;
        return;
      }

      const existingSection = isPlainRecord(profile.sections[PLOT_PRESETS_SETTINGS_SECTION])
        ? profile.sections[PLOT_PRESETS_SETTINGS_SECTION]
        : {};
      const existingPresets = Array.isArray(existingSection['presets'])
        ? existingSection['presets']
        : [];
      profile.sections[PLOT_PRESETS_SETTINGS_SECTION] = {
        ...existingSection,
        activePresetId: preset.id,
        presets: existingPresets,
      };
      existingPlotSettings['activePresetId'] = preset.id;
      existingPlotSettings['presetName'] = preset.name;
      if (chatId) {
        const existingBindings = isPlainRecord(existingPlotSettings['plotPresetBindingsByChat'])
          ? { ...(existingPlotSettings['plotPresetBindingsByChat'] as Record<string, unknown>) }
          : {};
        existingBindings[chatId] = preset.name;
        existingPlotSettings['plotPresetBindingsByChat'] = existingBindings;
      }
      profile.sections['plotSettings'] = existingPlotSettings;
    });
    return res.ok;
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

    if (switchTo) {
      await activatePlotPreset(finalName, 'global');
    }

    return {
      success: true,
      presetName: finalName,
      message: switchTo
        ? `预设 "${finalName}" 已成功导入到全局预设库，并已切换当前聊天使用该预设。`
        : `预设 "${finalName}" 已成功导入到全局预设库！`,
    };
  };

  return {
    // ── Plot Preset Group ───────────────────────────────────────────────────
    getPlotPresets(): PlotPresetConfig[] {
      return services.plot.listPresets().map(clonePlotPreset);
    },

    getCurrentPlotPreset(): string {
      return services.plot.getActivePreset().name;
    },

    switchPlotPreset(presetName: unknown): Promise<boolean> {
      return activatePlotPreset(presetName, 'global');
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

      try {
        if (opts['injectTemplate'] !== false && opts['templateData'] !== undefined) {
          const rawTemplate = typeof opts['templateData'] === 'string'
            ? (JSON.parse(opts['templateData']) as unknown)
            : opts['templateData'];
          if (!isPlainCatalogObject(rawTemplate)) {
            throw new Error('Invalid templateData provided to initGameSession.');
          }
          const catalog = createMinimalCatalogFromRaw(rawTemplate as Record<string, unknown>);
          const chat = services.host.getChat();
          if (!Array.isArray(chat) || chat.length === 0) {
            throw new Error('Cannot inject template into an empty chat.');
          }
          const isolationKey = services.table.getSessionState().isolationKey || services.settings.getActiveIsolationCode();
          const commit = services.persistence.commitSlot(chat, 0, isolationKey, catalog, {
            source: 'import',
            forceSnapshot: true,
            skipIfUnchanged: false,
          });
          if (commit.written) {
            await services.host.saveChat();
          }
          await services.table.loadChatSession(isolationKey);
          result.templateInjected = true;
          result.runtimeReady = services.table.isSqlReadReady();

          const charName =
            isPlainRecord(characterData) && typeof characterData['name'] === 'string'
              ? characterData['name'].trim()
              : '';
          const presetName =
            typeof opts['templatePresetName'] === 'string' && opts['templatePresetName'].trim()
              ? opts['templatePresetName'].trim()
              : charName;
          if (presetName) {
            await services.settings.upsertTemplatePreset({
              name: presetName,
              templateJson: JSON.stringify(catalog),
              updatedAt: Date.now(),
            });
          }
        }

        if (opts['loadPreset'] !== false && opts['presetData'] !== undefined) {
          const imported = await importPlotPresetFromDataImpl(opts['presetData'], {
            overwrite: true,
            switchTo: true,
          });
          if (imported['success'] === true) {
            result.presetLoaded = true;
          } else {
            const msg = String(imported['message'] ?? 'Plot preset import failed.');
            result.warning = result.warning ? `${result.warning}; ${msg}` : msg;
          }
        }

        result.success = true;
        result.message = '游戏初始化成功';
      } catch (error) {
        result.success = false;
        result.message = `初始化失败: ${toErrorMessage(error)}`;
      }

      return result;
    },

    // ── Worldbook, Agent/Skill & AI Group ───────────────────────────────────
    async getAgentWorldbookControl(): Promise<Record<string, unknown>> {
      try {
        const mode = services.worldbook.getAgentControlMode();
        return {
          success: true,
          control: {
            mode,
            enabled: mode !== 'disabled',
          },
        };
      } catch (error) {
        return { success: false, error: toErrorMessage(error) };
      }
    },

    async setAgentWorldbookMode(mode: unknown, options?: unknown): Promise<Record<string, unknown>> {
      const normalizedMode: AgentWorldbookControlMode | null =
        mode === 'disabled' || mode === 'agent'
          ? mode
          : mode === 'passive'
            ? 'disabled'
            : null;
      if (!normalizedMode) {
        return { success: false, error: 'Agent worldbook mode must be "disabled" or "agent".' };
      }
      try {
        const opts = isPlainRecord(options) ? options : {};
        const bookNames = Array.isArray(opts['bookNames'])
          ? opts['bookNames'].filter((b): b is string => typeof b === 'string' && b.trim().length > 0)
          : undefined;
        const result = await services.worldbook.setAgentControlMode(normalizedMode, {
          ...(bookNames ? { bookNames } : {}),
          ...(typeof opts['runTakeover'] === 'boolean' ? { runTakeover: opts['runTakeover'] } : {}),
          ...(typeof opts['restoreOnDisable'] === 'boolean' ? { restoreOnDisable: opts['restoreOnDisable'] } : {}),
        });
        return {
          success: result.ok,
          mode: normalizedMode,
          result,
          ...(result.errors.length > 0 ? { error: result.errors.join('; ') } : {}),
        };
      } catch (error) {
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
            if (!parseSkillMeta(entry.comment)) continue;
            const ok = await services.worldbook.deleteSkillMeta(bookName, entry.uid);
            if (ok) cleared += 1;
            else failed += 1;
          }
        }
        return {
          success: failed === 0,
          result: { cleared, failed, bookNames: targets },
        };
      } catch (error) {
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
        let updated = 0;
        let failed = 0;
        const errors: string[] = [];
        for (const bookName of targets) {
          const res = await services.worldbook.skillifyEntries(bookName, uids);
          updated += res.updated;
          failed += res.failed;
          errors.push(...res.errors);
        }
        return {
          success: failed === 0,
          skillify: { updated, failed, errors },
          ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
        };
      } catch (error) {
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
        return { success: ok, result: { updated: ok } };
      } catch (error) {
        return { success: false, error: toErrorMessage(error) };
      }
    },

    async syncWorldbookEntries(options?: unknown): Promise<boolean> {
      try {
        const opts = isPlainRecord(options) ? options : {};
        const catalog = services.table.getCatalog();
        if (!catalog) return false;
        const explicitBook = typeof opts['targetBook'] === 'string' ? opts['targetBook'].trim() : '';
        const targetBook = explicitBook || (await resolveTargetWorldbookName());
        if (!targetBook) return false;
        const isolationKey = services.table.getSessionState().isolationKey || services.settings.getActiveIsolationCode();
        const result = await services.worldbook.syncCatalogToWorldbook(catalog, targetBook, {
          isolationKey,
        });
        return result.ok;
      } catch {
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
      } catch {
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
      } catch {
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
      } catch {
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
      } catch {
        return false;
      }
    },

    async setOutlineEntryEnabled(enabled?: unknown): Promise<boolean> {
      try {
        const flag = Boolean(enabled);
        if (typeof services.worldbook.setOutlineEntryEnabled === 'function') {
          return await services.worldbook.setOutlineEntryEnabled(flag);
        }
        const catalog = services.table.getCatalog();
        if (!catalog) return true;
        const targetBook = await resolveTargetWorldbookName();
        if (!targetBook) return true;
        const isolationKey = services.table.getSessionState().isolationKey || services.settings.getActiveIsolationCode();
        const result = await services.worldbook.syncCatalogToWorldbook(catalog, targetBook, {
          isolationKey,
        });
        return result.ok;
      } catch {
        return false;
      }
    },

    async getWorldbookEntrySkillMeta(bookName: unknown, uid: unknown): Promise<AgentSkillMeta | null> {
      const normalizedBook = String(bookName ?? '').trim();
      if (!normalizedBook || uid === null || uid === undefined || uid === '') return null;
      try {
        const entries = await services.host.getWorldbookEntries(normalizedBook);
        const target = entries.find(entry => String(entry.uid) === String(uid));
        return target ? parseSkillMeta(target.comment) : null;
      } catch {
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
          for (const entry of entries) {
            const meta = parseSkillMeta(entry.comment);
            if (meta) {
              items.push({ bookName, uid: entry.uid, meta });
            }
          }
        }
        return items;
      } catch {
        return [];
      }
    },

    async callAI(messages: unknown, options?: unknown): Promise<string | null> {
      try {
        if (!Array.isArray(messages) || messages.length === 0) return null;

        const opts = isPlainRecord(options) ? options : {};
        for (const key of Object.keys(opts)) {
          if (FORBIDDEN_CALL_AI_KEYS.has(key)) {
            return null;
          }
        }

        const sanitizedMessages: AiChatMessage[] = [];
        for (const rawMsg of messages) {
          if (!isPlainRecord(rawMsg) || !isValidRole(rawMsg['role']) || typeof rawMsg['content'] !== 'string') {
            return null;
          }
          sanitizedMessages.push({
            role: rawMsg['role'],
            content: rawMsg['content'],
          });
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

        const result = await services.ai.complete({
          messages: sanitizedMessages,
          namespace: 'worldbook-ai',
          ...(presetId !== undefined ? { presetId } : {}),
          ...(maxTokens !== undefined ? { maxTokens } : {}),
        });
        return result.content;
      } catch {
        return null;
      }
    },

    getStoryContext(maxTurns?: unknown): string {
      const limit =
        typeof maxTurns === 'number' && Number.isFinite(maxTurns) && maxTurns > 0
          ? Math.trunc(maxTurns)
          : 3;
      const chat = services.host.getChat();
      if (!Array.isArray(chat) || chat.length === 0) return '';

      const aiMessages: string[] = [];
      for (let i = chat.length - 1; i >= 0 && aiMessages.length < limit; i -= 1) {
        const msg = chat[i];
        if (msg && isAiMessageRecord(msg) && typeof msg.mes === 'string' && msg.mes.length > 0) {
          aiMessages.unshift(msg.mes);
        }
      }
      return aiMessages.join('\n\n');
    },
  };
}
