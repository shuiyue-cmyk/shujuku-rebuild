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
import type { PerformanceSpanRecord, PublicApiMethod, UdbAppServices } from '../contracts';
import {
  applyTemplateCatalogToTable,
  createMinimalCatalogFromRaw,
  isPlainCatalogObject,
  isPlainRecord,
  logPublicApiError,
  triggerJsonDownloadOrReturn,
} from './helpers';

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
        JSON.parse(templateJson); // validate JSON syntax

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

    async exportTemplate(_options?: unknown): Promise<boolean | string> {
      try {
        const json = services.settings.getActiveTemplateJson() || '{}';
        return triggerJsonDownloadOrReturn(json, `unbirthdb-template-${Date.now()}.json`);
      } catch (error) {
        logPublicApiError('exportTemplate', error);
        return false;
      }
    },

    async resetTemplate(_options?: unknown): Promise<boolean> {
      try {
        const isolationCode = services.settings.getActiveIsolationCode();
        const res = await services.settings.withWrite(draft => {
          const profile = draft.profiles[isolationCode];
          if (profile) {
            profile.activeTemplatePresetName = '';
          }
          delete draft.customTemplates[isolationCode];
        });
        if (!res.ok) {
          logPublicApiError('resetTemplate', res.error ?? 'settings write failed');
          return false;
        }
        // Apply the built-in default template to the current runtime so the
        // visible tables actually reset (legacy `resetTableTemplate_ACU`).
        try {
          const parsed: unknown = JSON.parse(DEFAULT_TABLE_TEMPLATE_JSON);
          if (isPlainRecord(parsed)) {
            const catalog = createMinimalCatalogFromRaw(parsed);
            await applyTemplateCatalogToTable(services, catalog, true);
          }
        } catch (error) {
          logPublicApiError('resetTemplate.applyDefaultTemplate', error);
        }
        return true;
      } catch (error) {
        logPublicApiError('resetTemplate', error);
        return false;
      }
    },

    async resetAllDefaults(): Promise<boolean> {
      try {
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
        // visible tables reset too. API presets/keys above are untouched.
        try {
          const parsed: unknown = JSON.parse(DEFAULT_TABLE_TEMPLATE_JSON);
          if (isPlainRecord(parsed)) {
            const catalog = createMinimalCatalogFromRaw(parsed);
            await applyTemplateCatalogToTable(services, catalog, true);
          }
        } catch (error) {
          logPublicApiError('resetAllDefaults.applyDefaultTemplate', error);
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
        if (!isPlainCatalogObject(parsed)) return false;

        const catalog = createMinimalCatalogFromRaw(parsed as Record<string, unknown>);
        const chat = services.host.getChat();
        const targetIndex = chat.length > 0 ? chat.length - 1 : 0;
        const isolationKey = services.table.getSessionState().isolationKey || services.settings.getActiveIsolationCode();
        const previousCatalog = services.table.getCatalog();
        const commit = services.persistence.commitSlot(chat, targetIndex, isolationKey, catalog, {
          source: 'import',
          previousCatalog,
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
      return {
        success: true,
        needed: false,
        migrated: 0,
        format: 'udb_v3',
        migratedFromLegacy: services.settings.getSnapshot().migratedFromLegacy,
        message: 'udb_v3 manages vector index mirrors natively; no legacy migration is needed.',
      };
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
