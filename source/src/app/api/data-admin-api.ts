/**
 * app/api/data-admin-api.ts — Template/settings admin facade, `udb_v3`
 * compatibility diagnostics for legacy V2 recovery / seed migration APIs, and
 * performance span diagnostics.
 *
 * `resetAllDefaults` matches legacy `resetAllToDefaults_ACU` semantics: it
 * restores the default form-fill prompt + default table template and the
 * default auto-fill parameters ONLY. It strictly preserves the user's API
 * presets (including API keys), `activeApiPresetId`, feature preset bindings,
 * table locks, and every feature section (Agent control, plot, recall,
 * continuation, token savings, manual selection, ...).
 *
 * Zero global mutable state, zero side-effect imports, zero legacy imports.
 * ES2020-compatible for both root `tsconfig.json` and `tsconfig.vnext.json`.
 */

import {
  exportCombinedSettingsBundle,
  importCombinedSettingsBundle,
  normalizeTemplatePreset,
} from '../../domain/settings/template-preset-manager';
import { DEFAULT_TABLE_TEMPLATE_JSON } from '../../domain/settings/default-table-template';
import { createDefaultAutoFillSettings } from '../../domain/settings/defaults';
import { isAiFloor } from '../../core/ai-floor';
import { deepCloneTableCatalog, getSortedSheets, type TableCatalog, type TableSheet } from '../../core/table-model';
import type { PerformanceSpanRecord, PublicApiMethod, UdbAppServices } from '../contracts';
import {
  applyTemplateCatalogToTable,
  countValidCatalogSheets,
  createMinimalCatalogFromRaw,
  isPlainRecord,
  logPublicApiError,
  triggerJsonDownloadOrReturn,
  validateTemplateCatalogObject,
} from './helpers';

function findLatestAiFloorIndex(chat: readonly unknown[]): number {
  for (let i = chat.length - 1; i >= 0; i -= 1) {
    const message = chat[i];
    if (isPlainRecord(message) && isAiFloor(message)) return i;
  }
  return -1;
}

function parseAndValidateDefaultTemplate(): TableCatalog | null {
  try {
    const parsed: unknown = JSON.parse(DEFAULT_TABLE_TEMPLATE_JSON);
    if (!isPlainRecord(parsed)) return null;
    if (validateTemplateCatalogObject(parsed) !== null) return null;
    return createMinimalCatalogFromRaw(parsed);
  } catch {
    return null;
  }
}

/**
 * Real legacy summary-vector check (master
 * `chatHasLegacySummaryVectorFields_ACU`): any isolated/data tag payload on
 * any chat message carrying `summaryVectorIndexState`,
 * `summaryVectorIndexManifest`, or `vectorMemoryState`.
 */
function chatHasLegacySummaryVectorFields(chat: readonly unknown[]): boolean {
  const legacyKeys = ['summaryVectorIndexState', 'summaryVectorIndexManifest', 'vectorMemoryState'] as const;
  const tagHasLegacy = (tag: unknown): boolean => {
    if (!isPlainRecord(tag)) return false;
    return legacyKeys.some(key => Boolean(tag[key]));
  };
  for (const message of chat) {
    if (!isPlainRecord(message)) continue;
    const isolated = message['TavernDB_ACU_IsolatedData'];
    if (isPlainRecord(isolated) && Object.values(isolated).some(tagHasLegacy)) return true;
    if (tagHasLegacy(message['TavernDB_ACU_Data'])) return true;
    const dataRecord = message['TavernDB_ACU_Data'];
    if (isPlainRecord(dataRecord) && Object.values(dataRecord).some(tagHasLegacy)) return true;
    if (tagHasLegacy(message['extra'])) return true;
  }
  return false;
}

function isValidPlanId(planId: unknown): planId is string {
  return typeof planId === 'string' && planId.trim().length > 0;
}

function isValidOptionsObject(options: unknown): boolean {
  return options === undefined || isPlainRecord(options);
}

