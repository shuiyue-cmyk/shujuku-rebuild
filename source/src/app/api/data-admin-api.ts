/**
 * app/api/data-admin-api.ts — Template/settings admin facade, `udb_v3`
 * compatibility diagnostics for legacy V2 recovery / seed migration APIs, and
 * performance span diagnostics.
 *
 * Zero global mutable state, zero side-effect imports, zero legacy imports.
 * ES2020-compatible for both root `tsconfig.json` and `tsconfig.vnext.json`.
 */

import {
  exportCombinedSettingsBundle,
  importCombinedSettingsBundle,
  normalizeTemplatePreset,
} from '../../domain/settings/template-preset-manager';
import { createDefaultProfileSettings } from '../../domain/settings/defaults';
import type { PerformanceSpanRecord, PublicApiMethod, UdbAppServices } from '../contracts';
import {
  createMinimalCatalogFromRaw,
  isPlainCatalogObject,
  isPlainRecord,
} from './helpers';

function triggerJsonDownloadOrReturn(json: string, filename: string): boolean | string {
  const doc = typeof document !== 'undefined' ? document : null;
  const urlApi = typeof URL !== 'undefined' ? URL : null;
  const hasDom = Boolean(
    doc
    && typeof doc.createElement === 'function'
    && doc.body
    && typeof Blob !== 'undefined'
    && urlApi
    && typeof urlApi.createObjectURL === 'function',
  );
  if (!hasDom || !doc || !urlApi) {
    return json;
  }
  const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
  const href = urlApi.createObjectURL(blob);
  const link = doc.createElement('a');
  link.href = href;
  link.download = filename;
  doc.body.appendChild(link);
  link.click();
  link.remove();
  if (typeof urlApi.revokeObjectURL === 'function') {
    globalThis.setTimeout(() => urlApi.revokeObjectURL(href), 100);
  }
  return true;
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
        return res.ok;
      } catch {
        return false;
      }
    },

    async exportTemplate(_options?: unknown): Promise<boolean | string> {
      try {
        const json = services.settings.getActiveTemplateJson() || '{}';
        return triggerJsonDownloadOrReturn(json, `unbirthdb-template-${Date.now()}.json`);
      } catch {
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
        return res.ok;
      } catch {
        return false;
      }
    },

    async resetAllDefaults(): Promise<boolean> {
      try {
        const isolationCode = services.settings.getActiveIsolationCode();
        const fresh = createDefaultProfileSettings();
        const res = await services.settings.withWrite(draft => {
          draft.profiles[isolationCode] = {
            version: fresh.version,
            apiPresets: fresh.apiPresets.slice(),
            activeApiPresetId: fresh.activeApiPresetId,
            featurePresetIds: { ...fresh.featurePresetIds },
            autoFill: { ...fresh.autoFill },
            activeTemplatePresetName: fresh.activeTemplatePresetName,
            tableUpdateLocks: {},
            specialIndexLocks: {},
            sections: {},
          };
          delete draft.customTemplates[isolationCode];
        });
        return res.ok;
      } catch {
        return false;
      }
    },

    async exportJsonData(): Promise<boolean | string> {
      try {
        const catalog = services.table.getCatalog();
        const json = JSON.stringify(catalog ?? {}, null, 2);
        return triggerJsonDownloadOrReturn(json, `unbirthdb-data-${Date.now()}.json`);
      } catch {
        return false;
      }
    },

    async importCombinedSettings(bundle?: unknown): Promise<boolean> {
      try {
        if (bundle === undefined) return true;
        const parsed = typeof bundle === 'string' ? (JSON.parse(bundle) as unknown) : bundle;
        if (!isPlainRecord(parsed)) return false;
        let warnings: string[] = [];
        const res = await services.settings.withWrite(draft => {
          const imported = importCombinedSettingsBundle(draft, parsed);
          warnings = imported.warnings;
        });
        void warnings;
        return res.ok;
      } catch {
        return false;
      }
    },

    async exportCombinedSettings(): Promise<boolean | string> {
      try {
        const bundle = exportCombinedSettingsBundle(services.settings.getSnapshot(), { includeApiKeys: false });
        const json = JSON.stringify(bundle, null, 2);
        return triggerJsonDownloadOrReturn(json, `unbirthdb-settings-${Date.now()}.json`);
      } catch {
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
      } catch {
        return false;
      }
    },

    // ── Legacy Diagnostics & Recovery Compatibility (`udb_v3`) ──────────────
    async migrateLegacyVectorIndex(): Promise<Record<string, unknown>> {
      return {
        success: true,
        needed: false,
        migrated: 0,
        format: 'udb_v3',
        message: 'udb_v3 manages vector index mirrors natively; no legacy migration is needed.',
      };
    },

    async scanSeedPollution(): Promise<Record<string, unknown>> {
      return {
        success: true,
        needed: false,
        polluted: false,
        format: 'udb_v3',
        findings: [],
      };
    },

    async prepareSeedMigration(_options?: unknown): Promise<Record<string, unknown>> {
      return {
        success: true,
        needed: false,
        format: 'udb_v3',
        planId: null,
        message: 'udb_v3 does not require seed pollution migration.',
      };
    },

    async commitSeedMigration(_planId?: unknown, _options?: unknown): Promise<Record<string, unknown>> {
      return {
        success: true,
        needed: false,
        format: 'udb_v3',
        committed: false,
      };
    },

    async rollbackSeedMigration(_planId?: unknown): Promise<Record<string, unknown>> {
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
        planId: null,
        message: 'Current storage uses canonical udb_v3 format; legacy V2 recovery is not needed.',
      };
    },

    async commitV2Recovery(_planId?: unknown, _options?: unknown): Promise<Record<string, unknown>> {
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