export function createDataAdminApi(
  services: UdbAppServices,
  notifyTableUpdate: (persisted: boolean) => void,
): Record<string, PublicApiMethod> {
  return {
    // ── Template / Data Admin Group (Boolean Contract) ──────────────────────
    async importTemplate(options?: unknown): Promise<boolean> {
      try {
        const opts = isPlainRecord(options) ? options : {};
        const rawTemplate = opts['templateData'] ?? opts['template'] ?? opts['json'];
        if (rawTemplate === undefined) {
          return false;
        }
        const templateJson = typeof rawTemplate === 'string'
          ? rawTemplate.trim()
          : JSON.stringify(rawTemplate);
        if (!templateJson) return false;
        const parsedTemplate: unknown = JSON.parse(templateJson); // validate JSON syntax
        const templateError = validateTemplateCatalogObject(parsedTemplate);
        if (templateError) {
          logPublicApiError('importTemplate', templateError);
          return false;
        }

        const presetName =
          typeof opts['presetName'] === 'string' && opts['presetName'].trim()
            ? opts['presetName'].trim()
            : `imported_${Date.now()}`;
        const normalized = normalizeTemplatePreset(
          { name: presetName, templateJson, updatedAt: Date.now() },
          presetName,
        );
        if (!normalized) return false;
        const res = await services.settings.upsertTemplatePreset(normalized);
        if (!res.ok) {
          logPublicApiError('importTemplate', res.error ?? 'settings write failed');
        }
        return res.ok;
      } catch (error) {
        logPublicApiError('importTemplate', error);
        return false;
      }
    },

    async exportTemplate(options?: unknown): Promise<boolean | string> {
      try {
        // PR-40 (master `exportTableTemplate_ACU`): honor `scope` — 'chat'
        // exports the current chat's template, anything else the global
        // active template. A bare string is accepted as the scope.
        const opts = isPlainRecord(options) ? options : {};
        const rawScope = typeof options === 'string' ? options : opts['scope'];
        const scope = typeof rawScope === 'string' && rawScope.trim().toLowerCase() === 'chat'
          ? 'chat'
          : 'global';
        const presetName = typeof opts['presetName'] === 'string' ? opts['presetName'].trim() : '';
        const snapshot = services.settings.getSnapshot();

        let json = '';
        if (presetName && Object.prototype.hasOwnProperty.call(snapshot.templatePresets, presetName)) {
          json = snapshot.templatePresets[presetName]?.templateJson ?? '';
        }
        if (!json && scope === 'chat') {
          const chatId = services.host.getChatId()?.trim() ?? '';
          const overrides = services.settings.getActiveProfile().sections['chatTemplateOverrides'];
          if (chatId && isPlainRecord(overrides)) {
            const overrideName = overrides[chatId];
            if (
              typeof overrideName === 'string' && overrideName.trim()
              && Object.prototype.hasOwnProperty.call(snapshot.templatePresets, overrideName)
            ) {
              json = snapshot.templatePresets[overrideName]?.templateJson ?? '';
            }
          }
        }
        if (!json && scope === 'chat') {
          const catalog = services.table.getCatalog();
          if (catalog && countValidCatalogSheets(catalog) > 0) {
            json = JSON.stringify(catalog, null, 2);
          }
        }
        if (!json) {
          json = services.settings.getActiveTemplateJson();
        }
        if (!json || !json.trim()) return false;
        if (validateTemplateCatalogObject(JSON.parse(json)) !== null) return false;
        const filename = scope === 'chat'
          ? `unbirthdb-template-chat-${Date.now()}.json`
          : `unbirthdb-template-${Date.now()}.json`;
        return triggerJsonDownloadOrReturn(json, filename);
      } catch (error) {
        logPublicApiError('exportTemplate', error);
        return false;
      }
    },

    async resetTemplate(options?: unknown): Promise<boolean> {
      try {
        // PR-31: validate the built-in default template BEFORE mutating any
        // settings, and only ever apply it onto a chat that has a valid AI
        // floor to anchor the template frame.
        const defaultCatalog = parseAndValidateDefaultTemplate();
        if (!defaultCatalog) {
          logPublicApiError('resetTemplate', '默认模板结构无效，已拒绝恢复操作。');
          return false;
        }
        const opts = isPlainRecord(options) ? options : {};
        const scope = typeof opts['scope'] === 'string' && opts['scope'].trim().toLowerCase() === 'chat'
          ? 'chat'
          : 'global';
        const isolationCode = services.settings.getActiveIsolationCode();
        const chatId = services.host.getChatId()?.trim() ?? '';
        if (scope === 'chat' && !chatId) {
          logPublicApiError('resetTemplate', '当前聊天不可用，无法恢复聊天级默认模板。');
          return false;
        }
        const res = await services.settings.withWrite(draft => {
          const profile = draft.profiles[isolationCode];
          if (!profile) return;
          if (scope === 'chat') {
            // Chat scope only: clear this chat's override back to the
            // built-in default; the global active preset is untouched.
            const current = profile.sections['chatTemplateOverrides'];
            const map = isPlainRecord(current) ? { ...current } : {};
            map[chatId] = '';
            profile.sections['chatTemplateOverrides'] = map;
            return;
          }
          profile.activeTemplatePresetName = '';
          delete draft.customTemplates[isolationCode];
        });
        if (!res.ok) {
          logPublicApiError('resetTemplate', res.error ?? 'settings write failed');
          return false;
        }
        // Apply the built-in default template to the current runtime so the
        // visible tables actually reset (legacy `resetTableTemplate_ACU`),
        // but only when the chat has an AI floor to anchor the frame.
        const chat = services.host.getChat();
        if (Array.isArray(chat) && findLatestAiFloorIndex(chat) >= 0) {
          try {
            await applyTemplateCatalogToTable(services, defaultCatalog, true);
          } catch (error) {
            logPublicApiError('resetTemplate.applyDefaultTemplate', error);
          }
        }
        return true;
      } catch (error) {
        logPublicApiError('resetTemplate', error);
        return false;
      }
    },

    async resetAllDefaults(): Promise<boolean> {
      try {
        // PR-31: refuse to reset when the built-in default template itself
        // fails structural validation (checked before any settings write).
        const defaultCatalog = parseAndValidateDefaultTemplate();
        if (!defaultCatalog) {
          logPublicApiError('resetAllDefaults', '默认模板结构无效，已拒绝恢复默认设置。');
          return false;
        }
        const isolationCode = services.settings.getActiveIsolationCode();
        const freshAutoFill = createDefaultAutoFillSettings();
        const res = await services.settings.withWrite(draft => {
          const profile = draft.profiles[isolationCode];
          if (!profile) return;
          // Reset ONLY: form-fill parameters, the active template selection
          // (back to the built-in default template), and the custom
          // form-fill prompt section. Everything else — `apiPresets`
          // (incl. API keys), `activeApiPresetId`, `featurePresetIds`,
          // `tableUpdateLocks`, `specialIndexLocks`, and all feature
          // `sections` — is preserved untouched.
          profile.autoFill = { ...freshAutoFill };
          profile.activeTemplatePresetName = '';
          delete profile.sections['charCardPrompt'];
          delete draft.customTemplates[isolationCode];
        });
        if (!res.ok) {
          logPublicApiError('resetAllDefaults', res.error ?? 'settings write failed');
          return false;
        }
        // Synchronize the in-memory catalog with the reset settings, exactly
        // like `resetTemplate`: apply the built-in default template so the
        // visible tables reset too — but only onto a chat with a valid AI
        // floor. API presets/keys above are untouched.
        const chat = services.host.getChat();
        if (Array.isArray(chat) && findLatestAiFloorIndex(chat) >= 0) {
          try {
            await applyTemplateCatalogToTable(services, defaultCatalog, true);
          } catch (error) {
            logPublicApiError('resetAllDefaults.applyDefaultTemplate', error);
          }
        }
        return true;
      } catch (error) {
        logPublicApiError('resetAllDefaults', error);
        return false;
      }
    },

    async exportJsonData(): Promise<boolean | string> {
      try {
        const catalog = services.table.getCatalog();
        const json = JSON.stringify(catalog ?? {}, null, 2);
        return triggerJsonDownloadOrReturn(json, `unbirthdb-data-${Date.now()}.json`);
      } catch (error) {
        logPublicApiError('exportJsonData', error);
        return false;
      }
    },

    async importCombinedSettings(bundle?: unknown): Promise<boolean> {
      try {
        if (bundle === undefined) {
          // No bundle means there is nothing to import (the legacy UI file
          // picker flow does not exist behind this headless facade) — never
          // report a silent success.
          logPublicApiError('importCombinedSettings', 'bundle is required');
          return false;
        }
        const parsed = typeof bundle === 'string' ? (JSON.parse(bundle) as unknown) : bundle;
        if (!isPlainRecord(parsed)) return false;
        let warnings: string[] = [];
        const res = await services.settings.withWrite(draft => {
          const imported = importCombinedSettingsBundle(draft, parsed);
          warnings = imported.warnings;
        });
        if (warnings.length > 0) {
          console.warn(
            `[AutoCardUpdaterAPI] importCombinedSettings completed with ${warnings.length} warning(s): ${warnings.join('; ').slice(0, 500)}`,
          );
        }
        if (!res.ok) {
          logPublicApiError('importCombinedSettings', res.error ?? 'settings write failed');
        }
        return res.ok;
      } catch (error) {
        logPublicApiError('importCombinedSettings', error);
        return false;
      }
    },

    async exportCombinedSettings(): Promise<boolean | string> {
      try {
        const bundle = exportCombinedSettingsBundle(services.settings.getSnapshot(), { includeApiKeys: false });
        const json = JSON.stringify(bundle, null, 2);
        return triggerJsonDownloadOrReturn(json, `unbirthdb-settings-${Date.now()}.json`);
      } catch (error) {
        logPublicApiError('exportCombinedSettings', error);
        return false;
      }
    },

    async overrideWithTemplate(templateData?: unknown): Promise<boolean> {
      try {
        const rawJson = templateData !== undefined
          ? (typeof templateData === 'string' ? templateData : JSON.stringify(templateData))
          : services.settings.getActiveTemplateJson();
        if (!rawJson || !rawJson.trim()) return false;
        const parsed: unknown = JSON.parse(rawJson);
        // PR-31 (master `overrideLatestLayerWithTemplate_ACU`): reject any
        // non-template JSON before touching the live chat.
        const templateError = validateTemplateCatalogObject(parsed);
        if (templateError) {
          logPublicApiError('overrideWithTemplate', templateError);
          return false;
        }
        if (!isPlainRecord(parsed)) return false;

        const chat = services.host.getChat();
        if (!Array.isArray(chat) || chat.length === 0) {
          logPublicApiError('overrideWithTemplate', '聊天记录为空，无法执行覆盖操作。');
          return false;
        }
        // Target the latest AI floor — never a trailing user/tool floor.
        const latestAiIndex = findLatestAiFloorIndex(chat);
        if (latestAiIndex < 0) {
          logPublicApiError('overrideWithTemplate', '聊天记录中没有AI消息，无法执行覆盖操作。');
          return false;
        }

        const templateCatalog = createMinimalCatalogFromRaw(parsed);
        const previousCatalog = services.table.getCatalog();
        // Master semantics: template sheets overwrite (header-only, data
        // cleared); sheets absent from the template keep their local data.
        const nextCatalog: TableCatalog = previousCatalog
          ? deepCloneTableCatalog(previousCatalog)
          : templateCatalog;
        let modifiedCount = 0;
        for (const { sheetKey, sheet } of getSortedSheets(templateCatalog)) {
          if (!sheet.name) continue;
          const overrideSheet: TableSheet = JSON.parse(JSON.stringify(sheet)) as TableSheet;
          if (Array.isArray(overrideSheet.content) && overrideSheet.content.length > 1) {
            overrideSheet.content = [overrideSheet.content[0]!];
          }
          delete overrideSheet.seedRows;
          nextCatalog[sheetKey] = overrideSheet;
          modifiedCount += 1;
        }
        if (modifiedCount === 0) return false;

        const isolationKey = services.table.getSessionState().isolationKey || services.settings.getActiveIsolationCode();
        const commit = services.persistence.commitSlot(chat, latestAiIndex, isolationKey, nextCatalog, {
          source: 'import',
          previousCatalog: previousCatalog ?? undefined,
          forceSnapshot: true,
          skipIfUnchanged: false,
        });
        if (commit.written) {
          await services.host.saveChat();
        }
        await services.table.loadChatSession(isolationKey);
        notifyTableUpdate(commit.written);
        return true;
      } catch (error) {
        logPublicApiError('overrideWithTemplate', error);
        return false;
      }
    },

    // ── Legacy Diagnostics & Recovery Compatibility (`udb_v3`) ──────────────
    // v3 storage is canonical, so no legacy migration work remains; the
    // diagnostics surface the real migration state and keep the legacy
    // parameter-validation contract (`planId` must be a non-empty string,
    // options must be an object) instead of unconditional fake success.
    async migrateLegacyVectorIndex(): Promise<Record<string, unknown>> {
      // PR-40 (master `migrateLegacySummaryVectorIndex_ACU`): perform a real
      // legacy-field scan of the current chat; only rebuild the summary
      // vector index when legacy fields are actually present.
      const migratedFromLegacy = services.settings.getSnapshot().migratedFromLegacy;
      try {
        const chat = services.host.getChat();
        const hasLegacy = Array.isArray(chat) && chatHasLegacySummaryVectorFields(chat);
        if (!hasLegacy) {
          return {
            success: true,
            skipped: true,
            needed: false,
            migrated: 0,
            indexedRowCount: 0,
            skippedRowCount: 0,
            chunkCount: 0,
            reason: 'no_legacy_vector_index',
            errors: [],
            format: 'udb_v3',
            migratedFromLegacy,
            message: '当前聊天没有可迁移的旧交火索引。',
          };
        }
        const catalog = services.table.getCatalog();
        const chatId = services.host.getChatId()?.trim() ?? '';
        const isolationKey = services.table.getSessionState().isolationKey
          || services.settings.getActiveIsolationCode();
        if (!catalog || !chatId) {
          return {
            success: false,
            skipped: false,
            needed: true,
            migrated: 0,
            indexedRowCount: 0,
            skippedRowCount: 0,
            chunkCount: 0,
            reason: 'no_catalog',
            errors: ['当前聊天没有可重建的纪要表数据。'],
            format: 'udb_v3',
            migratedFromLegacy,
          };
        }
        const result = await services.vector.syncChronicleIndex({
          chatId,
          isolationKey,
          catalog,
          forceRebuild: true,
        });
        return {
          success: result.ok,
          skipped: false,
          needed: true,
          migrated: result.indexedRows,
          indexedRowCount: result.indexedRows,
          skippedRowCount: result.skippedRows,
          removedRows: result.removedRows,
          chunkCount: 0,
          reason: result.ok ? undefined : 'sync_failed',
          errors: result.error ? [result.error] : [],
          format: 'udb_v3',
          migratedFromLegacy,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logPublicApiError('migrateLegacyVectorIndex', message);
        return {
          success: false,
          skipped: false,
          needed: true,
          migrated: 0,
          indexedRowCount: 0,
          skippedRowCount: 0,
          chunkCount: 0,
          reason: 'exception',
          errors: [message],
          format: 'udb_v3',
          migratedFromLegacy,
        };
      }
    },

    async scanSeedPollution(): Promise<Record<string, unknown>> {
      return {
        success: true,
        needed: false,
        polluted: false,
        format: 'udb_v3',
        migratedFromLegacy: services.settings.getSnapshot().migratedFromLegacy,
        findings: [],
      };
    },

    async prepareSeedMigration(options?: unknown): Promise<Record<string, unknown>> {
      if (!isValidOptionsObject(options)) {
        return { success: false, error: 'seed 迁移准备选项必须是对象。' };
      }
      return {
        success: true,
        needed: false,
        format: 'udb_v3',
        migratedFromLegacy: services.settings.getSnapshot().migratedFromLegacy,
        planId: null,
        message: 'udb_v3 does not require seed pollution migration.',
      };
    },

    async commitSeedMigration(planId?: unknown, options?: unknown): Promise<Record<string, unknown>> {
      if (!isValidPlanId(planId)) {
        return { success: false, error: 'planId 必须是非空字符串。' };
      }
      if (!isValidOptionsObject(options)) {
        return { success: false, error: 'seed 迁移确认选项必须是对象。' };
      }
      return {
        success: true,
        needed: false,
        format: 'udb_v3',
        committed: false,
      };
    },

    async rollbackSeedMigration(planId?: unknown): Promise<Record<string, unknown>> {
      if (!isValidPlanId(planId)) {
        return { success: false, error: 'planId 必须是非空字符串。' };
      }
      return {
        success: true,
        needed: false,
        format: 'udb_v3',
        rolledBack: false,
      };
    },

    async prepareV2Recovery(): Promise<Record<string, unknown>> {
      return {
        success: true,
        needed: false,
        format: 'udb_v3',
        migratedFromLegacy: services.settings.getSnapshot().migratedFromLegacy,
        planId: null,
        message: 'Current storage uses canonical udb_v3 format; legacy V2 recovery is not needed.',
      };
    },

    async commitV2Recovery(planId?: unknown, options?: unknown): Promise<Record<string, unknown>> {
      if (!isValidPlanId(planId)) {
        return { success: false, error: 'planId 必须是非空字符串。' };
      }
      if (!isValidOptionsObject(options)) {
        return { success: false, error: 'V2 恢复确认选项必须是对象。' };
      }
      return {
        success: true,
        needed: false,
        format: 'udb_v3',
        committed: false,
      };
    },

    // ── Performance Span Diagnostics Group ──────────────────────────────────
    getRecentPerformanceSpans(limit?: unknown): readonly PerformanceSpanRecord[] {
      const normalizedLimit =
        typeof limit === 'number' && Number.isFinite(limit) && limit > 0
          ? Math.trunc(limit)
          : undefined;
      return services.tracer.getRecentSpans(normalizedLimit);
    },

    getPerformanceRun(runId: unknown): readonly PerformanceSpanRecord[] | null {
      const normalizedRunId = typeof runId === 'string' ? runId.trim() : '';
      if (!normalizedRunId) return null;
      return services.tracer.getRun(normalizedRunId);
    },

    clearPerformanceSpans(): boolean {
      services.tracer.clearSpans();
      return true;
    },
  };
}
